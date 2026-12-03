import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { before, after, type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import contribute from "../server/contribute.ts";
import { prepareService, readLaunch } from "../server/config.ts";
import type { Service } from "../shared/channel.ts";

let home: string;
const previous = process.env.PASEO_HOME;
before(async () => {
  home = await mkdtemp(join(tmpdir(), "channel-bindings-"));
  process.env.PASEO_HOME = home;
});
after(async () => {
  if (previous === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previous;
  await rm(home, { recursive: true, force: true });
});
const draft = {
  type: "stdio" as const,
  label: "team",
  address: "",
  removeToken: false,
  launch: {
    command: process.execPath,
    args: [resolve("tests/fixture.mjs")],
    cwd: "",
    env: {},
  },
};
async function fixture(t: TestContext, initial: Service[]) {
  let rows = initial;
  let parse = (values: { servers: Service[] }) => values;
  const state = () => ({ status: "ready", revision: "test", values: parse({ servers: rows }) });
  const hooks = new Map<string, Function>();
  const inbox: Record<string, string[]> = {};
  const user = { status: "running", pendingPermissions: [] };
  const controls = {
    read: async () => state(),
    refresh: async (_id: string) => ({ agent: { ...user } }),
    reload: async () => {
      throw Error("unexpected provider reload");
    },
  };
  const listeners = new Set<Function>();
  const host = {
    registerSettings: ({ schema }: { schema: { parse: typeof parse } }) => {
      parse = (values) => schema.parse(values);
      return {
        read: () => controls.read(),
        subscribe: (fn: Function) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
      };
    },
    handle: (rpc: { name: string }, fn: Function) => hooks.set(rpc.name, fn),
    addHook: (name: string, fn: Function) => hooks.set(name, fn),
  };
  const context = {
    paseo: {
      agents: {
        ref: (id: string) => ({
          refresh: () => controls.refresh(id),
          reload: () => controls.reload(),
          send: async (text: string) => {
            (inbox[id] ??= []).push(text);
          },
        }),
      },
    },
  };
  const dispose = contribute(host as any);
  t.after(dispose);
  const call = (key: string, input: object = {}) =>
    hooks.get(key)!(input, context);
  return {
    controls,
    user,
    inbox,
    watch: (signal: AbortSignal) =>
      hooks.get("channel.availability")!({}, { ...context, signal, push: async () => {} }),
    call,
    open: (agentId: string, mcpServers = {}) =>
      call("agent.open.before", {
        request: { purpose: "interactive", agentId, mcpServers },
      }),
    change: (next: Service[]) => {
      rows = next;
      return Promise.all([...listeners].map(listener => listener(state())));
    },
  };
}
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 120 && !(await check()); i++) await sleep(40);
  assert.ok(await check());
}
test("editing a busy binding preserves the queued events, tool endpoint and other MCPs", async (t) => {
  const a = { ...(await prepareService(draft)), agentId: "A" };
  const f = await fixture(t, [a]);
  const existing = { team: { type: "http", url: "http://existing.invalid" } };
  const mcp = (await f.open("A", existing)).mcpServers;
  assert.deepEqual(mcp.team, existing.team);
  const alias = Object.keys(mcp).find((k) => k !== "team")!;
  assert.match(alias, /^paseo_channel_/);
  await until(async () => (await f.call("channel.status"))[0].pending === 1);
  const edit = await prepareService(
    {
      ...draft,
      id: a.id,
      launch: { ...draft.launch, env: { GENERATION: "two" } },
    },
    a,
  );
  await f.change([edit]);
  assert.match(
    (await f.call("channel.activate", { agentId: "A", reconnect: false }))
      .notice,
    /回合/,
  );
  assert.equal((await f.call("channel.status"))[0].pending, 1);
  f.user.status = "error";
  await f.call("agent.turn.after", { agent: { id: "A" } });
  await until(() => f.inbox.A?.length === 2);
  assert.ok(f.inbox.A.every((line) => line.includes('source="' + alias + '"')));
  assert.equal(
    (await f.open("A", existing)).mcpServers[alias].url,
    mcp[alias].url,
  );
});
test("exclusive launchers cannot be claimed twice, handoff waits for port release", async (t) => {
  const l = createServer();
  await new Promise<void>((r) => l.listen(0, "127.0.0.1", r));
  const port = (l.address() as AddressInfo).port;
  await new Promise<void>((r) => l.close(() => r()));
  const launch = {
    ...draft.launch,
    env: { CHANNEL_FIXTURE_PORT: String(port) },
  };
  const a = { ...(await prepareService({ ...draft, launch })), agentId: "A" };
  const clone = await prepareService({ ...draft, launch });
  const f = await fixture(t, [a, clone]);
  const first = (await f.open("A")).mcpServers.team.url;
  assert.match(
    (await f.call("channel.check-owner", { id: clone.id })).error,
    /原绑定/,
  );
  await f.change([a, { ...clone, agentId: "C" }]);
  await f.open("C");
  assert.match(
    (await f.call("channel.status")).find((s: any) => s.agentId === "C").state,
    /已有连接/,
  );
  const retiring = f.change([{ ...a, agentId: "B" }, clone]);
  const next = (await f.open("B")).mcpServers.team.url;
  await retiring;
  assert.notEqual(first, next);
  await assert.rejects(fetch(first));
  assert.equal((await f.call("channel.status"))[0].state, "已连接");
  f.user.status = "idle";
  await until(() => f.inbox.B?.length === 1);
  assert.equal(f.inbox.A, undefined);
});
test("a delayed settings read and a stale close cannot reclaim or tear down a binding", async (t) => {
  const a = { ...(await prepareService(draft)), agentId: "A" };
  const f = await fixture(t, [a]);
  const gate = Promise.withResolvers<void>();
  const read = f.controls.read;
  f.controls.read = async () => {
    const snapshot = await read();
    await gate.promise;
    return snapshot;
  };
  const opening = f.open("A");
  await f.change([{ ...a, agentId: "B" }]);
  gate.resolve();
  assert.equal(await opening, undefined);
  f.controls.read = read;
  const url = (await f.open("B")).mcpServers.team.url;
  const stopped = Promise.withResolvers<void>();
  const original = f.controls.refresh;
  f.controls.refresh = async () => {
    await stopped.promise;
    return { agent: { status: "closed", pendingPermissions: [] } };
  };
  const close = f.call("agent.close.after", { agent: { id: "B" } });
  f.controls.refresh = original;
  assert.equal((await f.open("B")).mcpServers.team.url, url);
  stopped.resolve();
  await close;
  assert.equal((await fetch(url)).status, 405);
  f.user.status = "closed";
  await f.call("agent.close.after", { agent: { id: "B" } });
  await assert.rejects(fetch(url));
});
test("two HTTP rows verify their own session and follow same-origin GET redirects", async (t) => {
  let count = 0;
  const server = new Server(
    { name: "first", version: "1" },
    { capabilities: { experimental: { "claude/channel": {} } } },
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
  });
  await server.connect(transport);
  const listener = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/mcp") {
      res.writeHead(307, { location: "/events" }).end();
      return;
    }
    if (
      req.method === "POST" &&
      !req.headers["mcp-session-id"] &&
      ++count > 1
    ) {
      res.writeHead(409).end();
      return;
    }
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  t.after(async () => {
    await server.close();
    listener.close();
    listener.closeAllConnections();
  });
  const address =
    "http://127.0.0.1:" + (listener.address() as AddressInfo).port + "/mcp";
  const input = { ...draft, type: "http" as const, address };
  const a = { ...(await prepareService(input)), agentId: "A" },
    b = { ...(await prepareService(input)), agentId: "B" };
  const f = await fixture(t, [a, b]);
  await f.open("A");
  await f.open("B");
  assert.equal(
    (await f.call("channel.verify", { ...input, id: a.id })).ok,
    true,
  );
  assert.equal(
    (await f.call("channel.verify", { ...input, id: b.id })).ok,
    false,
  );
});
test("legacy HTTP credentials can be cleared and damaged primary keys do not prevent stdio replacement", async () => {
  const { sealToken } = await import("../server/credentials.ts");
  const url = "https://example.test/mcp";
  const s = await prepareService({ ...draft, address: url, type: "http" });
  s.target = {
    type: "http",
    url,
    headers: await sealToken(
      s.id,
      url + "/headers",
      '{"Authorization":"fixture"}',
    ),
  };
  const edited = await prepareService(
    { ...draft, address: url, type: "http", id: s.id, removeToken: true },
    s,
  );
  assert.equal(
    edited.target.type === "http" && edited.target.headers,
    undefined,
  );
  const local = await prepareService(draft);
  const key = join(home, "plugin-data", "paseo-channel", "credential.key");
  const backup = await readFile(key);
  try {
    await writeFile(key, "bad");
    const repaired = await prepareService({ ...draft, id: local.id }, local);
    assert.deepEqual(await readLaunch(repaired), draft.launch);
    await writeFile(key, backup);
    assert.deepEqual(await readLaunch(local), draft.launch);
    assert.deepEqual(await readLaunch(repaired), draft.launch);
  } finally {
    await writeFile(key, backup);
  }
});

