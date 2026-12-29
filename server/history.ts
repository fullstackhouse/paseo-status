import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UpdateSchema, type Update } from "../shared/history";

/** How long a workspace's history outlives it: archiving can be undone. */
export const KEEP_MS = 30 * 24 * 60 * 60_000;

/** Every update ever published, one JSON line each, oldest first, in one file per workspace. */
export class StatusHistoryLog {
  private readonly dir: string;

  constructor(root: string) {
    this.dir = join(root, "history");
    mkdirSync(this.dir, { recursive: true });
  }

  append(workspaceId: string, update: Update): void {
    appendFileSync(this.path(workspaceId), `${JSON.stringify(update)}\n`);
  }

  /** Oldest first. A line cut short by a crash is skipped. */
  read(workspaceId: string): Update[] {
    const path = this.path(workspaceId);
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").flatMap(parseLine);
  }

  /** When the oldest update on this host was recorded. */
  startedAt(): string | undefined {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => this.read(decodeURIComponent(name.slice(0, -".jsonl".length)))[0]?.at ?? [])
      .sort()[0];
  }

  /**
   * Adds an agent's updates from before its first recorded one, in time order among the other agents'.
   * Adding them again changes nothing. Reads and replaces the file in one step, so no `append` is lost.
   */
  addEarlier(workspaceId: string, agentId: string, updates: readonly Update[]): void {
    const path = this.path(workspaceId);
    const recorded = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
    let last = "";
    // A line that can't be read stays after the one it followed.
    const kept = recorded.map((line) => ({ line, at: (last = parseLine(line)[0]?.at ?? last) }));
    const first = recorded.flatMap(parseLine).find((update) => update.agentId === agentId)?.at;
    const earlier = updates.filter((update) => first === undefined || update.at < first).map((update) => ({ line: JSON.stringify(update), at: update.at }));
    if (earlier.length === 0) return;
    const merged = [...earlier, ...kept].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    writeFileSync(`${path}.tmp`, merged.map(({ line }) => `${line}\n`).join(""));
    renameSync(`${path}.tmp`, path);
  }

  /** Removes the history of workspaces missing for `KEEP_MS`. A `.gone` file marks when one was first missed. */
  prune(workspaceIds: ReadonlySet<string>, now = Date.now()): void {
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(this.dir, name);
      const marker = `${path}.gone`;
      if (workspaceIds.has(decodeURIComponent(name.slice(0, -".jsonl".length)))) {
        rmSync(marker, { force: true });
      } else if (!existsSync(marker)) {
        writeFileSync(marker, "");
      } else if (now - statSync(marker).mtimeMs > KEEP_MS) {
        rmSync(path);
        rmSync(marker);
      }
    }
  }

  private path(workspaceId: string): string {
    return join(this.dir, `${encodeURIComponent(workspaceId)}.jsonl`);
  }
}

function parseLine(line: string): Update[] {
  if (!line) return [];
  try {
    const update = UpdateSchema.safeParse(JSON.parse(line));
    return update.success ? [update.data] : [];
  } catch {
    return [];
  }
}
