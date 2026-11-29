import { describe, expect, it } from "vitest";
import { helperIds, isHelperOf } from "../server/helpers";

const lead = { id: "lead", workspaceId: "wks_a", parentAgentId: null };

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