test("an HTTP stream survives a transient GET failure with the original session", async (t) => {
  const { Upstream } = await import("../server/upstream.ts");
  let starts = 0,
    gets = 0,
    deletes = 0;
  const server = new Server(
    { name: "reconnect", version: "1" },
    { capabilities: { experimental: { "claude/channel": {} } } },
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
  });
  await server.connect(transport);
  let closeStream: (() => void) | undefined;
  const listener = createServer(async (req, res) => {
    if (req.method === "POST" && !req.headers["mcp-session-id"]) starts++;
    if (req.method === "DELETE") deletes++;
    if (req.method === "GET") {
      if (++gets === 2) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "Text/Event-Stream; charset=utf-8",
      });
      res.write("retry: 30\n\n");
      if (gets === 1) closeStream = () => res.end();
      else
        res.write(
          'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/claude/channel","params":{"content":"resumed"}}\n\n',
        );
      return;
    }
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  const row = await prepareService({
    ...draft,
    type: "http",
    address: "http://127.0.0.1:" + (listener.address() as AddressInfo).port,
  });
  const received: string[] = [];
  const upstream = new Upstream(row, (event) => received.push(event.content));
  t.after(async () => {
    await upstream.close();
    await server.close();
    listener.close();
    listener.closeAllConnections();
  });
  await upstream.start();
  assert.ok(upstream.client, upstream.state);
  closeStream!();
  await until(() => received.includes("resumed"));
  assert.equal(starts, 1);
  assert.equal(deletes, 0);
});

