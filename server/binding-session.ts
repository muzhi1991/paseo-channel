import { createHash } from "node:crypto";
import type { Binding, Service } from "../shared/channel.ts";
import { runtimeLaunch } from "./catalog.ts";
import { readLaunch } from "./config.ts";
import { Delivery, type ChannelAgent } from "./delivery.ts";
import { exposeTools } from "./tools.ts";
import { Upstream } from "./upstream.ts";

export function sameTarget(a: Service, b: Service) {
  return a.id === b.id && JSON.stringify(a.target) === JSON.stringify(b.target);
}

export async function exclusiveKeys(service: Service): Promise<string[]> {
  if (service.target.type !== "stdio") return [];
  const launch = await runtimeLaunch(await readLaunch(service));
  const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
  const digest = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const keys = ["launch/" + digest(JSON.stringify({ ...launch, env }))];
  if (launch.env.PASEO_CHANNEL_EXCLUSIVE)
    keys.push("account/" + digest(launch.env.PASEO_CHANNEL_EXCLUSIVE));
  if (launch.env.WECOM_BOT_ID)
    keys.push("wecom-bot/" + digest(launch.env.WECOM_BOT_ID));
  return keys;
}

// A closing owner keeps its lease until the process/HTTP session has finished exiting.
export class Leases {
  private owners = new Map<string, { closing?: Promise<void> }>();

  async acquire(keys: string[]) {
    for (;;) {
      const held = keys
        .map((k) => this.owners.get(k))
        .filter((x) => x !== undefined);
      if (!held.length) break;
      if (held.some((x) => !x.closing))
        throw Error("此服务已有连接，请先解除原绑定或等待验证结束");
      await Promise.all(held.map((x) => x.closing));
    }
    const owner: { closing?: Promise<void> } = {};
    for (const key of keys) this.owners.set(key, owner);
    return (close: () => Promise<void>) => {
      owner.closing ??= close().finally(() => {
        for (const key of keys) this.owners.delete(key);
      });
      return owner.closing;
    };
  }
}

export class BindingSession {
  readonly delivery: Delivery;
  readonly endpoint: ReturnType<typeof exposeTools>;
  upstream?: Upstream;
  connectedAs?: Binding;
  keys: string[] = [];
  needsTools = false;
  problem = "";
  private closed = false;
  private updating: Promise<void> = Promise.resolve();
  private release?: Awaited<ReturnType<Leases["acquire"]>>;

  constructor(
    readonly id: string,
    public alias: string,
    readonly agent: ChannelAgent,
    private leases: Leases,
    onInactive: () => void,
  ) {
    this.delivery = new Delivery(alias, agent, onInactive);
    const session = this;
    this.endpoint = exposeTools(
      alias,
      {
        get client() {
          return session.upstream?.client;
        },
      },
      () => {
        this.needsTools = true;
      },
    );
    void this.endpoint.catch(() => {});
  }

  connect(binding: Binding, current: () => boolean, restart = false) {
    const update = async () => {
      if (this.closed || !current()) return;
      if (
        this.connectedAs &&
        sameTarget(this.connectedAs, binding) &&
        (!restart || this.upstream?.client)
      )
        return;
      const keys = await exclusiveKeys(binding);
      if (this.closed || !current()) return;
      if (this.upstream) this.needsTools = true;
      await this.disconnect();
      if (this.closed || !current()) return;
      const release = await this.leases.acquire([
        "service/" + binding.id,
        ...keys,
      ]);
      if (this.closed || !current()) {
        await release(async () => {});
        return;
      }
      this.release = release;
      this.keys = keys;
      this.connectedAs = binding;
      const upstream = new Upstream(binding, (event) => {
        if (this.upstream === upstream) this.delivery.receive(event);
      });
      this.upstream = upstream;
      this.problem = "";
      await upstream.start();
    };
    this.updating = this.updating.then(update).catch((e: Error) => {
      this.problem = e.message;
    });
    return this.updating;
  }

  private disconnect() {
    const active = this.upstream;
    const release = this.release;
    this.upstream = undefined;
    this.connectedAs = undefined;
    this.release = undefined;
    this.keys = [];
    if (active && release) return release(() => active.close());
  }

  async close() {
    this.closed = true;
    this.delivery.close();
    const closed = this.disconnect();
    await Promise.all([
      closed,
      this.updating,
      this.endpoint.then(
        (e) => e.close(),
        () => {},
      ),
    ]);
  }
}
