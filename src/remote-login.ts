import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname, networkInterfaces, userInfo } from "node:os";
import { stdin, stdout } from "node:process";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  assertAuthenticatedChatGptPage,
  assertNewChatPage,
  CHATGPT_NEW_CHAT_URL,
  detectChatGptAccountCapabilities,
} from "./chatgpt-session";
import { CHATGPT_COMPOSER_SELECTOR } from "./chatgpt-ui/composer";
import type { BrowserLoginResult, BrowserLoginStorageState } from "./browser-login";
import { inspectStoredState, writeVerificationMarker } from "./browser-login";
import type { AppConfig } from "./config";
import { atomicWriteFile } from "./config";

export type LoginPlanTier = "luna" | "plus" | "pro";

export function isHeadlessEnvironment(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "linux") return false;
  return !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
}

type PlaywrightCookie = BrowserLoginStorageState["cookies"][number];

const ALLOWED_COOKIE_DOMAINS = ["chatgpt.com", "openai.com"] as const;

function isAllowedCookieDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase().replace(/^\./, "");
  return ALLOWED_COOKIE_DOMAINS.some(root => normalized === root || normalized.endsWith(`.${root}`));
}

function normalizeSameSite(value: unknown): PlaywrightCookie["sameSite"] {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "strict") return "Strict";
  if (normalized === "none" || normalized === "no_restriction") return "None";
  return "Lax";
}

function cookieFromNameValue(name: string, value: string): PlaywrightCookie {
  const hostOnly = name.startsWith("__Host-");
  const secure = hostOnly || name.startsWith("__Secure-");
  return {
    name,
    value,
    domain: hostOnly ? "chatgpt.com" : ".chatgpt.com",
    path: "/",
    expires: -1,
    httpOnly: secure,
    secure,
    sameSite: "Lax",
  };
}

function normalizeCookieObject(raw: Record<string, unknown>): PlaywrightCookie | undefined {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const value = typeof raw.value === "string" ? raw.value : "";
  if (!name || !value) return undefined;
  const domainRaw = typeof raw.domain === "string" && raw.domain.trim()
    ? raw.domain.trim()
    : (name.startsWith("__Host-") ? "chatgpt.com" : ".chatgpt.com");
  if (!isAllowedCookieDomain(domainRaw)) return undefined;
  const expiresRaw = typeof raw.expires === "number"
    ? raw.expires
    : typeof raw.expirationDate === "number"
      ? raw.expirationDate
      : -1;
  const secure = typeof raw.secure === "boolean"
    ? raw.secure
    : (name.startsWith("__Secure-") || name.startsWith("__Host-"));
  const sameSite = normalizeSameSite(raw.sameSite);
  return {
    name,
    value,
    domain: name.startsWith("__Host-") ? "chatgpt.com" : domainRaw,
    path: typeof raw.path === "string" && raw.path.startsWith("/") ? raw.path : "/",
    expires: Number.isFinite(expiresRaw) ? expiresRaw : -1,
    httpOnly: typeof raw.httpOnly === "boolean" ? raw.httpOnly : secure,
    secure: sameSite === "None" ? true : secure,
    sameSite,
  };
}

