import { Linking, Platform } from "react-native";

declare const window: { location: { assign(path: string): void } };

export async function openAgentLink(hostId: string, agentId: string) {
  const route = `/h/${encodeURIComponent(hostId)}/agent/${encodeURIComponent(agentId)}`;
  if (Platform.OS === "web") {
    // The browser and Electron both serve the Agent route from the current app origin.
    window.location.assign(route);
    return;
  }
  await Linking.openURL(`paseo:/${route}`);
}
