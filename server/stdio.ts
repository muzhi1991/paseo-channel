import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import {
  getDefaultEnvironment,
  type StdioServerParameters,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export const CHANNEL_DISPLACED_EXIT_CODE = 49;

// Channel launchers (e.g. bun run start) may leave a bot holding a token or port
// after the launcher exits. Own the whole process group for the binding lifetime.
export class ChannelStdio implements Transport {
  onmessage?: Transport["onmessage"];
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  private child?: ReturnType<typeof spawnProcess>;
  private closing?: Promise<void>;
  private exited?: Promise<void>;

  constructor(private config: StdioServerParameters) {}

  async start() {
    const child = spawnProcess(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...getDefaultEnvironment(), ...this.config.env },
      stdio: "pipe",
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.exited = new Promise((resolve) =>
      child.once("close", () => resolve()),
    );
    const spawned = once(child, "spawn");
    const buffer = new ReadBuffer();
    child.stderr.resume();
    child.on("error", (error) => this.onerror?.(error));
    child.stdin.on("error", (error) => this.onerror?.(error));
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        buffer.append(chunk);
      } catch {
        void this.close();
        return;
      }
      for (;;) {
        let message;
        try {
          message = buffer.readMessage();
        } catch {
          this.onerror?.(Error("Invalid MCP stdio frame"));
          continue;
        }
        if (!message) return;
        this.onmessage?.(message);
      }
    });
    child.once("exit", (code) => {
      const configuredCode = Number(this.config.env?.PASEO_CHANNEL_DISPLACED_EXIT_CODE);
      if (
        !this.closing &&
        Number.isInteger(configuredCode) &&
        configuredCode > 0 &&
        code === configuredCode
      ) {
        this.onerror?.(
          Object.assign(
            Error("连接已被其他客户端接管，已停止自动重连，请手动重新连接"),
            { terminal: true },
          ),
        );
      }
      void this.close();
    });
    child.once("close", () => {
      void this.close();
    });
    await spawned;
  }

  async send(message: JSONRPCMessage) {
    const input = this.child?.stdin;
    if (!input || this.closing) throw Error("Channel stdio closed");
    await new Promise<void>((resolve, reject) =>
      input.write(serializeMessage(message), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }

  close() {
    return (this.closing ??= this.stop());
  }

  private async stop() {
    const child = this.child;
    try {
      if (!child?.pid) return;
      child.stdin?.end();
      if (process.platform === "win32") await terminateProcess(child);
      else {
        // detached creates a new group with this PID as the group leader.
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          return;
        }
        await sleep(150);
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* group exited */
        }
        await this.exited;
      }
    } finally {
      this.child = undefined;
      this.onclose?.();
    }
  }
}
