import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { ensureBuiltins } from "./builtins.ts";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Launcher } from "../shared/channel.ts";
const run = promisify(execFile);
const map = z.record(z.string(), z.string());
const stdio = z.object({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  env: map.default({}),
});
const manifestEntry = z.union([
  stdio,
  z.object({
    type: z.literal("http"),
    url: z.string(),
    headers: map.default({}),
  }),
]);
export const directory = () =>
  path.join(
    process.env.PASEO_HOME || path.join(homedir(), ".paseo"),
    "plugin-data",
    "paseo-channel",
    "services",
  );
const segment = (s: string) =>
  !!s &&
  !s.startsWith(".") &&
  !s.includes("/") &&
  !s.includes("\\") &&
  !s.includes("\0");
export async function manifest(file: string) {
  const info = await stat(file);
  if (!info.isFile() || info.size > 1024 * 1024)
    throw Error("无法读取 MCP 服务清单");
  const doc = JSON.parse(await readFile(file, "utf8"));
  return z.record(z.string(), z.unknown()).parse(doc?.mcpServers ?? doc);
}
export async function importEntry(file: string, key: string) {
  const entries = await manifest(file);
  if (!Object.hasOwn(entries, key)) throw Error("服务项不存在");
  const e = manifestEntry.parse(entries[key]);
  const root = path.dirname(file);
  const expandRoot = (s: string) =>
    s.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => root);
  if (e.type === "http")
    return {
      ...e,
      url: expandRoot(e.url),
      headers: Object.fromEntries(
        Object.entries(e.headers).map(([k, v]) => [k, expandRoot(v)]),
      ),
    };
  return {
    type: "stdio" as const,
    launch: {
      command: expandRoot(e.command),
      args: e.args.map(expandRoot),
      cwd: path.resolve(root, expandRoot(e.cwd ?? ".")),
      env: {
        CLAUDE_PLUGIN_ROOT: root,
        ...Object.fromEntries(
          Object.entries(e.env).map(([k, v]) => [k, expandRoot(v)]),
        ),
      },
    },
  };
}
async function listEntries(root: string, folder: string) {
  const file = path.join(root, ".mcp.json");
  try {
    const entries = await manifest(file);
    return Object.entries(entries)
      .filter(([, v]) => stdio.safeParse(v).success)
      .map(([entry]) => ({ folder, entry }));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const start = path.join(root, "start");
  if (!(await stat(start).catch(() => null))?.isFile()) return [];
  await access(start, constants.X_OK);
  return [{ folder, entry: folder }];
}
export async function listCatalog() {
  const root = directory();
  await ensureBuiltins(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const folders = (await readdir(root, { withFileTypes: true })).filter(
    (f) => f.isDirectory() && segment(f.name),
  );
  const items = (
    await Promise.all(
      folders.map((f) =>
        listEntries(path.join(root, f.name), f.name).catch(() => []),
      ),
    )
  )
    .flat()
    .sort(
      (a, b) =>
        a.folder.localeCompare(b.folder) || a.entry.localeCompare(b.entry),
    );
  return { directory: root, items };
}
export async function template(
  folder: string,
  entry: string,
): Promise<Launcher> {
  if (!segment(folder)) throw Error("服务目录无效");
  await ensureBuiltins(directory());
  const root = path.join(directory(), folder);
  if (!(await lstat(root)).isDirectory()) throw Error("服务目录不存在");
  const file = path.join(root, ".mcp.json");
  if (await stat(file).catch(() => null)) {
    const result = await importEntry(file, entry);
    if (result.type !== "stdio") throw Error("请选择 stdio 启动项");
    return result.launch;
  }
  if (!(await listEntries(root, folder)).some((s) => s.entry === entry))
    throw Error("找不到可执行的 start 脚本");
  return { command: path.join(root, "start"), args: [], cwd: root, env: {} };
}
// Resolve only the bundled template's exact launch signature. Custom MCP commands
// keep their interpreter. Resolve execPath on each spawn so app upgrades can move it.
export async function runtimeLaunch(launch: Launcher): Promise<Launcher> {
  const name = path.basename(launch.cwd);
  if (!["discord", "telegram", "wecom", "fakechat"].includes(name) ||
      launch.cwd !== path.join(directory(), name)) return launch;
  const entry = path.join(launch.cwd, "dist", "server.mjs");
  const legacy = ["run", "--cwd", launch.cwd, "--shell=bun", "--silent", "start"];
  const oldPreset = launch.command === "bun" && JSON.stringify(launch.args) === JSON.stringify(legacy);
  const nodePreset = launch.command === "node" && launch.args.length === 1 && path.normalize(launch.args[0]) === entry;
  if (!oldPreset && !nodePreset) return launch;
  await ensureBuiltins(directory());
  if (oldPreset) {
    // An edited package or manifest can deliberately keep the Bun launcher.
    const current = await template(name, name).catch(() => null);
    if (current?.command !== "node" || current.args.length !== 1 || path.normalize(current.args[0]) !== entry) return launch;
  }
  if (name === "telegram" || name === "wecom") {
    let sqlite;
    try { sqlite = process.getBuiltinModule?.("node:sqlite"); } catch {}
    if (!sqlite) throw Error("此 Channel 需要宿主支持 node:sqlite，请更新 Paseo 或宿主 Node.js");
  }
  return {
    ...launch, command: process.execPath, args: [entry],
    env: { ...launch.env, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }) },
  };
}

