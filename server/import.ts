import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { StatusStore } from "./store";
import { publishedUpdates, transcriptPath } from "./transcript";

/** An agent whose earlier updates may be in a transcript. */
export interface ImportAgent {
  id: string;
  workspaceId: string;
  cwd: string;
  createdAt: string;
  /** The provider's own session id, which names a Claude transcript. */
  sessionId?: string;
}

/** A transcript times a call's result, a little after the history recorded the same update. */
const RESULT_DELAY_MS = 5_000;

const StateSchema = z.object({
  /** When this host began to keep history. Agents created later have all of theirs. */
  since: z.string(),
  /** Agents already looked at, so each is read once. */
  agents: z.record(z.string(), z.object({ earlierMissing: z.boolean() })),
});

/**
 * Gives agents from before the history a past, from their Claude transcripts. Runs on every load but
 * reads each agent once, so a restart midway carries on with the rest.
 */
export class HistoryImport {
  private readonly path: string;
  private readonly state: z.infer<typeof StateSchema>;

  constructor(root: string, private readonly store: StatusStore, private readonly find = transcriptPath, now = new Date()) {
    this.path = join(root, "history-import.json");
    if (existsSync(this.path)) {
      this.state = StateSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
      return;
    }
    this.state = { since: store.history.startedAt() ?? now.toISOString(), agents: {} };
    this.save();
  }

  async run(agents: readonly ImportAgent[]): Promise<void> {
    for (const agent of agents) {
      if (this.state.agents[agent.id] || Date.parse(agent.createdAt) >= Date.parse(this.state.since)) continue;
      try {
        const earlierMissing = await this.importAgent(agent);
        this.state.agents[agent.id] = { earlierMissing };
        this.save();
      } catch (error) {
        console.error(`[status] could not import the earlier updates of ${agent.id}; the next load tries again`, error);
      }
    }
  }

  /** The agent published updates that its history doesn't have. */
  earlierMissing(agentId: string): boolean {
    return this.state.agents[agentId]?.earlierMissing ?? false;
  }

  private async importAgent(agent: ImportAgent): Promise<boolean> {
    const path = agent.sessionId ? this.find({ sessionId: agent.sessionId, cwd: agent.cwd }) : undefined;
    const updates = path ? await publishedUpdates(path, agent) : [];
    const first = this.store.history.read(agent.workspaceId).find((update) => update.agentId === agent.id)?.at;
    this.store.history.addEarlier(agent.workspaceId, agent.id, updates);
    // Only a transcript that reaches back to the first recorded update shows how the job began. Without
    // one, the card came from updates nobody recorded, such as `paseo-status` reply blocks.
    const reachesBack = updates[0] !== undefined && (first === undefined || Date.parse(updates[0].at) <= Date.parse(first) + RESULT_DELAY_MS);
    return this.store.get(agent.id) !== undefined && !reachesBack;
  }

  private save(): void {
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
