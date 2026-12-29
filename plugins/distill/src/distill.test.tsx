import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import {
  FabriqClient,
  FabriqAdmin,
  HttpTransportError,
  type FabriqTransport,
} from "@fabriq-ai/admin-sdk"
import { distillPlugin, DistillPage } from "./index"

// ---------------------------------------------------------------------------
// Fake transport / client — the distill plugin only uses request()
// (distillMap / distillNode). We route request() by path.
// ---------------------------------------------------------------------------

type RequestOpts = Parameters<FabriqTransport["request"]>[0]

function makeClient(handler: (opts: RequestOpts) => unknown): {
  client: FabriqClient
  request: ReturnType<typeof vi.fn>
} {
  const request = vi.fn(async (opts: RequestOpts) => handler(opts))
  const transport: FabriqTransport = {
    request: request as unknown as FabriqTransport["request"],
    async rawRequest() {
      throw new Error("not used")
    },
    async *stream(): AsyncIterable<unknown> {},
    async fetchBlob() {
      throw new Error("not used")
    },
  }
  return {
    client: new FabriqClient({ baseUrl: "http://test", transport }),
    request,
  }
}

function renderDistill(client: FabriqClient) {
  return render(
    <FabriqAdmin
      client={client}
      plugins={[distillPlugin]}
      loadRemote={vi.fn()}
      initialPath="distill"
    />,
  )
}

// ---------------------------------------------------------------------------
// 1. Plugin metadata
// ---------------------------------------------------------------------------

describe("distillPlugin shape", () => {
  it("has id 'fabriq.distill'", () => {
    expect(distillPlugin.id).toBe("fabriq.distill")
  })
  it("route path is 'distill'", () => {
    expect(distillPlugin.routes?.[0]?.path).toBe("distill")
  })
  it("navItem to is 'distill' with git-merge icon and order 60", () => {
    expect(distillPlugin.navItems?.[0]?.to).toBe("distill")
    expect(distillPlugin.navItems?.[0]?.icon).toBe("git-merge")
    expect(distillPlugin.navItems?.[0]?.order).toBe(60)
  })
})

// ---------------------------------------------------------------------------
// 2. Map + lazy drill-down
// ---------------------------------------------------------------------------

describe("DistillPage — tree drill-down", () => {
  it("renders the root + summary, then lazily expands to children, and a child can expand further", async () => {
    const { client } = makeClient((opts) => {
      const path = opts.path as string
      if (path.endsWith("/distill/map")) {
        return {
          rootId: "digest:2:tenant",
          nodes: [
            {
              id: "digest:2:tenant",
              level: 2,
              childCount: 2,
              summary: "Tenant root summary",
              contentHash: "rootcontent",
              semHash: "rootsem",
            },
          ],
        }
      }
      // The client encodes the id per-segment, KEEPING the colons
      // (digest:2:tenant), so match the raw colon-delimited id in the path.
      if (path.includes("digest:2:tenant")) {
        return {
          node: { id: "digest:2:tenant", level: 2, childCount: 2 },
          summary: "Tenant root summary",
          children: [
            { id: "digest:1:scopeA", kind: "scope", summary: "Scope A summary" },
            { id: "digest:1:scopeB", kind: "scope", summary: "Scope B summary" },
          ],
        }
      }
      if (path.includes("digest:1:scopeA")) {
        return {
          node: { id: "digest:1:scopeA", level: 1, childCount: 1 },
          summary: "Scope A summary",
          children: [
            { id: "digest:0:leaf1", kind: "leaf", summary: "Leaf 1 summary" },
          ],
        }
      }
      return {}
    })
    renderDistill(client)

    // Header + root row both show the root summary; the map node count shows.
    await waitFor(() =>
      expect(screen.getAllByText("Tenant root summary").length).toBeGreaterThan(0),
    )
    await screen.findByText(/1 node/i)

    // The root row carries the level badge.
    expect(screen.getAllByText(/Tenant root/i).length).toBeGreaterThan(0)

    // Expand the root → lazily fetches its 2 L1 children.
    fireEvent.click(screen.getByRole("button", { name: /expand digest:2:tenant/i }))
    await screen.findByText("Scope A summary")
    await screen.findByText("Scope B summary")

    // A child with children can itself be expanded → fetch its leaf.
    fireEvent.click(screen.getByRole("button", { name: /expand digest:1:scopeA/i }))
    await screen.findByText("Leaf 1 summary")
  })
})

// ---------------------------------------------------------------------------
// 3. Empty map → friendly empty state
// ---------------------------------------------------------------------------

