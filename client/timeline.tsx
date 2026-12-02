import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { parseChannelMessage } from "./channel-message";

const kind = "channel-message";
const schema = z.object({
  source: z.string(),
  content: z.string(),
  meta: z.record(z.string(), z.string()),
});

function ChannelMessage({
  item,
  theme,
}: PluginTimelineItemProps<z.infer<typeof schema>>) {
  const [expanded, setExpanded] = useState(false);
  const { source, content, meta } = item.data;
  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;
  const sender = meta.user || meta.sender_name || meta.sender;
  const channel =
    source === "telegram"
      ? "Telegram"
      : source === "wecom"
      ? "WeCom"
      : source;
  const byline =
    source === "telegram" && meta.user
      ? "@" + meta.user.replace(/^@/, "")
      : sender;
  const details = Object.entries(meta);
  return (
    <View style={{ gap: 6, paddingVertical: 6 }}>
      <Text style={{ color, fontWeight: "600" }}>
        {[channel, byline].filter(Boolean).join(" · ")}
      </Text>
      <Text selectable style={{ color }}>
        {content}
      </Text>
      {details.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
          style={{ alignSelf: "flex-start", paddingVertical: 4 }}
        >
          <Text style={{ color: muted }}>
            {expanded ? "收起详情" : "查看详情"}
          </Text>
        </Pressable>
      )}
      {expanded &&
        details.map(([key, value]) => (
          <Text key={key} selectable style={{ color: muted }}>
            {key}　{value}
          </Text>
        ))}
    </View>
  );
}

export function registerChannelTimeline(client: PluginClientContext) {
  const removeRenderer = client.addTimelineRenderer({
    kind,
    version: 1,
    schema,
    Component: ChannelMessage,
  });
  const removeTransformer = client.addTimelineTransformer({
    id: "channel-message",
    query: { itemType: "user_message" },
    transform({ item }) {
      const data = parseChannelMessage(item.text);
      if (data) return { items: [{ type: "plugin", kind, version: 1, data }] };
    },
  });
  return () => {
    removeTransformer();
    removeRenderer();
  };
}
