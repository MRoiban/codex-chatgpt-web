import { existsSync } from "node:fs";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { browserLoginStateExists } from "./browser-login";
import { availableChatGptWebModelRoutes, chatGptWebRouteEfforts, resolveChatGptWebContextLimits } from "./chatgpt-web-models";
import { autoDetectChromeExecutable, discoverChromeExecutables } from "./chrome-discovery";
import { badge, formatDuration, formatKeyValueRows, style } from "./cli-ui";
import { inspectCodexIntegration } from "./codex-integration";
import type { AppConfig } from "./config";
import { getConfigDir, getConfigPath, loadConfig, saveConfig } from "./config";
import {
  daemonLogPath,
  followLogFile,
  getDaemonStatus,
  readLogTail,
  startBackgroundDaemon,
  stopBackgroundDaemon,
} from "./daemon";
import { startServer } from "./server";
import { getServiceStatus, restartService, startService, stopService } from "./service";
import { existingFullSetupCredentials, setup, type SetupOptions } from "./setup";
import { managedRuntimeKeyPath, tunnelStatus } from "./tunnel";
import { VERSION } from "./version";

export interface PromptHelpers {
  confirm: (question: string, defaultYes?: boolean) => Promise<boolean>;
  prompt: (question: string) => Promise<string>;
  secretPrompt: (question: string) => Promise<string>;
  takeFlag: (args: string[], name: string) => boolean;
  takeOption: (args: string[], name: string) => string | undefined;
  assertNoArgs: (args: string[]) => void;
}

export const COMMAND_HELP: Record<string, string> = {
  init: `Usage: codex-chatgpt-web init [options]

Interactive quick-start wizard. Auto-detects Chrome/Chromium, defaults to
headless + low-memory mode (120s idle browser shutdown), signs in to ChatGPT,
installs the Codex route, and starts the background daemon.

Options:
  --browser-only               Skip prompt and use browser-only mode (no MCP tunnel)
  --full                       Skip prompt and use full mode (local tools via MCP)
  --chrome PATH                Use a specific Chrome/Chromium executable
  --headless / --headed        Run headless (default in init) or with a visible window
  --low-memory / --standard-memory
                               Enable (default in init) or disable low-memory defaults
  --browser-idle-timeout-sec N Close idle browser after N seconds (default: 120)
  --tunnel-id ID               OpenAI tunnel ID (full mode)
  --runtime-key-file PATH      Tunnel runtime key file (full mode)
  --no-start                   Configure only; do not start the background daemon
  --yes                        Accept prompts non-interactively using defaults

Examples:
  codex-chatgpt-web init
  codex-chatgpt-web init --browser-only --yes
`,
  start: `Usage: codex-chatgpt-web start [--foreground|-f]

Start the local Responses proxy daemon (and MCP tunnel in full mode).
Runs in the background by default on Linux, macOS, and Windows.

Options:
  -f, --foreground             Run attached to this terminal (same as \`serve\`)

Examples:
  codex-chatgpt-web start
  codex-chatgpt-web start --foreground
`,
  stop: `Usage: codex-chatgpt-web stop [--force]

Gracefully stop the running background daemon (and MCP tunnel in full mode).

Options:
  --force                      Stop even if turns are active or process resists SIGTERM
`,
  restart: `Usage: codex-chatgpt-web restart [--force]

Restart the background daemon to apply configuration changes.

Options:
  --force                      Force-stop before starting
`,
  status: `Usage: codex-chatgpt-web status [--json]

Show an at-a-glance summary of daemon health, memory usage, browser/headless
settings, ChatGPT login, Codex integration, and recommended next steps.

Options:
  --json                       Output machine-readable JSON
`,
  config: `Usage:
  codex-chatgpt-web config [--json]
  codex-chatgpt-web config path
  codex-chatgpt-web config get <key>
  codex-chatgpt-web config set <key> <value>

View or update runtime settings without re-running full setup.

Keys:
  headless                     true | false (headless managed Chrome)
  low-memory                   true | false (low-memory Chromium flags & defaults)
  idle-timeout                 seconds before idle Chrome exits (0 disables)
  chrome                       /path/to/chrome | auto (auto-detect installed browser)
  port                         loopback port (1-65535)
  temporary-chats              true | false
  fresh-conversation           true | false (new browser chat per turn)
  predictions                  true | false (composer next-message predictions)
  auto-approve                 true | false (auto-click "Allow once" for MCP tools)
  bigger-context               true | false (experimental multi-message context)

Examples:
  codex-chatgpt-web config
  codex-chatgpt-web config set headless true
  codex-chatgpt-web config set idle-timeout 60
  codex-chatgpt-web config set chrome auto
`,
  logs: `Usage: codex-chatgpt-web logs [-n LINES] [-f|--follow] [--path]

Inspect the background daemon log file.

Options:
  -n, --lines N                Number of recent lines to print (default: 50)
  -f, --follow                 Stream new log lines until Ctrl-C
  --path                       Print the log file path and exit
`,
  models: `Usage: codex-chatgpt-web models [--json]

List the ChatGPT Web models currently exposed to Codex along with their
supported reasoning efforts and context windows.
`,
  setup: `Usage:
  codex-chatgpt-web setup --browser-only [options]
  codex-chatgpt-web setup --full --tunnel-id ID --runtime-key-file PATH [options]

Non-interactive / scriptable configuration command. For an easier guided setup,
use \`codex-chatgpt-web init\`.

Common options:
  --headless / --headed        Run managed Chrome headlessly or visibly
  --low-memory                 Low-memory Chromium flags, 120s idle close, fresh turns
  --browser-idle-timeout-sec N Idle browser shutdown timeout in seconds (0 disables)
  --chrome PATH                Chrome/Chromium executable (auto-detected if omitted)
  --port NUMBER                Loopback port (default: 17841)
  --acknowledge-unofficial     Skip interactive unofficial-automation prompt
`,
  login: `Usage: codex-chatgpt-web login

Open a browser window to sign in to ChatGPT and save the verified session state
for managed-chrome mode.
`,
  doctor: `Usage: codex-chatgpt-web doctor [--json]

Run deep diagnostics across configuration, browser engine, login state, Codex
integration, compaction settings, proxy health, and MCP tunnel health.
`,
};

