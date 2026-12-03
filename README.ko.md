# codex-chatgpt-web (헤드리스 / 저메모리 CLI 포크)

계정에서 사용 가능한 ChatGPT Web 모델(Pro 포함)을 Codex의 기본 모델 선택기에서 그대로 사용하세요 — **헤드리스 실행, 직관적인 CLI, 유휴 시 브라우저 메모리 0 MB**.

> [`miuuyy/codex-chatgpt-web`](https://github.com/miuuyy/codex-chatgpt-web)(`v6.2.1`)을 기반으로 저메모리 헤드리스 실행과 크로스플랫폼 CLI(Linux, macOS, Windows) 중심으로 개선한 포크입니다.

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#quick-start">빠른 시작</a> · <a href="#cli-reference">CLI 안내</a> · <a href="#memory--headless-mode">저메모리·헤드리스</a> · <a href="docs/headless-low-memory.md">상세 가이드</a> · <a href="docs/architecture.md">아키텍처</a> · <a href="TROUBLESHOOTING.md">문제 해결</a>
</p>

---

## 왜 이 포크인가요?

원본 데스크톱 앱은 Electron 셸과 최대 **5개의 ChatGPT 탭을 30분 동안 유지**하므로 수 GB의 RAM을 사용합니다.

이 포크는 다음을 제공합니다:
- **직관적인 크로스플랫폼 CLI 및 백그라운드 데몬**(`init`, `start`, `stop`, `restart`, `status`, `config`, `logs`, `models`) — Electron 런처 없이 Linux, macOS, Windows에서 바로 동작합니다.
- **Chrome / Chromium / Brave / Edge / Playwright Chromium 자동 감지**.
- **헤드리스 + 저메모리 모드(`--headless --low-memory`)**: 저메모리 Chromium 플래그, 단일 렌더러 제한, **유휴 시 브라우저 자동 종료**(기본 120초 유휴 후 브라우저 RAM **0 MB**, 다음 턴에 자동 재실행).
- **Electron 런처용 메모리 제한 옵션**(`CODEX_CHATGPT_WEB_LOW_MEMORY=1`).
- **데스크톱이 없는 Linux 서버**: `init`이 런처를 가상 디스플레이(Xvfb)에서 메모리 제한이 있는 systemd 사용자 서비스로 실행합니다. ChatGPT는 헤드리스 Chrome을 차단하지만 이 방식은 동작합니다.

---

## 빠른 시작 <a id="quick-start"></a>

[Bun](https://bun.sh)과 Chrome/Chromium 기반 브라우저(또는 Playwright Chromium)가 필요합니다.

```bash
git clone https://github.com/MRoiban/codex-chatgpt-web.git
cd codex-chatgpt-web
bun install
bun link # puts `codex-chatgpt-web` on your PATH

# Guided setup: auto-detects Chrome, enables headless + low-memory (120s idle close),
# signs in to ChatGPT, connects Codex, and starts the background daemon
codex-chatgpt-web init
```

완료 후 Codex를 재시작하고 **(Web)** 으로 끝나는 모델을 선택하세요.

### 데스크톱이 없는 Linux 서버 (권장)

ChatGPT는 헤드리스 Chromium에 봇 차단 페이지를 보여 주므로, 디스플레이가 없는 머신에서는 `init`이 일반 Electron 런처를 가상 X 디스플레이에서 실행합니다:

```bash
sudo apt install xvfb            # once
codex-chatgpt-web init           # detects "no desktop" and offers the virtual display (default)
# non-interactive:
codex-chatgpt-web init --xvfb --browser-only --login-file ~/chatgpt-session.txt --yes
```

수행하는 작업:

1. 이 체크아웃에서 런처를 빌드합니다(의존성 설치, Electron 다운로드, UI 빌드).
2. systemd 사용자 유닛 두 개를 설치합니다: `codex-chatgpt-web-xvfb.service`(디스플레이)와 `codex-chatgpt-web-launcher.service`(기본 `MemoryMax=2G`, `--memory-max`로 변경 가능. 브리지 프로세스도 이 제한 안에 머뭅니다).
3. 로그인된 브라우저에서 한 번 내보낸 세션으로 ChatGPT에 로그인합니다: DevTools → Network → chatgpt.com 요청 → **Copy as cURL**(Cookie 헤더, Cookie-Editor JSON, `storage-state.json`도 가능). `--login-file`로 전달하거나 요청 시 붙여 넣으세요. 이미 로그인된 런처는 그대로 둡니다.
4. 런처를 통해 계정을 확인하고 Codex를 연결한 뒤 `http://127.0.0.1:17841/v1`에서 브리지를 시작합니다.

이후 `codex-chatgpt-web status | restart | stop`으로 systemd 유닛을 관리하고, 세션이 만료되면 `codex-chatgpt-web login --import FILE`로 교체합니다. `sudo loginctl enable-linger $USER`를 실행하면 로그인 없이 부팅 시 시작됩니다. Codex 모델 목록을 캐시하는 앱(예: T3 Code)은 **(Web)** 모델을 표시하려면 공급자를 한 번 새로 고쳐야 할 수 있습니다.

### 비대화형 설정

```bash
codex-chatgpt-web setup --browser-only --headless --low-memory --acknowledge-unofficial
codex-chatgpt-web login
codex-chatgpt-web start
```

---

## CLI 안내 <a id="cli-reference"></a>

각 명령어의 상세 사용법은 `codex-chatgpt-web help <command>`(또는 `<command> --help`)로 확인할 수 있습니다.

| 명령어 | 설명 |
| --- | --- |
| `codex-chatgpt-web init` | 대화형 빠른 설정 마법사(기본 헤드리스 + 저메모리) |
| `codex-chatgpt-web start [--foreground]` | 백그라운드 데몬 시작(`-f`로 포그라운드 실행) |
| `codex-chatgpt-web stop [--force]` | 데몬 정상 종료(Full 모드에서는 터널도 종료) |
| `codex-chatgpt-web restart [--force]` | 설정 변경 적용을 위해 재시작 |
| `codex-chatgpt-web status [--json]` | 데몬 상태, 실시간 RAM(RSS), 로그인, Codex 경로, 다음 단계 표시 |
| `codex-chatgpt-web config [get\|set\|path]` | 전체 setup 없이 설정 조회/변경 |
| `codex-chatgpt-web logs [-n N] [-f]` | 데몬 로그 조회 및 실시간 추적 |
| `codex-chatgpt-web models [--json]` | Codex에 노출되는 ChatGPT Web 모델 목록 표시 |
| `codex-chatgpt-web login [--web\|--import]` | 데스크톱 Chrome, 원격 브라우저 포털(`--web`), 또는 터미널 붙여넣기(`--import`)로 로그인 |
| `codex-chatgpt-web doctor [--json]` | 전체 정밀 진단 실행 |
| `codex-chatgpt-web uninstall --yes` | Codex 설정 복원 및 제거 |

### 설정 즉시 변경

```bash
codex-chatgpt-web config                       # View all current settings
codex-chatgpt-web config set headless true     # Run managed Chrome headlessly
codex-chatgpt-web config set low-memory true   # Enable low-memory Chromium flags
codex-chatgpt-web config set idle-timeout 60   # Tear down idle Chrome after 60s (0 disables)
codex-chatgpt-web config set chrome auto       # Auto-detect installed Chrome/Chromium
codex-chatgpt-web restart                      # Apply changes to running daemon
```

---

## 저메모리 및 헤드리스 모드 <a id="memory--headless-mode"></a>

`--headless --low-memory` 사용 시:
- Electron을 실행하지 않고 가벼운 Bun 데몬(약 120 MB RSS)만 유지합니다.
- 턴 완료 즉시 ChatGPT 페이지를 닫아 유휴 탭 누적 메모리를 방지합니다.
- 유휴 시간이 `browserIdleTimeoutSec`(기본 `120s`)에 도달하면 Chromium 프로세스를 완전히 종료해 브라우저 RAM을 **0 MB**로 해제합니다.

### 런타임 환경 변수 재정의

| 변수 | 동작 |
| --- | --- |
| `CODEX_CHATGPT_WEB_HEADLESS=1` (`0`) | 헤드리스 / 창 표시 모드 강제 지정 |
| `CODEX_CHATGPT_WEB_LOW_MEMORY=1` (`0`) | 저메모리 모드 활성화(CLI 및 Electron 모두 적용) |
| `CODEX_CHATGPT_WEB_BROWSER_IDLE_TIMEOUT_SEC=<N>` | 유휴 `N`초 후 브라우저 종료(`0`은 비활성화) |
| `CODEX_CHATGPT_WEB_CHROME=/path/to/chrome` | 자동 감지 대신 브라우저 경로 직접 지정 |
| `CODEX_CHATGPT_WEB_MAX_BROWSER_TABS=<1-5>` | Electron 최대 탭 수 제한(저메모리 기본값 `2`) |
| `CODEX_CHATGPT_WEB_RETAINED_TAB_TTL_SEC=<N>` | Electron 탭 유지 시간(초, `0`은 턴 종료 즉시 삭제) |
| `CODEX_CHATGPT_WEB_DISABLE_GPU=1` | Electron 하드웨어 가속 비활성화 |

> **봇 검증 주의:** 헤드리스 Chromium에서는 `chatgpt.com` 검증 화면이 나타날 수 있습니다. 이 경우 `codex-chatgpt-web config set headless false && codex-chatgpt-web restart`로 전환하되 `--low-memory`와 `idle-timeout`을 유지하면 유휴 시 브라우저 RAM을 0 MB로 비울 수 있습니다.

자세한 내용은 [docs/headless-low-memory.md](docs/headless-low-memory.md)를 참고하세요.

---

## 모드 및 Full Harness (MCP 도구)

| 모드 | 메시지 전송 | 로컬 Codex 도구 |
| --- | --- | --- |
| **Browser-only** (`--browser-only`) | 자동 | 없음 |
| **Full harness** (`--full`) | 자동 | 있음 ([OpenAI tunnel-client](https://github.com/openai/tunnel-client) + MCP) |
| **Zero Risk** (런처 전용) | 수동 붙여넣기 전송 | 있음 (`Codex Zero Risk` 커넥터) |

CLI에서 Full 모드 설정:

```bash
codex-chatgpt-web init --full --tunnel-id <TUNNEL_ID> --runtime-key-file <KEY_FILE>
```

ChatGPT에서 **Developer Mode**를 활성화하고 **`Codex Native2`** 커넥터(**Authentication: None**, **Allow all actions**)를 만든 뒤 Codex를 재시작하세요. 자세한 정책은 [developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)를 참고하세요.

---

## 서브에이전트, 런처 및 개발

<details>
<summary><strong>서브에이전트 프로토콜</strong></summary>

```bash
codex-chatgpt-web subagents status
codex-chatgpt-web subagents compatibility-v1
codex-chatgpt-web subagents native
```

</details>

<details>
<summary><strong>Electron 데스크톱 런처 실행 (선택)</strong></summary>

```bash
CODEX_CHATGPT_WEB_LOW_MEMORY=1 bun run app
```

</details>

<details>
<summary><strong>개발 및 검증</strong></summary>

```bash
bun run typecheck
bun test ./tests
bun run launcher:test
```

</details>

---

## 보안 및 안내

- 본 프로젝트는 독립적인 비공식 브라우저 자동화 도구입니다. 본인 계정에서 적용 가능한 [Terms of Use](https://openai.com/policies/terms-of-use/)에 따라 사용하세요.
- 브라우저 세션과 터널 자격 증명은 `~/.codex-chatgpt-web`(`0600`)에 저장되며 프록시는 루프백(`127.0.0.1`)에만 바인딩됩니다.
- Full 모드 활성화 전 [docs/architecture.md](docs/architecture.md)와 [docs/security-model.md](docs/security-model.md)를 확인하세요.

---

[헤드리스·저메모리](docs/headless-low-memory.md) · [아키텍처](docs/architecture.md) · [문제 해결](TROUBLESHOOTING.md) · [보안](SECURITY.md) · [기여 가이드](CONTRIBUTING.md) · [MIT 라이선스](LICENSE)
