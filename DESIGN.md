# Lark Multi-Agent Group Hub — 产品定位、痛点分析与技术实现方案

> 将 **Claude Code**、**OpenAI Codex CLI**、**Google Antigravity (`agy`)** 作为 3 个独立机器人拉入同一个飞书群聊，打造「**1 位老板 + 3 位 AI 下属**」的沉浸式 4 人研发小群协作空间。

---

## 一、目前市面上同类项目的痛点

目前开源社区已有不少将本地 Coding Agent 接入飞书/Lark 或 IM 的桥接项目（如 `cc-connect`、`lark-coding-agent-bridge`、`agent-feishu-channel`、`feishu-claude-code`、`OpenClaw` 生态等），但它们在真实多 Agent 协作场景下存在明显短板：

### 1. 「单兵遥控器」思维，而非「多 Agent 团队群聊」
市面上的工具大多把飞书当成“手机远程连本机终端”的 1v1 遥控器：一个机器人对应一个本地 Agent。即便把多个机器人拉进同一个飞书群，它们也只是各自孤立的问答窗口，**彼此不知道对方说了什么、做了什么**，无法像真实研发团队那样围绕一个问题展开讨论与协作。

### 2. 受制于飞书平台限制，机器人之间天然「互不可见、不可触发」
飞书开放平台为防止消息风暴和死循环，明确限制了两个行为：
* 默认情况下（仅开 `im:message.group_at_msg:readonly`），机器人看不到群里没有 `@` 自己的消息；
* **机器人发出的消息，不会触发群内其他机器人的 `im.message.receive_v1` 事件回调**。

大多数桥接工具直接依赖飞书事件驱动，结果就是：老板每次说话都必须逐一 `@`，且机器人 A 说完后无法自然点名机器人 B 接话，完全没有真人群聊感。

### 3. 缺乏群聊发言权治理：要么死静，要么刷屏死循环、AI 味互吹
如果强行把所有消息广播给 3 个 Agent：
* **齐声刷屏与内容雷同**：老板发一句话，3 个 Agent 同时输出三篇结构相似的 1000 字长文，信噪比极低；
* **无限互夸与额度爆炸**：没有发言收敛机制时，Agent 之间会不断“同意你的观点，我再补充三点…”，几分钟烧光每日配额；
* **无法随时打断**：当老板中途插话纠偏时，后台正在运行的 Agent 仍会把过时的结论发到群里，导致上下文严重串台。

### 4. 异构 Agent 生态割裂，缺乏 `agy` 原生整合
现有开源飞书桥接项目大多只支持 Claude Code，少数同时支持 Codex CLI，**几乎没有原生整合 Google Antigravity (`agy`)**，也缺少统一的多 CLI 抽象层来抹平三者在流式输出、会话恢复、权限策略与工作区隔离上的差异。

### 5. 讨论与写代码边界模糊，存在并发冲突与安全风险
* **同仓库并发覆写**：多个 Agent 同时在本地同一目录修改文件，极易互相覆盖代码或破坏 Git 状态；
* **权限控制粗糙**：无头模式（Headless）下要么直接放开全部危险命令权限，要么在遇到终端确认时进程永久卡死；部分项目缺少严格的发送者白名单校验，存在群内误触发本机 Shell 执行的安全风险。

---

## 二、我们产品的核心亮点

本项目的目标不是再造一个“飞书终端转发器”，而是打造一个 **“老板 + 3 个 AI 下属”的真实 4 人群聊协作引擎**：

### 1. 沉浸式「4 人真人群聊」体验
* **3 个独立身份**：Claude、Codex、AGY 分别以独立飞书机器人加入群聊，拥有各自的头像、名称、流式卡片和思考状态；
* **老板说话无需每次 `@`**：你像在普通小群里一样直接发一句“*这个限流方案你们先讨论一下给我结论*”，3 位下属全部可见并有序展开讨论；
* **原生蓝色 `<at>` 互相点名**：下属之间可以在发言中直接 `@同事` 交接或质疑，飞书客户端呈现与真人无异的高亮 `@` 效果，同时在本地无缝触发被点名者接话。

