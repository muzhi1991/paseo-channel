import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { readToken, sealToken } from "./credentials.ts";
import { ChannelStdio } from "./stdio.ts";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  launcher,
  type Service,
  type prepare,
  type Launcher,
} from "../shared/channel.ts";
import { importEntry, runtimeLaunch } from "./catalog.ts";

export async function readLaunch(s: Service): Promise<Launcher> {
  if (s.target.type !== "stdio") throw Error("请选择 stdio 服务");
  return launcher.parse(
    JSON.parse(await readToken(s.id, "stdio", s.target.sealed)),
  );
}
function expand(value: string) {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z_0-9]*)(?::-([^}]*))?\}/g,
    (_, key: string, fallback?: string) => {
      const v = process.env[key] ?? fallback;
      if (v === undefined) throw Error("缺少环境变量 " + key);
      return v;
    },
  );
}
const expandMap = (v: Record<string, string>) =>
  Object.fromEntries(Object.entries(v).map(([k, val]) => [k, expand(val)]));
export async function prepareService(
  input: z.output<typeof prepare.input>,
  current?: Service,
): Promise<Service> {
  if (input.id && !current) throw Error("该服务已被移除");
  const id = current?.id ?? randomUUID();
  let target: Service["target"];
  let fallback: string;
  if (input.type === "stdio") {
    const launch = launcher.parse(input.launch);
    if (
      launch.cwd &&
      !path.isAbsolute(launch.cwd) &&
      !launch.cwd.startsWith("${")
    )
      throw Error("工作目录须为绝对路径");
    const serialized = JSON.stringify(launch);
    const same =
      current?.target.type === "stdio" &&
      JSON.stringify(await readLaunch(current).catch(() => null)) ===
        serialized;
    target =
      same && current?.target.type === "stdio"
        ? current.target
        : { type: "stdio", sealed: await sealToken(id, "stdio", serialized) };
    fallback = path.basename(launch.command);
  } else if (input.type === "http") {
    const url = parseUrl(input.address).href;
    const previous = current?.target.type === "http" ? current.target : null;
    if (
      (previous?.credential || previous?.headers) &&
      previous.url !== url &&
      !input.token &&
      !input.removeToken
    )
      throw Error("服务地址已改变，请重新输入 Token 或选择移除 Token");
    const credential = input.token
      ? await sealToken(id, url, input.token)
      : input.removeToken
      ? undefined
      : previous?.credential;
    target = {
      type: "http",
      url,
      credential,
      ...(previous?.headers && !input.removeToken && previous.url === url
        ? { headers: previous.headers }
        : {}),
    };
    fallback = new URL(url).host;
  } else throw Error("请选择服务类型");
  const label = input.label || fallback;
  const name =
    current?.name ??
    (label
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) ||
      "channel_" + id.slice(0, 8));
  return { id, name, label, target, agentId: current?.agentId ?? null, ...(current?.boundAt && { boundAt: current.boundAt }) };
}

function parseUrl(value: string) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error("请输入完整的 HTTP(S) MCP 地址");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw Error("请输入有效的 HTTP(S) MCP 地址，并在 Token 栏填写凭据");
  return url;
}