describe("DistillPage — empty", () => {
  it("shows the friendly empty state when the map has no nodes", async () => {
    const { client } = makeClient((opts) => {
      const path = opts.path as string
      if (path.endsWith("/distill/map")) {
        return { rootId: "digest:2:tenant", nodes: [] }
      }
      return {}
    })
    renderDistill(client)

    await screen.findByText(/No distillation data yet/i)
    // No scary error alert.
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 4. 501 → not-configured state
// ---------------------------------------------------------------------------

describe("DistillPage — 501 not configured", () => {
  it("renders the friendly 'not configured' card when the plane is off", async () => {
    const { client } = makeClient(() => {
      throw new HttpTransportError(501, '{"error":"distillation not configured"}')
    })
    renderDistill(client)

    await waitFor(() =>
      expect(screen.getAllByText(/not configured/i).length).toBeGreaterThan(0),
    )
  })
})

describe("DistillPage — Merkle diff pin and SemHash resolve", () => {
  it("pins Merkle snapshot, shows short-circuit counts, and resolves SemHash neighbors", async () => {
    const { client, request } = makeClient((opts) => {
      const path = opts.path as string
      if (path.endsWith("/distill/map")) {
        const hasKnown = Boolean(opts.query?.knownHashes)
        return {
          rootId: "digest:2:tenant",
          nodes: [
            {
              id: "digest:2:tenant",
              level: 2,
              childCount: 1,
              tokens: 42,
              summary: "Tenant root summary",
              contentHash: "hroot",
              semHash: "0000000000000001",
              unchanged: hasKnown,
            },
          ],
        }
      }
      if (path.includes("/distill/resolve/")) {
        return {
          near: [
            {
              node: {
                id: "digest:1:scope:site:s1",
                level: 1,
                kind: "scope",
                scopeId: "s1",
                contentHash: "hscope",
                semHash: "0000000000000003",
              },
              hammingBits: 1,
            },
          ],
        }
      }
      return {}
    })
    renderDistill(client)

    await screen.findByText(/42 tok/i)

    // Pin Merkle snapshot -> refetches map with knownHashes and shows Short-circuited.
    fireEvent.click(screen.getByRole("button", { name: /pin merkle snapshot/i }))
    await screen.findByText(/1 \/ 1 short-circuited/i)
    await screen.findByText("Short-circuited")
    expect(request.mock.calls.some((c: RequestOpts[]) => Boolean(c[0]?.query?.knownHashes))).toBe(true)

    // Click Resolve on SemHash chip -> shows Semantic Neighbors card.
    fireEvent.click(screen.getByRole("button", { name: /resolve semhash 0000000000000001/i }))
    await screen.findByText(/Semantic Neighbors/i)
    await screen.findByText(/digest:1:scope:site:s1/i)
    await screen.findByText(/1 bit/i)
  })

  it("loads a shadow lens and runs incremental reground deltas", async () => {
    const { client, request } = makeClient((opts: RequestOpts) => {
      if (opts.path.endsWith("/distill/map")) {
        return { rootId: "digest:2:tenant", nodes: [{ id: "digest:2:tenant", level: 2, kind: "tenant", summary: "live root", contentHash: "h1", semHash: "0001" }] }
      }
      if (opts.path.endsWith("/distill/lenses/security/map")) {
        return { rootId: "digest:2:tenant", nodes: [{ id: "digest:2:tenant", level: 2, kind: "tenant", summary: "security lens root", contentHash: "lh1", semHash: "0002" }] }
      }
      if (opts.path.endsWith("/distill/reground")) {
        return {
          changed: [],
          deleted: [],
          unchanged: 1,
          tokens: 0,
          omitted: 0,
          nextCursor: "cur-2",
          markdown: "## Context Delta (0 Changed, 0 Deleted, 1 Unchanged)",
        }
      }
      return {}
    })
    renderDistill(client)

    await screen.findAllByText("live root")

    fireEvent.change(screen.getByLabelText(/shadow lens/i), { target: { value: "security" } })
    fireEvent.click(screen.getByRole("button", { name: /load lens/i }))
    await screen.findAllByText("security lens root")

    fireEvent.click(screen.getByRole("button", { name: /run reground delta/i }))
    await screen.findByTestId("distill-reground-card")
    await screen.findByText(/Context Delta \(0 Changed, 0 Deleted, 1 Unchanged\)/)
    expect(request.mock.calls.some((c: RequestOpts[]) => c[0]?.path.endsWith("/distill/reground"))).toBe(true)
  })
})

void DistillPage
