import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoverChromeExecutables } from "../src/chrome-discovery";
import { configGetValue, configSetValue } from "../src/cli-commands";
import { defaultConfig, saveConfig } from "../src/config";
import { daemonPidPath } from "../src/daemon";

const CLI_PATH = resolve(import.meta.dir, "..", "src", "cli.ts");

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: {
      ...process.env,
      NO_COLOR: "1",
      CODEX_CHATGPT_WEB_HOME: home,
      CODEX_HOME: join(home, "codex"),
    },
    encoding: "utf8",
  });
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(err => err ? rejectPort(err) : resolvePort(port));
    });
  });
}

test("discoverChromeExecutables prioritizes env, then system browsers across platforms", () => {
  const existing = new Set([
    "/custom/chrome",
    "/usr/bin/chromium",
    "/usr/bin/brave-browser",
  ]);
  const found = discoverChromeExecutables({
    platform: "linux",
    env: { CODEX_CHATGPT_WEB_CHROME: "/custom/chrome", PATH: "/usr/bin" },
    home: "/tmp/no-playwright-home",
    fileExists: path => existing.has(path),
  });
  expect(found[0]).toEqual({ path: "/custom/chrome", source: "env" });
  expect(found.some(item => item.path === "/usr/bin/chromium" && item.source === "system")).toBe(true);
  expect(found.some(item => item.path === "/usr/bin/brave-browser" && item.source === "system")).toBe(true);
});

test("configGetValue and configSetValue validate and mutate runtime settings cleanly", () => {
  const cfg = defaultConfig("browser-only");
  expect(configGetValue(cfg, "headless")).toBe("false");
  expect(configGetValue(cfg, "low-memory")).toBe("false");
  expect(configGetValue(cfg, "idle-timeout")).toBe("0");

  configSetValue(cfg, "headless", "true");
  expect(cfg.headed).toBe(false);
  expect(configGetValue(cfg, "headless")).toBe("true");

  configSetValue(cfg, "low-memory", "true");
  expect(cfg.lowMemoryMode).toBe(true);
  expect(cfg.browserIdleTimeoutSec).toBe(120);

  configSetValue(cfg, "idle-timeout", "45");
  expect(cfg.browserIdleTimeoutSec).toBe(45);
  expect(configGetValue(cfg, "idle-timeout")).toBe("45");

  configSetValue(cfg, "port", "18999");
  expect(cfg.port).toBe(18999);

  configSetValue(cfg, "predictions", "false");
  expect(cfg.composerPredictionsEnabled).toBe(false);

  configSetValue(cfg, "fresh-conversation", "true");
  expect(cfg.experimentalFreshConversationPerTurn).toBe(true);

  expect(() => configSetValue(cfg, "idle-timeout", "-1")).toThrow("non-negative integer");
  expect(() => configSetValue(cfg, "port", "99999")).toThrow("between 1 and 65535");
  expect(() => configSetValue(cfg, "headless", "maybe")).toThrow("expects true or false");
  expect(() => configGetValue(cfg, "unknown-key")).toThrow("Unknown config key");
});