const CONFIG_KEYS = [
  "headless",
  "low-memory",
  "idle-timeout",
  "chrome",
  "port",
  "temporary-chats",
  "fresh-conversation",
  "predictions",
  "auto-approve",
  "bigger-context",
] as const;

type ConfigKey = (typeof CONFIG_KEYS)[number];

function parseBoolArg(raw: string, key: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw new Error(`${key} expects true or false (got ${JSON.stringify(raw)})`);
}

export function configGetValue(config: AppConfig, key: string): string {
  switch (key as ConfigKey) {
    case "headless": return String(!config.headed);
    case "low-memory": return String(config.lowMemoryMode === true);
    case "idle-timeout": {
      const effective = config.browserIdleTimeoutSec ?? (config.lowMemoryMode ? 120 : 0);
      return String(effective);
    }
    case "chrome": return config.chromeExecutablePath;
    case "port": return String(config.port);
    case "temporary-chats": return String(config.useTemporaryChats);
    case "fresh-conversation": return String(config.experimentalFreshConversationPerTurn);
    case "predictions": return String(config.composerPredictionsEnabled);
    case "auto-approve": return String(config.autoApproveToolCalls);
    case "bigger-context": return String(config.experimentalBiggerContext);
    default:
      throw new Error(`Unknown config key ${JSON.stringify(key)}. Valid keys: ${CONFIG_KEYS.join(", ")}`);
  }
}

