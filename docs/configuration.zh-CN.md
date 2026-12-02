# 配置 Channel

[English](configuration.md) · [快速开始](../README.zh-CN.md)

在运行目标 Agent 的宿主打开 **设置 → 宿主 → 插件 → Paseo Channel → 添加服务**。填一个方便辨认的名称，先保存服务，再绑定 Agent。

| | 本地 · stdio | 远程 MCP · HTTP |
| --- | --- | --- |
| 填写什么 | 启动程序、每行一个参数、可选工作目录和环境变量 | 完整 MCP 地址和可选 Bearer Token |
| 谁运行服务 | 插件在 daemon 主机启动子进程，通过标准输入输出通信 | 由服务提供方启动。本机或远程地址都可以 |
| 验证连接 | 初始化 MCP、检查 Channel 能力、执行 ping。可能临时启动子进程 | 初始化 MCP、检查 Channel 能力、建立独立 GET 事件流、执行 ping |

### 本地服务与机器人

![本地服务表单示例，每个启动参数单独一行](../assets/stdio-setup.png)

随附模板都使用 Bun。先在 daemon 主机安装 Bun，再准备所选服务的依赖。下面以 Telegram 为例；使用 Discord、WeCom 或 Fakechat 时把最后一级目录换成 `discord`、`wecom` 或 `fakechat`。这条命令会从 npm registry 下载该模板的 Bun 锁文件记录的依赖。

```sh
cd "${PASEO_HOME:-$HOME/.paseo}/plugin-data/paseo-channel/services/telegram"
bun install --frozen-lockfile --ignore-scripts
```

在 **本地 · stdio → 服务模板** 中选择服务，插件会填好启动参数。若终端能运行而插件提示找不到程序，在「启动程序」中填 daemon 主机上 Bun 的绝对路径。

