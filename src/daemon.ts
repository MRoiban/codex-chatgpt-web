import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, watch, closeSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJournal } from "./codex-integration-journal";
import type { AppConfig } from "./config";
import { atomicWriteFile, getConfigDir } from "./config";
import { processRunning } from "./process";
import { connectTunnel, stopTunnel, tunnelStatus, waitForTunnelReady } from "./tunnel";

export interface DaemonPidRecord {
  version: 1;
  pid: number;
  port: number;
  startedAt: string;
  logPath: string;
}

export interface DaemonHealth {
  status: string;
  service: string;
  version: string;
  mode: string;
  pid: number;
  port: number;
  uptime: number;
  accepting_turns: boolean;
  active_http_turns: number;
  active_browser_turns: number;
}

export interface DaemonStatusSnapshot {
  running: boolean;
  managed: boolean;
  pid?: number;
  port: number;
  url: string;
  uptimeSec?: number;
  rssMb?: number;
  acceptingTurns?: boolean;
  activeHttpTurns?: number;
  activeBrowserTurns?: number;
  logPath: string;
  health?: DaemonHealth;
  stalePidFile?: boolean;
}

export function daemonPidPath(home = getConfigDir()): string {
  return join(home, "runtime", "daemon.pid");
}

export function daemonLogPath(home = getConfigDir()): string {
  return join(home, "logs", "daemon.log");
}

export function readDaemonPidRecord(home = getConfigDir()): DaemonPidRecord | undefined {
  const path = daemonPidPath(home);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DaemonPidRecord>;
    if (
      parsed.version === 1
      && Number.isInteger(parsed.pid)
      && (parsed.pid as number) > 0
      && Number.isInteger(parsed.port)
      && typeof parsed.startedAt === "string"
      && typeof parsed.logPath === "string"
    ) {
      return parsed as DaemonPidRecord;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function removeDaemonPidRecord(home = getConfigDir()): void {
  rmSync(daemonPidPath(home), { force: true });
}

export function readProcessRssMb(pid: number): number | undefined {
  if (!Number.isInteger(pid) || pid < 1) return undefined;
  if (process.platform === "linux") {
    try {
      const text = readFileSync(`/proc/${pid}/status`, "utf8");
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);
      if (match) return Math.round((Number(match[1]) / 1024) * 10) / 10;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function fetchDaemonHealth(
  config: Pick<AppConfig, "host" | "port">,
  timeoutMs = 1_500,
): Promise<DaemonHealth | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://${config.host}:${config.port}/healthz`, {
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const body = await response.json() as Partial<DaemonHealth>;
    if (body.service !== "codex-chatgpt-web" || body.status !== "ok") return undefined;
    return body as DaemonHealth;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function getDaemonStatus(config: AppConfig, home = getConfigDir()): Promise<DaemonStatusSnapshot> {
  const logPath = daemonLogPath(home);
  const url = `http://${config.host}:${config.port}`;
  const record = readDaemonPidRecord(home);
  const health = await fetchDaemonHealth(config);

  if (health) {
    const pid = typeof health.pid === "number" ? health.pid : record?.pid;
    const managed = Boolean(record && pid === record.pid);
    return {
      running: true,
      managed,
      pid,
      port: config.port,
      url,
      uptimeSec: typeof health.uptime === "number" ? Math.round(health.uptime) : undefined,
      rssMb: pid ? readProcessRssMb(pid) : undefined,
      acceptingTurns: health.accepting_turns,
      activeHttpTurns: health.active_http_turns,
      activeBrowserTurns: health.active_browser_turns,
      logPath: record?.logPath ?? logPath,
      health,
    };
  }

  if (record && processRunning(record.pid)) {
    return {
      running: true,
      managed: true,
      pid: record.pid,
      port: config.port,
      url,
      rssMb: readProcessRssMb(record.pid),
      logPath: record.logPath,
    };
  }

  return {
    running: false,
    managed: false,
    port: config.port,
    url,
    logPath,
    stalePidFile: Boolean(record),
  };
}

export function readLogTail(logPath: string, maxLines = 50): string {
  if (!existsSync(logPath)) return "";
  const content = readFileSync(logPath, "utf8");
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-Math.max(1, maxLines)).join("\n");
}

async function waitForDaemonReady(
  config: AppConfig,
  pid: number,
  logPath: string,
  timeoutMs = 15_000,
): Promise<DaemonHealth> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchDaemonHealth(config, 1_000);
    if (health && health.pid === pid) return health;
    if (!processRunning(pid)) {
      const tail = readLogTail(logPath, 20);
      throw new Error(
        `Daemon exited before becoming ready (pid ${pid}).`
        + (tail ? `\n\nRecent log output (${logPath}):\n${tail}` : ` Check ${logPath}.`),
      );
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 150));
  }
  const tail = readLogTail(logPath, 20);
  throw new Error(
    `Daemon did not become ready on http://${config.host}:${config.port}/healthz within ${Math.round(timeoutMs / 1000)}s.`
    + (tail ? `\n\nRecent log output (${logPath}):\n${tail}` : ""),
  );
}

