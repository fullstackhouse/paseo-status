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
    if (path) this.store.history.addEarlier(agent.workspaceId, agent.id, await publishedUpdates(path, agent));
    // A card with nothing behind it came from updates nobody recorded, such as `paseo-status` reply blocks.
    const recorded = this.store.history.read(agent.workspaceId).some((update) => update.agentId === agent.id);
    return this.store.get(agent.id) !== undefined && !(path && recorded);
  }

  private save(): void {
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.path}.tmp`, this.path);
  }
}
