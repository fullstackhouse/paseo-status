import { describe, expect, it } from "vitest";
import { contributeStatusRequests, opensOverview, toggleOverview, type OverviewHost } from "../client/overview";

const WORKSPACE = "ws-1";
type Request = { workspaceId: string; agentId?: string };

/** A host with one Explorer tab, recording what it was asked to do. */
function fakeHost(shown?: { visible: boolean; panelId: string; agentId?: string }) {
  const opened: unknown[] = [];
  const calls: { name: string; input: unknown }[] = [];
  let hidden = 0;
  let handler: ((request: Request) => Promise<{ asked: number }>) | undefined;
  const host = {
    rpc: async (rpc: { name: string }, input: unknown) => {
      calls.push({ name: rpc.name, input });
      return rpc.name === "status.refresh" ? { sent: false } : { asked: 3 };
    },
    workspaceLayout: () => ({
      get: () => ({
        explorer: { visible: shown?.visible ?? false },
        panes: [
          { kind: "main", activeTabId: "chat" },
          { kind: "explorer", activeTabId: shown ? "side" : null },
        ],
        tabs: shown ? [{ id: "side", panelId: shown.panelId, params: shown.agentId ? { agentId: shown.agentId } : {} }] : [],
      }),
      open: (target: unknown) => opened.push(target),
      explorer: { hide: () => (hidden += 1) },
    }),
    addStatusRequestHandler: (next: typeof handler) => {
      handler = next;
      return () => (handler = undefined);
    },
  } as unknown as OverviewHost;
  return { host, opened, calls, hidden: () => hidden, ask: (request: Request) => handler?.(request) };
}

describe("the pill's press", () => {
  const target = { panelId: "paseo/overview", params: { agentId: "a1" } };

  it.each([
    ["nothing is shown beside the chat", undefined],
    ["Explorer is hidden", { visible: false, panelId: "paseo/overview", agentId: "a1" }],
    ["Explorer shows another tab", { visible: true, panelId: "paseo/files" }],
    ["Overview is shown for the workspace", { visible: true, panelId: "paseo/overview" }],
    ["Overview is shown for another chat", { visible: true, panelId: "paseo/overview", agentId: "a2" }],
  ])("opens Overview for the chat when %s", (_name, shown) => {
    const { host, opened, hidden } = fakeHost(shown);
    toggleOverview(host, WORKSPACE, "a1");
    expect(opened).toEqual([target]);
    expect(hidden()).toBe(0);
  });

  it("closes Explorer when it already shows Overview for the chat", () => {
    const { host, opened, hidden } = fakeHost({ visible: true, panelId: "paseo/overview", agentId: "a1" });
    toggleOverview(host, WORKSPACE, "a1");
    expect(opened).toEqual([]);
    expect(hidden()).toBe(1);
  });

  it("keeps the popover on a Paseo without either half of the API", () => {
    const { host } = fakeHost();
    expect(opensOverview(host)).toBe(true);
    expect(opensOverview({ ...host, addStatusRequestHandler: undefined })).toBe(false);
    expect(opensOverview({ ...host, workspaceLayout: undefined })).toBe(false);
  });
});

describe("Overview's Refresh and Ask for status", () => {
  it("asks the one agent, counting a request held until its turn ends", async () => {
    const { host, calls, ask } = fakeHost();
    contributeStatusRequests(host);
    expect(await ask({ workspaceId: WORKSPACE, agentId: "a1" })).toEqual({ asked: 1 });
    expect(calls).toEqual([{ name: "status.refresh", input: { agentId: "a1" } }]);
  });

  it("asks the workspace's agents when none is named, and stops with the plugin", async () => {
    const { host, calls, ask } = fakeHost();
    const remove = contributeStatusRequests(host);
    expect(await ask({ workspaceId: WORKSPACE })).toEqual({ asked: 3 });
    expect(calls).toEqual([{ name: "status.refresh-all", input: { workspaceId: WORKSPACE } }]);
    remove();
    expect(ask({ workspaceId: WORKSPACE })).toBeUndefined();
  });

  it("does nothing on a Paseo without the API", () => {
    const { host } = fakeHost();
    expect(() => contributeStatusRequests({ ...host, addStatusRequestHandler: undefined })()).not.toThrow();
  });
});