export function repository(source: string) {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw Error("请输入 HTTPS Git 仓库地址或 GitHub 服务目录链接");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("请使用 HTTPS 仓库地址");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (!parts.length || !parts.every(segment)) throw Error("仓库路径无效");
  let branch: string | undefined,
    subdir = "";
  if (url.hostname === "github.com" && parts.length > 2) {
    if (parts[2] !== "tree" || !parts[3] || parts[3].startsWith("-"))
      throw Error("请使用仓库或 GitHub tree 目录链接");
    branch = parts[3];
    subdir = parts.slice(4).join("/");
    url.pathname = "/" + parts.slice(0, 2).join("/");
  }
  const folder = path
    .basename(subdir || url.pathname.replace(/\/$/, ""))
    .replace(/\.git$/, "");
  if (!segment(folder)) throw Error("服务目录名无效");
  return { url: url.href, branch, subdir, folder };
}
export async function installFromUrl(source: string) {
  const { url, branch, subdir, folder } = repository(source);
  const base = directory(),
    dest = path.join(base, folder);
  await mkdir(base, { recursive: true, mode: 0o700 });
  if (await lstat(dest).catch(() => null)) throw Error("同名服务目录已存在");
  const temp = await mkdtemp(path.join(base, ".install-"));
  try {
    const repo = path.join(temp, "repo"),
      stage = path.join(temp, "ready");
    await run(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "clone",
        "--quiet",
        "--depth=1",
        "--single-branch",
        ...(branch ? ["--branch", branch] : []),
        "--",
        url,
        repo,
      ],
      {
        timeout: 60000,
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: "https",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    ).catch(() => {
      throw Error("下载失败，请检查仓库地址、分支和 daemon 的 Git 连接");
    });
    let root = repo;
    for (const part of subdir.split("/").filter(Boolean)) {
      root = path.join(root, part);
      if (!(await lstat(root)).isDirectory()) throw Error("服务子目录无效");
    }
    await cp(root, stage, {
      recursive: true,
      filter: async (src) => {
        if (path.basename(src) === ".git") return false;
        const info = await lstat(src);
        if (!info.isDirectory() && !info.isFile())
          throw Error("安装目录包含不支持的链接或特殊文件");
        return true;
      },
    });
    if (!(await listEntries(stage, folder)).length)
      throw Error("目录中需要 stdio 服务清单或可执行的 start 脚本");
    await rename(stage, dest);
    return { folder };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
