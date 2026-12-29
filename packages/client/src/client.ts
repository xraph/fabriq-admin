import { OptimisticOverlay } from "./optimistic.ts";
import type { OptimisticMutation } from "./optimistic.ts";
import type { OfflineCache } from "./storage.ts";
import { LiveWindow, deltaFromSSEEvent, parseSSEChunk } from "./window.ts";
import type { WindowRow } from "./window.ts";

export const HEADER_BOOKMARK = "X-Fabriq-Bookmark";

export interface Command<TPayload = Record<string, unknown>> {
  entity: string;
  op: "create" | "update" | "patch" | "delete" | "upsert";
  agg_id?: string;
  payload?: TPayload;
  patch?: Record<string, unknown>;
  expected_version?: number;
  skip_type_check?: boolean;
  idempotencyKey?: string;
  actorId?: string;
  causationId?: string;
  correlationId?: string;
}

function serializeCommand<TPayload>(command: Command<TPayload>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    entity: command.entity,
    op: command.op,
  };
  if (command.agg_id !== undefined) out.agg_id = command.agg_id;
  if (command.payload !== undefined) out.payload = command.payload;
  if (command.patch !== undefined) out.patch = command.patch;
  if (command.expected_version !== undefined) out.expected_version = command.expected_version;
  if (command.skip_type_check !== undefined) out.skip_type_check = command.skip_type_check;
  if (command.idempotencyKey !== undefined) out.idempotency_key = command.idempotencyKey;
  if (command.actorId !== undefined) out.actor_id = command.actorId;
  if (command.causationId !== undefined) out.causation_id = command.causationId;
  if (command.correlationId !== undefined) out.correlation_id = command.correlationId;
  return out;
}

export interface CommandResult {
  agg_id: string;
  version: number;
  event_id: string;
  bookmark: string;
}

export interface ExecBatchResponse {
  results: CommandResult[];
  bookmark?: string;
}

export interface FilterCond {
  column?: string;
  op?: string;
  value?: unknown;
  or?: FilterCond[];
}

export interface ListQuery {
  entity: string;
  where?: FilterCond[];
  order_by?: string;
  limit?: number;
  offset?: number;
}

export interface GetResponse<T = Record<string, unknown>> {
  entity: string;
  id: string;
  row: T;
}

export interface ListResponse<T = Record<string, unknown>> {
  entity: string;
  rows: T[];
  count: number;
}

export type RecallAltitude = number | "auto" | "entity" | "scope" | "tenant" | "foveated";

export interface RecallRequest {
  query: string;
  entities?: string[];
  budget?: number;
  k?: number;
  hops?: number;
  filters?: FilterCond[];
  altitude?: RecallAltitude;
  format?: "markdown" | "xml";
  explain?: boolean;
}

export interface ContextItem<T = Record<string, unknown>> {
  entity: string;
  id: string;
  row: T;
  score: number;
  source: string[];
  tokens: number;
  explain?: Record<string, unknown>;
}

export interface ContextPack<T = Record<string, unknown>> {
  items: ContextItem<T>[];
  omitted: number;
  tokens: number;
  warnings: string[];
  formatted?: string;
  explanation?: Record<string, unknown>;
}

export interface DigestDelta {
  node: Record<string, unknown>;
  summary?: string;
}

export interface RegroundRequest {
  cursor?: string;
  scope?: string;
  budget?: number;
}

export interface RegroundDelta {
  changed: DigestDelta[];
  deleted: string[];
  unchanged: number;
  tokens: number;
  omitted: number;
  nextCursor: string;
  markdown: string;
}

export interface FabriqErrorInit {
  status: number;
  code: string;
  message: string;
  entity?: string;
  id?: string;
  op?: string;
  retryable?: boolean;
  meta?: Record<string, unknown>;
}

