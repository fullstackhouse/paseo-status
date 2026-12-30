import { PARENT_AGENT_ID_LABEL } from "./liveness";

/**
 * Set by Paseo (0.17+) beside `paseo.parent-agent-id` on agents `create_agent` started: the server id of the
 * host the parent runs on. With connected hosts the parent can run on another machine, and its agent id
 * then names an agent there, not here.
 */
export const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";

/** An agent as far as helper detection needs it. */
export interface AgentLink {
  id: string;
  workspaceId?: string | null;
  /** The `paseo.parent-agent-id` label: the agent that started this one with `create_agent`. */
  parentAgentId: string | null;
  /** The `paseo.parent-server-id` label: the host that parent runs on. Absent on agents older hosts started. */
  parentServerId?: string | null;
}

/** An agent's parent labels. */
export function linkOf(agent: { id: string; workspaceId?: string | null; labels?: Record<string, string> | null }): AgentLink {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId ?? null,
    parentAgentId: agent.labels?.[PARENT_AGENT_ID_LABEL] ?? null,
    parentServerId: agent.labels?.[PARENT_SERVER_ID_LABEL] ?? null,
  };
}

/**
 * The agent's parent on this host: none when the parent runs on another one. `selfServerId` is this daemon's
 * server id; unknown (`null`), every parent counts as local, as before connected hosts.
 */
export function localParentId(agent: AgentLink, selfServerId: string | null = null): string | null {
  if (!agent.parentAgentId) return null;
  if (agent.parentServerId && selfServerId && agent.parentServerId !== selfServerId) return null;
  return agent.parentAgentId;
}

/**
 * A helper works inside the workspace of the agent that started it, and that agent reports status for the
 * job. An agent started in a workspace of its own leads that workspace, so it is no helper, and so does an
 * agent another host started: no agent here reports for it. A parent on this host that can't be found
 * keeps the child a helper.
 */
export function isHelperOf(agent: AgentLink, parent: AgentLink | null | undefined, selfServerId: string | null = null): boolean {
  if (!localParentId(agent, selfServerId)) return false;
  if (!parent) return true;
  return (parent.workspaceId ?? null) === (agent.workspaceId ?? null);
}

/** The helpers among `agents`, each judged against its parent in the same list. */
export function helperIds(agents: readonly AgentLink[], selfServerId: string | null = null): Set<string> {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return new Set(
    agents
      .filter((agent) => {
        const parentId = localParentId(agent, selfServerId);
        return parentId !== null && isHelperOf(agent, byId.get(parentId), selfServerId);
      })
      .map((agent) => agent.id),
  );
}

/** Whether `agentId` is the workspace's only chat, helpers aside. `agents` are the host's open ones. */
export function isOnlyChat(agents: readonly AgentLink[], agentId: string, workspaceId: string, selfServerId: string | null = null): boolean {
  const helpers = helperIds(agents, selfServerId);
  const chats = agents.filter((agent) => agent.workspaceId === workspaceId && !helpers.has(agent.id));
  return chats.length === 1 && chats[0]!.id === agentId;
}
