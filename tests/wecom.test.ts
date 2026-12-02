import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { listCatalog, template } from "../server/catalog.ts";
import { prepareService } from "../server/config.ts";
import { exclusiveKeys } from "../server/binding-session.ts";
import { CHANNEL_DISPLACED_EXIT_CODE } from "../server/stdio.ts";
import { Upstream, verifyChannel, type ChannelEvent } from "../server/upstream.ts";
import { exposeTools } from "../server/tools.ts";
import { seedServices } from "../scripts/seed-services.mjs";

const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Seeds `wecom` from a source-only copy into `targetRoot` via the real seeder,
 * then installs locked dependencies with `bun install --frozen-lockfile --ignore-scripts`.
 * Never copies developer `services/wecom/node_modules`. Throws if install fails when Bun is present.
 */
async function prepareSeededWecom(paseoHome: string): Promise<string> {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pchannel-wecom-src-"));
  try {
    const srcWecom = join(fixtureRoot, "wecom");
    await cp(resolve("services/wecom"), srcWecom, {
      recursive: true,
      filter: (src) => {
        const name = src.split(/[\\/]/).pop();
        return name !== "node_modules" && name !== "var" && name !== ".env" && name !== "config.json";
      },
    });
    const servicesRoot = join(paseoHome, "plugin-data", "paseo-channel", "services");
    await seedServices({ sourceDir: fixtureRoot, targetRoot: servicesRoot });
    const serviceDir = join(servicesRoot, "wecom");

    let install = spawnSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts", "--offline"], {
      cwd: serviceDir,
      encoding: "utf8",
    });
    if (install.status !== 0) {
      install = spawnSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
        cwd: serviceDir,
        encoding: "utf8",
      });
    }
    assert.equal(
      install.status,
      0,
      `bun frozen install failed in seeded wecom directory: ${(install.stderr || install.stdout || "").trim()}`,
    );
    return serviceDir;
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}

