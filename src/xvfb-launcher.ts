// Linux servers without a desktop: run the Electron launcher on a virtual X display (Xvfb)
// under systemd user units. ChatGPT serves an anti-bot page to headless Chromium, while the
// launcher's normal (headed) browser works; Xvfb gives it a screen without a monitor.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { atomicWriteFile, getConfigDir, installedBunExecutable } from "./config";
import { readLauncherBrowserHostDescriptor } from "./launcher-browser-host";

export interface XvfbLauncherState {
  version: 1;
  xvfbUnit: string;
  launcherUnit: string;
  display: string;
  repoRoot: string;
}

export interface XvfbUnitInput {
  unitSuffix: string;
  xvfbBinary: string;
  electronBinary: string;
  launcherDir: string;
  bunBinary: string;
  display: string;
  codexHome: string;
  /** Extra environment for the launcher (non-default homes, test isolation). */
  environment?: Record<string, string>;
  /** Soft throttle; omitted means only the hard MemoryMax applies. */
  memoryHigh?: string;
  memoryMax: string;
  maxBrowserTabs: number;
}

export function xvfbUnitNames(unitSuffix = ""): { xvfbUnit: string; launcherUnit: string } {
  if (unitSuffix && !/^-[a-z0-9-]{1,32}$/.test(unitSuffix)) throw new Error("Unit suffix must look like -name");
  return {
    xvfbUnit: `codex-chatgpt-web-xvfb${unitSuffix}.service`,
    launcherUnit: `codex-chatgpt-web-launcher${unitSuffix}.service`,
  };
}

/** systemd expands %-specifiers everywhere and $VARIABLES in Exec lines. */
function escapeSpecifiers(value: string): string {
  if (/[\0\n\r]/.test(value)) throw new Error("Unit values cannot contain line breaks");
  return value.replace(/%/g, "%%");
}

function quoteArg(value: string): string {
  const escaped = escapeSpecifiers(value).replace(/\$/g, "$$$$");
  if (/^[A-Za-z0-9_@%$+=:,./-]+$/.test(escaped)) return escaped;
  return `"${escaped.replace(/(["\\])/g, "\\$1")}"`;
}

