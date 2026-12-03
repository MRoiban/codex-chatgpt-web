# codex-chatgpt-web（无头 / 低内存 CLI 分支）

直接在 Codex 原生模型选择器中使用你账户可用的 ChatGPT 网页版模型（包括 Pro）—— **无头运行、简洁 CLI 管理、空闲时浏览器零内存占用**。

> 基于 [`miuuyy/codex-chatgpt-web`](https://github.com/miuuyy/codex-chatgpt-web)（`v6.2.1`），面向低内存无头运行和跨平台 CLI（Linux、macOS、Windows）重新设计。

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#quick-start">快速开始</a> · <a href="#cli-reference">CLI 命令</a> · <a href="#memory--headless-mode">低内存与无头模式</a> · <a href="docs/headless-low-memory.md">详细指南</a> · <a href="docs/architecture.md">架构</a> · <a href="TROUBLESHOOTING.md">故障排除</a>
</p>

---

## 为什么做这个分支？

上游桌面版默认常驻 Electron 外壳、主浏览器视图以及最多 **5 个保留 30 分钟的 ChatGPT 标签页**，很容易占用数 GB 内存。

本分支新增：
- **开箱即用的跨平台 CLI 与后台守护进程**（`init`、`start`、`stop`、`restart`、`status`、`config`、`logs`、`models`），支持 Linux、macOS、Windows，无需 Electron 启动器。
- **自动检测 Chrome / Chromium / Brave / Edge / Playwright Chromium**，无需手动查找 `--chrome` 路径。
- **真正的无头 + 低内存模式（`--headless --low-memory`）**：精简 Chromium 启动参数、限制单渲染进程，并支持 **空闲自动关闭浏览器**（默认 120 秒空闲后浏览器内存降至 **0 MB**，下次对话自动重新拉起）。
- **Electron 内存参数开关**：如果仍需使用桌面启动器，也可通过 `CODEX_CHATGPT_WEB_LOW_MEMORY=1` 限制内存占用。
- **无桌面的 Linux 服务器**：`init` 会在虚拟显示器（Xvfb）上运行启动器，并作为限制内存的 systemd 用户服务运行。ChatGPT 会拦截无头 Chrome，而这种方式可以正常工作。

---

## 快速开始 <a id="quick-start"></a>

需要 [Bun](https://bun.sh) 以及已安装的 Chrome/Chromium 浏览器（或 Playwright Chromium）。

```bash
git clone https://github.com/MRoiban/codex-chatgpt-web.git
cd codex-chatgpt-web
bun install
bun link # puts `codex-chatgpt-web` on your PATH

# Guided setup: auto-detects Chrome, enables headless + low-memory (120s idle close),
# signs in to ChatGPT, connects Codex, and starts the background daemon
codex-chatgpt-web init
```

完成后重启 Codex，在模型选择器中选择以 **(Web)** 结尾的模型即可。

### 无桌面的 Linux 服务器（推荐方式）

ChatGPT 会向无头 Chromium 返回反机器人页面，因此在没有显示器的机器上，`init` 会改为在虚拟 X 显示器上运行常规的 Electron 启动器：

```bash
sudo apt install xvfb            # once
codex-chatgpt-web init           # detects "no desktop" and offers the virtual display (default)
# non-interactive:
codex-chatgpt-web init --xvfb --browser-only --login-file ~/chatgpt-session.txt --yes
```

它会：

1. 从当前仓库构建启动器（安装依赖、下载 Electron、构建界面）。
2. 安装两个 systemd 用户单元：`codex-chatgpt-web-xvfb.service`（显示器）和 `codex-chatgpt-web-launcher.service`（默认 `MemoryMax=3G`，可用 `--memory-max` 修改；桥接进程也受此限制）。
3. 使用你从任意已登录浏览器导出一次的会话登录 ChatGPT：DevTools → Network → 任一 chatgpt.com 请求 → **Copy as cURL**（Cookie 请求头、Cookie-Editor JSON 或 `storage-state.json` 也可以）。通过 `--login-file` 传入，或在提示时粘贴。已登录的启动器不会被改动。
4. 通过启动器检查你的账户、连接 Codex，并在 `http://127.0.0.1:17841/v1` 启动桥接服务。

之后可用 `codex-chatgpt-web status | restart | stop` 管理 systemd 单元；会话过期时用 `codex-chatgpt-web login --import FILE` 替换。运行 `sudo loginctl enable-linger $USER` 可在开机时无需登录即自动启动。会缓存 Codex 模型列表的应用（例如 T3 Code）可能需要刷新一次提供方，才能显示 **(Web)** 模型。

### 非交互式配置

```bash
codex-chatgpt-web setup --browser-only --headless --low-memory --acknowledge-unofficial
codex-chatgpt-web login
codex-chatgpt-web start
```

---

## CLI 命令参考 <a id="cli-reference"></a>

运行 `codex-chatgpt-web help <command>`（或 `<command> --help`）查看单个命令的详细说明和示例。

| 命令 | 说明 |
| --- | --- |
| `codex-chatgpt-web init` | 交互式向导（默认无头 + 低内存） |
| `codex-chatgpt-web start [--foreground]` | 后台启动守护进程（加 `-f` 前台运行） |
| `codex-chatgpt-web stop [--force]` | 平滑停止后台守护进程（完整模式同步停止隧道） |
| `codex-chatgpt-web restart [--force]` | 重启守护进程以应用配置修改 |
| `codex-chatgpt-web status [--json]` | 一览运行状态、实时内存（RSS）、登录、Codex 路由与下一步提示 |
| `codex-chatgpt-web config [get\|set\|path]` | 查看或修改配置，无需重新运行 setup |
| `codex-chatgpt-web logs [-n N] [-f]` | 查看或实时跟踪守护进程日志 |
| `codex-chatgpt-web models [--json]` | 列出暴露给 Codex 的 ChatGPT Web 模型与上下文窗口 |
| `codex-chatgpt-web login [--web\|--import]` | 通过桌面浏览器、远程网页登录入口（`--web`）或终端粘贴（`--import`）登录 |
| `codex-chatgpt-web doctor [--json]` | 端到端深度诊断 |
| `codex-chatgpt-web uninstall --yes` | 恢复 Codex 配置并卸载 |

### 随时调整配置

```bash
codex-chatgpt-web config                       # View all current settings
codex-chatgpt-web config set headless true     # Run managed Chrome headlessly
codex-chatgpt-web config set low-memory true   # Enable low-memory Chromium flags
codex-chatgpt-web config set idle-timeout 60   # Tear down idle Chrome after 60s (0 disables)
codex-chatgpt-web config set chrome auto       # Auto-detect installed Chrome/Chromium
codex-chatgpt-web restart                      # Apply changes to running daemon
```

---

## 低内存与无头模式 <a id="memory--headless-mode"></a>

启用 `--headless --low-memory` 后：
- 完全跳过 Electron（仅保留轻量的 Bun 守护进程，约 120 MB RSS）。
- 每轮对话结束后立即关闭 ChatGPT 页面，不再保留 5 个标签页 30 分钟。
- 空闲达到 `browserIdleTimeoutSec`（默认 `120s`）后自动关闭 Chromium 进程，空闲时浏览器内存降至 **0 MB**。

### 运行时环境变量覆盖

| 变量 | 作用 |
| --- | --- |
| `CODEX_CHATGPT_WEB_HEADLESS=1`（`0`） | 强制无头或有界面模式 |
| `CODEX_CHATGPT_WEB_LOW_MEMORY=1`（`0`） | 启用低内存模式（CLI 与 Electron 均生效） |
| `CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC=<N>` | 空闲 `N` 秒后关闭浏览器（`0` 禁用） |
| `CODEX_CHATGPT_WEB_CHROME=/path/to/chrome` | 覆盖自动检测的浏览器路径 |
| `CODEX_CHATGPT_WEB_MAX_BROWSER_TABS=<1-5>` | 限制 Electron 最大标签数（低内存默认 `2`） |
| `CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC=<N>` | Electron 标签保留秒数（`0` 为完成后立即销毁） |
| `CODEX_CHATGPT_WEB_DISABLE_GPU=1` | 禁用 Electron 硬件加速 |

> **关于反机器人验证提示：** `chatgpt.com` 可能会对无头 Chromium 触发验证。若无头轮次遇到验证失败，可切换为有界面模式（`codex-chatgpt-web config set headless false && codex-chatgpt-web restart`），同时保留 `--low-memory` 与 `idle-timeout`，空闲时浏览器仍会退出释放全部内存。

完整说明请参阅 [docs/headless-low-memory.md](docs/headless-low-memory.md)。

---

## 模式与完整 Harness（MCP 工具）

| 模式 | 消息发送 | 本地 Codex 工具 |
| --- | --- | --- |
| **Browser-only**（`--browser-only`） | 自动 | 无 |
| **Full harness**（`--full`） | 自动 | 有，通过 [OpenAI tunnel-client](https://github.com/openai/tunnel-client) + MCP |
| **Zero Risk**（仅启动器） | 手动粘贴发送 | 有，通过 `Codex Zero Risk` 连接器 |

CLI 启用完整模式：

```bash
codex-chatgpt-web init --full --tunnel-id <TUNNEL_ID> --runtime-key-file <KEY_FILE>
```

然后在 ChatGPT 开启 **Developer Mode**，创建名为 **`Codex Native2`** 的连接器（**Authentication: None**，**Allow all actions**）并重启 Codex。详情见 [developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)。

---

## 子代理、桌面启动器与开发

<details>
<summary><strong>子代理协议</strong></summary>

```bash
codex-chatgpt-web subagents status
codex-chatgpt-web subagents compatibility-v1
codex-chatgpt-web subagents native
```

</details>

<details>
<summary><strong>运行 Electron 桌面启动器（可选）</strong></summary>

```bash
CODEX_CHATGPT_WEB_LOW_MEMORY=1 bun run app
```

</details>

<details>
<summary><strong>开发与测试</strong></summary>

```bash
bun run typecheck
bun test ./tests
bun run launcher:test
```

</details>

---

## 安全与声明

- 本项目为独立非官方浏览器自动化工具，非 OpenAI 官方 API。请仅在符合适用 [Terms of Use](https://openai.com/policies/terms-of-use/) 的前提下使用你自己的账号。
- 浏览器会话与隧道凭据仅保存在 `~/.codex-chatgpt-web`（`0600`），本地代理仅监听回环地址 `127.0.0.1`。
- 启用完整模式前请阅读 [docs/architecture.md](docs/architecture.md) 与 [docs/security-model.md](docs/security-model.md)。

---

[无头与低内存](docs/headless-low-memory.md) · [架构](docs/architecture.md) · [故障排除](TROUBLESHOOTING.md) · [安全](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [MIT 许可证](LICENSE)