test("CLI per-command help, unconfigured status, config, and models work cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "codex-chatgpt-web-cli-ux-"));
  const prevHome = process.env.CODEX_CHATGPT_WEB_HOME;
  try {
    // Per-command help
    for (const [args, expected] of [
      [["help", "init"], "Interactive quick-start wizard"],
      [["start", "--help"], "Start the local Responses proxy daemon"],
      [["config", "--help"], "View or update runtime settings"],
      [["logs", "--help"], "Inspect the background daemon log file"],
      [["models", "--help"], "List the ChatGPT Web models"],
    ] as const) {
      const res = runCli([...args], home);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(expected);
    }

    // Unconfigured status suggests `init`
    const unconfigured = runCli(["status"], home);
    expect(unconfigured.status).toBe(1);
    expect(unconfigured.stdout).toContain("not configured");
    expect(unconfigured.stdout).toContain("codex-chatgpt-web init");

    // Save config and verify config / models commands
    process.env.CODEX_CHATGPT_WEB_HOME = home;
    const cfg = defaultConfig("browser-only");
    cfg.headed = false;
    cfg.lowMemoryMode = true;
    cfg.browserIdleTimeoutSec = 90;
    cfg.solAvailable = true;
    saveConfig(cfg);

    const cfgTable = runCli(["config"], home);
    expect(cfgTable.status).toBe(0);
    expect(cfgTable.stdout).toContain("headless");
    expect(cfgTable.stdout).toContain("90s");

    const cfgJson = runCli(["config", "--json"], home);
    expect(cfgJson.status).toBe(0);
    const parsedCfg = JSON.parse(cfgJson.stdout);
    expect(parsedCfg.controlToken).toBeUndefined();
    expect(parsedCfg.lowMemoryMode).toBe(true);

    const setRes = runCli(["config", "set", "idle-timeout", "60"], home);
    expect(setRes.status).toBe(0);
    expect(setRes.stdout).toContain("idle-timeout = 60s");

    const getRes = runCli(["config", "get", "idle-timeout"], home);
    expect(getRes.status).toBe(0);
    expect(getRes.stdout.trim()).toBe("60");

    const modelsRes = runCli(["models", "--json"], home);
    expect(modelsRes.status).toBe(0);
    const modelsJson = JSON.parse(modelsRes.stdout);
    expect(modelsJson.models.length).toBeGreaterThan(0);
    expect(modelsJson.models.some((m: { slug: string }) => m.slug.startsWith("chatgpt-web/"))).toBe(true);
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);

test("CLI start, status, logs, restart, and stop manage a real background daemon end-to-end", async () => {
  if (process.platform === "darwin") return; // macOS uses launchd if installed; tested separately
  const home = mkdtempSync(join(tmpdir(), "codex-chatgpt-web-daemon-e2e-"));
  const prevHome = process.env.CODEX_CHATGPT_WEB_HOME;
  try {
    process.env.CODEX_CHATGPT_WEB_HOME = home;
    const cfg = defaultConfig("browser-only");
    cfg.port = await freePort();
    cfg.headed = false;
    cfg.lowMemoryMode = true;
    cfg.browserIdleTimeoutSec = 120;
    cfg.runtimeCommand = [process.execPath, CLI_PATH];
    saveConfig(cfg);

    // 1. Start in background
    const started = runCli(["start"], home);
    expect(started.status).toBe(0);
    expect(started.stdout).toContain("started");
    expect(started.stdout).toContain(`127.0.0.1:${cfg.port}/v1`);
    expect(existsSync(daemonPidPath(home))).toBe(true);

    // 2. Starting again is idempotent
    const secondStart = runCli(["start"], home);
    expect(secondStart.status).toBe(0);
    expect(secondStart.stdout).toContain("already running");

    // 3. Status reports live running daemon + JSON details
    const statusJson = runCli(["status", "--json"], home);
    expect(statusJson.status).toBe(0);
    const parsed = JSON.parse(statusJson.stdout);
    expect(parsed.daemon.running).toBe(true);
    expect(parsed.daemon.pid).toBeGreaterThan(0);
    expect(parsed.settings.headless).toBe(true);
    expect(parsed.settings.lowMemoryMode).toBe(true);
    const firstPid = parsed.daemon.pid;

    // 4. Logs returns the real daemon startup output
    const logs = runCli(["logs", "-n", "20"], home);
    expect(logs.status).toBe(0);
    expect(logs.stdout).toContain(`listening on http://127.0.0.1:${cfg.port}/v1`);

    // 5. Restart swaps to a fresh PID
    const restarted = runCli(["restart"], home);
    expect(restarted.status).toBe(0);
    expect(restarted.stdout).toContain("restarted");
    const afterRestart = JSON.parse(runCli(["status", "--json"], home).stdout);
    expect(afterRestart.daemon.running).toBe(true);
    expect(afterRestart.daemon.pid).not.toBe(firstPid);

    // 6. Stop cleanly shuts down and removes PID file
    const stopped = runCli(["stop"], home);
    expect(stopped.status).toBe(0);
    expect(stopped.stdout).toContain("stopped");
    expect(existsSync(daemonPidPath(home))).toBe(false);

    // 7. Stopping again is clean
    const stoppedAgain = runCli(["stop"], home);
    expect(stoppedAgain.status).toBe(0);
    expect(stoppedAgain.stdout).toContain("already stopped");
  } finally {
    // Ensure daemon is never leaked on test failure
    runCli(["stop", "--force"], home);
    if (prevHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

test("bigger-context-models accepts all or a family list and rejects unknown families", () => {
  const cfg = defaultConfig("browser-only");
  expect(configGetValue(cfg, "bigger-context-models")).toBe("all");
  expect(configSetValue(cfg, "bigger-context-models", "GPT-5.6-Sol").updated).toBe("5.6");
  expect(cfg.experimentalBiggerContextFamilies).toEqual(["5.6"]);
  expect(configSetValue(cfg, "bigger-context-models", "5.6, 6.2").updated).toBe("5.6,6.2");
  expect(() => configSetValue(cfg, "bigger-context-models", "5.5")).toThrow("bigger-context-models");
  expect(cfg.experimentalBiggerContextFamilies).toEqual(["5.6", "6.2"]);
  configSetValue(cfg, "bigger-context-models", "all");
  expect(cfg.experimentalBiggerContextFamilies).toBeUndefined();
});
