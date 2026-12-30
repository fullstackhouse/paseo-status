import { describe, expect, it } from "vitest";
import { helperIds, isHelperOf, isOnlyChat, linkOf, localParentId } from "../server/helpers";

const lead = { id: "lead", workspaceId: "wks_a", parentAgentId: null };
const SELF = "srv_b";

describe("helpers", () => {
  it("counts an agent started in its parent's workspace as a helper", () => {
    expect(isHelperOf({ id: "child", workspaceId: "wks_a", parentAgentId: "lead" }, lead)).toBe(true);
  });

  it("lets an agent started in a workspace of its own lead it", () => {
    expect(isHelperOf({ id: "track", workspaceId: "wks_b", parentAgentId: "lead" }, lead)).toBe(false);
  });

  it("keeps an agent whose parent can't be found a helper, and an agent without a parent no helper", () => {
    expect(isHelperOf({ id: "child", workspaceId: "wks_a", parentAgentId: "gone" }, null)).toBe(true);
    expect(isHelperOf(lead, null)).toBe(false);
  });

  it("judges each agent in a list against its parent there", () => {
    const agents = [
      lead,
      { id: "child", workspaceId: "wks_a", parentAgentId: "lead" },
      { id: "track", workspaceId: "wks_b", parentAgentId: "lead" },
      { id: "track-child", workspaceId: "wks_b", parentAgentId: "track" },
      { id: "orphan", workspaceId: "wks_c", parentAgentId: "archived" },
    ];
    expect([...helperIds(agents)].sort()).toEqual(["child", "orphan", "track-child"]);
  });
});

describe("parents on another host", () => {
  const remote = { id: "remote", workspaceId: "wks_r", parentAgentId: "on-a", parentServerId: "srv_a" };

  it("lets an agent another host started lead its workspace, though its parent can't be found here", () => {
    expect(isHelperOf(remote, null, SELF)).toBe(false);
    expect([...helperIds([remote], SELF)]).toEqual([]);
  });

  it("treats a parent id from another host as naming no local agent, even one with the same id", () => {
    const local = { id: "on-a", workspaceId: "wks_r", parentAgentId: null };
    expect(isHelperOf(remote, local, SELF)).toBe(false);
    expect([...helperIds([local, remote], SELF)]).toEqual([]);
    expect(localParentId(remote, SELF)).toBeNull();
  });

  it("keeps a helper of a local agent a helper when that agent was itself started from another host", () => {
    const helper = { id: "helper", workspaceId: "wks_r", parentAgentId: "remote", parentServerId: SELF };
    const legacy = { id: "legacy", workspaceId: "wks_r", parentAgentId: "remote" };
    expect([...helperIds([remote, helper, legacy], SELF)].sort()).toEqual(["helper", "legacy"]);
    expect(localParentId(helper, SELF)).toBe("remote");
  });

  it("judges as before when the agent names this host, names none, or this host's id is unknown", () => {
    const own = { id: "child", workspaceId: "wks_a", parentAgentId: "gone", parentServerId: SELF };
    expect(isHelperOf(own, null, SELF)).toBe(true);
    expect(isHelperOf({ ...own, parentServerId: null }, null, SELF)).toBe(true);
    expect(isHelperOf(remote, null, null)).toBe(true);
    expect(isHelperOf(remote, null)).toBe(true);
    expect(localParentId(remote, null)).toBe("on-a");
    expect([...helperIds([lead, { ...own, parentAgentId: "lead" }, { ...own, id: "track", parentAgentId: "lead", workspaceId: "wks_b" }], SELF)]).toEqual(["child"]);
  });

  it("tells a workspace's only chat from one of several, helpers aside", () => {
    const child = { id: "child", workspaceId: "wks_a", parentAgentId: "lead" };
    const elsewhere = { id: "other", workspaceId: "wks_b", parentAgentId: null };
    expect(isOnlyChat([lead, child, elsewhere], "lead", "wks_a")).toBe(true);
    expect(isOnlyChat([lead, child, elsewhere], "child", "wks_a")).toBe(false);
    expect(isOnlyChat([lead, { ...lead, id: "second" }], "lead", "wks_a")).toBe(false);
  });

  it("reads both parent labels off an agent", () => {
    const labels = { "paseo.parent-agent-id": "on-a", "paseo.parent-server-id": "srv_a" };
    expect(linkOf({ id: "remote", workspaceId: "wks_r", labels })).toEqual(remote);
    expect(linkOf({ id: "lead", workspaceId: "wks_a" })).toEqual({ ...lead, parentServerId: null });
  });
});