export function configSetValue(config: AppConfig, key: string, value: string): { updated: string } {
  switch (key as ConfigKey) {
    case "headless": {
      const enabled = parseBoolArg(value, key);
      if (enabled && config.browserInteractionMode === "manual") {
        throw new Error("Headless mode is unavailable while Zero Risk manual mode is active");
      }
      config.headed = !enabled;
      return { updated: String(enabled) };
    }
    case "low-memory": {
      const enabled = parseBoolArg(value, key);
      if (enabled) {
        config.lowMemoryMode = true;
        if (config.browserIdleTimeoutSec === undefined) config.browserIdleTimeoutSec = 120;
      } else {
        delete config.lowMemoryMode;
      }
      return { updated: String(enabled) };
    }
    case "idle-timeout": {
      if (!/^\d+$/.test(value.trim())) {
        throw new Error("idle-timeout must be a non-negative integer (seconds; 0 disables auto-close)");
      }
      const seconds = Number(value.trim());
      config.browserIdleTimeoutSec = seconds;
      return { updated: `${seconds}s` };
    }
    case "chrome": {
      if (value.trim().toLowerCase() === "auto") {
        const detected = autoDetectChromeExecutable();
        if (!detected) {
          throw new Error("Could not auto-detect Chrome or Chromium. Pass an explicit executable path instead.");
        }
        config.chromeExecutablePath = detected.path;
        return { updated: `${detected.path} (${detected.source})` };
      }
      const target = value.trim();
      if (!target) throw new Error("chrome path cannot be empty");
      if (!existsSync(target)) {
        throw new Error(`Chrome executable does not exist: ${target}`);
      }
      config.chromeExecutablePath = target;
      return { updated: target };
    }
    case "port": {
      if (!/^\d+$/.test(value.trim())) throw new Error("port must be an integer between 1 and 65535");
      const port = Number(value.trim());
      if (port < 1 || port > 65_535) throw new Error("port must be between 1 and 65535");
      config.port = port;
      return { updated: String(port) };
    }
    case "temporary-chats": {
      config.useTemporaryChats = parseBoolArg(value, key);
      return { updated: String(config.useTemporaryChats) };
    }
    case "fresh-conversation": {
      const enabled = parseBoolArg(value, key);
      if (enabled && config.browserInteractionMode === "manual") {
        throw new Error("fresh-conversation is only available in automatic mode");
      }
      config.experimentalFreshConversationPerTurn = enabled;
      return { updated: String(enabled) };
    }
    case "predictions": {
      config.composerPredictionsEnabled = parseBoolArg(value, key);
      return { updated: String(config.composerPredictionsEnabled) };
    }
    case "auto-approve": {
      config.autoApproveToolCalls = parseBoolArg(value, key);
      return { updated: String(config.autoApproveToolCalls) };
    }
    case "bigger-context": {
      const enabled = parseBoolArg(value, key);
      if (enabled && config.browserInteractionMode === "manual") {
        throw new Error("bigger-context is not supported in Zero Risk mode");
      }
      config.experimentalBiggerContext = enabled;
      return { updated: String(enabled) };
    }
    default:
      throw new Error(`Unknown config key ${JSON.stringify(key)}. Valid keys: ${CONFIG_KEYS.join(", ")}`);
  }
}

function loadConfigOrHint(): AppConfig {
  if (!existsSync(getConfigPath())) {
    throw new Error(
      `Not configured yet (${getConfigPath()} is missing).\n`
      + "Run `codex-chatgpt-web init` for guided setup, or `codex-chatgpt-web setup --browser-only --acknowledge-unofficial`.",
    );
  }
  return loadConfig();
}

