import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { browserLoginStateExists, loginToChatGpt } from "./browser-login";
import { availableChatGptWebModelRoutes, CHATGPT_WEB_MODEL_FAMILIES, chatGptWebRouteEfforts, resolveChatGptWebContextLimits, type ChatGptWebModelFamily } from "./chatgpt-web-models";
import { autoDetectChromeExecutable, discoverChromeExecutables } from "./chrome-discovery";
import { badge, formatDuration, formatKeyValueRows, style } from "./cli-ui";
import {
  getCodexConfigPath,
  getCodexJournalPath,
  getCodexJournalRecoveryPath,
  inspectCodexIntegration,
  uninstallCodexIntegration,
} from "./codex-integration";
import { readJournal } from "./codex-integration-journal";
import type { AppConfig } from "./config";
import { atomicWriteFile, getConfigDir, getConfigPath, installedBunExecutable, loadConfig, loadConfigForSetup, saveConfig } from "./config";
import {
  importChatGptSession,
  isHeadlessEnvironment,
  parseImportedSessionInput,
  readAllStdin,
  runRemoteWebLogin,
  type LoginPlanTier,
} from "./remote-login";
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
import {
  buildLauncherFromSource,
  electronBinaryPath,
  installXvfbUnits,
  launcherImportSession,
  launcherSessionStatus,
  pickFreeDisplay,
  readXvfbLauncherState,
  repositoryRoot,
  restartXvfbLauncher,
  startXvfbLauncher,
  stopXvfbLauncher,
  waitForBridgeHealth,
  waitForLauncherDescriptor,
  xvfbLauncherSupported,
  xvfbLauncherUnitStatus,
  type XvfbLauncherState,
} from "./xvfb-launcher";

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

Interactive quick-start wizard. Signs in to ChatGPT, installs the Codex route,
and starts the bridge.

On Linux without a desktop (no $DISPLAY) it defaults to the launcher on a
virtual display: builds the Electron launcher from this checkout, runs it on
Xvfb as memory-capped systemd user services, imports your ChatGPT session,
inspects the account through it, and connects Codex. ChatGPT blocks headless
Chrome, so this is the reliable server setup. Elsewhere it uses managed Chrome
(headless + low-memory by default).

Virtual display (Xvfb) options:
  --xvfb / --no-xvfb           Force or skip the virtual-display launcher
  --login-file FILE            ChatGPT session to import: cURL, Cookie header,
                               Cookie-Editor JSON, or storage-state.json
                               (default: the saved session, or a paste prompt)
  --memory-max SIZE            hard memory limit for the launcher (default: 3G)
  --display :N                 X display number (default: first free from :99)
  --skip-build                 Reuse the existing launcher build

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
  --codex-home PATH            Target a specific CODEX_HOME directory
  --switch-codex-home          Cleanly migrate an existing Codex journal to the active CODEX_HOME
  --no-start                   Configure only; do not start the background daemon
  --yes                        Accept prompts non-interactively using defaults

