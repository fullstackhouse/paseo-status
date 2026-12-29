import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginScreenProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { contributeChatCards } from "./client/chat-cards";
import { ChatTitleSettings } from "./client/settings";
import { contributeStatusHistory, contributeStatusRequests, opensOverview, toggleOverview } from "./client/overview";
import { contributeWorkspaceSummaries } from "./client/summary";
import { age, AgentStatus, ANSWERED_LABEL, POLL_MS, STATE_LABELS, StatusView } from "./client/StatusView";
import { countLabel, progressOf } from "./shared/milestones";
import { isAnswered, listStatuses, refreshStatus, STALE_TURNS, type Status, type TurnState } from "./shared/status";

const STATE_ICONS: Record<Status["state"], string> = {
  working: "LoaderCircle",
  waiting_on_you: "Hand",
  blocked: "CirclePause",
  done: "CircleCheck",
};

function WorkspacePanel({ theme, layout, workspaceId, navigation }: PluginWorkspacePanelProps) {
  return (
    <StatusView
      theme={theme}
      compact={layout.compact}
      workspaceId={workspaceId}
      openAgent={navigation ? (agentId) => navigation.openAgent({ agentId }) : undefined}
    />
  );
}

function GlobalScreen({ theme, layout, navigation }: PluginScreenProps) {
  return (
    <StatusView
      theme={theme}
      compact={layout.compact}
      openAgent={navigation ? (agentId) => navigation.openAgent({ agentId }) : undefined}
    />
  );
}

function PillPopover({ theme, layout, workspaceId, ...context }: PluginButtonContentProps) {
  if (context.context !== "agent") return null;
  return <AgentStatus theme={theme} compact={layout.compact} workspaceId={workspaceId} agentId={context.agentId} />;
}

/** The pill's face: the card's state with its milestone count (its age without one), or a nudge when there is no card. */
function pillFace(status: Status | undefined, agent: TurnState): { label: string; icon: string } {
  if (!status) return { label: "No status", icon: "Gauge" };
  const stale = status.turnsSince >= STALE_TURNS ? " · stale" : "";
  const answered = isAnswered(status, agent);
  const progress = progressOf(status);
  return {
    label: `${answered ? ANSWERED_LABEL : STATE_LABELS[status.state]} · ${progress ? countLabel(progress) : age(status.updatedAt)}${stale}`,
    icon: answered ? "MessageCircleReply" : STATE_ICONS[status.state],
  };
}

/** A composer pill per agent showing its status; pressing it opens Overview, or the card in a popover on older hosts. */
function contributePills(client: PluginClientContext): () => void {
  const pills = new Map<string, PluginButtonRegistration>();
  const lifetime = new AbortController();

  const register = (agent: { id: string; workspaceId?: string | null }) => {
    const { id: agentId, workspaceId } = agent;
    if (lifetime.signal.aborted || !workspaceId || pills.has(agentId)) return;
    pills.set(
      agentId,
      client.addComposerPill({
        id: "status",
        workspaceId,
        agentId,
        button: {
          title: "Status",
          ...pillFace(undefined, undefined),
          behavior: opensOverview(client)
            ? { kind: "action", onPress: () => toggleOverview(client, workspaceId, agentId) }
            : { kind: "popover", Content: PillPopover },
        },
      }),
    );
  };
  const drop = (agentId: string) => {
    pills.get(agentId)?.remove();
    pills.delete(agentId);
  };

  const refreshFaces = async () => {
    const { statuses, agents } = await client.rpc(listStatuses, {});
    const byAgent = new Map(statuses.map((status) => [status.agentId, status]));
    for (const [agentId, pill] of pills) pill.update(pillFace(byAgent.get(agentId), agents[agentId]));
  };
  const timer = setInterval(() => void refreshFaces().catch(() => undefined), POLL_MS * 2);

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          for (const agentId of [...pills.keys()]) drop(agentId);
          for (const { agent } of entries) register(agent);
          void refreshFaces().catch(() => undefined);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") return register(update.agent);
          drop(update.agentId);
        },
      });
      return undefined;
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("[status] agent observation failed", error);
    });

  return () => {
    lifetime.abort();
    clearInterval(timer);
    for (const agentId of [...pills.keys()]) drop(agentId);
  };
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "status",
    title: "Status",
    icon: "Gauge",
    context: "workspace",
    locations: ["workspace", "explorer"],
    Component: WorkspacePanel,
  });
  client.addScreen({ id: "status", title: "Status", Component: GlobalScreen });
  client.addSettingsScreen({ id: "chat-titles", title: "Chat titles", icon: "MessageSquareText", Component: ChatTitleSettings });
  client.addCommandCenterItem({
    id: "open-status",
    title: "Open status for this workspace",
    icon: "Gauge",
    context: "workspace",
    keywords: ["status", "tldr", "summary", "where are we"],
    onSelect: ({ openPanel }) => openPanel("status"),
  });
  client.addCommandCenterItem({
    id: "open-all-status",
    title: "Open status across workspaces",
    icon: "Gauge",
    context: "global",
    keywords: ["status", "tldr", "summary", "where are we"],
    onSelect: ({ openScreen }) => openScreen({ screenId: "status" }),
  });
  // Replaces typing "tldr, where are we?": the agent updates its card instead of answering in chat.
  client.addSlashCommand({
    name: "paseo-status",
    description: "Ask this agent to update its status card",
    argumentHint: "",
    context: "agent",
    async onSubmit({ agent, rpc, openPanel }) {
      await rpc(refreshStatus, { agentId: agent.id });
      openPanel("status");
    },
  });
  // A status_set call in the chat becomes the status it published, folded to one line, so it can be read in place.
  const removeChatCards = contributeChatCards(client);
  const removePills = contributePills(client);
  // What each card says, for Paseo's Overview tab and, as facts, its workspace attention (sidebar grouping).
  const removeSummaries = contributeWorkspaceSummaries(client);
  const removeStatusRequests = contributeStatusRequests(client);
  const removeStatusHistory = contributeStatusHistory(client);
  return () => {
    removeChatCards();
    removePills();
    removeSummaries();
    removeStatusRequests();
    removeStatusHistory();
  };
}