test("seedServices copies only explicit manifest files (blocking nested src/.env), bootstraps pre-hash installs, and upgrades unmodified files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pchannel-seed-wecom-"));
  const srcRoot = join(dir, "src-services");
  const targetRoot = join(dir, "target-services");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const srcWecom = join(srcRoot, "wecom");
  await cp(resolve("services/wecom"), srcWecom, {
    recursive: true,
    filter: (src) => src.split(/[\\/]/).pop() !== "node_modules",
  });

  // Inject private/runtime/nested files that MUST NEVER be seeded
  await mkdir(join(srcWecom, "node_modules", "evil-dep"), { recursive: true });
  await writeFile(join(srcWecom, "node_modules", "evil-dep", "index.js"), "module.exports = 1;");
  await writeFile(join(srcWecom, "config.json"), JSON.stringify({ botId: "b", secret: "s" }));
  await writeFile(join(srcWecom, ".env"), "WECOM_BOT_SECRET=leaked\n");
  await writeFile(join(srcWecom, "src", ".env"), "NESTED_SECRET=leaked\n");
  await writeFile(join(srcWecom, "src", "scratch.tmp"), "unlisted-artifact");
  await mkdir(join(srcWecom, "var"), { recursive: true });
  await writeFile(join(srcWecom, "var", "messages.sqlite3"), "sqlite-bytes");
  await writeFile(join(srcWecom, ".DS_Store"), "junk");

  await seedServices({ sourceDir: srcRoot, targetRoot });
  const destWecom = join(targetRoot, "wecom");

  // Shipped manifest files + recorded hashes exist
  assert.equal(await exists(join(destWecom, "server.ts")), true);
  assert.equal(await exists(join(destWecom, "src", "config.ts")), true);
  assert.equal(await exists(join(destWecom, "LICENSE")), true);
  assert.equal(await exists(join(destWecom, ".mcp.json")), true);
  assert.equal(await exists(join(destWecom, ".seed-hashes.json")), true);

  // Private/runtime/nested unlisted artifacts were NOT copied
  assert.equal(await exists(join(destWecom, "node_modules")), false);
  assert.equal(await exists(join(destWecom, "config.json")), false);
  assert.equal(await exists(join(destWecom, ".env")), false);
  assert.equal(await exists(join(destWecom, "src", ".env")), false);
  assert.equal(await exists(join(destWecom, "src", "scratch.tmp")), false);
  assert.equal(await exists(join(destWecom, "var")), false);
  assert.equal(await exists(join(destWecom, ".DS_Store")), false);
  assert.equal(await exists(join(destWecom, "test")), false);

  // Simulate future release updating src/lock.ts and README.md while operator locally edited README.md
  await writeFile(join(destWecom, "README.md"), "# Operator local note\n");
  const origLock = await readFile(join(srcWecom, "src", "lock.ts"), "utf8");
  await writeFile(join(srcWecom, "src", "lock.ts"), `${origLock}\n// security-fix-v2\n`);
  await writeFile(join(srcWecom, "README.md"), "# Upstream updated README\n");

  await seedServices({ sourceDir: srcRoot, targetRoot });

  // Unmodified shipped file gets upgraded automatically; operator-edited file is preserved
  const upgradedLock = await readFile(join(destWecom, "src", "lock.ts"), "utf8");
  assert.match(upgradedLock, /security-fix-v2/);
  const preservedReadme = await readFile(join(destWecom, "README.md"), "utf8");
  assert.equal(preservedReadme, "# Operator local note\n");

  // Pre-hash installation bootstrap: remove .seed-hashes.json, leave unmodified server.ts + operator-edited README.md,
  // delete a shipped file (LICENSE), re-seed -> bootstraps .seed-hashes.json, restores missing shipped file, preserves edit!
  await rm(join(destWecom, ".seed-hashes.json"));
  await rm(join(destWecom, "LICENSE"));
  await seedServices({ sourceDir: srcRoot, targetRoot });
  assert.equal(await exists(join(destWecom, ".seed-hashes.json")), true);
  assert.equal(await exists(join(destWecom, "LICENSE")), true);
  assert.equal(await readFile(join(destWecom, "README.md"), "utf8"), "# Operator local note\n");

  // And after bootstrapping, a subsequent update to unmodified server.ts upgrades cleanly
  const origServer = await readFile(join(srcWecom, "server.ts"), "utf8");
  await writeFile(join(srcWecom, "server.ts"), `${origServer}\n// post-bootstrap-upgrade\n`);
  await seedServices({ sourceDir: srcRoot, targetRoot });
  assert.match(await readFile(join(destWecom, "server.ts"), "utf8"), /post-bootstrap-upgrade/);
});

test("exclusiveKeys maps two differently configured WeCom stdio launches with the same WECOM_BOT_ID to a shared lease", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pchannel-wecom-lease-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  const serviceA = await prepareService({
    label: "WeCom A",
    type: "stdio",
    address: "",
    removeToken: false,
    launch: {
      command: "bun",
      args: ["server.ts"],
      cwd: "/tmp",
      env: { WECOM_BOT_ID: "shared-bot-id", WECOM_BOT_SECRET: "sec-a", WECOM_STATE_DIR: "/tmp/a" },
    },
  });
  const serviceB = await prepareService({
    label: "WeCom B",
    type: "stdio",
    address: "",
    removeToken: false,
    launch: {
      command: "bun",
      args: ["--no-install", "server.ts"],
      cwd: "/var/tmp",
      env: { WECOM_BOT_ID: "shared-bot-id", WECOM_BOT_SECRET: "sec-b", WECOM_STATE_DIR: "/tmp/b" },
    },
  });

  const keysA = await exclusiveKeys(serviceA);
  const keysB = await exclusiveKeys(serviceB);
  const shared = keysA.filter((k) => keysB.includes(k));
  assert.ok(
    shared.some((k) => k.startsWith("wecom-bot/")),
    `expected shared wecom-bot/ lease key, got A=${JSON.stringify(keysA)} B=${JSON.stringify(keysB)}`,
  );
});

