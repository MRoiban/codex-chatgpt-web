import { expect, test } from "bun:test";
import { renderXvfbUnits, xvfbUnitNames } from "../src/xvfb-launcher";

const base = {
  unitSuffix: "",
  xvfbBinary: "/usr/bin/Xvfb",
  electronBinary: "/opt/repo/launcher/node_modules/electron/dist/electron",
  launcherDir: "/opt/repo/launcher",
  bunBinary: "/home/u/.bun/bin/bun",
  display: ":99",
  codexHome: "/home/u/.codex",
  memoryHigh: "1536M",
  memoryMax: "2G",
  maxBrowserTabs: 2,
};

test("unit names accept only a short dash suffix", () => {
  expect(xvfbUnitNames()).toEqual({
    xvfbUnit: "codex-chatgpt-web-xvfb.service",
    launcherUnit: "codex-chatgpt-web-launcher.service",
  });
  expect(xvfbUnitNames("-test").launcherUnit).toBe("codex-chatgpt-web-launcher-test.service");
  expect(() => xvfbUnitNames("test")).toThrow();
  expect(() => xvfbUnitNames("-a b")).toThrow();
});

test("launcher unit binds to the display, caps memory and keeps Chromium in its cgroup", () => {
  const { xvfb, launcher } = renderXvfbUnits(base);
  expect(xvfb).toContain("ExecStart=/usr/bin/Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -noreset");
  expect(launcher).toContain("Requires=codex-chatgpt-web-xvfb.service");
  expect(launcher).toContain('Environment="DISPLAY=:99"');
  expect(launcher).toContain('Environment="CODEX_CHATGPT_WEB_MAX_BROWSER_TABS=2"');
  expect(launcher).toContain("UnsetEnvironment=DBUS_SESSION_BUS_ADDRESS");
  expect(launcher).toContain("MemoryHigh=1536M\nMemoryMax=2G");
  const hardOnly = renderXvfbUnits({ ...base, memoryHigh: undefined, memoryMax: "3G" }).launcher;
  expect(hardOnly).toContain("MemoryMax=3G");
  expect(hardOnly).not.toContain("MemoryHigh");
  expect(launcher).toContain("KillMode=control-group");
  expect(launcher).toContain("[ -S /tmp/.X11-unix/X99 ]");
  expect(launcher).toContain(`ExecStart=${base.electronBinary} /opt/repo/launcher --password-store=basic --disable-gpu`);
});

test("paths are escaped for systemd specifiers, variables and spaces", () => {
  const { launcher } = renderXvfbUnits({
    ...base,
    launcherDir: "/home/u/my repo/100%/launcher",
    electronBinary: "/home/u/$HOME/electron",
    environment: { CODEX_CHATGPT_WEB_HOME: "/data/50%" },
  });
  expect(launcher).toContain("WorkingDirectory=/home/u/my repo/100%%/launcher");
  expect(launcher).toContain('ExecStart=/home/u/$$HOME/electron "/home/u/my repo/100%%/launcher"');
  expect(launcher).toContain('Environment="CODEX_CHATGPT_WEB_HOME=/data/50%%"');
});

test("invalid display and memory values are refused", () => {
  expect(() => renderXvfbUnits({ ...base, display: "99" })).toThrow();
  expect(() => renderXvfbUnits({ ...base, memoryMax: "2 GB" })).toThrow();
  expect(() => renderXvfbUnits({ ...base, environment: { CODEX_CHATGPT_WEB_HOME: 'a"b' } })).toThrow();
});
