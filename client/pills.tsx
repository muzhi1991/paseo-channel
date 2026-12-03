import type {
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { settingsRpc } from "@getpaseo/plugin";
import { availability, channels } from "../shared/channel";
import { ChannelPopover } from "./picker";

// A composer pill is scoped to a concrete (workspace, agent) pair on this host.
export function registerPills(client: PluginClientContext) {
  const lifetime = new AbortController();
  const pills = new Map<
    string,
    { workspace: string; button: PluginButtonRegistration }
  >();
  function remove(id: string) {
    pills.get(id)?.button.remove();
    pills.delete(id);
  }
  type Agent = {
    id: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
    background?: boolean;
  };
  const known = new Map<string, Agent>();
  let free = false,
    owners = new Set<string>();
  function show(agent: Agent) {
    if (lifetime.signal.aborted) return;
    if (!agent.workspaceId || agent.archivedAt || agent.background) {
      known.delete(agent.id);
      remove(agent.id);
      return;
    }
    known.set(agent.id, agent);
    if (!free && !owners.has(agent.id)) {
      remove(agent.id);
      return;
    }
    if (pills.get(agent.id)?.workspace === agent.workspaceId) return;
    remove(agent.id);
    const button = client.addComposerPill({
      id: "channel-binding",
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      button: {
        icon: "Cable",
        label: "Channel",
        title: "绑定 Channel",
        behavior: {
          kind: "popover",
          Content: (props) => (
            <ChannelPopover
              props={props}
              manage={() => client.openSettings("connections")}
            />
          ),
        },
      },
    });
    pills.set(agent.id, { workspace: agent.workspaceId, button });
  }
  let retryAvailability: ReturnType<typeof setTimeout> | undefined;
  const channelSettings = settingsRpc(channels.id);
  async function saveRelease(revision: string) {
    const latest = await client.rpc(channelSettings.read, {});
    if (lifetime.signal.aborted || latest.status !== "ready" || latest.revision !== revision) return;
    // The host removed the archived owner on read. CAS preserves concurrent edits.
    const values = channels.schema.parse(latest.values);
    await client.rpc(channelSettings.write, { revision, values });
  }
  function watchAvailability() {
    if (lifetime.signal.aborted) return;
    const sub = client.subscribe(
      availability,
      {},
      (e) => {
        if (e.releaseRevision) void saveRelease(e.releaseRevision).catch(() => {});
        free = e.free;
        owners = new Set(e.owners);
        for (const agent of known.values()) show(agent);
      },
      {
        signal: lifetime.signal,
        onClosed: () => {
          free = false;
          owners.clear();
          for (const id of pills.keys()) remove(id);
          if (!lifetime.signal.aborted)
            retryAvailability = setTimeout(watchAvailability, 1500);
        },
      },
    );
    void sub.ready.catch(() => {});
  }
  watchAvailability();
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function retryObservation() {
    generation++;
    if (lifetime.signal.aborted || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      void observe();
    }, 3000);
  }
  async function observe() {
    try {
      const { subscription } = await client.paseo.agents.list({
        subscribe: {},
        page: { limit: 200 },
        signal: lifetime.signal,
      });
      subscription.subscribe({
        snapshot(first) {
          const epoch = ++generation;
          known.clear();
          for (const id of pills.keys()) remove(id);
          for (const { agent } of first.entries) show(agent);
          void (async () => {
            let cursor = first.pageInfo.nextCursor;
            while (cursor && epoch === generation && !lifetime.signal.aborted) {
              const page = await client.paseo.agents.list({
                page: { limit: 200, cursor },
                signal: lifetime.signal,
              });
              if (epoch !== generation || lifetime.signal.aborted) return;
              for (const { agent } of page.entries) show(agent);
              cursor = page.pageInfo.nextCursor;
            }
          })().catch(() => {});
        },
        error: retryObservation,
        update(message) {
          if (message.type !== "agent_update") return;
          const event = message.payload;
          if (event.kind === "remove") {
            known.delete(event.agentId);
            remove(event.agentId);
          } else show(event.agent);
        },
      });
    } catch {
      retryObservation();
    }
  }
  void observe();
  return () => {
    lifetime.abort();
    if (retryAvailability !== undefined) clearTimeout(retryAvailability);
    known.clear();
    if (retry !== undefined) clearTimeout(retry);
    for (const id of pills.keys()) remove(id);
  };
}
