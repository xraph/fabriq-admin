import assert from "node:assert/strict";
import test from "node:test";

import {
  createCommandController,
  createLiveQueryStore,
  createRecallController,
  createRegroundController,
} from "../src/store.ts";

test("createCommandController tracks pending, success, error, callbacks, and reset", async () => {
  const events: string[] = [];
  let shouldFail = false;
  const ctrl = createCommandController(
    {
      bookmark: "bm-0",
      exec: async () => {
        if (shouldFail) {
          throw new Error("boom");
        }
        return { agg_id: "w1", version: 1, event_id: "e1", bookmark: "bm-1" };
      },
    },
    () => ({
      onSuccess: () => events.push("ok"),
      onError: () => events.push("err"),
    }),
  );

  const seen: boolean[] = [];
  const unsub = ctrl.store.subscribe(() => seen.push(ctrl.store.getSnapshot().isPending));

  const res = await ctrl.execute({ entity: "widget", op: "create", payload: { name: "A" } });
  assert.equal(res.bookmark, "bm-1");
  assert.equal(ctrl.store.getSnapshot().bookmark, "bm-1");
  assert.deepEqual(seen, [true, false]);
  assert.deepEqual(events, ["ok"]);

  shouldFail = true;
  await assert.rejects(() => ctrl.execute({ entity: "widget", op: "delete", agg_id: "w1" }), /boom/);
  assert.equal(ctrl.store.getSnapshot().error?.message, "boom");
  assert.equal(ctrl.store.getSnapshot().isPending, false);
  assert.deepEqual(events, ["ok", "err"]);

  ctrl.reset();
  assert.equal(ctrl.store.getSnapshot().data, null);
  assert.equal(ctrl.store.getSnapshot().error, null);
  unsub();
});

test("createLiveQueryStore forwards subscription snapshots and cleans up on unmount", () => {
  let closed = false;
  let listener: (() => void) | null = null;
  let snap = {
    rows: [{ id: "w1", version: 1, data: { name: "A" } }],
    lastEventId: "1",
    bookmark: "bm-1",
    status: "live" as const,
    error: null,
    pendingCount: 0,
    fromCache: false,
  };

  const lqs = createLiveQueryStore(
    {
      bookmark: "bm-0",
      subscribe: () => ({
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listener = fn;
          return () => {
            listener = null;
          };
        },
        close: () => {
          closed = true;
        },
        reconnect: async () => undefined,
        applyOptimistic: () => undefined,
        confirm: () => undefined,
        reject: () => undefined,
        ready: Promise.resolve(),
      }),
    },
    () => ({ path: "/api/v1/live" }),
    { ...snap, rows: [], status: "idle" },
  );

  const unmount = lqs.mount();
  assert.equal(lqs.store.getSnapshot().status, "live");
  assert.equal(lqs.store.getSnapshot().rows.length, 1);

  snap = { ...snap, rows: [], status: "closed" };
  listener?.();
  assert.equal(lqs.store.getSnapshot().status, "closed");

  unmount();
  assert.equal(closed, true);
  assert.equal(listener, null);
});

test("createRecallController ignores stale out-of-order responses", async () => {
  const resolvers: Array<(value: { items: []; omitted: number; tokens: number; warnings: string[] }) => void> = [];
  const ctrl = createRecallController(
    {
      recall: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    },
    () => ({ query: "pumps", entities: ["asset"] }),
  );

  const p1 = ctrl.refetch();
  const p2 = ctrl.refetch();

  // Resolve newer request first with tokens=20, then older stale request with tokens=10.
  resolvers[1]?.({ items: [], omitted: 0, tokens: 20, warnings: [] });
  await p2;
  assert.equal(ctrl.store.getSnapshot().data?.tokens, 20);

  resolvers[0]?.({ items: [], omitted: 0, tokens: 10, warnings: [] });
  await p1;
  assert.equal(ctrl.store.getSnapshot().data?.tokens, 20);

  // Cancel prevents an in-flight response from mutating store state.
  const p3 = ctrl.refetch();
  ctrl.cancel();
  resolvers[2]?.({ items: [], omitted: 0, tokens: 99, warnings: [] });
  await p3;
  assert.equal(ctrl.store.getSnapshot().data?.tokens, 20);
});

test("createRegroundController tracks cursor progression and resets cleanly", async () => {
  const seenCursors: Array<string | undefined> = [];
  let turn = 0;
  const ctrl = createRegroundController({
    reground: async (req) => {
      seenCursors.push(req.cursor);
      turn += 1;
      return {
        changed: [],
        deleted: [],
        unchanged: turn,
        tokens: 0,
        omitted: 0,
        nextCursor: `cur-${turn}`,
        markdown: `## Turn ${turn}`,
      };
    },
  });

  const d1 = await ctrl.reground({ scope: "s1" });
  assert.equal(d1.nextCursor, "cur-1");
  assert.equal(ctrl.store.getSnapshot().cursor, "cur-1");

  const d2 = await ctrl.reground({ scope: "s1" });
  assert.equal(d2.nextCursor, "cur-2");
  assert.deepEqual(seenCursors, [undefined, "cur-1"]);

  ctrl.reset();
  assert.equal(ctrl.store.getSnapshot().cursor, null);
  assert.equal(ctrl.store.getSnapshot().data, null);
});
