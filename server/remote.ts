import { linkOf } from "./helpers";

/** How long one connected host's agent list is reused before it is read again. */
export const REMOTE_CACHE_MS = 30 * 1000;

/** An agent on a connected host, as remote liveness needs it. */
export interface RemoteAgent {
  id: string;
  /** Running, or its workspace shows as running on that host. */
  live: boolean;
  /** The `paseo.parent-agent-id` label. */
  parentAgentId: string | null;
  /** The `paseo.parent-server-id` label: the host that parent runs on. Absent means the agent's own host. */
  parentServerId: string | null;
}

/** Where remote liveness reads connected hosts from. */
export interface RemoteSource {
  /** This daemon's server id; `null` when it can't say, and then no remote agent can name a parent here. */
  selfServerId(): Promise<string | null>;
  /** Server ids of saved hosts that are enabled and online, this daemon left out. */
  onlineHosts(): Promise<string[]>;
  /** The non-archived agents on one host. Throws when the host can't be read. */
  agents(serverId: string): Promise<RemoteAgent[]>;
}

/** A child on another host, as `liveChildren` names it: the host's server id, a colon, the agent id. */
export function remoteChildId(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

/**
 * Agents running on connected hosts that agents here started with `create_agent` and a `serverId`, and
 * their descendants on the same host. Each host's list is read at most once per `REMOTE_CACHE_MS`; a host
 * that can't be read counts as showing nothing, so a failure never throws.
 */
export class RemoteChildren {
  private readonly cache = new Map<string, { at: number; agents: Promise<RemoteAgent[]> }>();

  constructor(
    private readonly source: RemoteSource,
    private readonly now: () => number = () => Date.now(),
    private readonly log: (message: string, error: unknown) => void = (message, error) => console.error(message, error),
  ) {}

  /** For each of `parentIds` (agents on this host) with live descendants on another host: their ids, host-qualified. */
  async liveDescendants(parentIds: readonly string[]): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    if (parentIds.length === 0) return found;
    const self = await this.source.selfServerId().catch(() => null);
    if (!self) return found;
    const hosts = await this.source.onlineHosts().catch((error) => {
      this.log("[status] could not list connected hosts", error);
      return [];
    });
    const wanted = new Set(parentIds);
    const lists = await Promise.all(hosts.filter((serverId) => serverId !== self).map(async (serverId) => ({ serverId, agents: await this.agentsOn(serverId) })));
    for (const { serverId, agents } of lists) {
      const children = new Map<string, RemoteAgent[]>();
      for (const agent of agents) {
        // A parent on that same host: the label names it, or names no host at all.
        if (!agent.parentAgentId || (agent.parentServerId && agent.parentServerId !== serverId)) continue;
        const list = children.get(agent.parentAgentId);
        if (list) list.push(agent);
        else children.set(agent.parentAgentId, [agent]);
      }
      for (const agent of agents) {
        // Started from here: its parent id names an agent on this daemon.
        if (agent.parentServerId !== self || !agent.parentAgentId || !wanted.has(agent.parentAgentId)) continue;
        const live = liveIn(agent, children).map((id) => remoteChildId(serverId, id));
        if (live.length === 0) continue;
        found.set(agent.parentAgentId, [...(found.get(agent.parentAgentId) ?? []), ...live]);
      }
    }
    return found;
  }

  private agentsOn(serverId: string): Promise<RemoteAgent[]> {
    const now = this.now();
    const cached = this.cache.get(serverId);
    if (cached && now - cached.at < REMOTE_CACHE_MS) return cached.agents;
    const agents = this.source.agents(serverId).catch((error) => {
      this.log(`[status] could not list agents on host ${serverId}; counting none`, error);
      return [];
    });
    this.cache.set(serverId, { at: now, agents });
    return agents;
  }
}

/** `root` and its descendants on one host that are live, root first. */
function liveIn(root: RemoteAgent, children: ReadonlyMap<string, readonly RemoteAgent[]>): string[] {
  const seen = new Set<string>();
  const live: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const agent = queue.shift()!;
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
    if (agent.live) live.push(agent.id);
    queue.push(...(children.get(agent.id) ?? []));
  }
  return live;
}

interface Page<T> {
  entries: T[];
  pageInfo: { hasMore: boolean; nextCursor?: string | null };
}
interface RemoteAgentPayload {
  id: string;
  status: string;
  workspaceId?: string | null;
  archivedAt?: unknown;
  internal?: boolean;
  labels?: Record<string, string> | null;
}
/** The slice of a host-bound `PaseoApi` this reads. */
interface RemoteApi {
  workspaces: { list(input: object): Promise<Page<{ id: string; status?: string }>> };
  agents: { list(input: object): Promise<Page<{ agent: RemoteAgentPayload }>> };
  dispose(): Promise<void>;
}
/**
 * The slice of `PaseoApi.hosts` this reads. COMPAT(hostDirectory): `@getpaseo/client` has `hosts` since 0.17
 * (connected hosts); the SDK pin here (0.12) doesn't, and hosts before it lack the field at runtime.
 */
interface HostsApi {
  hosts?: {
    list(): Promise<{ hosts: { serverId: string | null; enabled: boolean; status: string }[] }>;
    client(serverId: string): Promise<RemoteApi>;
  };
}

async function allPages<T>(read: (cursor: string | undefined) => Promise<Page<T>>): Promise<T[]> {
  const found: T[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await read(cursor);
    found.push(...entries);
    cursor = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return found;
}

/** Reads connected hosts through the daemon's host directory (`hosts.list`, `hosts.client`). */
export function hostSource(api: () => object, selfServerId: () => Promise<string | null>): RemoteSource {
  const hosts = () => (api() as HostsApi).hosts;
  return {
    selfServerId,
    async onlineHosts() {
      const directory = hosts();
      if (!directory) return [];
      return (await directory.list()).hosts.flatMap((host) => (host.enabled && host.status === "online" && host.serverId ? [host.serverId] : []));
    },
    async agents(serverId) {
      const directory = hosts();
      if (!directory) return [];
      const remote = await directory.client(serverId);
      try {
        const busy = new Set(
          (await allPages((cursor) => remote.workspaces.list({ includeBackground: true, page: { limit: 200, cursor } })))
            .filter((workspace) => workspace.status === "running")
            .map((workspace) => workspace.id),
        );
        const agents = await allPages((cursor) =>
          remote.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200, cursor } }),
        );
        return agents
          .map(({ agent }) => agent)
          .filter((agent) => !agent.archivedAt && !agent.internal)
          .map((agent) => {
            const link = linkOf(agent);
            return {
              id: agent.id,
              live: agent.status === "running" || agent.status === "initializing" || (!!agent.workspaceId && busy.has(agent.workspaceId)),
              parentAgentId: link.parentAgentId,
              parentServerId: link.parentServerId ?? null,
            };
          });
      } finally {
        await remote.dispose().catch(() => undefined);
      }
    },
  };
}
