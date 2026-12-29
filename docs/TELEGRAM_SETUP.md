# Telegram 多机器人接入与实测手册

本手册带你 5 分钟内把 Claude Code、Codex、AGY（以及 DeepSeek / Grok / Harness 等任意 N 个 Agent）拉进 Telegram 群聊，实现与飞书完全一致的「1 位老板 + N 位 AI 下属」协作体验（基于 `grammY` 长轮询，无需公网服务器或 Webhook）。

---

## 一、用 `@BotFather` 创建 N 个机器人（30 秒一个）

在 Telegram 搜索官方机器人 **`@BotFather`**，为每个启用的下属创建一个独立 Bot：

1. 发送 `/newbot`，依次填写显示名称（如 `Claude Teammate`）和用户名（必须以 `bot` 结尾，如 `my_claude_dev_bot`）。
2. 保存返回的 **Bot Token**（形如 `123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxx`）。
3. 重复上述步骤创建 `Codex`、`AGY`（以及可选的 `DeepSeek`、`Grok`、`Harness`）机器人；建议用 `/setuserpic` 给每个 Bot 传不同头像。

---

## 二、关闭主监听器的 Privacy Mode（实现老板免 `@` 直接发言）

Telegram 机器人默认开启 **Group Privacy Mode**，只能看到 `@自己` 和 `/命令` 消息。为了让老板像真人群里一样直接说话（无需每次 `@`）：

1. 在 `@BotFather` 发送 **`/setprivacy`**；
2. 选择你在 `config.yaml` 中配置的 **`telegram.primaryListener`** 对应的机器人（默认 `AGY`）；
3. 选择 **`Disable`**（立即生效，无需任何审批！）。

> 注：其余机器人保持默认 Privacy Mode 即可；因为所有机器人托管在同一个本地 Hub 进程里，它们会通过本地 `GroupBus` 自动共享老板和同事的全部消息，彻底绕开 Telegram“Bot 之间不互相推送消息”的限制。

---

## 三、配置 `.env` 与 `config.yaml`

```bash
cp .env.example .env
cp config.example.yaml config.yaml
```

1. **编辑 `.env`**：填入每个机器人的 `TELEGRAM_*_BOT_TOKEN`。
   - 如果不知道自己的数字 Telegram User ID，可先向 `@userinfobot` 发消息获取（或在 `TELEGRAM_BOSS_USER_IDS` 先填 `1`，启动后在群里发一句话，控制台日志会直接打印你的 `senderUserId`）。
   - 如果本机访问 Telegram API 需要代理，设置 `HTTPS_PROXY=http://127.0.0.1:7890`（或 `TELEGRAM_PROXY_URL`），启动时运行 `NODE_USE_ENV_PROXY=1 npm run dev` 即可走代理。
2. **编辑 `config.yaml`**：
   - 将 `telegram.enabled` 设为 `true`（如果只想跑 Telegram 不跑飞书，可将 `feishu.enabled` 设为 `false`；也可以两者同时为 `true` 双平台并行在线！）。

---

## 四、一键在线体检（校验 Token 与隐私模式）

```bash
npm run doctor:telegram
```

正常输出会显示：
- 每个启用的机器人 `✅ Connected! @your_bot_name`；
- 主监听器是否已关闭 Privacy Mode（如果忘了关，体检会直接给黄色提醒）。

---

## 五、建群、拉机器人并启动

1. 在 Telegram 新建一个群聊（如“项目 A 研发群”），把你的几个机器人全部拉进群。
2. 本机启动 Hub：
   ```bash
   npm run dev
   # 若需走环境变量中的代理：
   NODE_USE_ENV_PROXY=1 npm run dev
   ```
3. 在群里发 `/status`，机器人会回复本群的 `chat_id`（格式 `tg:-100xxxxxxxxxx`）、当前工作目录和下属列表。
4. 在群里直接发 `/cwd <项目路径或别名>` 为该群绑定项目目录，开始像 4~N 人真人群一样讨论与派活！

---

## 六、进阶玩法：Telegram Forum Topics（一个大群管多个项目！）

Telegram 支持在超级群中开启 **Topics（话题模式）**，而本 Hub 默认开启了 `telegram.isolateForumTopics: true`：
- 在同一个 Telegram 话题群里，每新建一个 Topic（例如 `#支付服务`、`#前端重构`、`#量化策略`），都会自动映射为独立的房间 ID：`tg:-100xxxx:<thread_id>`；
- 你可以在 `#支付服务` 话题下发 `/cwd payment`，在 `#量化策略` 话题下发 `/cwd quant`——**同一个群的不同话题各自绑定不同代码仓库与独立 Agent 会话，互不干扰！**

---

## 七、常见报错速查表

| 现象 / 报错 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| 老板不 `@` 机器人时群里没反应 | 主监听器未在 `@BotFather` 关闭 Privacy Mode | 跑 `npm run doctor:telegram` 检查；在 `@BotFather` 发 `/setprivacy` → 选主监听器 → `Disable`，或将其设为群管理员（修改隐私模式后需将该 Bot 踢出重拉进群生效） |
| 启动连不上 `api.telegram.org` 超时 | 本地网络需要代理 | 设置 `HTTPS_PROXY=http://127.0.0.1:7890` 并用 `NODE_USE_ENV_PROXY=1 npm run dev` 启动 |
| 控制台提示 `Blocked Telegram message from unauthorized user` | 你的数字 ID 不在 `TELEGRAM_BOSS_USER_IDS` 中 | 把日志打印的 `senderUserId` 填入 `.env` 的 `TELEGRAM_BOSS_USER_IDS` 后重启 |
| 群里流式输出偶尔停顿 1~2 秒 | 触发 Telegram 群聊每秒 1 次编辑频控（429） | 属正常保护机制，Hub 会自动按 `retry_after` 退避并在最终定稿帧补全完整内容；也可将 `telegram.streamThrottleMs` 调大到 `1200` |
| 报 `409 Conflict: terminated by other getUpdates request` | 同一个 Bot Token 在别处也在轮询 | 停掉另一处运行该 Bot 的进程，确保同一 Token 只有一个实例在跑 |
