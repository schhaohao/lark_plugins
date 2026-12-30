# 开发者与架构指南（Development Guide）

本文档面向项目维护者与二次开发者，完整说明 `lark_plugins` 的模块架构、状态机不变量、SQLite 数据模型、驱动插件开发方式以及测试规范。

---

## 一、系统分层与核心数据流

整个系统运行在**单一本地 Node.js 进程**中，通过清晰的四层边界将“消息渠道”、“群聊调度”、“持久存储”和“异构 AI 驱动”彻底解耦：

```mermaid
sequenceDiagram
    participant Boss as 老板 (飞书群 / 本地终端)
    participant GW as FeishuGateway / LocalTransport
    participant Store as HubStore (node:sqlite)
    participant FC as FloorController
    participant WT as WorktreeManager
    participant Adapter as AgentAdapter (Driver)

    Boss->>GW: 发送消息 / 截图 / 指令
    GW->>Store: markEventProcessed(message_id) 原子去重
    GW->>FC: handleBossMessage(input) (飞书侧 3s 内异步 ACK)
    FC->>Store: bumpEpoch(chatId) & appendMessage(boss)
    FC->>FC: abort 旧任务 + 确定目标队列 (@优先 或 defaultSpeakers)
    loop 依次出队执行（受 maxAutoTurns 与 epoch_id 保护）
        FC->>Store: getMessagesSince(chatId, botCursor)
        opt worktreeEnabled && mode === 'work'
            FC->>WT: ensureBotWorktree(cwd, chatId, botId)
        end
        FC->>Adapter: runTurn({ prompt, sessionId, cwd, mode, attachments, signal })
        Adapter-->>FC: AsyncIterable<AgentTurnEvent>
        Note over FC,GW: 懒建卡：缓冲前几个字符确认非 [PASS] 后才创建飞书流式卡片
        FC->>GW: startTurnStream / update (350ms 节流) / finish
        FC->>Store: setAgentSession & appendMessage(bot) & setBotCursor
        FC->>FC: 解析回复中的 @同事，插队到队首接力
    end
```

### 目录职责总览

| 路径 | 职责 |
| :--- | :--- |
| `src/types.ts` | 全局领域类型定义（`BotId = string`、`DriverType`、`RoomState`、`Attachment`、`AgentAdapter`、`MessageTransport`） |
| `src/config.ts` | YAML + `.env` 环境变量展开、Zod 强校验、`~` 路径解析、`projects` 别名与 `rooms` 预设加载 |
| `src/store.ts` | 基于 Node 24 原生 `node:sqlite` 的持久化存储与自动兼容列迁移 |
| `src/prompts.ts` | 动态 N+1 人群员工手册、增量消息块构建、`[PASS]` 与前缀检测、`@mention` 解析 |
| `src/floor-controller.ts` | 核心群聊调度状态机、老板打断、主力/替补席队列、斜杠指令路由、Worktree 集成 |
| `src/worktree.ts` | Git Worktree 创建、状态检查、安全清理（按 `chat_id/bot_id` 隔离分支） |
| `src/adapters/index.ts` | 可插拔驱动注册表（`registerDriver` / `createAdapterForBot`） |
| `src/adapters/runner.ts` | 带 `AbortSignal` 强杀保护的 JSONL/文本子进程行流执行器 |
| `src/adapters/claude.ts` | `claude-cli` 驱动与 `stream-json` 事件解析器 |
| `src/adapters/codex.ts` | `codex-cli` 驱动（默认优先走常驻 `codex app-server`，失败自动回退 `codex exec`） |
| `src/adapters/codex-app-server.ts` | 常驻 `codex app-server --stdio` JSON-RPC 2.0 客户端（`source = 'vscode'` 同步进 Codex 桌面端 + 逐 token 流式 + `turn/interrupt`） |
| `src/adapters/agy.ts` | `agy-cli` 驱动与 `stream-json` 事件解析器 |
| `src/adapters/openai-compatible.ts` | OpenAI-compatible SSE 流式驱动（DeepSeek / Grok / Qwen / Ollama，支持 Vision & Function Calling） |
| `src/adapters/workspace-tools.ts` | 严格限定在当前群 `cwd` 内的沙箱只读工具（`list_files` / `read_file` / `grep_search`） |
| `src/adapters/custom-cli.ts` | 通用外部 CLI / Harness 驱动（支持 `{{cwd}}` / `{{mode}}` / `{{session_id}}` / `{{prompt}}`） |
| `src/feishu/gateway.ts` | 动态 N 条飞书 `WSClient` 托管、自动探测 `bot/v3/info`、白名单校验、附件下载、`<at>` 双向映射 |
| `src/feishu/card-streamer.ts` | 飞书节流交互卡片更新器（350ms 防抖、24KB 自动分段续卡、撤回与中止状态） |
| `src/telegram/gateway.ts` | 动态 N 个 Telegram Bot (`grammY`) 长轮询托管、自动探测 `getMe().can_read_all_group_messages`、去重、白名单、附件下载、Forum Topics 隔离 |
| `src/telegram/streamer.ts` | Telegram 1s 节流流式编辑、安全 HTML 渲染与纯文本降级、3900 字自动拆条、429 `retry_after` 退避 |
| `src/channels/composite-transport.ts` | 多渠道路由层（按 `chatId` 前缀分发至 Feishu 或 Telegram） |
| `src/local-transport.ts` | 本地终端多色模拟器（`--local` / `--mock`） |
| `src/doctor.ts` | `npm run doctor` / `doctor:feishu` / `doctor:telegram` 上线前体检工具 |

