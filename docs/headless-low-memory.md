# CLI, Headless & Low-Memory Mode

By default, the desktop Electron launcher keeps its shell, primary `WebContentsView`, and up to five ChatGPT tabs alive in memory for 30 minutes after each turn so follow-up turns can reuse them. On RAM-constrained machines, that can consume several gigabytes of memory.

This fork adds a clean, batteries-included CLI with cross-platform background daemon management (`init`, `start`, `stop`, `restart`, `status`, `config`, `logs`, `models`), Chrome/Chromium auto-detection, automatic idle browser teardown, low-memory Chromium flags, and Electron memory knobs.

## 1. Quick Start (Headless CLI — no Electron launcher)

```bash
git clone https://github.com/MRoiban/codex-chatgpt-web.git
cd codex-chatgpt-web
bun install
bun link # optional: puts `codex-chatgpt-web` on your PATH

# Guided setup (auto-detects Chrome/Chromium, defaults to headless + low-memory,
# signs in to ChatGPT, connects Codex, and starts the background daemon)
codex-chatgpt-web init
```

Or non-interactively:

```bash
codex-chatgpt-web setup --browser-only --headless --low-memory --acknowledge-unofficial
codex-chatgpt-web login
codex-chatgpt-web start
```

### Everyday CLI commands

```bash
codex-chatgpt-web status                     # Daemon health, live RAM, login, Codex route, next steps
codex-chatgpt-web start                      # Start daemon in the background (Linux / macOS / Windows)
codex-chatgpt-web start --foreground         # Run attached to the terminal
codex-chatgpt-web stop                       # Gracefully stop the background daemon
codex-chatgpt-web restart                    # Restart after changing config
codex-chatgpt-web logs -f                    # Tail/follow daemon logs
codex-chatgpt-web models                     # List ChatGPT Web models exposed to Codex
codex-chatgpt-web config                     # Show current settings
codex-chatgpt-web config set headless true   # Toggle headless mode
codex-chatgpt-web config set idle-timeout 60 # Close idle Chrome after 60s (0 disables)
codex-chatgpt-web config set chrome auto     # Re-detect installed Chrome/Chromium/Playwright Chromium
codex-chatgpt-web login --web                # Sign in from another device's browser (SSH tunnel or LAN)
codex-chatgpt-web login --import [FILE]      # Sign in in terminal by pasting DevTools cURL / Cookie / JSON
codex-chatgpt-web doctor                     # Deep diagnostics
```

### Signing in on a headless server (no desktop / SSH only)

When `$DISPLAY` and `$WAYLAND_DISPLAY` are unset on Linux, `codex-chatgpt-web init` and `codex-chatgpt-web login` automatically switch to headless sign-in instead of trying to open a local browser window:

1. **Remote Browser Portal (`codex-chatgpt-web login --web`)** — starts a token-protected web UI on port `17842` (loopback by default, or pass `--host 0.0.0.0` for LAN/Tailscale). Forward it over SSH (`ssh -L 17842:127.0.0.1:17842 user@server`) and open the printed URL on your laptop or phone browser. You can either paste cookies/cURL or use the live streamed remote browser tab.
2. **Direct Terminal Import (`codex-chatgpt-web login --import [FILE]`)** — paste a DevTools **Copy as cURL** command, a raw `Cookie:` header, a Cookie-Editor JSON array, or a Playwright `storage-state.json` directly into your SSH terminal (add `--skip-verify --plan plus|pro|luna` if headless verification hits a web challenge).
3. **Export from a desktop machine (`codex-chatgpt-web login --export state.json`)** — sign in once on a desktop, copy `state.json` over SSH, and run `codex-chatgpt-web login --import state.json`.

Run `codex-chatgpt-web help <command>` (or `<command> --help`) for focused usage and examples on any command.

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
| `CODEX_CHATGPT_WEB_CHROME=/path/to/chrome` | Override auto-detected Chrome/Chromium executable path. |

### Trade-offs & caveats

- **Anti-bot challenges**: `chatgpt.com` may occasionally present verification challenges to headless Chromium. If headless turns fail on a challenge, switch to headed mode (`codex-chatgpt-web config set headless false && codex-chatgpt-web restart`) while keeping `--low-memory` and idle teardown active so Chrome still exits to 0 MB when idle.
- **No Zero Risk in headless mode**: Zero Risk manual mode requires the visible Electron launcher.

## 2. Low-memory tuning for the Electron launcher

If you prefer the Electron launcher, you can constrain its memory usage via environment variables:

| Variable | Default | Low-memory default (`CODEX_CHATGPT_WEB_LOW_MEMORY=1`) | Description |
| --- | --- | --- | --- |
| `CODEX_CHATGPT_WEB_LOW_MEMORY` | `0` | `1` | Caps max tabs to 2, retained tab TTL to 120s, disables eager V8 code compilation, and sets `--max-old-space-size=512`. |
| `CODEX_CHATGPT_WEB_MAX_BROWSER_TABS` | `5` | `2` | Maximum simultaneous/retained ChatGPT tabs (`1`–`5`). |
| `CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC` | `1800` (30m) | `120` (2m) | Idle tab retention timeout in seconds. Set to `0` to destroy tabs immediately after every turn. |
| `CODEX_CHATGPT_WEB_DISABLE_GPU` | `0` | — | Set to `1` to disable Electron hardware acceleration. |
