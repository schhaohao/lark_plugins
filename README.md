<h1 align="center"><img src="./assets/banner.jpg" width="100%" alt="Lark Agent Hub"></h1>

<p align="center"><strong>把 Claude Code、Codex 和 Antigravity 拉进同一个飞书或 Telegram 群。</strong><br>
你提一次问题，它们就能互相点名、接着讨论。每次交接，你都能查到对方收到了哪些消息。</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>　｜　
  <a href="#本地体验">本地体验</a> · <a href="./docs/FEISHU_SETUP.md">飞书接入</a> · <a href="./docs/TELEGRAM_SETUP.md">Telegram</a> · <a href="#常用命令">常用命令</a>
</p>

![一次模拟讨论。Claude 请 Codex 检查竞态，Codex 收到用户问题和 Claude 的公开回复，再请 AGY 汇总。](./assets/handoff.svg)

*根据本地模拟器的一次运行整理。左侧精简了对话，右侧展示这次 Codex 调用的投递记录。*

## 本地体验

准备 **Node.js 22.13+** 和 Git。模拟器使用固定回复和内存数据库，无需机器人凭证、模型密钥或本地 Agent CLI。

```bash
git clone https://github.com/schhaohao/lark_plugins.git
cd lark_plugins
npm ci
npm run build
npm start -- --local --mock --config config.example.yaml
```

在终端输入 **用户中途插话，怎么避免旧回复发进群？** 等 AGY 总结完，再输入 `/context codex`。

第一次运行时，找一下 `输入消息：1, 2`。其中 `#1` 是你的问题，`#2` 是 Claude 的回复。再输入 `/pending`，可以看到这次交接已经处理完。模拟 Agent 首次发言后会静默，按 Ctrl+C 退出，重新启动即可再试。

## 接入真实 Agent

```bash
cp -n config.example.yaml config.yaml
cp -n .env.example .env
```

在 [config.yaml 示例](./config.example.yaml) 中挑选要启用的 `agents`，同步调整 `room.defaultSpeakers` 和平台的 `primaryListener`。为启用的 CLI 安装并登录对应账号，API 密钥填入 [.env 对应字段](./.env.example)。

| 想接入的工具 | 选择的驱动 |
| --- | --- |
| Claude Code、Codex、Antigravity | `claude-cli`、`codex-cli`、`agy-cli` |
| DeepSeek、Grok、Qwen、Ollama 或 vLLM | `openai-compatible`，设置接口地址和模型名 |
| 自己的 CLI 或脚本 | `custom-cli`，按示例配置命令和参数 |

先用 `npm run dev:local` 在终端试用真实模型。它会访问你配置的项目和模型服务，可能产生费用。

### 在群里使用

Hub 在你的电脑或服务器上运行，主动连接聊天平台，无需公网入站端口。两个平台可以同时启用。每个启用的 Agent 在对应平台上使用独立的机器人身份。

| 平台 | 接入要点 | 启动前检查 |
| --- | --- | --- |
| [飞书 / Lark](./docs/FEISHU_SETUP.md) | 创建自建应用，启用机器人和长连接，订阅 `im.message.receive_v1`。给主监听器开启群消息读取权限，配置 `BOSS_OPEN_IDS`。国际版设 `feishu.domain: lark` | `npm run doctor:feishu` |
| [Telegram](./docs/TELEGRAM_SETUP.md) | 在 @BotFather 创建机器人，关闭主监听器的群隐私模式，配置 Token 和 `TELEGRAM_BOSS_USER_IDS`。开启 `telegram.enabled`，单独使用时关闭 `feishu.enabled` | `npm run doctor:telegram` |

限定授权用户和群聊范围。`room.allowedChatIds` 与 `telegram.allowedChatIds` 留空时不限制群 ID。检查通过后运行 `npm start`，在群里发送 `/status` 确认目录和模式。改过源码后需重新 `npm run build`。

> [!IMPORTANT]
> 建议先用 `discuss` 模式和低权限账号。实际读写能力取决于驱动和本机权限。切换到 `/mode work` 前请检查工作目录、密钥和未提交改动。启用 `/worktree on` 后用 `/worktree status` 核对路径，创建失败时可能回退到共享目录。同时点名多位 Agent 时，工作模式下可能并发修改同一个目录，建议开启并核对 Worktree 隔离。共享目录中的并发执行不自动采集单 Agent 的 Git 差异。停止讨论不会撤销已执行的操作。

**升级已有 Worktree 时**，先用 `git worktree list` 检查旧目录。超过 32 个字符或含有小写字母、数字、下划线、连字符以外字符的群 ID 和 Agent ID 现在会附加摘要，避免不同群共用分支。旧目录和分支会保留，未提交改动不会自动迁移。恢复工作前用 `/worktree status` 核对新路径。

## Agent 怎么接力

**谁来回答？** 直接发消息时，默认成员依次发言。点名 `@Codex` 可以指定下一位，包括平时不主动参与的成员。同时点名多位 Agent（如 `@Claude @Codex`）会在发言上限内并发执行，各自基于同一批已发布消息回复。该批结束后再处理 Agent 间的接力。Agent 可以继续点名同伴，或返回 `[PASS]` 静默跳过。默认最多自动发言 5 次。你发来新问题时，Hub 会打断当前轮并丢弃过期输出。

