import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { UpdateSchema, type Update } from "../shared/history";

/** How long a gone workspace keeps its history: archiving can be undone. */
export const KEEP_MS = 30 * 24 * 60 * 60_000;

/** Every update ever published, one JSON line each, in one append-only file per workspace. */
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

  /** Removes the history of workspaces that are gone and had no update for `KEEP_MS`. */
  prune(workspaceIds: ReadonlySet<string>, now = Date.now()): void {
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".jsonl") || workspaceIds.has(decodeURIComponent(name.slice(0, -".jsonl".length)))) continue;
      const path = join(this.dir, name);
      if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path);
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
