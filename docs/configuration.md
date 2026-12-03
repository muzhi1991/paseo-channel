# Configure a channel

[简体中文](configuration.zh-CN.md) · [Quick start](../README.md)

Open the plugin on the **host that runs the agent**. Give each configuration a recognizable display name. Save a service before binding it. The UI currently uses Chinese labels.

| | Local process · 本地 · stdio | HTTP · 远程 MCP · HTTP |
| --- | --- | --- |
| What to supply | Executable, one argument per row, optional working directory and environment | Complete MCP endpoint URL and optional bearer token |
| Who starts it | Paseo starts the command on the daemon host and uses its stdin/stdout | The service operator runs the server. A local or remote URL works |
| What Verify checks | MCP initialization, channel capability and ping. Verification can start a temporary child process | MCP initialization, channel capability, a standalone GET event stream and ping |
| What a successful test establishes | The MCP server is reachable. Check platform pairing and actual message delivery separately | The authenticated channel connection works. Test delivery after binding |

### Local services

![The local stdio form with one argument on its own row](../assets/stdio-setup.png)

Select **wecom**, **telegram** or **discord** under **本地 · stdio → 服务模板**. The plugin fills the launcher and uses the running host’s Node executable. On desktop this comes with Paseo. A headless Node host needs built-in `node:sqlite` for WeCom and Telegram (Node 22.13+). Custom templates use their configured command.