### 2. 本地共享群聊总线（Group Bus）+ 增量上下文同步
* 将 3 个机器人的连接统一托管在**同一个本地单进程 Hub** 中，在本地维护一份全局有序的群聊流水账（`RoomTranscript`），彻底绕开飞书“机器人事件互不投递”的平台限制；
* 每个 Agent 保持自己的持久会话（`--resume`）与独立游标（`last_seen_msg_id`）。轮到某个 Agent 发言时，Hub **只增量投喂它上次发言之后的新增群消息**（附带 `[老板]` / `[Claude]` / `[Codex]` / `[AGY]` 说话人标签），兼顾全局视野与极低 Token 开销。

### 3. 拟人化「发言权调度器」（Floor Controller）
* **显式 `@` 优先**：老板点名谁就谁回，其他人静默记账；
* **有序接力 + `[PASS]` 静默收敛**：全员讨论时按轮次依次发言（后者能看到前者刚说的话，直接反驳或补充），无增量信息时输出约定信号 `[PASS]` 由 Hub 静默吞掉，自然结束讨论；
* **老板至上的即时打断（`epoch_id`）**：老板任何时候插话，立即递增 `epoch_id`、清空待发言队列并中止过时子进程，杜绝旧回答串台；
* **防烧额度熔断**：默认限制每轮自主讨论上限（如 `max_auto_turns = 5`），到期自动收口并请示老板，支持 `继续` / `停` / `总结` 等自然口令。

### 4. 差异化「下属人设」与「讨论 → 执行」两阶段工作流
* **去 AI 客套的员工手册**：禁止“非常好的观点！”式互相吹捧，鼓励精炼表达、直接指正、明确认领任务；并可配置差异化视角（例如：Claude 侧重架构权衡、Codex 侧重工程挑刺与测试、AGY 侧重调研验证与收敛落地）；
* **默认只读讨论，拍板后再写代码**：
  * `discuss`（讨论模式，默认）：3 位下属均可只读检索本地代码库、查证细节，但禁止改写文件，安全且响应快；
  * `work`（执行模式）：老板拍板分工后才放开指定下属的写入权限，并支持自动分配独立 **Git Worktree**，实现多 Agent 并行改代码零冲突。

### 5. 零公网部署、零额外 API 费用
* 基于飞书企业自建应用的 **WebSocket 长连接**，无需公网 IP、域名或内网穿透，直接跑在个人 Mac / Linux 开发机上；
* 直接复用本机已登录的 `claude`、`codex`、`agy` CLI 账号与订阅额度，无需额外配置或购买 API Key。

---

## 三、我们需要解决的核心问题

要把上述体验稳定落地，工程上需要重点攻克以下 6 类问题：

| 类别 | 核心问题 | 关键挑战 |
| :--- | :--- | :--- |
| **1. 飞书事件与权限机制** | 多机器人同群监听、去重与 3 秒 ACK 限制 | 避免同一条老板消息被 3 个 Bot 重复入库；确保飞书事件回调 3 秒内立即返回，耗时推理全部异步化；在有/无 `im:message.group_msg` 权限的环境下均能优雅工作。 |
| **2. 并发竞态与老板打断** | Agent 思考中途老板插话或喊停 | 必须通过单调递增的 `epoch_id` + `AbortController` 及时终止旧子进程，并丢弃过期事件流，保证群聊时间线严格一致、不串台。 |
| **3. 异构 CLI 协议适配与延迟** | 统一驱动 `claude` / `codex` / `agy` 且控制响应速度 | 三者 CLI 参数、JSONL 事件结构、Session ID 位置与错误码各不相同；单次子进程冷启动较慢，需要设计清晰的 Adapter 抽象，并为常驻双向流预留演进路径。 |
| **4. 飞书流式卡片频控与上限** | CardKit 流式输出稳定渲染 | 飞书单张流式卡片有严格 QPS 频控、递增 `sequence` 要求以及约 30KB 体积上限；同时规定卡片只能由创建者 App 的 Token 更新。 |
| **5. 多 Agent 写冲突与本机安全** | 防止并发改坏仓库与未授权远程执行 | 必须校验发送者 `open_id` 白名单；区分只读讨论与写代码权限；处理多 Agent 同时改代码时的文件锁或 Git Worktree 隔离，以及非交互模式的权限审批问题。 |
| **6. 长对话成本与上下文管理** | 防止群聊越聊越长导致配额暴涨或上下文退化 | 需要话题级/手动会话重置（`/new`）、增量同步游标、单条回复长度约束、`[PASS]` 静默以及轮数硬上限。 |