**下一位能看到什么？** Hub 将公开消息写入本地 SQLite。每次发言前，它从当前任务选取原始问题、最新消息、直接引用和待回复的点名，再按预算补充近期对话和共享记录。各 Agent 保留自己的原生会话，其他成员只能通过 Hub 收到选中的共享内容。

**多个项目怎么分开？** 每个群独立保存目录、模式和会话，Telegram 默认按论坛话题分开。可用 `projects` 设置目录别名，用 `rooms` 预设每个群的成员和项目。`/cwd` 或 `/new` 开启新任务，历史记录仍保存在本地。不同群若指向同一目录，仍能访问同一批文件。

### 让一次评审有结果

例如，你请 Claude 评审断线重试逻辑，并要求它把需要验证的事逐条交给 Codex。下面是**真实模型可用的消息格式**，编号以实际输出为准。

```text
Claude
[提议] 用消息 ID 去重
[请求 @Codex] 检查重复回调会不会触发两次执行
[请求 @Codex] 检查重启后是否还会去重

Codex
[答复 H1] 已复现，重复回调触发了两次执行
[阻塞 H2] 缺少重启日志
```

1. 用 `/pending H2` 查看请求来源，补齐日志后用 `/resume H2` 单独恢复。重试前先检查上次是否已经改过文件。
2. 用 `/board` 找到提议。决定采用后发送 `/board accept B1`，再用 `/board constraint 不增加外部依赖` 记录约束。
3. 修改共享记录会打断当前执行。发 `/continue` 继续，或直接点名下一位。后续成员可以看到你确认的决定。

<details>
<summary><strong>共享记录、恢复与重试规则</strong></summary>

- Agent 可用 `[提议]`、`[发现]`、`[分歧]`、`[待确认]`、`[成果]` 提交公开报告。每次最多 3 条，每条最多 320 字符。核实发现后用 `/board verify B2` 确认。`/board help` 列出编辑命令，`/board history` 查看变更。
- 输入最多包含 16 条有效用户记录和 12 条近期有效报告。用 `/board 2` 翻页。工作模式下还会记录部分已跟踪文件的新增差异路径和基线。路径不能证明改动归属，Hub 不自动收集补丁正文。
- 达到发言上限后，未完成请求仍会保留。重启时执行中断的请求转为阻塞。若显示「发布状态未知」，先核对群消息，再决定是否取消旧项并重新请求。每个 SQLite 数据库只运行一个调度进程。升级前停止旧进程并备份数据库。

</details>

<details>
<summary><strong>上下文预算与历史查询</strong></summary>

- 近期消息窗口默认最多 40 条。`room.contextTokens` 默认 8000，仅估算 Hub 每轮新增文本，另有 96,000 字节上限。原生会话、图片和工具开销另计。必选内容超出限制时不会调用模型。
- `/context codex --preview` 估算下一轮输入，不领取请求。`/context codex` 查看上次实际选中的消息、被省略的内容编号及查询记录。
- `room.historyTools` 默认开启。每轮最多 3 次不同的只读查询，合计约 2000 tokens，限制在本轮任务和消息快照内。续答可能产生费用，可设为 `false` 关闭。

| 驱动 | 历史查询方式 |
| --- | --- |
| `claude-cli`、`codex-exec` | 临时 MCP 桥接，需要 POSIX `mkfifo`。桥接不可用时保留基础上下文 |
| `codex-cli`、`codex-app-server`、`agy-cli` | 仅讨论模式下支持单行 `[查询] {"name":"get_message","arguments":{"messageId":42}}`，需要可恢复的会话才能续答 |
| `openai-compatible` | 开启 `enableReadTools` 后使用函数调用，受 `maxToolSteps` 限制 |

</details>

## 常用命令

| 操作 | 命令 |
| --- | --- |
| 暂停、继续、总结、限制自动发言次数 | `/stop` · `/continue` · `/summary` · `/rounds 3` |
| 列出项目、切换项目、开始新任务 | `/projects` · `/cwd current` · `/new` |
| 查看成员、模型和推理强度 | `/agents` · `/model` · `/effort` |
| 追踪和处理交接 | `/pending` · `/resume H2` · `/cancel H2` |
| 查看共享记录和投递情况 | `/board` · `/context codex` |
| 切换模式、检查独立工作目录 | `/mode discuss` · `/mode work` · `/worktree status` |
| 查看当前群配置和全部命令 | `/status` · `/help` |

## 参与开发

欢迎提交可复现的 [Issue](https://github.com/schhaohao/lark_plugins/issues) 或 PR。反馈上下文问题时，请附上脱敏后的消息顺序、驱动名和 `/context` 输出。请勿上传 `.env`、数据库或私有项目内容。

阅读 [开发指南](./docs/DEVELOPMENT.md) 和 [设计背景](./DESIGN.md)。提交前运行 `npm run typecheck`、`npm test` 和 `npm run build`。

## License

[MIT](./LICENSE)
