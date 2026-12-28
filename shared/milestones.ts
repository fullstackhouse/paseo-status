import { z } from "zod";

export const MILESTONE_STATES = ["done", "current", "left"] as const;
export const MAX_MILESTONES = 40;

/** One result of the job the human would recognise. */
export const MilestoneSchema = z.object({
  /** The agent's own handle, kept across calls so a milestone can be renamed or ticked. */
  id: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(80),
  state: z.enum(MILESTONE_STATES),
  due: z.iso.date().optional(),
  /** Where the number goes that a title can't hold: a PR, an ask, a ticket. */
  ref: z.string().max(120).optional(),
});
export type Milestone = z.infer<typeof MilestoneSchema>;

/** What a card remembers about its milestones between calls. */
export interface Plan {
  milestones?: Milestone[];
  openEnded?: boolean;
  /** Ids of finished milestones left out of a full list; still counted. */
  earlierDone?: string[];
  /** How many the first list had, to show that the job grew or shrank. */
  firstTotal?: number;
  /** When a milestone was last finished. */
  progressedAt?: string;
}

/** Progress as Paseo's Overview reads it (FSH `PluginWorkspaceStatus.progress`). */
export const ProgressSchema = z.object({
  done: z.number(),
  /** Absent for work without an end. */
  total: z.number().optional(),
  /** The first list's total, when it differs. */
  was: z.number().optional(),
  milestones: z.array(MilestoneSchema),
  /** Epoch ms. */
  lastProgressAt: z.number().optional(),
});
export type Progress = z.infer<typeof ProgressSchema>;

// Paper sizes (A3 to A6) are ordinary words in a title, so those few ask numbers pass.
const NUMBERED = /#\d+|\bPR[\s-]?\d+|\bA(?![3-6]\b)\d+\b/;

const names = (milestones: readonly Milestone[]) => milestones.map((milestone) => `"${milestone.title}" (${milestone.id})`).join(", ");

/** Why the agent's new list can't replace the old one, worded for the agent; undefined when it can. */
export function milestoneProblem(previous: readonly Milestone[] | undefined, next: readonly Milestone[]): string | undefined {
  const ids = next.map((milestone) => milestone.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated) return `Two milestones have the id "${repeated}". Give each its own id.`;
  const numbered = next.filter((milestone) => NUMBERED.test(milestone.title));
  if (numbered.length > 0) {
    return `Milestone titles can't hold PR or ask numbers: ${names(numbered)}. Say in plain words what the human gets, and put the number in ref.`;
  }
  // `nextPlan` keeps counting the ones that made room.
  if (previous && !needsRoom(previous, next)) {
    const lost = finishedAndGone(previous, next);
    if (lost.length > 0) return `Finished milestones can't be dropped. Send the whole list again with: ${names(lost)}.`;
  }
  return undefined;
}

/** The old list and the new milestones don't fit in one list together, so finished ones may be left out. */
export function needsRoom(previous: readonly Milestone[], next: readonly Milestone[]): boolean {
  return new Set([...previous, ...next].map((milestone) => milestone.id)).size > MAX_MILESTONES;
}

function finishedAndGone(previous: readonly Milestone[], next: readonly Milestone[]): Milestone[] {
  const kept = new Set(next.map((milestone) => milestone.id));
  return previous.filter((milestone) => milestone.state === "done" && !kept.has(milestone.id));
}

/** The plan after a call. Leaving out `milestones` or `openEnded` keeps what the card had, as with the goal. */
export function nextPlan(previous: Plan | undefined, input: Pick<Plan, "milestones" | "openEnded">, now: string): Plan {
  const openEnded = (input.openEnded ?? previous?.openEnded) || undefined;
  if (!input.milestones) return { ...pickPlan(previous), openEnded };
  const before = previous?.milestones ?? [];
  const wasDone = new Set([...before.filter((milestone) => milestone.state === "done").map((milestone) => milestone.id), ...(previous?.earlierDone ?? [])]);
  const finished = input.milestones.some((milestone) => milestone.state === "done" && !wasDone.has(milestone.id));
  const listed = new Set(input.milestones.map((milestone) => milestone.id));
  const earlierDone = [...(previous?.earlierDone ?? []), ...finishedAndGone(before, input.milestones).map((milestone) => milestone.id)].filter((id) => !listed.has(id));
  return {
    milestones: input.milestones,
    openEnded,
    earlierDone: earlierDone.length > 0 ? earlierDone : undefined,
    firstTotal: previous?.firstTotal ?? (input.milestones.length || undefined),
    progressedAt: finished ? now : previous?.progressedAt,
  };
}

export function pickPlan(plan: Plan | undefined): Plan {
  const { milestones, openEnded, earlierDone, firstTotal, progressedAt } = plan ?? {};
  return { milestones, openEnded, earlierDone, firstTotal, progressedAt };
}

/** Undefined until the agent lists milestones. */
export function progressOf(plan: Plan): Progress | undefined {
  const { milestones, openEnded, firstTotal, progressedAt } = plan;
  if (!milestones?.length) return undefined;
  const earlierDone = plan.earlierDone?.length ?? 0;
  const total = earlierDone + milestones.length;
  return {
    done: earlierDone + milestones.filter((milestone) => milestone.state === "done").length,
    ...(openEnded ? {} : { total, ...(firstTotal && firstTotal !== total ? { was: firstTotal } : {}) }),
    milestones,
    ...(progressedAt ? { lastProgressAt: Date.parse(progressedAt) } : {}),
  };
}

/** "6 of 7", or "35 done" for work without an end. */
export function countLabel(progress: Pick<Progress, "done" | "total">): string {
  return progress.total === undefined ? `${progress.done} done` : `${progress.done} of ${progress.total}`;
}

/** The count with what the owner should notice: "6 of 9 · was 7", "35 done · ongoing". */
export function fullCountLabel(progress: Progress): string {
  if (progress.total === undefined) return `${countLabel(progress)} · ongoing`;
  return progress.was === undefined ? countLabel(progress) : `${countLabel(progress)} · was ${progress.was}`;
}
