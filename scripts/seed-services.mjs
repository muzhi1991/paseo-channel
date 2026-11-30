import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  lstat,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const source = fileURLToPath(new URL("../services/", import.meta.url));
const root = join(
  process.env.PASEO_HOME || join(homedir(), ".paseo"),
  "plugin-data",
  "paseo-channel",
  "services",
);
// Only upgrade manifests matching the previously shipped, unedited templates.
const previousManifests = {
  discord: "fa2ece9108aca2ae17e7b1909f468ee8f055e53a45882eb25108a3e394f17e46",
  fakechat: "e3e02600f8a2a35124a984070be5fb04303744fb77bb6cd2155434aac43bba02",
  telegram: "5e8b32eab6f4e168524204955a9458158401bc1c369816076b1a8dc9f9727c72",
};

await mkdir(root, { recursive: true, mode: 0o700 });
for (const entry of await readdir(source, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const dest = join(root, entry.name);
  const existing = await lstat(dest).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing) {
    if (!existing.isDirectory()) continue;
    const manifest = join(dest, "package.json");
    const bytes = await readFile(manifest).catch(() => null);
    if (bytes && createHash("sha256").update(bytes).digest("hex") === previousManifests[entry.name]) {
      const tmp = await mkdtemp(join(root, ".upgrade-"));
      try {
        await cp(join(source, entry.name, "package.json"), join(tmp, "package.json"));
        await rename(join(tmp, "package.json"), manifest);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }
    // Upgrade the previously bundled poller, preserving user-edited service scripts.
    if (entry.name === "telegram") {
      const script = join(dest, "server.ts");
      const previous = await readFile(script).catch(() => null);
      if (
        previous &&
        createHash("sha256").update(previous).digest("hex") ===
          "d902d7195a527b579b889cfdbf251fc24fd224a68e319ac6b7c3b691515c3458"
      ) {
        const tmp = await mkdtemp(join(root, ".upgrade-"));
        try {
          for (const file of ["polling-lock.ts", "server.ts"]) {
            await cp(join(source, entry.name, file), join(tmp, file));
            await rename(join(tmp, file), join(dest, file));
          }
        } finally {
          await rm(tmp, { recursive: true, force: true });
        }
      }
    }
    continue;
  }
  const tmp = await mkdtemp(join(root, ".seed-"));
  try {
    await cp(join(source, entry.name), join(tmp, "service"), {
      recursive: true,
    });
    await rename(join(tmp, "service"), dest);
  } catch (e) {
    if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
