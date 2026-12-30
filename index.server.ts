import type { PaseoApi } from "@getpaseo/client";
import { latestTurn, type PluginServerContext } from "@getpaseo/plugin/server";
import { answersTurn, type Backing, type TurnOrigin, turnPrompt, listStatuses, needsYouSince, type BlockerView, type Status, refreshAll, refreshStatus, syncAsks, type SilentAgent } from "./shared/status";
import { AgentDirectory, pickCaller } from "./server/agents";
import { BlockerResolver, ghPullRequest, type AgentFacts } from "./server/blockers";
import { HistoryImport } from "./server/import";
import { installBridge } from "./server/bridge";
import { chatNamer, hostNamesChats } from "./server/chat-title";
import { Equipped } from "./server/equipped";
import { type AgentLink, helperIds, isHelperOf, isOnlyChat, linkOf as linkOfAgent, localParentId } from "./server/helpers";
import { selfServerId } from "./server/hosts";
import { listen } from "./server/listener";
import { hasBackgroundWork, Liveness, type LiveAgent } from "./server/liveness";
import { dataDir } from "./server/paths";
import { hostSource, RemoteChildren } from "./server/remote";
import { isStatusPermission } from "./server/permissions";
import { StatusService, type Courier } from "./server/service";
import { reportNeedsYou, snoozedWorkspaces } from "./server/snooze";
import { StatusStore } from "./server/store";
import { hostNamesWorkspaces, setAutomaticWorkspaceTitle } from "./server/workspace-title";
import { historyPage, statusHistory } from "./shared/history";
import { chatTitleSettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  const dir = dataDir();
  const mcp = installBridge(dir);
  // The daemon session behind `paseo` lives as long as this subprocess; any hook or handler hands it over.
  let paseo: PaseoApi | null = null;
  const capture = (api: PaseoApi) => {
    if (paseo) return;
    paseo = api;
    void pruneHistory(api).catch((error) => console.error("[status] could not prune old history", error));
    void importHistory(api).catch((error) => console.error("[status] could not import earlier updates", error));
  };
  const requirePaseo = () => {
    if (!paseo) throw new Error("No daemon session yet");
    return paseo;
  };

  const agents = new AgentDirectory(dir, async (agentId) => {
    const handle = requirePaseo().agents.ref(agentId);
    await handle.refresh();
    return handle.workspaceId;
  });
  const callerIn = async (cwd: string) => {
    // The caller is mid-turn during its own tool call; background workspaces are left out unless asked for.
    const { entries } = await requirePaseo().agents.list({
      includeBackground: true,
      filter: { statuses: ["running"], includeBackground: true },
      page: { limit: 200 },
    });
    return pickCaller(entries.map((entry) => entry.agent), cwd);
  };
  const store = new StatusStore(dir);
  const historyImport = new HistoryImport(dir, store);
  /** Once per load: drops the history of workspaces that are gone. */
  const pruneHistory = async (api: PaseoApi) => {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const { entries, pageInfo } = await api.workspaces.list({ includeBackground: true, page: { limit: 200, cursor } });
      for (const workspace of entries) ids.add(workspace.id);
      cursor = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    store.history.prune(ids);
  };
  /** Every agent on the host that isn't archived, background workspaces included. */
  const openAgents = async (api: PaseoApi): Promise<AgentPayload[]> => {
    const found: AgentPayload[] = [];
    let cursor: string | undefined;
    do {
      const { entries, pageInfo } = await api.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200, cursor } });
      for (const { agent } of entries) if (!agent.archivedAt) found.push(agent);
      cursor = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    return found;
  };
  /** Gives agents from before the history the updates in their Claude transcripts. */
  const importHistory = async (api: PaseoApi) => {
    const agents = await openAgents(api);
    await historyImport.run(
      agents.flatMap(({ id, workspaceId, cwd, createdAt, persistence }) =>
        workspaceId ? [{ id, workspaceId, cwd, createdAt, sessionId: persistence?.sessionId }] : [],
      ),
    );
  };
  const courier: Courier = {
    async state(agentId) {
      const handle = requirePaseo().agents.ref(agentId);
      const found = await handle.refresh();
      if (!found || handle.archivedAt) return "gone";
      if (handle.status !== "running" && handle.status !== "initializing") return "idle";
      // COMPAT(supportsSteering): hosts before fullstackhouse/paseo#115 omit it; those wait for the turn to end.
      return handle.capabilities?.supportsSteering ? "steerable" : "running";
    },
    async send(agentId, text) {
      await requirePaseo().agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
    },
  };
  const equipped = new Equipped(dir);
  const isBackground = async (workspaceId: string) =>
    (await requirePaseo().workspaces.ref(workspaceId).refresh())?.background === true;
  // This daemon's server id: an agent whose parent label names another server was started from another host.
  const ownServerId = selfServerId();
  const linkOf = async (agentId: string): Promise<AgentLink | null> => {
    const agent = (await requirePaseo().agents.ref(agentId).refresh())?.agent;
    return agent ? linkOfAgent(agent) : null;
  };
  const isHelper = async (agentId: string) => {
    const agent = await linkOf(agentId);
    if (!agent?.parentAgentId) return false;
    const self = await ownServerId(requirePaseo());
    const parentId = localParentId(agent, self);
    return !!parentId && isHelperOf(agent, await linkOf(parentId), self);
  };
  /** Paseo's label on an agent a schedule started (fullstackhouse/paseo#372). */
  const isScheduledRun = async (agentId: string) =>
    !!(await requirePaseo().agents.ref(agentId).refresh())?.agent?.labels?.["paseo.schedule-run"]?.trim();
  const chatTitles = server.registerSettings(chatTitleSettings);
  /** "Name chats from the status card" is on, on a host that takes the title. */
  const namesChats = async () => {
    if (!paseo || !hostNamesChats(paseo)) return false;
    const settings = await chatTitles.read();
    return settings.status === "ready" && settings.values.nameChats;
  };
  /** "Name workspaces from the status card" is on, on a host that takes the title. */
  const namesWorkspaces = async () => {
    if (!paseo || !hostNamesWorkspaces(paseo)) return false;
    const settings = await chatTitles.read();
    return settings.status === "ready" && settings.values.nameWorkspaces;
  };
  /** Several chats would take turns renaming their workspace, so only a workspace's one chat names it. */
  const nameWorkspace = async (agentId: string, workspaceId: string, title: string) => {
    const api = requirePaseo();
    const agents = (await openAgents(api)).filter((agent) => !agent.internal).map(linkOfAgent);
    if (!isOnlyChat(agents, agentId, workspaceId, await ownServerId(api))) return false;
    return setAutomaticWorkspaceTitle(api, workspaceId, title);
  };
  const service = new StatusService(
    store,
    courier,
    (agentId) => agents.workspaceOf(agentId),
    (agentId) => equipped.has(agentId),
    undefined,
    isBackground,
    isHelper,
    chatNamer(requirePaseo),
    namesChats,
    isScheduledRun,
    nameWorkspace,
    namesWorkspaces,
  );

  type AgentPayload = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
  /** The helpers among `agents`, judged against this daemon's server id. */
  const helpersAmong = async (api: PaseoApi, agents: readonly AgentPayload[]) => helperIds(agents.map(linkOfAgent), await ownServerId(api));
  /** Helpers' cards from before stay hidden: the agent that started them reports status. */
  const visibleCards = (helpers: ReadonlySet<string>, workspaceId?: string) =>
    store.list(workspaceId).filter((status) => !helpers.has(status.agentId));
  /** Live agents in a workspace that have never published a status. */
  const silentAgents = async (api: PaseoApi, live: AgentPayload[], workspaceId: string): Promise<SilentAgent[]> => {
    const helpers = await helpersAmong(api, live);
    return live
      .filter((agent) => agent.workspaceId === workspaceId && !helpers.has(agent.id) && !store.get(agent.id))
      .map((agent) => ({ agentId: agent.id, title: agent.title ?? null }));
  };
  const isRunning = (agent: AgentPayload) => agent.status === "running" || agent.status === "initializing";
  const liveAgents = async (api: PaseoApi): Promise<AgentPayload[]> =>
    (await api.agents.list()).entries.map(({ agent }) => agent).filter((agent) => !agent.archivedAt && !agent.internal);

  const blockerResolver = new BlockerResolver({
    pullRequest: ghPullRequest,
    agents: async () => {
      const agents = await openAgents(requirePaseo());
      return agents.map((agent): AgentFacts => ({ id: agent.id, title: agent.title ?? null, workspaceId: agent.workspaceId ?? null, status: agent.status }));
    },
    workspace: async (id) => {
      const workspace = await requirePaseo().workspaces.ref(id).refresh();
      return workspace ? { id: workspace.id, title: workspace.title || workspace.name || null } : null;
    },
  });
  /** What each blocked card waits on, resolved for display; cards in other states show none. */
  const resolveBlockers = async (statuses: readonly Status[]): Promise<Record<string, BlockerView[]>> => {
    const blocked = statuses.filter((status) => status.state === "blocked" && status.blockedBy?.length);
    const resolved = await Promise.all(blocked.map(async (status) => [status.agentId, await blockerResolver.resolve(status.blockedBy!)] as const));
    return Object.fromEntries(resolved);
  };

  /** Every non-archived agent on the host, background workspaces included: any can be a descendant. */
  const everyAgent = async (api: PaseoApi): Promise<LiveAgent[]> => {
    const self = await ownServerId(api);
    const busyWorkspaces = new Set<string>();
    let page: string | undefined;
    do {
      const { entries, pageInfo } = await api.workspaces.list({ includeBackground: true, page: { limit: 200, cursor: page } });
      for (const workspace of entries) if (workspace.status === "running") busyWorkspaces.add(workspace.id);
      page = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
    } while (page);
    return (await openAgents(api)).map((agent) => ({
      id: agent.id,
      running: isRunning(agent),
      // A parent on another host is not in this list; one here with the same id is another agent.
      parentAgentId: localParentId(linkOfAgent(agent), self),
      workspaceId: agent.workspaceId ?? null,
      workspaceBusy: !!agent.workspaceId && busyWorkspaces.has(agent.workspaceId),
    }));
  };
  // Children an agent here started on a connected host (`create_agent` with a `serverId`): no list here shows them.
  const remoteChildren = new RemoteChildren(hostSource(requirePaseo, () => ownServerId(requirePaseo())));
  const liveness = new Liveness(
    (agentId) => hasBackgroundWork(requirePaseo().agents.ref(agentId)),
    undefined,
    (agentId) => void service.wake(agentId).catch((error) => console.error(`[status] could not wake ${agentId}`, error)),
    (agentIds) => remoteChildren.liveDescendants(agentIds),
  );
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** What backs each shown card now (sending the wake-ups that fell due), and arms a timer for the next one. */
  const assess = async (api: PaseoApi) => {
    let cards: Status[] = [];
    const { backing } = await liveness.assess(async () => {
      const agents = await everyAgent(api);
      // `everyAgent` already left out parents on other hosts, so their children lead here.
      cards = visibleCards(helperIds(agents));
      return { agents, statuses: cards };
    });
    const due = liveness.nextWakeAt();
    if (due !== undefined && !wakeTimer) {
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        void assess(api).catch((error) => console.error("[status] wake check failed", error));
      }, Math.max(0, due - Date.now()) + 1000);
    }
    return { backing, cards };
  };
  /** What backs each shown card now, for Paseo's workspace attention; Paseo decides what it means. */
  const backingOf = async (api: PaseoApi): Promise<Record<string, Backing>> => {
    const { backing, cards } = await assess(api);
    return Object.fromEntries(cards.flatMap((card) => (backing.has(card.agentId) ? [[card.agentId, withPluginTurn(card.agentId, backing.get(card.agentId)!)] as const] : [])));
  };

  /**
   * Reports snoozed workspaces whose work came back to the human after the snooze began: a card
   * turned waiting or done. The host decides, from its snoozed-workspace setting, whether that wakes them.
   */
  const reportSnoozedNeedingYou = async (api: PaseoApi) => {
    const snoozed = await snoozedWorkspaces(api);
    if (snoozed.length === 0) return;
    const { backing, cards } = await assess(api);
    const agentOf = (agentId: string) => withPluginTurn(agentId, backing.get(agentId) ?? { running: false, live: false });
    for (const workspace of snoozed) {
      const agentId = needsYouSince(
        cards.filter((card) => card.workspaceId === workspace.id),
        workspace.snoozedAt,
        agentOf,
      );
      if (agentId && (await reportNeedsYou(api, workspace.id, agentId))) {
        console.log(`[status] woke snoozed workspace ${workspace.id}: it needs you`);
      }
    }
  };
  const afterStatusChange = (api: PaseoApi) =>
    void reportSnoozedNeedingYou(api).catch((error) => console.error("[status] could not report snoozed workspaces", error));

  server.before("agent.create", ({ request }, { paseo: api }) => {
    capture(api);
    return { ...request, config: { ...request.config, mcpServers: { ...request.config.mcpServers, status: mcp } } };
  });
  server.before("agent.session_open", ({ request }, { paseo: api }) => {
    capture(api);
    if (request.workspaceId) agents.remember(request.agentId, request.workspaceId);
  });
  server.on("agent.created", ({ agent }, { paseo: api }) => {
    capture(api);
    equipped.add(agent.id);
    if (agent.workspaceId) agents.remember(agent.id, agent.workspaceId);
  });
  // Turns a plugin's own prompt started (an Asks check, a reminder, a Refresh): they answer no card while they run.
  const pluginTurns = new Set<string>();
  const withPluginTurn = <T extends { running: boolean }>(agentId: string, agent: T): T =>
    agent.running && pluginTurns.has(agentId) ? { ...agent, pluginTurn: true } : agent;
  // Who started each running turn, when the host says (`turnOrigin`); read again when the turn ends.
  const turnOrigins = new Map<string, TurnOrigin>();
  server.on("agent.turn_started", (event, { paseo: api }) => {
    const { agent } = event;
    capture(api);
    // COMPAT(turnOrigin): FSH hosts since fullstackhouse/paseo#271 send `origin`; the npm SDK types don't have it yet.
    const origin = (event as { origin?: TurnOrigin }).origin;
    if (origin) turnOrigins.set(agent.id, origin);
    else turnOrigins.delete(agent.id);
    const mark = (answers: boolean) => (answers ? pluginTurns.delete(agent.id) : pluginTurns.add(agent.id));
    // A plugin's relayed answer still needs the prompt text to tell from its own nudges.
    if (origin && origin.kind !== "plugin") {
      mark(answersTurn({ origin }));
      return;
    }
    void latestTurn(api.agents.ref(agent.id).timeline)
      .then((turn) => {
        const prompt = turnPrompt(turn);
        mark(answersTurn(origin ? { ...prompt, origin } : prompt));
      })
      .catch((error) => console.error("[status] could not read the turn's prompt", error));
  });
  server.on("agent.turn_ended", ({ agent }, { paseo: api }) => {
    capture(api);
    pluginTurns.delete(agent.id);
    const origin = turnOrigins.get(agent.id);
    turnOrigins.delete(agent.id);
    liveness.turnEnded(agent.id);
    void latestTurn(api.agents.ref(agent.id).timeline)
      .then((timeline) => service.turnEnded(agent.id, timeline, origin))
      // A child stopping may leave its parent's working card with nothing behind it.
      .then(() => assess(api))
      .then(() => afterStatusChange(api))
      .catch((error) => console.error("[status] turn bookkeeping failed", error));
  });
  // Plan mode and Codex prompt even for preapproved MCP tools. status_set only writes this plugin's card.
  server.on("agent.permission_requested", async ({ agent, request }, { paseo: api }) => {
    capture(api);
    if (!isStatusPermission(request)) return;
    await api.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });
  server.on("agent.archived", ({ agent }, { paseo: api }) => {
    capture(api);
    store.patch(agent.id, { archived: true });
  });

  server.handle(listStatuses, async ({ workspaceId, withBacking }, { paseo: api }) => {
    capture(api);
    const live = await liveAgents(api);
    const statuses = visibleCards(await helpersAmong(api, live), workspaceId).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const agents = Object.fromEntries(
      live.map((agent) => [agent.id, withPluginTurn(agent.id, { title: agent.title ?? null, running: isRunning(agent) })]),
    );
    const workspaces = workspaceId
      ? {}
      : Object.fromEntries((await api.workspaces.list()).entries.map((workspace) => [workspace.id, workspace.title || workspace.name]));
    const silent = workspaceId ? await silentAgents(api, live, workspaceId) : [];
    // Only the workspace summaries ask: it lists and probes every agent on the host.
    const backing =
      withBacking && !workspaceId
        ? await backingOf(api).catch((error) => {
            console.error("[status] could not work out what backs each card", error);
            return undefined;
          })
        : undefined;
    const blockers = await resolveBlockers(statuses).catch((error) => {
      console.error("[status] could not resolve blockers", error);
      return {};
    });
    return { statuses, silent, agents, workspaces, backing, blockers };
  });
  server.handle(statusHistory, ({ workspaceId, ...request }, { paseo: api }) => {
    capture(api);
    return historyPage(store.history.read(workspaceId), request, (agentId) => historyImport.earlierMissing(agentId));
  });
  server.handle(refreshAll, async ({ workspaceId, auto, about }, { paseo: api }) => {
    capture(api);
    const silent = workspaceId && !auto ? (await silentAgents(api, await liveAgents(api), workspaceId)).map((agent) => agent.agentId) : [];
    return service.refreshAll(workspaceId, { auto, silent, about });
  });
  server.handle(refreshStatus, ({ agentId, about }, { paseo: api }) => {
    capture(api);
    return service.refresh(agentId, { about });
  });
  server.handle(syncAsks, ({ agentId }, { paseo: api }) => {
    capture(api);
    return service.syncAsks(agentId);
  });

  const listening = listen(dir, {
    // The bridge sends its agent ID: helpers get neither.
    "/instructions": async ({ agentId }) => service.instructionsFor(agentId ?? null),
    "/tools": async ({ agentId }) => service.toolsFor(agentId ?? null),
    "/call": async ({ agentId, cwd, name, arguments: args }) => {
      const result = await service.callTool(agentId ?? (cwd ? await callerIn(cwd) : null), name, args);
      if (paseo) afterStatusChange(paseo);
      return result;
    },
    // The same Refresh the UI does, for scripts and terminal use.
    "/refresh": async (input) => {
      const { agentId, about } = refreshStatus.input.parse(input);
      return service.refresh(agentId, { about });
    },
    // What each blocked card waits on, as the Overview shows it, for checking it from a terminal.
    "/blockers": async () => ({ blockers: await resolveBlockers(store.list()) }),
    // What backs each card, as Paseo's workspace attention gets it, for checking it from a terminal.
    "/backing": async () => ({ backing: await backingOf(requirePaseo()) }),
  });

  return async () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    (await listening).close();
  };
}
