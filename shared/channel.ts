import {
  defineRpc,
  defineSettings,
  defineSubscription,
} from "@getpaseo/plugin";
import { z } from "zod";

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const launcher = z.object({
  command: z.string().trim().min(1),
  args: z.array(z.string()),
  cwd: z.string(),
  env: z.record(z.string(), z.string()),
});
export type Launcher = z.infer<typeof launcher>;
const target = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("http"),
    url: z.string().min(1),
    credential: z.string().optional(),
    headers: z.string().optional(),
  }),
  z.object({ type: z.literal("stdio"), sealed: z.string().min(1) }),
  z.object({ type: z.literal("unavailable"), reason: z.string() }),
]);
export const serviceSchema = z.object({
  id: z.string().min(1),
  name,
  label: z.string().trim().min(1),
  target,
  agentId: z.string().min(1).nullable(),
  boundAt: z.string().datetime().optional(),
});
export type Service = z.infer<typeof serviceSchema>;
export type Binding = Service & { agentId: string };
const registry = z
  .object({ servers: z.array(serviceSchema).default([]) })
  .refine(({ servers }) => {
    const owners = servers.flatMap((s) => (s.agentId ? [s.agentId] : []));
    return (
      new Set(servers.map((s) => s.id)).size === servers.length &&
      new Set(owners).size === owners.length
    );
  }, "一个 Agent 同时只能绑定一个 Channel");

export const channels = defineSettings({
  id: "channels",
  scope: "host",
  version: 3,
  schema: registry,
});
export const availability = defineSubscription({
  name: "channel.availability",
  input: z.object({}),
  event: z.object({
    free: z.boolean(),
    owners: z.array(z.string()),
    releaseRevision: z.string().optional(),
  }),
});
const draft = z.object({
  id: z.string().optional(),
  label: z.string().trim(),
  type: z.enum(["http", "stdio"]),
  address: z.string().trim(),
  launch: launcher.optional(),
  token: z
    .string()
    .trim()
    .regex(/^[^\r\n]*$/, "Token 应为单行")
    .optional(),
  removeToken: z.boolean().default(false),
});
export const prepare = defineRpc({
  name: "channel.prepare",
  input: draft,
  output: z.union([
    z.object({ service: serviceSchema }),
    z.object({ error: z.string() }),
  ]),
});
export const status = defineRpc({
  name: "channel.status",
  input: z.object({}),
  output: z.array(
    z.object({
      agentId: z.string(),
      state: z.string(),
      pending: z.number(),
      notice: z.string(),
    }),
  ),
});
export const checkOwner = defineRpc({
  name: "channel.check-owner",
  input: z.object({ id: z.string(), agentId: z.string().optional() }),
  output: z.object({ error: z.string().optional(), boundAt: z.string().optional() }),
});
export const activate = defineRpc({
  name: "channel.activate",
  input: z.object({
    agentId: z.string().min(1),
    reconnect: z.boolean().optional(),
  }),
  output: z.object({ notice: z.string() }),
});

export const verify = defineRpc({
  name: "channel.verify",
  input: draft,
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

export const editLaunch = defineRpc({
  name: "channel.launch",
  input: z.object({ id: z.string() }),
  output: launcher,
});
export const catalog = defineRpc({
  name: "channel.catalog",
  input: z.object({}),
  output: z.object({
    directory: z.string(),
    items: z.array(z.object({ folder: z.string(), entry: z.string() })),
  }),
});
export const loadTemplate = defineRpc({
  name: "channel.template",
  input: z.object({ folder: z.string(), entry: z.string() }),
  output: launcher,
});
export const installTemplate = defineRpc({
  name: "channel.install",
  input: z.object({ url: z.string().trim() }),
  output: z.object({ folder: z.string() }),
});
