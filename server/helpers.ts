/** An agent as far as helper detection needs it. */
export interface AgentLink {
  id: string;
  workspaceId?: string | null;
  /** The `paseo.parent-agent-id` label: the agent that started this one with `create_agent`. */
  parentAgentId: string | null;
}

/**
 * A helper works inside the workspace of the agent that started it, and that agent reports status for the
 * job. An agent started in a workspace of its own leads that workspace, so it is no helper. A parent that
 * can't be found keeps the child a helper.
 */
export function isHelperOf(agent: AgentLink, parent: AgentLink | null | undefined): boolean {
  if (!agent.parentAgentId) return false;
  if (!parent) return true;
  return (parent.workspaceId ?? null) === (agent.workspaceId ?? null);
}

/** The helpers among `agents`, each judged against its parent in the same list. */
export function helperIds(agents: readonly AgentLink[]): Set<string> {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return new Set(
    agents.filter((agent) => agent.parentAgentId && isHelperOf(agent, byId.get(agent.parentAgentId))).map((agent) => agent.id),
  );
}
