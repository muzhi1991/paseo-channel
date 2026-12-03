// A server settings handle can only read and subscribe. Keep the last archive time
// on the host so a disconnected app or a stale settings write cannot restore an owner.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Service } from "../shared/channel.ts";

function marker(id: string) {
  return join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "plugin-data", "paseo-channel", "released",
    createHash("sha256").update(id).digest("hex"),
  );
}

function lastArchive(id: string) {
  try {
    return readFileSync(marker(id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export function recordArchive(id: string, archivedAt: string) {
  const timestamp = new Date(archivedAt).toISOString();
  if (lastArchive(id) >= timestamp) return;
  const path = marker(id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  writeFileSync(temp, timestamp, { mode: 0o600 });
  renameSync(temp, path);
}

export function withoutArchivedBindings(values: { servers: Service[] }) {
  let released = false;
  const servers = values.servers.map(service => {
    if (!service.agentId) return service;
    const archivedAt = lastArchive(service.agentId);
    if (!archivedAt || (service.boundAt && service.boundAt > archivedAt)) return service;
    released = true;
    const { boundAt, ...rest } = service;
    return { ...rest, agentId: null };
  });
  return released ? { servers, released: true as const } : { servers };
}
