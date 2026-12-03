import { useMutation } from "@tanstack/react-query";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  activate,
  channels,
  checkOwner,
  type Service,
} from "../shared/channel";

export function useRegistry() {
  const settings = useSettings(channels);
  const check = useRpc(checkOwner);
  const apply = useRpc(activate);
  const change = useMutation({
    mutationFn: async (input: {
      servers: Service[];
      revision: string;
      refresh?: string | null;
      loadTools?: boolean;
    }) => {
      if (!(await settings.save({ servers: input.servers }, input.revision)))
        throw Error("保存失败，请核对最新设置后重试");
      if (input.refresh) {
        try {
          return (
            await apply({
              agentId: input.refresh,
              reconnect: !!input.loadTools,
            })
          ).notice;
        } catch {
          return "设置已保存，会话刷新失败。重新打开会话即可应用。";
        }
      }
      return "";
    },
  });
  return { settings, change, check };
}
export type Registry = ReturnType<typeof useRegistry>;

export async function setOwner(
  registry: Registry,
  service: Service,
  agentId: string | null,
) {
  const { settings, change } = registry;
  if (settings.status !== "ready") throw Error("正在读取服务设置");
  const current = settings.values.servers.find((s) => s.id === service.id);
  if (!current || current.agentId !== service.agentId || current.boundAt !== service.boundAt)
    throw Error("服务绑定已更新，请重试");
  if (current.agentId && agentId && current.agentId !== agentId)
    throw Error("请先解除原绑定");
  if (
    agentId &&
    settings.values.servers.some(
      (s) => s.id !== service.id && s.agentId === agentId,
    )
  )
    throw Error("请先解除该 Agent 当前的 Channel 绑定");
  let boundAt: string | undefined;
  if (agentId) {
    const { error, boundAt: timestamp } = await registry.check({ id: service.id, agentId });
    boundAt = timestamp;
    if (error) throw Error(error);
  }
  const servers = settings.values.servers.map((s) => {
    if (s.id !== service.id) return s;
    const { boundAt: previous, ...config } = s;
    return { ...config, agentId, ...(boundAt && { boundAt }) };
  });
  return change.mutateAsync({
    servers,
    revision: settings.revision,
    refresh: agentId || service.agentId,
    loadTools: !!agentId,
  });
}
