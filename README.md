# lark_plugins

> **把 Claude Code、OpenAI Codex CLI、Google Antigravity (`agy`) 拉进同一个飞书群，打造「1 位老板 + 3 位 AI 下属」的真实 4 人研发小群。**

![Status](https://img.shields.io/badge/status-design%20%26%20rfc-blue)
![Platform](https://img.shields.io/badge/platform-Feishu%20%2F%20Lark-00D6B9)
![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20AGY-purple)

## 项目愿景

市面上大多数“飞书 + Coding Agent”工具都是 **1v1 手机遥控终端**。即便把多个机器人拉进同一个群，受限于飞书“机器人之间不互推事件”的机制，它们彼此看不见对方说话，无法真正协作。

**`lark_plugins`** 的目标完全不同：
你在飞书里拉一个 4 人的群——**你是老板，Claude、Codex、AGY 是你的 3 位下属**。你在群里直接抛出需求（甚至无需 `@` 谁），他们能共同看到你的消息和彼此的发言，按不同专长互相讨论、质疑、补充、分工，最终等你拍板后直接动手改代码、写测试、互相 Review。

## 核心亮点

- **沉浸式 4 人真人群聊**：3 个独立飞书机器人（独立头像、独立流式卡片），支持老板免 `@` 发言，下属间通过飞书原生 `<at>` 高亮互相点名接茬。
- **本地 Group Bus + 增量同步**：单进程本地总线绕过飞书“Bot 互不可见”的限制；每个 Agent 维护持久会话（`--resume`）与已读游标，仅增量接收上次发言后的新群消息，全局可见且省 Token。
- **拟人化发言权调度（Floor Controller）**：显式 `@` 优先 + 顺位接力 + `[PASS]` 静默不刷屏 + `epoch_id` 老板随时插话打断 + 自主讨论轮数熔断刹车。
- **两阶段工作流（讨论 → 执行）**：默认 `discuss` 模式只读本地仓库、安全高效；老板拍板后切到 `work` 模式并支持自动 **Git Worktree** 隔离，杜绝多 Agent 并行改代码冲突。
- **零公网服务器、零额外 API 费用**：采用飞书 WebSocket 长连接跑在本机，直接复用本地已登录的 `claude`、`codex`、`agy` CLI 订阅与凭证。

## 完整方案文档

关于**现有竞品痛点分析、产品亮点拆解、核心技术难题、系统架构图、数据库与状态机设计、三大 CLI 适配方案、飞书开放平台配置清单及研发路线图**，请查阅完整设计文档：

👉 **[DESIGN.md](./DESIGN.md)**

## 路线图

- [x] 竞品调研、飞书多机器人机制验证、本地 CLI（`claude` / `codex` / `agy`）能力验证与架构设计（见 [DESIGN.md](./DESIGN.md)）
- [ ] **Phase 1 (MVP)**：3 机器人 WebSocket 长连接托管 + `GroupBus` + `FloorController` + 三大 CLI Adapter + 流式卡片 + 只读讨论模式
- [ ] **Phase 2**：常驻双向流免冷启动（`stream-json` / `codex app-server`）+ `work` 模式与 Git Worktree 并发隔离 + 图片附件透传
- [ ] **Phase 3**：手机端飞书卡片按钮审批危险命令（ACP / 交互回调）+ 可插拔自定义 Agent 槽位

## License

MIT（规划中）