export async function startCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const foreground = helpers.takeFlag(args, "--foreground") || helpers.takeFlag(args, "-f");
  helpers.assertNoArgs(args);
  const config = loadConfigOrHint();

  if (foreground) {
    const server = startServer(config);
    const display = config.browserHost === "launcher" ? "launcher" : (config.headed ? "headed" : "headless");
    const idleSec = config.browserIdleTimeoutSec ?? (config.lowMemoryMode ? 120 : 0);
    stdout.write(`${style.bold(`codex-chatgpt-web ${VERSION}`)} ${badge("ok", "listening")}\n`);
    stdout.write(`${formatKeyValueRows([
      ["URL", `http://${config.host}:${server.port}/v1`],
      ["Mode", `${config.mode} (${config.browserHost}, ${display})`],
      ["Memory", config.lowMemoryMode ? `low-memory (idle close: ${idleSec > 0 ? `${idleSec}s` : "off"})` : `standard (idle close: ${idleSec > 0 ? `${idleSec}s` : "off"})`],
    ])}\n`);
    stdout.write(`${style.dim("Press Ctrl-C to stop.")}\n`);
    await new Promise<void>(() => {});
    return;
  }

  if (config.browserHost === "launcher") {
    throw new Error(
      "This installation is owned by the desktop Launcher. Start Codex Web GPT from the launcher app, "
      + "or switch to CLI mode with `codex-chatgpt-web init`.",
    );
  }

  const osService = getServiceStatus();
  if (osService.supported && osService.installed) {
    if (!osService.loaded) startService();
    const status = await getDaemonStatus(config);
    stdout.write(`${badge("ok", "started")} ${style.bold("codex-chatgpt-web")} via macOS launchd\n`);
    stdout.write(`${formatKeyValueRows([
      ["URL", `${status.url}/v1`],
      ...(status.pid ? [["PID", String(status.pid)] as [string, string]] : []),
    ])}\n`);
    return;
  }

  const result = await startBackgroundDaemon(config);
  const idleSec = config.browserIdleTimeoutSec ?? (config.lowMemoryMode ? 120 : 0);
  const headline = result.alreadyRunning
    ? `${badge("ok", "already running")} ${style.bold(`codex-chatgpt-web ${VERSION}`)}`
    : `${badge("ok", "started")} ${style.bold(`codex-chatgpt-web ${VERSION}`)}`;
  stdout.write(`${headline}\n`);
  stdout.write(`${formatKeyValueRows([
    ["PID", String(result.status.pid ?? "unknown")],
    ["URL", `${result.status.url}/v1`],
    ["Mode", `${config.mode} · ${config.headed ? "headed" : "headless"}${config.lowMemoryMode ? " · low-memory" : ""}`],
    ["Idle close", idleSec > 0 ? `${idleSec}s (drops browser RAM to 0 MB when idle)` : "disabled"],
    ...(result.tunnelStarted ? [["Tunnel", "connected and ready"] as [string, string]] : []),
    ["Logs", result.status.logPath],
  ])}\n`);
  stdout.write(`\n${style.dim("Useful commands: codex-chatgpt-web status | logs -f | stop")}\n`);
}

export async function stopCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const force = helpers.takeFlag(args, "--force");
  helpers.assertNoArgs(args);
  const config = loadConfigOrHint();

  const osService = getServiceStatus();
  if (osService.supported && osService.loaded) {
    await stopService(config);
    stdout.write(`${badge("info", "stopped")} macOS launchd service stopped\n`);
    return;
  }

  const result = await stopBackgroundDaemon(config, { force });
  if (!result.stopped && !result.tunnelStopped) {
    stdout.write(`${badge("info", "not running")} codex-chatgpt-web is already stopped\n`);
    return;
  }
  const parts: string[] = [];
  if (result.stopped) parts.push(`daemon${result.pid ? ` (pid ${result.pid})` : ""}`);
  if (result.tunnelStopped) parts.push("MCP tunnel");
  stdout.write(`${badge("ok", "stopped")} Stopped ${parts.join(" and ")}\n`);
}

export async function restartCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const force = helpers.takeFlag(args, "--force");
  helpers.assertNoArgs(args);
  const config = loadConfigOrHint();

  const osService = getServiceStatus();
  if (osService.supported && osService.installed) {
    await restartService(config);
    const status = await getDaemonStatus(config);
    stdout.write(`${badge("ok", "restarted")} macOS launchd service restarted${status.pid ? ` (pid ${status.pid})` : ""}\n`);
    return;
  }

  await stopBackgroundDaemon(config, { force });
  const started = await startBackgroundDaemon(config);
  stdout.write(`${badge("ok", "restarted")} ${style.bold(`codex-chatgpt-web ${VERSION}`)} (pid ${started.status.pid ?? "unknown"}, ${started.status.url}/v1)\n`);
}

export async function statusCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const json = helpers.takeFlag(args, "--json");
  helpers.assertNoArgs(args);

  const configPath = getConfigPath();
  if (!existsSync(configPath)) {
    const detected = autoDetectChromeExecutable();
    const payload = {
      configured: false,
      configPath,
      detectedChrome: detected ?? null,
      nextSteps: ["codex-chatgpt-web init"],
    };
    if (json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stdout.write(`${style.bold(`codex-chatgpt-web ${VERSION}`)}  ${badge("warn", "not configured")}\n\n`);
      stdout.write(`${formatKeyValueRows([
        ["Config", `${configPath} (missing)`],
        ["Chrome", detected ? `${detected.path} (auto-detected via ${detected.source})` : "not found"],
      ])}\n`);
      stdout.write(`\n${style.bold("Next step:")}\n  codex-chatgpt-web init\n`);
    }
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const daemon = await getDaemonStatus(config);
  const codex = inspectCodexIntegration();
  const chromeExists = config.browserHost === "launcher" ? true : existsSync(config.chromeExecutablePath);
  const loggedIn = config.browserHost === "launcher" ? true : browserLoginStateExists(config);
  const tunnel = config.mode === "full" ? tunnelStatus(config) : undefined;
  const idleSec = config.browserIdleTimeoutSec ?? (config.lowMemoryMode ? 120 : 0);

  const nextSteps: string[] = [];
  if (config.browserHost === "managed-chrome" && !chromeExists) {
    nextSteps.push("codex-chatgpt-web config set chrome auto");
  }
  if (config.browserHost === "managed-chrome" && !loggedIn) {
    nextSteps.push("codex-chatgpt-web login");
  }
  if (!daemon.running) {
    nextSteps.push(config.browserHost === "launcher" ? "Open the Codex Web GPT launcher app" : "codex-chatgpt-web start");
  }
  if (!codex.installed || !codex.active) {
    nextSteps.push("codex-chatgpt-web route connect");
  }
  if (tunnel && !tunnel.ok && config.browserHost === "managed-chrome") {
    nextSteps.push("codex-chatgpt-web restart");
  }

  if (json) {
    stdout.write(`${JSON.stringify({
      configured: true,
      version: VERSION,
      configPath,
      daemon: {
        running: daemon.running,
        managed: daemon.managed,
        pid: daemon.pid ?? null,
        url: `${daemon.url}/v1`,
        uptimeSec: daemon.uptimeSec ?? null,
        rssMb: daemon.rssMb ?? null,
        acceptingTurns: daemon.acceptingTurns ?? null,
        activeHttpTurns: daemon.activeHttpTurns ?? 0,
        activeBrowserTurns: daemon.activeBrowserTurns ?? 0,
        logPath: daemon.logPath,
      },
      settings: {
        mode: config.mode,
        browserHost: config.browserHost,
        headless: !config.headed,
        lowMemoryMode: config.lowMemoryMode === true,
        browserIdleTimeoutSec: idleSec,
        chromeExecutablePath: config.chromeExecutablePath,
        chromeFound: chromeExists,
        loggedIn,
      },
      codex: {
        installed: codex.installed,
        active: codex.active,
        routeUrl: codex.routeUrl ?? null,
        errors: codex.errors,
      },
      ...(tunnel ? { tunnel } : {}),
      nextSteps,
    }, null, 2)}\n`);
    return;
  }

  const overall = daemon.running && chromeExists && loggedIn && codex.installed && codex.active && (!tunnel || tunnel.ok)
    ? badge("ok", "ready")
    : daemon.running
      ? badge("warn", "needs attention")
      : badge("info", "stopped");

  stdout.write(`${style.bold(`codex-chatgpt-web ${VERSION}`)}  ${overall}\n\n`);

  const daemonLine = daemon.running
    ? [
        style.green("running"),
        daemon.pid ? `pid ${daemon.pid}` : undefined,
        daemon.uptimeSec !== undefined ? `up ${formatDuration(daemon.uptimeSec)}` : undefined,
        daemon.rssMb !== undefined ? `${daemon.rssMb} MB RSS` : undefined,
      ].filter(Boolean).join(" · ")
    : style.yellow("stopped");

  const rows: Array<[string, string]> = [
    ["Daemon", daemonLine],
    ["Endpoint", `${daemon.url}/v1`],
    ["Mode", `${config.mode} (${config.browserHost})`],
    [
      "Browser",
      config.browserHost === "launcher"
        ? "embedded Electron launcher"
        : `${config.headed ? "headed" : "headless"} · ${config.lowMemoryMode ? "low-memory" : "standard"} · idle close ${idleSec > 0 ? `${idleSec}s` : "off"}`,
    ],
  ];
  if (config.browserHost === "managed-chrome") {
    rows.push([
      "Chrome",
      chromeExists ? config.chromeExecutablePath : `${style.red("missing")} (${config.chromeExecutablePath})`,
    ]);
    rows.push([
      "ChatGPT login",
      loggedIn ? style.green("signed in") : `${style.red("not signed in")}`,
    ]);
  }
  rows.push([
    "Codex route",
    codex.installed && codex.active
      ? `${style.green("connected")} (${codex.routeUrl ?? daemon.url})`
      : codex.installed
        ? style.yellow("disconnected")
        : style.red("not installed"),
  ]);
  if (daemon.running) {
    rows.push([
      "Active turns",
      `${daemon.activeHttpTurns ?? 0} HTTP, ${daemon.activeBrowserTurns ?? 0} browser`,
    ]);
  }
  if (tunnel) {
    rows.push(["MCP tunnel", tunnel.ok ? style.green("ready") : `${style.red("not ready")} (${tunnel.detail})`]);
  }
  rows.push(["Logs", daemon.logPath]);

  stdout.write(`${formatKeyValueRows(rows)}\n`);
  if (nextSteps.length > 0) {
    stdout.write(`\n${style.bold("Next step" + (nextSteps.length > 1 ? "s" : "") + ":")}\n`);
    for (const step of nextSteps) stdout.write(`  ${style.cyan(step)}\n`);
  }
}

export async function configCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const json = helpers.takeFlag(args, "--json");
  const action = args.shift();

  if (action === "path") {
    helpers.assertNoArgs(args);
    stdout.write(`${getConfigPath()}\n`);
    return;
  }

  const config = loadConfigOrHint();

  if (!action || action === "list") {
    helpers.assertNoArgs(args);
    if (json) {
      const { controlToken: _redacted, ...safe } = config;
      stdout.write(`${JSON.stringify(safe, null, 2)}\n`);
      return;
    }
    stdout.write(`${style.bold("Configuration")} ${style.dim(`(${getConfigPath()})`)}\n\n`);
    stdout.write(`${formatKeyValueRows([
      ["mode", config.mode],
      ["browser-host", config.browserHost],
      ["port", String(config.port)],
      ["headless", configGetValue(config, "headless")],
      ["low-memory", configGetValue(config, "low-memory")],
      ["idle-timeout", `${configGetValue(config, "idle-timeout")}s`],
      ["chrome", config.chromeExecutablePath],
      ["temporary-chats", configGetValue(config, "temporary-chats")],
      ["fresh-conversation", configGetValue(config, "fresh-conversation")],
      ["predictions", configGetValue(config, "predictions")],
      ["auto-approve", configGetValue(config, "auto-approve")],
      ["bigger-context", configGetValue(config, "bigger-context")],
      ["subagent-protocol", config.subagentProtocol],
    ])}\n`);
    stdout.write(`\n${style.dim("Update any value with: codex-chatgpt-web config set <key> <value>")}\n`);
    return;
  }

  if (action === "get") {
    const key = args.shift();
    helpers.assertNoArgs(args);
    if (!key) throw new Error("Usage: codex-chatgpt-web config get <key>");
    stdout.write(`${configGetValue(config, key)}\n`);
    return;
  }

  if (action === "set") {
    const key = args.shift();
    const value = args.shift();
    helpers.assertNoArgs(args);
    if (!key || value === undefined) {
      throw new Error("Usage: codex-chatgpt-web config set <key> <value>");
    }
    const { updated } = configSetValue(config, key, value);
    saveConfig(config);
    stdout.write(`${badge("ok", "saved")} ${style.bold(key)} = ${updated}\n`);
    const daemon = await getDaemonStatus(config);
    if (daemon.running) {
      stdout.write(`${style.dim("Daemon is running. Apply changes with: codex-chatgpt-web restart")}\n`);
    }
    return;
  }

  throw new Error(`Unknown config subcommand: ${action}\n\n${COMMAND_HELP.config}`);
}

export async function logsCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const showPath = helpers.takeFlag(args, "--path");
  const follow = helpers.takeFlag(args, "--follow") || helpers.takeFlag(args, "-f");
  const linesRaw = helpers.takeOption(args, "--lines") ?? helpers.takeOption(args, "-n");
  helpers.assertNoArgs(args);

  let lines = 50;
  if (linesRaw !== undefined) {
    if (!/^\d+$/.test(linesRaw) || Number(linesRaw) < 1) {
      throw new Error("--lines must be a positive integer");
    }
    lines = Number(linesRaw);
  }

  const home = getConfigDir();
  const candidates = [
    daemonLogPath(home),
    join(home, "logs", "daemon.stderr.log"),
    join(home, "logs", "daemon.stdout.log"),
  ];
  const logPath = candidates.find(candidate => existsSync(candidate)) ?? daemonLogPath(home);

  if (showPath) {
    stdout.write(`${logPath}\n`);
    return;
  }

  if (!existsSync(logPath) && !follow) {
    stdout.write(`${badge("info", "no logs yet")} No log file found at ${logPath}\n`);
    stdout.write(`${style.dim("Start the daemon with: codex-chatgpt-web start")}\n`);
    return;
  }

  const tail = readLogTail(logPath, lines);
  if (tail) stdout.write(`${tail}\n`);

  if (follow) {
    stdout.write(`${style.dim(`--- following ${logPath} (Ctrl-C to stop) ---`)}\n`);
    await followLogFile(logPath, chunk => stdout.write(chunk));
  }
}

export async function modelsCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const json = helpers.takeFlag(args, "--json");
  helpers.assertNoArgs(args);
  const config = loadConfigOrHint();

  const capabilities = {
    browserInteractionMode: config.browserInteractionMode,
    solAvailable: config.solAvailable,
    extraHighAvailable: config.extraHighAvailable === true,
    proAvailable: config.proAvailable,
    experimentalBiggerContext: config.experimentalBiggerContext,
    zeroRiskProEnabled: config.zeroRiskProEnabled,
  };
  const routes = availableChatGptWebModelRoutes(capabilities, false);
  const items = routes.map(route => {
    const efforts = chatGptWebRouteEfforts(route, capabilities);
    const limits = resolveChatGptWebContextLimits(
      route.backendModel,
      route.adapterEffort,
      capabilities,
      "modelFamily" in route ? route.modelFamily : undefined,
    );
    return {
      displayName: route.displayName,
      slug: route.slug,
      efforts: [...efforts],
      contextWindow: limits.contextWindow,
      autoCompactTokenLimit: limits.autoCompactTokenLimit,
    };
  });

  if (json) {
    stdout.write(`${JSON.stringify({ mode: config.mode, models: items }, null, 2)}\n`);
    return;
  }

  stdout.write(`${style.bold("Exposed ChatGPT Web models")} ${style.dim(`(${config.mode} mode)`)}\n\n`);
  const nameWidth = Math.max(...items.map(item => item.displayName.length), 5);
  const slugWidth = Math.max(...items.map(item => item.slug.length), 4);
  for (const item of items) {
    const ctx = `${Math.round(item.contextWindow / 1000)}k ctx`;
    const efforts = item.efforts.join("/");
    stdout.write(
      `  ${style.bold(item.displayName.padEnd(nameWidth))}  ${style.dim(item.slug.padEnd(slugWidth))}  ${efforts.padEnd(18)}  ${style.cyan(ctx)}\n`,
    );
  }
  stdout.write(`\n${style.dim("Select any of these in Codex's native model picker.")}\n`);
}

export async function initCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const browserOnlyFlag = helpers.takeFlag(args, "--browser-only");
  const fullFlag = helpers.takeFlag(args, "--full");
  if (browserOnlyFlag && fullFlag) throw new Error("Choose --browser-only or --full");
  const chromeFlag = helpers.takeOption(args, "--chrome");
  const headlessFlag = helpers.takeFlag(args, "--headless");
  const headedFlag = helpers.takeFlag(args, "--headed");
  if (headlessFlag && headedFlag) throw new Error("Choose --headless or --headed");
  const lowMemFlag = helpers.takeFlag(args, "--low-memory");
  const stdMemFlag = helpers.takeFlag(args, "--standard-memory");
  if (lowMemFlag && stdMemFlag) throw new Error("Choose --low-memory or --standard-memory");
  const idleRaw = helpers.takeOption(args, "--browser-idle-timeout-sec");
  if (idleRaw !== undefined && !/^\d+$/.test(idleRaw)) {
    throw new Error("--browser-idle-timeout-sec must be a non-negative integer");
  }
  const tunnelIdFlag = helpers.takeOption(args, "--tunnel-id");
  const runtimeKeyFileFlag = helpers.takeOption(args, "--runtime-key-file");
  const portRaw = helpers.takeOption(args, "--port");
  const noStart = helpers.takeFlag(args, "--no-start");
  const yes = helpers.takeFlag(args, "--yes");
  const replaceRoute = helpers.takeFlag(args, "--replace-codex-route");
  helpers.assertNoArgs(args);

  const interactive = !yes && Boolean(stdin.isTTY && stdout.isTTY);
  stdout.write(`${style.bold(`codex-chatgpt-web ${VERSION}`)} — Quick Setup\n\n`);

  // 1. Detect Chrome / Chromium
  const detected = discoverChromeExecutables();
  let chromeExecutablePath = chromeFlag?.trim();
  if (!chromeExecutablePath) {
    if (detected.length > 0) {
      chromeExecutablePath = detected[0]!.path;
      stdout.write(`${badge("ok", "browser")} Auto-detected: ${chromeExecutablePath} ${style.dim(`(${detected[0]!.source})`)}\n`);
    } else if (interactive) {
      stdout.write(`${badge("warn", "browser")} Could not auto-detect Chrome or Chromium.\n`);
      chromeExecutablePath = await helpers.prompt("Path to Chrome/Chromium executable: ");
      if (!chromeExecutablePath) throw new Error("A Chrome/Chromium executable path is required");
    } else {
      throw new Error(
        "Could not auto-detect Chrome or Chromium. Install Google Chrome/Chromium or pass --chrome /path/to/chrome.",
      );
    }
  }

  // 2. Mode selection
  let mode: "browser-only" | "full" = fullFlag ? "full" : "browser-only";
  if (!browserOnlyFlag && !fullFlag && interactive) {
    stdout.write("\nChoose mode:\n");
    stdout.write(`  ${style.bold("1)")} Browser-only ${style.dim("(default — fast setup, ChatGPT Web chat/context/images, no local MCP tools)")}\n`);
    stdout.write(`  ${style.bold("2)")} Full harness ${style.dim("(ChatGPT Web + local Codex tools via OpenAI Tunnel)")}\n`);
    const choice = (await helpers.prompt("Selection [1]: ")).trim();
    if (choice === "2" || choice.toLowerCase() === "full") mode = "full";
  }

  // 3. Headless + low-memory defaults
  let headed = headedFlag ? true : headlessFlag ? false : false;
  let lowMemoryMode = stdMemFlag ? false : true;
  let browserIdleTimeoutSec = idleRaw !== undefined ? Number(idleRaw) : (lowMemoryMode ? 120 : 0);

  if (!headlessFlag && !headedFlag && !lowMemFlag && !stdMemFlag && interactive) {
    const useHeadlessLowMem = await helpers.confirm(
      "Use headless + low-memory mode (auto-closes idle Chrome after 120s to save RAM)?",
      true,
    );
    if (!useHeadlessLowMem) {
      headed = true;
      lowMemoryMode = false;
      browserIdleTimeoutSec = 0;
    }
  }

  // 4. Unofficial notice acknowledgement
  if (interactive) {
    stdout.write(
      `\n${style.dim("Note: This is independent, unofficial browser automation for your own ChatGPT account.")}\n`,
    );
    if (!await helpers.confirm("Continue with setup?", true)) {
      throw new Error("Setup cancelled");
    }
  }

  const options: SetupOptions = {
    mode,
    ...(portRaw ? { port: Number(portRaw) } : {}),
    chromeExecutablePath,
    headed,
    lowMemoryMode,
    browserIdleTimeoutSec,
    acknowledgedUnofficial: true,
    replaceCodexRoute: replaceRoute,
  };

  if (mode === "full") {
    const existing = existsSync(getConfigPath()) ? loadConfig() : undefined;
    const reusable = existingFullSetupCredentials(existing, "automatic");
    if (tunnelIdFlag) options.tunnelId = tunnelIdFlag;
    if (runtimeKeyFileFlag) options.runtimeKeyFile = runtimeKeyFileFlag;
    if (!options.tunnelId && !reusable.tunnelId && interactive) {
      stdout.write("\nFull mode requires an OpenAI tunnel ID and runtime key.\n");
      stdout.write(`  Tunnels:      ${style.cyan("https://platform.openai.com/settings/organization/tunnels")}\n`);
      stdout.write(`  Runtime keys: ${style.cyan("https://platform.openai.com/settings/organization/api-keys")}\n`);
      options.tunnelId = await helpers.prompt("Tunnel ID: ");
    }
    if (!options.runtimeKeyFile && !reusable.runtimeKey && !existsSync(managedRuntimeKeyPath("automatic")) && interactive) {
      options.runtimeKeyValue = await helpers.secretPrompt("Runtime key (hidden): ");
    }
  }

  const result = await setup(options);
  stdout.write(`\n${badge("ok", "configured")} Saved ${result.configPath}\n`);

  if (!noStart && !result.serviceLoaded) {
    const config = loadConfig();
    const started = await startBackgroundDaemon(config);
    stdout.write(`${badge("ok", "running")} Daemon listening on ${started.status.url}/v1 (pid ${started.status.pid})\n`);
  }

  stdout.write(`\n${style.bold("Next steps:")}\n`);
  if (result.connectorSetupRequired) {
    stdout.write(`  1. Attach your tunnel to the ${style.bold("Codex Native2")} connector at https://chatgpt.com/#settings/Plugins\n`);
    stdout.write("  2. Restart Codex and pick a model ending in (Web)\n");
  } else {
    stdout.write("  1. Restart Codex and pick a model ending in (Web)\n");
  }
  stdout.write(`  ${style.dim("Check health anytime with: codex-chatgpt-web status")}\n`);
}
