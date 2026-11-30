import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "./upstream.ts";

// Each agent receives its own loopback endpoint. MCP tool schemas, structured results,
// errors and media pass through without conversion into provider-specific tool types.
export async function exposeTools(
  name: string,
  upstream: Pick<Upstream, "client">,
  onOffline?: () => void,
) {
  const path = "/" + randomBytes(32).toString("hex");
  const listener = createServer(async (req, res) => {
    if (
      req.url !== path ||
      req.headers.origin ||
      req.headers.host !== address
    ) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const client = upstream.client;
    if (!client) {
      onOffline?.();
      res.writeHead(503).end("Channel offline");
      return;
    }

    const server = new Server(
      { name, version: "0.1.0" },
      {
        capabilities: client.getServerCapabilities()?.tools
          ? { tools: {} }
          : {},
        instructions: client.getInstructions(),
      },
    );
    if (client.getServerCapabilities()?.tools) {
      server.setRequestHandler(ListToolsRequestSchema, (req, { signal }) =>
        client.listTools(req.params, { signal }),
      );
      server.setRequestHandler(CallToolRequestSchema, (req, { signal }) =>
        client.callTool(req.params, undefined, { signal }),
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once("close", () => {
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = "127.0.0.1:" + (listener.address() as AddressInfo).port;
  return {
    url: "http://" + address + path,
    close() {
      listener.close();
      listener.closeAllConnections();
    },
  };
}