---

## 四、整体实现方案

### 1. 系统总体架构

```mermaid
flowchart TB
    subgraph Feishu["飞书 4 人群聊（老板 + Claude + Codex + AGY）"]
        Boss["老板（直接发言 / @点名 / 快捷指令）"]
        BotC["Claude 飞书机器人"]
        BotX["Codex 飞书机器人"]
        BotA["AGY 飞书机器人"]
    end

    subgraph Hub["本地单进程守护服务：lark-agent-hub (TypeScript / Node.js)"]
        GW["FeishuGateway\n3x WSClient 长连接 + 白名单校验 + event_id 去重\n原生 <at> 双向转换 + CardKit 节流流式渲染"]
        Bus["GroupBus & SQLite 存储\n全局群聊流水账 Transcript + Bot 增量游标\nSession 映射 + 房间模式状态"]
        FC["FloorController 发言权调度器\nepoch_id 老板打断 + @优先队列\n轮转接力 + [PASS] 吞没 + 轮数熔断"]
        WS["WorkspaceManager\n工作目录切换 (/cwd) + discuss 只读 / work 写入\nGit Worktree 隔离"]
        subgraph Adapters["统一 AgentAdapter 抽象层"]
            AC["ClaudeAdapter\nclaude -p --output-format stream-json"]
            AX["CodexAdapter\ncodex exec --json / resume"]
            AA["AgyAdapter\nagy -p --output-format stream-json"]
        end
    end

    Boss -->|WebSocket 推送| GW
    GW -->|入站标准化消息| Bus
    Bus --> FC
    FC -->|增量新消息 + 角色上下文| Adapters
    Adapters --> WS
    Adapters -->|统一事件流 delta/tool/done| FC
    FC -->|写回 Transcript 并按对应 Bot 身份发卡| GW
    GW -->|App 1 Token| BotC
    GW -->|App 2 Token| BotX
    GW -->|App 3 Token| BotA
```

### 2. 技术栈选型
* **运行时与语言**：**Node.js 22+ / TypeScript**（飞书官方 `@larksuiteoapi/node-sdk` 对 WebSocket 长连接 `WSClient` 与新版 CardKit 流式卡片支持最完善，异步子进程流处理简洁）。
* **本地持久化**：**SQLite**（`better-sqlite3` 或 Node 内置 `node:sqlite`），单文件零外部服务依赖，重启后无缝恢复群聊记录与各 Agent 的 `session_id`。
* **配置管理**：`config.yaml` + `.env`（存放 3 个飞书 App 凭证、老板 `open_id` 白名单、默认工作目录、各下属人设 Prompt 与最大自主讨论轮数）。

### 3. 核心模块详细设计

#### 模块 A：飞书多 Bot 网关（`FeishuGateway`）
1. **多连接托管与主监听器去重**：
   * 启动时为 3 个飞书自建应用分别实例化 `Client`（发消息/刷卡）与 `WSClient`（收事件）。
   * 选定其中 1 个机器人开通 `im:message.group_msg` 作为**群消息主监听器**；所有入站事件按 `message_id` 做幂等去重，且忽略 `sender_type === 'app'` 的事件（Bot 间消息统一走本地 `GroupBus`）。
