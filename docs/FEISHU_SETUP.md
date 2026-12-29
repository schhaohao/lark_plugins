# 飞书多机器人接入与首次实测手册

本手册用于帮你从零完成飞书开放平台配置，并顺利跑通「1 位老板 + N 位 AI 下属」的真实项目群协作（无需公网 IP / 域名 / 内网穿透）。

---

## 一、前置准备

1. **飞书团队与管理员权限**
   - 推荐使用你自己创建的个人/测试飞书团队（你本人即为企业管理员，创建自建应用和审批权限秒批）。
   - 如果在公司租户下且不方便申请 `im:message.group_msg`（全群消息）权限，可跳过该权限，改用 `@所有人` 或 `@某机器人` 触发讨论。
2. **本机环境**
   - Node.js `>= 22.13`（推荐 Node 24）
   - 安装依赖并先跑一次本地体检：
     ```bash
     npm install
     npm run doctor
     ```

---

## 二、创建飞书企业自建应用（每个 AI 下属 1 个应用）

打开 [飞书开放平台开发者后台](https://open.feishu.cn/app)，为每个需要启用的 AI 下属分别创建一个 **企业自建应用**（例如先建 `Claude`、`Codex`、`AGY` 3 个；未来想加 `DeepSeek`、`Grok`、`Harness` 按同样流程追加即可）：

1. 点击 **「创建企业自建应用」**，填写名称并上传不同头像（群里更好区分）。
2. 进入应用详情 → 左侧 **「添加应用能力」** → 开启 **「机器人」**。
3. 进入左侧 **「凭证与基础信息」**，记下每个应用的 **`App ID`** 和 **`App Secret`**。

---

## 三、批量导入权限（一键复制）

进入每个应用的左侧 **「权限管理」** → 点击 **「批量导入/导出权限」**，直接粘贴下方 JSON：

### 1. 主监听器应用（默认 `AGY`，仅需 1 个应用开全群消息权限）
用于支持**老板在群里免 `@` 直接发言**，同时支持下载图片/文件附件：

```json
{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message:send_as_bot",
      "im:message.group_at_msg:readonly",
      "im:message.group_msg",
      "im:resource"
    ],
    "user": []
  }
}
```

### 2. 其他机器人应用（如 `Claude`、`Codex`、`DeepSeek`、`Grok` 等）
只需接收 `@自己` 的消息、发消息与拉取资源：

```json
{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message:send_as_bot",
      "im:message.group_at_msg:readonly",
      "im:resource"
    ],
    "user": []
  }
}
```

> 说明：`im:resource` 用于当你在群里发送报错截图或代码文件时，机器人可以下载并透传给本地 Agent 看图排障。

---

## 四、配置 `.env` 与 `config.yaml`

先在本地项目根目录生成配置文件：

```bash
cp .env.example .env
cp config.example.yaml config.yaml
```

1. **编辑 `.env`**：填入各应用的 `App ID`、`App Secret`（以及若启用 DeepSeek / Grok 对应的 API Key）。
   - 如果暂时不知道自己的飞书 `open_id`，先填 `BOSS_OPEN_IDS=ou_placeholder` 占位，第 6 步会教你怎么 5 秒获取真实值。
2. **编辑 `config.yaml`**：
   - 在 `projects:` 下添加你常用的本地项目短别名（例如 `payment: "~/workspace/payment-service"`）；
   - 按需将 `agents:` 中想启用的下属设为 `enabled: true`；
   - 确认 `feishu.primaryListener` 与你开通了 `im:message.group_msg` 权限的那个应用 ID 一致（默认 `agy`）。

运行飞书连通性体检：

```bash
npm run doctor:feishu
```

若所有启用的应用均显示 `✅ Agent "xxx" Feishu Live Auth: Connected! ... open_id=ou_...`，说明凭证和机器人能力全部正常。

---

## 五、开启 WebSocket 长连接并发布应用

> ⚠️ **关键顺序**：飞书开放平台要求**本地客户端先连上一次 WebSocket**，页面上才能点击保存「使用长连接接收事件」！

1. 先在本机启动 Hub：
   ```bash
   npm run dev
   ```
   看到控制台输出每个机器人 `Feishu WSClient connected` 即可保持窗口运行。
2. 回到每个应用的飞书开发者后台 → 左侧 **「事件与回调」**：
   - **事件配置 → 订阅方式**：选择 **「使用长连接接收事件」**，点击保存；
   - 点击 **「添加事件」**，搜索并勾选 **`im.message.receive_v1`（接收消息 v2.0）**。
3. 左侧 **「版本管理与发布」** → 点击 **「创建版本」** → 填版本号（如 `0.1.0`）和更新说明 → 提交发布（个人团队管理员直接审批通过）。
4. 全部应用发布后，在飞书客户端新建一个群（例如“XX 项目研发群”），把这几个机器人全部拉进群。

---

## 六、获取你的 `BOSS_OPEN_IDS` 与群 `chat_id`

1. 确保 `npm run dev` 正在运行，在刚才拉好的飞书群里随便发一句 `测试`。
2. 因为目前 `.env` 里还是占位 `BOSS_OPEN_IDS`，Hub 会出于安全拦截这条消息，同时在终端打印一行黄色日志：
   ```text
   [WARN] [feishu-gateway] Blocked message from unauthorized sender ... {"chatId":"oc_xxxxxx","senderOpenId":"ou_yyyyyy"}
   ```
3. 把 `ou_yyyyyy` 填入 `.env` 的 `BOSS_OPEN_IDS=ou_yyyyyy`，重启 `npm run dev`。
4. 在群里发 `/status`，机器人会立刻回复当前群的 `chat_id`（`oc_xxxxxx`）、工作目录、模式和所有下属状态。
5. 如果你有多个项目群，可以把各群的 `chat_id` 写入 `config.yaml` 的 `rooms:` 预设，或进群直接发 `/cwd <项目别名>` 动态绑定。

---

## 七、首次实测 6 步验收清单

建议明天上线后按以下顺序测试，5 分钟验完所有核心体验：

1. **基础状态自检**：群里发 `/status` 和 `/agents` → 确认群 ID、工作目录、已接入下属和驱动全部正确。
2. **免 `@` 全员讨论**：直接发一句“*看看当前仓库的架构，有什么容易踩坑的地方？你们先讨论一下*” → 观察是否依次出现不同头像的流式卡片、互相蓝色 `@` 接茬，并在收敛后自动停止（`[PASS]` 静默不发空卡）。
3. **显式单人点名**：发 `@Codex 只看一下 store.ts 有没有潜在竞态` → 确认只有 Codex 回复，其他下属不插嘴但本地记账。
4. **老板随时打断**：群发一个问题后，在第一个下属输出到一半时立刻发 `停` 或发一条新指令 → 确认旧卡片显示 `已中止` 且旧回答不会污染后续讨论。
5. **截图排障透传**：往群里发一张报错截图或代码截图，再附一句“*帮我看看这张图报什么错*” → 确认附件被下载到 `data/attachments/` 并传给下属分析。
6. **多项目隔离 + Worktree 并发写代码**：
   - 新建第二个飞书群拉入同一批机器人，发 `/cwd <另一个项目路径>`，验证两群目录与会话完全独立；
   - 在测试仓库群里发 `/worktree on` 和 `/mode work`，派活给两位下属，再发 `/worktree status` 查看各自独立分支 `lark/<群>/<botId>` 与变更状态。

---

## 八、常见报错速查表

| 现象 / 报错 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| 飞书后台保存「长连接」提示无活跃连接 | 还没启动本地 `npm run dev` 或 `App ID/Secret` 填错 | 先运行 `npm run doctor:feishu` 校验凭证，再启动 `npm run dev` 后点保存 |
| 老板不 `@` 机器人时群里完全没反应 | 主监听器未开通 `im:message.group_msg` 或改完权限未重新发布版本 | 给 `primaryListener` 对应应用开通 `im:message.group_msg` 并发布新版本 |
| 终端打印 `Blocked message from unauthorized sender` | 发送者不在 `BOSS_OPEN_IDS` 白名单中 | 把日志里的 `senderOpenId` 加入 `.env` 的 `BOSS_OPEN_IDS` 后重启 |
| 机器人能收消息但发不出卡片 | 群设置禁止机器人发言，或缺少 `im:message:send_as_bot` 权限 | 检查群管理 → 发言权限设为「所有群成员」，并确认已发布权限版本 |
| `CLI unavailable` 或 Agent 回复超时 | 本地 `claude`/`codex`/`agy` 未在 `$PATH` 或未完成登录 | 终端直接运行 `claude --version` / `codex --version` / `agy --version` 并确认登录态 |
| `Worktree 开启失败` | 当前群绑定的 `cwd` 不是 Git 仓库（或尚无任何 commit） | 先在目标目录 `git init && git commit` 或用 `/cwd` 切到已初始化的 Git 仓库 |
