import type { PaseoApi } from "@getpaseo/client";

// COMPAT(pluginWorkspaceTitles): FSH hosts give workspace handles `setAutomaticTitle` (`features.pluginWorkspaceTitles`);
// the npm SDK doesn't type it, and plugins can't read the host's features. Older hosts lack the method, so no workspace
// is named there.
interface AutomaticTitler {
  setAutomaticTitle?(title: string, requestId?: string): Promise<{ applied: boolean }>;
}

/** Whether this host lets a plugin name a workspace. */
export function hostNamesWorkspaces(api: PaseoApi): boolean {
  return typeof (api.workspaces.ref("") as unknown as AutomaticTitler).setAutomaticTitle === "function";
}

/**
 * Names the workspace from its chat's status card. Returns whether the title landed: the host keeps a title someone
 * renamed by hand or passed when creating the workspace.
 */
export async function setAutomaticWorkspaceTitle(api: PaseoApi, workspaceId: string, title: string): Promise<boolean> {
  const handle = api.workspaces.ref(workspaceId) as unknown as AutomaticTitler;
  if (typeof handle.setAutomaticTitle !== "function") return false;
  return (await handle.setAutomaticTitle(title)).applied;
}
