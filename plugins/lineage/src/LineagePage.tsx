import { useCallback, useState } from "react"
import {
  useFabriqClient,
  usePluginHost,
  EntityTypeCombobox,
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
import {
  GitBranch,
  Database,
  Send,
  Share2,
  Search,
  Sparkles,
  Layers,
  RefreshCw,
} from "lucide-react"
import { RecallExplainPanel, type RecallExplainPack } from "./RecallExplainPanel"

// ---------------------------------------------------------------------------
// Lineage wire types (matches forgeext/adminapi/lineage.go)
// ---------------------------------------------------------------------------

export interface LineageStage {
  plane: string
  status: string
  version?: number
  versionLag: number
  lagMs?: number
  targetName?: string
  eventVersion?: string
  updatedAt?: string
  message?: string
  detail?: Record<string, unknown>
}

export interface LineageEvent {
  id: string
  version: number
  type: string
  at: string
  published: boolean
  publishedAt?: string
  streamId?: string
  relayLagMs?: number
}

export interface LineageReport {
  entity: string
  id: string
  truthVersion: number
  overallStatus: string
  maxVersionLag: number
  checkedAt: string
  stages: LineageStage[]
  events: LineageEvent[]
}

function statusClass(status: string): string {
  switch (status) {
    case "synced":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    case "lagging":
    case "pending":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300"
    case "partial":
      return "bg-sky-500/15 text-sky-700 dark:text-sky-300"
    case "error":
      return "bg-destructive/15 text-destructive"
    default:
      return "bg-muted text-muted-foreground"
  }
}

function barClass(status: string): string {
  switch (status) {
    case "synced":
      return "bg-emerald-500"
    case "lagging":
    case "pending":
      return "bg-amber-500"
    case "error":
      return "bg-destructive"
    default:
      return "bg-muted-foreground/40"
  }
}

function planeIcon(plane: string) {
  switch (plane) {
    case "relational":
      return Database
    case "outbox":
      return Send
    case "graph":
      return Share2
    case "search":
      return Search
    case "vector":
      return Sparkles
    case "distill":
      return Layers
    default:
      return GitBranch
  }
}

export interface LineagePageProps {
  initialEntity?: string
  initialId?: string
  initialTab?: "waterfall" | "recall"
  initialRecallPack?: RecallExplainPack | null
}

export function LineagePage({
  initialEntity = "",
  initialId = "",
  initialTab = "waterfall",
  initialRecallPack = null,
}: LineagePageProps = {}) {
  const client = useFabriqClient()
  const { navigate } = usePluginHost()

  const [tab, setTab] = useState<"waterfall" | "recall">(initialTab)
  const [entity, setEntity] = useState(initialEntity)
  const [entityId, setEntityId] = useState(initialId)
  const [report, setReport] = useState<LineageReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const inspect = useCallback(async () => {
    const ent = entity.trim()
    const id = entityId.trim()
    if (!ent || !id) {
      setError("Enter both an entity type and an entity id.")
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await client.rawRequest({
        method: "GET",
        path: `${client.baseUrl}/lineage/${encodeURIComponent(ent)}/${encodeURIComponent(id)}`,
      })
      if (!res.ok) {
        setReport(null)
        if (res.status === 404) {
          setError(`Entity ${ent}/${id} was not found.`)
        } else if (res.status === 400) {
          setError(`Invalid lineage request for ${ent}/${id}.`)
        } else {
          setError(`Lineage request failed (${res.status}).`)
        }
        return
      }
      if (!res.json || typeof res.json !== "object") {
        setReport(null)
        setError("Lineage response was not a valid JSON object.")
        return
      }
      setReport(res.json as LineageReport)
    } catch (err) {
      setReport(null)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [client, entity, entityId])

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <GitBranch className="h-5 w-5" aria-hidden="true" />
            Lineage &amp; Recall Explainability
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Inspect cross-plane propagation lag from the relational source of truth
            through the outbox relay and derived read planes, or break down Recall RRF scores.
          </p>
        </div>
        {tab === "waterfall" && report && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void inspect()}
            disabled={loading}
            className="gap-2"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh
          </Button>
        )}
      </div>

      <div className="flex gap-1.5" role="group" aria-label="Lineage view">
        <Button
          type="button"
          size="sm"
          variant={tab === "waterfall" ? "default" : "outline"}
          onClick={() => setTab("waterfall")}
        >
          Propagation waterfall
        </Button>
        <Button
          type="button"
          size="sm"
          variant={tab === "recall" ? "default" : "outline"}
          onClick={() => setTab("recall")}
        >
          Recall explainability
        </Button>
      </div>

      {tab === "recall" && <RecallExplainPanel initialPack={initialRecallPack} />}

      {tab === "waterfall" && (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Inspect entity propagation</CardTitle>
              <CardDescription>
                Calls <code className="font-mono">GET /lineage/:entity/:id</code> to compare
                version watermarks across relational, outbox, graph, search, vector, and digest planes.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex flex-wrap items-end gap-3">
                <div className="grid gap-1.5 sm:w-52">
                  <label htmlFor="lineage-entity" className="text-sm font-medium">
                    Entity type
                  </label>
                  <EntityTypeCombobox
                    id="lineage-entity"
                    value={entity}
                    onChange={setEntity}
                    className="font-mono"
                  />
                </div>
                <div className="grid gap-1.5 sm:w-80">
                  <label htmlFor="lineage-id" className="text-sm font-medium">
                    Entity ID
                  </label>
                  <Input
                    id="lineage-id"
                    value={entityId}
                    onChange={(e) => setEntityId(e.target.value)}
                    placeholder="01J..."
                    className="font-mono"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void inspect()
                    }}
                  />
                </div>
                <Button
                  type="button"
                  aria-label="Inspect lineage"
                  onClick={() => void inspect()}
                  disabled={loading}
                  className="gap-2"
                >
                  <GitBranch className="h-4 w-4" aria-hidden="true" />
                  {loading ? "Inspecting…" : "Inspect"}
                </Button>
              </div>
            </CardContent>
          </Card>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {loading && !report && (
            <div className="space-y-3">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-64 w-full" />
            </div>
          )}

          {!loading && report && !error && (
            <>
              {/* Summary card */}
              <Card data-lineage-summary="">
                <CardContent className="flex flex-wrap items-center gap-4 pt-6">
                  <div className="space-y-0.5">
                    <div className="text-xs text-muted-foreground">Aggregate</div>
                    <button
                      type="button"
                      onClick={() =>
                        navigate(
                          `entities/${encodeURIComponent(report.entity)}/${encodeURIComponent(report.id)}`,
                        )
                      }
                      className="font-mono text-sm font-medium hover:underline"
                    >
                      {report.entity}/{report.id}
                    </button>
                  </div>
                  <div className="space-y-0.5">
                    <div className="text-xs text-muted-foreground">Truth version</div>
                    <div className="font-mono text-lg font-semibold tabular-nums">
                      v{report.truthVersion}
                    </div>
                  </div>
                  <div className="space-y-0.5">
                    <div className="text-xs text-muted-foreground">Max version lag</div>
                    <div className="font-mono text-lg font-semibold tabular-nums" data-lineage-max-lag="">
                      {report.maxVersionLag}
                    </div>
                  </div>
                  <span
                    data-lineage-overall-status={report.overallStatus}
                    className={`ml-auto inline-flex rounded-md px-2.5 py-1 text-xs font-semibold ${statusClass(report.overallStatus)}`}
                  >
                    {report.overallStatus}
                  </span>
                </CardContent>
              </Card>

              {/* Cross-plane waterfall */}
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Propagation waterfall</CardTitle>
                  <CardDescription>
                    Checked at <span className="font-mono">{report.checkedAt}</span>
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {report.stages.map((stage) => {
                    const Icon = planeIcon(stage.plane)
                    const progress =
                      stage.status === "not_applicable" || stage.status === "unavailable"
                        ? 0
                        : stage.status === "synced"
                          ? 100
                          : report.truthVersion > 0 && stage.version !== undefined
                            ? Math.min(100, Math.round((stage.version / report.truthVersion) * 100))
                            : 0
                    return (
                      <div
                        key={stage.plane}
                        data-lineage-stage={stage.plane}
                        className="rounded-md border border-border p-3 space-y-2"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                          <span className="text-sm font-medium capitalize">{stage.plane}</span>
                          <span
                            data-stage-status={stage.status}
                            className={`inline-flex rounded-md px-2 py-0.5 text-xs font-medium ${statusClass(stage.status)}`}
                          >
                            {stage.status}
                          </span>
                          {stage.version !== undefined && stage.version > 0 && (
                            <Badge variant="outline" className="font-mono text-[11px]">
                              v{stage.version}
                            </Badge>
                          )}
                          {stage.versionLag > 0 && (
                            <span className="font-mono text-xs text-amber-700 dark:text-amber-300">
                              lag {stage.versionLag}v
                            </span>
                          )}
                          {stage.lagMs !== undefined && (
                            <span className="ml-auto font-mono text-xs text-muted-foreground tabular-nums">
                              {stage.lagMs} ms
                            </span>
                          )}
                        </div>

                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={`h-full rounded-full ${barClass(stage.status)} transition-all`}
                            style={{ width: `${progress}%` }}
                          />
                        </div>

                        {(stage.targetName || stage.eventVersion || stage.message) && (
                          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground font-mono">
                            {stage.targetName && <span>target: {stage.targetName}</span>}
                            {stage.eventVersion && <span>event: {stage.eventVersion}</span>}
                            {stage.message && <span className="font-sans">{stage.message}</span>}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </CardContent>
              </Card>

              {/* Recent outbox events */}
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Outbox events ({report.events.length})
                  </CardTitle>
                  <CardDescription>
                    Most recent durable command events recorded for this aggregate.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {report.events.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No outbox events recorded (or outbox history is unavailable on this store).
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="border-b border-border text-left text-muted-foreground">
                            <th className="py-2 pr-3 font-medium">Event ID</th>
                            <th className="py-2 pr-3 font-medium">Ver</th>
                            <th className="py-2 pr-3 font-medium">Type</th>
                            <th className="py-2 pr-3 font-medium">Published</th>
                            <th className="py-2 pr-3 font-medium">Relay lag</th>
                            <th className="py-2 font-medium">Stream ID</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border font-mono">
                          {report.events.map((ev) => (
                            <tr key={ev.id} data-lineage-event={ev.id}>
                              <td className="py-2 pr-3">{ev.id}</td>
                              <td className="py-2 pr-3">v{ev.version}</td>
                              <td className="py-2 pr-3 font-sans">{ev.type}</td>
                              <td className="py-2 pr-3">
                                <Badge variant={ev.published ? "outline" : "secondary"}>
                                  {ev.published ? "published" : "pending"}
                                </Badge>
                              </td>
                              <td className="py-2 pr-3 tabular-nums">
                                {ev.relayLagMs !== undefined ? `${ev.relayLagMs} ms` : "—"}
                              </td>
                              <td className="py-2 text-muted-foreground">{ev.streamId || "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          )}
        </>
      )}
    </div>
  )
}
