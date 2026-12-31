# lark_plugins

<p align="center">
  <strong>中文</strong> | <a href="./README.en.md">English</a>
</p>

> **把 Claude Code、OpenAI Codex CLI、Google Antigravity (`agy`)、DeepSeek、Grok、Harness 等任意 N 个 AI Agent 拉进飞书 / Telegram 群聊，打造「1 位老板 + N 位 AI 下属」的多项目研发协作群。**

![Status](https://img.shields.io/badge/status-Multi--Channel%20N--Agent%20Ready-brightgreen)
![Platforms](https://img.shields.io/badge/platforms-Feishu%20%2F%20Lark%20%7C%20Telegram-0088cc)
![Agents](https://img.shields.io/badge/agents-Claude%20%7C%20Codex%20%7C%20AGY%20%7C%20DeepSeek%20%7C%20Grok%20%7C%20Custom%20CLI-purple)
![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933)

## 项目愿景

市面上大多数“飞书 + Coding Agent”工具都是 **1v1 手机遥控终端**。即便把多个机器人拉进同一个群，受限于飞书“机器人之间不互推事件”的机制，它们彼此看不见对方说话，无法真正协作。

**`lark_plugins`** 的目标完全不同：
你在飞书里拉起一个项目研发群——**你是老板，Claude、Codex、AGY、DeepSeek、Grok、Harness……是你的 N 位 AI 下属**。你在群里直接抛出需求（无需每次 `@`），他们能共同看到你的消息和彼此的发言，按不同专长互相讨论、质疑、补充、分工，最终等你拍板后直接动手改代码、写测试、互相 Review。

并且**同一套机器人可以同时拉进多个不同的项目群**：群 A 绑定项目 A 目录，群 B 绑定项目 B 目录，目录、对话记录与 Agent 会话按 `chat_id` 彻底隔离。

> 📘 文档导航：
> - **[docs/FEISHU_SETUP.md](./docs/FEISHU_SETUP.md)** — 飞书多机器人创建、权限 JSON 一键导入、WebSocket 联调与首次实测 6 步验收清单
> - **[docs/TELEGRAM_SETUP.md](./docs/TELEGRAM_SETUP.md)** — Telegram `@BotFather` 多机器人创建、关闭 Privacy Mode、Forum Topics 话题项目隔离与代理实测指南
> - **[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)** — 系统分层架构、SQLite 数据模型、状态机不变量与自定义驱动插件开发指南
> - **[DESIGN.md](./DESIGN.md)** — 竞品痛点分析、产品亮点与完整技术方案 RFC

---

## 整体架构图

```mermaid
flowchart TB
    subgraph IM["IM 群聊层（同一套机器人可加入任意多个项目群）"]
        Feishu["飞书 / Lark 项目群\n(群 A = 项目 A · 群 B = 项目 B)"]
        Telegram["Telegram 项目群 / Forum Topics\n(每个群或每个话题 = 独立项目房间)"]
    end

    subgraph Gateways["多渠道网关层（零公网 IP / 零 Webhook）"]
        FGW["FeishuGateway\nN 条 WSClient 长连接 + CardKit 流式卡片"]
        TGW["TelegramGateway\nN 个 grammY 长轮询 + 1s 节流流式编辑"]
        CT["CompositeTransport\n按 chatId 命名空间自动路由"]
    end

    subgraph Brain["本地单进程中控大脑（Node.js / TypeScript）"]
        FC["FloorController 发言权调度器\nepoch_id 老板打断 · @优先队列 · 主力/替补席\n[PASS] 懒建卡静默 · maxAutoTurns 熔断 · /model & /effort"]
        Bus["GroupBus 共享总线 (SQLite WAL)\nroom_messages 全局流水账 · bot_cursors 独立游标\nagent_sessions 会话映射 · room_state & 模型覆盖"]
        WT["WorktreeManager\n按 (chat_id, bot_id) 隔离 Git 分支"]
    end

    subgraph Drivers["可插拔 Agent 驱动注册表 (AdapterRegistry)"]
        D1["claude-cli\nClaude Code"]
        D2["codex-cli\nOpenAI Codex"]
        D3["agy-cli\nAntigravity"]
        D4["openai-compatible\nDeepSeek / Grok / Qwen / Ollama\n+ 沙箱只读看代码工具"]
        D5["custom-cli\nHarness / Gemini CLI / 脚本"]
    end

    subgraph Repos["本地代码仓库（按群严格隔离）"]
        RepoA["项目 A 仓库\n(.lark-worktrees/群A/bot)"]
        RepoB["项目 B 仓库\n(.lark-worktrees/群B/bot)"]
    end

    Feishu <--> FGW
    Telegram <--> TGW
    FGW <--> CT
    TGW <--> CT
    CT <--> FC
    FC <--> Bus
    FC <--> WT
    FC <--> Drivers
    Drivers <--> Repos
```

---

## Agent 之间如何通信 & 上下文如何流转？

### 1. 绕过平台限制：外部各发各的，内部共用同一个 `GroupBus`

飞书和 Telegram 都在平台层**禁止机器人 A 的消息触发机器人 B 的事件回调**（防死循环）。
本项目的核心解法是：**把 N 个机器人托管在同一个本地 Hub 进程里**——
- 老板发言 → 主监听器接收并去重 → 写入本地 SQLite **`GroupBus`（`room_messages`）**；
- 轮到某个 Agent 发言 → 它把结果通过**自己的机器人身份**发到群里（并带上原生蓝色 `@同事` 高亮），同时 Hub 立刻把这条回复写入本地 `GroupBus`；
- Hub 识别到回复里的 `@同事` 后，**直接在本地调度队列里唤醒下一位同事**，完全不依赖飞书/Telegram 转发事件。

```mermaid
sequenceDiagram
    participant Boss as 老板 (飞书 / TG 群)
    participant Bus as 本地 GroupBus (SQLite)
    participant FC as FloorController
    participant C as Claude (Session C)
    participant X as Codex (Session X)
    participant A as AGY (Session A)

    Boss->>Bus: #1 "帮我设计限流方案，你们先讨论" (epoch=1)
    Bus->>FC: 写入 #1，按 defaultSpeakers 依次入队 [Claude, Codex, AGY]

    FC->>C: 选中群消息 [#1] (resume Session C)
    C-->>Boss: 以 Claude 机器人流式发消息：#2 "建议滑动窗口… @Codex 看并发"
    C->>Bus: 写入 #2，Claude 扫描至 #1；解析 @Codex 优先接棒

    FC->>X: 选中群消息 [#1, #2] (resume Session X)
    X-->>Boss: 以 Codex 机器人流式发消息：#3 "ZSET 内存大，改 Lua 令牌桶 @AGY"
    X->>Bus: 写入 #3，Codex 扫描至 #2；解析 @AGY 接棒

    FC->>A: 选中群消息 [#1, #2, #3] (resume Session A)
    A-->>Boss: 以 AGY 机器人流式发消息：#4 "仓库已有 ioredis，收敛方案如下 @老板"
    A->>Bus: 写入 #4，AGY 扫描至 #3；未 @ 同事，讨论自然收敛
```

### 2. 每次发言能看到什么

每群首条业务消息的编号标识当前任务。追问沿用任务，`/new` 或 `/cwd` 开始新的上下文边界。任务记录和群消息保存在本地 SQLite，原生 CLI 会话各自独立。

- **本轮输入**优先保留原始请求、最新业务消息、当前指令、可解析的直接引用、待回应同事的消息。再从近期记录补足 40 条。扫描游标只表示已处理的快照上界。用 `/context codex` 查看实际选中的编号和省略数量。
- **共享记录**保留最多 16 条有效用户条目和最近 12 条有效报告。更早的条目可用 `/board 2` 等命令翻页查看。任务编号 T、条目编号 B 和消息编号 # 分开显示。
- **会话恢复**在没有会话 ID 或 OpenAI 兼容驱动的内存历史丢失时，从本任务最近 8 条已扫描消息中补足剩余窗口。已有原生 CLI 会话仍由对应驱动恢复。模型输入不包含其他 Agent 的私有会话。

#### 如何共享一项结论

1. 在群里发送任务，例如「@Claude 对比两个方案，请把推荐项标为提议」。Agent 可以在公开回复中单独写一行 `[提议] 使用 SQLite`。同样支持 `[发现]`、`[分歧]`、`[待确认]` 和 `[成果]`。只有成功发布的回复会入库，每次最多 3 条，每条最多 320 个字符。
2. 输入 `/board` 查看编号。若提议为 B1，可用 `/board accept B1` 采纳。发现需由用户核验后使用 `/board verify B2` 确认。成果和发现不会自动成为已验证事实。
3. 用 `/board constraint 不增加模型调用` 添加约束，或用 `/board goal 只验证边界条件` 更新目标。修改会打断当前执行，随后发「继续」或点名下一位。共享约束提供给模型参考，实际工具权限仍由运行模式和驱动控制。
4. 用 `/board replace B3 新内容` 更新用户条目，`/board close B3` 关闭条目。历史记录仍在数据库中，`/board history` 显示最近 10 次变更。

在 work 模式下，Hub 会比较执行前后 Git 已跟踪文件相对基线的差异，记录部分新增差异的路径和基线，跳过原本已有改动的路径、未跟踪文件和部分敏感路径。不会自动收集补丁正文，也不能仅凭路径判断改动归属。Agent 主动写入公开回复的内容仍会共享。

### 3. 交接请求、输入预算与历史查询

假设 Claude 回复了两行：

```text
[请求 @Codex] 检查游标在长对话中是否漏掉新问题
[请求 @Codex] 检查服务重启后是否能恢复
```

Hub 会生成两个独立编号。Codex 可在一次调用中逐项回复，例如 `[答复 H1] 已复现` 和 `[阻塞 H2] 缺少重启日志`。实际编号以 `/pending` 为准。未答、静默或阻塞的请求会保留。只有单个普通点名允许无标签回复。引用、代码块和共享报告中的示例不会作为正文点名触发调度。

- `/pending` 列出当前任务的未结项，`/pending H2` 查看指定项、来源和回复编号。
- 达到发言上限后，最后一个请求也会持久化。用 `/continue` 优先处理当前模式可恢复的待办，`/resume H2` 指定单项，`/cancel H2` 取消单项。显式重试前请先核对上次执行是否已经修改文件。
- 启动时保留未领取的请求，执行中断的请求转阻塞。最终发布回执不明时显示「发布状态未知」，请先核对群消息，取消旧项后再决定是否另发请求。Hub 不会自动重发或重新执行。每个数据库只运行一个调度进程。
- `room.contextTokens` 默认 8000，按中英文字符估算每轮 Hub 新增文本，另有 96,000 字节的提示词上限。原生会话、图片及工具内部开销不包含在此估算内。必选内容无法容纳时不调用模型。`/context codex --preview` 可按当前目录估算下一轮，不领取请求。
- `room.historyTools` 默认开启。每次执行限定当前群、任务、Agent、代次和消息快照，最多 3 次不同查询，结果合计约 2000 tokens。工具有 get_message、get_thread、search_messages、get_board、get_handoff 和 get_artifacts。可通过 `/context codex` 核对实际查询和选中的消息编号。

| 驱动 | 查询路径 |
|---|---|
| claude-cli、codex-exec | 通过本轮临时 MCP 配置连接只读 stdio 服务。需要 POSIX mkfifo。无法启动桥接时保留基础上下文 |
| codex-cli、codex-app-server、agy-cli | 只在 discuss 模式支持单行查询协议，例如 `[查询] {"name":"get_message","arguments":{"messageId":42}}`，有可恢复会话才续答 |
| openai-compatible | 开启 enableReadTools 后使用原生函数调用，受 maxToolSteps 限制 |
| 其他驱动 | 保留基础上下文与文本交接 |

查询续答可能产生额外模型费用。设 `room.historyTools: false` 可禁用主动查询。已有 SQLite 数据库首次打开时自动新增表，不会从旧聊天中的提及反向派发任务。正式升级前请停止旧进程并备份数据库。

### 4. 上下文隔离与重置边界
- **跨群彻底隔离**：群 A（项目 A）和群 B（项目 B）的 `room_messages`、`bot_cursors`、`agent_sessions`、`cwd`、`mode`、`/model` 覆盖全部按 `chat_id` 独立存储，绝不串台；
- **老板插话打断**：老板发新消息时立即递增 `epoch_id` 并强杀过时子进程，丢弃过期输出，不污染 `GroupBus`；
- **自动/手动重置**：发 `/cwd <新项目>`、`/worktree on|off` 或 `/new` 时，自动清理当前群的 `agent_sessions` 开启干净上下文（不影响其他群）。

---

## 核心亮点

- **无限扩展的 N-Agent 驱动注册表（Driver Registry）**：
  - 不再写死 3 个机器人，可在 `config.yaml` 任意配置 3 个、5 个、10 个下属，甚至同一驱动配多套不同人设；
  - 内置 5 大通用驱动：`claude-cli`、`codex-cli`、`agy-cli`、**`openai-compatible`**（一行配置接入 **DeepSeek、Grok、Qwen、Kimi、OpenRouter、Ollama / vLLM**，并自带限定在当前项目 `cwd` 内的沙箱只读看代码工具）、**`custom-cli`**（纯配置接入 **Harness、Gemini CLI、Aider 或自定义脚本**），同时暴露 `registerDriver()` 代码级扩展接口。
- **多项目群完全隔离（一机多群、一室一仓）**：
  - 同一套飞书机器人可同时加入 10+ 个项目群，无需重复建应用；
  - 支持 `projects` 短别名（手机端发 `/cwd payment` 一键切换，自动重置本群会话防止跨项目串台）与 `rooms` 按 `chat_id` 静态预设目录、模式及主力阵容。
- **沉浸式真人群聊 + 主力/替补席机制**：
  - 独立头像、独立流式卡片、老板免 `@` 发言、下属间原生蓝色 `<at>` 高亮互相点名；
  - 当群里下属较多时，可设 `defaultSpeakers` 作为主力默认讨论，其余下属（如 Grok 红队、DeepSeek 算法顾问）静默保留完整群聊记忆，被 `@` 到立刻无缝接茬。
- **本地 Group Bus + 拟人化发言权调度（Floor Controller）**：
  - 单进程 SQLite 总线绕过飞书“Bot 互不可见”的限制，按任务选择原文和共享记录；
  - 显式 `@` 优先 + 顺位接力 + `[PASS]` 零发卡静默 + `epoch_id` 老板随时插话抢占打断 + 自主讨论轮数熔断刹车。
- **两阶段工作流 + Git Worktree 并发隔离**：默认 `discuss` 模式只读本地仓库；老板拍板后发 `/mode work` 与 `/worktree on`，每位下属自动在独立分支 `lark/<群>/<botId>` 写代码，互不覆盖。
- **双平台统一支持（飞书 / Lark + Telegram）**：
  - 同一套本地 Hub 与 `GroupBus` 核心可**仅开飞书**、**仅开 Telegram** 或**双平台同时在线**；
  - 飞书走 WebSocket 长连接 + 流式交互卡片，Telegram 走 `grammY` 长轮询 + 1 秒防频控流式编辑 + 安全 HTML 渲染 + **Forum Topics 话题级项目隔离**，两边均无需公网 IP 或 Webhook。
- **飞书 / Telegram 图片与文件附件透传**：直接往群里发报错截图或文件，自动落盘并透传给所有下属（Codex 原生 `-i`、OpenAI-compatible 视觉 `image_url`、Claude/AGY 路径读取）。
- **零公网服务器 + 一键体检**：提供 `npm run doctor` / `npm run doctor:feishu` / `npm run doctor:telegram` 上线前一键诊断（自动检查 Telegram 主监听器是否已关闭隐私模式）。

---

## 快速开始

### 前置依赖

- **Node.js >= 22.13**（推荐 Node 24，原生内置 `node:sqlite`，零 C++ 编译依赖）
- 按需准备你启用的 CLI（`claude` / `codex` / `agy` / `harness` 等）或 API Key（`DEEPSEEK_API_KEY` / `XAI_API_KEY` 等）

```bash
npm install
```

### 方式 A：先在本地终端体验多 Agent 群聊（无需先配飞书）

```bash
# 1. 零 Token 演示模式（Mock 下属，立刻体验群讨论、@接力、[PASS]、/cwd、/agents、/status）
npm run dev:mock

# 2. 真实本地模拟器（直接驱动你配置的 CLI / API 展开群聊讨论）
npm run dev:local
```

### 方式 B：接入真实飞书多项目群

#### 1. 在飞书开放平台为每个启用的下属创建自建应用
前往 [飞书开放平台](https://open.feishu.cn/app) 为每个要拉进群的 Agent 创建企业自建应用（例如 `Claude`、`Codex`、`AGY`、`DeepSeek`、`Grok`），并完成以下配置：
1. 开启 **「机器人」** 能力（建议上传不同头像）；
2. 开通基础权限：`im:message`、`im:message:send_as_bot`、`im:message.group_at_msg:readonly`；
3. **免 `@` 发言权限**：为其中一个作为主监听器的应用（默认 `AGY`）额外开通 `im:message.group_msg`（读取群组中所有消息）；
4. 在 **「事件与回调」** 中选择 **「使用长连接接收事件（WebSocket）」**，订阅事件 `im.message.receive_v1`；
5. 发布应用，建好你的「项目 A 群」「项目 B 群」，把机器人拉进群即可。

#### 2. 填写配置、体检并启动

```bash
cp .env.example .env
cp config.example.yaml config.yaml
# 在 config.yaml 中按需启用 agents、配置 projects 项目别名与 rooms 预设
# 在 .env 中填入飞书 App 凭证、API Key（如 DeepSeek/Grok）与你的 BOSS_OPEN_IDS

npm run doctor:feishu   # 一键体检：校验本地 CLI、目录与所有飞书应用连通性
npm run dev             # 启动长连接服务
```

> 详细权限 JSON 与排错步骤见 **[docs/FEISHU_SETUP.md](./docs/FEISHU_SETUP.md)**。

### 方式 C：接入真实 Telegram 多项目群（30 秒建一个 Bot）

1. 在 `@BotFather` 用 `/newbot` 为每个下属创建一个 Bot，拿到各自 Token 填入 `.env`；
2. 对主监听器（默认 `AGY`）发送 `/setprivacy` → 选 **`Disable`**（允许免 `@` 读取老板群消息）；
3. 在 `config.yaml` 中开启 `telegram.enabled: true`（可与飞书同时启用，也可关闭飞书单跑 Telegram）；
4. 体检并启动：
   ```bash
   npm run doctor:telegram   # 校验所有 TG Token 及主监听器隐私模式状态
   npm run dev               # 若需走代理：NODE_USE_ENV_PROXY=1 npm run dev
   ```

> 详细配置、Forum Topics 一群多项目玩法与排错见 **[docs/TELEGRAM_SETUP.md](./docs/TELEGRAM_SETUP.md)**。

---

## 群聊快捷指令

| 指令 | 作用 |
| :--- | :--- |
| 直接发消息（无需 `@`） | 本群主力下属依次有序展开讨论 |
| `@下属名` | 仅点名指定下属回复（可随时唤醒替补席上的 DeepSeek / Grok 等） |
| `停` / `/stop` | 立刻中止正在思考的下属并清空待发言队列 |
| `继续` / `/continue` | 达到自主讨论轮数上限后放行下一轮 |
| `总结` / `/summary` | 让主下属汇总结论、分歧与待拍板事项 |
| `/cwd <路径或别名>` | 为**当前群**绑定独立项目工作目录（自动重置本群会话，不影响其他群） |
| `/projects` | 查看所有已配置的项目短别名 |
| `/agents` | 查看当前已接入的全部 AI 下属、驱动、模型与思考强度 |
| `/model [下属 模型 [思考等级] \| reset]` | 查看或热切换本群某下属的模型与思考强度（按群持久化） |
| `/effort [下属\|all 等级\|default]` | 快速调整单个或全员下属的思考强度（如 `/effort all high`、`/effort all low`） |
| `/mode discuss` \| `/mode work` | 切换「只读讨论模式」与「授权改代码模式」 |
| `/worktree on\|off\|status\|clean` | 开启/关闭/查看/清理多 Agent 并发改代码 Git Worktree 隔离 |
| `/rounds <1-30>` | 动态调整自主讨论轮数上限（默认 5 轮） |
| `/new` | 清空本群所有下属会话，开启新话题 |
| `/pending [H编号]` | 查询待办及其来源 |
| `/resume H编号` / `/cancel H编号` | 恢复或取消指定请求 |
| `/board` / `/board help` | 查看当前任务记录和操作方法 |
| `/context [Agent]` | 查看最近一次上下文投递元数据 |
| `/status` / `/help` | 查看当前群 ID、目录、模式、会话状态或指令列表 |

---

## 项目结构

```text
src/
├── index.ts                      # 入口（支持飞书模式 / --local / --mock / --room）
├── config.ts                     # Zod 校验的动态 N-Agent + projects + rooms 配置加载
├── store.ts                      # Node 原生 SQLite 持久化（按 chat_id 隔离 GroupBus/会话/游标）
├── prompts.ts                    # 动态 N+1 人群员工手册、增量上下文构造、[PASS] 与 @解析
├── floor-controller.ts           # 发言权调度器（epoch_id 打断 / 主力+替补 / 接力 / 熔断 / 多群隔离）
├── adapters/
│   ├── index.ts                  # 可插拔 Driver Registry（内置 5 驱动 + registerDriver 扩展接口）
│   ├── claude.ts                 # claude-cli 驱动
│   ├── codex.ts                  # codex-cli 驱动（默认优先 codex app-server，自动回退 codex exec）
│   ├── codex-app-server.ts       # 常驻 codex app-server JSON-RPC 2.0 客户端（同步 Codex 桌面端 + 逐 token 流式）
│   ├── agy.ts                    # agy-cli 驱动
│   ├── openai-compatible.ts      # openai-compatible 驱动（DeepSeek / Grok / Qwen / Ollama 等 SSE 流式）
│   ├── workspace-tools.ts        # 限定在当前群 cwd 内的沙箱只读工具（list_files/read_file/grep_search）
│   ├── custom-cli.ts             # custom-cli 驱动（Harness / Gemini CLI / Aider / 自定义脚本）
│   └── mock.ts                   # 本地演示与测试用 Mock 驱动
├── feishu/
│   ├── gateway.ts                # 飞书多 WSClient 长连接托管、白名单、附件、<at> 双向转换
│   └── card-streamer.ts          # 飞书节流流式交互卡片更新与 24KB 自动分段接力
├── telegram/
│   ├── gateway.ts                # Telegram 多 Bot (grammY) 长轮询、去重、白名单、附件、Forum Topics
│   └── streamer.ts               # Telegram 1s 节流流式编辑、安全 HTML 渲染、3900 字拆条与 429 退避
└── channels/
    └── composite-transport.ts    # 多渠道（Feishu + Telegram）按 chatId 前缀统一路由层
```

---

## 路线图

- [x] 竞品调研、飞书多机器人机制验证与架构设计（见 [DESIGN.md](./DESIGN.md)）
- [x] **Phase 1 (MVP)**：多机器人 WebSocket 长连接托管 + `GroupBus` + `FloorController` + 节流流式卡片 + 本地模拟器
- [x] **Phase 1.5（可扩展升级）**：动态 N-Agent 驱动注册表（`claude-cli` / `codex-cli` / `agy-cli` / `openai-compatible` 含沙箱只读工具 / `custom-cli`）+ 多项目群 `projects`/`rooms` 彻底隔离 + 主力/替补席机制
- [x] **Phase 2（并发工程化与多平台支持）**：Git Worktree 并发写代码隔离（`/worktree`）+ 图片/文件附件透传 + **Telegram 多机器人完整支持（`grammY` 长轮询 + 流式编辑 + Forum Topics 话题项目隔离）** + **Codex 常驻 `app-server`（JSON-RPC 2.0 逐 token 流式 + 实时同步至 Codex 桌面端侧边栏）** + `/model` & `/effort` 按群热切换 + `npm run doctor`（含飞书/TG 在线体检）+ 全套中英文与实测文档
- [ ] **Phase 3**：Claude / AGY 常驻双向流免冷启动 + 手机端飞书卡片按钮审批危险命令（ACP / 交互回调）+ 外部 NPM 驱动插件自动发现

## License

MIT
