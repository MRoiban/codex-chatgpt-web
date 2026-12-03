# codex-chatgpt-web（ヘッドレス・省メモリ CLI フォーク）

アカウントで利用可能な ChatGPT Web モデル（Pro を含む）を Codex のネイティブモデル選択画面から利用できます — **ヘッドレス対応・使いやすい CLI・アイドル時ブラウザメモリ 0 MB**。

> [`miuuyy/codex-chatgpt-web`](https://github.com/miuuyy/codex-chatgpt-web)（`v6.2.1`）のフォークで、省メモリ・ヘッドレス運用とクロスプラットフォーム CLI（Linux / macOS / Windows）を中心に再設計しています。

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#quick-start">クイックスタート</a> · <a href="#cli-reference">CLI リファレンス</a> · <a href="#memory--headless-mode">省メモリ・ヘッドレス</a> · <a href="docs/headless-low-memory.md">詳細ガイド</a> · <a href="docs/architecture.md">アーキテクチャ</a> · <a href="TROUBLESHOOTING.md">トラブルシューティング</a>
</p>

---

## このフォークの特徴

オリジナルのデスクトップ版は Electron シェルと最大 **5 つの ChatGPT タブを 30 分間保持**するため、数 GB の RAM を消費します。

このフォークでは以下を追加しました：
- **使いやすいクロスプラットフォーム CLI とバックグラウンドデーモン**（`init` / `start` / `stop` / `restart` / `status` / `config` / `logs` / `models`）。Electron ランチャー不要で Linux / macOS / Windows で動作します。
- **Chrome / Chromium / Brave / Edge / Playwright Chromium の自動検出**。
- **ヘッドレス＋省メモリモード（`--headless --low-memory`）**：省メモリ Chromium フラグ、単一レンダラー制限、**アイドル時の自動ブラウザ終了**（デフォルト 120 秒後にブラウザ RAM **0 MB**、次のターンで自動再起動）。
- **Electron ランチャー用の省メモリ環境変数**（`CODEX_CHATGPT_WEB_LOW_MEMORY=1`）。
- **デスクトップのない Linux サーバー**：`init` はランチャーを仮想ディスプレイ（Xvfb）上で、メモリ上限付きの systemd ユーザーサービスとして実行します。ChatGPT はヘッドレス Chrome をブロックしますが、この方式は動作します。

---

## クイックスタート <a id="quick-start"></a>

[Bun](https://bun.sh) と Chrome/Chromium 系ブラウザ（または Playwright Chromium）が必要です。

```bash
git clone https://github.com/MRoiban/codex-chatgpt-web.git
cd codex-chatgpt-web
bun install
bun link # puts `codex-chatgpt-web` on your PATH

# Guided setup: auto-detects Chrome, enables headless + low-memory (120s idle close),
# signs in to ChatGPT, connects Codex, and starts the background daemon
codex-chatgpt-web init
```

その後 Codex を再起動し、**(Web)** で終わるモデルを選択してください。

### デスクトップのない Linux サーバー（推奨）

ChatGPT はヘッドレス Chromium にボット対策ページを返すため、ディスプレイのないマシンでは `init` が通常の Electron ランチャーを仮想 X ディスプレイ上で実行します：

```bash
sudo apt install xvfb            # once
codex-chatgpt-web init           # detects "no desktop" and offers the virtual display (default)
# non-interactive:
codex-chatgpt-web init --xvfb --browser-only --login-file ~/chatgpt-session.txt --yes
```

処理内容：

1. このチェックアウトからランチャーをビルドします（依存関係のインストール、Electron のダウンロード、UI のビルド）。
2. systemd ユーザーユニットを 2 つインストールします：`codex-chatgpt-web-xvfb.service`（ディスプレイ）と `codex-chatgpt-web-launcher.service`（既定は `MemoryMax=2G`、`--memory-max` で変更可能。ブリッジプロセスもこの上限内に収まります）。
3. サインイン済みのブラウザから一度だけエクスポートしたセッションで ChatGPT にサインインします：DevTools → Network → chatgpt.com へのリクエスト → **Copy as cURL**（Cookie ヘッダー、Cookie-Editor の JSON、`storage-state.json` も使えます）。`--login-file` で渡すか、求められたときに貼り付けてください。すでにサインイン済みのランチャーはそのままにします。
4. ランチャー経由でアカウントを確認し、Codex を接続して、`http://127.0.0.1:17841/v1` でブリッジを起動します。

以降は `codex-chatgpt-web status | restart | stop` で systemd ユニットを管理でき、セッションが期限切れになったら `codex-chatgpt-web login --import FILE` で置き換えます。`sudo loginctl enable-linger $USER` を実行すると、ログインなしで起動時に開始されます。Codex のモデル一覧をキャッシュするアプリ（T3 Code など）では、**(Web)** モデルを表示するためにプロバイダーを一度更新する必要がある場合があります。

### 非対話セットアップ

```bash
codex-chatgpt-web setup --browser-only --headless --low-memory --acknowledge-unofficial
codex-chatgpt-web login
codex-chatgpt-web start
```

---

## CLI リファレンス <a id="cli-reference"></a>

各コマンドの詳細は `codex-chatgpt-web help <command>`（または `<command> --help`）で確認できます。

| コマンド | 説明 |
| --- | --- |
| `codex-chatgpt-web init` | 対話型セットアップウィザード（デフォルトでヘッドレス＋省メモリ） |
| `codex-chatgpt-web start [--foreground]` | デーモンをバックグラウンド起動（`-f` でフォアグラウンド） |
| `codex-chatgpt-web stop [--force]` | デーモンを安全に停止（Full モードではトンネルも停止） |
| `codex-chatgpt-web restart [--force]` | 設定変更を反映して再起動 |
| `codex-chatgpt-web status [--json]` | デーモン状態・RSS メモリ・ログイン・Codex ルート・次の手順を表示 |
| `codex-chatgpt-web config [get\|set\|path]` | セットアップをやり直さずに設定を表示・変更 |
| `codex-chatgpt-web logs [-n N] [-f]` | デーモンログを表示またはリアルタイム追跡 |
| `codex-chatgpt-web models [--json]` | Codex に公開される ChatGPT Web モデル一覧を表示 |
| `codex-chatgpt-web login [--web\|--import]` | デスクトップ Chrome・別端末向けリモートポータル（`--web`）・ターミナル貼り付け（`--import`）でサインイン |
| `codex-chatgpt-web doctor [--json]` | 詳細診断を実行 |
| `codex-chatgpt-web uninstall --yes` | Codex 設定を復元してアンインストール |

### 設定の変更例

```bash
codex-chatgpt-web config                       # View all current settings
codex-chatgpt-web config set headless true     # Run managed Chrome headlessly
codex-chatgpt-web config set low-memory true   # Enable low-memory Chromium flags
codex-chatgpt-web config set idle-timeout 60   # Tear down idle Chrome after 60s (0 disables)
codex-chatgpt-web config set chrome auto       # Auto-detect installed Chrome/Chromium
codex-chatgpt-web restart                      # Apply changes to running daemon
```

---

## 省メモリ・ヘッドレスモード <a id="memory--headless-mode"></a>

`--headless --low-memory` を使うと：
- Electron を起動せず、軽量な Bun デーモン（約 120 MB RSS）のみ常駐します。
- 各ターン終了直後に ChatGPT タブを閉じます。
- アイドル時間が `browserIdleTimeoutSec`（デフォルト `120s`）に達すると Chromium プロセスを完全に終了し、ブラウザ RAM を **0 MB** に解放します。

### 環境変数による上書き

| 変数 | 効果 |
| --- | --- |
| `CODEX_CHATGPT_WEB_HEADLESS=1`（`0`） | ヘッドレス / 画面表示モードを上書き |
| `CODEX_CHATGPT_WEB_LOW_MEMORY=1`（`0`） | 省メモリモード（CLI / Electron 両対応） |
| `CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC=<N>` | アイドル `N` 秒後にブラウザを終了（`0` で無効） |
| `CODEX_CHATGPT_WEB_CHROME=/path/to/chrome` | 自動検出の代わりにブラウザパスを指定 |
| `CODEX_CHATGPT_WEB_MAX_BROWSER_TABS=<1-5>` | Electron の最大タブ数（省メモリ時デフォルト `2`） |
| `CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC=<N>` | Electron タブ保持秒数（`0` で毎回即破棄） |
| `CODEX_CHATGPT_WEB_DISABLE_GPU=1` | Electron のハードウェアアクセラレーションを無効化 |

> **ボット対策チャレンジについて:** ヘッドレス Chromium では `chatgpt.com` の確認画面が表示される場合があります。その場合は `codex-chatgpt-web config set headless false && codex-chatgpt-web restart` に切り替えつつ `--low-memory` と `idle-timeout` を維持すれば、アイドル時にブラウザ RAM を 0 MB にできます。

詳細は [docs/headless-low-memory.md](docs/headless-low-memory.md) を参照してください。

---

## モードと Full ハーネス（MCP ツール）

| モード | メッセージ送信 | ローカル Codex ツール |
| --- | --- | --- |
| **Browser-only**（`--browser-only`） | 自動 | なし |
| **Full harness**（`--full`） | 自動 | あり（[OpenAI tunnel-client](https://github.com/openai/tunnel-client) + MCP） |
| **Zero Risk**（ランチャー専用） | 手動貼り付け送信 | あり（`Codex Zero Risk` コネクタ） |

CLI から Full モードを設定：

```bash
codex-chatgpt-web init --full --tunnel-id <TUNNEL_ID> --runtime-key-file <KEY_FILE>
```

ChatGPT の **Developer Mode** を有効にし、**`Codex Native2`** コネクタ（**Authentication: None**、**Allow all actions**）を作成して Codex を再起動してください。詳細は [developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt) をご覧ください。

---

## サブエージェント・ランチャー・開発

<details>
<summary><strong>サブエージェントプロトコル</strong></summary>

```bash
codex-chatgpt-web subagents status
codex-chatgpt-web subagents compatibility-v1
codex-chatgpt-web subagents native
```

</details>

<details>
<summary><strong>Electron デスクトップランチャー（任意）</strong></summary>

```bash
CODEX_CHATGPT_WEB_LOW_MEMORY=1 bun run app
```

</details>

<details>
<summary><strong>開発と検証</strong></summary>

```bash
bun run typecheck
bun test ./tests
bun run launcher:test
```

</details>

---

## セキュリティと注意事項

- 本ソフトウェアは非公式のブラウザ自動化ツールです。ご自身のアカウントで適用される [Terms of Use](https://openai.com/policies/terms-of-use/) に従ってご利用ください。
- セッションと認証情報は `~/.codex-chatgpt-web`（`0600`）に保存され、プロキシはループバック（`127.0.0.1`）のみにバインドします。
- Full モード有効化前に [docs/architecture.md](docs/architecture.md) と [docs/security-model.md](docs/security-model.md) をお読みください。

---

[ヘッドレス・省メモリ](docs/headless-low-memory.md) · [アーキテクチャ](docs/architecture.md) · [トラブルシューティング](TROUBLESHOOTING.md) · [セキュリティ](SECURITY.md) · [貢献ガイド](CONTRIBUTING.md) · [MIT ライセンス](LICENSE)
