import { appendFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { KEEP_MS } from "../server/history";
import { type AgentState, INSTRUCTIONS, MILESTONES_PROMPT, REFRESH_PROMPT, StatusService, TITLED_INSTRUCTIONS } from "../server/service";
import { StatusStore } from "../server/store";
import { deriveTimeline, historyPage, type Update } from "../shared/history";
import { countLabel, fullCountLabel, type Milestone, milestoneProblem, progressOf } from "../shared/milestones";
import { overviewStatus, workspaceOverviewStatus } from "../shared/status";
import { isCurrent } from "../shared/timeline";

const WS = "wks/1";
const AGENT = "agent-1";
const card = { state: "working", tldr: "Building the checkout.", done: [], next: [] };
const m = (id: string, state: Milestone["state"], title = `Result ${id}`): Milestone => ({ id, title, state });

let dir: string;
let clock: number;
let store: StatusStore;
let service: StatusService;
let agentState: AgentState;
let sent: { agentId: string; text: string }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "milestones-"));
  clock = Date.parse("2026-12-01T10:00:00Z");
  agentState = "idle";
  sent = [];
  store = new StatusStore(dir, () => new Date((clock += 60_000)));
  service = new StatusService(store, { state: async () => agentState, send: async (agentId, text) => void sent.push({ agentId, text }) }, async () => WS);
});

const publish = (input: object, agentId = AGENT) => service.callTool(agentId, "status_set", { ...card, ...input });
const refused = async (input: object) => {
  const before = store.get(AGENT);
  const result = await publish(input);
  expect(result.isError).toBe(true);
  expect(store.get(AGENT)).toEqual(before);
  return result.text;
};

