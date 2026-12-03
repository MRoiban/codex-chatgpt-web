import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { defaultChromeExecutable } from "./config";

export interface DetectedChrome {
  path: string;
  source: "env" | "system" | "playwright";
}

function playwrightChromiumCandidates(platform: NodeJS.Platform, home: string, localAppData?: string): string[] {
  const cacheDir = platform === "darwin"
    ? join(home, "Library", "Caches", "ms-playwright")
    : platform === "win32"
      ? win32.join(localAppData || join(home, "AppData", "Local"), "ms-playwright")
      : join(home, ".cache", "ms-playwright");
  if (!existsSync(cacheDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(cacheDir)
      .filter(name => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice("chromium-".length)) - Number(a.slice("chromium-".length)));
  } catch {
    return [];
  }
  const results: string[] = [];
  for (const dir of entries) {
    const base = join(cacheDir, dir);
    if (platform === "darwin") {
      results.push(
        join(base, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        join(base, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        join(base, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      );
    } else if (platform === "win32") {
      results.push(
        win32.join(base, "chrome-win64", "chrome.exe"),
        win32.join(base, "chrome-win", "chrome.exe"),
      );
    } else {
      results.push(
        join(base, "chrome-linux64", "chrome"),
        join(base, "chrome-linux", "chrome"),
      );
    }
  }
  return results;
}

function systemCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (platform === "win32") {
    const programFiles = env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || "";
    return [
      win32.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      win32.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData ? [win32.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")] : []),
      win32.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      win32.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      win32.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
  }
  const names = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "microsoft-edge",
  ];
  const fromPath = (env.PATH || "")
    .split(delimiter)
    .map(part => part.trim())
    .filter(Boolean)
    .flatMap(dir => names.map(name => join(dir, name)));
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/brave-browser",
    "/usr/bin/microsoft-edge",
    ...fromPath,
  ];
}

export function discoverChromeExecutables(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  fileExists?: (path: string) => boolean;
} = {}): DetectedChrome[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const fileExists = options.fileExists ?? existsSync;

  const seen = new Set<string>();
  const found: DetectedChrome[] = [];
  const add = (candidate: string | undefined, source: DetectedChrome["source"]) => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    if (fileExists(trimmed)) found.push({ path: trimmed, source });
  };

  add(env.CODEX_CHATGPT_WEB_CHROME, "env");
  add(env.CHROME_PATH, "env");
  for (const candidate of systemCandidates(platform, env)) add(candidate, "system");
  for (const candidate of playwrightChromiumCandidates(platform, home, env.LOCALAPPDATA)) {
    add(candidate, "playwright");
  }
  return found;
}

export function autoDetectChromeExecutable(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  fileExists?: (path: string) => boolean;
}): DetectedChrome | undefined {
  return discoverChromeExecutables(options)[0];
}

export function resolveInitialChromeExecutable(explicitPath?: string): string {
  if (explicitPath?.trim()) return explicitPath.trim();
  const detected = autoDetectChromeExecutable();
  return detected?.path ?? defaultChromeExecutable();
}
