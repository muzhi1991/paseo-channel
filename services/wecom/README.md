# WeCom AI Bot Channel (`claude-channel-wecom`)

企业微信智能机器人（`@wecom/aibot-node-sdk`）的 Claude Channel MCP 服务，**不依赖 `wecom-cli`**。内置本地 SQLite 消息历史，并自动下载、解密和归档媒体文件，同时支持两种运行模式，共享同一套核心代码与状态目录：

1. **本地 stdio 模式（默认）**：符合 Claude Channel 协议（`.mcp.json`），可直接在 **Paseo Channel → 添加服务 → 本地 · stdio → 服务模板 → wecom** 选中并一对一绑定到某个 Agent。随绑定 Agent 启停。
2. **后台 HTTP 守护进程模式（`--http`）**：通过 `bun run daemon` / `npm run listen` 独立常驻运行，24×7 保持唯一 WebSocket 长连接并持续归档所有消息与附件，同时暴露 **Streamable HTTP MCP** 接口（含独立 GET SSE 事件流、可选 Bearer Token、可选按会话路由分流），可在 Paseo Channel 中配置为「远程 MCP · HTTP」服务，支持**同一个 Bot 按不同群/单聊分流给多个 Agent**。

> 两种模式共享同一把 OS 级 SQLite 独占锁（按 `WECOM_BOT_ID` 和 `WECOM_STATE_DIR`）。如果在同一台机器上为同一个 Bot 使用了不同的 `WECOM_STATE_DIR`，必须通过相同的 `WECOM_LOCK_DIR`（默认 `<state-dir>/locks`）共享锁目录，才能跨目录阻止双开抢占长连接。

---

## 依赖安装