function extractCookieHeaderFromCurl(input: string): string | undefined {
  // Match `-H 'cookie: ...'`, `-H "Cookie: ..."`, or `-b '...'` / `--cookie '...'`
  const headerMatch = /(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/gi;
  for (const match of input.matchAll(headerMatch)) {
    const header = (match[1] ?? match[2] ?? "").trim();
    const colon = header.indexOf(":");
    if (colon > 0 && header.slice(0, colon).trim().toLowerCase() === "cookie") {
      const value = header.slice(colon + 1).trim();
      if (value) return value;
    }
  }
  const bMatch = /(?:^|\s)(?:-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/i.exec(input);
  if (bMatch) {
    const value = (bMatch[1] ?? bMatch[2] ?? "").trim();
    if (value) return value;
  }
  return undefined;
}

function parseCookieHeader(header: string): PlaywrightCookie[] {
  const cleaned = header
    .trim()
    .replace(/^cookie\s*:\s*/i, "")
    .replace(/^['"]|['"]$/g, "")
    .trim();
  const cookies: PlaywrightCookie[] = [];
  const seen = new Set<string>();
  for (const part of cleaned.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!name || !value || seen.has(name)) continue;
    seen.add(name);
    cookies.push(cookieFromNameValue(name, value));
  }
  return cookies;
}

/**
 * Accepts any of:
 *  1. Playwright `storage-state.json` (`{ cookies: [...], origins?: [...] }`)
 *  2. Cookie-Editor / EditThisCookie JSON array (`[{ name, value, domain, ... }]`)
 *  3. DevTools "Copy as cURL" command containing `-H 'cookie: ...'` or `-b '...'`
 *  4. Raw HTTP `Cookie: a=1; b=2` header string
 *  5. Bare `__Secure-next-auth.session-token` value
 */
export function parseImportedSessionInput(raw: string): BrowserLoginStorageState {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Session input is empty. Paste cookies, a cURL command, or a storage-state.json file.");
  }

  // 1 & 2: JSON (storage-state or cookie array)
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid JSON session input: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (Array.isArray(parsed)) {
      const cookies = parsed
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
        .map(normalizeCookieObject)
        .filter((cookie): cookie is PlaywrightCookie => Boolean(cookie));
      if (cookies.length === 0) {
        throw new Error("No chatgpt.com or openai.com cookies were found in the JSON array.");
      }
      return { cookies, origins: [] };
    }
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (!Array.isArray(record.cookies)) {
        throw new Error("JSON object must contain a `cookies` array (Playwright storage-state format).");
      }
      const cookies = record.cookies
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
        .map(normalizeCookieObject)
        .filter((cookie): cookie is PlaywrightCookie => Boolean(cookie));
      if (cookies.length === 0) {
        throw new Error("No chatgpt.com or openai.com cookies were found in storage-state JSON.");
      }
      const origins = Array.isArray(record.origins)
        ? (record.origins as BrowserLoginStorageState["origins"]).filter(origin => {
            try {
              const host = new URL(origin.origin).hostname;
              return isAllowedCookieDomain(host);
            } catch {
              return false;
            }
          })
        : [];
      return { cookies, origins };
    }
  }

  // 3: DevTools Copy as cURL
  if (/^\s*curl\b/i.test(trimmed)) {
    const extracted = extractCookieHeaderFromCurl(trimmed);
    if (!extracted) {
      throw new Error("Could not find a Cookie header (`-H 'cookie: ...'` or `-b '...'`) in the cURL command.");
    }
    const cookies = parseCookieHeader(extracted);
    if (cookies.length === 0) {
      throw new Error("The Cookie header in the cURL command contained no valid cookies.");
    }
    return { cookies, origins: [] };
  }

  // 4: Raw Cookie header (`name=value; ...`)
  if (trimmed.includes("=")) {
    const cookies = parseCookieHeader(trimmed);
    if (cookies.length > 0) return { cookies, origins: [] };
  }

  // 5: Bare session token value
  if (!/\s/.test(trimmed) && trimmed.length >= 20) {
    return {
      cookies: [cookieFromNameValue("__Secure-next-auth.session-token", trimmed)],
      origins: [],
    };
  }

  throw new Error(
    "Unrecognized session format. Provide a Playwright storage-state.json, a Cookie-Editor JSON array, "
    + "a DevTools `Copy as cURL`, or a raw `Cookie:` header.",
  );
}

export function capabilitiesForPlanTier(tier: LoginPlanTier): {
  solAvailable: boolean;
  extraHighAvailable: boolean;
  proAvailable: boolean;
} {
  if (tier === "luna") return { solAvailable: false, extraHighAvailable: false, proAvailable: false };
  if (tier === "pro") return { solAvailable: true, extraHighAvailable: true, proAvailable: true };
  return { solAvailable: true, extraHighAvailable: false, proAvailable: false };
}