export async function startBackgroundDaemon(
  config: AppConfig,
  options: { home?: string; timeoutMs?: number } = {},
): Promise<{ alreadyRunning: boolean; status: DaemonStatusSnapshot; tunnelStarted: boolean }> {
  const home = options.home ?? getConfigDir();
  const existing = await getDaemonStatus(config, home);
  if (existing.running && existing.health) {
    return { alreadyRunning: true, status: existing, tunnelStarted: false };
  }
  if (existing.stalePidFile) removeDaemonPidRecord(home);

  let tunnelStarted = false;
  if (config.mode === "full") {
    const currentTunnel = tunnelStatus(config);
    if (!currentTunnel.ok) {
      connectTunnel(config);
      const ready = await waitForTunnelReady(config);
      if (!ready.ok) {
        throw new Error(`Tunnel did not become ready: ${ready.detail}`);
      }
      tunnelStarted = true;
    }
  }

  const logPath = daemonLogPath(home);
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const logFd = openSync(logPath, "a", 0o600);
  const [command, ...baseArgs] = config.runtimeCommand;
  if (!command) {
    closeSync(logFd);
    throw new Error("Configured runtimeCommand is empty; rerun setup");
  }

  const journal = readJournal();
  const journalCodexHome = journal && "configPath" in journal && typeof journal.configPath === "string"
    ? dirname(journal.configPath)
    : undefined;
  const resolvedCodexHome = process.env.CODEX_HOME?.trim() || journalCodexHome;

  let childPid: number;
  try {
    const child = spawn(command, [...baseArgs, "serve"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        CODEX_CHATGPT_WEB_HOME: home,
        ...(resolvedCodexHome ? { CODEX_HOME: resolvedCodexHome } : {}),
      },
    });
    if (!child.pid) throw new Error("Failed to spawn daemon process");
    childPid = child.pid;
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const record: DaemonPidRecord = {
    version: 1,
    pid: childPid,
    port: config.port,
    startedAt: new Date().toISOString(),
    logPath,
  };
  atomicWriteFile(daemonPidPath(home), `${JSON.stringify(record, null, 2)}\n`);

  try {
    await waitForDaemonReady(config, childPid, logPath, options.timeoutMs ?? 15_000);
  } catch (error) {
    removeDaemonPidRecord(home);
    throw error;
  }

  return {
    alreadyRunning: false,
    status: await getDaemonStatus(config, home),
    tunnelStarted,
  };
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processRunning(pid)) return true;
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  return !processRunning(pid);
}

async function postDaemonAdmin(
  config: AppConfig,
  action: "drain" | "resume" | "shutdown",
): Promise<Record<string, unknown> | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(`http://${config.host}:${config.port}/admin/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.controlToken}` },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return await response.json() as Record<string, unknown>;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function stopBackgroundDaemon(
  config: AppConfig,
  options: { home?: string; force?: boolean } = {},
): Promise<{ stopped: boolean; pid?: number; tunnelStopped: boolean }> {
  const home = options.home ?? getConfigDir();
  const status = await getDaemonStatus(config, home);
  let tunnelStopped = false;

  if (!status.running) {
    if (status.stalePidFile) removeDaemonPidRecord(home);
    if (config.mode === "full" && tunnelStatus(config).processRunning) {
      stopTunnel(config);
      tunnelStopped = true;
    }
    return { stopped: false, tunnelStopped };
  }

  const pid = status.pid;
  if (status.health && !options.force) {
    const drained = await postDaemonAdmin(config, "drain");
    const activeHttp = Number(drained?.active_http_turns ?? 0);
    const activeBrowser = Number(drained?.active_browser_turns ?? 0);
    if (activeHttp > 0 || activeBrowser > 0) {
      await postDaemonAdmin(config, "resume");
      throw new Error(
        `Refusing to stop while ${activeHttp} HTTP and ${activeBrowser} browser turn(s) are active. `
        + "Wait for them to finish or rerun with --force.",
      );
    }
  }

  if (status.health) {
    await postDaemonAdmin(config, "shutdown");
  }

  if (pid) {
    let exited = await waitForProcessExit(pid, 4_000);
    if (!exited) {
      try { process.kill(pid, "SIGTERM"); } catch {}
      exited = await waitForProcessExit(pid, 3_000);
    }
    if (!exited && options.force) {
      try { process.kill(pid, "SIGKILL"); } catch {}
      await waitForProcessExit(pid, 2_000);
    }
    if (processRunning(pid)) {
      throw new Error(`Daemon process ${pid} did not exit. Retry with --force.`);
    }
  }

  removeDaemonPidRecord(home);

  if (config.mode === "full" && tunnelStatus(config).processRunning) {
    stopTunnel(config);
    tunnelStopped = true;
  }

  return { stopped: true, pid, tunnelStopped };
}

export async function followLogFile(
  logPath: string,
  write: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!existsSync(logPath)) {
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  }
  let offset = existsSync(logPath) ? statSync(logPath).size : 0;
  await new Promise<void>(resolveDone => {
    const poll = () => {
      if (!existsSync(logPath)) return;
      const size = statSync(logPath).size;
      if (size < offset) offset = 0;
      if (size === offset) return;
      const buf = readFileSync(logPath);
      const slice = buf.subarray(offset, size).toString("utf8");
      offset = size;
      if (slice) write(slice);
    };
    const interval = setInterval(poll, 350);
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(dirname(logPath), () => poll());
    } catch {}
    const cleanup = () => {
      clearInterval(interval);
      watcher?.close();
      resolveDone();
    };
    if (signal?.aborted) {
      cleanup();
      return;
    }
    signal?.addEventListener("abort", cleanup, { once: true });
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  });
}
