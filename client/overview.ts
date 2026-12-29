import type { PluginClientContext } from "@getpaseo/plugin/client";
import { statusHistory, type StatusHistory, type TimelineEvent } from "../shared/history";
import { type About, refreshAll, refreshStatus, type Status } from "../shared/status";

// COMPAT(overviewFromPill): added 2026-12-28. FSH hosts have `addStatusRequestHandler`, which came with
// `paseo/overview`, but the npm SDK pin types neither. Older hosts lack the method, so the pill keeps its popover.
interface StatusRequest {
  workspaceId: string;
  agentId?: string;
  /** The human wants the milestone list, not only a fresh card. */
  about?: About;
}
// COMPAT(statusHistory): added 2026-12-29. Hosts whose Overview shows the timeline have `addStatusHistoryHandler`.
interface HistoryRequest {
  workspaceId: string;
  agentId?: string;
  /** `before` of the previous page. */
  before?: number;
}
type OnTheHost<T> = T extends { at: string } ? Omit<T, "at"> & { at: number } : never;
export interface OverviewHistory {
  agentId: string | null;
  earlierMissing: boolean;
  /** Times are epoch ms. */
  timeline: OnTheHost<TimelineEvent>[];
  /** Newest first. */
  updates: { at: number; state: Status["state"]; summary: string }[];
  before: number | null;
}
interface WorkspaceLayout {
  get(): {
    explorer: { visible: boolean };
    panes: { kind: "main" | "explorer"; activeTabId: string | null }[];
    tabs: { id: string; panelId: string; params: Record<string, unknown> }[];
  };
  open(target: { panelId: string; params: { agentId: string } }): unknown;
  explorer: { hide(): void };
}
export type OverviewHost = Pick<PluginClientContext, "rpc"> & {
  workspaceLayout?: (workspaceId: string) => WorkspaceLayout;
  addStatusRequestHandler?: (handler: (request: StatusRequest) => Promise<{ asked: number }>) => () => void;
  addStatusHistoryHandler?: (handler: (request: HistoryRequest) => Promise<OverviewHistory>) => () => void;
};

const OVERVIEW = "paseo/overview";

/** Whether this Paseo can show Overview for one agent. */
export function opensOverview(client: OverviewHost): boolean {
  return typeof client.addStatusRequestHandler === "function" && typeof client.workspaceLayout === "function";
}

/** Overview's Refresh and Ask for status, answered as the plugin's own buttons are. */
export function contributeStatusRequests(client: OverviewHost): () => void {
  if (!client.addStatusRequestHandler) return () => undefined;
  return client.addStatusRequestHandler(async ({ workspaceId, agentId, about }) => {
    if (!agentId) return client.rpc(refreshAll, { workspaceId, about });
    // Sent now or held until the turn ends: either way the agent was asked.
    await client.rpc(refreshStatus, { agentId, about });
    return { asked: 1 };
  });
}

/** The timeline and the updates behind Overview's "From start to finish". */
export function contributeStatusHistory(client: OverviewHost): () => void {
  if (!client.addStatusHistoryHandler) return () => undefined;
  return client.addStatusHistoryHandler(async (request) => overviewHistory(await client.rpc(statusHistory, request)));
}

function overviewHistory({ timeline, updates, ...history }: StatusHistory): OverviewHistory {
  return {
    ...history,
    timeline: timeline.map((event) => ({ ...event, at: Date.parse(event.at) })),
    updates: updates.map(({ at, state, tldr }) => ({ at: Date.parse(at), state, summary: tldr })),
  };
}

/** Shows Overview for the agent: a sheet on phones, the Explorer tab on wide screens, where a second press closes it. */
export function toggleOverview(client: OverviewHost, workspaceId: string, agentId: string): void {
  const layout = client.workspaceLayout?.(workspaceId);
  if (!layout) return;
  const { explorer, panes, tabs } = layout.get();
  const activeTabId = explorer.visible ? panes.find((pane) => pane.kind === "explorer")?.activeTabId : undefined;
  const active = tabs.find((tab) => tab.id === activeTabId);
  if (active?.panelId === OVERVIEW && active.params.agentId === agentId) {
    layout.explorer.hide();
    return;
  }
  layout.open({ panelId: OVERVIEW, params: { agentId } });
}