function environmentLine(key: string, value: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || /["\\]/.test(value)) throw new Error(`Unsupported unit environment ${key}`);
  return `Environment="${key}=${escapeSpecifiers(value)}"`;
}

export function renderXvfbUnits(input: XvfbUnitInput): { xvfb: string; launcher: string } {
  if (!/^:\d{1,4}$/.test(input.display)) throw new Error("Display must look like :99");
  if ((input.memoryHigh !== undefined && !/^\d+[KMG]$/.test(input.memoryHigh)) || !/^\d+[KMG]$/.test(input.memoryMax)) {
    throw new Error("Memory limits must look like 1536M or 2G");
  }
  const { xvfbUnit } = xvfbUnitNames(input.unitSuffix);
  const socket = `/tmp/.X11-unix/X${input.display.slice(1)}`;
  const xvfb = [
    "[Unit]",
    `Description=Virtual display ${input.display} for the codex-chatgpt-web launcher`,
    "",
    "[Service]",
    `ExecStart=${quoteArg(input.xvfbBinary)} ${input.display} -screen 0 1280x800x24 -nolisten tcp -noreset`,
    "Restart=on-failure",
    "MemoryMax=256M",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  const environment: Record<string, string> = {
    DISPLAY: input.display,
    CODEX_HOME: input.codexHome,
    CODEX_WEB_GPT_BUN: input.bunBinary,
    CODEX_CHATGPT_WEB_BUN: input.bunBinary,
    CODEX_CHATGPT_WEB_LOW_MEMORY: "1",
    CODEX_CHATGPT_WEB_MAX_BROWSER_TABS: String(input.maxBrowserTabs),
    CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC: "0",
    CODEX_CHATGPT_WEB_DISABLE_GPU: "1",
    ...input.environment,
  };
  const launcher = [
    "[Unit]",
    "Description=codex-chatgpt-web launcher (ChatGPT Web bridge for Codex) on a virtual display",
    `Requires=${xvfbUnit}`,
    `After=${xvfbUnit} network-online.target`,
    "",
    "[Service]",
    ...Object.entries(environment).map(([key, value]) => environmentLine(key, value)),
    // Without a session bus Chromium cannot move the bridge into its own transient
    // app-*.scope, so every process stays inside this unit and its memory limits.
    "UnsetEnvironment=DBUS_SESSION_BUS_ADDRESS",
    `WorkingDirectory=${escapeSpecifiers(input.launcherDir)}`,
    `ExecStartPre=/bin/sh -c 'for i in $(seq 1 100); do [ -S ${socket} ] && exit 0; sleep 0.1; done; echo "Xvfb socket ${socket} missing" >&2; exit 1'`,
    `ExecStart=${quoteArg(input.electronBinary)} ${quoteArg(input.launcherDir)} --password-store=basic --disable-gpu`,
    "Restart=on-failure",
    "RestartSec=10",
    "KillMode=control-group",
    ...(input.memoryHigh ? [`MemoryHigh=${input.memoryHigh}`] : []),
    `MemoryMax=${input.memoryMax}`,
    "OOMPolicy=kill",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return { xvfb, launcher };
}

export function repositoryRoot(): string {
  return resolve(import.meta.dir, "..");
}

export function findExecutable(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return undefined;
}

export function systemdUserAvailable(): boolean {
  const result = spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 10_000 });
  return result.status === 0;
}

/** Linux with a systemd user manager and Xvfb: the launcher can run without a desktop. */
export function xvfbLauncherSupported(): { supported: boolean; reason?: string; xvfbBinary?: string } {
  if (process.platform !== "linux") return { supported: false, reason: "Xvfb launcher mode is Linux-only" };
  if (!systemdUserAvailable()) return { supported: false, reason: "systemd user services are unavailable (systemctl --user)" };
  const xvfbBinary = findExecutable("Xvfb");
  if (!xvfbBinary) return { supported: false, reason: "Xvfb is not installed (Debian/Ubuntu: sudo apt install xvfb)" };
  return { supported: true, xvfbBinary };
}

export function pickFreeDisplay(start = 99): string {
  for (let display = start; display < start + 100; display += 1) {
    if (!existsSync(`/tmp/.X11-unix/X${display}`) && !existsSync(`/tmp/.X${display}-lock`)) return `:${display}`;
  }
  throw new Error("No free X display number found");
}

function run(command: string, args: string[], cwd: string, log: (line: string) => void, env: NodeJS.ProcessEnv = process.env): void {
  log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20 * 60_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split("\n").slice(-25).join("\n");
    throw new Error(`${[command, ...args].join(" ")} failed (exit ${result.status})\n${output}`);
  }
}

export function electronBinaryPath(repoRoot: string): string {
  return join(repoRoot, "launcher", "node_modules", "electron", "dist", "electron");
}

/** Install launcher dependencies and build what an unpackaged launcher needs to run. */
export function buildLauncherFromSource(repoRoot: string, log: (line: string) => void): { electronBinary: string } {
  const bun = installedBunExecutable();
  const launcherDir = join(repoRoot, "launcher");
  const env = { ...process.env, CODEX_WEB_GPT_BUN: bun, CODEX_CHATGPT_WEB_BUN: bun };
  run(bun, ["install", "--frozen-lockfile"], repoRoot, log, env);
  run(bun, ["install", "--frozen-lockfile"], launcherDir, log, env);
  const electronBinary = electronBinaryPath(repoRoot);
  if (!existsSync(electronBinary)) {
    // Bun skips untrusted postinstall scripts, so Electron's binary download may not have run.
    run(bun, [join(launcherDir, "node_modules", "electron", "install.js")], launcherDir, log, env);
  }
  if (!existsSync(electronBinary)) throw new Error(`Electron binary is missing after install: ${electronBinary}`);
  const version = spawnSync(electronBinary, ["--version"], {
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", timeout: 30_000,
  });
  if (version.status !== 0) {
    throw new Error(
      `Electron cannot start: ${(version.stderr || version.stdout || "").trim()}\n`
      + "Install its runtime libraries (Debian/Ubuntu: sudo apt install libnss3 libgbm1 libasound2t64 libgtk-3-0 libxss1)",
    );
  }
  run(bun, ["run", "scripts/build-browser-helper.ts"], repoRoot, log, env);
  run(bun, ["run", "build:renderer"], launcherDir, log, env);
  return { electronBinary };
}

