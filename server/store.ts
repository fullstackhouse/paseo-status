import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextPlan, type Plan } from "../shared/milestones";
import type { Status } from "../shared/status";
import { StatusHistoryLog } from "./history";

type WorkspaceFile = Record<string, Status>;

export type StatusInput = Pick<Status, "state" | "goal" | "tldr" | "now" | "done" | "next" | "blockedBy" | "milestones" | "openEnded">;

/** What an update keeps from the one before when it leaves it out: the goal and the plan. "" clears the goal. */
export function carryOver(previous: Pick<Status, "goal"> & Plan | undefined, input: Pick<StatusInput, "goal" | "milestones" | "openEnded">, at: string): Pick<Status, "goal"> & Plan {
  return { goal: input.goal === undefined ? previous?.goal : input.goal.trim() || undefined, ...nextPlan(previous, input, at) };
}

/** One JSON file per workspace, keyed by agent. Single writer (the plugin process). */
export class StatusStore {
  private readonly dir: string;
  private readonly cache = new Map<string, WorkspaceFile>();
  /** agentId → workspaceId for every status loaded, so turn hooks need no lookup. */
  private readonly owners = new Map<string, string>();
  readonly history: StatusHistoryLog;

  constructor(root: string, private readonly now: () => Date = () => new Date()) {
    this.dir = join(root, "workspaces");
    mkdirSync(this.dir, { recursive: true });
    this.history = new StatusHistoryLog(root);
    for (const id of this.workspaceIds()) this.read(id);
  }

  list(workspaceId?: string): Status[] {
    const ids = workspaceId ? [workspaceId] : this.workspaceIds();
    return ids.flatMap((id) => Object.values(this.read(id))).filter((status) => !status.archived);
  }

  get(agentId: string): Status | undefined {
    const workspaceId = this.owners.get(agentId);
    return workspaceId ? this.read(workspaceId)[agentId] : undefined;
  }

  /** A `title` in the input named the chat; it isn't part of the card. */
  set(workspaceId: string, agentId: string, { title: _title, ...input }: StatusInput & { title?: string }): Status {
    const previous = this.get(agentId);
    const updatedAt = this.now().toISOString();
    const status = this.write(workspaceId, agentId, {
      ...input,
      ...carryOver(previous, input, updatedAt),
      blockedBy: input.blockedBy?.length ? input.blockedBy : undefined,
      agentId,
      workspaceId,
      updatedAt,
      turnsSince: 0,
      repliesSince: 0,
      setThisTurn: true,
      refreshPending: previous?.refreshPending,
    });
    this.record(status);
    return status;
  }

  /** The card is already published, so a history that can't be written is logged, not thrown. */
  private record(status: Status): void {
    const { workspaceId, agentId, updatedAt: at, state, goal, tldr, now, done, next, blockedBy, milestones, openEnded } = status;
    try {
      this.history.append(workspaceId, { at, agentId, state, goal, tldr, now, done, next, blockedBy, milestones, openEnded });
    } catch (error) {
      console.error(`[status] could not record the update of ${agentId}`, error);
    }
  }

  /** Bookkeeping that does not count as the agent updating its status. */
  patch(agentId: string, patch: Partial<Pick<Status, "turnsSince" | "repliesSince" | "setThisTurn" | "refreshPending" | "refreshRequestedAt" | "archived">>): Status | undefined {
    const current = this.get(agentId);
    if (!current) return undefined;
    return this.write(current.workspaceId, agentId, { ...current, ...patch });
  }

  /**
   * Counts the turn as stale unless the agent set its status during it, and as a reply when `answers`
   * (a person or child agent started it, not a plugin's own prompt).
   */
  turnEnded(agentId: string, answers = true): Status | undefined {
    const current = this.get(agentId);
    if (!current) return undefined;
    if (current.setThisTurn) return this.patch(agentId, { setThisTurn: false });
    const replies = current.repliesSince ?? current.turnsSince;
    return this.patch(agentId, { turnsSince: current.turnsSince + 1, repliesSince: answers ? replies + 1 : replies });
  }

  private write(workspaceId: string, agentId: string, status: Status): Status {
    const file = { ...this.read(workspaceId), [agentId]: status };
    const path = this.path(workspaceId);
    writeFileSync(`${path}.tmp`, JSON.stringify(file, null, 2));
    renameSync(`${path}.tmp`, path);
    this.cache.set(workspaceId, file);
    this.owners.set(agentId, workspaceId);
    return status;
  }

  private workspaceIds(): string[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => decodeURIComponent(name.slice(0, -".json".length)));
  }

  private path(workspaceId: string): string {
    return join(this.dir, `${encodeURIComponent(workspaceId)}.json`);
  }

  private read(workspaceId: string): WorkspaceFile {
    const cached = this.cache.get(workspaceId);
    if (cached) return cached;
    const path = this.path(workspaceId);
    const file: WorkspaceFile = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    this.cache.set(workspaceId, file);
    for (const agentId of Object.keys(file)) this.owners.set(agentId, workspaceId);
    return file;
  }
}