export async function importChatGptSession(
  config: AppConfig,
  rawInput: string,
  options: { skipVerify?: boolean; planTier?: LoginPlanTier } = {},
): Promise<BrowserLoginResult> {
  const state = parseImportedSessionInput(rawInput);

  if (options.skipVerify) {
    const caps = capabilitiesForPlanTier(options.planTier ?? "plus");
    atomicWriteFile(config.storageStatePath, `${JSON.stringify(state)}\n`);
    writeVerificationMarker(config.storageStatePath, caps);
    return {
      storageStatePath: config.storageStatePath,
      accountSurfaceUrl: CHATGPT_NEW_CHAT_URL,
      ...caps,
    };
  }

  const inspected = await inspectStoredState(config, state, { headless: true });
  atomicWriteFile(config.storageStatePath, `${JSON.stringify(state)}\n`);
  writeVerificationMarker(config.storageStatePath, inspected);
  return {
    storageStatePath: config.storageStatePath,
    accountSurfaceUrl: inspected.url,
    solAvailable: inspected.solAvailable,
    extraHighAvailable: inspected.extraHighAvailable === true,
    proAvailable: inspected.proAvailable,
  };
}

export async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function firstLanIpv4(): string | undefined {
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return undefined;
}

function tokenMatches(supplied: string | null | undefined, expected: string): boolean {
  if (!supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readRequestJson(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.byteLength;
    if (bytes > maxBytes) throw new Error("Request body is too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function portalHtml(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>codex-chatgpt-web — Remote Login</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --card: #171a21; --border: #2a2f3a; --text: #e6e9ef; --muted: #9aa3b2; --accent: #3b82f6; --ok: #22c55e; --err: #ef4444; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
  .wrap { max-width: 1020px; margin: 0 auto; }
  h1 { font-size: 20px; margin: 0 0 6px; }
  .sub { color: var(--muted); font-size: 14px; margin-bottom: 18px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 16px; }
  .tab { padding: 9px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--text); cursor: pointer; font-weight: 600; }
  .tab.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  .panel { display: none; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
  .panel.active { display: block; }
  textarea { width: 100%; min-height: 150px; background: #0c0e12; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: ui-monospace, monospace; font-size: 12px; }
  .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
  button.primary { background: var(--accent); color: #fff; border: 0; padding: 9px 16px; border-radius: 8px; font-weight: 600; cursor: pointer; }
  button.secondary { background: #232834; color: var(--text); border: 1px solid var(--border); padding: 8px 13px; border-radius: 8px; cursor: pointer; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  select, input[type="text"] { background: #0c0e12; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; }
  .status { margin-top: 14px; padding: 12px; border-radius: 8px; font-size: 14px; display: none; white-space: pre-wrap; }
  .status.ok { display: block; background: rgba(34,197,94,0.12); border: 1px solid var(--ok); color: #86efac; }
  .status.err { display: block; background: rgba(239,68,68,0.12); border: 1px solid var(--err); color: #fca5a5; }
  .status.info { display: block; background: rgba(59,130,246,0.12); border: 1px solid var(--accent); color: #93c5fd; }
  .screen-wrap { margin-top: 12px; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: #000; position: relative; }
  #screen { display: block; width: 100%; height: auto; cursor: crosshair; }
  ol { color: var(--muted); font-size: 14px; line-height: 1.6; padding-left: 20px; }
  code { background: #0c0e12; padding: 2px 5px; border-radius: 4px; color: #cbd5e1; }
</style>
</head>
<body>
<div class="wrap">
  <h1>codex-chatgpt-web — Headless Remote Login</h1>
  <div class="sub">Sign in on a headless machine using another device's browser. This portal closes automatically as soon as your session is saved.</div>

  <div class="tabs">
    <button class="tab active" data-tab="import">1. Import Cookies / cURL (Recommended)</button>
    <button class="tab" data-tab="live">2. Live Remote Browser</button>
  </div>

  <div id="panel-import" class="panel active">
    <ol>
      <li>Open <code>https://chatgpt.com</code> in your normal browser and sign in (works with Google, Apple, Passkey, SSO).</li>
      <li>Open DevTools → <b>Network</b> tab, click any request to <code>chatgpt.com</code>, right-click → <b>Copy as cURL</b> (or copy the <code>Cookie</code> header / Cookie-Editor JSON / upload <code>storage-state.json</code>).</li>
      <li>Paste it below and click <b>Import &amp; Verify</b>.</li>
    </ol>
    <textarea id="session-input" placeholder="Paste DevTools 'Copy as cURL', raw Cookie header, Cookie-Editor JSON, or Playwright storage-state.json..."></textarea>
    <div class="row">
      <input type="file" id="file-input" accept=".json,.txt" />
      <label><input type="checkbox" id="skip-verify" /> Skip headless browser check</label>
      <select id="plan-tier" disabled>
        <option value="plus">Plus / Sol (default)</option>
        <option value="pro">Pro</option>
        <option value="luna">Free / Luna</option>
      </select>
      <button id="import-btn" class="primary">Import &amp; Verify</button>
    </div>
    <div id="import-status" class="status"></div>
  </div>

  <div id="panel-live" class="panel">
    <div class="row" style="margin-top:0">
      <button id="launch-live" class="primary">Launch Remote Browser</button>
      <button id="check-live" class="secondary" disabled>Check &amp; Save Session</button>
      <input type="text" id="type-box" placeholder="Type text and press Enter to send to page..." style="flex:1;min-width:220px" disabled />
      <button id="key-enter" class="secondary" disabled>Enter</button>
      <button id="key-bs" class="secondary" disabled>Backspace</button>
      <button id="key-tab" class="secondary" disabled>Tab</button>
    </div>
    <div id="live-status" class="status"></div>
    <div class="screen-wrap">
      <img id="screen" alt="Remote browser viewport will appear here" />
    </div>
  </div>
</div>

<script>
const TOKEN = ${safeToken};
const headers = { "content-type": "application/json", "x-login-token": TOKEN };

document.querySelectorAll(".tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("panel-" + btn.dataset.tab).classList.add("active");
  });
});

const skipBox = document.getElementById("skip-verify");
const planSelect = document.getElementById("plan-tier");
skipBox.addEventListener("change", () => { planSelect.disabled = !skipBox.checked; });

document.getElementById("file-input").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (file) document.getElementById("session-input").value = await file.text();
});

function setStatus(id, kind, msg) {
  const el = document.getElementById(id);
  el.className = "status " + kind;
  el.textContent = msg;
}

document.getElementById("import-btn").addEventListener("click", async () => {
  const raw = document.getElementById("session-input").value;
  setStatus("import-status", "info", "Importing and verifying session...");
  try {
    const res = await fetch("/api/import", {
      method: "POST",
      headers,
      body: JSON.stringify({ raw, skipVerify: skipBox.checked, planTier: planSelect.value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    setStatus("import-status", "ok", "Signed in and saved! You can close this tab and return to your terminal.");
  } catch (err) {
    setStatus("import-status", "err", String(err.message || err));
  }
});

let liveActive = false;
let pollTimer = null;
const screen = document.getElementById("screen");
const typeBox = document.getElementById("type-box");

async function refreshFrame() {
  if (!liveActive) return;
  try {
    const res = await fetch("/api/live/frame?t=" + Date.now(), { headers: { "x-login-token": TOKEN } });
    if (res.status === 200) {
      const done = res.headers.get("x-login-complete") === "1";
      const blob = await res.blob();
      const prev = screen.dataset.blobUrl;
      const next = URL.createObjectURL(blob);
      screen.src = next;
      screen.dataset.blobUrl = next;
      if (prev) URL.revokeObjectURL(prev);
      if (done) {
        liveActive = false;
        clearInterval(pollTimer);
        setStatus("live-status", "ok", "ChatGPT login captured and saved! You can close this tab.");
      }
    }
  } catch {}
}

document.getElementById("launch-live").addEventListener("click", async () => {
  setStatus("live-status", "info", "Launching headless Chromium on server...");
  try {
    const res = await fetch("/api/live/start", { method: "POST", headers, body: "{}" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    liveActive = true;
    document.getElementById("check-live").disabled = false;
    typeBox.disabled = false;
    document.getElementById("key-enter").disabled = false;
    document.getElementById("key-bs").disabled = false;
    document.getElementById("key-tab").disabled = false;
    setStatus("live-status", "info", "Click directly on the page below to sign in to ChatGPT. Use the input box to type.");
    await refreshFrame();
    clearInterval(pollTimer);
    pollTimer = setInterval(refreshFrame, 600);
  } catch (err) {
    setStatus("live-status", "err", String(err.message || err));
  }
});

screen.addEventListener("click", async (e) => {
  if (!liveActive) return;
  const rect = screen.getBoundingClientRect();
  const x = Math.round(((e.clientX - rect.left) / rect.width) * 1280);
  const y = Math.round(((e.clientY - rect.top) / rect.height) * 800);
  await fetch("/api/live/click", { method: "POST", headers, body: JSON.stringify({ x, y }) });
  setTimeout(refreshFrame, 250);
});

screen.addEventListener("wheel", async (e) => {
  if (!liveActive) return;
  e.preventDefault();
  await fetch("/api/live/scroll", { method: "POST", headers, body: JSON.stringify({ deltaY: e.deltaY }) });
  setTimeout(refreshFrame, 200);
}, { passive: false });

typeBox.addEventListener("keydown", async (e) => {
  if (e.key === "Enter" && liveActive) {
    e.preventDefault();
    const text = typeBox.value;
    typeBox.value = "";
    if (text) await fetch("/api/live/type", { method: "POST", headers, body: JSON.stringify({ text }) });
    else await fetch("/api/live/key", { method: "POST", headers, body: JSON.stringify({ key: "Enter" }) });
    setTimeout(refreshFrame, 250);
  }
});

for (const [id, key] of [["key-enter", "Enter"], ["key-bs", "Backspace"], ["key-tab", "Tab"]]) {
  document.getElementById(id).addEventListener("click", async () => {
    if (!liveActive) return;
    await fetch("/api/live/key", { method: "POST", headers, body: JSON.stringify({ key }) });
    setTimeout(refreshFrame, 250);
  });
}

document.getElementById("check-live").addEventListener("click", async () => {
  setStatus("live-status", "info", "Verifying ChatGPT session and reading account capabilities...");
  try {
    const res = await fetch("/api/live/save", { method: "POST", headers, body: "{}" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    liveActive = false;
    clearInterval(pollTimer);
    setStatus("live-status", "ok", "Signed in and saved! You can close this tab and return to your terminal.");
  } catch (err) {
    setStatus("live-status", "err", String(err.message || err));
  }
});
</script>
</body>
</html>`;
}

export async function runRemoteWebLogin(
  config: AppConfig,
  options: { host?: string; port?: number; timeoutMs?: number } = {},
): Promise<BrowserLoginResult> {
  const host = options.host?.trim() || "127.0.0.1";
  const requestedPort = options.port ?? 17842;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const token = randomBytes(24).toString("base64url");

  let liveBrowser: Browser | undefined;
  let liveContext: BrowserContext | undefined;
  let livePage: Page | undefined;
  let completedResult: BrowserLoginResult | undefined;

  let resolveLogin!: (result: BrowserLoginResult) => void;
  let rejectLogin!: (error: Error) => void;
  const completion = new Promise<BrowserLoginResult>((resolve, reject) => {
    resolveLogin = resolve;
    rejectLogin = reject;
  });

  async function saveLivePageSession(): Promise<BrowserLoginResult> {
    if (!liveContext || !livePage || livePage.isClosed()) {
      throw new Error("Remote browser is not running");
    }
    await assertAuthenticatedChatGptPage(livePage);
    await assertNewChatPage(livePage);
    const caps = await detectChatGptAccountCapabilities(livePage);
    const state = await liveContext.storageState();
    atomicWriteFile(config.storageStatePath, `${JSON.stringify(state)}\n`);
    writeVerificationMarker(config.storageStatePath, caps);
    return {
      storageStatePath: config.storageStatePath,
      accountSurfaceUrl: livePage.url(),
      solAvailable: caps.solAvailable,
      extraHighAvailable: caps.extraHighAvailable === true,
      proAvailable: caps.proAvailable,
    };
  }

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host || "127.0.0.1"}`);
      const suppliedToken = req.headers["x-login-token"]?.toString() ?? reqUrl.searchParams.get("token");
      if (!tokenMatches(suppliedToken, token)) {
        sendJson(res, 401, { error: "Missing or invalid login portal token" });
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(portalHtml(token));
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/import") {
        const body = await readRequestJson(req);
        const raw = typeof body.raw === "string" ? body.raw : "";
        const skipVerify = body.skipVerify === true;
        const planTier = (body.planTier === "luna" || body.planTier === "pro" || body.planTier === "plus")
          ? body.planTier
          : "plus";
        const result = await importChatGptSession(config, raw, { skipVerify, planTier });
        completedResult = result;
        sendJson(res, 200, { ok: true, result });
        setTimeout(() => resolveLogin(result), 250);
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/live/start") {
        if (!existsSync(config.chromeExecutablePath)) {
          throw new Error(`Chrome executable not found: ${config.chromeExecutablePath}`);
        }
        if (!liveBrowser) {
          liveBrowser = await chromium.launch({
            executablePath: config.chromeExecutablePath,
            headless: true,
            args: ["--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage"],
          });
          liveContext = await liveBrowser.newContext({ viewport: { width: 1280, height: 800 } });
          livePage = await liveContext.newPage();
          await livePage.goto(CHATGPT_NEW_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
        }
        sendJson(res, 200, { ok: true, url: livePage?.url() });
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/api/live/frame") {
        if (!livePage || livePage.isClosed()) {
          sendJson(res, 404, { error: "Remote browser is not active" });
          return;
        }
        const jpg = await livePage.screenshot({ type: "jpeg", quality: 70 });
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "cache-control": "no-store",
          "x-login-complete": completedResult ? "1" : "0",
        });
        res.end(jpg);
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/live/click") {
        if (!livePage || livePage.isClosed()) throw new Error("Remote browser is not active");
        const body = await readRequestJson(req);
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid click coordinates");
        await livePage.mouse.click(x, y);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/live/scroll") {
        if (!livePage || livePage.isClosed()) throw new Error("Remote browser is not active");
        const body = await readRequestJson(req);
        const deltaY = Number(body.deltaY);
        await livePage.mouse.wheel(0, Number.isFinite(deltaY) ? deltaY : 200);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/live/type") {
        if (!livePage || livePage.isClosed()) throw new Error("Remote browser is not active");
        const body = await readRequestJson(req);
        if (typeof body.text === "string" && body.text.length > 0) {
          await livePage.keyboard.type(body.text);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/live/key") {
        if (!livePage || livePage.isClosed()) throw new Error("Remote browser is not active");
        const body = await readRequestJson(req);
        const allowedKeys = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowDown", "ArrowUp"]);
        if (typeof body.key === "string" && allowedKeys.has(body.key)) {
          await livePage.keyboard.press(body.key);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/api/live/save") {
        const result = await saveLivePageSession();
        completedResult = result;
        sendJson(res, 200, { ok: true, result });
        setTimeout(() => resolveLogin(result), 250);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const user = (() => { try { return userInfo().username; } catch { return "user"; } })();
  const lanIp = firstLanIpv4();

  stdout.write("\nRemote Login Portal is running!\n\n");
  if (host === "0.0.0.0" && lanIp) {
    stdout.write(`  Open on another device: http://${lanIp}:${actualPort}/?token=${token}\n`);
  } else {
    stdout.write(`  1) Forward port from your laptop/desktop:\n`);
    stdout.write(`     ssh -L ${actualPort}:127.0.0.1:${actualPort} ${user}@${hostname()}\n\n`);
    stdout.write(`  2) Open this URL in your browser:\n`);
    stdout.write(`     http://127.0.0.1:${actualPort}/?token=${token}\n`);
  }
  stdout.write(`\nWaiting for login (Ctrl-C to cancel)...\n`);

  const timer = setTimeout(() => {
    rejectLogin(new Error(`Remote login portal timed out after ${Math.round(timeoutMs / 60_000)} minutes`));
  }, timeoutMs);
  const onSigint = () => rejectLogin(new Error("Remote login cancelled"));
  process.once("SIGINT", onSigint);

  try {
    return await completion;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", onSigint);
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    if (liveBrowser) await liveBrowser.close().catch(() => {});
  }
}