function systemctl(args: string[], allowFailure = false): { status: number | null; stdout: string } {
  const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 60_000 });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`systemctl --user ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return { status: result.status, stdout: result.stdout ?? "" };
}

export function systemdUserUnitDir(): string {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(configHome, "systemd", "user");
}

export function xvfbLauncherStatePath(): string {
  return join(getConfigDir(), "xvfb-launcher.json");
}

export function readXvfbLauncherState(): XvfbLauncherState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(xvfbLauncherStatePath(), "utf8")) as XvfbLauncherState;
    if (parsed?.version === 1 && typeof parsed.launcherUnit === "string" && typeof parsed.xvfbUnit === "string") return parsed;
  } catch {}
  return undefined;
}

export function installXvfbUnits(input: XvfbUnitInput, repoRoot: string): XvfbLauncherState {
  const names = xvfbUnitNames(input.unitSuffix);
  const units = renderXvfbUnits(input);
  const directory = systemdUserUnitDir();
  mkdirSync(directory, { recursive: true });
  atomicWriteFile(join(directory, names.xvfbUnit), units.xvfb);
  atomicWriteFile(join(directory, names.launcherUnit), units.launcher);
  systemctl(["daemon-reload"]);
  systemctl(["enable", names.xvfbUnit, names.launcherUnit]);
  const state: XvfbLauncherState = { version: 1, ...names, display: input.display, repoRoot };
  mkdirSync(getConfigDir(), { recursive: true });
  atomicWriteFile(xvfbLauncherStatePath(), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

export function startXvfbLauncher(state: XvfbLauncherState): void {
  systemctl(["start", state.xvfbUnit]);
  systemctl(["start", state.launcherUnit]);
}

export function restartXvfbLauncher(state: XvfbLauncherState): void {
  systemctl(["start", state.xvfbUnit]);
  systemctl(["restart", state.launcherUnit]);
}

export function stopXvfbLauncher(state: XvfbLauncherState): void {
  systemctl(["stop", state.launcherUnit]);
}

export function xvfbLauncherUnitStatus(state: XvfbLauncherState): { active: string; memoryBytes?: number; mainPid?: number } {
  const shown = systemctl(["show", state.launcherUnit, "-p", "ActiveState", "-p", "MemoryCurrent", "-p", "MainPID"], true).stdout;
  const value = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(shown)?.[1]?.trim();
  const memory = Number(value("MemoryCurrent"));
  const pid = Number(value("MainPID"));
  return {
    active: value("ActiveState") || "unknown",
    ...(Number.isFinite(memory) && memory > 0 ? { memoryBytes: memory } : {}),
    ...(Number.isInteger(pid) && pid > 0 ? { mainPid: pid } : {}),
  };
}

export function launcherDescriptorPath(): string {
  return join(getConfigDir(), "runtime", "launcher-browser.json");
}

/** Wait until the launcher with `pid` has published its browser descriptor and its control server answers. */
export async function waitForLauncherDescriptor(pid: number | undefined, timeoutMs = 90_000): Promise<string> {
  const path = launcherDescriptorPath();
  const deadline = Date.now() + timeoutMs;
  let lastError = "descriptor not written yet";
  while (Date.now() < deadline) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
      if (pid === undefined || raw.pid === pid) {
        await launcherSessionStatus(path, 15_000);
        return path;
      }
      lastError = `descriptor belongs to pid ${raw.pid}, waiting for ${pid}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Launcher did not become ready within ${Math.round(timeoutMs / 1000)}s: ${lastError}`);
}

async function postLauncherControl(descriptorPath: string, route: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  const response = await fetch(`${descriptor.control.endpoint}${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${descriptor.control.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof parsed.error === "string" ? parsed.error : `Launcher ${route} returned HTTP ${response.status}`);
  return parsed;
}

export async function launcherSessionStatus(descriptorPath: string, timeoutMs = 60_000): Promise<{ authenticated: boolean }> {
  const result = await postLauncherControl(descriptorPath, "/v1/session/status", {}, timeoutMs);
  return { authenticated: result.authenticated === true };
}

export async function launcherImportSession(
  descriptorPath: string,
  storageState: unknown,
  replace = false,
): Promise<{ imported: boolean; authenticated: boolean }> {
  const result = await postLauncherControl(descriptorPath, "/v1/session/import", { storageState, replace }, 120_000);
  return { imported: result.imported === true, authenticated: result.authenticated === true };
}

export async function waitForBridgeHealth(port: number, timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3_000) });
      const body = await response.json() as Record<string, unknown>;
      if (response.ok && body.status === "ok") return body;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  throw new Error(`Bridge did not answer on http://127.0.0.1:${port}/healthz within ${Math.round(timeoutMs / 1000)}s: ${lastError}`);
}
