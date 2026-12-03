import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ChatGptBrowserWorker,
  managedChromeLaunchArgs,
  resolveBrowserConfig,
  resolveManagedBrowserIdleTimeoutSec,
} from "../src/adapters/chatgpt-web/browser-worker";
import {
  defaultConfig,
  loadConfig,
  providerConfig,
  saveConfig,
} from "../src/config";
import type { CodexProviderConfig } from "../src/types";

const CLI_PATH = resolve(import.meta.dir, "..", "src", "cli.ts");

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: {
      ...process.env,
      CODEX_CHATGPT_WEB_HOME: home,
      CODEX_HOME: join(home, "codex"),
    },
    encoding: "utf8",
  });
}

function baseProvider(overrides: Partial<NonNullable<CodexProviderConfig["chatgptWeb"]>> = {}): CodexProviderConfig {
  return {
    adapter: "chatgpt-web",
    baseUrl: "https://chatgpt.com",
    models: ["gpt-5.6-sol"],
    liveModels: false,
    defaultModel: "gpt-5.6-sol",
    contextWindow: 120_000,
    noReasoningModels: [],
    chatgptWeb: {
      browserHost: "managed-chrome",
      ...overrides,
    },
  };
}

test("managedChromeLaunchArgs stays empty in standard mode and adds low-memory + headless flags", () => {
  expect(managedChromeLaunchArgs(false, true)).toEqual([]);
  expect(managedChromeLaunchArgs(false, false)).toEqual([]);

  const headedLowMem = managedChromeLaunchArgs(true, true);
  expect(headedLowMem).toContain("--renderer-process-limit=1");
  expect(headedLowMem).toContain("--disable-extensions");
  expect(headedLowMem).toContain("--disable-dev-shm-usage");
  expect(headedLowMem).not.toContain("--disable-gpu");

  const headlessLowMem = managedChromeLaunchArgs(true, false);
  expect(headlessLowMem).toContain("--renderer-process-limit=1");
  expect(headlessLowMem).toContain("--disable-gpu");
});

test("resolveBrowserConfig resolves headless, lowMemoryMode, idle timeout, and env overrides", () => {
  const defaults = resolveBrowserConfig(baseProvider(), {});
  expect(defaults.headed).toBe(true);
  expect(defaults.lowMemoryMode).toBe(false);
  expect(defaults.browserIdleTimeoutSec).toBe(0);

  const lowMemDefault = resolveBrowserConfig(baseProvider({ headed: false, lowMemoryMode: true }), {});
  expect(lowMemDefault.headed).toBe(false);
  expect(lowMemDefault.lowMemoryMode).toBe(true);
  expect(lowMemDefault.browserIdleTimeoutSec).toBe(120);

  const lowMemNoIdle = resolveBrowserConfig(
    baseProvider({ headed: false, lowMemoryMode: true, browserIdleTimeoutSec: 0 }),
    {},
  );
  expect(lowMemNoIdle.browserIdleTimeoutSec).toBe(0);

  const envOverridden = resolveBrowserConfig(baseProvider({ headed: true, lowMemoryMode: false }), {
    CODEX_CHATGPT_WEB_HEADLESS: "1",
    CODEX_CHATGPT_WEB_LOW_MEMORY: "true",
    CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC: "45",
  });
  expect(envOverridden.headed).toBe(false);
  expect(envOverridden.lowMemoryMode).toBe(true);
  expect(envOverridden.browserIdleTimeoutSec).toBe(45);

  expect(() => resolveBrowserConfig(baseProvider(), { CODEX_CHATGPT_WEB_HEADLESS: "maybe" }))
    .toThrow("CODEX_CHATGPT_WEB_HEADLESS");
  expect(() => resolveManagedBrowserIdleTimeoutSec(undefined, false, {
    CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC: "-10",
  })).toThrow("CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC");
  expect(() => resolveManagedBrowserIdleTimeoutSec(-1, false, {}))
    .toThrow("browserIdleTimeoutSec");
});