2. **严格安全网关**：
   * 所有入站人类消息必须命中配置中的 `allowed_open_ids`（老板白名单），非白名单消息直接丢弃（或在配置开启时仅作为旁观上下文记录但不触发工具执行）。
3. **`<at>` 双向映射**：
   * **入站解析**：将飞书消息中的 `@_user_1` 占位符及 `mentions` 数组解析为统一标识（如 `@claude`、`@codex`、`@agy`），识别显式点名列表。
   * **出站渲染**：将 Agent 输出中的 `@Claude` / `@Codex` / `@AGY` / `@老板` 替换为飞书卡片或消息支持的 `<at id="open_id"></at>` 标签，使群聊视觉与真人群完全一致。
4. **CardKit 节流流式输出**：
   * 某下属开始发言时，使用**该下属自身的 App 凭证**创建一张 `streaming_mode: true` 的 CardKit 卡片并发送至群聊（天然规避跨应用更新限制）；
   * 流式输出阶段使用 **300ms 节流合并（Debounce）** 与单调递增 `sequence` 更新卡片正文，实时展示简明工具状态（如“正在读取 `src/router.ts`…”）；
   * 若文本接近 **25KB** 安全阈值，自动封存当前卡片并在下方 `reply` 新卡片接力。

#### 模块 B：群聊共享总线与数据模型（`GroupBus` + SQLite）
使用 4 张核心表持久化整个 4 人群的状态：
* `room_messages`：`id (自增 seq)`、`chat_id`、`feishu_message_id`、`sender_role (boss|claude|codex|agy)`、`content`、`mentions_json`、`epoch_id`、`created_at`。
* `bot_cursors`：`(chat_id, bot_name) -> last_seen_msg_id`，记录每个下属已读到群聊的第几条消息。
* `agent_sessions`：`(chat_id, bot_name) -> session_id`，绑定每个下属在当前群（或当前工作话题）的底层 CLI 会话 ID，用于 `--resume`。
* `room_state`：`chat_id -> { cwd, mode ('discuss'|'work'), epoch_id, max_auto_turns, paused }`。

**增量上下文构造规则**：
每次调度 `bot_x` 时，查询 `room_messages WHERE id > last_seen_msg_id(bot_x)`，拼接为极简增量投喂块：
```text
[群聊新增消息]
[老板]: 这个限流方案你们先讨论一下给我结论
[Claude]: 我建议用 Redis 滑动窗口... @Codex 你看边界并发怎么处理？

请基于你的人设和上述新消息回复。若无补充或已达成共识，仅输出 [PASS]。
```
执行完成后，将该下属的最终回复写入 `room_messages`，并推进其 `last_seen_msg_id`。

#### 模块 C：发言权调度状态机（`FloorController`）
核心状态：`(epoch_id, auto_turn_count, queue: BotName[], active_run: AbortController | null)`。

1. **老板发消息（高优抢占）**：
   * 若是快捷指令（如 `/stop`、`停`），立即 `abort()` 当前运行进程、清空队列并返回静默确认；
   * 若是正常发言：`epoch_id++`、`auto_turn_count = 0`、`abort()` 当前正在思考的过时任务、清空旧队列、将消息写入 `GroupBus`。
   * **入队策略**：
     * 老板显式 `@` 了某些下属 → 仅将被点名下属入队；
     * 老板未 `@` 任何人 → 将全部 3 位下属按预设顺位（可配置，如 `claude -> codex -> agy`）依次入队，逐个串行发言，保证后者能看到前者刚说的话。
