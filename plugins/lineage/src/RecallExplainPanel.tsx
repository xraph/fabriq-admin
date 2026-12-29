import { useState } from "react"
import {
  useFabriqClient,
  usePluginHost,
  HttpTransportError,
  type RecallItem,
  type RecallPack,
  type RecallRequest,
} from "@fabriq-ai/admin-sdk"
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Badge,
  Button,
  Input,
  Alert,
  AlertDescription,
  Skeleton,
} from "@fabriq-ai/ui"
import { Sparkles, Search, Share2, Database, ArrowRight } from "lucide-react"

// ---------------------------------------------------------------------------
// Recall explainability wire types (matches core/agent/explain.go)
// ---------------------------------------------------------------------------

export interface ChannelScore {
  channel: string
  rank: number
  weight: number
  contribution: number
}

export interface GraphProvenance {
  seedEntity: string
  seedId: string
  rel: string
  direction: string
  hops: number
}

export interface ItemExplanation {
  totalScore: number
  channels: ChannelScore[]
  graphPaths?: GraphProvenance[]
}

export interface ChannelLatency {
  channel: string
  durationMs: number
  durationNs: number
  candidates: number
  skipped?: boolean
  error?: string
}

export interface SeedRef {
  entity: string
  id: string
  score: number
}

export interface PrunedItem {
  entity: string
  id: string
  reason: string
  coveredBy?: string
  coverLevel?: number
  coverKind?: string
  tokens: number
}

export interface AltitudeDecision {
  requested: string
  resolved: string
  entityTokens: number
  backboneTokens: number
  budget: number
}

export interface BudgetSummary {
  budget: number
  usedTokens: number
  keptItems: number
  budgetDrops: number
}

export interface RecallExplanation {
  rrfK: number
  channels: ChannelLatency[]
  seeds?: SeedRef[]
  altitude: AltitudeDecision
  budget: BudgetSummary
  prunedItems?: PrunedItem[]
}

export interface ExplainedRecallItem extends RecallItem {
  explain?: ItemExplanation
}

export interface RecallExplainPack extends Omit<RecallPack, "items"> {
  items: ExplainedRecallItem[]
  explanation?: RecallExplanation
}

// ---------------------------------------------------------------------------
// Channel styling (single source of truth for bars, badges, and legends)
// ---------------------------------------------------------------------------

interface ChannelMeta {
  label: string
  icon: typeof Sparkles
  badgeClass: string
  barClass: string
}

const CHANNEL_META: Record<string, ChannelMeta> = {
  vector: {
    label: "vector",
    icon: Sparkles,
    badgeClass:
      "border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300",
    barClass: "bg-violet-500",
  },
  search: {
    label: "search",
    icon: Search,
    badgeClass:
      "border-sky-300 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-300",
    barClass: "bg-sky-500",
  },
  graph: {
    label: "graph",
    icon: Share2,
    badgeClass:
      "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300",
    barClass: "bg-amber-500",
  },
  hydrate: {
    label: "hydrate",
    icon: Database,
    badgeClass:
      "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
    barClass: "bg-emerald-500",
  },
}

function getChannelMeta(channel: string): ChannelMeta {
  return (
    CHANNEL_META[channel] ?? {
      label: channel,
      icon: Sparkles,
      badgeClass: "border-border bg-muted text-muted-foreground",
      barClass: "bg-muted-foreground",
    }
  )
}

function formatDuration(ch: ChannelLatency): string {
  if (ch.durationMs >= 1) return `${ch.durationMs} ms`
  const us = ch.durationNs / 1000
  if (us >= 1) return `${us.toFixed(1)} µs`
  return `${ch.durationNs} ns`
}

