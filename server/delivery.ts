import { randomUUID } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { ChannelEvent } from "./upstream.ts";

export type ChannelAgent = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;

function escape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function formatEvent(source: string, event: ChannelEvent) {
  const attributes = Object.entries(event.meta ?? {})
    .filter(([key]) => key !== "source" && /^[a-zA-Z0-9_]+$/.test(key))
    .map(([key, value]) => key + '="' + escape(value) + '"');
  return (
    "<channel " +
    ['source="' + escape(source) + '"', ...attributes].join(" ") +
    ">\n" +
    escape(event.content) +
    "\n</channel>"
  );
}

export class Delivery {
  private queue: { messageId: string; event: ChannelEvent }[] = [];
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private draining = false;
  notice = "";

  constructor(
    public name: string,
    private agent: Pick<ChannelAgent, "send" | "refresh">,
    private onInactive?: () => void,
  ) {}
  get pending() {
    return this.queue.length;
  }

  receive(event: ChannelEvent) {
    if (this.stopped) return;
    if (this.queue.length >= 100) {
      this.notice = "等待队列已满，新的事件未投递";
      return;
    }
    this.queue.push({
      messageId: randomUUID(),
      event,
    });
    this.schedule(0);
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.queue.length = 0;
  }

  private schedule(delay: number) {
    if (this.stopped || this.draining || this.timer || !this.queue.length)
      return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, delay);
  }

  private async drain() {
    this.draining = true;
    try {
      const snapshot = (await this.agent.refresh())?.agent;
      if (this.stopped) return;
      if (!snapshot || snapshot.archivedAt || snapshot.background) {
        this.close();
        this.onInactive?.();
        return;
      }
      // A normal send resumes a closed agent and runs its interactive open hook.
      if (
        (snapshot.status !== "idle" &&
          snapshot.status !== "error" &&
          snapshot.status !== "closed") ||
        snapshot.activeTurn ||
        snapshot.pendingPermissions.length
      )
        return;
      const next = this.queue[0];
      try {
        await this.agent.send(formatEvent(this.name, next.event), {
          messageId: next.messageId,
        });
      } catch {
        this.notice = "有一次投递结果未知，请核对 Agent 时间线；已跳过自动重发";
      }
      this.queue.shift();
    } catch {
      this.notice = "暂时无法读取 Agent 状态，等待重试";
    } finally {
      this.draining = false;
      this.schedule(1000);
    }
  }
}
