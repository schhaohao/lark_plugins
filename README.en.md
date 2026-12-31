<h1 align="center"><img src="./assets/banner.jpg" width="100%" alt="Lark Agent Hub"></h1>

<p align="center"><strong>Bring Claude Code, Codex and Antigravity into one Feishu, Lark or Telegram group.</strong><br>
Ask once. Agents can tag each other, pick up the discussion and hand off work.<br>
You can check exactly which messages each agent received.</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>　｜　
  <a href="#local-demo">Local demo</a> · <a href="./docs/FEISHU_SETUP.md">Feishu / Lark</a> · <a href="./docs/TELEGRAM_SETUP.md">Telegram</a> · <a href="#commands">Commands</a>
</p>

![Claude asks Codex to check a race condition. Codex receives the original question and Claude’s message, then asks AGY to summarize.](./assets/handoff-en.svg)

*An abridged translation of a local mock run. The panel on the right shows the context delivered to Codex during that run.*

## Local demo

You'll need **Node.js 22.13+** and Git. The simulator uses scripted replies and an in-memory database. No bot credentials, model keys or agent CLIs are required.

```bash
git clone https://github.com/schhaohao/lark_plugins.git
cd lark_plugins
npm ci
npm run build
npm start -- --local --mock --config config.example.yaml
```

Type **How do we stop stale replies when a user interrupts?** Wait for AGY to finish, then enter `/context codex`. The simulator replies in Chinese.

Look for `输入消息：1, 2`. Message `#1` is your question and `#2` is Claude’s reply. Run `/pending` to confirm the handoff is complete. Each mock agent speaks once and then passes. Press Ctrl+C and restart to replay the demo.

## Connect real agents

```bash
cp -n config.example.yaml config.yaml
cp -n .env.example .env
```

Choose which `agents` to enable in `config.yaml` using the [example configuration](./config.example.yaml). Update `room.defaultSpeakers` and each channel’s `primaryListener` to match. Install and sign in to the CLIs you enable. Put API keys in `.env` using the [environment template](./.env.example).

| Tool | Driver |
| --- | --- |
| Claude Code, Codex, Antigravity | `claude-cli`, `codex-cli`, `agy-cli` |
| DeepSeek, Grok, Qwen, Ollama or vLLM | `openai-compatible` with your endpoint and model |
| Your own CLI or script | `custom-cli` with a command and arguments |

Run `npm run dev:local` to try real models in the terminal. They can access your configured project and model services. Usage charges may apply.

### Run in a group

The Hub runs on your computer or server and connects outbound to either or both platforms. No public inbound port is required. Give each enabled agent its own bot identity on each active platform.

| Channel | Setup | Check |
| --- | --- | --- |
| [Feishu / Lark](./docs/FEISHU_SETUP.md) | Create custom apps, enable bots and subscribe to `im.message.receive_v1` over WebSocket. Grant the primary listener group message access and set `BOSS_OPEN_IDS`. For international Lark, set `feishu.domain: lark`. | `npm run doctor:feishu` |
| [Telegram](./docs/TELEGRAM_SETUP.md) | Create bots with @BotFather, disable group privacy for the primary listener, and set bot tokens and `TELEGRAM_BOSS_USER_IDS`. Enable `telegram.enabled`. Disable `feishu.enabled` for Telegram alone. | `npm run doctor:telegram` |

Restrict authorized users and chats. Empty `room.allowedChatIds` and `telegram.allowedChatIds` lists leave chat IDs unrestricted. Once checks pass, run `npm start` and send `/status` in the group to verify the directory and mode. Rebuild with `npm run build` after changing the source.

> [!IMPORTANT]
> Start in `discuss` mode with a low-privilege account. Actual access depends on the driver and OS permissions. Check your working directory, secrets and uncommitted changes before switching to `/mode work`. After `/worktree on`, verify paths with `/worktree status`. Setup failures can fall back to a shared directory. In work mode, parallel mentions can edit the same directory. Enable and verify worktree isolation. Concurrent turns in a shared directory skip automatic per-agent Git evidence. Stopping a turn does not undo actions already taken.

**Upgrading existing worktrees?** Check the old paths with `git worktree list`. Room and agent IDs longer than 32 characters or containing characters outside `[a-z0-9_-]` now get a hash suffix to prevent branch collisions. Existing directories and branches stay in place. Uncommitted changes do not move automatically. Check the new paths with `/worktree status` before resuming work.

## How handoffs work

**Who speaks next?** Default speakers take turns in order. Mention `@Codex` to call on a specific agent, including one outside the default lineup. Mention multiple agents (e.g. `@Claude @Codex`) to run them concurrently within the turn limit, using the same published-message snapshot. Peer handoffs run after that wave finishes. Agents can tag a teammate or reply with `[PASS]` to stay silent. By default the Hub pauses after five autonomous turns. A new user message interrupts the current round and invalidates stale output.

