import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";

// COMPAT(workspacesScreen): added 2026-12-29. Hosts with the Workspaces screen have `openWorkspaces`; the npm SDK pin
// doesn't type it. That screen shows every workspace on every connected host and brings its own ⌘K command.
export type ScreenHost = Pick<PluginClientContext, "addScreen" | "addCommandCenterItem"> & { openWorkspaces?: () => void };

/** The Status screen with every workspace's cards on this host, where Paseo has no Workspaces screen. */
export function contributeStatusScreen(client: ScreenHost, Component: ComponentType<PluginScreenProps>): void {
  if (typeof client.openWorkspaces === "function") return;
  client.addScreen({ id: "status", title: "Status", Component });
  client.addCommandCenterItem({
    id: "open-all-status",
    title: "Open status across workspaces",
    icon: "Gauge",
    context: "global",
    keywords: ["status", "tldr", "summary", "where are we"],
    onSelect: ({ openScreen }) => openScreen({ screenId: "status" }),
  });
}
