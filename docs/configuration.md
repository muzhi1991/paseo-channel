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

For a bundled template, install Bun and prepare the dependencies for **only the service you want**. Replace `telegram` with `discord`, `wecom`, or `fakechat` as needed. The command downloads the dependencies pinned in that service’s Bun lockfile from the npm registry.

```sh
cd "${PASEO_HOME:-$HOME/.paseo}/plugin-data/paseo-channel/services/telegram"
bun install --frozen-lockfile --ignore-scripts
```

In **服务模板**, select the template to fill the command and arguments. The daemon must be able to find the executable. Use its absolute path if the daemon has a different PATH from your terminal.

| Template | Configuration | First message |
| --- | --- | --- |
| Fakechat | No account. Optional `FAKECHAT_PORT` changes the default port 8787. | Open the loopback URL on the daemon host after binding. Send a message that asks for a reply. |
| Telegram | Create a bot with BotFather and put its token in the service’s `TELEGRAM_BOT_TOKEN` environment variable. | DM the bot from an approved Telegram user ID. One poller can own each bot account and state directory. |
| Discord | Create a bot, enable **Message Content Intent**, invite it to a shared server, and set `DISCORD_BOT_TOKEN`. | DM from an approved Discord user ID. For channels and mentions, configure the upstream group rules. |
| WeCom | Set `WECOM_BOT_ID` and `WECOM_BOT_SECRET` (via env or `${PASEO_HOME:-~/.paseo}/plugin-data/paseo-channel/state/wecom/.env`). Includes built-in SQLite history and media decryption/archival without `wecom-cli`. For 24x7 archival or multi-agent chat routing, run `bun run daemon` in the service folder and connect via **远程 MCP · HTTP** at `http://127.0.0.1:8790/mcp`. | Send a DM or group message to the AI Bot. Only one active WebSocket process can hold a given bot account; if separate configurations share a bot with different state dirs, point them at the same `WECOM_LOCK_DIR` (or set `PASEO_CHANNEL_EXCLUSIVE`). |

**Allow the first DM.** For a new Telegram or Discord setup, you can allow a known platform user ID directly on the daemon. Before the first connection, create the service’s `access.json` with the following content. Replace the example ID with your own **user ID**, keep it a string, and restrict the file to the daemon user. For an existing file, update its allowlist and preserve its other settings.

```json
{"dmPolicy":"allowlist","allowFrom":["123456789"],"groups":{},"pending":{}}
```

The default paths are `~/.claude/channels/telegram/access.json` and `~/.claude/channels/discord/access.json`. Use the corresponding state directory if you override `TELEGRAM_STATE_DIR` or `DISCORD_STATE_DIR`. In the alternative pairing flow, an unknown sender’s first message produces a code. Approve it using the upstream procedure and send a new message. The slash commands in the upstream guides run in Claude Code. [Telegram access](../services/telegram/ACCESS.md) · [Discord access](../services/discord/ACCESS.md)

**Bring your own stdio server.** Enter its launch command directly, or put a folder under the daemon’s service catalog containing a Claude-style `.mcp.json` or an executable named `start`. Open **管理服务目录 → 刷新列表** to load it. **从 URL 安装** clones the HTTPS Git source you enter and copies the selected service into the catalog. Review downloaded code and prepare its dependencies before verifying or binding. The daemon runs it with its own user permissions. Previously installed catalog folders may retain their own launch scripts.

### HTTP services

![HTTP form with a sample endpoint and an empty bearer token field](../assets/http-setup.png)

Choose **远程 MCP · HTTP**. Enter the full MCP endpoint, for example `https://channel.example.org/mcp`. For a private service enter its bearer token. The hostname must resolve from the daemon. Use HTTPS when sending credentials over a network. Changing the URL requires re-entering or removing any saved credentials.

The server advertises `experimental["claude/channel"]` during MCP initialization. After initialization its standalone GET SSE stream must accept unsolicited notifications. The event body can be as small as:

```json
{"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"content":"Can you confirm the build?","meta":{"chat_id":"demo"}}}
```

`content` is text and optional `meta` maps strings to strings. Upstream tools describe how to reply. A notification-only service can omit tools.

### Binding and troubleshooting

Once bound, the agent’s Channel button shows the service name.

![Channel menu confirming a Telegram binding](../assets/binding.png)

- Click **Channel** beside the interactive agent’s input, or **绑定 Agent** in the service settings. A configuration binds to one agent, and an agent binds to one configuration. Unbind it before moving it. A new binding made during a running turn loads on the next session open or when you click **重新连接** while the agent is idle.
- **Channel** appears for agents with an existing binding or an available service. Start by saving a service if the button is absent.
- If Verify succeeds but the timeline stays empty, check the upstream platform’s access rules, the bound agent and **待投递** (pending). A busy agent waits until it can receive a turn. If only replies are missing, check whether the agent called the upstream reply tool. Ordinary assistant output stays in Paseo.
- If reconnection restores notifications but reply tools are missing, use **重新连接** while the agent is idle. Two HTTP configurations may share a URL if the upstream routes its replies per MCP session. Local launch configurations are exclusive by default. Use the same `PASEO_CHANNEL_EXCLUSIVE` value in two different launch configurations that share an exclusive account.

### Data and permissions

The plugin runs on the daemon. The HTTP credential and stdio launch configuration are encrypted in host settings. The daemon stores the encryption key under `$PASEO_HOME/plugin-data/paseo-channel/`. Incoming messages, sender metadata and tool results enter the bound agent’s context and may reach its model provider. Tool calls go to that binding’s upstream server, which may send messages or handle files according to its own permissions. Each provider must support the injected HTTP MCP endpoint and be able to reach the daemon’s loopback interface.

Pending events are held in memory, up to 100 per binding. A restart or unbind clears them. Offline replay depends on the upstream server. macOS has been exercised with Paseo; other host operating systems have not been verified for this release.