function parseEntities(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function errorMessage(err: unknown): string {
  if (err instanceof HttpTransportError && err.status === 501) {
    return "Hybrid recall is not configured on this instance."
  }
  return err instanceof Error ? err.message : String(err)
}

// ---------------------------------------------------------------------------
// RecallExplainPanel
// ---------------------------------------------------------------------------

export interface RecallExplainPanelProps {
  /** Optional pre-loaded explained pack (renders directly without querying). */
  initialPack?: RecallExplainPack | null
  /** Default query text for the interactive recall form. */
  defaultQuery?: string
  /** Hide the query form when embedded inside another recall view. */
  hideForm?: boolean
}

export function RecallExplainPanel({
  initialPack = null,
  defaultQuery = "",
  hideForm = false,
}: RecallExplainPanelProps) {
  const client = useFabriqClient()
  const { navigate } = usePluginHost()

  const [query, setQuery] = useState(defaultQuery)
  const [entitiesRaw, setEntitiesRaw] = useState("")
  const [budget, setBudget] = useState("2000")
  const [k, setK] = useState("10")
  const [hops, setHops] = useState("1")
  const [altitude, setAltitude] = useState<NonNullable<RecallRequest["altitude"]>>("auto")

  const [pack, setPack] = useState<RecallExplainPack | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activePack = pack ?? initialPack
  const explanation = activePack?.explanation
  const maxLatencyNs = Math.max(
    1,
    ...(explanation?.channels ?? []).map((c) => Math.max(0, c.durationNs)),
  )

  async function runExplain() {
    const q = query.trim()
    if (!q) {
      setError("Enter a query to explain recall.")
      return
    }
    const entities = parseEntities(entitiesRaw)
    const budgetN = Number(budget)
    const kN = Number(k)
    const hopsN = Number(hops)

    setLoading(true)
    setError(null)
    try {
      const req: RecallRequest & { explain: boolean } = {
        query: q,
        explain: true,
        ...(altitude !== "auto" ? { altitude } : {}),
        ...(entities.length > 0 ? { entities } : {}),
        ...(Number.isNaN(budgetN) || budgetN <= 0 ? {} : { budget: budgetN }),
        ...(Number.isNaN(kN) || kN <= 0 ? {} : { k: kN }),
        ...(Number.isNaN(hopsN) || hopsN <= 0 ? {} : { hops: hopsN }),
      }
      const res = (await client.recall(req)) as RecallExplainPack
      setPack(res)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="flex flex-col gap-5" data-recall-explain-panel="">
      {!hideForm && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Explain hybrid recall</CardTitle>
            <CardDescription>
              Run recall with <code className="font-mono">explain: true</code> to
              inspect RRF channel contributions, graph seed/hop provenance, Merkle
              digest pruning, and per-channel latency.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-end gap-3">
              <div className="grid gap-1.5 sm:w-72">
                <label htmlFor="explain-query" className="text-sm font-medium">
                  Query
                </label>
                <Input
                  id="explain-query"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="vibration pump"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void runExplain()
                  }}
                />
              </div>
              <div className="grid gap-1.5 sm:w-48">
                <label htmlFor="explain-entities" className="text-sm font-medium">
                  Entities
                </label>
                <Input
                  id="explain-entities"
                  value={entitiesRaw}
                  onChange={(e) => setEntitiesRaw(e.target.value)}
                  placeholder="(all dynamic)"
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5 sm:w-24">
                <label htmlFor="explain-budget" className="text-sm font-medium">
                  Budget
                </label>
                <Input
                  id="explain-budget"
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                  inputMode="numeric"
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5 sm:w-16">
                <label htmlFor="explain-k" className="text-sm font-medium">
                  k
                </label>
                <Input
                  id="explain-k"
                  value={k}
                  onChange={(e) => setK(e.target.value)}
                  inputMode="numeric"
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5 sm:w-16">
                <label htmlFor="explain-hops" className="text-sm font-medium">
                  Hops
                </label>
                <Input
                  id="explain-hops"
                  value={hops}
                  onChange={(e) => setHops(e.target.value)}
                  inputMode="numeric"
                  className="font-mono"
                />
              </div>
              <div className="grid gap-1.5 sm:w-32">
                <label htmlFor="explain-altitude" className="text-sm font-medium">
                  Altitude
                </label>
                <select
                  id="explain-altitude"
                  value={altitude}
                  onChange={(e) => setAltitude(e.target.value as NonNullable<RecallRequest["altitude"]>)}
                  className="h-9 rounded-md border border-input bg-background px-2 text-xs font-mono"
                >
                  <option value="auto">auto</option>
                  <option value="foveated">foveated</option>
                  <option value="entity">entity</option>
                  <option value="scope">scope</option>
                  <option value="tenant">tenant</option>
                </select>
              </div>
              <Button
                type="button"
                aria-label="Run explain recall"
                onClick={() => void runExplain()}
                disabled={loading}
                className="gap-2"
              >
                <Sparkles className="h-4 w-4" aria-hidden="true" />
                {loading ? "Explaining…" : "Explain"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {loading && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}

      {!loading && explanation && (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            {/* Per-channel latency waterfall */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Channel latency</CardTitle>
                <CardDescription>
                  RRF damping constant <span className="font-mono">k = {explanation.rrfK}</span>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {explanation.channels.map((ch) => {
                  const meta = getChannelMeta(ch.channel)
                  const Icon = meta.icon
                  const pct = ch.skipped
                    ? 0
                    : Math.max(4, Math.round((Math.max(0, ch.durationNs) / maxLatencyNs) * 100))
                  return (
                    <div
                      key={ch.channel}
                      className="space-y-1"
                      data-explain-channel={ch.channel}
                    >
                      <div className="flex items-center gap-2 text-xs">
                        <span
                          className={
                            "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium " +
                            meta.badgeClass
                          }
                        >
                          <Icon className="h-3 w-3" aria-hidden="true" />
                          {meta.label}
                        </span>
                        <span className="text-muted-foreground">
                          {ch.candidates} candidate{ch.candidates === 1 ? "" : "s"}
                        </span>
                        {ch.skipped && <Badge variant="outline">skipped</Badge>}
                        {ch.error && (
                          <Badge variant="destructive" className="truncate max-w-44">
                            {ch.error}
                          </Badge>
                        )}
                        <span className="ml-auto font-mono tabular-nums text-muted-foreground">
                          {formatDuration(ch)}
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full ${meta.barClass} transition-all`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  )
                })}
              </CardContent>
            </Card>

            {/* Altitude & token budget summary */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Altitude &amp; token budget</CardTitle>
                <CardDescription>
                  Distillation tree selection and packing efficiency.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap items-center gap-2 text-sm" data-explain-altitude="">
                  <span className="text-muted-foreground">Altitude:</span>
                  <Badge variant="outline" className="font-mono">
                    {explanation.altitude.requested}
                  </Badge>
                  <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                  <Badge variant="secondary" className="font-mono">
                    {explanation.altitude.resolved}
                  </Badge>
                  <span className="ml-auto font-mono text-xs text-muted-foreground">
                    entity {explanation.altitude.entityTokens} · backbone{" "}
                    {explanation.altitude.backboneTokens} tok
                  </span>
                </div>

                <div className="space-y-1.5" data-explain-budget="">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">
                      {explanation.budget.usedTokens} / {explanation.budget.budget} tokens
                    </span>
                    <span className="text-muted-foreground">
                      {explanation.budget.keptItems} kept · {explanation.budget.budgetDrops} dropped
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-emerald-500"
                      style={{
                        width: `${Math.min(
                          100,
                          explanation.budget.budget > 0
                            ? Math.round(
                                (explanation.budget.usedTokens / explanation.budget.budget) * 100,
                              )
                            : 0,
                        )}%`,
                      }}
                    />
                  </div>
                </div>

                {explanation.seeds && explanation.seeds.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      Graph expansion seeds
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {explanation.seeds.map((s) => (
                        <Badge
                          key={`${s.entity}:${s.id}`}
                          variant="outline"
                          className="font-mono text-[11px]"
                        >
                          {s.entity}/{s.id} ({s.score.toFixed(4)})
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Per-item RRF breakdown */}
          {activePack && activePack.items.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">RRF score breakdown</CardTitle>
                <CardDescription>
                  Per-channel rank, weight, and fractional contribution summing to each item&apos;s fused score.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {activePack.items.map((item, idx) => {
                  const total = item.explain?.totalScore || item.score || 1
                  const channels = item.explain?.channels ?? []
                  return (
                    <div
                      key={`${item.entity}:${item.id}`}
                      data-explain-item={`${item.entity}:${item.id}`}
                      className="rounded-md border border-border p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold tabular-nums text-sm">#{idx + 1}</span>
                        <Badge variant="secondary">{item.entity}</Badge>
                        <button
                          type="button"
                          onClick={() =>
                            navigate(
                              `entities/${encodeURIComponent(item.entity)}/${encodeURIComponent(item.id)}`,
                            )
                          }
                          className="font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                        >
                          {item.id}
                        </button>
                        <span className="ml-auto font-mono text-xs font-semibold tabular-nums">
                          {item.score.toFixed(5)}
                        </span>
                      </div>

                      {/* Stacked proportional contribution bar */}
                      {channels.length > 0 && (
                        <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
                          {channels.map((cs, ci) => {
                            const meta = getChannelMeta(cs.channel)
                            const width = Math.max(
                              2,
                              Math.round((cs.contribution / total) * 100),
                            )
                            return (
                              <div
                                key={`${cs.channel}-${ci}`}
                                className={meta.barClass}
                                style={{ width: `${width}%` }}
                                title={`${cs.channel}: ${cs.contribution.toFixed(5)} (rank #${cs.rank}, w=${cs.weight})`}
                              />
                            )
                          })}
                        </div>
                      )}

                      {/* Exact channel rows */}
                      {channels.length > 0 && (
                        <div className="flex flex-wrap gap-2 text-xs">
                          {channels.map((cs, ci) => {
                            const meta = getChannelMeta(cs.channel)
                            return (
                              <span
                                key={`${cs.channel}-${ci}`}
                                data-explain-score={`${cs.channel}`}
                                className={
                                  "inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono " +
                                  meta.badgeClass
                                }
                              >
                                {cs.channel} #{cs.rank} w={cs.weight} +{cs.contribution.toFixed(5)}
                              </span>
                            )
                          })}
                        </div>
                      )}

                      {/* Graph provenance */}
                      {item.explain?.graphPaths && item.explain.graphPaths.length > 0 && (
                        <ul className="space-y-0.5 text-xs font-mono text-muted-foreground">
                          {item.explain.graphPaths.map((gp, gi) => (
                            <li key={gi} data-explain-graph-path="">
                              {gp.seedEntity}/{gp.seedId}{" "}
                              {gp.direction === "in" ? "←" : "→"} [{gp.rel}, {gp.hops} hop
                              {gp.hops === 1 ? "" : "s"}]
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )
                })}
              </CardContent>
            </Card>
          )}

          {/* Pruned items (Merkle digest cover / altitude / budget) */}
          {explanation.prunedItems && explanation.prunedItems.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  Pruned &amp; omitted ({explanation.prunedItems.length})
                </CardTitle>
                <CardDescription>
                  Candidates removed by Merkle digest coverage, altitude selection, or the token budget.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="divide-y divide-border text-xs">
                  {explanation.prunedItems.map((p, pi) => (
                    <li
                      key={`${p.entity}:${p.id}:${pi}`}
                      data-explain-pruned={p.reason}
                      className="flex flex-wrap items-center gap-2 py-2"
                    >
                      <Badge variant="outline">{p.reason}</Badge>
                      <span className="font-mono">
                        {p.entity}/{p.id}
                      </span>
                      {p.coveredBy && (
                        <span className="text-muted-foreground font-mono">
                          covered by {p.coveredBy}
                          {p.coverKind ? ` (${p.coverKind})` : ""}
                        </span>
                      )}
                      <span className="ml-auto font-mono text-muted-foreground">
                        {p.tokens} tok
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
