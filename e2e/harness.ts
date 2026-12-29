import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startProxy, upstreamFromEnv, type Mode, type Proxy } from "./proxy";

const exec = promisify(execFile);
const E2E = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(E2E, "..");
const BIN = join(E2E, "node_modules", ".bin");
const PASEO = join(BIN, "paseo");

// Recording reads its key from e2e/.env (gitignored) when it is not in the environment.
if (existsSync(join(E2E, ".env"))) process.loadEnvFile(join(E2E, ".env"));

/** The Paseo host fsh-host.mjs installed: its release tag, or `src:<checkout>` with PASEO_HOST_SRC. */
export const HOST = existsSync(join(E2E, "node_modules", ".fsh-host")) ? readFileSync(join(E2E, "node_modules", ".fsh-host"), "utf8") : "";

export const MODE: Mode = process.env.E2E_MODE === "record" ? "record" : "replay";

export type Provider = "claude" | "codex";

/** The model each provider's agents run. Codex's is a cheap OpenAI model in Codex 0.166's catalog, so Codex defers MCP tools behind its tool search as it does in production. */
const MODELS: Record<Provider, string> = { claude: "haiku", codex: "gpt-5.6-luna" };

export type Card = { agentId: string; workspaceId: string; state: string; goal?: string; tldr: string; done: string[]; next: string[]; updatedAt: string; turnsSince: number };

/**
 * A throwaway Paseo daemon with this plugin installed, in its own home, talking to the
 * record/replay proxy instead of Anthropic. Nothing touches the developer's ~/.paseo or ~/.claude.
 */
export class Sandbox {
  private constructor(
    readonly root: string,
    readonly project: string,
    private readonly paseoHome: string,
    private readonly daemon: ChildProcess,
    private readonly proxy: Proxy,
  ) {}

  /** `install: false` starts the daemon without the plugin, to create agents that predate it; then call install(). */
  static async start(name: string, { install = true } = {}): Promise<Sandbox> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-status-e2e-")));
    const home = join(root, "home");
    const paseoHome = join(root, "paseo");
    const project = join(root, "project");
    for (const dir of [home, paseoHome, project, join(home, ".codex")]) mkdirSync(dir, { recursive: true });
    // The branch name reaches the model in git output: pin it, whatever init.defaultBranch the machine has.
    await exec("git", ["init", "-q", "-b", "main"], { cwd: project });

