import { useState } from "react";
import { Text, View } from "react-native";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { activate, status, type Service } from "../shared/channel";
import { Button } from "./controls";
import { AgentName, AgentPicker } from "./picker";
import { useRegistry } from "./registry";
import { ServiceForm } from "./service-form";
import { openAgentLink } from "./web";

type Dialog =
  | { kind: "edit"; service?: Service; revision: string }
  | { kind: "bind"; id: string };

export function ChannelSettings({ host, theme, layout, navigation }: PluginSurfaceProps) {
  const c = theme.colors,
    registry = useRegistry(),
    { settings } = registry;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const toast = useToast();
  const readStatus = useRpc(status),
    reconnect = useRpc(activate);
  const states = useQuery({
    queryKey: ["paseo-channel", host.id, "status"],
    queryFn: () => readStatus({}),
    refetchInterval: 5000,
  });
  const retry = useMutation({
    mutationFn: async (agentId: string) => {
      const result = await reconnect({ agentId, reconnect: true });
      await states.refetch();
      if (result.notice) toast.show(result.notice);
    },
  });
  if (settings.status !== "ready")
    return (
      <Text style={{ color: c.foreground, padding: 20 }}>
        {settings.status === "loading" ? "正在读取服务…" : settings.error}
      </Text>
    );
  const services = settings.values.servers;
  const selected =
    dialog?.kind === "bind"
      ? services.find((s) => s.id === dialog.id)
      : undefined;
  const done = (notice: string) => {
    setDialog(null);
    void states.refetch();
    if (notice) toast.show(notice);
  };
  const openAgent = async (agentId: string) => {
    try {
      if (navigation) {
        navigation.openAgent({ agentId, serverId: host.id });
      } else {
        await openAgentLink(host.id, agentId);
      }
    } catch {
      toast.show("无法打开 Agent 会话");
    }
  };
  return (
    <>
      <ScrollView
        style={{ flex: 1, backgroundColor: c.surface0 }}
        contentContainerStyle={{
          width: "100%",
          maxWidth: 820,
          padding: layout.compact ? 16 : 28,
          gap: 18,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <Text
            accessibilityRole="header"
            style={{ color: c.foreground, fontSize: 22, fontWeight: "700" }}
          >
            MCP 服务
          </Text>
          <Button
            c={c}
            primary
            title="添加服务"
            icon="Plus"
            onPress={() =>
              setDialog({ kind: "edit", revision: settings.revision })
            }
          />
        </View>
        {!services.length && (
          <Text style={{ paddingVertical: 14, color: c.foregroundMuted }}>
            添加一个支持 Channel 的 MCP
            服务，然后在会话输入框旁点「Channel」绑定。
          </Text>
        )}
        {services.map((s) => {
          const { agentId } = s;
          const live = agentId
            ? states.data?.find((v) => v.agentId === agentId)
            : undefined;
          const online = live?.state === "已连接";
          return (
            <View
              key={s.id}
              style={{
                borderTopColor: c.border,
                borderTopWidth: 1,
                paddingTop: 16,
                gap: 12,
              }}
            >
              <View
                style={{ flexDirection: "row", alignItems: "center", gap: 12 }}
              >
                <View
                  style={{
                    width: 38,
                    height: 38,
                    borderRadius: 9,
                    backgroundColor: c.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon
                    name={s.target.type === "http" ? "Globe" : "Terminal"}
                    color={c.foreground}
                    size={19}
                  />
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text
                    style={{
                      color: c.foreground,
                      fontSize: 17,
                      fontWeight: "600",
                    }}
                  >
                    {s.label}
                  </Text>
                  <Text
                    selectable
                    style={{ color: c.foregroundMuted, fontSize: 13 }}
                  >
                    {s.target.type === "http"
                      ? s.target.url
                      : s.target.type === "stdio"
                      ? "本地 · stdio"
                      : s.target.reason}
                  </Text>
                </View>
                <Button
                  c={c}
                  title="查看配置"
                  icon="Pencil"
                  onPress={() =>
                    setDialog({
                      kind: "edit",
                      service: s,
                      revision: settings.revision,
                    })
                  }
                />
              </View>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 4,
                    backgroundColor: online
                      ? c.statusSuccess
                      : s.agentId
                      ? c.statusWarning
                      : c.foregroundMuted,
                  }}
                />
                <Text style={{ color: c.foregroundMuted }}>
                  {s.agentId ? live?.state ?? "待连接" : "未绑定"}
                </Text>
                {!!s.agentId && <AgentName id={s.agentId} c={c} />}
                {!!live?.pending && (
                  <Text style={{ color: c.foregroundMuted }}>
                    待投递 {live.pending}
                  </Text>
                )}
              </View>
              {!!live?.notice && (
                <Text style={{ color: c.foregroundMuted }}>{live.notice}</Text>
              )}
              <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                {agentId && (
                  <Button
                    c={c}
                    title="打开 Agent"
                    icon="ArrowUpRight"
                    onPress={() => void openAgent(agentId)}
                  />
                )}
                <Button
                  c={c}
                  disabled={!s.agentId && s.target.type === "unavailable"}
                  title={s.agentId ? "管理绑定" : "绑定 Agent"}
                  icon="Link2"
                  onPress={() => setDialog({ kind: "bind", id: s.id })}
                />
                {agentId && (
                  <Button
                    c={c}
                    title="重新连接"
                    disabled={retry.isPending}
                    onPress={() => retry.mutate(agentId)}
                  />
                )}
              </View>
            </View>
          );
        })}
        {(retry.error || states.error) && (
          <Text style={{ color: c.statusDanger }}>
            {retry.error?.message || states.error?.message}
          </Text>
        )}
      </ScrollView>
      {dialog && (
        <Modal
          open
          title={
            dialog.kind === "edit"
              ? dialog.service
                ? "服务配置"
                : "添加 MCP 服务"
              : selected?.label ?? "绑定 Agent"
          }
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        >
          <Modal.Content>
            {dialog.kind === "edit" ? (
              <ServiceForm
                hostId={host.id}
                c={c}
                service={dialog.service}
                registry={registry}
                revision={dialog.revision}
                done={done}
              />
            ) : selected ? (
              <AgentPicker
                c={c}
                hostId={host.id}
                registry={registry}
                service={selected}
                done={done}
              />
            ) : (
              <Text style={{ color: c.foreground }}>服务已移除</Text>
            )}
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