test("TG process locks reject a duplicate account or state directory and release on exit", async (t) => {
  const { spawn, spawnSync } = await import("node:child_process");
  if (spawnSync("bun", ["--version"]).status !== 0)
    return t.skip("Telegram requires Bun");
  const dir = await mkdtemp(join(tmpdir(), "channel-bot-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir };
  const script =
    "import {lockPolling} from './services/telegram/polling-lock.ts'; const locks=lockPolling(process.env.TEST_STATE,process.env.TEST_ACCOUNT); console.log('locked'); if(process.env.TEST_HOLD)setInterval(()=>{},1000);";
  const state = join(dir, "state");
  const holder = spawn("bun", ["-e", script], {
    env: { ...env, TEST_STATE: state, TEST_ACCOUNT: "111:one", TEST_HOLD: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((r) => holder.once("exit", () => r()));
  t.after(() => holder.kill());
  await new Promise<void>((r, j) => {
    holder.stdout.once("data", () => r());
    holder.once("exit", () => j(Error("lock holder failed to start")));
  });
  const probe = (folder: string, account: string) =>
    spawnSync("bun", ["-e", script], {
      env: { ...env, TEST_STATE: folder, TEST_ACCOUNT: account },
    }).status;
  assert.equal(probe(state, "222:other"), 1);
  assert.equal(probe(join(dir, "other"), "111:rotated"), 1);
  assert.equal(probe(join(dir, "other"), "222:other"), 0);
  holder.kill("SIGKILL");
  await exited;
  assert.equal(probe(state, "111:one"), 0);
});

test("a provider never reloads automatically after an edit or busy turn; an offline tool endpoint stays recoverable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "channel-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Start the stdio program offline, then make it available to the normal retry loop.
  const { symlink } = await import("node:fs/promises");
  const cmd = join(dir, "node");
  const row = {
    ...(await prepareService({
      ...draft,
      launch: { ...draft.launch, command: cmd },
    })),
    agentId: "A",
  };
  const f = await fixture(t, [row]);
  const url = (await f.open("A")).mcpServers.team.url;
  assert.equal((await fetch(url, { method: "POST" })).status, 503);
  await symlink(process.execPath, cmd);
  await until(
    async () => (await f.call("channel.status"))[0].state === "已连接",
  );
  assert.match((await f.call("channel.status"))[0].notice, /加载工具/);
  assert.match(
    (await f.call("channel.activate", { agentId: "A", reconnect: true }))
      .notice,
    /空闲/,
  );
  await f.call("agent.turn.after", { agent: { id: "A" } });
  f.user.status = "idle";
  await f.open("A");
  assert.doesNotMatch((await f.call("channel.status"))[0].notice, /加载工具/);
});

test("app startup restores saved listeners once and the first notification reaches a closed agent", async (t) => {
  const bound = { ...(await prepareService(draft)), agentId: "A" };
  const unbound = await prepareService({ ...draft, label: "unused" });
  const f = await fixture(t, [bound, unbound]);
  const signal = new AbortController();
  const watch = () => f.watch(signal.signal);
  f.user.status = "closed";
  watch();
  watch();
  await until(() => f.inbox.A?.length === 1);
  const before = await f.call("channel.status");
  assert.deepEqual(before.map((row: { agentId: string }) => row.agentId), ["A"]);
  assert.ok((await f.open("A")).mcpServers.team);
  assert.equal(f.inbox.A.length, 1);
  await f.call("agent.close.after", { agent: { id: "A" } });
  watch();
  await sleep(60);
  assert.deepEqual(await f.call("channel.status"), []);
  signal.abort();
});

test("unbinding during startup prevents a late agent lookup from restoring the old listener", async (t) => {
  const bound = { ...(await prepareService(draft)), agentId: "A" };
  const f = await fixture(t, [bound]);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  f.controls.refresh = async () => {
    entered.resolve();
    await gate.promise;
    return { agent: { status: "closed", pendingPermissions: [] } };
  };
  const controller = new AbortController();
  f.watch(controller.signal);
  await entered.promise;
  await f.change([{ ...bound, agentId: null }]);
  gate.resolve();
  await sleep(50);
  assert.deepEqual(await f.call("channel.status"), []);
  assert.deepEqual(f.inbox, {});
  controller.abort();
});

test("startup listens while an agent is busy and skips archived agents", async (t) => {
  const active = { ...(await prepareService(draft)), agentId: "A" };
  const retired = { ...(await prepareService({ ...draft, label: "archived" })), agentId: "B" };
  const f = await fixture(t, [active, retired]);
  const controller = new AbortController();
  f.controls.refresh = async (id?: string) => ({
    agent: { ...f.user, archivedAt: id === "B" ? "2026-01-01" : null },
  });
  f.watch(controller.signal);
  await until(async () => (await f.call("channel.status")).some((s: any) => s.pending === 1));
  assert.deepEqual((await f.call("channel.status")).map((s: any) => s.agentId), ["A"]);
  assert.deepEqual(f.inbox, {});
  f.user.status = "idle";
  await until(() => f.inbox.A?.length === 1);
  controller.abort();
});

test("archiving releases the owner and queue across restart until explicitly rebound", async (t) => {
  const agentId = "archive-test";
  const bound = { ...(await prepareService(draft)), agentId };
  const other = { ...(await prepareService({ ...draft, label: "other", type: "http", address: "https://example.org/mcp" })), agentId: "other-owner" };
  const f = await fixture(t, [bound, other]);
  await f.open(agentId);
  await until(async () => (await f.call("channel.status"))[0]?.pending === 1);
  const event = { agent: { id: agentId }, archivedAt: new Date(Date.now() - 1000).toISOString() };
  await f.call("agent.archive.after", event);
  assert.deepEqual(await f.call("channel.status"), []);
  const expected = [{ ...bound, agentId: null }, other];
  assert.deepEqual((await f.controls.read()).values.servers, expected);
  assert.equal(await f.open(agentId), undefined);
  assert.deepEqual(f.inbox, {});

  // Restart from the old settings, as when the app was offline during archive.
  const restarted = await fixture(t, [bound, other]);
  assert.deepEqual((await restarted.controls.read()).values.servers, expected);
  assert.equal(await restarted.open(agentId), undefined);
  const { boundAt, error } = await restarted.call("channel.check-owner", { id: bound.id, agentId });
  assert.equal(error, undefined);
  assert.ok(boundAt > event.archivedAt);
  await restarted.change([{ ...bound, boundAt }, other]);
  await restarted.call("agent.archive.after", event);
  assert.ok((await restarted.open(agentId)).mcpServers.team);
});
