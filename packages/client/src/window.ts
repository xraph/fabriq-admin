export type DeltaOp =
  | "snapshot"
  | "enter"
  | "leave"
  | "move"
  | "update"
  | "reset"
  | "match"
  | "unmatch";

export interface Cursor {
  values: unknown[];
}

export interface WindowRow<T = Record<string, unknown>> {
  aggId: string;
  version: number;
  data: T;
  cursor?: Cursor;
  optimistic?: boolean;
}

export interface RawSnapshotRow<T = Record<string, unknown>> {
  agg_id?: string;
  id?: string;
  version?: number;
  row?: T;
  cursor?: Cursor;
}

export interface LiveDelta<T = Record<string, unknown>> {
  op: DeltaOp | string;
  agg_id?: string;
  id?: string;
  version?: number;
  row?: T;
  rows?: RawSnapshotRow<T>[];
  old_index?: number;
  oldIndex?: number;
  new_index?: number;
  newIndex?: number;
  cursor?: Cursor;
  stream_id?: string;
  changes?: Partial<T>;
}

export interface ParsedSSEEvent {
  id: string;
  event: string;
  data: string;
}

function clamp(index: number, upper: number): number {
  if (index < 0) return 0;
  if (index > upper) return upper;
  return index;
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

function rowId<T>(row: T): string {
  if (row && typeof row === "object" && "id" in row) {
    const val = (row as Record<string, unknown>).id;
    if (typeof val === "string") return val;
  }
  return "";
}

/**
 * Deterministic client-side reducer for Fabriq LiveQuery windows.
 *
 * Applies snapshot, enter, leave, move, update, and reset frames (plus
 * match/unmatch aliases), ignores stale or duplicate versions, and tracks
 * `lastEventId` for `Last-Event-ID` catch-up on reconnect.
 */
export class LiveWindow<T = Record<string, unknown>> {
  private entries: WindowRow<T>[] = [];
  private _lastEventId: string | null = null;
  private _revision = 0;

  get rows(): ReadonlyArray<WindowRow<T>> {
    return this.entries.map((e) => ({
      ...e,
      data: cloneValue(e.data),
      ...(e.cursor ? { cursor: cloneValue(e.cursor) } : {}),
    }));
  }

  get lastEventId(): string | null {
    return this._lastEventId;
  }

  get revision(): number {
    return this._revision;
  }

  seed(rows: ReadonlyArray<WindowRow<T>>, lastEventId: string | null): void {
    this.entries = rows.map((r) => ({
      aggId: r.aggId,
      version: r.version,
      data: cloneValue(r.data),
      ...(r.cursor ? { cursor: cloneValue(r.cursor) } : {}),
    }));
    this._lastEventId = lastEventId;
    this._revision += 1;
  }

  private indexOf(aggId: string, fallback = -1): number {
    if (aggId) {
      const found = this.entries.findIndex((e) => e.aggId === aggId);
      if (found >= 0) return found;
    }
    if (fallback >= 0 && fallback < this.entries.length) return fallback;
    return -1;
  }

  private normalizeRawRow(raw: RawSnapshotRow<T>): WindowRow<T> {
    const data = (raw.row !== undefined ? raw.row : raw) as T;
    const aggId = raw.agg_id ?? raw.id ?? rowId(data);
    return {
      aggId: String(aggId),
      version: Number(raw.version ?? 0),
      data: cloneValue(data),
      ...(raw.cursor ? { cursor: cloneValue(raw.cursor) } : {}),
    };
  }

  apply(delta: LiveDelta<T>): boolean {
    if (delta.stream_id) {
      this._lastEventId = delta.stream_id;
    }
    const aggId = delta.agg_id ?? delta.id ?? (delta.row !== undefined ? rowId(delta.row) : "");
    const version = Number(delta.version ?? 0);
    const oldIdx = delta.old_index ?? delta.oldIndex ?? -1;
    const newIdx = delta.new_index ?? delta.newIndex ?? -1;

    switch (delta.op) {
      case "snapshot": {
        this.entries = (delta.rows ?? []).map((item) => this.normalizeRawRow(item));
        this._revision += 1;
        return true;
      }
      case "reset": {
        this.entries = [];
        this._revision += 1;
        return true;
      }
      case "enter":
      case "match": {
        const existingIdx = this.indexOf(aggId);
        if (existingIdx >= 0) {
          const existing = this.entries[existingIdx];
          if (existing && existing.version > 0 && version > 0 && existing.version >= version) {
            return false;
          }
          this.entries.splice(existingIdx, 1);
        }
        const data = (delta.row !== undefined ? cloneValue(delta.row) : ({ id: aggId } as T));
        const nextRow: WindowRow<T> = {
          aggId: aggId || rowId(data),
          version,
          data,
          ...(delta.cursor ? { cursor: cloneValue(delta.cursor) } : {}),
        };
        const pos = clamp(newIdx >= 0 ? newIdx : this.entries.length, this.entries.length);
        this.entries.splice(pos, 0, nextRow);
        this._revision += 1;
        return true;
      }
      case "leave":
      case "unmatch": {
        const idx = this.indexOf(aggId, oldIdx);
        if (idx < 0) return false;
        this.entries.splice(idx, 1);
        this._revision += 1;
        return true;
      }
      case "move": {
        const idx = this.indexOf(aggId, oldIdx);
        if (idx < 0) return false;
        const entry = this.entries[idx];
        if (!entry) return false;
        if (entry.version > 0 && version > 0 && entry.version > version) {
          return false;
        }
        const nextData =
          delta.row !== undefined
            ? cloneValue(delta.row)
            : delta.changes
              ? ({ ...entry.data, ...cloneValue(delta.changes) } as T)
              : entry.data;
        const updated: WindowRow<T> = {
          aggId: entry.aggId,
          version: version > 0 ? version : entry.version,
          data: nextData,
          ...(delta.cursor ? { cursor: cloneValue(delta.cursor) } : entry.cursor ? { cursor: entry.cursor } : {}),
        };
        this.entries.splice(idx, 1);
        const pos = clamp(newIdx >= 0 ? newIdx : this.entries.length, this.entries.length);
        this.entries.splice(pos, 0, updated);
        this._revision += 1;
        return true;
      }
      case "update": {
        const idx = this.indexOf(aggId, oldIdx);
        if (idx < 0) return false;
        const entry = this.entries[idx];
        if (!entry) return false;
        if (entry.version > 0 && version > 0 && entry.version > version) {
          return false;
        }
        if (delta.row === undefined && !delta.changes) {
          return false;
        }
        const nextData =
          delta.row !== undefined
            ? cloneValue(delta.row)
            : ({ ...entry.data, ...cloneValue(delta.changes) } as T);
        this.entries[idx] = {
          aggId: entry.aggId,
          version: version > 0 ? version : entry.version,
          data: nextData,
          ...(delta.cursor ? { cursor: cloneValue(delta.cursor) } : entry.cursor ? { cursor: entry.cursor } : {}),
        };
        this._revision += 1;
        return true;
      }
      default:
        return false;
    }
  }
}

/**
 * Parses an incremental SSE text buffer into complete events plus the unread tail.
 */
export function parseSSEChunk(buffer: string): { events: ParsedSSEEvent[]; rest: string } {
  const events: ParsedSSEEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";

  for (const block of blocks) {
    if (!block) continue;
    let id = "";
    let event = "";
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const sep = line.indexOf(":");
      if (sep < 0) continue;
      const field = line.slice(0, sep);
      let value = line.slice(sep + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "data") dataLines.push(value);
    }

    if (dataLines.length > 0) {
      events.push({ id, event, data: dataLines.join("\n") });
    }
  }

  return { events, rest };
}

/**
 * Converts a parsed SSE event into a LiveDelta, or null if the payload is not a JSON object.
 */
export function deltaFromSSEEvent<T = Record<string, unknown>>(ev: ParsedSSEEvent): LiveDelta<T> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(ev.data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as LiveDelta<T>;
  return {
    ...obj,
    op: obj.op || (obj as unknown as { type?: string }).type || ev.event,
    ...(ev.id ? { stream_id: ev.id } : {}),
  };
}