Examples:
  codex-chatgpt-web init
  codex-chatgpt-web init --browser-only --yes
  codex-chatgpt-web init --xvfb --login-file ~/chatgpt-curl.txt --yes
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
  bigger-context-models        all | comma list of 5.6, 6, 6.2 (which models get it)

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
  login: `Usage:
  codex-chatgpt-web login                                  Auto-selects desktop Chrome or headless login
  codex-chatgpt-web login --web [--host HOST] [--port N]   Remote login portal for another device's browser
  codex-chatgpt-web login --import [FILE] [--skip-verify]  Import cookies, DevTools cURL, or storage-state.json
  codex-chatgpt-web login --export FILE                    Export current storage-state.json to copy to a server

Headless / SSH server options:
  --web                        Start a token-protected web portal (use over SSH -L or --host 0.0.0.0)
  --host HOST                  Bind address for --web portal (default: 127.0.0.1)
  --port PORT                  Port for --web portal (default: 17842)
  --import [FILE]              Import from FILE, stdin, or interactive paste (cURL / Cookie header / JSON)
  --skip-verify                Save imported session without running headless verification
  --plan <luna|plus|pro>       Account tier when --skip-verify is used (default: plus)
  --export FILE                Write saved storage-state.json to FILE (mode 0600)

Examples:
  codex-chatgpt-web login --web
  codex-chatgpt-web login --web --host 0.0.0.0 --port 17842
  codex-chatgpt-web login --import
  codex-chatgpt-web login --import ./storage-state.json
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
  "bigger-context-models",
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
    case "bigger-context-models": return config.experimentalBiggerContextFamilies?.join(",") ?? "all";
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
    case "bigger-context-models": {
      const normalized = value.trim().toLowerCase();
      if (normalized === "all") {
        delete config.experimentalBiggerContextFamilies;
        return { updated: "all" };
      }
      const families = [...new Set(normalized.split(",").map(part => part.trim().replace(/^gpt-?/, "").replace(/-?sol$/, "")))];
      const invalid = families.filter(family => !CHATGPT_WEB_MODEL_FAMILIES.includes(family as ChatGptWebModelFamily));
      if (families.length === 0 || invalid.length > 0) {
        throw new Error(`bigger-context-models must be "all" or a comma list of ${CHATGPT_WEB_MODEL_FAMILIES.join(", ")}`);
      }
      config.experimentalBiggerContextFamilies = families as ChatGptWebModelFamily[];
      return { updated: families.join(",") };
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

  const xvfb = config.browserHost === "launcher" ? readXvfbLauncherState() : undefined;
  if (xvfb) {
    await startXvfbBridge(config, xvfb, false);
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

  const xvfb = config.browserHost === "launcher" ? readXvfbLauncherState() : undefined;
  if (xvfb) {
    stopXvfbLauncher(xvfb);
    stdout.write(`${badge("ok", "stopped")} ${xvfb.launcherUnit} stopped (the launcher and its bridge)\n`);
    return;
  }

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

  const xvfb = config.browserHost === "launcher" ? readXvfbLauncherState() : undefined;
  if (xvfb) {
    await startXvfbBridge(config, xvfb, true);
    return;
  }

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
  const xvfbState = config.browserHost === "launcher" ? readXvfbLauncherState() : undefined;
  const xvfbUnit = xvfbState ? xvfbLauncherUnitStatus(xvfbState) : undefined;

  const nextSteps: string[] = [];
  if (config.browserHost === "managed-chrome" && !chromeExists) {
    nextSteps.push("codex-chatgpt-web config set chrome auto");
  }
  if (config.browserHost === "managed-chrome" && !loggedIn) {
    nextSteps.push("codex-chatgpt-web login");
  }
  if (!daemon.running) {
    nextSteps.push(config.browserHost === "launcher" && !xvfbState ? "Open the Codex Web GPT launcher app" : "codex-chatgpt-web start");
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
      ...(xvfbState ? { xvfbLauncher: { ...xvfbState, unit: xvfbUnit } } : {}),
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
        ? xvfbState
          ? `Electron launcher on Xvfb ${xvfbState.display} · ${xvfbState.launcherUnit} ${xvfbUnit?.active ?? "unknown"}`
            + (xvfbUnit?.memoryBytes ? ` · ${Math.round(xvfbUnit.memoryBytes / 1048576)} MB` : "")
          : "embedded Electron launcher"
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
      ["bigger-context-models", configGetValue(config, "bigger-context-models")],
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
    ...(config.experimentalBiggerContextFamilies ? { experimentalBiggerContextFamilies: config.experimentalBiggerContextFamilies } : {}),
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

async function interactiveTerminalImport(
  config: AppConfig,
  helpers: PromptHelpers,
  options: { fileArg?: string; skipVerify?: boolean; planTier?: LoginPlanTier } = {},
) {
  let raw = "";
  if (options.fileArg && options.fileArg !== "-") {
    if (!existsSync(options.fileArg)) {
      throw new Error(`Session file does not exist: ${options.fileArg}`);
    }
    raw = readFileSync(options.fileArg, "utf8");
  } else if (!stdin.isTTY) {
    raw = await readAllStdin();
  } else {
    stdout.write(`\n${style.bold("Import ChatGPT Session in Terminal")}\n`);
    stdout.write("  1. Open https://chatgpt.com in a browser on any device and sign in.\n");
    stdout.write("  2. Open DevTools -> Network -> click any chatgpt.com request -> right-click -> Copy as cURL\n");
    stdout.write("     (or copy the Cookie header, Cookie-Editor JSON, or a Playwright storage-state.json).\n");
    stdout.write("  3. Paste it below (single line, or pass a file path with `--import /path/to/file.json`):\n\n");
    raw = await helpers.prompt("Paste cURL / Cookie header / JSON: ");
  }

  let skipVerify = options.skipVerify === true;
  let planTier: LoginPlanTier = options.planTier ?? "plus";
  try {
    return await importChatGptSession(config, raw, { skipVerify, planTier });
  } catch (error) {
    if (!skipVerify && stdin.isTTY && stdout.isTTY) {
      stdout.write(`\n${badge("warn", "verification failed")} ${error instanceof Error ? error.message : String(error)}\n`);
      const saveAnyway = await helpers.confirm(
        "Headless verification failed (often due to a web challenge). Save the imported session anyway?",
        true,
      );
      if (saveAnyway) {
        stdout.write("Select your ChatGPT plan tier:\n  1) Plus / Sol (default)\n  2) Pro\n  3) Free / Luna\n");
        const choice = (await helpers.prompt("Plan [1]: ")).trim().toLowerCase();
        planTier = choice === "2" || choice === "pro" ? "pro" : choice === "3" || choice === "luna" ? "luna" : "plus";
        return await importChatGptSession(config, raw, { skipVerify: true, planTier });
      }
    }
    throw error;
  }
}

function applyLoginCapabilitiesToConfig(
  config: AppConfig,
  result: { solAvailable: boolean; extraHighAvailable: boolean; proAvailable: boolean },
): void {
  config.solAvailable = result.solAvailable;
  config.extraHighAvailable = result.solAvailable && result.extraHighAvailable;
  config.proAvailable = result.solAvailable && result.proAvailable;
  saveConfig(config);
}

async function runHeadlessInteractiveLogin(
  config: AppConfig,
  helpers: PromptHelpers,
  allowSkip = false,
): Promise<{ skipped: boolean }> {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error(
      "No desktop display detected ($DISPLAY is unset). Sign in headlessly with either:\n"
      + "  codex-chatgpt-web login --web            (open login UI from another device's browser)\n"
      + "  codex-chatgpt-web login --import [FILE]  (paste cURL / Cookie header / storage-state.json)",
    );
  }
  stdout.write(`\n${badge("info", "headless")} No desktop display detected ($DISPLAY is unset).\n`);
  stdout.write("Choose how to sign in to ChatGPT:\n");
  stdout.write(`  ${style.bold("1)")} Remote browser portal ${style.dim("(default — open a login page on your laptop/phone browser over SSH or LAN)")}\n`);
  stdout.write(`  ${style.bold("2)")} Paste cookies / cURL / storage-state.json right here in terminal\n`);
  if (allowSkip) {
    stdout.write(`  ${style.bold("3)")} Skip login for now ${style.dim("(run \`codex-chatgpt-web login\` later)")}\n`);
  }
  const choice = (await helpers.prompt("Selection [1]: ")).trim().toLowerCase();
  if (allowSkip && (choice === "3" || choice === "skip")) {
    return { skipped: true };
  }
  if (choice === "2" || choice === "import" || choice === "terminal") {
    const result = await interactiveTerminalImport(config, helpers);
    applyLoginCapabilitiesToConfig(config, result);
    stdout.write(`${badge("ok", "signed in")} ChatGPT session saved to ${result.storageStatePath}\n`);
    return { skipped: false };
  }
  const hostChoice = (await helpers.prompt("Bind address [127.0.0.1 for SSH tunnel, or 0.0.0.0 for LAN]: ")).trim();
  const host = hostChoice || "127.0.0.1";
  const result = await runRemoteWebLogin(config, { host });
  applyLoginCapabilitiesToConfig(config, result);
  stdout.write(`${badge("ok", "signed in")} ChatGPT session saved to ${result.storageStatePath}\n`);
  return { skipped: false };
}

async function promptForSessionPaste(helpers: PromptHelpers): Promise<string> {
  stdout.write(`\n${style.bold("Import your ChatGPT session")}\n`);
  stdout.write("  1. Open https://chatgpt.com in a browser on any device and sign in.\n");
  stdout.write("  2. Open DevTools -> Network -> click any chatgpt.com request -> right-click -> Copy as cURL\n");
  stdout.write("     (or copy the Cookie header, Cookie-Editor JSON, or a Playwright storage-state.json).\n");
  stdout.write("  3. Paste it below:\n\n");
  return await helpers.prompt("Paste cURL / Cookie header / JSON: ");
}

async function importLoginIntoXvfbLauncher(
  state: XvfbLauncherState,
  storageState: unknown,
  replace: boolean,
): Promise<{ descriptorPath: string }> {
  const descriptorPath = await waitForLauncherDescriptor(xvfbLauncherUnitStatus(state).mainPid);
  const result = await launcherImportSession(descriptorPath, storageState, replace);
  if (!result.authenticated) {
    throw new Error("The launcher did not reach a signed-in ChatGPT session with the imported cookies. Copy them again from a signed-in browser.");
  }
  return { descriptorPath };
}

async function startXvfbBridge(config: AppConfig, state: XvfbLauncherState, restart: boolean): Promise<void> {
  if (restart) restartXvfbLauncher(state);
  else startXvfbLauncher(state);
  await waitForBridgeHealth(config.port, 120_000);
  const unit = xvfbLauncherUnitStatus(state);
  stdout.write(`${badge("ok", restart ? "restarted" : "started")} ${style.bold(`codex-chatgpt-web ${VERSION}`)} via ${state.launcherUnit}\n`);
  stdout.write(`${formatKeyValueRows([
    ["URL", `http://${config.host}:${config.port}/v1`],
    ["Display", `${state.display} (Xvfb)`],
    ...(unit.memoryBytes ? [["Memory", `${Math.round(unit.memoryBytes / 1048576)} MB (systemd cap applies)`] as [string, string]] : []),
  ])}\n`);
}

interface XvfbInitOptions {
  mode: "browser-only" | "full";
  port?: number;
  replaceRoute: boolean;
  loginFile?: string;
  display?: string;
  memoryMax: string;
  unitSuffix: string;
  tunnelId?: string;
  runtimeKeyFile?: string;
  runtimeKeyValue?: string;
  interactive: boolean;
  skipBuild: boolean;
}

/** Linux without a desktop: build the launcher, run it on Xvfb under systemd, sign in, connect Codex. */
async function initXvfbLauncher(options: XvfbInitOptions, helpers: PromptHelpers): Promise<void> {
  const support = xvfbLauncherSupported();
  if (!support.supported) throw new Error(`Cannot use the Xvfb launcher: ${support.reason}`);
  const repoRoot = repositoryRoot();
  const step = (label: string, text: string) => stdout.write(`${badge("info", label)} ${text}\n`);

  step("build", options.skipBuild
    ? `Reusing the launcher build in ${repoRoot}`
    : `Building the launcher from ${repoRoot} (first run downloads Electron)`);
  const { electronBinary } = options.skipBuild
    ? { electronBinary: electronBinaryPath(repoRoot) }
    : buildLauncherFromSource(repoRoot, line => stdout.write(`${style.dim(`  ${line}`)}\n`));
  if (!existsSync(electronBinary)) throw new Error(`No launcher build found (${electronBinary}); rerun without --skip-build`);

  const previous = readXvfbLauncherState();
  const display = options.display ?? previous?.display ?? pickFreeDisplay();
  const environment: Record<string, string> = {};
  if (process.env.CODEX_CHATGPT_WEB_HOME?.trim()) environment.CODEX_CHATGPT_WEB_HOME = getConfigDir();
  const launcherData = process.env.CODEX_WEB_GPT_LAUNCHER_DATA_DIR?.trim();
  if (launcherData) environment.CODEX_WEB_GPT_LAUNCHER_DATA_DIR = resolve(launcherData);
  const memoryMaxMb = /^(\d+)G$/.test(options.memoryMax)
    ? Number(options.memoryMax.slice(0, -1)) * 1024
    : Number(options.memoryMax.replace(/M$/, ""));
  if (!/^\d+[MG]$/.test(options.memoryMax) || memoryMaxMb < 768) throw new Error("--memory-max must be at least 768M (e.g. 3G)");
  const state = installXvfbUnits({
    unitSuffix: options.unitSuffix,
    xvfbBinary: support.xvfbBinary!,
    electronBinary,
    launcherDir: join(repoRoot, "launcher"),
    bunBinary: installedBunExecutable(),
    display,
    codexHome: dirname(getCodexConfigPath()),
    environment,
    // Hard limit only: a soft MemoryHigh throttles ChatGPT turns into swap long before it helps.
    memoryMax: options.memoryMax,
    maxBrowserTabs: 2,
  }, repoRoot);
  step("systemd", `Installed ${state.xvfbUnit} (display ${display}) and ${state.launcherUnit} (MemoryMax=${options.memoryMax})`);
  restartXvfbLauncher(state);
  let descriptorPath = await waitForLauncherDescriptor(xvfbLauncherUnitStatus(state).mainPid);
  stdout.write(`${badge("ok", "launcher")} Running on ${display}\n`);

  // Sign in: keep a working session; otherwise seed it from cookies the user exported.
  if ((await launcherSessionStatus(descriptorPath)).authenticated) {
    stdout.write(`${badge("ok", "signed in")} The launcher already has a ChatGPT session\n`);
  } else {
    const savedState = join(getConfigDir(), "browser", "storage-state.json");
    let raw: string | undefined;
    if (options.loginFile) raw = readFileSync(resolve(options.loginFile), "utf8");
    else if (existsSync(savedState)) {
      step("login", `Using the saved session from ${savedState}`);
      raw = readFileSync(savedState, "utf8");
    } else if (options.interactive) raw = await promptForSessionPaste(helpers);
    if (!raw) {
      throw new Error(
        "The launcher is not signed in to ChatGPT. Export your session from a signed-in browser "
        + "(DevTools -> Copy as cURL, or Cookie-Editor JSON) and rerun with --login-file FILE, "
        + "or run `codex-chatgpt-web login --import FILE` after setup.",
      );
    }
    let imported = await launcherImportSession(descriptorPath, parseImportedSessionInput(raw), false).catch(error => {
      if (!options.interactive || options.loginFile) throw error;
      stdout.write(`${badge("warn", "login")} ${error instanceof Error ? error.message : String(error)}\n`);
      return { imported: false, authenticated: false };
    });
    if (!imported.authenticated && options.interactive && !options.loginFile) {
      imported = await launcherImportSession(descriptorPath, parseImportedSessionInput(await promptForSessionPaste(helpers)), false);
    }
    if (!imported.authenticated) throw new Error("The launcher could not sign in to ChatGPT with the imported session");
    stdout.write(`${badge("ok", "signed in")} ChatGPT session imported into the launcher\n`);
  }

  step("setup", "Inspecting the account and connecting Codex through the launcher");
  const setupOptions: SetupOptions = {
    mode: options.mode,
    browserInteractionMode: "automatic",
    browserHostDescriptorPath: descriptorPath,
    refreshAccountCapabilities: true,
    acknowledgedUnofficial: true,
    replaceCodexRoute: options.replaceRoute,
    launcherRestartsBridge: true,
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.tunnelId ? { tunnelId: options.tunnelId } : {}),
    ...(options.runtimeKeyFile ? { runtimeKeyFile: options.runtimeKeyFile } : {}),
    ...(options.runtimeKeyValue ? { runtimeKeyValue: options.runtimeKeyValue } : {}),
  };
  const result = await setup(setupOptions);
  stdout.write(`${badge("ok", "configured")} Saved ${result.configPath}\n`);

  // The launcher starts the bridge for an existing config at boot.
  restartXvfbLauncher(state);
  descriptorPath = await waitForLauncherDescriptor(xvfbLauncherUnitStatus(state).mainPid);
  const config = loadConfig();
  await waitForBridgeHealth(config.port, 120_000);
  const unit = xvfbLauncherUnitStatus(state);
  stdout.write(`${badge("ok", "running")} Bridge listening on http://${config.host}:${config.port}/v1`
    + `${unit.memoryBytes ? ` · ${Math.round(unit.memoryBytes / 1048576)} MB` : ""}\n`);

  stdout.write(`\n${style.bold("Next steps:")}\n`);
  if (result.connectorSetupRequired) {
    stdout.write(`  • Attach your tunnel to the ${style.bold("Codex Native2")} connector at https://chatgpt.com/#settings/Plugins\n`);
  }
  stdout.write(`  • Restart Codex (CODEX_HOME=${dirname(getCodexConfigPath())}) and pick a model ending in (Web)\n`);
  stdout.write("  • Apps that cache Codex's model list (e.g. T3 Code) may need their provider refreshed once\n");
  stdout.write(`  • Start at boot without logging in: ${style.cyan("sudo loginctl enable-linger $USER")}\n`);
  stdout.write(`  ${style.dim("Manage it with: codex-chatgpt-web status | restart | stop | logs")}\n`);
}

