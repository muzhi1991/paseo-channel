import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { seedServices } from "../scripts/seed-services.mjs";
import { listCatalog, runtimeLaunch, template } from "../server/catalog.ts";

test("the released plugin provisions the default catalog without a shell or install hook", async t => {
  const home = await mkdtemp(join(tmpdir(), "paseo-embedded-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const entry = pathToFileURL(resolve("server/dist/plugin.mjs")).href;
  const script = `
    import { createRequire } from "node:module";
    import assert from "node:assert/strict";
    globalThis.require = createRequire(import.meta.url);
    const { default: contribute } = await import(process.argv[1]);
    const handlers = new Map();
    const dispose = contribute({
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: { servers: [] } }),
        subscribe: () => () => {},
      }),
      handle: (contract, handler) => handlers.set(contract.name, handler),
      addHook() {},
    });
    try {
      const { items } = await handlers.get("channel.catalog")();
      assert.deepEqual(items.map(item => item.folder), ["discord", "telegram", "wecom"]);
      const launch = await handlers.get("channel.template")(items[2]);
      Object.assign(launch.env, { WECOM_BOT_ID: "probe", WECOM_BOT_SECRET: "dry" });
      const result = await handlers.get("channel.verify")({
        type: "stdio", launch, address: "", label: "wecom", removeToken: false,
      });
      assert.ok(result.ok, result.message);
    } finally {
      await dispose();
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, entry], {
    cwd: home, env: { ...process.env, HOME: home, PASEO_HOME: home, PATH: home },
    encoding: "utf8", timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test("all shipped launchers handshake and list tools without installing dependencies", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-bundle-smoke-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const targetRoot = join(home, "plugin-data", "paseo-channel", "services");
  await seedServices({ targetRoot });
  assert.deepEqual((await listCatalog()).items.map(s => s.folder), ["discord", "telegram", "wecom"]);
  await seedServices({ targetRoot, includeExample: true });
  for (const name of ["discord", "fakechat", "telegram", "wecom"]) {
    await t.test(name, async () => {
      const launch = await runtimeLaunch(await template(name, name));
      assert.equal(launch.command, process.execPath);
      const client = new Client({ name: "offline-release-check", version: "1" });
      try {
        await client.connect(new StdioClientTransport({
          command: launch.command, args: launch.args, cwd: launch.cwd || undefined,
          env: {
            ...launch.env, HOME: home, PATH: join(home, "empty-path"), PASEO_HOME: home,
            BUN_INSTALL_CACHE_DIR: join(home, "empty-cache"), FAKECHAT_PORT: "0",
            DISCORD_STATE_DIR: join(home, "discord"), TELEGRAM_STATE_DIR: join(home, "telegram"),
            WECOM_STATE_DIR: join(home, "wecom"), WECOM_BOT_ID: "offline-id", WECOM_BOT_SECRET: "dummy",
            TELEGRAM_BOT_TOKEN: "123456:test", DISCORD_BOT_TOKEN: "offline-token", PASEO_CHANNEL_VERIFY_ONLY: "1",
          },
        }), { timeout: 6000 });
        assert.ok(client.getServerCapabilities()?.experimental?.["claude/channel"]);
        assert.ok((await client.listTools()).tools.length > 0);
      } finally { await client.close(); }
      await assert.rejects(stat(join(targetRoot, name, "node_modules")), { code: "ENOENT" });
    });
  }
  const history = spawnSync(process.execPath, ["dist/history.mjs", "status", "--state-dir", join(home, "empty-state")], {
    cwd: join(targetRoot, "wecom"), encoding: "utf8",
  });
  assert.equal(history.status, 0, history.stderr);
  assert.equal(JSON.parse(history.stdout).database_exists, false);
});

test("a seeder upgrade switches stock launchers while retaining local source and launcher edits", async t => {
  const root = await mkdtemp(join(tmpdir(), "paseo-bundle-upgrade-"));
  const sourceDir = join(root, "old");
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(sourceDir, "fakechat");
  await cp("services/fakechat", source, {
    recursive: true, filter: file => !file.split(/[\\/]/).includes("node_modules"),
  });
  const pkg = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  pkg.scripts.start = "bun --no-install server.ts";
  await writeFile(join(source, "package.json"), JSON.stringify(pkg));
  for (const kind of ["stock", "source-edit", "launcher-edit"]) {
    const targetRoot = join(root, kind);
    await seedServices({ sourceDir, targetRoot, includeExample: true });
    const installed = join(targetRoot, "fakechat");
    if (kind === "source-edit") await appendFile(join(installed, "server.ts"), "\n// local patch\n");
    if (kind === "launcher-edit") {
      await writeFile(join(installed, "package.json"), JSON.stringify({ ...pkg, scripts: { start: "bun local.ts" } }));
    }
    await seedServices({ targetRoot });
    const updated = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    const expected = { stock: "node dist/server.mjs", "source-edit": pkg.scripts.start, "launcher-edit": "bun local.ts" };
    assert.equal(updated.scripts.start, expected[kind]);
  }
});

test("existing stock launchers use the host runtime, custom launchers keep their interpreter", async t => {
  const home = await mkdtemp(join(tmpdir(), "paseo-legacy-launch-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const targetRoot = join(home, "plugin-data", "paseo-channel", "services");
  await seedServices({ targetRoot });
  const cwd = join(targetRoot, "wecom");
  const args = ["run", "--cwd", cwd, "--shell=bun", "--silent", "start"];
  const old = { command: "bun", args, cwd, env: { WECOM_BOT_ID: "test" } };
  const actual = await runtimeLaunch(old);
  assert.equal(actual.command, process.execPath);
  assert.deepEqual(actual.args, [join(cwd, "dist/server.mjs")]);
  assert.equal(actual.env.WECOM_BOT_ID, "test");
  const edited = { ...old, args: [...args, "--custom"] };
  assert.equal(await runtimeLaunch(edited), edited);
  await writeFile(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { wecom: old } }));
  assert.equal(await runtimeLaunch(old), old);
});