export async function transportFor(
  binding: Service,
  onHttpFailure: (error: Error) => void,
  probe = false,
) {
  const target = binding.target;
  if (target.type === "http") {
    const token = target.credential
      ? await readToken(binding.id, target.url, target.credential)
      : undefined;
    return httpTransport(
      parseUrl(target.url),
      {
        ...(target.headers
          ? expandMap(
              JSON.parse(
                await readToken(
                  binding.id,
                  target.url + "/headers",
                  target.headers,
                ),
              ),
            )
          : {}),
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      onHttpFailure,
    );
  }
  if (target.type === "unavailable") throw Error(target.reason);
  const launch = await runtimeLaunch(await readLaunch(binding));
  return {
    transport: new ChannelStdio({
      command: expand(launch.command),
      args: launch.args.map(expand),
      cwd: launch.cwd ? expand(launch.cwd) : undefined,
      env: {
        ...(process.env.PASEO_HOME ? { PASEO_HOME: process.env.PASEO_HOME } : {}),
        ...expandMap(launch.env),
        ...(probe ? { PASEO_CHANNEL_VERIFY_ONLY: "1" } : {}),
      },
    }),
  };
}

// Runs only on the daemon, where the previous manifest and credential key reside.
export async function migrateChannels(value: unknown, version: number) {
  const legacy = z.object({ name: z.string(), file: z.string() });
  const oldTarget = z.discriminatedUnion("type", [
    legacy.extend({ type: z.literal("legacy") }),
    z.object({ type: z.literal("script"), path: z.string() }),
    z.object({ type: z.literal("socket"), path: z.string() }),
    z.object({
      type: z.literal("http"),
      url: z.string(),
      credential: z.string().optional(),
    }),
  ]);
  const rows =
    version === 1
      ? z
          .object({
            bindings: z
              .array(legacy.extend({ agentId: z.string() }))
              .default([]),
          })
          .parse(value)
          .bindings.map(({ agentId, file, name }, i) => ({
            agentId,
            name,
            label: name,
            id: "imported-" + i,
            target: { type: "legacy" as const, file, name },
          }))
      : version === 2
      ? z
          .object({
            servers: z
              .array(
                z.object({
                  id: z.string(),
                  label: z.string(),
                  name: z.string(),
                  agentId: z.string().nullable(),
                  target: oldTarget,
                }),
              )
              .default([]),
          })
          .parse(value).servers
      : null;
  if (!rows) throw Error("不支持的旧设置版本");
  return {
    servers: await Promise.all(
      rows.map(async (row) => {
        const t = row.target;
        if (t.type === "http") return { ...row, target: t };
        let target: Service["target"];
        if (t.type === "socket")
          target = {
            type: "unavailable",
            reason: "请改为 stdio 或 HTTP 并保存。",
          };
        else {
          let imported;
          if (t.type === "script")
            imported = {
              type: "stdio" as const,
              launch: {
                command: t.path,
                args: [],
                cwd: path.dirname(t.path),
                env: {},
              },
            };
          else
            try {
              imported = await importEntry(t.file, t.name);
            } catch {
              return {
                ...row,
                target: {
                  type: "unavailable" as const,
                  reason: "旧服务清单无法读取，请重新填写启动配置。",
                },
              };
            }
          if (imported.type === "http") {
            let url: string;
            try {
              url = parseUrl(expand(imported.url)).href;
            } catch {
              return {
                ...row,
                target: {
                  type: "unavailable" as const,
                  reason: "无法解析旧 HTTP 服务地址，请填写地址并保存。",
                },
              };
            }
            target = {
              type: "http",
              url,
              headers: await sealToken(
                row.id,
                url + "/headers",
                JSON.stringify(imported.headers),
              ),
            };
          } else
            target = {
              type: "stdio",
              sealed: await sealToken(
                row.id,
                "stdio",
                JSON.stringify(launcher.parse(imported.launch)),
              ),
            };
        }
        return { ...row, target };
      }),
    ),
  };
}

function httpTransport(
  url: URL,
  headers: Record<string, string>,
  onHttpFailure: (error: Error) => void,
) {
  const push = Promise.withResolvers<void>();
  // GET is optional in standard MCP but essential for an unsolicited Channel event.
  // Attach the rejection handler now: initialize and GET complete independently.
  void push.promise.catch(() => {});
  let streamOpened = false;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: async (input, init) => {
      const response = await fetch(
        input,
        init?.method === "DELETE"
          ? {
              ...init,
              signal: AbortSignal.any([
                AbortSignal.timeout(800),
                ...(init.signal ? [init.signal] : []),
              ]),
            }
          : init,
      );
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        const denied = Object.assign(Error("服务拒绝认证，请检查 Token"), {
          code: response.status,
        });
        onHttpFailure(denied);
        if (init?.method === "GET") push.reject(denied);
        throw denied;
      }
      if (init?.method === "GET") {
        // The SDK follows same-origin redirects and retries an established stream.
        if (
          response.status >= 300 &&
          response.status < 400 &&
          response.headers.has("location")
        )
          return response;
        const mediaType = response.headers
          .get("content-type")
          ?.split(";")[0]
          .trim()
          .toLowerCase();
        if (response.ok && mediaType === "text/event-stream") {
          streamOpened = true;
          push.resolve();
        } else if (
          !streamOpened ||
          response.status === 404 ||
          response.status === 410 ||
          response.ok ||
          response.status === 405
        ) {
          const error = Error("上游未提供可用的 MCP GET 事件流");
          push.reject(error);
          onHttpFailure(error);
        }
      }
      return response;
    },
  });
  return { transport, push: push.promise };
}
