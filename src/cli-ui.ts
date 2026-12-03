import { stdout } from "node:process";

function colorEnabled(stream: { isTTY?: boolean } = stdout): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR === "0") return false;
  if (process.env.FORCE_COLOR === "1") return true;
  return Boolean(stream.isTTY);
}

function wrap(code: string, text: string): string {
  return colorEnabled() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const style = {
  bold: (text: string) => wrap("1", text),
  dim: (text: string) => wrap("2", text),
  green: (text: string) => wrap("32", text),
  yellow: (text: string) => wrap("33", text),
  red: (text: string) => wrap("31", text),
  cyan: (text: string) => wrap("36", text),
};

export function badge(kind: "ok" | "warn" | "err" | "info", label: string): string {
  if (kind === "ok") return `${style.green("●")} ${style.green(label)}`;
  if (kind === "warn") return `${style.yellow("▲")} ${style.yellow(label)}`;
  if (kind === "err") return `${style.red("✖")} ${style.red(label)}`;
  return `${style.cyan("○")} ${style.cyan(label)}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

export function formatKeyValueRows(rows: Array<[string, string]>, indent = "  "): string {
  const width = Math.max(...rows.map(([key]) => key.length), 0);
  return rows
    .map(([key, value]) => `${indent}${style.dim(key.padEnd(width))}  ${value}`)
    .join("\n");
}
