import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { MilestoneSchema, needsRoom, type Milestone } from "./milestones";
import { BlockerSchema, STATES } from "./status";

/** One status_set call, as the card read after it: the goal and milestones it left out are filled in. */
export const UpdateSchema = z.object({
  at: z.string(),
  agentId: z.string(),
  state: z.enum(STATES),
  goal: z.string().optional(),
  tldr: z.string(),
  now: z.string().optional(),
  done: z.array(z.string()),
  next: z.array(z.string()),
  blockedBy: z.array(BlockerSchema).optional(),
  milestones: z.array(MilestoneSchema).optional(),
  openEnded: z.boolean().optional(),
});
export type Update = z.infer<typeof UpdateSchema>;

export const TimelineEventSchema = z.discriminatedUnion("kind", [
  /** The first update on record, with the goal as first written. */
  z.object({ kind: z.literal("start"), at: z.string(), goal: z.string().optional() }),
  z.object({ kind: z.literal("goal"), at: z.string(), goal: z.string() }),
  z.object({
    kind: z.literal("finished"),
    at: z.string(),
    milestone: MilestoneSchema,
    /** Already done when first listed, so `at` is when it was recorded, not when it was finished. */
    earlier: z.boolean().optional(),
  }),
  /** A finished milestone the agent took back. */
  z.object({ kind: z.literal("reopened"), at: z.string(), milestone: MilestoneSchema }),
  z.object({ kind: z.literal("added"), at: z.string(), milestones: z.array(MilestoneSchema) }),
  z.object({ kind: z.literal("dropped"), at: z.string(), milestones: z.array(MilestoneSchema) }),
]);
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;

/**
 * What happened to one agent's job, oldest first, from its updates: the start, goal changes, finished
 * milestones, and milestones added or dropped after the first list. In work without an end new
 * milestones are expected, so they aren't scope changes.
 */
export function deriveTimeline(updates: readonly Update[]): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  let goal: string | undefined;
  let listed: Milestone[] | undefined;
  /** Finished ones that left a full list to make room: not dropped, and not new if they come back. */
  const hidden = new Map<string, Milestone>();
  for (const [index, update] of updates.entries()) {
    const { at } = update;
    if (index === 0) events.push({ kind: "start", at, ...(update.goal ? { goal: update.goal } : {}) });
    else if (update.goal && update.goal !== goal) {
      const start = events[0];
      // The goal may come a few updates in; the first one written is still what the job started as.
      if (goal === undefined && start?.kind === "start" && !start.goal) start.goal = update.goal;
      else events.push({ kind: "goal", at, goal: update.goal });
    }
    goal = update.goal ?? goal;
    if (!update.milestones) continue;
    events.push(...milestoneEvents(listed, update.milestones, hidden, { at, openEnded: update.openEnded === true }));
    listed = update.milestones;
  }
  return events;
}

function milestoneEvents(
  previous: readonly Milestone[] | undefined,
  next: readonly Milestone[],
  hidden: Map<string, Milestone>,
  { at, openEnded }: { at: string; openEnded: boolean },
): TimelineEvent[] {
  const before = new Map([...hidden, ...(previous ?? []).map((milestone) => [milestone.id, milestone] as const)]);
  const after = new Set(next.map((milestone) => milestone.id));
  const events: TimelineEvent[] = [];
  const added = previous?.length && !openEnded ? next.filter((milestone) => !before.has(milestone.id)) : [];
  if (added.length > 0) events.push({ kind: "added", at, milestones: added });
  const gone = (previous ?? []).filter((milestone) => !after.has(milestone.id));
  const madeRoom = previous !== undefined && needsRoom(previous, next) ? gone.filter((milestone) => milestone.state === "done") : [];
  for (const milestone of madeRoom) hidden.set(milestone.id, milestone);
  for (const id of after) hidden.delete(id);
  const dropped = gone.filter((milestone) => !hidden.has(milestone.id));
  if (dropped.length > 0) events.push({ kind: "dropped", at, milestones: dropped });
  for (const milestone of next) {
    const old = before.get(milestone.id);
    if (milestone.state === "done" && old?.state !== "done") {
      events.push({ kind: "finished", at, milestone, ...(previous?.length ? {} : { earlier: true }) });
    } else if (milestone.state !== "done" && old?.state === "done") {
      events.push({ kind: "reopened", at, milestone });
    }
  }
  return events;
}

/**
 * The agent a workspace's timeline follows when none is asked for: the one that last sent milestones,
 * else the one that last updated. Mixing agents would read as one dropping the other's milestones.
 */
export function leadAgent(updates: readonly Update[]): string | null {
  return (updates.findLast((update) => update.milestones?.length) ?? updates.at(-1))?.agentId ?? null;
}

export const UPDATES_PAGE = 50;

/** How one job got where it is: the derived timeline, and the updates it comes from, newest first, page by page. */
export const statusHistory = defineRpc({
  name: "status.history",
  input: z.object({
    workspaceId: z.string(),
    agentId: z.string().optional(),
    /** `before` of the previous page; without it, the newest updates. */
    before: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(200).default(UPDATES_PAGE),
  }),
  output: z.object({
    /** Whose history it is; null when there is none. */
    agentId: z.string().nullable(),
    timeline: z.array(TimelineEventSchema),
    /** The agent published updates before its first one here, and they couldn't be recovered. */
    earlierMissing: z.boolean(),
    updates: z.array(UpdateSchema),
    /** Pass back as `before` for older updates; null at the first one. */
    before: z.number().nullable(),
  }),
});
export type StatusHistory = z.infer<typeof statusHistory.output>;

export function historyPage(
  updates: readonly Update[],
  request: { agentId?: string; before?: number; limit: number },
  earlierMissing: (agentId: string) => boolean = () => false,
): StatusHistory {
  const agentId = request.agentId ?? leadAgent(updates);
  const own = updates.filter((update) => update.agentId === agentId);
  const end = Math.min(request.before ?? own.length, own.length);
  const start = Math.max(0, end - request.limit);
  return {
    agentId: own.length > 0 ? agentId : null,
    timeline: deriveTimeline(own),
    earlierMissing: own.length > 0 && agentId !== null && earlierMissing(agentId),
    updates: own.slice(start, end).reverse(),
    before: start > 0 ? start : null,
  };
}
