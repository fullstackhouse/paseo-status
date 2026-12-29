import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryImport, type ImportAgent } from "../server/import";
import { StatusStore } from "../server/store";
import { publishedUpdates, transcriptPath } from "../server/transcript";
import { historyPage } from "../shared/history";

const WS = "wks_shop";
const CWD = "/work/gift.shop";
const agent: ImportAgent = { id: "agent-1", workspaceId: WS, cwd: CWD, createdAt: "2026-12-01T09:00:00.000Z", sessionId: "session-1" };
const time = (minute: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + minute * 60_000).toISOString();

let root: string;
let config: string;
let calls: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "import-"));
  config = join(root, "claude");
  calls = 0;
});

const message = (type: string, minute: number, block: object, extra: object = {}) =>
  JSON.stringify({ type, timestamp: time(minute), isSidechain: false, message: { content: [block] }, ...extra });
/** A `status_set` call and its result, a second apart in the same minute. */
function call(minute: number, input: object, { text = "Status published (working).", isError = false, extra = {} }: { text?: string; isError?: boolean; extra?: object } = {}): string[] {
  const id = `toolu_${++calls}`;
  return [
    message("assistant", minute, { type: "tool_use", id, name: "mcp__status__status_set", input: { state: "working", ...input } }, extra),
    message("user", minute, { type: "tool_result", tool_use_id: id, is_error: isError, content: [{ type: "text", text }] }, extra),
  ];
}
function transcript(lines: string[], { folder = "-work-gift-shop", session = "session-1" } = {}): string {
  const dir = join(config, "projects", folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${session}.jsonl`), `${lines.join("\n")}\n`);
  return join(dir, `${session}.jsonl`);
}
const find: typeof transcriptPath = (query) => transcriptPath(query, config);
const start = (store: StatusStore, now = time(60)) => new HistoryImport(root, store, find, new Date(now));
const storeAt = (minute: number) => new StatusStore(root, () => new Date(time(minute)));
const card = { state: "working" as const, tldr: "Live.", done: [], next: [] };

describe("a transcript's status calls", () => {
  const read = (lines: string[]) => publishedUpdates(transcript(lines), agent);

  it("carries the goal and milestones over calls that leave them out, as the store does", async () => {
    const milestones = [{ id: "pay", title: "Customers can pay", state: "current" }];
    const updates = await read([
      ...call(1, { tldr: "Started.", goal: "Sell gift cards", milestones }),
      ...call(2, { tldr: "Going on." }),
      ...call(3, { tldr: "No goal.", goal: "" }),
    ]);
    expect(updates.map(({ at, tldr, goal }) => ({ at, tldr, goal }))).toEqual([
      { at: time(1), tldr: "Started.", goal: "Sell gift cards" },
      { at: time(2), tldr: "Going on.", goal: "Sell gift cards" },
      { at: time(3), tldr: "No goal.", goal: undefined },
    ]);
    expect(updates[2]).toMatchObject({ agentId: "agent-1", milestones, done: [], next: [] });
  });

  it("counts only calls that published a card this plugin can still read", async () => {
    const [unanswered] = call(9, { tldr: "Cut off." });
    const updates = await read([
      ...call(1, { tldr: "Refused." }, { text: "state is done, but next still lists steps.", isError: true }),
      ...call(2, { tldr: "Hidden." }, { text: "Skipped: this workspace runs in the background." }),
      ...call(3, { tldr: "Subagent." }, { extra: { isSidechain: true } }),
      ...call(4, { tldr: "Old shape.", done: "all of it" }),
      ...call(5, { tldr: "Published." }),
      '{"type":"assistant","message":{"content":[{"name":"mcp__status__status_set"',
      unanswered!,
    ]);
    expect(updates.map((update) => update.tldr)).toEqual(["Published."]);
  });

  it("counts a call once when another line type repeats it, and reads text that holds U+2028", async () => {
    const lines = call(1, { tldr: "One\u2028two." });
    const copies = lines.map((line) => JSON.stringify({ ...JSON.parse(line), type: "api-request-blob" }));
    expect((await read([...copies, ...lines, ...copies])).map((update) => update.tldr)).toEqual(["One\u2028two."]);
  });

  it("leaves a parent chat's calls out of its fork, and keeps a rewound chat's own", async () => {
    const extra = { forkedFrom: { sessionId: "session-0", messageUuid: "m" } };
    const updates = await read([...call(-90, { tldr: "Parent's.", goal: "Parent's goal" }, { extra }), ...call(1, { tldr: "Before the rewind." }, { extra }), ...call(2, { tldr: "After." })]);
    expect(updates.map(({ tldr, goal }) => ({ tldr, goal }))).toEqual([{ tldr: "Before the rewind.", goal: undefined }, { tldr: "After.", goal: undefined }]);
  });

  it("is found by session id: in the folder's own project, else in any", () => {
    expect(find({ sessionId: "session-1", cwd: CWD })).toBeUndefined();
    const elsewhere = transcript([], { folder: "-moved" });
    expect(find({ sessionId: "session-1", cwd: CWD })).toBe(elsewhere);
    const own = transcript([]);
    expect(find({ sessionId: "session-1", cwd: CWD })).toBe(own);
  });
});

describe("the import", () => {
  const texts = (store: StatusStore) => store.history.read(WS).map((update) => `${update.agentId} ${update.tldr}`);

  it("puts earlier updates before the recorded ones, in time order among other agents'", async () => {
    const store = storeAt(20);
    store.set(WS, "agent-1", card);
    store.set(WS, "agent-2", card);
    transcript([...call(1, { tldr: "First.", goal: "Sell gift cards" }), ...call(20, { tldr: "Live." }), ...call(21, { tldr: "Later." })]);
    transcript(call(2, { tldr: "Second." }), { session: "session-2" });
    const history = start(store);
    await history.run([agent, { ...agent, id: "agent-2", sessionId: "session-2" }]);
    expect(texts(store)).toEqual(["agent-1 First.", "agent-2 Second.", "agent-1 Live.", "agent-2 Live."]);
    expect(historyPage(store.history.read(WS), { agentId: "agent-1", limit: 10 }, (id) => history.earlierMissing(id))).toMatchObject({
      earlierMissing: false,
      timeline: [{ kind: "start", at: time(1), goal: "Sell gift cards" }],
    });
  });

  it("reads each agent once, and adds nothing twice when a restart forgot it had finished", async () => {
    const store = storeAt(20);
    store.set(WS, "agent-1", card);
    transcript(call(1, { tldr: "First." }));
    await start(store).run([agent]);
    const after = texts(store);
    const looked = vi.fn(find);
    await new HistoryImport(root, store, looked).run([agent]);
    expect(looked).not.toHaveBeenCalled();
    writeFileSync(join(root, "history-import.json"), JSON.stringify({ since: time(60), agents: {} }));
    await new HistoryImport(root, store, looked).run([agent]);
    expect(looked).toHaveBeenCalledOnce();
    expect(texts(store)).toEqual(after);
  });

  it("keeps an update published while the transcript is read, and a line it can't parse", async () => {
    const store = storeAt(20);
    store.set(WS, "agent-1", card);
    const file = join(root, "history", `${WS}.jsonl`);
    writeFileSync(file, `${readFileSync(file, "utf8")}{"at":"2026-\n`);
    transcript(call(1, { tldr: "First." }));
    const running = start(store).run([agent]);
    store.set(WS, "agent-1", { ...card, tldr: "Meanwhile." });
    await running;
    expect(readFileSync(file, "utf8").trim().split("\n").map((line) => (line.endsWith("}") ? JSON.parse(line).tldr : "cut"))).toEqual(["First.", "Live.", "cut", "Meanwhile."]);
  });

  it("says earlier updates are missing when a card came from updates nobody can find", async () => {
    const store = storeAt(20);
    for (const id of ["codex", "from-replies"]) store.set(WS, id, card);
    transcript(["{}"], { session: "session-2" });
    // Its card is older than the history.
    writeFileSync(join(root, "history", `${WS}.jsonl`), "");
    const history = start(store);
    const agents = [{ ...agent, id: "codex", sessionId: "thread-1" }, { ...agent, id: "from-replies", sessionId: "session-2" }, { ...agent, id: "silent", sessionId: undefined }];
    await history.run(agents);
    expect(agents.map(({ id }) => history.earlierMissing(id))).toEqual([true, true, false]);
    expect(store.history.read(WS)).toEqual([]);
    expect(new HistoryImport(root, store, find).earlierMissing("codex")).toBe(true);
  });

  it("says so too when the history only has updates from after it began", async () => {
    const store = storeAt(20);
    for (const id of ["from-replies", "new-session", "whole"]) store.set(WS, id, card);
    transcript(["{}"], { session: "session-2" });
    transcript(call(25, { tldr: "After /clear." }), { session: "session-3" });
    // The recorded update itself: its result is timed a moment after the history's copy.
    const whole = call(20, { tldr: "Live." }).map((line) => line.replaceAll(time(20), new Date(Date.parse(time(20)) + 900).toISOString()));
    transcript(whole, { session: "session-4" });
    const history = start(store);
    const agents = ["from-replies", "new-session", "whole"].map((id, index) => ({ ...agent, id, sessionId: `session-${index + 2}` }));
    await history.run(agents);
    expect(agents.map(({ id }) => history.earlierMissing(id))).toEqual([true, true, false]);
    expect(texts(store)).toEqual(["from-replies Live.", "new-session Live.", "whole Live."]);
  });

  it("skips agents created since the history began, which may be before this version", async () => {
    const store = storeAt(20);
    store.set(WS, "agent-2", card);
    const looked = vi.fn(find);
    await new HistoryImport(root, store, looked, new Date(time(60))).run([{ ...agent, createdAt: time(30) }]);
    expect(looked).not.toHaveBeenCalled();
  });

  it("tries an agent again on the next load when its transcript couldn't be read", async () => {
    const store = storeAt(20);
    store.set(WS, "agent-1", card);
    transcript(call(1, { tldr: "First." }), { session: "session-2" });
    const failing = new HistoryImport(root, store, ({ sessionId }) => (sessionId === "session-1" ? root : find({ sessionId, cwd: CWD })));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await failing.run([agent, { ...agent, id: "agent-2", sessionId: "session-2" }]);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
    expect(texts(store)).toEqual(["agent-2 First.", "agent-1 Live."]);
    transcript(call(2, { tldr: "Read now." }));
    await new HistoryImport(root, store, find).run([agent]);
    expect(texts(store)).toEqual(["agent-2 First.", "agent-1 Read now.", "agent-1 Live."]);
  });
});
