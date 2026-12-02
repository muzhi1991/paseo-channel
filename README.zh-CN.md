# <img src="assets/icon.png" alt="" width="40" height="40"> Paseo Channel

[English](README.md) · [配置指南](docs/configuration.zh-CN.md)

## 让群里的消息直接进入负责这项工作的 Agent

测试同事在发布群里说「v1.4 验收通过，请准备发布清单」，而发布计划和之前的讨论都在 Paseo 的 **Release desk** 会话里。把群聊的 Channel 绑定到这个 Agent 一次，以后群里通过该 Channel 发来的消息，就会作为新的输入进入同一段对话。Agent 可以接着已有的发布计划往下做，省去人工复制和转述。

### 1. 在目标 Agent 里绑定 Channel

打开 **Release desk**，点输入框旁的 **Channel**，选择已在插件设置中保存的服务。图中选的是本地浏览器聊天服务 **fakechat**。换成已配置的 企业微信、Telegram、Discord 或其他兼容 Claude Channel 的 MCP 服务，绑定方式相同。

![Release desk 会话的 Channel 菜单中显示可绑定的 fakechat 服务](assets/agent-binding.png)

### 2. 从外部聊天发消息，看它进入同一个 Agent

在 Fakechat 发出图中的验收消息后，**Release desk** 的时间线自动出现了原文。上方的 **fakechat · web** 标出了渠道和发送者。Agent 空闲时可以马上处理这条输入，忙碌时则等到可以接收下一轮输入时再投递。如果还要把答复发回群里，Agent 可以调用该服务提供的回复工具。

![Release desk 的时间线收到来自 fakechat 的消息，正文要求在 v1.4 验收通过后准备发布清单](assets/agent-injection.png)

## 接入企业微信智能机器人

一个机器人对接一个 Agent 时，用内置 **wecom** 模板即可。在 Paseo 宿主安装模板的 Bun 依赖，填写机器人的 **Bot ID** 和 **Secret**，验证并保存，再从目标 Agent 的 **Channel** 菜单绑定。私聊机器人「请在这里回复 pong」，在 Paseo 时间线看到原文、在同一企微聊天看到回复，就验证了双向收发。

需要在 Agent 离线期间继续归档，或把不同群交给不同 Agent 时，只启动一个常驻 HTTP 服务，再给各 Agent 绑定按会话 ID 过滤的地址。[企业微信配置与分流指南](docs/configuration.zh-CN.md#企业微信智能机器人)

## 用 Fakechat 验证收发

Fakechat 在 daemon 所在机器上提供一个浏览器聊天窗口，可直接验证收发，无需机器人账号。

1. 在 **Paseo 0.18.0 或以上**的 daemon 主机准备好 Node.js 22 或以上及 npm。本地随附模板还需要 Bun。从 GitHub 直接安装：

   ```sh
   paseo plugin install git:muzhi1991/paseo-channel
   paseo plugin ls paseo-channel
   ```

2. 在 daemon 主机为 Fakechat 准备依赖：

   ```sh
   cd "${PASEO_HOME:-$HOME/.paseo}/plugin-data/paseo-channel/services/fakechat"
   bun install --frozen-lockfile --ignore-scripts
   ```

3. 打开 **设置 → 宿主 → 插件 → Paseo Channel**，点 **添加服务 → 本地 · stdio**，在 **服务模板** 中选择 **fakechat**。先点 **验证连接**，再点 **保存服务**。
4. 打开一个交互 Agent，点输入框旁的 **Channel**，选择 **fakechat**。在 **daemon 主机**浏览器打开 `http://127.0.0.1:8787`，发一句「请回复这个聊天 pong」。Paseo 时间线应出现这句话，Fakechat 中应收到回复。若 provider 要求批准回复工具，在 Paseo 中确认。

已有 HTTP 服务时，直接选 **远程 MCP · HTTP**，填服务地址和可选的 Bearer Token，验证并保存后绑定即可。

### 消息如何找到 Agent

每个绑定有独立的 MCP 会话。插件将这个会话收到的 `notifications/claude/channel` 通知送给选定的 Agent；上游提供工具名、参数和回复方式。多个配置可以使用同一 HTTP 服务。由上游决定哪些 MCP 会话收到一条通知，例如企微会向每个匹配该群的连接推送群消息。

一个 Agent 同时绑定一条配置。Agent 忙碌或等待批准时，插件最多在内存中保留 100 条消息。解绑会撤销工具地址并清空待投递消息。[配置、配对与排障](docs/configuration.zh-CN.md)

接入新的 IM 平台时，可参考[服务端协议与消息流程](docs/channel-protocol.md)实现独立 MCP 服务。

### 开发与发布

- 在开发目录运行 `npm run typecheck` 和 `npm test`。安装 Bun 后，再运行 `npm run test:wecom` 验证企业微信服务。
- [发布指南](docs/publishing.md)包含 Git 安装方法和 Paseo 插件市场申请入口。
- 本插件和四个随附服务使用 [Apache-2.0](LICENSE)。上游版本、署名及本地修改见 [NOTICE](NOTICE)。
