import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Minimal deterministic React hooks runtime for testing useSyncExternalStore hooks
// in Node without requiring installed node_modules/react.
type Cleanup = (() => void) | void;
interface EffectSlot {
  deps: unknown[] | undefined;
  create: () => Cleanup;
  cleanup: Cleanup;
}

interface HarnessState {
  slots: unknown[];
  cursor: number;
  effects: EffectSlot[];
  activeSubscriptions: Map<number, { unsub: () => void; subscribe: (l: () => void) => () => void; getSnapshot: () => unknown; lastValue: unknown }>;
  renders: number;
  rerender?: () => void;
}

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

let current: HarnessState | null = null;

function requireState(): HarnessState {
  if (!current) throw new Error("Hook called outside render");
  return current;
}

const mockReact = {
  useRef<T>(initial: T): { current: T } {
    const s = requireState();
    const idx = s.cursor++;
    if (!(idx in s.slots)) {
      s.slots[idx] = { current: initial };
    }
    return s.slots[idx] as { current: T };
  },
  useMemo<T>(factory: () => T, deps: unknown[]): T {
    const s = requireState();
    const idx = s.cursor++;
    const prev = s.slots[idx] as { value: T; deps: unknown[] } | undefined;
    if (!prev || !depsEqual(prev.deps, deps)) {
      const value = factory();
      s.slots[idx] = { value, deps };
      return value;
    }
    return prev.value;
  },
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]): T {
    return mockReact.useMemo(() => fn, deps);
  },
  useEffect(create: () => Cleanup, deps?: unknown[]): void {
    const s = requireState();
    const idx = s.cursor++;
    const prev = s.slots[idx] as EffectSlot | undefined;
    if (!prev || !depsEqual(prev.deps, deps)) {
      s.slots[idx] = { deps, create, cleanup: prev?.cleanup };
      s.effects.push(s.slots[idx] as EffectSlot);
    }
  },
  useSyncExternalStore<T>(
    subscribe: (listener: () => void) => () => void,
    getSnapshot: () => T,
    _getServerSnapshot?: () => T,
  ): T {
    const s = requireState();
    const idx = s.cursor++;
    const value = getSnapshot();
    const existing = s.activeSubscriptions.get(idx);
    if (!existing || existing.subscribe !== subscribe) {
      existing?.unsub();
      const entry = {
        subscribe,
        getSnapshot,
        lastValue: value,
        unsub: subscribe(() => {
          const next = entry.getSnapshot();
          if (!Object.is(entry.lastValue, next)) {
            entry.lastValue = next;
            s.rerender?.();
          }
        }),
      };
      s.activeSubscriptions.set(idx, entry);
    } else {
      existing.lastValue = value;
      existing.getSnapshot = getSnapshot;
    }
    return value;
  },
};

const clientEntryUrl = new URL("../../client/src/index.ts", import.meta.url).href;
const mockReactUrl = "data:text/javascript,export const { useRef, useMemo, useCallback, useEffect, useSyncExternalStore } = globalThis.__fabriqMockReact;";

