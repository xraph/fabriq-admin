import type { WindowRow } from "./window.ts";

export type OptimisticOp = "create" | "update" | "patch" | "delete";

export interface OptimisticMutation<T = Record<string, unknown>> {
  id: string;
  aggId: string;
  baseVersion: number;
  op: OptimisticOp;
  payload?: Partial<T> | T;
  createdAt: number;
}

/**
 * Tracks pending client mutations keyed by (aggId, baseVersion) and projects
 * them over authoritative server rows until confirmed or rejected.
 */
export class OptimisticOverlay<T = Record<string, unknown>> {
  private mutations: OptimisticMutation<T>[] = [];

  get pendingCount(): number {
    return this.mutations.length;
  }

  getPending(aggId?: string): ReadonlyArray<OptimisticMutation<T>> {
    if (aggId === undefined) return [...this.mutations];
    return this.mutations.filter((m) => m.aggId === aggId);
  }

  add(mutation: OptimisticMutation<T>): void {
    this.mutations.push({
      ...mutation,
      ...(mutation.payload !== undefined ? { payload: structuredClone(mutation.payload) } : {}),
    });
  }

  /** Drops mutations for aggId superseded by confirmedVersion (> baseVersion). */
  reconcile(aggId: string, confirmedVersion: number): number {
    const before = this.mutations.length;
    this.mutations = this.mutations.filter(
      (m) => !(m.aggId === aggId && m.baseVersion < confirmedVersion),
    );
    return before - this.mutations.length;
  }

  /** Prunes mutations superseded by any row in serverRows. */
  reconcileWithRows(serverRows: ReadonlyArray<WindowRow<T>>): number {
    const versions = new Map<string, number>();
    for (const row of serverRows) {
      const prev = versions.get(row.aggId) ?? -1;
      if (row.version > prev) versions.set(row.aggId, row.version);
    }
    const before = this.mutations.length;
    this.mutations = this.mutations.filter((m) => {
      const serverVersion = versions.get(m.aggId);
      return serverVersion === undefined || m.baseVersion >= serverVersion;
    });
    return before - this.mutations.length;
  }

  /** Rolls back a single pending mutation by its client mutation id. */
  reject(mutationId: string): boolean {
    const before = this.mutations.length;
    this.mutations = this.mutations.filter((m) => m.id !== mutationId);
    return this.mutations.length !== before;
  }

  clear(): void {
    this.mutations = [];
  }

  /** Projects pending mutations over serverRows without mutating inputs. */
  project(serverRows: ReadonlyArray<WindowRow<T>>): ReadonlyArray<WindowRow<T>> {
    if (this.mutations.length === 0) return serverRows;

    const out: WindowRow<T>[] = serverRows.map((row) => ({
      ...row,
      data: structuredClone(row.data),
    }));

    for (const mut of this.mutations) {
      const idx = out.findIndex((r) => r.aggId === mut.aggId);
      const current = idx >= 0 ? out[idx] : undefined;

      // Ignore mutations already superseded by a newer authoritative row.
      if (current && current.version > mut.baseVersion) {
        continue;
      }

      switch (mut.op) {
        case "create": {
          if (idx < 0 && mut.payload !== undefined) {
            out.push({
              aggId: mut.aggId,
              version: mut.baseVersion,
              data: structuredClone(mut.payload) as T,
              optimistic: true,
            });
          }
          break;
        }
        case "update": {
          if (idx >= 0 && mut.payload !== undefined) {
            out[idx] = {
              aggId: current ? current.aggId : mut.aggId,
              version: current ? current.version : mut.baseVersion,
              data: structuredClone(mut.payload) as T,
              ...(current?.cursor ? { cursor: current.cursor } : {}),
              optimistic: true,
            };
          }
          break;
        }
        case "patch": {
          if (idx >= 0 && current && mut.payload !== undefined) {
            out[idx] = {
              ...current,
              data: { ...current.data, ...structuredClone(mut.payload) } as T,
              optimistic: true,
            };
          }
          break;
        }
        case "delete": {
          if (idx >= 0) {
            out.splice(idx, 1);
          }
          break;
        }
      }
    }

    return out;
  }
}
