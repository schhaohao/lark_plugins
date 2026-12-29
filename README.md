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
  - 单进程 SQLite 总线绕过飞书“Bot 互不可见”的限制，按独立游标仅增量投喂新消息，省 Token；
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
| `/agents` | 查看当前已接入的全部 AI 下属、驱动类型与主力/替补角色 |
| `/mode discuss` \| `/mode work` | 切换「只读讨论模式」与「授权改代码模式」 |
| `/worktree on\|off\|status\|clean` | 开启/关闭/查看/清理多 Agent 并发改代码 Git Worktree 隔离 |
| `/rounds <1-30>` | 动态调整自主讨论轮数上限（默认 5 轮） |
| `/new` | 清空本群所有下属会话，开启新话题 |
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
│   ├── codex.ts                  # codex-cli 驱动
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
- [x] **Phase 2（并发工程化与多平台支持）**：Git Worktree 并发写代码隔离（`/worktree`）+ 图片/文件附件透传 + **Telegram 多机器人完整支持（`grammY` 长轮询 + 流式编辑 + Forum Topics 话题项目隔离）** + `npm run doctor`（含飞书/TG 在线体检）+ 全套中英文与实测文档
- [ ] **Phase 3**：常驻双向流免冷启动（`stream-json` / `codex app-server`）+ 手机端飞书卡片按钮审批危险命令（ACP / 交互回调）+ 外部 NPM 驱动插件自动发现

## License

MIT