    const upstream = MODE === "record" ? upstreamFromEnv(process.env) : undefined;
    const proxy = await startProxy({ mode: MODE, cassette: join(E2E, "cassettes", `${name}.json`), root, upstream });
    writeFileSync(join(home, ".codex", "config.toml"), codexConfig(proxy.url));
    const port = await freePort();
    writeFileSync(
      join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false }, mcp: { injectIntoAgents: false } },
        pluginsEnabled: true,
      }),
    );

    const daemon = spawn(PASEO, ["daemon", "run", "--home", paseoHome], {
      env: daemonEnv({ home, proxy: proxy.url }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log: string[] = [];
    daemon.stdout!.on("data", (chunk) => log.push(String(chunk)));
    daemon.stderr!.on("data", (chunk) => log.push(String(chunk)));

    const sandbox = new Sandbox(root, project, paseoHome, daemon, proxy);
    try {
      await waitFor("daemon listening", async () => (await sandbox.paseo("daemon", "status")).includes("running"), 30_000);
      if (install) await sandbox.install();
    } catch (error) {
      await sandbox.stop();
      throw new Error(`${(error as Error).message}\n--- daemon output ---\n${log.join("").slice(-4000)}`);
    }
    return sandbox;
  }

  async install(): Promise<void> {
    await this.paseo("plugin", "install", PLUGIN);
    await waitFor("plugin running", async () => /paseo-status\s+running/.test(await this.paseo("plugin", "ls")), 30_000);
  }

  /** Runs the paseo CLI against this sandbox's daemon. */
  async paseo(...args: string[]): Promise<string> {
    const { stdout } = await exec(PASEO, [...args, "--home", this.paseoHome], { maxBuffer: 16 << 20 });
    return stdout;
  }

  /** Starts an agent (Haiku unless `provider: "codex"`) in the sandbox project and, unless `wait: false`, waits for its first turn to end. */
  async run(prompt: string, { wait = true, provider = "claude" as Provider } = {}): Promise<string> {
    const mode = provider === "claude" ? "bypassPermissions" : "full-access";
    const out = await this.paseo(
      "run", "--cwd", this.project, "--provider", provider, "--model", MODELS[provider],
      "--mode", mode, ...(wait ? ["--wait-timeout", "3m"] : ["--no-wait"]), "--json", prompt,
    );
    return JSON.parse(out.slice(out.indexOf("{"))).agentId;
  }

  async wait(agentId: string): Promise<void> {
    await this.paseo("wait", agentId);
  }

  /** The agent's timeline as the CLI prints it: `[User] ...`, `[tool] {...}`, and replies. */
  async timeline(agentId: string): Promise<string> {
    return this.paseo("logs", agentId);
  }

  /** Waits until the timeline matches, then until the agent is idle again. */
  async waitForTimeline(agentId: string, pattern: RegExp, timeoutMs = 120_000): Promise<string> {
    await waitFor(`timeline to match ${pattern}`, async () => pattern.test(await this.timeline(agentId)), timeoutMs);
    await this.wait(agentId);
    return this.timeline(agentId);
  }

  /** The status cards stored for every workspace in this sandbox. */
  cards(): Card[] {
    const dir = join(this.paseoHome, "plugin-data", "status", "workspaces");
    if (!existsSync(dir)) return [];
    return readdir(dir).flatMap((file) => Object.values(JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, Card>));
  }

  card(agentId: string): Card | undefined {
    return this.cards().find((card) => card.agentId === agentId);
  }

  /** Every update in the history, oldest first. */
  history(): { agentId: string; at: string; tldr: string }[] {
    const dir = join(this.paseoHome, "plugin-data", "status", "history");
    return readdirSync(dir)
      .filter((file) => file.endsWith(".jsonl"))
      .flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  }

  /** Makes this host look upgraded from a plugin that kept no history, and loads the plugin again. */
  async forgetHistory(): Promise<void> {
    const data = join(this.paseoHome, "plugin-data", "status");
    rmSync(join(data, "history"), { recursive: true });
    rmSync(join(data, "history-import.json"));
    await this.paseo("plugin", "reload", "paseo-status");
    await waitFor("plugin running", async () => /paseo-status\s+running/.test(await this.paseo("plugin", "ls")), 30_000);
  }

  /** What the Refresh button does, through the plugin's terminal endpoint. */
  async refresh(agentId: string): Promise<{ sent: boolean }> {
    const { port, token } = JSON.parse(readFileSync(join(this.paseoHome, "plugin-data", "status", "server.json"), "utf8"));
    const res = await fetch(`http://127.0.0.1:${port}/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ agentId }),
    });
    if (!res.ok) throw new Error(`/refresh ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ sent: boolean }>;
  }

  pluginLogs(): Promise<string> {
    return this.paseo("plugin", "logs", "paseo-status");
  }

  /** Gives the plugin's turn-end hooks time to land (a held refresh, a reply-block capture), then waits for the agent to be idle. */
  async settle(agentId: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await this.wait(agentId);
  }

  /** Requests the cassette could not answer; a non-empty list means the scenario needs re-recording. */
  get misses() {
    return this.proxy.misses;
  }

  async stop(): Promise<void> {
    await this.paseo("daemon", "stop").catch(() => {});
    if (this.daemon.exitCode === null) this.daemon.kill();
    await this.proxy.close();
    if (!process.env.E2E_KEEP) rmSync(this.root, { recursive: true, force: true });
  }
}

function daemonEnv({ home, proxy }: { home: string; proxy: string }): NodeJS.ProcessEnv {
  // Start from a clean slate so the developer's Claude and Paseo settings cannot leak in.
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "TMPDIR", "LANG", "TERM", "USER", "SHELL"]) if (process.env[name]) env[name] = process.env[name];
  Object.assign(env, {
    HOME: home,
    PATH: `${BIN}:${env.PATH ?? "/usr/bin:/bin"}`,
    ANTHROPIC_BASE_URL: proxy,
    // The proxy holds the real credentials; agents get the same dummy key in record and replay.
    ANTHROPIC_API_KEY: "e2e-dummy",
    OPENAI_API_KEY: "e2e-dummy",
    // Agents commit: a fixed identity and date keep commit hashes, which the model reads, the same on every run.
    GIT_AUTHOR_NAME: "e2e",
    GIT_AUTHOR_EMAIL: "e2e@example.com",
    GIT_COMMITTER_NAME: "e2e",
    GIT_COMMITTER_EMAIL: "e2e@example.com",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    PASEO_DICTATION_ENABLED: "false",
    PASEO_VOICE_MODE_ENABLED: "false",
  });
  return env;
}

/**
 * Codex reads its provider from ~/.codex/config.toml: the proxy's Responses API, over HTTP (no websockets).
 * Plugins and apps are off: Codex would clone its plugin marketplace from GitHub and list what it found to the model.
 */
function codexConfig(proxy: string): string {
  return [
    `model_provider = "e2e"`,
    `model = "${MODELS.codex}"`,
    `check_for_update_on_startup = false`,
    ``,
    `[model_providers.e2e]`,
    `name = "e2e proxy"`,
    `base_url = "${proxy}/v1"`,
    `wire_api = "responses"`,
    `env_key = "OPENAI_API_KEY"`,
    `requires_openai_auth = false`,
    `supports_websockets = false`,
    ``,
    `[features]`,
    `plugins = false`,
    `remote_plugin = false`,
    `plugin_discovery_prefetch = false`,
    `apps = false`,
    ``,
  ].join("\n");
}

export async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await Promise.resolve(check()).catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function readdir(dir: string): string[] {
  return readdirSync(dir).filter((file) => file.endsWith(".json"));
}