describe("milestones on status_set", () => {
  it("keeps the list and openEnded across calls that leave them out, on disk too", async () => {
    await publish({ milestones: [m("a", "done"), m("b", "current")], openEnded: true });
    await publish({ tldr: "Still building." });
    expect(new StatusStore(dir).get(AGENT)).toMatchObject({ tldr: "Still building.", milestones: [m("a", "done"), m("b", "current")], openEnded: true });
    await publish({ openEnded: false });
    expect(store.get(AGENT)?.openEnded).toBeUndefined();
  });

  it("refuses a repeated id, a dropped finished milestone, and numbers in titles, keeping the card", async () => {
    await publish({ milestones: [m("a", "done", "Prices are shown"), m("b", "left")] });
    expect(await refused({ milestones: [m("a", "done"), m("b", "left"), m("b", "left")] })).toContain('the id "b"');
    expect(await refused({ milestones: [m("b", "current")] })).toContain('"Prices are shown" (a)');
    for (const title of ["Merge #5213", "PR 41 is live", "Answer A10"]) {
      expect(await refused({ milestones: [m("a", "done"), m("b", "left", title)] })).toContain("put the number in ref");
    }
    expect((await publish({ milestones: [m("a", "done")] })).isError).toBeFalsy();
  });

  it.each(["Orders sync in 24 hours", "Python 3 support", "First 100 customers imported", "Buyers can print A4 labels"])("accepts the title %j", (title) => {
    expect(milestoneProblem(undefined, [m("a", "left", title)])).toBeUndefined();
  });

  it("refuses a malformed due date and an over-long title", async () => {
    expect(await refused({ milestones: [{ ...m("a", "left"), due: "next week" }] })).toBeTruthy();
    expect(await refused({ milestones: [m("a", "left", "x".repeat(81))] })).toBeTruthy();
  });

  it("lets a full list leave out finished milestones and keeps counting them", async () => {
    const full = Array.from({ length: 40 }, (_, index) => m(`m${index}`, "done"));
    await publish({ milestones: full, openEnded: true });
    expect(await refused({ milestones: [...full, m("new", "current")] })).toContain("they stay counted");
    await publish({ milestones: [...full.slice(10), m("new", "done")] });
    expect(progressOf(store.get(AGENT)!)).toMatchObject({ done: 41 });
    const kinds = historyPage(store.history.read(WS), { limit: 10 }).timeline.map((event) => event.kind);
    expect(kinds).not.toContain("dropped");
  });

  it("lets finished ones go as soon as the new work doesn't fit, and counts one that comes back once", async () => {
    const list = (from: number, to: number, state: Milestone["state"]) => Array.from({ length: to - from }, (_, index) => m(`m${from + index}`, state));
    await publish({ milestones: list(0, 38, "done") });
    expect((await publish({ milestones: [...list(3, 38, "done"), ...list(38, 43, "left")] })).isError).toBeFalsy();
    expect(progressOf(store.get(AGENT)!)).toMatchObject({ done: 38, total: 43 });
    // m0 is back and m3 makes room for it.
    expect((await publish({ milestones: [m("m0", "done"), ...list(4, 38, "done"), ...list(38, 43, "left")] })).isError).toBeFalsy();
    expect(progressOf(store.get(AGENT)!)).toMatchObject({ done: 38, total: 43 });
    const { timeline } = historyPage(store.history.read(WS), { limit: 10 });
    expect(timeline.filter((event) => event.kind === "dropped")).toEqual([]);
    expect(timeline.filter((event) => event.kind === "finished" && event.milestone.id === "m0")).toHaveLength(1);
  });

  it("takes milestones from a reply block, and the rest of the card when they break a rule", async () => {
    const reply = (block: object) =>
      service.turnEnded(AGENT, [{ type: "assistant_message", text: `\`\`\`paseo-status\n${JSON.stringify({ ...card, ...block })}\n\`\`\`` }]);
    await reply({ milestones: [m("a", "done")] });
    expect(store.get(AGENT)?.milestones).toEqual([m("a", "done")]);
    await reply({ tldr: "Dropped one.", milestones: [m("b", "left")] });
    expect(store.get(AGENT)).toMatchObject({ tldr: "Dropped one.", milestones: [m("a", "done")] });
    await reply({ tldr: "Bad shape.", milestones: "none" });
    expect(store.get(AGENT)).toMatchObject({ tldr: "Bad shape.", milestones: [m("a", "done")] });
  });

  it("tells agents how to write them, within the size providers keep", () => {
    expect(INSTRUCTIONS).toMatch(/^ {2}- milestones: .*plain words/m);
    expect(TITLED_INSTRUCTIONS.length).toBeLessThan(4096);
  });
});