---

## 二、SQLite 数据模型（`src/store.ts`）

所有数据均按 `chat_id` 彻底隔离，使用 WAL 模式支持多群并发读写：

1. **`room_state`**（主键：`chat_id`）
   - 字段：`cwd`、`mode`（`discuss|work`）、`worktree_enabled`、`epoch_id`、`max_auto_turns`、`paused`、`updated_at`。
   - 每个飞书群独立维护自己的项目目录和开关状态。
2. **`room_messages`**（自增主键：`id`，索引：`(chat_id, id)`）
   - 字段：`chat_id`、`feishu_message_id`、`sender_role`、`sender_name`、`content`、`mentions_json`、`attachments_json`、`epoch_id`、`created_at`。
   - 即本地 `GroupBus` 共享群聊流水账。
3. **`bot_cursors`**（联合主键：`(chat_id, bot_id)`）
   - 字段：`last_seen_msg_id`。
   - 每次调度某 Agent 时仅拉取 `id > last_seen_msg_id` 的增量消息，避免重复喂历史记录。
4. **`agent_sessions`**（联合主键：`(chat_id, bot_id)`）
   - 字段：`session_id`、`updated_at`。
   - 存储底层 CLI 的 session/thread/conversation ID 用于 `--resume`；切换 `/cwd` 或开启 `/worktree` 时自动清理当前群的记录。
5. **`processed_events`**（主键：`event_key`）
   - 以飞书 `message_id` 做 `INSERT OR IGNORE` 原子去重，防止同一条 `@` 多机器人的消息被多个 `WSClient` 重复入库。

---

## 三、FloorController 状态机核心不变量

修改调度逻辑时请务必保持以下 5 条不变量：

1. **`epoch_id` 单调递增抢占**：
   - 老板每次发新消息、`/stop`、`/new`、`/cwd` 时必定 `bumpEpoch(chatId)` 并调用 `activeAbort.abort()`；
   - 任何 Agent 异步流结束时，必须重新从 `HubStore` 读取最新 `epochId`，若与启动时不一致则**直接丢弃输出，禁止写库、禁止推送接力**。
2. **懒建卡实现 `[PASS]` 零刷屏**：
   - 收到 `delta` 时先通过 `mightStillBePassPrefix(accumulated)` 判断；在确认不是 `[PASS]` 前不调用 `transport.startTurnStream()`；
   - 若最终识别为 `[PASS]`，则静默推进该 Bot 的 `bot_cursor`（防止下次重复读同一批消息），不增加 `autoTurnCount`，且若之前因 `tool_start` 创建过卡片则调用 `stream.cancel()` 自动撤回。
3. **主力与替补席解耦**：
   - 老板免 `@` 发言时，仅把 `rooms[chatId].defaultSpeakers ?? room.defaultSpeakers` 入队；
   - 任何其他已启用的下属都在替补席上，一旦被老板或主力同事 `@` 到，立刻入队并获得该群从其上次游标以来的完整增量上下文。
