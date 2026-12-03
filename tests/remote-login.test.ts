import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { browserLoginStateExists, loginVerificationMarkerPath } from "../src/browser-login";
import { installCodexIntegration } from "../src/codex-integration";
import { defaultConfig, loadConfig, saveConfig } from "../src/config";
import {
  importChatGptSession,
  isHeadlessEnvironment,
  parseImportedSessionInput,
  runRemoteWebLogin,
} from "../src/remote-login";

const CLI_PATH = resolve(import.meta.dir, "..", "src", "cli.ts");

function runCli(args: string[], env: Record<string, string | undefined>) {
  const merged: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1", ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete merged[key];
  }
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: merged,
    encoding: "utf8",
  });
}

test("isHeadlessEnvironment detects missing Linux display variables", () => {
  expect(isHeadlessEnvironment("linux", {})).toBe(true);
  expect(isHeadlessEnvironment("linux", { DISPLAY: ":0" })).toBe(false);
  expect(isHeadlessEnvironment("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
  expect(isHeadlessEnvironment("darwin", {})).toBe(false);
  expect(isHeadlessEnvironment("win32", {})).toBe(false);
});

test("parseImportedSessionInput supports storage-state, Cookie-Editor JSON, cURL, Cookie header, and bare token", () => {
  // 1. Playwright storage-state.json
  const fromState = parseImportedSessionInput(JSON.stringify({
    cookies: [
      { name: "__Secure-next-auth.session-token", value: "tok123", domain: ".chatgpt.com", path: "/", secure: true },
      { name: "unrelated", value: "skip", domain: ".example.com", path: "/" },
    ],
    origins: [{ origin: "https://chatgpt.com", localStorage: [] }],
  }));
  expect(fromState.cookies).toHaveLength(1);
  expect(fromState.cookies[0]!.name).toBe("__Secure-next-auth.session-token");

  // 2. Cookie-Editor JSON array
  const fromArray = parseImportedSessionInput(JSON.stringify([
    { name: "oai-did", value: "abc", domain: ".chatgpt.com", expirationDate: 1900000000.5, sameSite: "no_restriction" },
    { name: "other", value: "xyz", domain: ".google.com" },
  ]));
  expect(fromArray.cookies).toHaveLength(1);
  expect(fromArray.cookies[0]!.sameSite).toBe("None");
  expect(fromArray.cookies[0]!.secure).toBe(true);

  // 3. DevTools Copy as cURL
  const fromCurl = parseImportedSessionInput(
    `curl 'https://chatgpt.com/backend-api/me' -H 'accept: */*' -H 'cookie: __Secure-next-auth.session-token=jwtval; __Host-next-auth.csrf-token=csrfval; oai-did=did1'`,
  );
  expect(fromCurl.cookies.map(c => c.name)).toEqual([
    "__Secure-next-auth.session-token",
    "__Host-next-auth.csrf-token",
    "oai-did",
  ]);
  expect(fromCurl.cookies[1]!.domain).toBe("chatgpt.com");
  expect(fromCurl.cookies[1]!.secure).toBe(true);

  // 4. Raw Cookie header
  const fromHeader = parseImportedSessionInput("Cookie: __Secure-next-auth.session-token=abc; _puid=user-1");
  expect(fromHeader.cookies).toHaveLength(2);

  // 5. Bare session token
  const fromBare = parseImportedSessionInput("eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0.very-long-session-token-value");
  expect(fromBare.cookies).toHaveLength(1);
  expect(fromBare.cookies[0]!.name).toBe("__Secure-next-auth.session-token");

  expect(() => parseImportedSessionInput("")).toThrow("empty");
  expect(() => parseImportedSessionInput("not valid")).toThrow("Unrecognized");
});

test("importChatGptSession saves storage-state and verification marker in skipVerify mode", async () => {
  const home = mkdtempSync(join(tmpdir(), "cgw-import-session-"));
  const prevHome = process.env.CODEX_CHATGPT_WEB_HOME;
  try {
    process.env.CODEX_CHATGPT_WEB_HOME = home;
    const cfg = defaultConfig("browser-only");
    const result = await importChatGptSession(
      cfg,
      "Cookie: __Secure-next-auth.session-token=token-value; oai-did=did-value",
      { skipVerify: true, planTier: "pro" },
    );
    expect(result.solAvailable).toBe(true);
    expect(result.proAvailable).toBe(true);
    expect(browserLoginStateExists(cfg)).toBe(true);
    const marker = JSON.parse(readFileSync(loginVerificationMarkerPath(cfg.storageStatePath), "utf8"));
    expect(marker.authenticated).toBe(true);
    expect(marker.proAvailable).toBe(true);
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("runRemoteWebLogin enforces token auth and completes login via /api/import", async () => {
  const home = mkdtempSync(join(tmpdir(), "cgw-web-login-"));
  const prevHome = process.env.CODEX_CHATGPT_WEB_HOME;
  let capturedUrl = "";
  const originalWrite = process.stdout.write.bind(process.stdout);
  try {
    process.env.CODEX_CHATGPT_WEB_HOME = home;
    const cfg = defaultConfig("browser-only");

    process.stdout.write = ((chunk: string | Uint8Array) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(text);
      if (match) capturedUrl = match[0];
      return true;
    }) as typeof process.stdout.write;

    const loginPromise = runRemoteWebLogin(cfg, { host: "127.0.0.1", port: 0, timeoutMs: 15_000 });
    while (!capturedUrl) await new Promise(r => setTimeout(r, 25));
    process.stdout.write = originalWrite;

    const parsedUrl = new URL(capturedUrl);
    const token = parsedUrl.searchParams.get("token")!;

    // Unauthorized request must be rejected with 401
    const unauth = await fetch(`${parsedUrl.origin}/`);
    expect(unauth.status).toBe(401);

    // Authorized HTML portal loads
    const pageRes = await fetch(capturedUrl);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("Headless Remote Login");

    // Import via API completes login cleanly
    const importRes = await fetch(`${parsedUrl.origin}/api/import`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-login-token": token },
      body: JSON.stringify({
        raw: "Cookie: __Secure-next-auth.session-token=remote-token; oai-did=did1",
        skipVerify: true,
        planTier: "plus",
      }),
    });
    expect(importRes.status).toBe(200);
    const result = await loginPromise;
    expect(result.solAvailable).toBe(true);
    expect(browserLoginStateExists(cfg)).toBe(true);
  } finally {
    process.stdout.write = originalWrite;
    if (prevHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("headless CLI init migrates launcher config + mismatched CODEX_HOME journal and supports login --import/--export", () => {
  const root = mkdtempSync(join(tmpdir(), "cgw-headless-migrate-"));
  const appHome = join(root, "app");
  const oldCodexHome = join(root, "old-codex");
  const newCodexHome = join(root, "new-codex");
  const fakeChrome = join(root, "chrome");
  mkdirSync(oldCodexHome, { recursive: true });
  mkdirSync(newCodexHome, { recursive: true });
  writeFileSync(fakeChrome, "#!/bin/sh\nexit 0\n");

  const prevAppHome = process.env.CODEX_CHATGPT_WEB_HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    // Seed an existing desktop launcher config + journal targeting oldCodexHome
    process.env.CODEX_CHATGPT_WEB_HOME = appHome;
    process.env.CODEX_HOME = oldCodexHome;
    const launcherCfg = defaultConfig("browser-only");
    launcherCfg.browserHost = "launcher";
    launcherCfg.browserHostDescriptorPath = join(appHome, "runtime", "launcher-browser.json");
    saveConfig(launcherCfg);
    installCodexIntegration(launcherCfg);

    // Run `init` on a headless box (no DISPLAY) with active CODEX_HOME = newCodexHome
    const initRes = runCli([
      "init",
      "--browser-only",
      "--chrome", fakeChrome,
      "--switch-codex-home",
      "--no-start",
      "--yes",
    ], {
      CODEX_CHATGPT_WEB_HOME: appHome,
      CODEX_HOME: newCodexHome,
      DISPLAY: undefined,
      WAYLAND_DISPLAY: undefined,
    });
    expect(initRes.status).toBe(0);
    expect(initRes.stdout).toContain("Migrated Codex integration");
    expect(initRes.stdout).toContain("login --web");

    // Config switched cleanly from launcher to headless managed-chrome
    const migrated = loadConfig();
    expect(migrated.browserHost).toBe("managed-chrome");
    expect(migrated.headed).toBe(false);
    expect(migrated.lowMemoryMode).toBe(true);

    // Import cookies via CLI and export them back out
    const cookieFile = join(root, "cookies.txt");
    writeFileSync(cookieFile, "Cookie: __Secure-next-auth.session-token=cli-token-123; oai-did=cli-did\n");
    const importRes = runCli([
      "login", "--import", cookieFile, "--skip-verify", "--plan", "pro",
    ], {
      CODEX_CHATGPT_WEB_HOME: appHome,
      CODEX_HOME: newCodexHome,
      DISPLAY: undefined,
      WAYLAND_DISPLAY: undefined,
    });
    expect(importRes.status).toBe(0);
    expect(importRes.stdout).toContain("signed in");
    expect(loadConfig().proAvailable).toBe(true);

    const exportedPath = join(root, "exported-state.json");
    const exportRes = runCli(["login", "--export", exportedPath], {
      CODEX_CHATGPT_WEB_HOME: appHome,
      CODEX_HOME: newCodexHome,
    });
    expect(exportRes.status).toBe(0);
    expect(existsSync(exportedPath)).toBe(true);
    const exported = JSON.parse(readFileSync(exportedPath, "utf8"));
    expect(exported.cookies.some((c: { name: string }) => c.name === "__Secure-next-auth.session-token")).toBe(true);

    // Orphaned journal (deleted config.toml) is cleared automatically by init
    rmSync(join(newCodexHome, "config.toml"), { force: true });
    const recoveredInit = runCli([
      "init", "--browser-only", "--chrome", fakeChrome, "--no-start", "--yes",
    ], {
      CODEX_CHATGPT_WEB_HOME: appHome,
      CODEX_HOME: newCodexHome,
      DISPLAY: undefined,
      WAYLAND_DISPLAY: undefined,
    });
    expect(recoveredInit.status).toBe(0);
    expect(recoveredInit.stdout).toContain("Cleared stale Codex journal");
    expect(existsSync(join(newCodexHome, "config.toml"))).toBe(true);
  } finally {
    if (prevAppHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME;
    else process.env.CODEX_CHATGPT_WEB_HOME = prevAppHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
