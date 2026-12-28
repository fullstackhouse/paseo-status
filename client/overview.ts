import type { PluginClientContext } from "@getpaseo/plugin/client";
import { refreshAll, refreshStatus } from "../shared/status";

// COMPAT(overviewFromPill): added 2026-12-28. FSH hosts have `addStatusRequestHandler`, which came with
// `paseo/overview`, but the npm SDK pin types neither. Older hosts lack the method, so the pill keeps its popover.
interface StatusRequest {
  workspaceId: string;
  agentId?: string;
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
};

const OVERVIEW = "paseo/overview";

/** Whether this Paseo can show Overview for one agent. */
export function opensOverview(client: OverviewHost): boolean {
  return typeof client.addStatusRequestHandler === "function" && typeof client.workspaceLayout === "function";
}

/** Overview's Refresh and Ask for status, answered as the plugin's own buttons are. */
export function contributeStatusRequests(client: OverviewHost): () => void {
  if (!client.addStatusRequestHandler) return () => undefined;
  return client.addStatusRequestHandler(async ({ workspaceId, agentId }) => {
    if (!agentId) return client.rpc(refreshAll, { workspaceId });
    // Sent now or held until the turn ends: either way the agent was asked.
    await client.rpc(refreshStatus, { agentId });
    return { asked: 1 };
  });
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
