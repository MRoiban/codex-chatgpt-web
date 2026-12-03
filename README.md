# codex-chatgpt-web (Headless / Low-Memory CLI Fork)

Use the ChatGPT Web models available on your account (including Pro) natively from Codex's model picker — **headlessly, from a clean CLI, with near-zero idle RAM**.

> Fork of [`miuuyy/codex-chatgpt-web`](https://github.com/miuuyy/codex-chatgpt-web) (`v6.2.1`) redesigned for low-memory headless operation and a batteries-included cross-platform CLI (Linux, macOS, Windows).

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="#cli-reference">CLI reference</a> · <a href="#memory--headless-mode">Memory &amp; headless</a> · <a href="docs/headless-low-memory.md">Detailed guide</a> · <a href="docs/architecture.md">Architecture</a> · <a href="TROUBLESHOOTING.md">Troubleshooting</a>
</p>

---

## Why this fork?

The upstream desktop release keeps an always-on Electron shell, primary browser view, and up to **5 retained ChatGPT SPA tabs for 30 minutes each**, which easily consumes several GB of RAM.

This fork adds:
- **First-class CLI & cross-platform background daemon** (`init`, `start`, `stop`, `restart`, `status`, `config`, `logs`, `models`) on Linux, macOS, and Windows — no Electron launcher required.
- **Auto-detected Chrome / Chromium / Brave / Edge / Playwright Chromium** — no manual `--chrome` path hunting.
- **True headless + low-memory mode (`--headless --low-memory`)** with slimmed Chromium flags, single-renderer limit, and **automatic idle browser teardown** (drops browser RAM to **0 MB** after 120s idle, transparently relaunching on the next turn).
- **Electron memory knobs** if you still prefer running the desktop launcher (`CODEX_CHATGPT_WEB_LOW_MEMORY=1`).
- **Linux servers without a desktop**: `init` runs the launcher on a virtual display (Xvfb) as memory-capped systemd user services. ChatGPT blocks headless Chrome; this works.

---

## Quick start

Requires [Bun](https://bun.sh) and an installed Chrome/Chromium-based browser (or Playwright Chromium).

```bash
git clone https://github.com/MRoiban/codex-chatgpt-web.git
cd codex-chatgpt-web
bun install
bun link # puts `codex-chatgpt-web` on your PATH

# Guided setup: auto-detects Chrome, enables headless + low-memory (120s idle close),
# signs in to ChatGPT, connects Codex, and starts the background daemon
codex-chatgpt-web init
```

Then restart Codex and pick a model ending in **(Web)**.

### Linux server without a desktop (recommended there)

ChatGPT serves an anti-bot page to headless Chromium, so on a machine with no display `init`
runs the regular Electron launcher on a virtual X display instead:

```bash
sudo apt install xvfb            # once
codex-chatgpt-web init           # detects "no desktop" and offers the virtual display (default)
# non-interactive:
codex-chatgpt-web init --xvfb --browser-only --login-file ~/chatgpt-session.txt --yes
```

What it does:

1. Builds the launcher from this checkout (installs dependencies, downloads Electron, builds the UI).
2. Installs two systemd user units: `codex-chatgpt-web-xvfb.service` (the display) and
   `codex-chatgpt-web-launcher.service` (`MemoryMax=3G` by default, `--memory-max` to change; the
   bridge process stays inside that limit).
3. Signs the launcher in to ChatGPT from a session you export once from any signed-in browser:
   DevTools → Network → a chatgpt.com request → **Copy as cURL** (a Cookie header, Cookie-Editor
   JSON or `storage-state.json` work too). Pass it with `--login-file`, or paste it when asked.
   A launcher that is already signed in is left alone.
4. Inspects your account through the launcher, connects Codex, and starts the bridge on
   `http://127.0.0.1:17841/v1`.

Afterwards `codex-chatgpt-web status | restart | stop` manage the systemd units, and
`codex-chatgpt-web login --import FILE` replaces the session if it ever expires. Run
`sudo loginctl enable-linger $USER` so it starts at boot without a login. Apps that cache
Codex's model list (for example T3 Code) may need their provider refreshed once to show the
**(Web)** models.

### Non-interactive setup

```bash
codex-chatgpt-web setup --browser-only --headless --low-memory --acknowledge-unofficial
codex-chatgpt-web login
codex-chatgpt-web start
```

---

## CLI reference

Run `codex-chatgpt-web help <command>` (or `<command> --help`) for focused usage and examples.

| Command | Description |
| --- | --- |
| `codex-chatgpt-web init` | Interactive quick-start wizard (headless + low-memory defaults) |
| `codex-chatgpt-web start [--foreground]` | Start the daemon in the background (or foreground with `-f`) |
| `codex-chatgpt-web stop [--force]` | Gracefully stop the background daemon (and MCP tunnel in full mode) |
| `codex-chatgpt-web restart [--force]` | Restart the daemon after changing settings |
| `codex-chatgpt-web status [--json]` | At-a-glance health, live RAM (RSS), login, Codex route, and next steps |
| `codex-chatgpt-web config [get\|set\|path]` | View or update settings without re-running setup |
| `codex-chatgpt-web logs [-n N] [-f]` | View or follow daemon logs |
| `codex-chatgpt-web models [--json]` | List ChatGPT Web models, efforts, and context windows exposed to Codex |
| `codex-chatgpt-web login [--web\|--import]` | Sign in via desktop Chrome, remote browser portal (`--web`), or terminal paste (`--import`) |
| `codex-chatgpt-web doctor [--json]` | Deep end-to-end diagnostics |
| `codex-chatgpt-web uninstall --yes` | Restore Codex config and remove installation |

### Tweaking settings live

```bash
codex-chatgpt-web config                       # View all current settings
codex-chatgpt-web config set headless true     # Run managed Chrome headlessly
codex-chatgpt-web config set low-memory true   # Enable low-memory Chromium flags
codex-chatgpt-web config set idle-timeout 60   # Tear down idle Chrome after 60s (0 disables)
codex-chatgpt-web config set chrome auto       # Auto-detect installed Chrome/Chromium
codex-chatgpt-web restart                      # Apply changes to running daemon
```

---

## Memory & headless mode

With `--headless --low-memory`:
- Skips Electron completely (only the lightweight Bun daemon stays resident at ~120 MB RSS).
- Closes each ChatGPT page immediately when a turn completes instead of holding 5 live tabs for 30 minutes.
- Closes the managed Chromium process completely after `browserIdleTimeoutSec` (default `120s`) of inactivity, releasing **100% of browser RAM (0 MB)** while idle.

### Runtime environment overrides

| Variable | Effect |
| --- | --- |
| `CODEX_CHATGPT_WEB_HEADLESS=1` (`0`) | Force headless or headed mode for `managed-chrome` |
| `CODEX_CHATGPT_WEB_LOW_MEMORY=1` (`0`) | Enable low-memory mode (both CLI and Electron launcher) |
| `CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC=<N>` | Close idle managed Chrome after `N` seconds (`0` disables) |
| `CODEX_CHATGPT_WEB_CHROME=/path/to/chrome` | Override auto-detected browser binary |
| `CODEX_CHATGPT_WEB_MAX_BROWSER_TABS=<1-5>` | Cap Electron launcher tabs (low-memory default: `2`) |
| `CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC=<N>` | Electron retained tab TTL (`0` closes tabs immediately after each turn) |
| `CODEX_CHATGPT_WEB_DISABLE_GPU=1` | Disable hardware acceleration in Electron launcher |

> **Note on anti-bot challenges:** `chatgpt.com` may occasionally present verification challenges to headless Chromium. If headless turns fail on a challenge, switch to headed mode (`codex-chatgpt-web config set headless false && codex-chatgpt-web restart`) while keeping `--low-memory` and `idle-timeout` enabled so Chrome still exits to 0 MB when idle.

See [docs/headless-low-memory.md](docs/headless-low-memory.md) for the full reference.

---

## Modes & Full harness (MCP tools)

| Mode | Sending messages | Local Codex tools |
| --- | --- | --- |
| **Browser-only** (`--browser-only`) | Automatic | No |
| **Full harness** (`--full`) | Automatic | Yes, through [OpenAI tunnel-client](https://github.com/openai/tunnel-client) + MCP |
| **Zero Risk** (Launcher only) | Paste and send manually | Yes, through `Codex Zero Risk` connector |

To set up Full harness mode from the CLI:

```bash
codex-chatgpt-web init --full --tunnel-id <TUNNEL_ID> --runtime-key-file <KEY_FILE>
```

Then enable ChatGPT **Developer Mode**, create a connector named **`Codex Native2`** (**Authentication: None**, **Allow all actions**), and restart Codex. See [developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt) for workspace policy details.

---

## Subagents, Launcher & Development

<details>
<summary><strong>Subagent protocol</strong></summary>

```bash
codex-chatgpt-web subagents status
codex-chatgpt-web subagents compatibility-v1
codex-chatgpt-web subagents native
```

</details>

<details>
<summary><strong>Running the Electron desktop launcher (optional)</strong></summary>

You can still run the desktop launcher from source, optionally with low-memory constraints:

```bash
CODEX_CHATGPT_WEB_LOW_MEMORY=1 bun run app
```

</details>

<details>
<summary><strong>Development & verification</strong></summary>

```bash
bun run typecheck
bun test ./tests
bun run launcher:test
```

</details>

---

## Security & notice

- This is independent, unofficial browser automation — not an official OpenAI API. Use it only with your own account in accordance with applicable [Terms of Use](https://openai.com/policies/terms-of-use/).
- Browser session files and tunnel credentials are stored privately under `~/.codex-chatgpt-web` (`0600`), and the proxy binds to loopback (`127.0.0.1`) only.
- Read [docs/architecture.md](docs/architecture.md) and [docs/security-model.md](docs/security-model.md) before enabling Full mode.

---

[Headless & Low Memory](docs/headless-low-memory.md) · [Architecture](docs/architecture.md) · [Troubleshooting](TROUBLESHOOTING.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)
