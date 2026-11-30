import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  useAgent,
  usePaseo,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { Button, Field, type Colors } from "./controls";
import { useRegistry, setOwner, type Registry } from "./registry";
import type { Service } from "../shared/channel";

export function AgentName({ id, c }: { id: string; c: Colors }) {
  const label = useAgent(id, (a) => a.title || a.cwd);
  return <Text style={{ color: c.foreground }}>{label || id}</Text>;
}

function Choice({
  c,
  title,
  hint,
  disabled,
  select,
}: {
  c: Colors;
  title: string;
  hint?: string;
  disabled?: boolean;
  select: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled}
      onPress={select}
      style={({ pressed }) => ({
        paddingVertical: 10,
        paddingHorizontal: 6,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        borderBottomColor: c.border,
        borderBottomWidth: 1,
        backgroundColor: pressed ? c.surface1 : undefined,
      })}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <Text
          style={{
            color: disabled ? c.foregroundMuted : c.foreground,
            fontWeight: "600",
          }}
        >
          {title}
        </Text>
        {hint && (
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{hint}</Text>
        )}
      </View>
      {!disabled && (
        <Icon name="ChevronRight" size={15} color={c.foregroundMuted} />
      )}
    </Pressable>
  );
}

export function ChannelPopover({
  props,
  manage,
}: {
  props: PluginButtonContentProps;
  manage: () => void;
}) {
  const registry = useRegistry(),
    c = props.theme.colors;
  const agentId = props.context === "agent" ? props.agentId : "";
  const { settings } = registry;
  const [notice, setNotice] = useState("");
  const operation = useMutation({
    mutationFn: async ({ s, id }: { s: Service; id: string | null }) => {
      const msg = await setOwner(registry, s, id);
      if (msg) setNotice(msg);
      else props.close();
    },
  });
  const servers = settings.status === "ready" ? settings.values.servers : [];
  const bound = servers.find((s) => s.agentId === agentId);
  return (
    <ScrollView
      style={{ maxHeight: 420 }}
      contentContainerStyle={{ padding: 14, gap: 10, minWidth: 230 }}
    >
      <Text style={{ color: c.foreground, fontSize: 17, fontWeight: "700" }}>
        会话 Channel
      </Text>
      {settings.status !== "ready" ? (
        <Text style={{ color: c.foregroundMuted }}>
          {settings.status === "loading" ? "正在读取…" : settings.error}
        </Text>
      ) : bound ? (
        <>
          <Text style={{ color: c.foreground }}>已绑定 {bound.label}</Text>
          <Button
            c={c}
            title="解除绑定"
            disabled={operation.isPending}
            onPress={() => operation.mutate({ s: bound, id: null })}
          />
        </>
      ) : servers.length ? (
        servers.map((s) => (
          <Choice
            key={s.id}
            c={c}
            title={s.label}
            hint={
              s.agentId
                ? "已绑定其他会话"
                : s.target.type === "http"
                  ? s.target.url
                  : s.target.type === "stdio"
                    ? "本地 · stdio"
                    : "待配置"
            }
            disabled={
              !!s.agentId ||
              s.target.type === "unavailable" ||
              operation.isPending
            }
            select={() => operation.mutate({ s, id: agentId })}
          />
        ))
      ) : (
        <Text style={{ color: c.foregroundMuted }}>
          还没有可绑定的 MCP 服务。
        </Text>
      )}
      {!!(operation.error || notice) && (
        <Text
          style={{
            color: operation.error ? c.statusDanger : c.foregroundMuted,
          }}
        >
          {operation.error?.message || notice}
        </Text>
      )}
      <Button
        c={c}
        title="管理 MCP 服务"
        icon="Settings2"
        onPress={() => {
          props.close();
          manage();
        }}
      />
    </ScrollView>
  );
}

export function AgentPicker({
  service,
  registry,
  hostId,
  c,
  done,
}: {
  service: Service;
  registry: Registry;
  hostId: string;
  c: Colors;
  done: (notice: string) => void;
}) {
  const paseo = usePaseo(),
    [search, setSearch] = useState("");
  const agents = useQuery({
    queryKey: ["paseo-channel", hostId, "agents"],
    queryFn: async () => {
      const rows: { id: string; label: string }[] = [];
      let cursor: string | undefined;
      do {
        const page = await paseo.agents.list({ page: { limit: 200, cursor } });
        for (const { agent } of page.entries)
          if (!agent.archivedAt && !agent.background)
            rows.push({ id: agent.id, label: agent.title || agent.cwd });
        cursor = page.pageInfo.nextCursor ?? undefined;
      } while (cursor);
      return rows;
    },
  });
  const op = useMutation({
    mutationFn: async (id: string | null) =>
      done(await setOwner(registry, service, id)),
  });
  const used = new Set(
    registry.settings.status === "ready"
      ? registry.settings.values.servers.map((s) => s.agentId)
      : [],
  );
  const filtered = agents.data?.filter((a) =>
    (a.label + a.id).toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <View style={{ gap: 12 }}>
      {service.agentId ? (
        <>
          <AgentName id={service.agentId} c={c} />
          <Button
            c={c}
            title="解除绑定"
            disabled={op.isPending}
            onPress={() => op.mutate(null)}
          />
        </>
      ) : (
        <>
          <Field
            c={c}
            label="查找 Agent"
            value={search}
            onChangeText={setSearch}
            placeholder="输入会话名称"
          />
          {agents.isLoading && (
            <Text style={{ color: c.foregroundMuted }}>正在读取会话…</Text>
          )}
          {filtered?.length === 0 && (
            <Text style={{ color: c.foregroundMuted }}>没有匹配的会话</Text>
          )}
          {filtered?.map((a) => (
            <Choice
              key={a.id}
              c={c}
              title={a.label}
              hint={used.has(a.id) ? "已绑定其他服务" : a.id.slice(0, 8)}
              disabled={used.has(a.id) || op.isPending}
              select={() => op.mutate(a.id)}
            />
          ))}
        </>
      )}
      {(op.error || agents.error) && (
        <Text style={{ color: c.statusDanger }}>
          {op.error?.message || agents.error?.message}
        </Text>
      )}
    </View>
  );
}
