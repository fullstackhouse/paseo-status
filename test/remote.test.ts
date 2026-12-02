import { describe, expect, it, vi } from "vitest";
import { Liveness, type LiveAgent } from "../server/liveness";
import { hostSource, REMOTE_CACHE_MS, type RemoteAgent, RemoteChildren, type RemoteSource } from "../server/remote";
import type { Status } from "../shared/status";

const SELF = "srv_a";
const card = (agentId: string, state: Status["state"] = "working"): Status => ({
  agentId,
  workspaceId: "wks_1",
  state,
  tldr: "t",
  done: [],
  next: [],
  updatedAt: "2026-11-12T10:00:00Z",
  turnsSince: 0,
});
const local = (id: string, fields: Partial<LiveAgent> = {}): LiveAgent => ({ id, running: false, parentAgentId: null, workspaceBusy: false, workspaceId: "wks_1", ...fields });
const remote = (id: string, fields: Partial<RemoteAgent> = {}): RemoteAgent => ({ id, live: false, parentAgentId: null, parentServerId: null, ...fields });
/** A child on srv_b that `parent` on this daemon started. */
const child = (fields: Partial<RemoteAgent> = {}) => remote("child", { parentAgentId: "parent", parentServerId: SELF, ...fields });

function setup(hosts: Record<string, RemoteAgent[] | Error>) {
  const clock = { now: 1_000 };
  const errors: string[] = [];
  const agents = vi.fn(async (serverId: string) => {
    const found = hosts[serverId];
    if (found instanceof Error) throw found;
    return found ?? [];
  });
  const source: RemoteSource = { selfServerId: async () => SELF, onlineHosts: async () => Object.keys(hosts), agents };
  const children = new RemoteChildren(source, () => clock.now, (message) => errors.push(message));
  const liveness = new Liveness(async () => false, () => clock.now, undefined, (ids) => children.liveDescendants(ids));
  const look = (statuses: Status[] = [card("parent")], agentsHere: LiveAgent[] = [local("parent")]) => liveness.assess(async () => ({ agents: agentsHere, statuses }));
  return { clock, errors, agents, children, look };
}

describe("remote children", () => {
  it("backs a working or blocked card by a child running on a connected host", async () => {
    const { look } = setup({ srv_b: [child({ live: true })] });
    expect((await look()).backing.get("parent")).toMatchObject({ running: false, live: true });
    expect((await look([card("parent", "blocked")])).backing.get("parent")?.live).toBe(true);
    const idle = setup({ srv_b: [child()] });
    expect((await idle.look()).backing.get("parent")?.live).toBe(false);
  });

  it("names a waiting parent's live remote children, host-qualified", async () => {
    const { look } = setup({ srv_b: [child({ live: true }), remote("other", { live: true })] });
    expect((await look([card("parent", "waiting_on_you")])).backing.get("parent")?.liveChildren).toEqual(["srv_b:child"]);
  });

  it("follows a remote child's own descendants on that host", async () => {
    const tree = [child(), remote("grandchild", { parentAgentId: "child", parentServerId: "srv_b", live: true }), remote("great", { parentAgentId: "grandchild", live: true })];
    const { look } = setup({ srv_b: tree });
    expect((await look()).backing.get("parent")?.live).toBe(true);
    expect((await look([card("parent", "waiting_on_you")])).backing.get("parent")?.liveChildren).toEqual(["srv_b:grandchild", "srv_b:great"]);
  });

  it("ignores a remote agent whose parent runs on another server, even with a matching id", async () => {
    const { look } = setup({ srv_b: [child({ parentServerId: "srv_c", live: true }), remote("unlabelled", { parentAgentId: "parent", live: true })] });
    expect((await look()).backing.get("parent")?.live).toBe(false);
  });

  it("counts an offline host or a failed call as nothing seen, and logs it", async () => {
    const { look, errors } = setup({ srv_b: new Error("DAEMON_CONNECTION_LOST"), srv_c: [child({ live: true })] });
    expect((await look()).backing.get("parent")?.live).toBe(true);
    expect(errors).toEqual(["[status] could not list agents on host srv_b; counting none"]);
    const offline = setup({ srv_b: new Error("offline") });
    expect((await offline.look()).backing.get("parent")?.live).toBe(false);
  });

  it("reads each host once per 30 seconds", async () => {
    const { clock, agents, look } = setup({ srv_b: [child({ live: true })] });
    await look();
    clock.now += REMOTE_CACHE_MS - 1;
    await look();
    expect(agents).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await look();
    expect(agents).toHaveBeenCalledTimes(2);
  });

  it("asks no host when something on this host backs the card, or no card needs it", async () => {
    const { agents, look } = setup({ srv_b: [child({ live: true })] });
    await look([card("parent")], [local("parent", { running: true })]);
    await look([card("parent")], [local("parent"), local("kid", { parentAgentId: "parent", running: true })]);
    await look([card("parent", "waiting_on_you")], [local("parent"), local("kid", { parentAgentId: "parent", workspaceId: "wks_2", running: true })]);
    await look([card("parent", "waiting_on_you")], [local("parent", { running: true })]);
    await look([card("parent", "done")]);
    expect(agents).not.toHaveBeenCalled();
  });

  it("wakes the parent a minute after its last remote child stops", async () => {
    const hosts: Record<string, RemoteAgent[]> = { srv_b: [child({ live: true })] };
    const { clock, look } = setup(hosts);
    await look();
    hosts.srv_b = [child()];
    clock.now += REMOTE_CACHE_MS;
    await look();
    clock.now += 60_000;
    expect((await look()).wake).toEqual(["parent"]);
  });
});

describe("hostSource", () => {
  const page = <T>(entries: T[]) => ({ entries, pageInfo: { hasMore: false } });
  const api = (dispose = vi.fn(async () => undefined)) => ({
    hosts: {
      list: async () => ({
        hosts: [
          { serverId: "srv_b", enabled: true, status: "online" },
          { serverId: "srv_c", enabled: true, status: "offline" },
          { serverId: "srv_d", enabled: false, status: "online" },
          { serverId: null, enabled: true, status: "online" },
        ],
      }),
      client: async () => ({
        dispose,
        workspaces: { list: async () => page([{ id: "wks_busy", status: "running" }, { id: "wks_idle", status: "done" }]) },
        agents: {
          list: async () =>
            page([
              { agent: { id: "run", status: "running", workspaceId: "wks_idle", labels: { "paseo.parent-agent-id": "p", "paseo.parent-server-id": SELF } } },
              { agent: { id: "busy", status: "idle", workspaceId: "wks_busy", labels: {} } },
              { agent: { id: "idle", status: "idle", workspaceId: "wks_idle" } },
              { agent: { id: "gone", status: "running", archivedAt: "2026-11-12T10:00:00Z" } },
            ]),
        },
      }),
    },
  });

  it("lists only enabled, online hosts", async () => {
    expect(await hostSource(() => api(), async () => SELF).onlineHosts()).toEqual(["srv_b"]);
    expect(await hostSource(() => ({}), async () => SELF).onlineHosts()).toEqual([]);
  });

  it("reads a host's agents, live when running or in a running workspace, and disposes the scope", async () => {
    const dispose = vi.fn(async () => undefined);
    expect(await hostSource(() => api(dispose), async () => SELF).agents("srv_b")).toEqual([
      { id: "run", live: true, parentAgentId: "p", parentServerId: SELF },
      { id: "busy", live: true, parentAgentId: null, parentServerId: null },
      { id: "idle", live: false, parentAgentId: null, parentServerId: null },
    ]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
