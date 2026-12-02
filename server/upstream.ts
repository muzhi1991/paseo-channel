import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Service } from "../shared/channel.ts";
import { transportFor } from "./config.ts";

const eventSchema = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({
    content: z.string(),
    meta: z.record(z.string(), z.string()).optional(),
  }),
});
export type ChannelEvent = z.infer<typeof eventSchema>["params"];

export class Upstream {
  client?: Client;
  state = "连接中";
  private readonly stop = new AbortController();
  private readonly first = Promise.withResolvers<void>();
  private loop?: Promise<void>;

  constructor(
    private binding: Service,
    private receive: (event: ChannelEvent) => void,
    private readonly probe = false,
  ) {}

  start() {
    this.loop ??= this.listen();
    return this.first.promise;
  }

  private async listen() {
    let delay = 1000;
    while (!this.stop.signal.aborted) {
      const client = new Client({ name: "paseo-channel", version: "0.1.0" });
      const lost = Promise.withResolvers<void>();
      const disconnected = () => lost.resolve();
      const offline = lost.promise.then(() => {
        throw Error("连接已关闭");
      });
      void offline.catch(() => {});
      this.stop.signal.addEventListener("abort", disconnected, { once: true });
      client.onclose = disconnected;
      let transportError: Error | undefined;
      client.onerror = (error) => {
        if (
          error &&
          typeof error === "object" &&
          "terminal" in error &&
          error.terminal
        ) {
          transportError = error;
          disconnected();
          return;
        }
        if (/Maximum reconnection attempts/.test(error.message)) disconnected();
      };
      const early: ChannelEvent[] = [];
      client.setNotificationHandler(eventSchema, ({ params }) => {
        if (this.stop.signal.aborted) return;
        if (this.client === client) this.receive(params);
        else if (early.length < 100) early.push(params);
      });
      let connection: Awaited<ReturnType<typeof transportFor>> | undefined;
      let timeout: NodeJS.Timeout | undefined;
      let terminal = false;
      try {
        connection = await transportFor(
          this.binding,
          (error) => {
            transportError = error;
            if (this.client === client) disconnected();
          },
          this.probe,
        );
        if (this.stop.signal.aborted) break;
        const { transport } = connection;
        const push = "push" in connection ? connection.push : undefined;
        const handshake = async () => {
          await client.connect(transport);
          if (
            !Object.hasOwn(
              client.getServerCapabilities()?.experimental ?? {},
              "claude/channel",
            )
          )
            throw Error("上游未声明 claude/channel");
          await push;
        };
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(Error("MCP 握手或事件流连接超时")),
            12_000,
          );
        });
        await Promise.race([handshake(), offline, deadline]);
        clearTimeout(timeout);
        this.client = client;
        this.state = "已连接";
        delay = 1000;
        for (const event of early) this.receive(event);
        this.first.resolve();
        await offline;
      } catch (cause) {
        const error = transportError ?? cause;
        terminal = Boolean(
          error &&
            typeof error === "object" &&
            "terminal" in error &&
            error.terminal,
        );
        // SDK errors may include upstream response bodies or credentials.
        const code =
          error && typeof error === "object" && "code" in error
            ? error.code
            : null;
        const message =
          code === 401 || code === 403
            ? "服务拒绝认证，请检查 Token"
            : code === "ENOENT" || code === "EACCES"
            ? "找不到启动程序或缺少执行权限"
            : error instanceof Error &&
              /^(需要|找不到|服务名|缺少环境变量|上游未|MCP 握手|连接已关闭|连接已被)/.test(
                error.message,
              )
            ? error.message
            : "MCP 连接失败，请检查命令、依赖、地址和凭据";
        this.state = terminal ? message : message + "，将重试";
      } finally {
        this.client = undefined;
        clearTimeout(timeout);
        this.stop.signal.removeEventListener("abort", disconnected);
        if (connection && "terminateSession" in connection.transport)
          await connection.transport.terminateSession().catch(() => {});
        await client.close().catch(() => {});
        this.first.resolve();
      }
      if (terminal) break;
      await sleep(delay, undefined, { signal: this.stop.signal }).catch(
        () => {},
      );
      delay = Math.min(30_000, delay * 2);
    }
  }

  async close() {
    this.stop.abort();
    this.first.resolve();
    await this.loop;
  }
}

// A live binding already negotiated the capability and (on HTTP) the GET stream.
// Ping that session instead of starting a second polling bot.
export async function verifyChannel(service: Service, existing?: Upstream) {
  const upstream = existing ?? new Upstream(service, () => {}, true);
  try {
    await upstream.start();
    const client = upstream.client;
    if (!client)
      return { ok: false, message: upstream.state.replace(/，将重试$/, "") };
    await client.ping({ timeout: 4000 });
    const server = client.getServerVersion();
    return {
      ok: true,
      message:
        (server?.name || service.label) +
        " · MCP 已响应，支持 claude/channel" +
        (existing ? "（当前连接）" : ""),
    };
  } catch {
    return { ok: false, message: "MCP 未响应 ping，请检查服务状态" };
  } finally {
    if (!existing) await upstream.close();
  }
}