| 模板 | 需要配置 | 首次验证收发 |
| --- | --- | --- |
| Fakechat | 无需账号。可用 `FAKECHAT_PORT` 修改默认端口 8787。 | 绑定后在 daemon 主机浏览器打开 `http://127.0.0.1:8787`，发送「请回复 pong」。 |
| Telegram | 通过 BotFather 创建机器人，把 Token 填入服务环境变量 `TELEGRAM_BOT_TOKEN`。同一机器人账号和状态目录各限一个轮询进程。 | 用已获准的 Telegram 账号私聊机器人。 |
| Discord | 创建机器人，打开 **Message Content Intent**，邀请到共用服务器，在环境变量填写 `DISCORD_BOT_TOKEN`。 | 用已获准账号私聊；群组和提及规则按上游访问策略配置。 |
| 企业微信 | 选择内置 **wecom** 模板，也可在服务主机上独立运行 HTTP 服务。 | 私聊机器人并在原聊天确认回复。[企业微信智能机器人](#企业微信智能机器人) |

**Telegram 和 Discord 首次私聊授权。** 已知自己的平台用户 ID 时，可以直接在 daemon 上配置允许名单。全新服务可在首次连接前创建下面的 `access.json`，把示例字符串换成自己的**用户 ID**，限制为 daemon 用户可读写。已有文件时，只更新允许名单，保留原有分组和配对记录。

```json
{"dmPolicy":"allowlist","allowFrom":["123456789"],"groups":{},"pending":{}}
```

默认文件为 `~/.claude/channels/telegram/access.json` 或 `~/.claude/channels/discord/access.json`。指定了 `TELEGRAM_STATE_DIR` 或 `DISCORD_STATE_DIR` 时使用相应目录。也可以使用上游配对流程：陌生用户首次私聊会收到配对码，批准后需重新发送消息。上游文档中的斜杠命令在 Claude Code 中运行。[Telegram 访问规则](../services/telegram/ACCESS.md) · [Discord 访问规则](../services/discord/ACCESS.md)

**自己的 stdio 服务。** 可以直接填启动程序和参数，也可以在 daemon 的服务目录下新建子目录，提供 Claude 格式的 `.mcp.json` 或名为 `start` 的可执行脚本，再点 **管理服务目录 → 刷新列表**。点 **从 URL 安装** 会克隆你提供的 HTTPS Git 来源，将所选服务复制到目录。请在验证或绑定前检查代码、准备依赖，服务将以 daemon 用户身份运行。已有服务目录可能保留旧版或自行修改的启动脚本。

### 企业微信智能机器人

在企业微信后台获取支持 WebSocket 长连接的智能机器人的 Bot ID 和 Secret。在运行服务的主机上为模板安装一次依赖。[企业微信官方 SDK](https://github.com/WecomTeam/aibot-node-sdk)

```sh
cd "${PASEO_HOME:-$HOME/.paseo}/plugin-data/paseo-channel/services/wecom"
bun install --frozen-lockfile --ignore-scripts
```

**一个 Agent 接收消息。** 在插件设置中选择 **本地 · stdio → 服务模板 → wecom**，在环境变量中填入 `WECOM_BOT_ID` 和 `WECOM_BOT_SECRET`，点 **验证连接 → 保存服务**，然后在目标 Agent 的 **Channel** 菜单中绑定。验证连接会在本地检查配置并完成 MCP 握手。要确认企微凭据有效且双向可达，私聊机器人「请在这里回复 pong」，核对 Paseo 时间线的原文和企微原聊天里的回复。

**多个 Agent 分群接收，或需要持续归档。** 先停止占用该机器人的 stdio 实例，为服务进程设置机器人凭据，在上述目录运行 `bun run daemon`。为每个 Agent 各建一条 **远程 MCP · HTTP** 配置，例如 `http://127.0.0.1:8790/mcp?chat_id=CHAT_ID`。将 `CHAT_ID` 换成来信详情里的 `chat_id`，也可在服务目录执行 `bun run history chats` 查看已归档会话。每个群只交给一个 Agent 时，分别填不同的会话 ID。过滤条件有重叠时，所有匹配的连接都会收到消息，未加条件的 `/mcp` 匹配全部会话。服务部署在其他主机时，填 Paseo 能访问的 HTTPS 地址。监听非回环地址时，服务要求配置独立的 `WECOM_HTTP_TOKEN`，把它填到 Paseo 的 Bearer Token 栏。

服务将机器人实际收到的消息存入本机 SQLite，解密的附件也保存在服务主机。推送过滤在归档之后生效。按聊天过滤的 HTTP 会话同时限制历史查询和回复的范围。持有共享 HTTP Token 的客户端可以选用其他过滤条件新建会话。[服务参数、数据目录与历史工具](../services/wecom/README.md)

### HTTP 服务

![远程 MCP 配置示例，Token 栏留空](../assets/http-setup.png)

选择 **远程 MCP · HTTP**，填写 daemon 可访问的完整地址，例如 `https://channel.example.org/mcp`。私有服务可填写 Bearer Token，跨网络传输凭据请使用 HTTPS。修改地址时重新填写或移除已有凭据。

上游在初始化时声明 `experimental["claude/channel"]`，通过独立 GET SSE 连接发送 `notifications/claude/channel`，参数含文本 `content` 和可选的字符串键值表 `meta`。用于回复的工具名称和参数由上游声明。只推送通知的服务可以省略工具。[协议消息示例](configuration.md#http-services)

### 绑定与排障

绑定成功后，点同一个 **Channel** 按钮就能核对当前服务。

![会话 Channel 菜单，当前绑定为 Telegram](../assets/binding.png)

- 在交互 Agent 输入框旁点 **Channel** 选择服务，也可在服务设置点 **绑定 Agent**。一条配置对应一个 Agent，一个 Agent 同时绑定一条配置。换绑前先解除原绑定。Agent 正忙时首次绑定，下次打开会话会加载工具，也可等它空闲时点 **重新连接**。
- 看不到 **Channel** 时，先检查是否有已保存、可用且空闲的服务。已经绑定服务的 Agent 会保留该按钮。
- **验证连接** 成功后，从上游实际发消息验证平台配对和投递。若没有收到，检查平台允许名单、绑定对象和 **待投递** 数量。Agent 忙碌或等待批准时通知会排队。
- 若能收到但没有回到外部聊天，请确认 Agent 调用了上游回复工具。普通助手文本只出现在 Paseo。断线恢复后若缺少工具，可在 Agent 空闲时点 **重新连接**。
- 多条 HTTP 配置可以共用 URL，上游须按 MCP 会话定向返回。本地启动配置默认独占。两个不同启动配置共用独占账号时，可为它们设置相同的环境变量 `PASEO_CHANNEL_EXCLUSIVE`。

### 权限与数据

HTTP 凭据和 stdio 启动配置加密保存在宿主设置中，密钥位于 daemon 的 `$PASEO_HOME/plugin-data/paseo-channel/`。收到的正文、发送者元数据和工具结果会进入绑定 Agent 的上下文，并可能发送给其模型提供方。工具调用会送往绑定的上游；它可能按其权限发送消息或处理文件。provider 需支持注入的 HTTP MCP 端点，并能访问 daemon 的回环地址。

每个绑定的内存队列最多保留 100 条消息。重启或解绑会清空队列。离线消息回放由上游提供。本版已在 macOS 宿主验证，其他系统待实测。
