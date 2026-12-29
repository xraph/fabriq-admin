import { definePlugin } from "@fabriq-ai/admin-sdk"
import { LineagePage } from "./LineagePage"

export const lineagePlugin = definePlugin({
  id: "fabriq.lineage",
  name: "Lineage",
  version: "0.0.0",
  capabilities: [],
  navItems: [{ label: "Lineage", to: "lineage", order: 42, icon: "git-merge" }],
  routes: [{ path: "lineage", element: LineagePage, title: "Lineage" }],
})

export { LineagePage } from "./LineagePage"
export type { LineagePageProps, LineageReport, LineageStage, LineageEvent } from "./LineagePage"
export { RecallExplainPanel } from "./RecallExplainPanel"
export type {
  RecallExplainPanelProps,
  RecallExplainPack,
  RecallExplanation,
  ExplainedRecallItem,
  ItemExplanation,
  ChannelScore,
  GraphProvenance,
  ChannelLatency,
  PrunedItem,
} from "./RecallExplainPanel"