4. **单群串行、多群并行**：
   - 同一个 `chat_id` 内通过 `drainPromise` 串行执行发言队列（保证后发言者看得到前一位刚说的话）；
   - 不同 `chat_id` 拥有完全独立的 `ChatRuntime`，多个项目群可并行推进互不阻塞。
5. **Worktree 仅在 `work` 模式激活**：
   - `discuss` 模式下所有下属共享主仓库只读视角；切到 `/mode work` 且开启 `/worktree on` 时，才为每个下属自动创建并切换到 `<repo>/.lark-worktrees/<chatId>/<botId>`（分支 `lark/<chatId>/<botId>`）。

---

## 四、扩展开发指南

### 1. 零代码接入新 Agent（推荐优先）

- **OpenAI 兼容 API（DeepSeek / Grok / Qwen / Kimi / OpenRouter / Ollama / vLLM）**：直接在 `config.yaml` 的 `agents:` 下新增条目并设 `driver: "openai-compatible"`。
- **任意外部 CLI / Harness / 脚本**：设 `driver: "custom-cli"`，配置 `command` 与 `extraArgs`（可用 `{{cwd}}`、`{{mode}}`、`{{session_id}}`、`{{prompt}}`）。

### 2. 用代码编写并注册自定义驱动插件

实现 `AgentAdapter` 接口并在启动前调用 `registerDriver()`：

```ts
import { registerDriver } from './adapters/index.js';
import type { AgentAdapter, AgentTurnEvent, AgentTurnParams, BotConfig } from './types.js';

class MyCustomAgentAdapter implements AgentAdapter {
  public readonly id: string;
  public readonly driver = 'my-custom-driver' as const;

  constructor(private readonly botConfig: BotConfig) {
    this.id = botConfig.id;
  }

  async *runTurn(params: AgentTurnParams): AsyncIterable<AgentTurnEvent> {
    yield { type: 'session', sessionId: params.sessionId || `sess-${this.id}` };
    if (params.signal.aborted) return;
    yield { type: 'delta', text: `Working in ${params.cwd} (${params.mode})...` };
    yield { type: 'final', text: `Done in ${params.cwd}` };
  }
}

registerDriver('my-custom-driver', (cfg) => new MyCustomAgentAdapter(cfg));
```

随后在 `config.yaml` 中将对应下属的 `driver` 设为 `"my-custom-driver"` 即可生效。

### 3. 新增群聊快捷指令

在 `src/floor-controller.ts` 的 `tryHandleCommand()` 中添加正则/关键字匹配，使用 `this.transport.sendNotice(...)` 回复操作结果，并同步补充 `/help` 文案与单元测试。

---

## 五、常用开发与验证命令

```bash
npm run typecheck      # TypeScript 严格类型检查
npm run build          # 编译输出至 dist/
npm test               # 运行 Node 原生单元测试与集成测试（test/*.test.ts）
npm run doctor         # 检查本机环境、配置、CLI 与项目目录
npm run doctor:feishu  # 额外在线校验所有启用的飞书应用凭证与 open_id
npm run doctor:telegram # 额外在线校验所有启用的 Telegram Bot Token 与隐私模式状态
npm run dev:mock       # 零 Token 本地终端模拟多 Agent 群聊
npm run dev:local      # 本地终端驱动真实 CLI / API（支持 --room <id> 模拟不同群）
```

### 文档同步约定
- **双语 README 同步**：本项目同时维护中文主页 [README.md](../README.md) 与英文主页 [README.en.md](../README.en.md)。后续新增功能、驱动、斜杠指令或里程碑变更时，请务必**同步更新中英文两份 README**，保持内容一致。

### 测试覆盖要求
新增功能或修复 Bug 时请同步补充 `test/*.test.ts` 用例：
- 纯解析逻辑（如 CLI JSONL、SSE 流、提示词与 `@` 匹配）直接写单元测试；
- 群聊调度、多群隔离、打断、Worktree 与命令交互使用 `HubStore(':memory:')` + `MockAdapter` + `MemoryTransport` 编写确定性集成测试，无需外网或真实 API 额度。