/** Structured error thrown for non-2xx Fabriq HTTP gateway responses. */
export class FabriqError extends Error {
  readonly status: number;
  readonly code: string;
  readonly entity?: string;
  readonly id?: string;
  readonly op?: string;
  readonly retryable: boolean;
  readonly meta?: Record<string, unknown>;

  constructor(init: FabriqErrorInit) {
    super(`fabriq ${init.status} (${init.code}): ${init.message}`);
    this.name = "FabriqError";
    this.status = init.status;
    this.code = init.code;
    this.entity = init.entity;
    this.id = init.id;
    this.op = init.op;
    this.retryable = init.retryable ?? false;
    this.meta = init.meta;
  }
}

export interface FabriqClientOptions {
  baseUrl: string;
  bearerToken?: string;
  tenantId?: string;
  headers?: Record<string, string>;
  bookmark?: string;
  cache?: OfflineCache;
  fetch?: typeof fetch;
  onBookmark?: (bookmark: string) => void;
}

export type LiveStatus = "idle" | "connecting" | "open" | "closed" | "error";

export interface LiveSnapshot<T = Record<string, unknown>> {
  rows: ReadonlyArray<WindowRow<T>>;
  lastEventId: string | null;
  bookmark: string | null;
  status: LiveStatus;
  error: Error | null;
  pendingCount: number;
  fromCache: boolean;
}

export interface SubscribeOptions<T = Record<string, unknown>> {
  path?: string;
  body?: Record<string, unknown>;
  cacheKey?: string;
  lastEventId?: string | null;
  initialRows?: ReadonlyArray<WindowRow<T>>;
}

export interface LiveSubscription<T = Record<string, unknown>> {
  readonly ready: Promise<void>;
  getSnapshot(): LiveSnapshot<T>;
  getServerSnapshot(): LiveSnapshot<T>;
  subscribe(listener: () => void): () => void;
  applyOptimistic(mutation: OptimisticMutation<T>): void;
  confirm(aggId: string, confirmedVersion: number): void;
  reject(mutationId: string): void;
  reconnect(): Promise<void>;
  close(): void;
}

async function parseErrorResponse(res: Response): Promise<FabriqError> {
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    payload = undefined;
  }
  const inner =
    payload && typeof payload === "object" && "error" in payload
      ? (payload as { error?: Record<string, unknown> }).error
      : undefined;
  if (inner && typeof inner === "object") {
    return new FabriqError({
      status: res.status,
      code: typeof inner.code === "string" ? inner.code : "internal",
      message: typeof inner.message === "string" ? inner.message : res.statusText,
      entity: typeof inner.entity === "string" ? inner.entity : undefined,
      id: typeof inner.id === "string" ? inner.id : undefined,
      op: typeof inner.op === "string" ? inner.op : undefined,
      retryable: Boolean(inner.retryable),
      meta: inner.meta && typeof inner.meta === "object" ? (inner.meta as Record<string, unknown>) : undefined,
    });
  }
  return new FabriqError({
    status: res.status,
    code: "internal",
    message: res.statusText || "Request failed",
  });
}

/** Zero-dependency TypeScript client for the Fabriq HTTP JSON & SSE gateway. */
export class FabriqClient {
  readonly baseUrl: string;
  private readonly bearerToken?: string;
  private readonly tenantId?: string;
  private readonly staticHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly cache?: OfflineCache;
  private readonly onBookmark?: (bookmark: string) => void;
  private _bookmark: string | null;

  constructor(options: FabriqClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.bearerToken = options.bearerToken;
    this.tenantId = options.tenantId;
    this.staticHeaders = { ...(options.headers ?? {}) };
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.cache = options.cache;
    this.onBookmark = options.onBookmark;
    this._bookmark = options.bookmark ?? null;
  }

  get bookmark(): string | null {
    return this._bookmark;
  }

  setBookmark(bookmark: string | null): void {
    this._bookmark = bookmark;
    if (bookmark && this.onBookmark) {
      this.onBookmark(bookmark);
    }
  }