2. **下属发完一条消息（接力与收敛）**：
   * 先校验 `run.epoch_id === current_epoch_id`，过期则直接丢弃，不写库、不发飞书；
   * 若输出为 `[PASS]` → 不发群消息，继续处理队列下一位；
   * 否则将回复发到飞书并写入 `GroupBus`，同时 `auto_turn_count++`；
   * **接力判断**：
     * 若 `auto_turn_count >= max_auto_turns` → 清空队列，发送一条简短收口提示（如“*已自由讨论 5 轮，暂停等待老板指示；回复「继续」可再讨论 5 轮*”）；
     * 若回复中显式 `@` 了某同事 → 将该同事插队到队首（避免同一人连续自言自语）；
     * 若回复中显式 `@老板` 且包含请示拍板信号 → 可主动提前收敛暂停，等待老板回复。

#### 模块 D：可扩展 N-Agent 驱动注册表（`AdapterRegistry`）

为支持未来任意数量与形态的 Agent（除 Claude Code / Codex / AGY 外，还可接入 **DeepSeek、Grok、Harness、Qwen、Kimi、Ollama、Gemini CLI、Aider** 等），系统将「**群内机器人身份（`agents.<id>`）**」与「**底层驱动（`driver`）**」完全解耦，并通过 `registerDriver(name, factory)` 开放扩展：

```ts
export interface AgentTurnEvent {
  type: 'session' | 'thinking' | 'tool_start' | 'tool_end' | 'delta' | 'final' | 'error';
  text?: string;
  sessionId?: string;
  toolName?: string;
}

export interface AgentAdapter {
  readonly id: string;
  readonly driver: DriverType;
  runTurn(params: {
    prompt: string;
    systemPrompt?: string;
    sessionId?: string;
    cwd: string;
    mode: 'discuss' | 'work';
    signal: AbortSignal;
  }): AsyncIterable<AgentTurnEvent>;
}
```

内置 5 大通用驱动：

| 驱动名 (`driver`) | 适用 Agent | 会话恢复与工作区能力 | 演进方向 |
| :--- | :--- | :--- | :--- |
| **`claude-cli`** | Claude Code CLI | `--resume`；`discuss` 下 `--allowedTools "Read,Grep,Glob" --permission-mode plan` | 常驻双向 `--input-format stream-json` / Agent SDK |
| **`codex-cli`** | OpenAI Codex CLI | `codex exec resume`；`discuss` 下 `-s read-only` | 常驻 `codex app-server`（JSON-RPC 2.0） |
| **`agy-cli`** | Antigravity (`agy`) | `--resume`；`discuss` 下 `--mode plan --sandbox` | 常驻双向 `stream-json` 或原生 `agy acp` |
| **`openai-compatible`** | **DeepSeek、Grok (xAI)、Qwen、Kimi、OpenRouter、Ollama / vLLM** | SSE 流式输出 + 兼容 `reasoning_content`；可选挂载**限定在当前群 `cwd` 内的沙箱只读工具**（`list_files` / `read_file` / `grep_search`，阻断路径穿越与符号链接逃逸） | 支持自定义 MCP 工具桥接 |
| **`custom-cli`** | **Harness、Gemini CLI、Aider 或任意本地脚本** | 支持 `stdin`/`arg` 传参、`{{cwd}}`/`{{mode}}`/`{{session_id}}` 占位符及 JSONL/纯文本流式解析 | 原生 ACP（Agent Client Protocol）通用驱动 |

#### 模块 E：多项目群隔离与快捷指令设计

同一套飞书机器人可以同时加入多个不同的项目群（无需重复建应用），所有群聊状态按飞书 `chat_id` 彻底隔离：
* **静态预设（`projects` + `rooms`）**：在 `config.yaml` 中为常用仓库配置项目短别名（如 `payment: ~/workspace/payment-service`），并可按 `chat_id` 预设各群的固定目录、模式和主力发言阵容（`defaultSpeakers`，其余下属在替补席保留完整记忆，被 `@` 立刻唤醒）；
* **动态切换（`/cwd` 自动重置本群会话）**：在任意群里发 `/cwd <路径或别名>` 仅修改该群目录，并自动清空该群旧 `agent_sessions`，防止跨目录会话污染，完全不影响其他项目群。

