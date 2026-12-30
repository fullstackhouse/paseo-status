import type { PaseoApi } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { hostNamesWorkspaces, setAutomaticWorkspaceTitle } from "../server/workspace-title";

const hostWith = (handle: (workspaceId: string) => object) => ({ workspaces: { ref: handle } }) as unknown as PaseoApi;

describe("setAutomaticWorkspaceTitle", () => {
  it("sends the title to the workspace's handle and returns whether it landed", async () => {
    const calls: { workspaceId: string; title: string }[] = [];
    const api = hostWith((workspaceId) => ({
      async setAutomaticTitle(title: string) {
        calls.push({ workspaceId, title });
        return { applied: false };
      },
    }));
    expect(hostNamesWorkspaces(api)).toBe(true);
    expect(await setAutomaticWorkspaceTitle(api, "wks_1", "Gift-card checkout")).toBe(false);
    expect(calls).toEqual([{ workspaceId: "wks_1", title: "Gift-card checkout" }]);
  });

  it("does nothing on a host whose handles lack the method", async () => {
    const api = hostWith(() => ({}));
    expect(hostNamesWorkspaces(api)).toBe(false);
    expect(await setAutomaticWorkspaceTitle(api, "wks_1", "Gift-card checkout")).toBe(false);
  });
});