  private buildHeaders(options: { accept: string; bookmark?: string | null; lastEventId?: string | null }): Headers {
    const headers = new Headers(this.staticHeaders);
    if (this.bearerToken) headers.set("Authorization", `Bearer ${this.bearerToken}`);
    if (this.tenantId) headers.set("X-Tenant-ID", this.tenantId);
    const bm = options.bookmark !== undefined ? options.bookmark : this._bookmark;
    if (bm) headers.set(HEADER_BOOKMARK, bm);
    if (options.lastEventId) headers.set("Last-Event-ID", options.lastEventId);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", options.accept);
    return headers;
  }

  private recordBookmark(res: Response, bodyBookmark?: unknown): void {
    const headerBM = res.headers.get(HEADER_BOOKMARK);
    const nextBM = typeof bodyBookmark === "string" && bodyBookmark ? bodyBookmark : headerBM;
    if (nextBM) {
      this.setBookmark(nextBM);
    }
  }

  private async postJSON<T>(path: string, body: unknown, bookmark?: string | null): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: this.buildHeaders({ accept: "application/json", bookmark }),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const parsed = (await res.json()) as T;
    const bodyBM =
      parsed && typeof parsed === "object" && "bookmark" in parsed
        ? (parsed as { bookmark?: unknown }).bookmark
        : undefined;
    this.recordBookmark(res, bodyBM);
    return parsed;
  }

  async exec<TPayload = Record<string, unknown>>(
    command: Command<TPayload>,
    bookmark?: string | null,
  ): Promise<CommandResult> {
    return this.postJSON<CommandResult>("/api/v1/exec", serializeCommand(command), bookmark);
  }

  async execBatch(commands: ReadonlyArray<Command>, bookmark?: string | null): Promise<ExecBatchResponse> {
    return this.postJSON<ExecBatchResponse>(
      "/api/v1/exec-batch",
      { commands: commands.map(serializeCommand) },
      bookmark,
    );
  }

  async get<T = Record<string, unknown>>(
    entity: string,
    id: string,
    bookmark?: string | null,
  ): Promise<GetResponse<T>> {
    return this.postJSON<GetResponse<T>>("/api/v1/query/get", { entity, id }, bookmark);
  }

  async list<T = Record<string, unknown>>(
    query: ListQuery,
    bookmark?: string | null,
  ): Promise<ListResponse<T>> {
    return this.postJSON<ListResponse<T>>("/api/v1/query/list", query, bookmark);
  }

  async recall<T = Record<string, unknown>>(
    request: RecallRequest,
    bookmark?: string | null,
  ): Promise<ContextPack<T>> {
    return this.postJSON<ContextPack<T>>("/api/v1/recall", request, bookmark);
  }

  async reground(request: RegroundRequest = {}, bookmark?: string | null): Promise<RegroundDelta> {
    return this.postJSON<RegroundDelta>("/api/v1/reground", request, bookmark);
  }

  subscribe<T = Record<string, unknown>>(options: SubscribeOptions<T> = {}): LiveSubscription<T> {
    const win = new LiveWindow<T>();
    const overlay = new OptimisticOverlay<T>();
    const listeners = new Set<() => void>();
    const path = options.path ?? "/api/v1/live";
    const cacheKey = options.cacheKey;
    const cache = this.cache;

    let controller: AbortController | null = null;
    let closed = false;
    let status: LiveStatus = "idle";
    let error: Error | null = null;
    let fromCache = false;
    let currentLastEventId: string | null = options.lastEventId ?? null;

    if (options.initialRows) {
      win.seed(options.initialRows, currentLastEventId);
    }

    const buildSnapshot = (): LiveSnapshot<T> => ({
      rows: overlay.project(win.rows),
      lastEventId: win.lastEventId ?? currentLastEventId,
      bookmark: this._bookmark,
      status,
      error,
      pendingCount: overlay.pendingCount,
      fromCache,
    });

    const serverSnapshot: LiveSnapshot<T> = {
      rows: options.initialRows ?? [],
      lastEventId: currentLastEventId,
      bookmark: this._bookmark,
      status: "idle",
      error: null,
      pendingCount: 0,
      fromCache: false,
    };

    let snapshot = buildSnapshot();

    const emit = (): void => {
      snapshot = buildSnapshot();
      for (const listener of listeners) {
        listener();
      }
    };

    const persist = async (): Promise<void> => {
      if (!cache || !cacheKey) return;
      await cache.set<T>(cacheKey, {
        rows: win.rows,
        lastEventId: win.lastEventId,
        bookmark: this._bookmark,
        updatedAt: Date.now(),
      });
    };

    const connect = async (): Promise<void> => {
      if (closed) return;
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;

      if (cache && cacheKey && win.revision === 0) {
        const cached = await cache.get<T>(cacheKey);
        if (cached && !closed) {
          win.seed(cached.rows, cached.lastEventId);
          currentLastEventId = cached.lastEventId ?? currentLastEventId;
          if (cached.bookmark && !this._bookmark) {
            this.setBookmark(cached.bookmark);
          }
          fromCache = true;
          emit();
        }
      }

      if (closed || signal.aborted) return;
      status = "connecting";
      error = null;
      emit();

      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: options.body !== undefined ? "POST" : "GET",
          headers: this.buildHeaders({
            accept: "text/event-stream",
            lastEventId: win.lastEventId ?? currentLastEventId,
          }),
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal,
        });
        if (!res.ok) {
          throw await parseErrorResponse(res);
        }
        this.recordBookmark(res);
        status = "open";
        emit();

        if (!res.body) {
          status = "closed";
          emit();
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processEvents = async (events: ReturnType<typeof parseSSEChunk>["events"]): Promise<void> => {
          let changed = false;
          let reconciled = false;

          for (const ev of events) {
            const delta = deltaFromSSEEvent<T>(ev);
            if (!delta) continue;
            if (win.apply(delta)) {
              changed = true;
              fromCache = false;
            }
            if (delta.stream_id) {
              currentLastEventId = delta.stream_id;
            }
            const aggId = delta.agg_id ?? delta.id ?? "";
            if (aggId && typeof delta.version === "number" && delta.version > 0) {
              if (overlay.reconcile(aggId, delta.version) > 0) {
                reconciled = true;
              }
            }
          }

          if (reconciled || changed) {
            if (overlay.reconcileWithRows(win.rows) > 0) {
              reconciled = true;
            }
            if (changed) {
              await persist();
            }
            emit();
          }
        };

        while (!closed && !signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSSEChunk(buffer);
          buffer = parsed.rest;
          await processEvents(parsed.events);
        }

        if (!closed && !signal.aborted && buffer.trim() !== "") {
          const flushed = parseSSEChunk(`${buffer}\n\n`);
          await processEvents(flushed.events);
        }

        if (!closed && !signal.aborted) {
          status = "closed";
          emit();
        }
      } catch (err) {
        if (closed || signal.aborted) return;
        status = "error";
        error = err instanceof Error ? err : new Error(String(err));
        emit();
      }
    };

    const ready = connect();

    return {
      ready,
      getSnapshot: () => snapshot,
      getServerSnapshot: () => serverSnapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      applyOptimistic: (mutation) => {
        overlay.add(mutation);
        emit();
      },
      confirm: (aggId, confirmedVersion) => {
        if (overlay.reconcile(aggId, confirmedVersion) > 0) {
          emit();
        }
      },
      reject: (mutationId) => {
        if (overlay.reject(mutationId)) {
          emit();
        }
      },
      reconnect: () => connect(),
      close: () => {
        closed = true;
        controller?.abort();
        status = "closed";
        emit();
      },
    };
  }
}
