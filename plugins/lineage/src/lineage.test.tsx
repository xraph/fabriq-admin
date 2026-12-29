import type { ReactNode } from "react"
import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import {
  FabriqClient,
  FabriqProvider,
  HttpTransportError,
  PluginHostContext,
  type FabriqTransport,
  type PluginHostValue,
  type RawRequestOptions,
  type RawResponse,
} from "@fabriq-ai/admin-sdk"
import {
  lineagePlugin,
  LineagePage,
  RecallExplainPanel,
  type LineageReport,
  type RecallExplainPack,
} from "./index"

function makeClient(opts: {
  request?: (o: Parameters<FabriqTransport["request"]>[0]) => unknown
  rawRequest?: (o: RawRequestOptions) => RawResponse
}) {
  const request = vi.fn(async (o: Parameters<FabriqTransport["request"]>[0]) =>
    opts.request ? opts.request(o) : {},
  )
  const rawRequest = vi.fn(async (o: RawRequestOptions): Promise<RawResponse> =>
    opts.rawRequest
      ? opts.rawRequest(o)
      : {
          status: 200,
          ok: true,
          statusText: "OK",
          headers: {},
          durationMs: 4,
          bodyText: "{}",
          json: {},
        },
  )
  const transport: FabriqTransport = {
    request: request as unknown as FabriqTransport["request"],
    rawRequest,
    async *stream(): AsyncIterable<unknown> {},
    async fetchBlob() {
      throw new Error("not used")
    },
  }
  return {
    client: new FabriqClient({ baseUrl: "http://test", transport }),
    request,
    rawRequest,
  }
}

function wrap(node: ReactNode, client: FabriqClient, navigate = vi.fn()) {
  const host = { navigate } as unknown as PluginHostValue
  return render(
    <FabriqProvider client={client}>
      <PluginHostContext.Provider value={host}>{node}</PluginHostContext.Provider>
    </FabriqProvider>,
  )
}

const SAMPLE_LINEAGE: LineageReport = {
  entity: "widget",
  id: "w-1",
  truthVersion: 3,
  overallStatus: "lagging",
  maxVersionLag: 2,
  checkedAt: "2026-12-29T19:00:00Z",
  stages: [
    { plane: "relational", status: "synced", version: 3, versionLag: 0 },
    { plane: "outbox", status: "synced", version: 3, versionLag: 0, lagMs: 12, eventVersion: "01EV3" },
    { plane: "graph", status: "synced", version: 3, versionLag: 0, targetName: "tenant_v2" },
    { plane: "search", status: "lagging", version: 1, versionLag: 2, targetName: "idx_v1" },
    { plane: "vector", status: "synced", versionLag: 0, detail: { dims: 3 } },
    { plane: "distill", status: "not_applicable", versionLag: 0 },
  ],
  events: [
    {
      id: "01EV3",
      version: 3,
      type: "widget.updated",
      at: "2026-12-29T18:59:59Z",
      published: true,
      publishedAt: "2026-12-29T18:59:59.012Z",
      streamId: "1700000000-0",
      relayLagMs: 12,
    },
  ],
}

const SAMPLE_EXPLAIN: RecallExplainPack = {
  items: [
    {
      entity: "gsite",
      id: "s-1",
      score: 0.032,
      source: ["graph", "vector"],
      tokens: 24,
      explain: {
        totalScore: 0.032,
        channels: [
          { channel: "graph", rank: 1, weight: 1, contribution: 0.01639 },
          { channel: "vector", rank: 2, weight: 1, contribution: 0.01613 },
        ],
        graphPaths: [
          { seedEntity: "gasset", seedId: "a-1", rel: "LOCATED_AT", direction: "out", hops: 2 },
        ],
      },
    },
  ],
  omitted: 1,
  tokens: 24,
  explanation: {
    rrfK: 60,
    channels: [
      { channel: "vector", durationMs: 4, durationNs: 4_000_000, candidates: 3 },
      { channel: "search", durationMs: 2, durationNs: 2_000_000, candidates: 1 },
      { channel: "graph", durationMs: 1, durationNs: 1_000_000, candidates: 2 },
      { channel: "hydrate", durationMs: 0, durationNs: 500_000, candidates: 2 },
    ],
    seeds: [{ entity: "gasset", id: "a-1", score: 0.01639 }],
    altitude: { requested: "auto", resolved: "scope", entityTokens: 300, backboneTokens: 80, budget: 200 },
    budget: { budget: 200, usedTokens: 24, keptItems: 1, budgetDrops: 1 },
    prunedItems: [
      { entity: "gasset", id: "a-1", reason: "digest_cover", coveredBy: "digest:1:scope:x", coverKind: "scope", tokens: 300 },
    ],
  },
}

describe("lineagePlugin metadata", () => {
  it("declares id, nav item, and route", () => {
    expect(lineagePlugin.id).toBe("fabriq.lineage")
    expect(lineagePlugin.navItems?.[0]?.to).toBe("lineage")
    expect(lineagePlugin.routes?.[0]?.path).toBe("lineage")
  })
})

