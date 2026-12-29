# lark_plugins

<p align="center">
  <a href="./README.md">中文</a> | <strong>English</strong>
</p>

> **Bring Claude Code, OpenAI Codex CLI, Google Antigravity (`agy`), DeepSeek, Grok, Harness, and any N AI Agents into the same Feishu/Lark or Telegram group chat — building a real "1 Boss + N AI Teammates" multi-project engineering room.**

![Status](https://img.shields.io/badge/status-Multi--Channel%20N--Agent%20Ready-brightgreen)
![Platforms](https://img.shields.io/badge/platforms-Feishu%20%2F%20Lark%20%7C%20Telegram-0088cc)
![Agents](https://img.shields.io/badge/agents-Claude%20%7C%20Codex%20%7C%20AGY%20%7C%20DeepSeek%20%7C%20Grok%20%7C%20Custom%20CLI-purple)
![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933)

## Vision

Most existing "Feishu/Lark + Coding Agent" bridges are **1-on-1 mobile remote controls for a single terminal**. Even if you add multiple bots to the same Feishu group, Feishu intentionally drops bot-to-bot message events — so agents cannot see what each other says or collaborate like real teammates.

**`lark_plugins`** takes a fundamentally different approach:
Create a project group chat in Feishu/Lark where **you are the Boss**, and **Claude, Codex, AGY, DeepSeek, Grok, Harness, … are your N AI teammates**. Drop a requirement directly into the group (without even needing to `@` anyone): every teammate sees your message and each other's messages, debates trade-offs according to their specialized roles, challenges assumptions, and once you approve, switches into execution mode to write code, run tests, and review diffs in isolated Git worktrees.

Better yet, **the same set of Feishu bots can join as many project groups as you want**: Group A stays bound to Repo A while Group B stays bound to Repo B, with working directories, transcripts, cursors, and agent sessions completely isolated per `chat_id`.

> 📘 Documentation:
> - **[docs/FEISHU_SETUP.md](./docs/FEISHU_SETUP.md)** — Step-by-step Feishu/Lark multi-bot setup, one-click permission JSON, WebSocket onboarding, and 6-step verification checklist (Chinese)
> - **[docs/TELEGRAM_SETUP.md](./docs/TELEGRAM_SETUP.md)** — Step-by-step Telegram `@BotFather` multi-bot setup, disabling Privacy Mode, Forum Topics project isolation, and proxy guide (Chinese)
> - **[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)** — Layered architecture, SQLite schema, `FloorController` invariants, and custom driver plugin guide (Chinese)
> - **[DESIGN.md](./DESIGN.md)** — Market pain points, product differentiators, and full architecture RFC (Chinese)

---

## Key Highlights

- **Extensible N-Agent Driver Registry**:
  - Not hardcoded to 3 bots — configure 3, 5, or 10+ agents under `agents:` in `config.yaml`, even multiple personas powered by the same backend;
  - 5 built-in drivers out of the box: `claude-cli`, `codex-cli`, `agy-cli`, **`openai-compatible`** (one-config integration for **DeepSeek, Grok (xAI), Qwen, Kimi, OpenRouter, Ollama / vLLM**, complete with sandboxed read-only workspace tools jailed strictly inside the room's `cwd`), and **`custom-cli`** (plug in **Harness, Gemini CLI, Aider, or any custom script** via config), plus `registerDriver()` for code-level plugins.
- **Multi-Project Group Isolation (One Hub, Many Repos)**:
  - Invite the exact same set of Feishu bots into 10+ project groups without creating duplicate Feishu apps;
  - Configure `projects:` short aliases (type `/cwd payment` on mobile to bind a room and automatically reset stale sessions) and optional per-group `rooms:` presets (`cwd`, `mode`, `defaultSpeakers`).
- **Real Group Chat UX + Core Speakers / Bench Roster**:
  - Independent Feishu bot avatars, throttled streaming cards, Boss messages without `@`, and native blue `<at>` mentions between AI colleagues;
  - In larger groups, set `defaultSpeakers` for the core discussion squad while bench agents (e.g., Grok red-team or DeepSeek advisor) silently keep full group memory and jump in immediately whenever `@` mentioned.
- **Local Group Bus + Human-like Floor Controller**:
  - Single-process SQLite `GroupBus` bypasses Feishu's bot-to-bot event wall; per-bot read cursors feed only incremental unseen messages to save tokens;
  - Explicit `@` priority + sequential handoff + lazy card creation so `[PASS]` produces **zero** empty cards + `epoch_id` instant Boss preemption + `maxAutoTurns` circuit breaker.
- **Two-Stage Workflow + Git Worktree Isolation**:
  - Defaults to `discuss` mode (read-only analysis & debate); once you decide, run `/mode work` and `/worktree on` so each agent edits code in its own branch `lark/<room>/<botId>` with zero file collisions.
- **Multi-Channel Support (Feishu/Lark + Telegram)**:
  - Run **Feishu only**, **Telegram only**, or **both channels simultaneously** on the exact same local `GroupBus` and `FloorController`;
  - Feishu uses WebSocket long connections + interactive cards; Telegram uses `grammY` long polling + 1-second throttled streaming edits + safe HTML rendering + **Forum Topics per-topic project isolation** — zero public IP or webhook required on either platform.
- **Image & File Attachment Passthrough (Feishu + Telegram)**:
  - Drop error screenshots or files straight into the group; attachments download locally and pass through to all agents (native `-i` for Codex, vision `image_url` for `openai-compatible`, local file paths for Claude/AGY).
- **Zero Public Server + Preflight Doctor**:
  - Runs directly on your local machine, reuses your existing local CLI subscriptions, and includes `npm run doctor`, `npm run doctor:feishu`, and `npm run doctor:telegram` (auto-checks Telegram Privacy Mode status on your primary listener).

---

## Quick Start

### Prerequisites

- **Node.js >= 22.13** (Node 24 recommended; uses native `node:sqlite` with zero C++ native build steps)
- Whatever local CLIs (`claude` / `codex` / `agy` / `harness`) or API keys (`DEEPSEEK_API_KEY` / `XAI_API_KEY`) you choose to enable

```bash
npm install
```

### Option A: Try the Local Terminal Group Simulator First (No Feishu Setup Needed)

```bash
# 1. Zero-token mock demo (try multi-agent debate, @handoff, [PASS], /cwd, /agents, /status)
npm run dev:mock

# 2. Real local simulator (drives your actual local claude / codex / agy / API agents)
npm run dev:local
```

### Option B: Connect Real Feishu / Lark Multi-Project Groups

#### 1. Create One Feishu Custom App per Enabled Agent
In the [Feishu Open Platform](https://open.feishu.cn/app) (or Lark Open Platform), create a Custom App for each agent you want in the group (e.g., `Claude`, `Codex`, `AGY`, `DeepSeek`, `Grok`):
1. Enable the **Bot** capability (upload distinct avatars so teammates are visually distinct in chat);
2. Grant base permissions: `im:message`, `im:message:send_as_bot`, `im:message.group_at_msg:readonly`, `im:resource`;
3. **No-`@` Boss listening**: for ONE designated primary listener app (default `agy`), also grant `im:message.group_msg` (read all group messages);
4. Under **Events & Callbacks**, select **Receive events via persistent connection (WebSocket)** and subscribe to `im.message.receive_v1`;
5. Publish the apps, create your project group chats ("Project A", "Project B", …), and invite the bots.

#### 2. Configure, Run Doctor, and Start

```bash
cp .env.example .env
cp config.example.yaml config.yaml
# Enable desired agents, configure `projects` aliases and `rooms` presets in config.yaml
# Fill in Feishu App credentials, API keys (if any), and BOSS_OPEN_IDS in .env

npm run doctor:feishu   # Verify local CLIs, paths, and live Feishu bot auth
npm run dev             # Start the multi-bot WebSocket hub
```

> Full permission JSON templates and troubleshooting guide: **[docs/FEISHU_SETUP.md](./docs/FEISHU_SETUP.md)**.

### Option C: Connect Real Telegram Multi-Project Groups

1. Message `@BotFather` with `/newbot` to create one bot per enabled agent and add their tokens to `.env`;
2. Run `/setprivacy` → choose your `telegram.primaryListener` (default `AGY`) → select **`Disable`** so Boss can speak without `@`;
3. Set `telegram.enabled: true` in `config.yaml` (can run alongside Feishu or standalone);
4. Run doctor and start:
   ```bash
   npm run doctor:telegram   # Verify all bot tokens & primary listener privacy mode
   npm run dev               # With proxy: NODE_USE_ENV_PROXY=1 npm run dev
   ```

> Full setup, Forum Topics multi-project workflow, and troubleshooting: **[docs/TELEGRAM_SETUP.md](./docs/TELEGRAM_SETUP.md)**.

---

## Group Chat Commands

| Command | Description |
| :--- | :--- |
| Plain message (no `@`) | Core speakers (`defaultSpeakers`) discuss sequentially in order |
| `@AgentName` | Wake only the mentioned teammate(s), including bench agents |
| Send image / file | Auto-downloads and forwards attachments to all teammates |
| `停` / `/stop` | Immediately abort active agent turn and clear pending queue |
| `继续` / `/continue` | Resume autonomous discussion after hitting the round cap |
| `总结` / `/summary` | Ask the primary teammate to summarize agreements, open debates, and next steps |
| `/cwd <path \| alias>` | Bind **this group** to an isolated project directory (auto-resets this room's sessions) |
| `/projects` | List configured project directory aliases |
| `/agents` | List all enabled AI teammates, their drivers, and core/bench roles |
| `/mode discuss` \| `/mode work` | Switch between read-only discussion and authorized code-editing mode |
| `/worktree on\|off\|status\|clean` | Toggle, inspect, or clean per-agent Git Worktree branch isolation |
| `/rounds <1-30>` | Dynamically adjust max autonomous turns per Boss prompt (default `5`) |
| `/new` | Clear all agent sessions in this group and start a fresh topic |
| `/status` / `/help` | Show current room `chat_id`, `cwd`, mode, worktree, sessions, or command reference |

---

## Project Structure

```text
src/
├── index.ts                      # Entrypoint (Feishu mode / --local / --mock / --room)
├── doctor.ts                     # `npm run doctor` & `--check-feishu` preflight checker
├── config.ts                     # Zod-validated N-Agent + projects + rooms loader
├── store.ts                      # Native Node SQLite store (chat_id-isolated GroupBus/sessions/cursors)
├── prompts.ts                    # Dynamic N+1 teammate handbook, incremental feeds, [PASS] & @parser
├── floor-controller.ts           # Turn scheduler (epoch_id preemption, core/bench, handoff, circuit breaker)
├── worktree.ts                   # Per-(chat_id, bot_id) Git Worktree isolation manager
├── adapters/
│   ├── index.ts                  # Pluggable Driver Registry (5 built-in drivers + registerDriver)
│   ├── claude.ts                 # `claude-cli` stream-json adapter
│   ├── codex.ts                  # `codex-cli` exec --json / resume / -i image adapter
│   ├── agy.ts                    # `agy-cli` stream-json adapter (agy 1.6+ nested schema)
│   ├── openai-compatible.ts      # Universal SSE streaming adapter (DeepSeek / Grok / Qwen / Ollama + Vision)
│   ├── workspace-tools.ts        # Sandboxed read-only workspace tools (list_files / read_file / grep_search)
│   ├── custom-cli.ts             # Generic external CLI / Harness / script adapter
│   └── mock.ts                   # Deterministic mock adapter for demos & tests
├── feishu/
│   ├── gateway.ts                # Multi-bot Feishu WSClient manager, whitelist, dedup, attachments, <at>
│   └── card-streamer.ts          # Throttled streaming card updater with 24KB rollover & silent recall
├── telegram/
│   ├── gateway.ts                # Multi-bot Telegram (grammY) long polling, dedup, whitelist, attachments, Topics
│   └── streamer.ts               # 1s throttled streaming edits, safe HTML, 3900-char chunking, 429 backoff
└── channels/
    └── composite-transport.ts    # Multi-channel router (`tg:...` -> Telegram, default -> Feishu)
```

---

## Roadmap

- [x] Competitive research, Feishu multi-bot verification, and architecture RFC ([DESIGN.md](./DESIGN.md))
- [x] **Phase 1 (MVP)**: Multi-bot WebSocket hub + `GroupBus` + `FloorController` + streaming cards + local simulator
- [x] **Phase 1.5 (Extensible Architecture)**: Dynamic N-Agent Driver Registry (`claude-cli` / `codex-cli` / `agy-cli` / `openai-compatible` with sandboxed read tools / `custom-cli`) + multi-project `projects`/`rooms` isolation + core/bench roster
- [x] **Phase 2 (Concurrent Engineering & Multi-Channel)**: Git Worktree isolation (`/worktree`) + image/file attachment passthrough + **Full Telegram multi-bot support (`grammY` long polling + throttled streaming + Forum Topics isolation)** + `npm run doctor` (Feishu & Telegram live checks) + bilingual & setup docs
- [ ] **Phase 3**: Persistent bidirectional streams (`stream-json` / `codex app-server`) for sub-second latency + interactive Feishu approval cards (ACP) + external NPM driver plugin discovery

## License

MIT
