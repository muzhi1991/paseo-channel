import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultSource = fileURLToPath(new URL("../services/", import.meta.url));
const defaultRoot = () =>
  join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "plugin-data",
    "paseo-channel",
    "services",
  );

// Explicit file-level manifest per bundled service so local node_modules,
// nested credentials (e.g. src/.env), config.json, runtime archives, and
// unlisted artifacts can never be seeded into the host catalog.
export const SHIPPED_FILES = {
  discord: [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    ".npmrc",
    "ACCESS.md",
    "LICENSE",
    "README.md",
    "bun.lock",
    "package.json",
    "server.ts",
    "skills/access/SKILL.md",
    "skills/configure/SKILL.md",
  ],
  fakechat: [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    ".npmrc",
    "LICENSE",
    "README.md",
    "bun.lock",
    "package.json",
    "server.ts",
  ],
  telegram: [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    ".npmrc",
    "ACCESS.md",
    "LICENSE",
    "README.md",
    "bun.lock",
    "package.json",
    "polling-lock.ts",
    "server.ts",
    "skills/access/SKILL.md",
    "skills/configure/SKILL.md",
  ],
  wecom: [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    ".npmrc",
    "LICENSE",
    "README.md",
    "bun.lock",
    "package.json",
    "server.ts",
    "src/cli.ts",
    "src/config.ts",
    "src/db.ts",
    "src/lock.ts",
    "src/mcp-session.ts",
    "src/media.ts",
    "src/normalize.ts",
    "src/transport-http.ts",
    "src/transport-stdio.ts",
    "src/wecom-client.ts",
  ],
};

const SEED_HASHES_FILE = ".seed-hashes.json";

// Known prior release file hashes used to safely upgrade pre-hash installations
// and bootstrap .seed-hashes.json without clobbering operator edits.
export const KNOWN_PRIOR_HASHES = {
  discord: {
    "package.json": [
      "fa2ece9108aca2ae17e7b1909f468ee8f055e53a45882eb25108a3e394f17e46",
    ],
  },
  fakechat: {
    "package.json": [
      "e3e02600f8a2a35124a984070be5fb04303744fb77bb6cd2155434aac43bba02",
    ],
  },
  telegram: {
    "package.json": [
      "5e8b32eab6f4e168524204955a9458158401bc1c369816076b1a8dc9f9727c72",
    ],
    "server.ts": [
      "d902d7195a527b579b889cfdbf251fc24fd224a68e319ac6b7c3b691515c3458",
    ],
  },
  wecom: {},
};

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readFileOrNull(filePath) {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function atomicReplaceFile(rootDir, srcFile, destFile) {
  await mkdir(dirname(destFile), { recursive: true });
  const tmp = await mkdtemp(join(rootDir, ".upgrade-"));
  try {
    const staged = join(tmp, "file");
    await cp(srcFile, staged);
    await rename(staged, destFile);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function atomicWriteJson(rootDir, destFile, value) {
  const tmp = await mkdtemp(join(rootDir, ".upgrade-"));
  try {
    const staged = join(tmp, "manifest.json");
    await writeFile(staged, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(staged, destFile);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function seedServices({
  sourceDir = defaultSource,
  targetRoot = defaultRoot(),
} = {}) {
  await mkdir(targetRoot, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!Object.hasOwn(SHIPPED_FILES, entry.name)) continue;

    const serviceSource = join(sourceDir, entry.name);
    const shippedFiles = SHIPPED_FILES[entry.name];
    const dest = join(targetRoot, entry.name);
    const existing = await lstat(dest).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });

    if (existing) {
      if (!existing.isDirectory()) continue;

      const priorMap = KNOWN_PRIOR_HASHES[entry.name] ?? {};
      const hashFile = join(dest, SEED_HASHES_FILE);
      const rawHashBytes = await readFileOrNull(hashFile);

      let recorded = null;
      if (rawHashBytes) {
        try {
          const parsed = JSON.parse(rawHashBytes.toString("utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            recorded = parsed;
          }
        } catch {
          recorded = null;
        }
      }

      if (recorded) {
        // Hash-tracked upgrade: replace unmodified shipped files, add newly shipped files,
        // and preserve any operator-modified files untouched.
        const nextHashes = { ...recorded };
        for (const rel of shippedFiles) {
          const srcPath = join(serviceSource, rel);
          const srcBytes = await readFileOrNull(srcPath);
          if (!srcBytes) continue;
          const srcHash = sha256(srcBytes);
          const destPath = join(dest, rel);
          const destBytes = await readFileOrNull(destPath);
          const recordedHash = recorded[rel];

          if (destBytes === null) {
            await atomicReplaceFile(targetRoot, srcPath, destPath);
            nextHashes[rel] = srcHash;
          } else if (recordedHash && sha256(destBytes) === recordedHash) {
            if (srcHash !== recordedHash) {
              await atomicReplaceFile(targetRoot, srcPath, destPath);
            }
            nextHashes[rel] = srcHash;
          }
        }
        await atomicWriteJson(targetRoot, hashFile, nextHashes);
      } else {
        // Bootstrap pre-hash installations: upgrade files matching known prior release hashes,
        // add companion files for recognized bundled installs, preserve operator edits,
        // and persist .seed-hashes.json so all subsequent releases upgrade cleanly.
        const bootstrapped = {};
        let matchedKnownInstall = false;
        const pendingMissing = [];

        for (const rel of shippedFiles) {
          const srcPath = join(serviceSource, rel);
          const srcBytes = await readFileOrNull(srcPath);
          if (!srcBytes) continue;
          const srcHash = sha256(srcBytes);
          const destPath = join(dest, rel);
          const destBytes = await readFileOrNull(destPath);

          if (destBytes === null) {
            pendingMissing.push({ rel, srcPath, destPath, srcHash });
            continue;
          }
          const destHash = sha256(destBytes);
          const knownPriors = priorMap[rel] ?? [];
          if (destHash === srcHash) {
            bootstrapped[rel] = srcHash;
            matchedKnownInstall = true;
          } else if (knownPriors.includes(destHash)) {
            await atomicReplaceFile(targetRoot, srcPath, destPath);
            bootstrapped[rel] = srcHash;
            matchedKnownInstall = true;
          }
        }

        if (matchedKnownInstall) {
          for (const item of pendingMissing) {
            await atomicReplaceFile(targetRoot, item.srcPath, item.destPath);
            bootstrapped[item.rel] = item.srcHash;
          }
          await atomicWriteJson(targetRoot, hashFile, bootstrapped);
        }
      }
      continue;
    }

    const tmp = await mkdtemp(join(targetRoot, ".seed-"));
    try {
      const stagedService = join(tmp, "service");
      await mkdir(stagedService, { recursive: true });
      const hashes = {};
      for (const rel of shippedFiles) {
        const srcPath = join(serviceSource, rel);
        const srcBytes = await readFileOrNull(srcPath);
        if (!srcBytes) continue;
        const destPath = join(stagedService, rel);
        await mkdir(dirname(destPath), { recursive: true });
        await cp(srcPath, destPath);
        hashes[rel] = sha256(srcBytes);
      }
      await writeFile(
        join(stagedService, SEED_HASHES_FILE),
        `${JSON.stringify(hashes, null, 2)}\n`,
        "utf8",
      );
      await rename(stagedService, dest);
    } catch (e) {
      if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await seedServices();
}
