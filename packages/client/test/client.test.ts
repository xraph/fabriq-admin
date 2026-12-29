import assert from "node:assert/strict";
import test from "node:test";

import {
  FabriqClient,
  FabriqError,
  IndexedDBCache,
  LiveWindow,
  MemoryCache,
  OptimisticOverlay,
  createDefaultCache,
  parseSSEChunk,
} from "../src/index.ts";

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

function createFakeIDBFactory(): IDBFactory {
  const store = new Map<string, unknown>();
  const makeRequest = <T>(executor: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    transaction: () => {
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        error: null,
        objectStore: () => ({
          get: (key: string) => makeRequest(() => store.get(key) ?? undefined),
          put: (value: unknown, key: string) =>
            makeRequest(() => {
              store.set(key, structuredClone(value));
              queueMicrotask(() => tx.oncomplete?.());
              return key;
            }),
          delete: (key: string) =>
            makeRequest(() => {
              store.delete(key);
              queueMicrotask(() => tx.oncomplete?.());
              return undefined;
            }),
          clear: () =>
            makeRequest(() => {
              store.clear();
              queueMicrotask(() => tx.oncomplete?.());
              return undefined;
            }),
        }),
      };
      return tx;
    },
  };

  return {
    open: () => {
      const req = {
        result: db,
        error: null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.(new Event("upgradeneeded"));
        req.onsuccess?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

test("LiveWindow deterministically reduces snapshot, enter, move, update, leave, and reset", () => {
  const win = new LiveWindow<{ id: string; rank: number }>();

  assert.equal(
    win.apply({
      op: "snapshot",
      stream_id: "10-0",
      rows: [
        { agg_id: "a", version: 1, row: { id: "a", rank: 1 } },
        { agg_id: "b", version: 1, row: { id: "b", rank: 2 } },
      ],
    }),
    true,
  );
  assert.deepEqual(
    win.rows.map((r) => r.aggId),
    ["a", "b"],
  );
  assert.equal(win.lastEventId, "10-0");
  const revAfterSnap = win.revision;

  win.apply({
    op: "enter",
    agg_id: "c",
    version: 1,
    new_index: 1,
    row: { id: "c", rank: 1.5 },
    stream_id: "11-0",
  });
  assert.deepEqual(
    win.rows.map((r) => r.aggId),
    ["a", "c", "b"],
  );
  assert.ok(win.revision > revAfterSnap);

  // Duplicate enter at same version is ignored.
  const revBeforeDup = win.revision;
  assert.equal(
    win.apply({
      op: "enter",
      agg_id: "c",
      version: 1,
      new_index: 0,
      row: { id: "c", rank: 1.5 },
      stream_id: "11-0",
    }),
    false,
  );
  assert.equal(win.revision, revBeforeDup);

  // Move b -> 0 at version 2.
  win.apply({
    op: "move",
    agg_id: "b",
    version: 2,
    old_index: 2,
    new_index: 0,
    row: { id: "b", rank: 0 },
    stream_id: "12-0",
  });
  assert.deepEqual(
    win.rows.map((r) => r.aggId),
    ["b", "a", "c"],
  );

  // Stale update ignored, but lastEventId still advances.
  assert.equal(
    win.apply({
      op: "update",
      agg_id: "b",
      version: 1,
      row: { id: "b", rank: 999 },
      stream_id: "13-0",
    }),
    false,
  );
  assert.equal(win.rows[0]?.data.rank, 0);
  assert.equal(win.lastEventId, "13-0");

  // Additive field delta update.
  assert.equal(
    win.apply({
      op: "update",
      agg_id: "b",
      version: 3,
      changes: { rank: -5 },
      stream_id: "14-0",
    }),
    true,
  );
  assert.equal(win.rows[0]?.data.rank, -5);

  win.apply({ op: "leave", agg_id: "a", stream_id: "15-0" });
  assert.deepEqual(
    win.rows.map((r) => r.aggId),
    ["b", "c"],
  );

  win.apply({ op: "reset", stream_id: "16-0" });
  assert.equal(win.rows.length, 0);
  assert.equal(win.lastEventId, "16-0");
});

test("OptimisticOverlay applies create/update/patch/delete and reconciles by (aggId, version)", () => {
  const overlay = new OptimisticOverlay<{ id: string; name: string; count: number }>();
  const baseRows = [
    { aggId: "a", version: 2, data: { id: "a", name: "Alpha", count: 1 } },
    { aggId: "b", version: 1, data: { id: "b", name: "Beta", count: 2 } },
  ];

  overlay.add({
    id: "m1",
    aggId: "a",
    baseVersion: 2,
    op: "patch",
    payload: { count: 99 },
    createdAt: 1,
  });
  overlay.add({
    id: "m2",
    aggId: "b",
    baseVersion: 1,
    op: "delete",
    createdAt: 2,
  });
  overlay.add({
    id: "m3",
    aggId: "c",
    baseVersion: 0,
    op: "create",
    payload: { id: "c", name: "Gamma", count: 3 },
    createdAt: 3,
  });

  const projected = overlay.project(baseRows);
  assert.deepEqual(
    projected.map((r) => r.aggId),
    ["a", "c"],
  );
  assert.equal(projected[0]?.data.count, 99);
  assert.equal(projected[0]?.optimistic, true);
  assert.equal(projected[1]?.optimistic, true);
  assert.equal(overlay.pendingCount, 3);

  // Confirming a at version 3 clears m1 (baseVersion 2 < 3).
  overlay.reconcile("a", 3);
  assert.equal(overlay.pendingCount, 2);

  // Rejecting m2 restores b.
  overlay.reject("m2");
  assert.equal(overlay.pendingCount, 1);

  const after = overlay.project([
    { aggId: "a", version: 3, data: { id: "a", name: "Alpha", count: 100 } },
    { aggId: "b", version: 1, data: { id: "b", name: "Beta", count: 2 } },
  ]);
  assert.deepEqual(
    after.map((r) => r.aggId),
    ["a", "b", "c"],
  );
  assert.equal(after[0]?.data.count, 100);
  assert.equal(after[0]?.optimistic, undefined);

  // Server row at version 1 supersedes optimistic create with baseVersion 0.
  const reconciled = overlay.project([
    { aggId: "a", version: 3, data: { id: "a", name: "Alpha", count: 100 } },
    { aggId: "c", version: 1, data: { id: "c", name: "Gamma Server", count: 3 } },
  ]);
  assert.equal(reconciled.find((r) => r.aggId === "c")?.data.name, "Gamma Server");
  assert.equal(reconciled.find((r) => r.aggId === "c")?.optimistic, undefined);
});

test("MemoryCache, IndexedDBCache, and createDefaultCache persist entries safely", async () => {
  const mem = new MemoryCache();
  await mem.set("q1", {
    rows: [{ aggId: "a", version: 1, data: { id: "a" } }],
    lastEventId: "evt-1",
    bookmark: "bm-1",
    updatedAt: 100,
  });
  const got = await mem.get<{ id: string }>("q1");
  assert.equal(got?.lastEventId, "evt-1");
  assert.equal(got?.bookmark, "bm-1");

  await mem.delete("q1");
  assert.equal(await mem.get("q1"), null);

  const idb = new IndexedDBCache({ idbFactory: createFakeIDBFactory() });
  await idb.set("q2", {
    rows: [{ aggId: "b", version: 2, data: { id: "b" } }],
    lastEventId: "evt-2",
    bookmark: "bm-2",
    updatedAt: 200,
  });
  const gotIdb = await idb.get<{ id: string }>("q2");
  assert.equal(gotIdb?.lastEventId, "evt-2");
  assert.equal(gotIdb?.rows[0]?.aggId, "b");
  await idb.clear();
  assert.equal(await idb.get("q2"), null);

  assert.ok(createDefaultCache() instanceof MemoryCache);
});

test("parseSSEChunk buffers split frames cleanly", () => {
  const first = parseSSEChunk("id: 1\nevent: enter\ndata: {\"op\":\"enter\",");
  assert.equal(first.events.length, 0);
  const second = parseSSEChunk(`${first.rest}"agg_id\":\"x\"}\n\n: heartbeat\n\n`);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.id, "1");
  assert.equal(second.events[0]?.event, "enter");
});

test("FabriqClient propagates bookmarks, parses FabriqError, and catches up via Last-Event-ID", async () => {
  const seenHeaders: Headers[] = [];
  const cache = new MemoryCache();
  await cache.set("widgets", {
    rows: [{ aggId: "w1", version: 1, data: { id: "w1", name: "Old" } }],
    lastEventId: "evt-5",
    bookmark: "bm-0",
    updatedAt: 1,
  });

  let call = 0;
  const fakeFetch: typeof fetch = async (_input, init) => {
    const h = new Headers(init?.headers);
    seenHeaders.push(h);
    call++;
    if (call === 1) {
      return new Response(
        JSON.stringify({ agg_id: "w1", version: 2, event_id: "e2", bookmark: "bm-2" }),
        { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-2" } },
      );
    }
    if (call === 2) {
      return new Response(
        sseStream([
          "id: evt-6\n",
          'event: update\ndata: {"op":"update","agg_id":"w1","version":2,"row":{"id":"w1","name":"New"}}\n\n',
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }
    return new Response(
      JSON.stringify({
        error: { code: "version_conflict", message: "conflict", entity: "widget", id: "w1", retryable: false },
      }),
      { status: 409, headers: { "Content-Type": "application/json" } },
    );
  };

  const client = new FabriqClient({
    baseUrl: "http://fabriq.local",
    bearerToken: "tok",
    tenantId: "t1",
    cache,
    fetch: fakeFetch,
  });

  const execRes = await client.exec({ entity: "widget", op: "update", agg_id: "w1", payload: { name: "New" } });
  assert.equal(execRes.bookmark, "bm-2");
  assert.equal(client.bookmark, "bm-2");

  const sub = client.subscribe<{ id: string; name: string }>({
    path: "/api/v1/live",
    body: { entity: "widget" },
    cacheKey: "widgets",
  });
  await sub.ready;

  assert.equal(seenHeaders[1]?.get("last-event-id"), "evt-5");
  assert.equal(seenHeaders[1]?.get("x-fabriq-bookmark"), "bm-2");
  assert.equal(sub.getSnapshot().rows[0]?.data.name, "New");
  assert.equal(sub.getSnapshot().lastEventId, "evt-6");

  const persisted = await cache.get<{ id: string; name: string }>("widgets");
  assert.equal(persisted?.lastEventId, "evt-6");
  assert.equal(persisted?.rows[0]?.data.name, "New");

  await assert.rejects(
    () => client.exec({ entity: "widget", op: "update", agg_id: "w1", payload: { name: "Stale" } }),
    (err: unknown) =>
      err instanceof FabriqError && err.status === 409 && err.code === "version_conflict" && err.entity === "widget",
  );
  sub.close();
});

test("FabriqClient serializes patch, idempotencyKey, and causation metadata", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const fakeFetch: typeof fetch = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({ agg_id: "w1", version: 2, event_id: "e2", bookmark: "bm-3" }),
      { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-3" } },
    );
  };
  const client = new FabriqClient({ baseUrl: "http://fabriq.local", tenantId: "t1", fetch: fakeFetch });
  await client.exec({
    entity: "widget",
    op: "patch",
    agg_id: "w1",
    patch: { name: "Patched" },
    idempotencyKey: "idem-9",
    actorId: "u1",
    causationId: "c1",
    correlationId: "r1",
  });
  assert.deepEqual(capturedBody, {
    entity: "widget",
    op: "patch",
    agg_id: "w1",
    patch: { name: "Patched" },
    idempotency_key: "idem-9",
    actor_id: "u1",
    causation_id: "c1",
    correlation_id: "r1",
  });
});

test("FabriqClient sends recall explain flag and preserves explanation metadata", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const fakeFetch: typeof fetch = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        items: [
          {
            entity: "widget",
            id: "w1",
            row: { name: "Pump" },
            score: 0.032,
            source: ["search"],
            tokens: 10,
            explain: { totalScore: 0.032, channels: [] },
          },
        ],
        omitted: 0,
        tokens: 10,
        warnings: [],
        explanation: { rrfK: 60, channels: [] },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const client = new FabriqClient({ baseUrl: "http://fabriq.local", tenantId: "t1", fetch: fakeFetch });
  const pack = await client.recall({ query: "pump", entities: ["widget"], explain: true });
  assert.equal(capturedBody?.explain, true);
  assert.deepEqual(pack.explanation, { rrfK: 60, channels: [] });
  assert.deepEqual(pack.items[0]?.explain, { totalScore: 0.032, channels: [] });
});

test("FabriqClient supports string altitude, recall format, and reground()", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    if (String(url).endsWith("/api/v1/reground")) {
      return new Response(
        JSON.stringify({
          changed: [{ node: { id: "digest:1:scope:site:s1", level: 1, kind: "scope", contentHash: "h1", semHash: "01", tokens: 12 }, summary: "ok" }],
          deleted: ["digest:0:note:old"],
          unchanged: 3,
          tokens: 12,
          omitted: 0,
          nextCursor: "cur-2",
          markdown: "## Context Delta",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        items: [],
        omitted: 0,
        tokens: 0,
        warnings: [],
        formatted: "## Authoritative Records",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const client = new FabriqClient({ baseUrl: "http://fabriq.local", tenantId: "t1", fetch: fakeFetch });
  const pack = await client.recall({ query: "pump", altitude: "foveated", format: "markdown" });
  assert.equal(calls[0]?.body.altitude, "foveated");
  assert.equal(calls[0]?.body.format, "markdown");
  assert.equal(pack.formatted, "## Authoritative Records");

  const delta = await client.reground({ cursor: "cur-1", scope: "s1", budget: 500 });
  assert.equal(calls[1]?.url, "http://fabriq.local/api/v1/reground");
  assert.deepEqual(calls[1]?.body, { cursor: "cur-1", scope: "s1", budget: 500 });
  assert.equal(delta.nextCursor, "cur-2");
  assert.equal(delta.unchanged, 3);
  assert.deepEqual(delta.deleted, ["digest:0:note:old"]);
});

test("LiveWindow deduplicates enter when only row.id is present", () => {
  const win = new LiveWindow<{ id: string; name: string }>();
  assert.equal(win.apply({ op: "enter", version: 1, new_index: 0, row: { id: "r1", name: "One" } }), true);
  assert.equal(win.apply({ op: "enter", version: 1, new_index: 0, row: { id: "r1", name: "One" } }), false);
  assert.equal(win.rows.length, 1);
  assert.equal(win.rows[0]?.aggId, "r1");

  assert.equal(win.apply({ op: "update", version: 2, row: { id: "r1", name: "Two" } }), true);
  assert.equal(win.rows[0]?.data.name, "Two");
  assert.equal(win.apply({ op: "leave", row: { id: "r1", name: "Two" } }), true);
  assert.equal(win.rows.length, 0);
});

test("FabriqClient subscribe flushes EOF frame, reconciles delta.id optimistic overlay, rejects, and reconnects", async () => {
  const seenLastEventIds: (string | null)[] = [];
  let call = 0;

  const fakeFetch: typeof fetch = async (_input, init) => {
    const h = new Headers(init?.headers);
    seenLastEventIds.push(h.get("last-event-id"));
    call++;
    if (call === 1) {
      // Final SSE frame omits trailing \n\n before EOF.
      return new Response(
        sseStream([
          'id: evt-1\nevent: enter\ndata: {"op":"enter","id":"w1","version":1,"new_index":0,"row":{"id":"w1","name":"Base"}}',
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }
    // Second connection (reconnect) sends a delta using top-level `id` (not `agg_id`)
    // at version 2 (same row payload already superseded? Test reconciliation emit when win.apply returns false!).
    return new Response(
      sseStream([
        'id: evt-2\nevent: enter\ndata: {"op":"enter","id":"w1","version":1,"new_index":0,"row":{"id":"w1","name":"Base"}}\n\n',
      ]),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  };

  const client = new FabriqClient({ baseUrl: "http://fabriq.local", fetch: fakeFetch });
  const sub = client.subscribe<{ id: string; name: string }>({
    path: "/api/v1/live",
    body: { entity: "widget" },
  });
  await sub.ready;

  // EOF flush delivered w1.
  assert.equal(sub.getSnapshot().rows.length, 1);
  assert.equal(sub.getSnapshot().rows[0]?.data.name, "Base");
  assert.equal(sub.getSnapshot().lastEventId, "evt-1");

  // Apply optimistic patch and reject it.
  sub.applyOptimistic({
    id: "m-reject",
    aggId: "w1",
    baseVersion: 1,
    op: "patch",
    payload: { name: "WillRollback" },
    createdAt: 1,
  });
  assert.equal(sub.getSnapshot().pendingCount, 1);
  assert.equal(sub.getSnapshot().rows[0]?.data.name, "WillRollback");
  sub.reject("m-reject");
  assert.equal(sub.getSnapshot().pendingCount, 0);
  assert.equal(sub.getSnapshot().rows[0]?.data.name, "Base");

  // Apply optimistic create with baseVersion 0; reconnect receives duplicate enter for `id: "w1"` at version 1
  // where win.apply returns false, yet overlay.reconcile("w1", 1) must still clear & emit.
  let notifications = 0;
  const unsub = sub.subscribe(() => {
    notifications++;
  });
  sub.applyOptimistic({
    id: "m-reconcile",
    aggId: "w1",
    baseVersion: 0,
    op: "patch",
    payload: { name: "StaleOptimistic" },
    createdAt: 2,
  });
  assert.equal(sub.getSnapshot().pendingCount, 1);

  const beforeReconnect = notifications;
  await sub.reconnect();
  unsub();

  assert.equal(seenLastEventIds[0], null);
  assert.equal(seenLastEventIds[1], "evt-1");
  assert.equal(sub.getSnapshot().pendingCount, 0);
  assert.ok(notifications > beforeReconnect, "expected subscriber notification when optimistic mutation reconciled");
  sub.close();
});

test("FabriqClient execBatch, get, list, and recall propagate bookmarks and return typed shapes", async () => {
  const seenPaths: string[] = [];
  const seenBookmarks: (string | null)[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    seenPaths.push(url.pathname);
    seenBookmarks.push(new Headers(init?.headers).get("x-fabriq-bookmark"));

    if (url.pathname === "/api/v1/exec-batch") {
      return new Response(
        JSON.stringify({
          results: [{ agg_id: "w1", version: 1, event_id: "e1", bookmark: "bm-batch" }],
          bookmark: "bm-batch",
        }),
        { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-batch" } },
      );
    }
    if (url.pathname === "/api/v1/query/get") {
      return new Response(
        JSON.stringify({ entity: "widget", id: "w1", row: { id: "w1", name: "Cog" } }),
        { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-batch" } },
      );
    }
    if (url.pathname === "/api/v1/query/list") {
      return new Response(
        JSON.stringify({ entity: "widget", rows: [{ id: "w1", name: "Cog" }], count: 1 }),
        { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-batch" } },
      );
    }
    return new Response(
      JSON.stringify({
        items: [{ entity: "widget", id: "w1", row: { id: "w1" }, score: 0.9, source: ["search"], tokens: 5 }],
        omitted: 0,
        tokens: 5,
        warnings: [],
      }),
      { status: 200, headers: { "Content-Type": "application/json", "X-Fabriq-Bookmark": "bm-batch" } },
    );
  };

  const client = new FabriqClient({ baseUrl: "http://fabriq.local", fetch: fakeFetch });
  const batch = await client.execBatch([{ entity: "widget", op: "create", payload: { name: "Cog" } }]);
  assert.equal(batch.results.length, 1);
  assert.equal(client.bookmark, "bm-batch");

  const got = await client.get<{ id: string; name: string }>("widget", "w1");
  assert.equal(got.row.name, "Cog");

  const listed = await client.list<{ id: string; name: string }>({
    entity: "widget",
    where: [{ column: "name", op: "eq", value: "Cog" }],
    order_by: "name ASC",
    limit: 5,
  });
  assert.equal(listed.count, 1);
  assert.equal(listed.rows[0]?.id, "w1");

  const pack = await client.recall<{ id: string }>({ query: "cog", entities: ["widget"], budget: 500, k: 3 });
  assert.equal(pack.items.length, 1);
  assert.deepEqual(pack.items[0]?.source, ["search"]);

  assert.deepEqual(seenPaths, [
    "/api/v1/exec-batch",
    "/api/v1/query/get",
    "/api/v1/query/list",
    "/api/v1/recall",
  ]);
  assert.deepEqual(seenBookmarks, [null, "bm-batch", "bm-batch", "bm-batch"]);
});