| Template | Configuration | First message |
| --- | --- | --- |
| Telegram | Create a bot with BotFather and put its token in the service’s `TELEGRAM_BOT_TOKEN` environment variable. | DM the bot from an approved Telegram user ID. One poller can own each bot account and state directory. |
| Discord | Create a bot, enable **Message Content Intent**, invite it to a shared server, and set `DISCORD_BOT_TOKEN`. | DM from an approved Discord user ID. For channels and mentions, configure the upstream group rules. |
| WeCom | Choose the bundled **wecom** template or run it as an HTTP service. | DM the bot and check the reply in the same chat. See [WeCom AI Bot](#wecom-ai-bot). |

**Allow the first DM.** For a new Telegram or Discord setup, you can allow a known platform user ID directly on the daemon. Before the first connection, create the service’s `access.json` with the following content. Replace the example ID with your own **user ID**, keep it a string, and restrict the file to the daemon user. For an existing file, update its allowlist and preserve its other settings.

```json
{"dmPolicy":"allowlist","allowFrom":["123456789"],"groups":{},"pending":{}}
```

The default paths are `~/.claude/channels/telegram/access.json` and `~/.claude/channels/discord/access.json`. Use the corresponding state directory if you override `TELEGRAM_STATE_DIR` or `DISCORD_STATE_DIR`. In the alternative pairing flow, an unknown sender’s first message produces a code. Approve it using the upstream procedure and send a new message. The slash commands in the upstream guides run in Claude Code. [Telegram access](../services/telegram/ACCESS.md) · [Discord access](../services/discord/ACCESS.md)

**Bring your own stdio server.** Enter its launch command directly, or put a folder under the daemon’s service catalog containing a Claude-style `.mcp.json` or an executable named `start`. Open **管理服务目录 → 刷新列表** to load it. **从 URL 安装** clones the HTTPS Git source you enter and copies the selected service into the catalog. Review downloaded code and prepare its dependencies before verifying or binding. The daemon runs it with its own user permissions. Previously installed catalog folders may retain their own launch scripts.

### WeCom AI Bot

Get the Bot ID and Secret for a WebSocket AI Bot in WeCom administration. For standalone HTTP or history commands, use Node 22.13+ in the installed service directory. [WeCom SDK](https://github.com/WecomTeam/aibot-node-sdk)

```sh
cd "${PASEO_HOME:-$HOME/.paseo}/plugin-data/paseo-channel/services/wecom"
```

**One agent.** In the plugin settings, select **本地 · stdio → 服务模板 → wecom**. Add `WECOM_BOT_ID` and `WECOM_BOT_SECRET` to the environment, click **验证连接** and **保存服务**, then bind it from the agent’s **Channel** menu. Verify checks configuration and the MCP handshake locally. To check the WeCom credentials and delivery, DM the bot “Please reply pong in this chat” and confirm the original in Paseo and the reply in WeCom.

**Several agents or continuous archiving.** Stop any stdio instance for this bot. Supply its bot credentials to the service process and run `node dist/server.mjs --http` in the same directory. In Paseo, create a separate **远程 MCP · HTTP** configuration for each agent, for example `http://127.0.0.1:8790/mcp?chat_id=CHAT_ID`. Replace `CHAT_ID` with the value from an incoming message’s details or from `node dist/history.mjs chats` in the service directory. Use different chat IDs to deliver to one agent per chat. Every matching connection receives the event, and the unfiltered `/mcp` matches all chats. On another host, use its reachable HTTPS endpoint and enter the service’s `WECOM_HTTP_TOKEN` in Paseo’s Bearer field. The HTTP service requires this separate token when listening on a non-loopback address.

The service archives messages delivered to the bot in SQLite and stores decrypted attachments on the service host. Push filters act after archiving. Sessions with a chat filter also scope history and reply tools to matching chats. Anyone given the shared HTTP token can open a new session with a different filter. [Service reference (Chinese)](../services/wecom/README.md)

### HTTP services

![HTTP form with a sample endpoint and an empty bearer token field](../assets/http-setup.png)

Choose **远程 MCP · HTTP**. Enter the full MCP endpoint, for example `https://channel.example.org/mcp`. For a private service enter its bearer token. The hostname must resolve from the daemon. Use HTTPS when sending credentials over a network. Changing the URL requires re-entering or removing any saved credentials.

The server advertises `experimental["claude/channel"]` during MCP initialization. After initialization its standalone GET SSE stream must accept unsolicited notifications. The event body can be as small as:

```json
{"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"content":"Can you confirm the build?","meta":{"chat_id":"demo"}}}
```

`content` is text and optional `meta` maps strings to strings. Upstream tools describe how to reply. A notification-only service can omit tools.

### Binding and troubleshooting

Once bound, the agent’s Channel button shows the service name. After a restart, opening Paseo and connecting to the host automatically restores saved channel connections. You can leave the agent tab closed. The first incoming message resumes its conversation. Running work and pending approvals keep their place.

Archiving the agent releases its binding, stops its listener and clears pending events. The service and its credentials remain available to bind to another agent. After restoring the archived agent, select **Channel** in its conversation to bind it again.

![Channel menu confirming a Telegram binding](../assets/binding.png)

- Click **Channel** beside the interactive agent’s input, or **绑定 Agent** in the service settings. A configuration binds to one agent, and an agent binds to one configuration. Unbind it before moving it. A new binding made during a running turn loads on the next session open or when you click **重新连接** while the agent is idle.
- **Channel** appears for agents with an existing binding or an available service. Start by saving a service if the button is absent.
- If Verify succeeds but the timeline stays empty, check the upstream platform’s access rules, the bound agent and **待投递** (pending). A busy agent waits until it can receive a turn. If only replies are missing, check whether the agent called the upstream reply tool. Ordinary assistant output stays in Paseo.
- If reconnection restores notifications but reply tools are missing, use **重新连接** while the agent is idle. Two HTTP configurations may share a URL if the upstream routes its replies per MCP session. Local launch configurations are exclusive by default. Use the same `PASEO_CHANNEL_EXCLUSIVE` value in two different launch configurations that share an exclusive account.

### Data and permissions

The plugin runs on the daemon. The HTTP credential and stdio launch configuration are encrypted in host settings. The daemon stores the encryption key under `$PASEO_HOME/plugin-data/paseo-channel/`. Incoming messages, sender metadata and tool results enter the bound agent’s context and may reach its model provider. Tool calls go to that binding’s upstream server, which may send messages or handle files according to its own permissions. Each provider must support the injected HTTP MCP endpoint and be able to reach the daemon’s loopback interface.

Pending events are held in memory, up to 100 per binding. A restart or unbind clears them. Offline replay depends on the upstream server. macOS has been exercised with Paseo; other host operating systems have not been verified for this release.