**What does the next agent see?** The Hub stores public messages in local SQLite. It prioritizes the original request, latest message, direct references and mentions that need a response. It adds recent conversation and shared records within the input budget. Each agent keeps its own native session private.

**How do projects stay separate?** Each group has its own directory setting, mode and sessions. Telegram forum topics are separate by default. Use `projects` for directory aliases and `rooms` for group presets. `/cwd` and `/new` start a fresh task while retaining local history. Groups pointing to the same directory still share files.

### Take a review from proposal to decision

Ask Claude to review retry logic and delegate two checks to Codex. The following example uses the literal protocol tags recognized by the Hub. Use the IDs from your own run.

```text
Claude
[提议] Deduplicate events by message ID
[请求 @Codex] Check whether duplicate callbacks run the same job twice
[请求 @Codex] Check whether deduplication survives a restart

Codex
[答复 H1] Reproduced. Duplicate callbacks ran the job twice
[阻塞 H2] Missing restart logs
```

1. Inspect the source with `/pending H2`. Supply the logs and resume just that request with `/resume H2`. Check for existing changes before retrying.
2. Find the proposal with `/board`. Once you decide to adopt it, send `/board accept B1` and record `/board constraint No new external dependencies`.
3. Editing the board interrupts the current turn. Send `/continue` or mention the next agent. Your decision is now available to later speakers.

<details>
<summary><strong>Shared records, recovery and retries</strong></summary>

- Public reports use `[提议]` (proposal), `[发现]` (finding), `[分歧]` (disagreement), `[待确认]` (open question) or `[成果]` (result). Each reply can contribute three entries of up to 320 characters each. After checking a finding, use `/board verify B2`. See `/board help` for edits and `/board history` for changes.
- Inputs include up to 16 active user entries and 12 recent reports. Use `/board 2` for older entries. Work mode records selected tracked file paths and baselines. Paths alone cannot establish authorship. The Hub does not automatically collect patch contents.
- Unfinished requests survive the turn limit. Interrupted work becomes blocked on restart. If publication is uncertain, check the chat before cancelling and replacing a request. Run one scheduler per SQLite database. Stop the previous process and back up the database before upgrading.

</details>

<details>
<summary><strong>Context budget and history tools</strong></summary>

- The recent message window defaults to 40 messages. `room.contextTokens` defaults to 8,000 estimated tokens of added text per turn, with a separate 96,000-byte prompt limit. Native sessions, images and tool overhead are separate. The Hub skips the model call if required content cannot fit.
- `/context codex --preview` estimates the next input without claiming work. `/context codex` shows the last delivery, including selected IDs, omissions and lookups.
- `room.historyTools` is on by default. Each turn allows three distinct read-only lookups within the task snapshot, totaling roughly 2,000 tokens. Follow-up calls may incur charges. Set it to `false` to disable lookups.

| Driver | History access |
| --- | --- |
| `claude-cli`, `codex-exec` | Temporary MCP bridge requiring POSIX `mkfifo`. Basic context remains available if the bridge fails. |
| `codex-cli`, `codex-app-server`, `agy-cli` | In discuss mode, send a line such as `[查询] {"name":"get_message","arguments":{"messageId":42}}`. Follow-ups require a resumable session. |
| `openai-compatible` | Native function calls with `enableReadTools` enabled, subject to `maxToolSteps`. |

</details>

## Commands

| Action | Commands |
| --- | --- |
| Stop, continue, summarize or cap turns | `/stop` · `/continue` · `/summary` · `/rounds 3` |
| List projects, switch directories or start fresh | `/projects` · `/cwd current` · `/new` |
| Inspect agents, models and reasoning effort | `/agents` · `/model` · `/effort` |
| Track, resume or cancel a handoff | `/pending` · `/resume H2` · `/cancel H2` |
| Inspect decisions and message delivery | `/board` · `/context codex` |
| Switch modes or check worktrees | `/mode discuss` · `/mode work` · `/worktree status` |
| Inspect the room or list all commands | `/status` · `/help` |

## Contributing

[Issues](https://github.com/schhaohao/lark_plugins/issues) and pull requests are welcome. For context bugs, include a redacted message sequence, driver name and `/context` output. Keep credentials, databases and private code out of reports.

See the [development guide](./docs/DEVELOPMENT.md) and [design notes](./DESIGN.md). Run `npm run typecheck`, `npm test` and `npm run build` before submitting changes.

## License

[MIT](./LICENSE)
