# <img src="assets/icon.png" alt="" width="40" height="40"> Paseo Channel

[简体中文](README.zh-CN.md) · [Configuration guide](docs/configuration.md)

## Bring a chat message into the agent doing the work

QA signs off in a release chat, but the release plan and earlier decisions are in a Paseo agent called **Release desk**. Bind the chat’s channel to that agent once. The next message from QA enters the same conversation as a new input, so the agent can act on it with the release history already in context.

### 1. Bind the channel to an agent

Open **Release desk**, click **Channel** beside the composer, then select a service you saved in the plugin settings. This example uses **fakechat**, a local browser chat. You can choose a configured WeCom, Telegram, Discord or other Claude Channel MCP service the same way.

![The Channel menu in the Release desk agent offers the saved fakechat service](assets/agent-binding.png)

### 2. Send a message from the external chat

In Fakechat, QA sends “QA passed for v1.4. Please prepare the release checklist.” Paseo delivers the text to **Release desk** automatically. Its timeline shows **fakechat · web** above the original message. If the agent is busy, the message waits for its next available turn. To answer in the external chat, the agent calls the channel’s reply tool when the service provides one.

![Release desk receives the QA sign-off in its timeline with fakechat as the source and web as the sender](assets/agent-injection.png)

## Install and connect a WeCom AI Bot

1. Install the plugin on the Paseo host running the agent. On desktop the built-in channels use Paseo’s own Node runtime. To install from Git using the CLI:

   ```sh
   paseo plugin install git:muzhi1991/paseo-channel
   ```

2. In **Settings → Host → Plugins → Paseo Channel**, select **添加服务 → 本地 · stdio → wecom**. Enter the bot’s **Bot ID** and **Secret**, verify the connection and save.
3. Bind the saved service from the agent’s **Channel** menu. DM the bot “Please reply pong here.” Check the incoming message in Paseo and the reply in the original chat.

Telegram and Discord are available in the same list. Fakechat in the screenshots is a developer example. For continuous archiving or one agent per chat, run the WeCom service independently over HTTP. [WeCom setup and routing](docs/configuration.md#wecom-ai-bot)

To use a hosted channel, choose **远程 MCP · HTTP**, enter the server URL and its optional bearer token, verify, save and bind it the same way.

### How routing works

Each binding has its own upstream MCP connection and a tool endpoint for one agent. Two HTTP configurations may use the same server URL. The server selects the sessions that receive each notification. For example, the WeCom service pushes a group message to every session whose chat filter matches. Incoming `notifications/claude/channel` events carry the text. Reply tool names and arguments come from the upstream server.

Each agent can own one configuration at a time. The plugin holds up to 100 incoming events in memory while its agent is busy or awaiting approval. Unbinding revokes the endpoint and discards queued events. For the resource and privacy implications, see the [configuration guide](docs/configuration.md#data-and-permissions).

To implement a server for another platform, see the [channel server contract and message flow](docs/channel-protocol.md).

### Development and distribution

- From a developer checkout, run `npm run typecheck` and `npm test`. With Bun installed, also run `npm run test:wecom` for the service tests.
- For Git installation and registry submission, see [Publishing](docs/publishing.md). To upgrade a channel, update its source and lockfile, then run `npm run build`. CI verifies the committed bundles.
- The plugin and bundled channel servers use [Apache-2.0](LICENSE). See [NOTICE](NOTICE) for the upstream revision, attribution and local changes.
