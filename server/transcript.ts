import { createReadStream, existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Update } from "../shared/history";
import { StatusInputSchema } from "../shared/status";
import { PUBLISHED } from "./service";
import { carryOver } from "./store";

const TOOL = "mcp__status__status_set";

/** One line of a Claude Code transcript, as far as a status call needs it. */
const EntrySchema = z.object({
  // Other types repeat messages, such as `api-request-blob`, so a call there would count twice.
  type: z.enum(["assistant", "user"]),
  timestamp: z.iso.datetime(),
  isSidechain: z.boolean().optional(),
  message: z.object({ content: z.array(z.looseObject({ type: z.string() })) }),
});
const CallSchema = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.literal(TOOL), input: z.unknown() });
const ResultSchema = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  is_error: z.boolean().nullish(),
  content: z.union([z.string(), z.array(z.looseObject({ text: z.string().optional() })).transform((blocks) => blocks.map((block) => block.text ?? "").join(""))]),
});

/** Where Claude Code keeps an agent's transcript, or undefined when it has none. */
export function transcriptPath(agent: { sessionId: string; cwd: string }, configDir = claudeConfigDir()): string | undefined {
  const projects = join(configDir, "projects");
  const file = `${agent.sessionId}.jsonl`;
  const expected = join(projects, realPath(agent.cwd).replace(/[^a-zA-Z0-9]/g, "-"), file);
  if (existsSync(expected)) return expected;
  // Claude Code shortens the folder name of a long path, and the folder may have moved since.
  if (!existsSync(projects)) return undefined;
  return readdirSync(projects)
    .map((folder) => join(projects, folder, file))
    .find((path) => existsSync(path));
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The updates an agent published, oldest first, from its transcript: every `status_set` call that
 * succeeded, with the goal and milestones it left out filled in as the store does. A forked chat's
 * transcript starts with a copy of its parent's lines, with their old times, so calls from before
 * `createdAt` aren't this agent's.
 */
export async function publishedUpdates(path: string, agent: { id: string; createdAt: string }): Promise<Update[]> {
  const calls = new Map<string, unknown>();
  const updates: Update[] = [];
  const createdAt = Date.parse(agent.createdAt);
  let previous: Update | undefined;
  for await (const line of lines(path)) {
    if (!line.includes(TOOL) && !(calls.size > 0 && line.includes("tool_result"))) continue;
    const entry = parseEntry(line);
    if (!entry || entry.isSidechain || Date.parse(entry.timestamp) < createdAt) continue;
    for (const block of entry.message.content) {
      const call = CallSchema.safeParse(block);
      if (call.success) calls.set(call.data.id, call.data.input);
      const result = ResultSchema.safeParse(block);
      if (!result.success || !calls.has(result.data.tool_use_id)) continue;
      const input = StatusInputSchema.safeParse(calls.get(result.data.tool_use_id));
      calls.delete(result.data.tool_use_id);
      if (result.data.is_error || !result.data.content.startsWith(PUBLISHED) || !input.success) continue;
      const { state, tldr, now, done, next, blockedBy } = input.data;
      // The result's time, not the call's: the store wrote the card in between.
      const at = new Date(entry.timestamp).toISOString();
      const { goal, milestones, openEnded } = carryOver(previous, input.data, at);
      previous = { at, agentId: agent.id, state, goal, tldr, now, done, next, blockedBy, milestones, openEnded };
      updates.push(previous);
    }
  }
  return updates;
}

function parseEntry(line: string): z.infer<typeof EntrySchema> | undefined {
  try {
    return EntrySchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

/** Splits on "\n" alone: `readline` also splits on U+2028, which JSON strings may hold. */
async function* lines(path: string): AsyncGenerator<string> {
  let parts: string[] = [];
  for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 }) as AsyncIterable<string>) {
    const [head, ...rest] = chunk.split("\n");
    parts.push(head!);
    for (const next of rest) {
      yield parts.join("");
      parts = [next];
    }
  }
  yield parts.join("");
}