describe("LineagePage", () => {
  it("fetches GET /lineage/:entity/:id and renders waterfall stages and outbox events", async () => {
    const { client, rawRequest } = makeClient({
      rawRequest: () => ({
        status: 200,
        ok: true,
        statusText: "OK",
        headers: {},
        durationMs: 7,
        bodyText: JSON.stringify(SAMPLE_LINEAGE),
        json: SAMPLE_LINEAGE,
      }),
    })
    const { container } = wrap(<LineagePage initialEntity="widget" initialId="w-1" />, client)

    fireEvent.click(screen.getByRole("button", { name: "Inspect lineage" }))
    await waitFor(() =>
      expect(rawRequest).toHaveBeenCalledWith({
        method: "GET",
        path: "http://test/lineage/widget/w-1",
      }),
    )

    await waitFor(() =>
      expect(container.querySelector('[data-lineage-overall-status="lagging"]')).toBeTruthy(),
    )
    expect(container.querySelector('[data-lineage-summary]')?.textContent).toContain("v3")
    expect(container.querySelector('[data-lineage-max-lag]')?.textContent).toBe("2")
    for (const plane of ["relational", "outbox", "graph", "search", "vector", "distill"]) {
      expect(container.querySelector(`[data-lineage-stage="${plane}"]`)).toBeTruthy()
    }
    expect(container.querySelector('[data-lineage-event="01EV3"]')).toBeTruthy()
  })

  it("handles 404 entity not found", async () => {
    const { client } = makeClient({
      rawRequest: () => ({
        status: 404,
        ok: false,
        statusText: "Not Found",
        headers: {},
        durationMs: 2,
        bodyText: "",
      }),
    })
    wrap(<LineagePage initialEntity="widget" initialId="missing" />, client)

    fireEvent.click(screen.getByRole("button", { name: "Inspect lineage" }))
    await screen.findByText(/was not found/i)
  })
})

describe("RecallExplainPanel", () => {
  it("renders latency bars, altitude, budget, RRF contributions, graph path, and pruned items", () => {
    const { client } = makeClient({})
    const { container } = wrap(<RecallExplainPanel initialPack={SAMPLE_EXPLAIN} hideForm />, client)

    expect(container.querySelector('[data-explain-channel="vector"]')).toBeTruthy()
    expect(container.querySelector('[data-explain-channel="graph"]')).toBeTruthy()
    expect(container.querySelector('[data-explain-altitude]')?.textContent).toContain("scope")
    expect(container.querySelector('[data-explain-budget]')?.textContent).toContain("24 / 200")
    expect(container.querySelector('[data-explain-score="graph"]')?.textContent).toContain("#1")
    expect(container.querySelector('[data-explain-graph-path]')?.textContent).toContain("LOCATED_AT")
    expect(container.querySelector('[data-explain-pruned="digest_cover"]')?.textContent).toContain(
      "digest:1:scope:x",
    )
  })

  it("sends explain: true when submitting an interactive recall query", async () => {
    const { client, request } = makeClient({
      request: () => SAMPLE_EXPLAIN,
    })
    wrap(<RecallExplainPanel defaultQuery="pump" />, client)

    fireEvent.click(screen.getByRole("button", { name: "Run explain recall" }))
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "POST",
          path: "http://test/recall",
          body: expect.objectContaining({ query: "pump", explain: true }),
        }),
      ),
    )
    await screen.findByText("RRF score breakdown")
  })

  it("displays not-configured message on 501 from client.recall", async () => {
    const { client } = makeClient({
      request: () => {
        throw new HttpTransportError(501, '{"error":"recall not configured"}')
      },
    })
    wrap(<RecallExplainPanel defaultQuery="pump" />, client)

    fireEvent.click(screen.getByRole("button", { name: "Run explain recall" }))
    await screen.findByText(/not configured/i)
  })

  it("updates reactively when initialPack prop changes", () => {
    const { client } = makeClient({})
    const host = { navigate: vi.fn() } as unknown as PluginHostValue
    const { container, rerender } = render(
      <FabriqProvider client={client}>
        <PluginHostContext.Provider value={host}>
          <RecallExplainPanel initialPack={SAMPLE_EXPLAIN} hideForm />
        </PluginHostContext.Provider>
      </FabriqProvider>,
    )
    expect(container.querySelector('[data-explain-altitude]')?.textContent).toContain("scope")

    const updated: RecallExplainPack = {
      ...SAMPLE_EXPLAIN,
      explanation: {
        ...SAMPLE_EXPLAIN.explanation!,
        altitude: {
          ...SAMPLE_EXPLAIN.explanation!.altitude,
          resolved: "tenant",
        },
      },
    }
    rerender(
      <FabriqProvider client={client}>
        <PluginHostContext.Provider value={host}>
          <RecallExplainPanel initialPack={updated} hideForm />
        </PluginHostContext.Provider>
      </FabriqProvider>,
    )
    expect(container.querySelector('[data-explain-altitude]')?.textContent).toContain("tenant")
  })

  it("switches LineagePage tab to Recall explainability", async () => {
    const { client } = makeClient({})
    const { container } = wrap(<LineagePage initialRecallPack={SAMPLE_EXPLAIN} />, client)

    fireEvent.click(screen.getByRole("button", { name: "Recall explainability" }))
    await waitFor(() =>
      expect(container.querySelector("[data-recall-explain-panel]")).toBeTruthy(),
    )
    expect(container.querySelector('[data-explain-score="graph"]')).toBeTruthy()
  })

  it("forwards selected altitude (including foveated) in RecallExplainPanel", async () => {
    const { client, request } = makeClient({ response: SAMPLE_EXPLAIN })
    wrap(<RecallExplainPanel defaultQuery="pump" />, client)

    fireEvent.change(screen.getByLabelText("Altitude"), { target: { value: "foveated" } })
    fireEvent.click(screen.getByRole("button", { name: "Run explain recall" }))
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "POST",
          path: "http://test/recall",
          body: expect.objectContaining({ query: "pump", explain: true, altitude: "foveated" }),
        }),
      ),
    )
  })
})
