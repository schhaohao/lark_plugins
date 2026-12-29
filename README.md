# lark_plugins

> **把 Claude Code、OpenAI Codex CLI、Google Antigravity (`agy`) 拉进同一个飞书群，打造「1 位老板 + 3 位 AI 下属」的真实 4 人研发小群。**

![Status](https://img.shields.io/badge/status-Phase%201%20MVP%20Ready-brightgreen)
![Platform](https://img.shields.io/badge/platform-Feishu%20%2F%20Lark-00D6B9)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20AGY-purple)
![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933)

## 项目愿景

市面上大多数“飞书 + Coding Agent”工具都是 **1v1 手机遥控终端**。即便把多个机器人拉进同一个群，受限于飞书“机器人之间不互推事件”的机制，它们彼此看不见对方说话，无法真正协作。

**`lark_plugins`** 的目标完全不同：
你在飞书里拉一个 4 人的群——**你是老板，Claude、Codex、AGY 是你的 3 位下属**。你在群里直接抛出需求（甚至无需 `@` 谁），他们能共同看到你的消息和彼此的发言，按不同专长互相讨论、质疑、补充、分工，最终等你拍板后直接动手改代码、写测试、互相 Review。

> 📘 完整竞品痛点分析、产品亮点、架构图与状态机设计详见 **[DESIGN.md](./DESIGN.md)**。

---

## 核心亮点

- **沉浸式 4 人真人群聊**：3 个独立飞书机器人（独立头像、独立流式卡片），支持老板免 `@` 发言，下属间通过飞书原生 `<at>` 高亮互相点名接茬。
- **本地 Group Bus + 增量同步**：单进程本地 SQLite 总线绕过飞书“Bot 互不可见”的限制；每个 Agent 维护持久会话（`--resume`）与已读游标，仅增量接收上次发言后的新群消息，全局可见且省 Token。
- **拟人化发言权调度（Floor Controller）**：显式 `@` 优先 + 顺位接力 + `[PASS]` 静默不发卡 + `epoch_id` 老板随时插话抢占打断 + 自主讨论轮数熔断刹车。
- **两阶段工作流（讨论 → 执行）**：默认 `discuss` 模式只读本地仓库、安全高效；老板拍板后发 `/mode work` 放开写权限。
- **零公网服务器、零额外 API 费用**：采用飞书 WebSocket 长连接跑在本机，直接复用本地已登录的 `claude`、`codex`、`agy` CLI 订阅与凭证。

---

## 快速开始

### 前置依赖

- **Node.js >= 22.13**（推荐 Node 24，原生内置 `node:sqlite`，零 C++ 编译依赖）
- 本机已安装并登录至少一个 CLI：`claude`、`codex`、`agy`

```bash
npm install
```

### 方式 A：先在本地终端体验 4 人群聊（无需先配飞书）

```bash
# 1. 零 Token 演示模式（Mock 下属，立刻体验 4 人群讨论、@接力、[PASS]、/stop、/status）
npm run dev:mock

# 2. 真实 CLI 本地模拟器（直接驱动你本机的 claude / codex / agy 展开 4 人群讨论）
npm run dev:local
```

### 方式 B：接入真实飞书 4 人群

#### 1. 在飞书开放平台创建 3 个企业自建应用
前往 [飞书开放平台](https://open.feishu.cn/app) 分别创建 3 个自建应用（例如 `Claude`、`Codex`、`AGY`），并完成以下配置：
1. 开启 **「机器人」** 能力（建议上传 3 个不同头像）；
2. 开通基础权限：
   - `im:message`
   - `im:message:send_as_bot`
   - `im:message.group_at_msg:readonly`
3. **免 `@` 发言权限**：为其中一个作为主监听器的应用（默认 `AGY`）额外开通 `im:message.group_msg`（读取群组中所有消息）；
4. 在 **「事件与回调」** 中选择 **「使用长连接接收事件（WebSocket）」**，并订阅事件 `im.message.receive_v1`；
5. 发布 3 个应用，建一个飞书群并把 3 个机器人拉进群。

#### 2. 填写配置并启动

```bash
cp .env.example .env
cp config.example.yaml config.yaml
# 编辑 .env 填入 3 个应用的 App ID / App Secret 与你的 BOSS_OPEN_IDS
npm run dev
```

> 小技巧：如果不知道自己的飞书 `open_id`，先随便填一个占位值启动后在群里发一条消息，控制台日志会打印出你的 `senderOpenId`，复制填入 `.env` 的 `BOSS_OPEN_IDS` 重启即可。

---

## 群聊快捷指令

| 指令 | 作用 |
| :--- | :--- |
| 直接发消息（无需 `@`） | 3 位下属依次有序展开讨论 |
| `@Claude` / `@Codex` / `@AGY` | 仅点名指定下属回复（其余下属静默记账） |
| `停` / `/stop` | 立刻中止正在思考的下属并清空待发言队列 |
| `继续` / `/continue` | 达到自主讨论轮数上限后放行下一轮 |
| `总结` / `/summary` | 让主下属汇总结论、分歧与待拍板事项 |
| `/mode discuss` \| `/mode work` | 切换「只读讨论模式」与「授权改代码模式」 |
| `/cwd <路径>` | 切换当前群绑定的本地代码目录 |
| `/rounds <1-30>` | 动态调整自主讨论轮数上限（默认 5 轮） |
| `/new` | 清空三方会话上下文，开启新话题 |
| `/status` / `/help` | 查看当前群状态或指令列表 |

---

## 项目结构

```text
src/
├── index.ts                # 入口（支持飞书模式 / --local 本地模式 / --mock 演示模式）
├── config.ts               # Zod 校验的 YAML + .env 配置加载
├── store.ts                # Node 原生 SQLite 持久化（GroupBus / 游标 / 会话 / 去重）
├── prompts.ts              # 员工手册 System Prompt、增量上下文构造、[PASS] 与 @解析
├── floor-controller.ts     # 发言权调度器（epoch_id 老板打断 / 接力 / 熔断 / 指令）
├── adapters/
│   ├── claude.ts           # Claude Code CLI stream-json 适配器
│   ├── codex.ts            # OpenAI Codex CLI exec --json / resume 适配器
│   ├── agy.ts              # Antigravity (agy) CLI stream-json 适配器
│   └── mock.ts             # 本地演示与测试用 Mock 适配器
└── feishu/
    ├── gateway.ts          # 3x WSClient 长连接托管、白名单校验、<at> 双向转换
    └── card-streamer.ts    # 节流流式交互卡片更新与超长自动分段接力
```

---

## 路线图

- [x] 竞品调研、飞书多机器人机制验证与架构设计（见 [DESIGN.md](./DESIGN.md)）
- [x] **Phase 1 (MVP)**：3 机器人 WebSocket 长连接托管 + `GroupBus` + `FloorController` + 三大 CLI Adapter + 节流流式卡片 + 本地模拟器 + 单元测试
- [ ] **Phase 2**：常驻双向流免冷启动（`stream-json` / `codex app-server`）+ Git Worktree 并发改代码隔离 + 图片附件透传
- [ ] **Phase 3**：手机端飞书卡片按钮审批危险命令（ACP / 交互回调）+ 可插拔自定义 Agent 槽位

## License

MIT