test("Upstream treats exit code 49 as terminal ONLY for opted-in launchers and retains normal retries for other services", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pchannel-wecom-displaced-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const optedInCounter = join(dir, "spawns-opted-in.txt");
  const genericCounter = join(dir, "spawns-generic.txt");
  const fixturePath = join(dir, "displaced-fixture.mjs");
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  const sdkServerUrl = pathToFileURL(
    resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js"),
  ).href;
  const sdkStdioUrl = pathToFileURL(
    resolve("node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js"),
  ).href;
  await writeFile(
    fixturePath,
    `
import { appendFileSync, readFileSync } from "node:fs";
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};

const counterFile = process.env.SPAWN_COUNTER_FILE;
appendFileSync(counterFile, "1\\n");
const count = readFileSync(counterFile, "utf8").trim().split("\\n").filter(Boolean).length;

const server = new Server(
  { name: "displaced-fixture", version: "1.0.0" },
  { capabilities: { experimental: { "claude/channel": {} } } },
);
server.oninitialized = () => {
  if (count === 1) {
    setTimeout(() => process.exit(${CHANNEL_DISPLACED_EXIT_CODE}), 60);
  }
};
await server.connect(new StdioServerTransport());
`,
  );

  // 1. Opted-in service (sets PASEO_CHANNEL_DISPLACED_EXIT_CODE=49, matching services/wecom/.mcp.json)
  const optedInService = await prepareService({
    label: "Opted-in WeCom Fixture",
    type: "stdio",
    address: "",
    removeToken: false,
    launch: {
      command: process.execPath,
      args: [fixturePath],
      cwd: resolve("."),
      env: {
        SPAWN_COUNTER_FILE: optedInCounter,
        PASEO_CHANNEL_DISPLACED_EXIT_CODE: String(CHANNEL_DISPLACED_EXIT_CODE),
      },
    },
  });

  const upstream = new Upstream(optedInService, () => {});
  t.after(() => upstream.close());
  await upstream.start();
  assert.equal(upstream.state, "已连接");

  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(upstream.client, undefined);
  assert.match(upstream.state, /连接已被其他客户端接管/);
  assert.doesNotMatch(upstream.state, /将重试/);
  const spawnsOptedIn = (await readFile(optedInCounter, "utf8")).trim().split("\n").filter(Boolean).length;
  assert.equal(spawnsOptedIn, 1, "opted-in supervisor must NOT respawn after terminal displacement");

  // Explicit restart succeeds
  const restarted = new Upstream(optedInService, () => {});
  t.after(() => restarted.close());
  await restarted.start();
  assert.equal(restarted.state, "已连接");
  const spawnsAfterRestart = (await readFile(optedInCounter, "utf8")).trim().split("\n").filter(Boolean).length;
  assert.equal(spawnsAfterRestart, 2);

  // 2. Unrelated service WITHOUT PASEO_CHANNEL_DISPLACED_EXIT_CODE exiting with 49 MUST keep retrying!
  const genericService = await prepareService({
    label: "Generic Stdio Service",
    type: "stdio",
    address: "",
    removeToken: false,
    launch: {
      command: process.execPath,
      args: [fixturePath],
      cwd: resolve("."),
      env: { SPAWN_COUNTER_FILE: genericCounter },
    },
  });
  const genericUpstream = new Upstream(genericService, () => {});
  t.after(() => genericUpstream.close());
  await genericUpstream.start();
  assert.equal(genericUpstream.state, "已连接");

  // Wait past initial 1000ms retry delay — generic service MUST have respawned and reconnected!
  for (let i = 0; i < 30; i++) {
    const c = (await readFile(genericCounter, "utf8")).trim().split("\n").filter(Boolean).length;
    if (c >= 2 && genericUpstream.state === "已连接") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const genericSpawns = (await readFile(genericCounter, "utf8")).trim().split("\n").filter(Boolean).length;
  assert.ok(genericSpawns >= 2, `unrelated stdio service must retain normal retries (spawns=${genericSpawns})`);
  assert.equal(genericUpstream.state, "已连接");
});