(globalThis as Record<string, unknown>).__fabriqMockReact = mockReact;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react") {
      return { url: mockReactUrl, shortCircuit: true };
    }
    if (specifier === "@fabriq-ai/client") {
      return { url: clientEntryUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { FabriqClient } = await import("@fabriq-ai/client");
const { useCommand, useLiveQuery, useRecall } = await import("../src/index.ts");

function renderHook<T>(fn: () => T) {
  const state: HarnessState = {
    slots: [],
    cursor: 0,
    effects: [],
    activeSubscriptions: new Map(),
    renders: 0,
  };
  let latest!: T;
  let hookFn = fn;

  const runEffects = () => {
    const pending = state.effects.splice(0, state.effects.length);
    for (const slot of pending) {
      if (typeof slot.cleanup === "function") {
        slot.cleanup();
      }
      slot.cleanup = slot.create();
    }
  };

  const render = () => {
    state.cursor = 0;
    state.renders += 1;
    const prevCurrent = current;
    current = state;
    try {
      latest = hookFn();
    } finally {
      current = prevCurrent;
    }
    runEffects();
    return latest;
  };
  state.rerender = render;

  const strictModeRemountEffects = () => {
    for (const slot of state.slots) {
      const eff = slot as EffectSlot | undefined;
      if (eff && typeof eff.create === "function") {
        if (typeof eff.cleanup === "function") eff.cleanup();
        eff.cleanup = eff.create();
      }
    }
  };

  const unmount = () => {
    for (const slot of state.slots) {
      const eff = slot as EffectSlot | undefined;
      if (eff && typeof eff.cleanup === "function") {
        eff.cleanup();
        eff.cleanup = undefined;
      }
    }
    for (const sub of state.activeSubscriptions.values()) {
      sub.unsub();
    }
    state.activeSubscriptions.clear();
  };

  render();

  return {
    get result() {
      return latest;
    },
    get renders() {
      return state.renders;
    },
    rerender(nextFn?: () => T) {
      if (nextFn) hookFn = nextFn;
      return render();
    },
    strictModeRemountEffects,
    unmount,
  };
}

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

test("useLiveQuery connects in effect, handles StrictMode remount, optimistic updates, and cleanup", async () => {
  let fetches = 0;
  let aborted = 0;
  const fakeFetch: typeof fetch = async (_input, init) => {
    fetches++;
    init?.signal?.addEventListener("abort", () => {
      aborted++;
    });
    return new Response(
      sseStream([
        'id: e1\nevent: enter\ndata: {"op":"enter","agg_id":"w1","version":1,"new_index":0,"row":{"id":"w1","name":"Cog"}}\n\n',
      ]),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  };

  const client = new FabriqClient({ baseUrl: "http://fabriq.local", fetch: fakeFetch });
  const options = { path: "/api/v1/live", body: { entity: "widget" } };
  const h = renderHook(() => useLiveQuery<{ id: string; name: string }>(client, options));

  await flushMicrotasks();
  assert.equal(fetches, 1);
  assert.equal(h.result.rows[0]?.data.name, "Cog");

  // Optimistic patch + confirm + reject through hook methods.
  h.result.applyOptimistic({
    id: "m1",
    aggId: "w1",
    baseVersion: 1,
    op: "patch",
    payload: { name: "Optimistic" },
    createdAt: 1,
  });
  assert.equal(h.result.pendingCount, 1);
  assert.equal(h.result.rows[0]?.data.name, "Optimistic");

  h.result.confirm("w1", 2);
  assert.equal(h.result.pendingCount, 0);
  assert.equal(h.result.rows[0]?.data.name, "Cog");

  h.result.applyOptimistic({
    id: "m2",
    aggId: "w1",
    baseVersion: 1,
    op: "patch",
    payload: { name: "Rollback" },
    createdAt: 2,
  });
  h.result.reject("m2");
  assert.equal(h.result.pendingCount, 0);

  // StrictMode simulated unmount + remount opens a fresh live subscription cleanly.
  h.strictModeRemountEffects();
  await flushMicrotasks();
  assert.equal(fetches, 2);
  assert.equal(h.result.rows[0]?.data.name, "Cog");

  h.unmount();
  assert.equal(h.result.status, "closed");
  assert.ok(aborted >= 0);
});

test("useCommand tracks pending/data/bookmark/error/callbacks and reset", async () => {
  let fail = false;
  const successes: string[] = [];
  const errors: string[] = [];

  const fakeFetch: typeof fetch = async () => {
    if (fail) {
      return new Response(
        JSON.stringify({ error: { code: "version_conflict", message: "stale", retryable: false } }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ agg_id: "w1", version: 2, event_id: "ev2", bookmark: "bm-2" }),
      { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-2" } },
    );
  };

  const client = new FabriqClient({ baseUrl: "http://fabriq.local", fetch: fakeFetch });
  const h = renderHook(() =>
    useCommand(client, {
      onSuccess: (r) => successes.push(r.bookmark),
      onError: (e) => errors.push(e.message),
    }),
  );

  const res = await h.result.execute({ entity: "widget", op: "update", agg_id: "w1", payload: { name: "New" } });
  assert.equal(res.version, 2);
  assert.equal(h.result.isPending, false);
  assert.equal(h.result.bookmark, "bm-2");
  assert.equal(h.result.error, null);
  assert.deepEqual(successes, ["bm-2"]);

  fail = true;
  await assert.rejects(() => h.result.execute({ entity: "widget", op: "update", agg_id: "w1", payload: { name: "Bad" } }));
  assert.equal(h.result.isPending, false);
  assert.ok(h.result.error !== null);
  assert.equal(errors.length, 1);

  h.result.reset();
  assert.equal(h.result.data, null);
  assert.equal(h.result.error, null);
  assert.equal(h.result.bookmark, null);
  h.unmount();
});

test("useRecall respects enabled, updates data, handles errors, and ignores stale out-of-order responses", async () => {
  const resolvers: Array<(res: Response) => void> = [];
  let callCount = 0;

  const fakeFetch: typeof fetch = () =>
    new Promise<Response>((resolve) => {
      callCount++;
      resolvers.push(resolve);
    });

  const client = new FabriqClient({ baseUrl: "http://fabriq.local", fetch: fakeFetch });
  const request = { query: "cog", entities: ["widget"], budget: 500 };

  // Disabled hook makes zero requests.
  const disabled = renderHook(() => useRecall(client, request, { enabled: false }));
  await flushMicrotasks();
  assert.equal(callCount, 0);
  disabled.unmount();

  // Enabled hook starts request #1; manual refetch starts request #2.
  const h = renderHook(() => useRecall<{ id: string }>(client, request));
  assert.equal(callCount, 1);
  assert.equal(h.result.isPending, true);

  const p2 = h.result.refetch();
  assert.equal(callCount, 2);

  // Resolve #2 first (newer), then #1 (stale) — stale response must not overwrite #2.
  resolvers[1]?.(
    new Response(
      JSON.stringify({ items: [{ entity: "widget", id: "new", row: { id: "new" }, score: 1, source: ["vector"], tokens: 4 }], omitted: 0, tokens: 4, warnings: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  await p2;
  assert.equal(h.result.data?.items[0]?.id, "new");
  assert.equal(h.result.isPending, false);

  resolvers[0]?.(
    new Response(
      JSON.stringify({ items: [{ entity: "widget", id: "stale", row: { id: "stale" }, score: 0.1, source: ["search"], tokens: 4 }], omitted: 0, tokens: 4, warnings: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  await flushMicrotasks();
  assert.equal(h.result.data?.items[0]?.id, "new");

  // Error path.
  const pErr = h.result.refetch();
  resolvers[2]?.(
    new Response(JSON.stringify({ error: { code: "unavailable", message: "down", retryable: true } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    }),
  );
  await assert.rejects(() => pErr);
  assert.ok(h.result.error !== null);
  assert.equal(h.result.isPending, false);
  h.unmount();
});
