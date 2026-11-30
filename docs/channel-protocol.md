# Connect a new channel server

A channel server handles platform accounts, incoming events and any outbound API calls. Paseo Channel handles the MCP connection, the binding to a Paseo agent and delivery into that agent’s context. A new messaging platform can implement the server independently of this plugin.

### Server contract

1. Support standard MCP initialization and ping over stdio or Streamable HTTP. Include `"experimental": { "claude/channel": {} }` in the server capabilities. For HTTP, keep a standalone GET SSE stream available after initialization so the server can push while no tool call is in progress.
2. Send `notifications/claude/channel` to the connection intended to receive the event. Provide a string `params.content` and optionally a `params.meta` object with string values. Include the platform identifiers the agent will need to respond, such as a room or message ID.
3. If the agent can act on a message, expose the corresponding MCP tools with descriptions and input schemas. Put reply instructions in the server’s MCP instructions. The plugin forwards tool discovery and calls to that binding’s upstream client. A tool can be named `reply`, `message_send` or anything else its MCP server advertises.

```mermaid
sequenceDiagram
    participant Chat as External chat
    participant MCP as Channel server
    participant Plugin as Paseo Channel
    participant Agent as Bound agent
    Chat->>MCP: Incoming message
    MCP-->>Plugin: notifications/claude/channel
    Plugin->>Agent: Deliver content and metadata when ready
    Agent->>Plugin: Call the upstream reply tool
    Plugin->>MCP: tools/call on the same session
    MCP->>Chat: Reply to the room or thread
```

The plugin selects the recipient from the local binding. Treat the body and metadata as external sender data. The plugin supplies the trusted source name. If several clients connect to one URL, the server owns the mapping between its business conversations and MCP sessions; broadcasting a notification sends it to every listening agent. For delayed work, keep the originating session and push the final result there. A successful tool return may acknowledge the request before the result is ready.

For an executable example, see [Fakechat](../services/fakechat/server.ts). The [transport tests](../tests/channel.test.ts) cover unsolicited stdio messages and two authenticated HTTP sessions receiving replies in reverse order.