test("wecom template seeded into custom PASEO_HOME resolves sibling .env, passes verifyChannel & tool exposure, and releases locks on close", async (t) => {
  if (!hasBun) {
    t.skip("bun is not installed; run WeCom integration tests with Bun installed");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "pchannel-wecom-stdio-"));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  await prepareSeededWecom(dir);

  // Place credentials ONLY in <PASEO_HOME>/plugin-data/paseo-channel/state/wecom/.env
  // without passing WECOM_STATE_DIR or credentials in launch.env!
  const defaultCustomStateDir = join(dir, "plugin-data", "paseo-channel", "state", "wecom");
  await mkdir(defaultCustomStateDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(defaultCustomStateDir, ".env"),
    "WECOM_BOT_ID=custom-home-bot\nWECOM_BOT_SECRET=custom-home-secret\n",
    { mode: 0o600 },
  );

  const catalog = await listCatalog();
  assert.ok(
    catalog.items.some((item) => item.folder === "wecom" && item.entry === "wecom"),
    "seeded wecom template should appear in service catalog",
  );

  const launch = await template("wecom", "wecom");
  assert.equal(launch.env.PASEO_CHANNEL_DISPLACED_EXIT_CODE, String(CHANNEL_DISPLACED_EXIT_CODE));
  const service = await prepareService({
    label: "WeCom Custom PASEO_HOME",
    type: "stdio",
    address: "",
    removeToken: false,
    launch,
  });

  // verifyChannel sets PASEO_CHANNEL_VERIFY_ONLY=1 automatically and forwards PASEO_HOME
  const verified = await verifyChannel(service);
  assert.equal(verified.ok, true, verified.message);
  assert.match(verified.message, /claude\/channel/);

  // Connect via Upstream with verify-only to verify tool exposure through Paseo's loopback proxy
  const verifyService = await prepareService({
    label: "WeCom Live Proxy Test",
    type: "stdio",
    address: "",
    removeToken: false,
    launch: {
      ...launch,
      env: {
        ...launch.env,
        PASEO_CHANNEL_VERIFY_ONLY: "1",
      },
    },
  });
  const events: ChannelEvent[] = [];
  const upstream = new Upstream(
    { ...verifyService, agentId: randomUUID() },
    (e) => events.push(e),
  );
  await upstream.start();
  const endpoint = await exposeTools("wecom", upstream);
  const client = new Client({ name: "paseo-agent-harness", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    endpoint.close();
    await upstream.close();
  });

  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("reply"));
  assert.ok(toolNames.includes("fetch_messages"));
  assert.ok(toolNames.includes("search_messages"));
  assert.ok(toolNames.includes("list_chats"));
  assert.ok(toolNames.includes("rename_chat"));
  assert.ok(toolNames.includes("channel_status"));

  const statusRes = await client.callTool({ name: "channel_status", arguments: {} });
  assert.equal(statusRes.isError, undefined);
  const statusData = JSON.parse((statusRes.content as Array<{ text: string }>)[0].text);
  assert.equal(statusData.database_readable, true);
  assert.equal(statusData.transport_mode, "stdio");
  assert.equal(statusData.state_dir, defaultCustomStateDir);

  // Verify non-verify stdio child acquires locks under Upstream and cleanly releases them on Upstream.close()
  const lockDir = join(dir, "eof-locks");
  const liveService = await prepareService({
    label: "WeCom Lock Release Test",
    type: "stdio",
    address: "",
    removeToken: false,
    launch: {
      ...launch,
      env: {
        ...launch.env,
        WECOM_STATE_DIR: join(dir, "live-state"),
        WECOM_LOCK_DIR: lockDir,
        WECOM_BOT_ID: "lock-release-bot",
        WECOM_BOT_SECRET: "lock-release-secret",
        WECOM_WS_URL: "ws://127.0.0.1:1",
      },
    },
  });
  const liveUpstream = new Upstream({ ...liveService, agentId: randomUUID() }, () => {});
  await liveUpstream.start();
  assert.equal(liveUpstream.state, "已连接");
  await liveUpstream.close();

  // Immediately starting a second Upstream on the same bot+lockDir must succeed cleanly (locks released)
  const secondUpstream = new Upstream({ ...liveService, agentId: randomUUID() }, () => {});
  t.after(() => secondUpstream.close());
  await secondUpstream.start();
  assert.equal(secondUpstream.state, "已连接");
});

