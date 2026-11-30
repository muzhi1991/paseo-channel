import { createServer } from "node:net";
if (process.env.CHANNEL_FIXTURE_PORT) {
  const listener = createServer();
  await new Promise((resolve) =>
    listener.listen(
      Number(process.env.CHANNEL_FIXTURE_PORT),
      "127.0.0.1",
      resolve,
    ),
  );
  // Keep this resource through the graceful shutdown interval.
  process.on("SIGTERM", () => {});
}
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fixture", version: "1" },
  {
    capabilities: {
      tools: {},
      experimental: process.env.NO_CHANNEL ? {} : { "claude/channel": {} },
    },
    instructions: "Reply using publish.",
  },
);
server.oninitialized = () => {
  void server.notification({
    method: "notifications/claude/channel",
    params: { content: "主动通知", meta: { chat_id: "room" } },
  });
};
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: "publish",
      description: "Reply to a room",
      inputSchema: {
        type: "object",
        properties: { room: { type: "string" } },
        required: ["room"],
      },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
  if (params.arguments?.room === "stop") setTimeout(() => process.exit(0), 50);
  return {
    content: [{ type: "text", text: params.arguments?.room ?? "" }],
    structuredContent: { id: "ack" },
    isError: false,
  };
});
await server.connect(new StdioServerTransport());