test("config save/load/providerConfig persists headless and low-memory settings", () => {
  const home = mkdtempSync(join(tmpdir(), "codex-chatgpt-web-lowmem-cfg-"));
  const previousHome = process.env.CODEX_CHATGPT_WEB_HOME;
  try {
    process.env.CODEX_CHATGPT_WEB_HOME = home;
    const cfg = defaultConfig("browser-only");
    cfg.headed = false;
    cfg.lowMemoryMode = true;
    cfg.browserIdleTimeoutSec = 90;
    cfg.composerPredictionsEnabled = false;
    cfg.experimentalFreshConversationPerTurn = true;
    saveConfig(cfg);

    const loaded = loadConfig();
    expect(loaded.headed).toBe(false);
    expect(loaded.lowMemoryMode).toBe(true);
    expect(loaded.browserIdleTimeoutSec).toBe(90);

    const provider = providerConfig(loaded);
    expect(provider.chatgptWeb?.headed).toBe(false);
    expect(provider.chatgptWeb?.lowMemoryMode).toBe(true);
    expect(provider.chatgptWeb?.browserIdleTimeoutSec).toBe(90);

    const configPath = join(home, "config.json");
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    raw.browserIdleTimeoutSec = -5;
    writeFileSync(configPath, JSON.stringify(raw));
    expect(() => loadConfig()).toThrow("Invalid browserIdleTimeoutSec");
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI setup validates headless, low-memory, and browser-idle-timeout flags", () => {
  const home = mkdtempSync(join(tmpdir(), "codex-chatgpt-web-lowmem-cli-"));
  try {
    const help = runCli(["--help"], home);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--headless");
    expect(help.stdout).toContain("--low-memory");
    expect(help.stdout).toContain("--browser-idle-timeout-sec");

    const conflictingHeaded = runCli([
      "setup", "--browser-only", "--headless", "--headed", "--acknowledge-unofficial", "--preflight-only",
    ], home);
    expect(conflictingHeaded.status).not.toBe(0);
    expect(conflictingHeaded.stderr).toContain("Choose --headless or --headed");

    const conflictingMemory = runCli([
      "setup", "--browser-only", "--low-memory", "--standard-memory", "--acknowledge-unofficial", "--preflight-only",
    ], home);
    expect(conflictingMemory.status).not.toBe(0);
    expect(conflictingMemory.stderr).toContain("Choose --low-memory or --standard-memory");

    const invalidIdle = runCli([
      "setup", "--browser-only", "--browser-idle-timeout-sec", "abc", "--acknowledge-unofficial", "--preflight-only",
    ], home);
    expect(invalidIdle.status).not.toBe(0);
    expect(invalidIdle.stderr).toContain("--browser-idle-timeout-sec must be a non-negative integer");

    const manualHeadless = runCli([
      "setup", "--full", "--zero-risk-browser-interaction", "--headless", "--acknowledge-unofficial", "--preflight-only",
    ], home);
    expect(manualHeadless.status).not.toBe(0);
    expect(manualHeadless.stderr).toContain("Headless mode is unavailable with Zero Risk");

    const validPreflight = runCli([
      "setup", "--browser-only", "--headless", "--low-memory", "--browser-idle-timeout-sec", "60",
      "--acknowledge-unofficial", "--preflight-only",
    ], home);
    expect(validPreflight.status).toBe(0);
    expect(validPreflight.stdout).toContain("Setup preflight complete.");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("ChatGptBrowserWorker closes idle managed browser after timeout and cancels close when new work starts", async () => {
  const provider = baseProvider({
    headed: false,
    lowMemoryMode: true,
    browserIdleTimeoutSec: 1,
    chromeExecutablePath: `/tmp/nonexistent-idle-test-${Date.now()}`,
  });
  const worker = ChatGptBrowserWorker.forProvider(provider);
  let closeCalls = 0;
  const fakeBrowser = {
    close: async () => { closeCalls += 1; },
    once: () => {},
  };

  // Inject fake open browser state to test idle timer deterministically without requiring Chrome.
  (worker as unknown as { browser?: unknown }).browser = fakeBrowser;
  expect(worker.hasOpenManagedBrowser()).toBe(true);

  // Schedule idle close and verify cancelling prevents premature shutdown.
  (worker as unknown as { scheduleManagedBrowserIdleClose: () => void }).scheduleManagedBrowserIdleClose();
  (worker as unknown as { cancelManagedBrowserIdleClose: () => void }).cancelManagedBrowserIdleClose();
  await new Promise(resolveWait => setTimeout(resolveWait, 150));
  expect(closeCalls).toBe(0);
  expect(worker.hasOpenManagedBrowser()).toBe(true);

  // Re-arm and let the 1-second idle timeout fire.
  (worker as unknown as { scheduleManagedBrowserIdleClose: () => void }).scheduleManagedBrowserIdleClose();
  await new Promise(resolveWait => setTimeout(resolveWait, 1200));
  expect(closeCalls).toBe(1);
  expect(worker.hasOpenManagedBrowser()).toBe(false);

  await worker.close();
});