describe("asking for milestones", () => {
  const texts = () => sent.map(({ text }) => text);

  it("asks one agent, whichever way it can answer", async () => {
    await service.refresh(AGENT, { about: "milestones" });
    expect(texts()).toEqual([MILESTONES_PROMPT]);
    expect(MILESTONES_PROMPT).toMatch(/status_set tool that takes milestones/);
    expect(MILESTONES_PROMPT).toMatch(/```paseo-status\n.*"milestones"/);
  });

  it("holds the request over a turn, and keeps it when only the card was updated or a refresh follows", async () => {
    await publish({});
    agentState = "running";
    await service.refresh(AGENT, { about: "milestones" });
    await service.refresh(AGENT);
    await publish({ tldr: "No list yet." });
    agentState = "idle";
    await service.turnEnded(AGENT);
    await service.turnEnded(AGENT);
    expect(texts()).toEqual([MILESTONES_PROMPT]);
  });

  it("drops a held request once the agent listed them, and holds one for an agent without a card", async () => {
    await publish({});
    agentState = "running";
    await service.refresh(AGENT, { about: "milestones" });
    await service.refresh("agent-2", { about: "milestones" });
    await publish({ milestones: [m("a", "left")] });
    await service.turnEnded(AGENT);
    await service.turnEnded("agent-2");
    await service.turnEnded("agent-2");
    expect(sent).toEqual([{ agentId: "agent-2", text: MILESTONES_PROMPT }]);
  });

  it("asks a workspace's agents that have none, up to date or not", async () => {
    await publish({ milestones: [m("a", "left")] });
    await publish({}, "agent-2");
    expect(await service.refreshAll(WS, { about: "milestones", silent: ["agent-3"] })).toEqual({ asked: 2 });
    expect(sent).toEqual(["agent-2", "agent-3"].map((agentId) => ({ agentId, text: MILESTONES_PROMPT })));
    sent = [];
    await service.refresh(AGENT);
    expect(texts()).toEqual([REFRESH_PROMPT]);
  });

  it("replaces a plain refresh a busy agent still holds, and asks it once", async () => {
    await publish({});
    agentState = "running";
    await service.refresh(AGENT);
    expect(await service.refreshAll(WS, { about: "milestones" })).toEqual({ asked: 1 });
    expect(await service.refreshAll(WS, { about: "milestones" })).toEqual({ asked: 0 });
    agentState = "idle";
    await service.turnEnded(AGENT);
    expect(texts()).toEqual([MILESTONES_PROMPT]);
  });
});

describe("the count", () => {
  it("shows the total, what it was before the job grew, and no total for work without an end", async () => {
    await publish({ milestones: [m("a", "done"), m("b", "left")] });
    expect(fullCountLabel(progressOf(store.get(AGENT)!)!)).toBe("1 of 2");
    await publish({ milestones: [m("a", "done"), m("b", "done"), m("c", "left")] });
    const progress = progressOf(store.get(AGENT)!)!;
    expect(fullCountLabel(progress)).toBe("2 of 3 · was 2");
    expect(countLabel(progress)).toBe("2 of 3");
    await publish({ openEnded: true });
    expect(fullCountLabel(progressOf(store.get(AGENT)!)!)).toBe("2 done · ongoing");
    expect(progressOf({})).toBeUndefined();
    expect(progressOf({ milestones: [] })).toBeUndefined();
  });

  it("dates the last progress by a finished milestone, not by any update", async () => {
    await publish({ milestones: [m("a", "done"), m("b", "left")] });
    const at = progressOf(store.get(AGENT)!)!.lastProgressAt;
    await publish({ milestones: [m("a", "done"), m("b", "current")] });
    expect(progressOf(store.get(AGENT)!)!.lastProgressAt).toBe(at);
    await publish({ milestones: [m("a", "done"), m("b", "done")] });
    expect(progressOf(store.get(AGENT)!)!.lastProgressAt).toBeGreaterThan(at!);
  });

  it("reaches Overview: each card's own, and for the workspace the newest any agent listed", async () => {
    await publish({ milestones: [m("a", "done")] });
    await publish({ tldr: "Helping." }, "agent-2");
    const [first, second] = [store.get(AGENT)!, store.get("agent-2")!];
    expect(overviewStatus(second, undefined)).not.toHaveProperty("progress");
    expect(workspaceOverviewStatus([first, second], () => undefined)).toMatchObject({ summary: "Helping.", progress: { done: 1, total: 1 } });
  });

  it("tells a chat card that is still live from one whose milestones changed", async () => {
    const input = { ...card, state: "working" as const, milestones: [m("a", "left")] };
    await publish(input);
    expect(isCurrent(input, store.get(AGENT))).toBe(true);
    expect(isCurrent({ ...input, milestones: undefined }, store.get(AGENT))).toBe(true);
    await publish({ milestones: [m("a", "done")] });
    expect(isCurrent(input, store.get(AGENT))).toBe(false);
  });
});

describe("history", () => {
  it("derives the start, goal changes, finished, added, dropped and reopened milestones", async () => {
    await publish({ tldr: "Looking around." });
    await publish({ goal: "Sell gift cards", milestones: [m("a", "done"), m("b", "current"), m("c", "left")] });
    await publish({ tldr: "Nothing new." });
    await publish({ goal: "Sell and redeem gift cards", milestones: [m("a", "done"), m("b", "done"), m("d", "current")] });
    await publish({ milestones: [m("a", "done"), m("b", "current"), m("d", "current")] });
    const { timeline, agentId } = historyPage(store.history.read(WS), { limit: 10 });
    expect(agentId).toBe(AGENT);
    expect(timeline.map(({ at: _at, ...event }) => event)).toEqual([
      { kind: "start", goal: "Sell gift cards" },
      { kind: "finished", milestone: m("a", "done"), earlier: true },
      { kind: "goal", goal: "Sell and redeem gift cards" },
      { kind: "added", milestones: [m("d", "current")] },
      { kind: "dropped", milestones: [m("c", "left")] },
      { kind: "finished", milestone: m("b", "done") },
      { kind: "reopened", milestone: m("b", "current") },
    ]);
    expect(timeline[0]!.at).toBe("2026-12-01T10:01:00.000Z");
  });

  it("doesn't call new milestones a scope change in work without an end", () => {
    const update = (milestones: Milestone[]): Update => ({ at: "2026-12-01T10:00:00Z", agentId: AGENT, state: "working", tldr: "x", done: [], next: [], milestones, openEnded: true });
    expect(deriveTimeline([update([m("a", "done")]), update([m("a", "done"), m("b", "done")])]).map((event) => event.kind)).toEqual(["start", "finished", "finished"]);
  });

  it("follows one agent, the last to list milestones unless another is asked for", async () => {
    await publish({ milestones: [m("a", "left")] });
    await publish({ goal: "Help out" }, "agent-2");
    const updates = store.history.read(WS);
    expect(historyPage(updates, { limit: 10 }).agentId).toBe(AGENT);
    expect(historyPage(updates, { limit: 10, agentId: "agent-2" })).toMatchObject({ agentId: "agent-2", timeline: [{ kind: "start", goal: "Help out" }] });
    expect(historyPage(updates, { limit: 10, agentId: "agent-3" })).toEqual({ agentId: null, timeline: [], updates: [], before: null, earlierMissing: false });
  });

  it("pages updates newest first, unmoved by updates that arrive meanwhile", async () => {
    for (const tldr of ["1", "2", "3", "4", "5"]) await publish({ tldr });
    const first = historyPage(store.history.read(WS), { limit: 2 });
    expect(first.updates.map((update) => update.tldr)).toEqual(["5", "4"]);
    await publish({ tldr: "6" });
    const second = historyPage(store.history.read(WS), { limit: 2, before: first.before! });
    expect(second.updates.map((update) => update.tldr)).toEqual(["3", "2"]);
    expect(historyPage(store.history.read(WS), { limit: 2, before: second.before! })).toMatchObject({ updates: [{ tldr: "1" }], before: null });
  });

  it("skips a line cut short, and records nothing for a refused call", async () => {
    await publish({ milestones: [m("a", "done")] });
    await publish({ milestones: [] });
    appendFileSync(join(dir, "history", readdirSync(join(dir, "history"))[0]!), '{"at":"2026-\n');
    await publish({ tldr: "After." });
    expect(store.history.read(WS).map((update) => update.tldr)).toEqual([card.tldr, "After."]);
  });

  it("is removed once the workspace has been gone for 30 days, however old its last update", async () => {
    await publish({});
    const now = Date.now();
    const later = now + KEEP_MS + 60_000;
    store.history.prune(new Set([WS]), later);
    store.history.prune(new Set(), later);
    store.history.prune(new Set(), now);
    expect(store.history.read(WS)).toHaveLength(1);
    // Restored in between: the count starts over.
    store.history.prune(new Set([WS]), later);
    store.history.prune(new Set(), later);
    expect(store.history.read(WS)).toHaveLength(1);
    store.history.prune(new Set(), later);
    expect(store.history.read(WS)).toEqual([]);
    expect(readdirSync(join(dir, "history"))).toEqual([]);
  });
});
