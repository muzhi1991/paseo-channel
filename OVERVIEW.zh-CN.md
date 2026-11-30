把外部聊天渠道绑定到负责这项工作的 Paseo Agent。例如，测试同事从发布群发来验收结果时，插件会把正文作为新的输入送进该 Agent 的现有会话。时间线显示来源和原文，Agent 也可以调用渠道服务提供的回复工具，把答复发回原聊天。

在宿主的插件设置中添加服务、验证连接并保存，然后用交互 Agent 输入框旁的 Channel 按钮或设置页完成绑定。每个绑定有独立的 MCP 会话。多个 HTTP 配置可共用 URL，上游须按会话推送各自的通知。

需要 Paseo 0.18.0 或以上，已在 macOS 验证。HTTP 服务须提供 daemon 可访问的 Streamable HTTP MCP 地址和独立 GET 事件流，按需填写 Bearer Token。本地 stdio 服务需要 daemon 主机可以运行的启动程序。随附的 Fakechat、Telegram 和 Discord 模板使用 Bun，连接前须在主机为选定模板安装锁定的依赖。Fakechat 无需账号，Telegram 和 Discord 需要机器人 Token 和平台访问配置。

凭据和启动配置加密保存在宿主上。本地命令以 daemon 用户身份运行。选择从 URL 安装时，插件把指定的 HTTPS Git 来源下载到服务目录。来信、发送者元数据和工具结果会进入绑定 Agent 的上下文，并可能发送给其模型提供方。工具参数会发给绑定的上游。provider 需支持本机 HTTP MCP 工具端点。一个 Agent 同时绑定一条配置，每个绑定最多在内存中暂存 100 条消息，重启插件或解绑会清空队列。