需要 [Bun](https://bun.sh/)（与 `paseo-channel` 内置的 Telegram / Discord 模板一致，使用内置 `bun:sqlite`，无 C++ 原生编译依赖）：

```sh
bun install --frozen-lockfile --ignore-scripts
```

---

## 凭据与状态目录

凭据读取优先级（高 → 低）：
1. 进程环境变量：`WECOM_BOT_ID`、`WECOM_BOT_SECRET`
2. 状态目录 `.env` 文件：默认 `${PASEO_HOME:-~/.paseo}/plugin-data/paseo-channel/state/wecom/.env`（可通过 `WECOM_STATE_DIR` 覆盖，权限自动收紧为 `0600`）
3. 当前目录或项目目录的 `config.json`（兼容旧版 `wecom-aibot-listener` 本地配置）

默认状态目录（`WECOM_STATE_DIR`，默认 `${PASEO_HOME:-~/.paseo}/plugin-data/paseo-channel/state/wecom`）包含：
- `.env`：凭据与可选 HTTP/过滤参数
- `messages.sqlite3`：本地永久消息与会话归档库（WAL 模式）
- `media/YYYY-MM-DD/`：自动解密落盘的入站附件与出站媒体副本
- `access.json`（可选）：访问过滤策略（`allowUsers`、`allowChats`、`requireMentionInGroup`、`botMentionPatterns`）

### 常用环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `WECOM_BOT_ID` | 企业微信智能机器人 Bot ID（必填） | — |
| `WECOM_BOT_SECRET` | 企业微信智能机器人 Secret（必填） | — |
| `WECOM_STATE_DIR` | 数据库、媒体与 `.env` 所在目录 | `${PASEO_HOME:-~/.paseo}/plugin-data/paseo-channel/state/wecom` |
| `WECOM_LOCK_DIR` | OS 级 SQLite 独占锁目录（同 Bot 不同状态目录需显式共享同一目录） | `<state-dir>/locks` |
| `WECOM_WS_URL` | 私有部署自定义 WebSocket 地址（可选） | SDK 默认地址 |
| `WECOM_HTTP_HOST` | HTTP 守护进程监听地址 | `127.0.0.1` |
| `WECOM_HTTP_PORT` | HTTP 守护进程监听端口 | `8790` |
| `WECOM_HTTP_TOKEN` | Bearer Token（非回环地址监听时**必填**；`/healthz?detail=1` 仅在配置此 Token 后启用） | 空（仅回环允许基础 `/mcp` 与最小 `/healthz`） |
| `WECOM_HTTP_ALLOWED_HOSTS` | 可选：逗号分隔额外允许的 `Host` 头（防 DNS 重绑定） | 仅绑定地址与回环 |
| `WECOM_HTTP_ALLOWED_ORIGINS` | 可选：逗号分隔允许的浏览器 `Origin`（默认拒绝带 `Origin` 头的跨站请求） | 空（拒绝所有） |
| `WECOM_HTTP_SESSION_TTL_MS` | 断连空闲 HTTP MCP 会话过期清理时间（毫秒） | `600000`（10 分钟） |
| `WECOM_ALLOWED_UPLOAD_DIRS` | 允许通过 `reply.files` 外发的目录白名单（HTTP 模式默认仅允许 `media/` 目录，配置此项后可放行额外目录） | 空 |
| `WECOM_ALLOW_USERS` | 逗号分隔允许推送给 Agent 的发送者 `userid`（空=全部允许；仍全部落库） | 空 |
| `WECOM_ALLOW_CHATS` | 逗号分隔允许推送给 Agent 的 `chat_id` | 空 |
| `WECOM_REQUIRE_MENTION` | 设为 `1` 时群聊需命中 `WECOM_BOT_MENTION_PATTERNS` 才推送 | `0` |
| `WECOM_BOT_MENTION_PATTERNS` | 逗号分隔的群聊 `@机器人` 文本模式 | 空 |
| `WECOM_OWNER_USER_ID` | 本人的企微 `userid`（多个可用 `WECOM_OWNER_USER_IDS` 逗号分隔），用于标记 `is_owner` 与 `trusted_source` | 空 |
| `WECOM_OWNER_NAME` | 本人在时间线显示的昵称（配置驱动，不写死在代码中） | 原始 `userid` |
| `WECOM_OWNER_SHA256` | 可选：本人 `userid` 的 SHA-256 摘要列表（兼容指纹匹配） | 空 |
| `WECOM_USER_NAMES` | 可选：其他成员显示名映射，格式 `id1:姓名1,id2:姓名2`（也可在 `access.json` 配置或用 `rename_chat` 保存单聊别名） | 空 |

---

## 运行方式

### 模式 1：Paseo Channel 本地 · stdio（直接绑定）

1. 在 `paseo-channel` 服务目录安装依赖：
   ```sh
   cd "${PASEO_HOME:-$HOME/.paseo}/plugin-data/paseo-channel/services/wecom"
   bun install --frozen-lockfile --ignore-scripts
   ```
2. 在 Paseo 打开 **设置 → 宿主 → 插件 → Paseo Channel → 添加服务 → 本地 · stdio → 服务模板 → wecom**。
3. 在环境变量中添加 `WECOM_BOT_ID` 和 `WECOM_BOT_SECRET`（或者提前写入 `~/.paseo/plugin-data/paseo-channel/state/wecom/.env`）。
4. 点击 **验证连接**（自动识别 `PASEO_CHANNEL_VERIFY_ONLY=1`，仅做只读配置验证与 MCP 握手，不修改/迁移已有数据库、不写锁文件、不抢占线上长连接），保存后在 Agent 输入框旁点 **Channel** 绑定即可。

### 模式 2：后台常驻 HTTP 守护进程（不断档归档 + 多 Agent 分流）

1. 将凭据写入 `~/.paseo/plugin-data/paseo-channel/state/wecom/.env`（或通过环境变量 / `--config` 指定）：
   ```env
   WECOM_BOT_ID=your-bot-id
   WECOM_BOT_SECRET=your-bot-secret
   WECOM_HTTP_PORT=8790
   WECOM_HTTP_TOKEN=optional-secret-token
   ```
2. 启动后台守护进程（前台调试或 tmux/nohup 后台均可）：
   ```sh
   bun run daemon
   # 或 npm run listen
   ```
   服务监听 `http://127.0.0.1:8790/mcp`（健康检查：`GET http://127.0.0.1:8790/healthz`）。
3. 在 Paseo Channel 打开 **添加服务 → 远程 MCP · HTTP**：
   - 接收全部会话：`http://127.0.0.1:8790/mcp`
   - 仅接收指定单聊/群聊（支持在 Paseo 里建多条 HTTP 配置分别绑给不同 Agent）：
     - `http://127.0.0.1:8790/mcp?chat_id=wrXXXXXX`
     - `http://127.0.0.1:8790/mcp?chat_type=single`
     - `http://127.0.0.1:8790/mcp?chat_name=研发群`
   - 如配置了 `WECOM_HTTP_TOKEN`，填入 Bearer Token 栏。

---

## 暴露给 Agent 的 MCP 工具

- `reply(chat_id, text?, files?, file_type?)`：通过同一条 WebSocket 长连接发送 Markdown（超 20,480 UTF-8 字节自动分段）和图片/文件/语音/视频附件，**发送成功后自动写入本地 SQLite 出站记录并备份媒体**。
- `fetch_messages(chat_id?, limit?, before_local_id?, direction?)`：按时间正序读取本地 SQLite 历史消息（含附件绝对路径），支持 `before_local_id` 向上翻页。
- `search_messages(query, chat_id?, direction?, limit?)`：按关键词检索历史正文。
- `list_chats(limit?)`：列出归档过的所有单聊与群聊、本地别名、消息数和最后一条摘要。
- `rename_chat(chat_id, name)`：在本地 SQLite 中给群聊或单聊保存人类可读别名（仅非路由隔离的管理会话或本地 CLI 可用，防止路由隔离的 Agent 篡改他人路由别名）。
- `channel_status()`：查看长连接在线状态、运行模式、归档计数及活跃 HTTP 会话数。

---

## 本地工具 CLI 与旧库迁移

```sh
bun run history -- status
bun run history -- latest --limit 20
bun run history -- search --query "周报"
bun run history -- chats
bun run history -- rename --chat-id wrXXXX --name "研发群"
bun run history -- retry-media --limit 20

# 把旧版 wecom-aibot-listener 的 var/ 数据无缝迁移到新状态目录
bun run history -- migrate-legacy --from-var /path/to/wecom-aibot-listener/var
```

## 测试

```sh
bun test
```
