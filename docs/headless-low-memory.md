# Headless & Low-Memory Mode

By default, the desktop Electron launcher keeps its shell, primary `WebContentsView`, and up to five ChatGPT tabs alive in memory for 30 minutes after each turn so follow-up turns can reuse them. On RAM-constrained machines, that can consume several gigabytes of memory.

This fork adds first-class CLI flags, automatic idle browser teardown, low-memory Chromium flags, and Electron memory knobs.

## 1. Headless `managed-chrome` mode (no Electron launcher)

Run the Responses daemon directly with Bun and a headless Chromium/Chrome executable:

```bash
# 1. Configure managed-chrome in headless + low-memory mode
bun run src/cli.ts setup --browser-only \
  --chrome /path/to/google-chrome \
  --headless \
  --low-memory \
  --acknowledge-unofficial

# (For Full mode with MCP tools, use --full --tunnel-id <ID> --runtime-key-file <PATH> instead of --browser-only)

# 2. Sign in once interactively (opens a visible Chrome window only for sign-in)
bun run src/cli.ts login

# 3. Start the headless daemon
bun run src/cli.ts serve
```

### What `--headless` and `--low-memory` do

- `--headless` / `--headed`: Persists `headed: false` / `true` in `~/.codex-chatgpt-web/config.json`. When `headed: false`, `managed-chrome` launches Chromium with Playwright's `headless: true`.
- `--low-memory`:
  - Enables memory-saving Chromium launch flags (`--disable-extensions`, `--disable-background-networking`, `--disable-component-update`, `--disable-sync`, `--disable-default-apps`, `--no-first-run`, `--no-default-browser-check`, `--mute-audio`, `--disable-dev-shm-usage`, `--renderer-process-limit=1`, `--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints`, plus `--disable-gpu` in headless mode).
  - Defaults `--browser-idle-timeout-sec` to `120` seconds (2 minutes). When no turns or maintenance operations are active for that duration, the daemon closes the managed Chromium process completely so browser RAM drops to **0 MB** while idle, and transparently relaunches it on the next turn.
  - Disables composer predictions (`--no-composer-predictions`) and enables `--fresh-conversation` unless overridden.
- `--browser-idle-timeout-sec <N>`: Sets the idle browser shutdown timer in seconds (`0` disables automatic shutdown).
- `--standard-memory`: Restores standard browser memory settings.

### Runtime environment overrides

You can override these settings at runtime without re-running `setup`:

| Variable | Effect |
| --- | --- |
| `CODEX_CHATGPT_WEB_HEADLESS=1` (or `0`) | Force headless (`1`) or headed (`0`) mode for `managed-chrome`. |
| `CODEX_CHATGPT_WEB_LOW_MEMORY=1` (or `0`) | Enable/disable low-memory Chromium flags and defaults (works for both `managed-chrome` and the Electron launcher). |
| `CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC=<N>` | Close idle `managed-chrome` after `N` seconds (`0` disables). |

### Trade-offs & caveats

- **Anti-bot challenges**: `chatgpt.com` may occasionally present verification challenges to headless Chromium. If headless turns fail on a challenge, switch back to `--headed` (keeping `--low-memory` and `--browser-idle-timeout-sec` so Chrome still tears down to 0 MB when idle) or use the Electron launcher with the low-memory variables below.
- **No Zero Risk in headless mode**: Zero Risk manual mode requires the visible Electron launcher.

## 2. Low-memory tuning for the Electron launcher

If you prefer the Electron launcher, you can constrain its memory usage via environment variables:

| Variable | Default | Low-memory default (`CODEX_CHATGPT_WEB_LOW_MEMORY=1`) | Description |
| --- | --- | --- | --- |
| `CODEX_CHATGPT_WEB_LOW_MEMORY` | `0` | `1` | Caps max tabs to 2, retained tab TTL to 120s, disables eager V8 code compilation, and sets `--max-old-space-size=512`. |
| `CODEX_CHATGPT_WEB_MAX_BROWSER_TABS` | `5` | `2` | Maximum simultaneous/retained ChatGPT tabs (`1`–`5`). |
| `CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC` | `1800` (30m) | `120` (2m) | Idle tab retention timeout in seconds. Set to `0` to destroy tabs immediately after every turn. |
| `CODEX_CHATGPT_WEB_DISABLE_GPU` | `0` | — | Set to `1` to disable Electron hardware acceleration. |