export async function handleLoginCommand(args: string[], helpers: PromptHelpers): Promise<void> {
  const web = helpers.takeFlag(args, "--web");
  const skipVerify = helpers.takeFlag(args, "--skip-verify");
  const host = helpers.takeOption(args, "--host");
  const portRaw = helpers.takeOption(args, "--port");
  const planRaw = helpers.takeOption(args, "--plan");
  const exportPath = helpers.takeOption(args, "--export");

  let importMode = false;
  let importFile: string | undefined;
  const importIndex = args.indexOf("--import");
  if (importIndex >= 0) {
    importMode = true;
    const next = args[importIndex + 1];
    if (next && !next.startsWith("--")) {
      importFile = next;
      args.splice(importIndex, 2);
    } else {
      args.splice(importIndex, 1);
    }
  }
  helpers.assertNoArgs(args);

  if (web && importMode) throw new Error("Choose --web or --import, not both");
  let planTier: LoginPlanTier | undefined;
  if (planRaw !== undefined) {
    if (planRaw !== "luna" && planRaw !== "plus" && planRaw !== "pro") {
      throw new Error("--plan must be one of: luna, plus, pro");
    }
    planTier = planRaw;
  }
  let port: number | undefined;
  if (portRaw !== undefined) {
    if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65_535) {
      throw new Error("--port must be an integer between 1 and 65535");
    }
    port = Number(portRaw);
  }

  const config = loadConfigOrHint();

  if (exportPath) {
    if (!existsSync(config.storageStatePath)) {
      throw new Error(`No saved ChatGPT session found at ${config.storageStatePath}. Run login first.`);
    }
    atomicWriteFile(resolve(exportPath), readFileSync(config.storageStatePath, "utf8"));
    stdout.write(`${badge("ok", "exported")} Saved session state to ${resolve(exportPath)} (mode 0600)\n`);
    return;
  }

  const xvfbLogin = config.browserHost === "launcher" ? readXvfbLauncherState() : undefined;
  if (xvfbLogin) {
    if (web) throw new Error("With the Xvfb launcher, sign in with `codex-chatgpt-web login --import [FILE]`.");
    const raw = importFile && importFile !== "-"
      ? readFileSync(importFile, "utf8")
      : !stdin.isTTY ? await readAllStdin() : await promptForSessionPaste(helpers);
    const signedIn = await importLoginIntoXvfbLauncher(xvfbLogin, parseImportedSessionInput(raw), true);
    stdout.write(`${badge("ok", "signed in")} ChatGPT session imported into the launcher (${signedIn.descriptorPath})\n`);
    return;
  }

  if (config.browserHost === "launcher" && !web && !importMode) {
    throw new Error(
      "ChatGPT login is owned by the launcher; open Codex Web GPT and use its Sign in step, "
      + "or switch to CLI mode with `codex-chatgpt-web init`.",
    );
  }

  if (web) {
    const result = await runRemoteWebLogin(config, { host, port });
    applyLoginCapabilitiesToConfig(config, result);
    stdout.write(`${badge("ok", "signed in")} ChatGPT session saved to ${result.storageStatePath}\n`);
    return;
  }

  if (importMode) {
    const result = await interactiveTerminalImport(config, helpers, { fileArg: importFile, skipVerify, planTier });
    applyLoginCapabilitiesToConfig(config, result);
    stdout.write(`${badge("ok", "signed in")} ChatGPT session saved to ${result.storageStatePath}\n`);
    return;
  }

  if (isHeadlessEnvironment()) {
    await runHeadlessInteractiveLogin(config, helpers, false);
    return;
  }

  const result = await loginToChatGpt(config);
  applyLoginCapabilitiesToConfig(config, result);
  stdout.write(`ChatGPT login stored at ${result.storageStatePath}\n`);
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
  const codexHomeFlag = helpers.takeOption(args, "--codex-home");
  const switchCodexHome = helpers.takeFlag(args, "--switch-codex-home");
  const noStart = helpers.takeFlag(args, "--no-start");
  const yes = helpers.takeFlag(args, "--yes");
  const replaceRoute = helpers.takeFlag(args, "--replace-codex-route");
  const xvfbFlag = helpers.takeFlag(args, "--xvfb");
  const noXvfbFlag = helpers.takeFlag(args, "--no-xvfb");
  const loginFileFlag = helpers.takeOption(args, "--login-file");
  const displayFlag = helpers.takeOption(args, "--display");
  const memoryMaxFlag = helpers.takeOption(args, "--memory-max");
  const unitSuffixFlag = helpers.takeOption(args, "--unit-suffix");
  const skipBuild = helpers.takeFlag(args, "--skip-build");
  helpers.assertNoArgs(args);
  if (xvfbFlag && noXvfbFlag) throw new Error("Choose --xvfb or --no-xvfb");

  if (codexHomeFlag) process.env.CODEX_HOME = resolve(codexHomeFlag);

  const interactive = !yes && Boolean(stdin.isTTY && stdout.isTTY);
  stdout.write(`${style.bold(`codex-chatgpt-web ${VERSION}`)} — Quick Setup\n\n`);

  // Linux without a desktop: ChatGPT blocks headless Chromium, so the recommended host is the
  // launcher on a virtual display (Xvfb) under systemd.
  let useXvfb = xvfbFlag;
  if (!xvfbFlag && !noXvfbFlag && !chromeFlag && !headlessFlag && !headedFlag && isHeadlessEnvironment()) {
    const support = xvfbLauncherSupported();
    if (support.supported) {
      useXvfb = interactive
        ? await helpers.confirm("No desktop detected. Run the launcher on a virtual display (recommended; headless Chrome is blocked by ChatGPT's bot check)?", true)
        : true;
    } else {
      stdout.write(`${badge("warn", "xvfb")} ${support.reason}; falling back to headless Chrome\n`);
    }
  }
  if (!useXvfb && (loginFileFlag || displayFlag || memoryMaxFlag || unitSuffixFlag || skipBuild)) {
    throw new Error("--login-file, --display, --memory-max, --unit-suffix and --skip-build need --xvfb");
  }
  if (useXvfb && (chromeFlag || headlessFlag || headedFlag || lowMemFlag || stdMemFlag || idleRaw !== undefined)) {
    throw new Error("--chrome, --headless/--headed, --low-memory/--standard-memory and --browser-idle-timeout-sec do not apply with --xvfb");
  }

  // 0. Check for existing Codex integration journal (orphaned or targeting another CODEX_HOME)
  const existingJournal = readJournal();
  if (existingJournal && "configPath" in existingJournal && typeof existingJournal.configPath === "string") {
    const activeConfigPath = getCodexConfigPath();
    if (!existsSync(existingJournal.configPath)) {
      rmSync(getCodexJournalPath(), { force: true });
      rmSync(getCodexJournalRecoveryPath(), { force: true });
      stdout.write(
        `${badge("info", "codex")} Cleared stale Codex journal (previous ${existingJournal.configPath} no longer exists); targeting ${activeConfigPath}\n`,
      );
    } else if (resolve(existingJournal.configPath) !== resolve(activeConfigPath)) {
      const journalCodexHome = dirname(existingJournal.configPath);
      const activeCodexHome = dirname(activeConfigPath);
      if (switchCodexHome) {
        const previousCodexHome = process.env.CODEX_HOME;
        try {
          process.env.CODEX_HOME = journalCodexHome;
          uninstallCodexIntegration();
        } finally {
          if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
          else process.env.CODEX_HOME = previousCodexHome;
        }
        stdout.write(`${badge("ok", "codex")} Migrated Codex integration from ${journalCodexHome} to ${activeCodexHome}\n`);
      } else if (interactive) {
        stdout.write(`${badge("warn", "codex")} Existing Codex integration points to ${existingJournal.configPath},\n`);
        stdout.write(`          but active CODEX_HOME is ${activeConfigPath}.\n`);
        stdout.write(`  ${style.bold("1)")} Use ${journalCodexHome} ${style.dim("(default — keep your existing Codex profile)")}\n`);
        stdout.write(`  ${style.bold("2)")} Switch to ${activeCodexHome} ${style.dim("(cleanly disconnect old profile and connect here)")}\n`);
        const pick = (await helpers.prompt("Selection [1]: ")).trim();
        if (pick === "2") {
          const previousCodexHome = process.env.CODEX_HOME;
          try {
            process.env.CODEX_HOME = journalCodexHome;
            uninstallCodexIntegration();
          } finally {
            if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
            else process.env.CODEX_HOME = previousCodexHome;
          }
          stdout.write(`${badge("ok", "codex")} Switched Codex target to ${activeCodexHome}\n\n`);
        } else {
          process.env.CODEX_HOME = journalCodexHome;
          stdout.write(`${badge("info", "codex")} Using CODEX_HOME=${journalCodexHome}\n\n`);
        }
      } else {
        process.env.CODEX_HOME = journalCodexHome;
        stdout.write(`${badge("info", "codex")} Reusing existing journal CODEX_HOME=${journalCodexHome} (pass --switch-codex-home to change)\n`);
      }
    }
  }

  const existing = existsSync(getConfigPath()) ? loadConfigForSetup() : undefined;
  if (useXvfb) {
    let mode: "browser-only" | "full" = fullFlag ? "full" : browserOnlyFlag ? "browser-only" : existing?.mode === "full" ? "full" : "browser-only";
    if (!browserOnlyFlag && !fullFlag && interactive) {
      stdout.write("\nChoose mode:\n");
      stdout.write(`  ${style.bold("1)")} Browser-only ${style.dim("(ChatGPT Web chat/context/images, no local MCP tools)")}\n`);
      stdout.write(`  ${style.bold("2)")} Full harness ${style.dim("(ChatGPT Web + local Codex tools via OpenAI Tunnel)")}\n`);
      const choice = (await helpers.prompt(`Selection [${mode === "full" ? "2" : "1"}]: `)).trim();
      if (choice === "2" || choice.toLowerCase() === "full") mode = "full";
      else if (choice === "1") mode = "browser-only";
    }
    let runtimeKeyValue: string | undefined;
    let tunnelId = tunnelIdFlag;
    if (mode === "full") {
      const reusable = existingFullSetupCredentials(existing, "automatic");
      if (!tunnelId && !reusable.tunnelId && interactive) {
        stdout.write("\nFull mode requires an OpenAI tunnel ID and runtime key.\n");
        tunnelId = await helpers.prompt("Tunnel ID: ");
      }
      if (!runtimeKeyFileFlag && !reusable.runtimeKey && !existsSync(managedRuntimeKeyPath("automatic")) && interactive) {
        runtimeKeyValue = await helpers.secretPrompt("Runtime key (hidden): ");
      }
    }
    if (interactive) {
      stdout.write(`\n${style.dim("Note: This is independent, unofficial browser automation for your own ChatGPT account.")}\n`);
      if (!await helpers.confirm("Continue with setup?", true)) throw new Error("Setup cancelled");
    }
    if (displayFlag !== undefined && !/^:\d{1,4}$/.test(displayFlag)) throw new Error("--display must look like :99");
    await initXvfbLauncher({
      mode,
      ...(portRaw ? { port: Number(portRaw) } : {}),
      replaceRoute: replaceRoute || existing?.browserHost !== "launcher",
      ...(loginFileFlag ? { loginFile: loginFileFlag } : {}),
      ...(displayFlag ? { display: displayFlag } : {}),
      memoryMax: memoryMaxFlag ?? "3G",
      unitSuffix: unitSuffixFlag ?? "",
      ...(tunnelId ? { tunnelId } : {}),
      ...(runtimeKeyFileFlag ? { runtimeKeyFile: runtimeKeyFileFlag } : {}),
      ...(runtimeKeyValue ? { runtimeKeyValue } : {}),
      interactive,
      skipBuild,
    }, helpers);
    return;
  }
  if (existing?.browserHost === "launcher") {
    stdout.write(`${badge("info", "migrate")} Switching from desktop Launcher mode to headless CLI (managed-chrome) mode.\n`);
  }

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

  const headlessEnv = isHeadlessEnvironment();
  const options: SetupOptions = {
    mode,
    ...(portRaw ? { port: Number(portRaw) } : {}),
    chromeExecutablePath,
    headed,
    lowMemoryMode,
    browserIdleTimeoutSec,
    deferLogin: headlessEnv,
    acknowledgedUnofficial: true,
    replaceCodexRoute: replaceRoute,
  };

  if (mode === "full") {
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

  const savedConfig = loadConfig();
  let loginPending = false;
  if (headlessEnv && !browserLoginStateExists(savedConfig)) {
    if (interactive) {
      const outcome = await runHeadlessInteractiveLogin(savedConfig, helpers, true);
      loginPending = outcome.skipped;
    } else {
      loginPending = true;
      stdout.write(
        `${badge("warn", "login needed")} No desktop display detected. Complete login with:\n`
        + "  codex-chatgpt-web login --web     (from another device's browser)\n"
        + "  codex-chatgpt-web login --import  (paste cookies / cURL / storage-state.json)\n",
      );
    }
  }

  if (!noStart && !result.serviceLoaded) {
    const started = await startBackgroundDaemon(loadConfig());
    stdout.write(`${badge("ok", "running")} Daemon listening on ${started.status.url}/v1 (pid ${started.status.pid})\n`);
  }

  stdout.write(`\n${style.bold("Next steps:")}\n`);
  if (loginPending) {
    stdout.write("  1. Sign in to ChatGPT: codex-chatgpt-web login --web  (or --import)\n");
  }
  if (result.connectorSetupRequired) {
    stdout.write(`  • Attach your tunnel to the ${style.bold("Codex Native2")} connector at https://chatgpt.com/#settings/Plugins\n`);
  }
  stdout.write("  • Restart Codex and pick a model ending in (Web)\n");
  stdout.write(`  ${style.dim("Check health anytime with: codex-chatgpt-web status")}\n`);
}
