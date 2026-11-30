import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ChannelSettings } from "./client/settings";

import { registerPills } from "./client/pills";
import { registerChannelTimeline } from "./client/timeline";

export default function contribute(client: PluginClientContext) {
  const removePills = registerPills(client);
  const removeTimeline = registerChannelTimeline(client);
  const removeSettings = client.addSettingsScreen({
    id: "connections",
    title: "Channel 连接",
    icon: "Radio",
    Component: (props) => <ChannelSettings key={props.host.id} {...props} />,
  });
  return () => {
    removePills();
    removeSettings();
    removeTimeline();
  };
}