老板可直接在群里发送指令控制团队状态：
* `停` / `/stop`：立即中止正在进行的讨论或任务，清空发言队列；
* `继续` / `/continue`：在达到轮数上限后，再放行一轮自由讨论；
* `总结` / `/summary`：汇总讨论结论与待拍板事项；
* `/mode discuss` / `/mode work`：在「只读讨论模式」与「授权执行模式」间切换；
* `/cwd <路径或项目别名>`：为当前群绑定独立代码仓库目录（自动重置本群会话）；
* `/projects`：列出所有已配置的项目短别名；
* `/agents`：查看所有已接入的 AI 下属、驱动类型及主力/替补角色；
* `/new`：清空当前群所有下属会话并开启全新话题；
* `/rounds <N>`：动态调整单次最大自主讨论轮数（默认 `5`）；
* `/status` / `/help`：查看当前群 `chat_id`、工作目录、模式、各下属会话状态或指令列表。

---

### 4. 飞书开放平台配置清单（3 应用接入）

1. 在 [飞书开放平台](https://open.feishu.cn/) 创建 **3 个企业自建应用**：例如 `Claude`、`Codex`、`AGY`（建议上传不同头像，群里一眼区分）。
2. 为 3 个应用均开启 **「机器人」** 能力，并开通基础权限：
   * `im:message`（获取与发送单聊、群组消息）
   * `im:message:send_as_bot`（以应用的身份发消息）
   * `im:message.group_at_msg:readonly`（接收群聊中 `@机器人` 消息）
   * `cardkit:card:write` / `cardkit:card:read`（若使用新版 CardKit 流式卡片）
3. **关键权限（实现老板无需 `@` 直接发言）**：
   * 仅需为其中一个作为主监听器的应用额外开通 `im:message.group_msg`（获取群组中所有消息），由企业管理员审批发布即可；
   * 若所在企业不便审批该权限，Hub 自动降级支持通过 `@所有人` 或 `@某下属` 触发群讨论。
4. 在每个应用的 **「事件与回调」** 中：
   * 订阅方式选择 **「使用长连接接收事件（WebSocket）」**（无需配置公网请求 URL）；
   * 添加事件：`im.message.receive_v1`。
5. 发布 3 个应用版本，新建一个飞书群，将 3 个机器人拉入群中即可启动本地 Hub 开始使用。

---

### 5. 分阶段研发路线图

* **Phase 1 — MVP（4 人群聊跑通）**
  * TypeScript 项目骨架 + 配置加载 + SQLite 存储；
  * 3 个飞书 `WSClient` 并发托管 + 发送者白名单 + 消息去重 + `<at>` 双向映射；
  * `GroupBus` 增量同步 + `FloorController`（`epoch_id` 打断、`@` 优先、轮转、`[PASS]` 静默、轮数熔断）；
  * `ClaudeAdapter` / `CodexAdapter` / `AgyAdapter`（基于 Headless CLI `stream-json` / `--json` + `--resume`）；
  * 基础流式卡片输出与 `discuss` 只读讨论模式。
* **Phase 2 — 低延迟常驻与并发写代码**
  * 升级长驻进程通信（`claude` / `agy` 双向 `stream-json`、`codex app-server`），消除冷启动耗时；
  * 落地 `work` 执行模式与自动 **Git Worktree** 隔离，支持下属写完代码互相 Review Diff；
  * 支持群内图片/截图与代码文件附件透传给 Agent。
* **Phase 3 — 远程权限审批与可插拔扩展**
  * 统一接入 **ACP（Agent Client Protocol）** 或交互回调，将本地危险命令审批渲染为飞书交互卡片按钮（`允许 / 拒绝`），手机端一键批复；
  * 支持自定义 Agent 槽位（轻松扩展 Gemini CLI、Cursor CLI、本地 Ollama 等更多下属角色）。