test("wecom HTTP daemon passes Paseo Channel verifyChannel with Bearer auth, GET SSE, and minimal unauthenticated /healthz", async (t) => {
  if (!hasBun) {
    t.skip("bun is not installed; run WeCom integration tests with Bun installed");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "pchannel-wecom-http-"));
  const stateDir = join(dir, "state");
  const lockDir = join(dir, "locks");
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  const serviceDir = await prepareSeededWecom(dir);

  const child = spawn("bun", ["--no-install", "server.ts", "--http", "--port", "0"], {
    cwd: serviceDir,
    env: {
      ...process.env,
      WECOM_BOT_ID: "paseo-http-bot",
      WECOM_BOT_SECRET: "paseo-http-secret",
      WECOM_STATE_DIR: stateDir,
      WECOM_LOCK_DIR: lockDir,
      WECOM_HTTP_TOKEN: "wecom-test-bearer",
      PASEO_CHANNEL_VERIFY_ONLY: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) resolveExit();
      else child.once("exit", () => resolveExit());
    });
  });

  const endpointUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let stderrBuf = "";
    const timer = setTimeout(() => rejectUrl(new Error(`Daemon start timeout: ${stderrBuf}`)), 8000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      for (const line of stderrBuf.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.host && parsed.port && parsed.path) {
            clearTimeout(timer);
            resolveUrl(`http://${parsed.host}:${parsed.port}${parsed.path}`);
            return;
          }
        } catch {}
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Daemon exited early (${code}): ${stderrBuf}`));
    });
  });

  // Wrong/missing token must fail verifyChannel with auth message
  const denied = await verifyChannel({
    id: "wecom-denied",
    name: "wecom_denied",
    label: "WeCom HTTP",
    agentId: null,
    target: { type: "http", url: endpointUrl },
  });
  assert.equal(denied.ok, false);
  assert.match(denied.message, /认证/);

  // Valid Bearer token passes verifyChannel (initialize + GET SSE + ping + DELETE)
  const service = await prepareService({
    label: "WeCom HTTP Daemon",
    type: "http",
    address: endpointUrl,
    token: "wecom-test-bearer",
    removeToken: false,
  });
  const ok = await verifyChannel(service);
  assert.equal(ok.ok, true, ok.message);
  assert.match(ok.message, /claude\/channel/);

  // Unauthenticated /healthz returns minimal liveness payload only
  const healthUrl = endpointUrl.replace(/\/mcp$/, "/healthz");
  const minimalHealth = (await (await fetch(healthUrl)).json()) as Record<string, unknown>;
  assert.deepEqual(minimalHealth, { ok: true });

  // Detailed /healthz?detail=1 requires Bearer auth
  const detailUnauth = await fetch(`${healthUrl}?detail=1`);
  assert.equal(detailUnauth.status, 401);

  const detailAuth = (await (
    await fetch(`${healthUrl}?detail=1`, {
      headers: { Authorization: "Bearer wecom-test-bearer" },
    })
  ).json()) as { ok: boolean; active_sessions: number };
  assert.equal(detailAuth.ok, true);
  assert.equal(detailAuth.active_sessions, 0);
});
