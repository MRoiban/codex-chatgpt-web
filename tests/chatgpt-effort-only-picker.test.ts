// 2026-12-03 live capture: the effort-only picker names the model only on the checked row.
import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { assertChatGptModelFamily } from "../src/adapters/chatgpt-web/model-selection";

function picker(options: { rows: Array<[string, boolean]>; header: string; effortOnly?: boolean; status: string; now: number }) {
  const rows = options.rows.map(([title, checked]) =>
    `<div role="menuitemradio" aria-checked="${checked}" ${checked ? 'data-model-selected="true"' : ""} data-radix-collection-item="">`
    + `<div data-menu-row-content="true"><span>${title}</span></div></div>`).join("");
  return `<div role="menu" data-state="open"><div role="group" data-model-picker-view="simple">
    <div role="menuitem" aria-label="Select model" data-model-picker-view-toggle="true"><div data-menu-row-content="true">
      <span><span data-effort-only="${options.effortOnly ?? true}">${options.header}</span></span></div></div>
    <span role="status" id="s1">${options.status}</span><span id="s2">Use Left and Right arrow keys to adjust power</span>
    <div role="menuitem" aria-describedby="s1 s2" aria-label="Power" data-reasoning-slider="true">
      <div data-menu-row-content="true"><div data-model-picker-power-slider="">
        <span role="slider" aria-valuemin="0" aria-valuemax="2" aria-valuenow="${options.now}"></span></div></div></div>
    <div aria-hidden="true" inert>${rows}</div></div></div>`;
}

async function verify(html: string, family: "6.2" | "6", effort: "medium" | "high", effortIndex: number) {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    const menu = page.locator('[role="menu"]');
    const sliderContainer = menu.locator("[data-model-picker-power-slider]");
    await assertChatGptModelFamily({ method: "already-open", menu, sliderContainer, slider: sliderContainer.locator('[role="slider"]') }, family, effort, effortIndex);
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await browser.close();
  }
}

const LIVE_ROWS: Array<[string, boolean]> = [["GPT-6.2", true], ["GPT-6", false]];
const skip = !process.env.CHATGPT_DOM_TEST_BROWSER;

test.skipIf(skip)("effort-only picker verifies an explicitly named checked GPT-6.2 row", async () => {
  expect(await verify(picker({ rows: LIVE_ROWS, header: "Medium", status: "Medium, 2 of 3.", now: 1 }), "6.2", "medium", 1)).toBe("ok");
}, 30_000);

test.skipIf(skip)("effort-only picker refuses a generic Latest row", async () => {
  const html = picker({ rows: [["Latest", true], ["GPT-6", false]], header: "Medium", status: "Medium, 2 of 3.", now: 1 });
  expect(await verify(html, "6.2", "medium", 1)).toContain("could not be selected and verified");
}, 30_000);

test.skipIf(skip)("effort-only picker refuses an effort label that differs from the request", async () => {
  const html = picker({ rows: LIVE_ROWS, header: "Medium", status: "Medium, 2 of 3.", now: 1 });
  expect(await verify(html, "6.2", "high", 1)).toContain("could not be selected and verified");
}, 30_000);

test.skipIf(skip)("effort-only evidence is ignored unless the header is marked effort-only", async () => {
  const html = picker({ rows: LIVE_ROWS, header: "Medium", effortOnly: false, status: "Medium, 2 of 3.", now: 1 });
  expect(await verify(html, "6.2", "medium", 1)).toContain("could not be selected and verified");
}, 30_000);

test.skipIf(skip)("effort-only picker refuses a checked row of another family", async () => {
  const html = picker({ rows: [["GPT-6.2", false], ["GPT-6", true]], header: "Medium", status: "Medium, 2 of 3.", now: 1 });
  expect(await verify(html, "6.2", "medium", 1)).toContain("could not be selected and verified");
}, 30_000);
