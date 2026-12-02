把外部聊天渠道绑定到负责这项工作的 Paseo Agent。例如，测试同事从发布群发来验收结果时，插件会把正文作为新的输入送进该 Agent 的现有会话。时间线显示来源和原文，Agent 也可以调用渠道服务提供的回复工具，把答复发回原聊天。

在宿主的插件设置中添加服务、验证连接并保存，然后用交互 Agent 输入框旁的 Channel 按钮或设置页完成绑定。每个绑定有独立的 MCP 会话。多个 HTTP 配置可共用 URL，上游须按会话推送各自的通知。

需要 Paseo 0.18.0 或以上，已在 macOS 验证。插件设置与控件使用中文。HTTP 服务须提供 daemon 可访问的 Streamable HTTP MCP 地址和独立 GET 事件流。四个随附模板均使用 Bun，使用前须在服务主机安装所选模板的锁定依赖。

企业微信模板使用智能机器人的 Bot ID 和 Secret，通过 WebSocket 连接企微。一个 Agent 可直接绑定本地 stdio 模板。需要持续归档或按群分流时，可运行一个常驻 HTTP 服务，给不同 Agent 配置各自的会话 ID。每个匹配的连接都会收到通知。服务先将来信归档到 SQLite，再按条件推送，解密的附件也保存在服务主机。归档默认位于 `$PASEO_HOME/plugin-data/paseo-channel/state/wecom/`。Agent 可以通过工具查历史、回复消息或发送文件。HTTP 服务监听非回环地址时须配置独立的 Bearer Token。

Fakechat 默认在本机 8787 端口提供浏览器聊天。Telegram 和 Discord 需要机器人 Token 和平台访问规则，默认与 Claude Code 共用 `~/.claude/channels/<name>/`，其中包含允许名单、收件文件，也可通过 `.env` 存放 Token。工具权限审批在 Paseo 中完成。

凭据和启动配置加密保存在宿主上。本地命令以 daemon 用户身份运行。选择从 URL 安装时，插件把指定的 HTTPS Git 来源下载到服务目录。来信、发送者元数据和工具结果会进入绑定 Agent 的上下文，并可能发送给其模型提供方。工具参数会发给绑定的上游。provider 需支持本机 HTTP MCP 工具端点。一个 Agent 同时绑定一条配置，每个绑定最多在内存中暂存 100 条消息，重启插件或解绑会清空队列。
