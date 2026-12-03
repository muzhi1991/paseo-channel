import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
// Explicit file-level manifest per bundled service so local node_modules,
// nested credentials (e.g. src/.env), config.json, runtime archives, and
// unlisted artifacts can never be seeded into the host catalog.
export const SHIPPED_FILES = {
  discord: [
    "dist/server.mjs",
    "dist/THIRD-PARTY.txt",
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
    "dist/server.mjs",
    "dist/THIRD-PARTY.txt",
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
    "dist/server.mjs",
    "dist/THIRD-PARTY.txt",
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
    "dist/server.mjs",
    "dist/THIRD-PARTY.txt",
    "dist/history.mjs",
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
    ".mcp.json": ["01c15597e40a5999d7b1c15bd6f9656abc8a04d3a0956704a9dfd2df01b74960"],
    "server.ts": ["400387f4dd86ca1fea85a15a545ff8a486efaccffc7ee46c67b29f889904a515"],
    "package.json": [
      "bf13374bd7353d86084d25b12f386a6f4eba3de24579d6c4f1eff4b630a91cea",
      "b5cd8a48b242a1487fa0e81ecab71ec26f87caf6294d52b203c0a97d7fe75b39",
      "fa2ece9108aca2ae17e7b1909f468ee8f055e53a45882eb25108a3e394f17e46",
    ],
  },
  fakechat: {
    ".mcp.json": ["3917f449284d362f213a42e0d7ef3bb9a75db795b7909d6febdb1fd94d0df68e"],
    "server.ts": ["7e1748e0935ce85681067cab06a6f7ab0920821811c00802702cfbe4fe706708"],
    "package.json": [
      "bb4d492e30220ce05124b2bdb6179b5e04b8c1b926800093d5debfdfdfb4d6cb",
      "a9cce41bf0962e44518baa120edbbe5a505bf38c01fb37338bf4e61c0f9b910b",
      "e3e02600f8a2a35124a984070be5fb04303744fb77bb6cd2155434aac43bba02",
    ],
  },
  telegram: {
    ".mcp.json": ["0ee637b9a76aa35b3b9eb9a76b4b8fb036bc61651711e1af72badedde5e3c875"],
    "package.json": [
      "8029a9b4a0978f7aa846a37e1f20d0dea763ce059efb7aad4dc13ff875a1c208",
      "4ebcf7d3f871f0b88a2f5394af71b6571dabcb4d4f696e613d23be684eb19066",
      "5e8b32eab6f4e168524204955a9458158401bc1c369816076b1a8dc9f9727c72",
    ],
    "server.ts": [
      "d902d7195a527b579b889cfdbf251fc24fd224a68e319ac6b7c3b691515c3458",
    ],
  },
  wecom: {
    ".mcp.json": ["2eef4cc5c0be4f5943b219f0dc1af0adcbafe017467884b84e97baf6eceb0caa"],
    "package.json": [
      "8787c748a048d22cc1b68c0245e7b2428a5cda8e098211cfb5baa282e8ad0c81", "7d1e1dc392d33081ee3a2d8922dfeb7386dc5427ad0c8d9bfe14997f5f89427f"
    ],
  },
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

async function atomicReplaceFile(rootDir, bytes, destFile) {
  await mkdir(dirname(destFile), { recursive: true });
  const tmp = await mkdtemp(join(rootDir, ".upgrade-"));
  try {
    const staged = join(tmp, "file");
    await writeFile(staged, bytes);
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

export async function installServiceFiles({ targetRoot, names, readSource, includeExample = false }) {
  await mkdir(targetRoot, { recursive: true, mode: 0o700 });
  for (const name of names) {
    if (!Object.hasOwn(SHIPPED_FILES, name)) continue;
    let shippedFiles = SHIPPED_FILES[name];
    const dest = join(targetRoot, name);
    const existing = await lstat(dest).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });

    if (!existing && name === "fakechat" && !includeExample) continue;
    if (existing) {
      if (!existing.isDirectory()) continue;

      const priorMap = KNOWN_PRIOR_HASHES[name] ?? {};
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

      // An old source launcher may run operator-patched TypeScript. Preserve
      // that launcher during the transition until its owner adopts the bundle.
      const oldPackage = await readFileOrNull(join(dest, "package.json"));
      if (oldPackage) {
        const digest = sha256(oldPackage);
        if (digest !== recorded?.["package.json"] && !priorMap["package.json"]?.includes(digest) &&
            digest !== sha256(await readSource(name, "package.json"))) {
          shippedFiles = shippedFiles.filter(file => file !== ".mcp.json");
        }
      }
      const oldSources = oldPackage?.includes("bun --no-install server.ts");
      const oldBundle = oldPackage?.includes("bun --no-install dist/server.mjs") || oldPackage?.includes("bun dist/server.mjs");
      if (oldSources || oldBundle) {
        const inputs = oldSources ? shippedFiles.filter(file => file.endsWith(".ts")) : ["dist/server.mjs"];
        for (const rel of inputs) {
          const local = await readFileOrNull(join(dest, rel));
          if (!local) continue;
          const hash = sha256(local);
          if (hash === recorded?.[rel] || priorMap[rel]?.includes(hash)) continue;
          if (hash === sha256(await readSource(name, rel))) continue;
          shippedFiles = shippedFiles.filter(file => file !== "package.json" && file !== ".mcp.json");
          break;
        }
      }

      if (recorded) {
        // Hash-tracked upgrade: replace unmodified shipped files, add newly shipped files,
        // and preserve any operator-modified files untouched.
        const nextHashes = { ...recorded };
        for (const rel of shippedFiles) {
          const srcBytes = await readSource(name, rel);
          const srcHash = sha256(srcBytes);
          const destPath = join(dest, rel);
          const destBytes = await readFileOrNull(destPath);
          const recordedHash = recorded[rel];

          if (destBytes === null) {
            await atomicReplaceFile(targetRoot, srcBytes, destPath);
            nextHashes[rel] = srcHash;
          } else if (recordedHash && sha256(destBytes) === recordedHash) {
            if (srcHash !== recordedHash) {
              await atomicReplaceFile(targetRoot, srcBytes, destPath);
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
          const srcBytes = await readSource(name, rel);
          const srcHash = sha256(srcBytes);
          const destPath = join(dest, rel);
          const destBytes = await readFileOrNull(destPath);

          if (destBytes === null) {
            pendingMissing.push({ rel, srcBytes, destPath, srcHash });
            continue;
          }
          const destHash = sha256(destBytes);
          const knownPriors = priorMap[rel] ?? [];
          if (destHash === srcHash) {
            bootstrapped[rel] = srcHash;
            matchedKnownInstall = true;
          } else if (knownPriors.includes(destHash)) {
            await atomicReplaceFile(targetRoot, srcBytes, destPath);
            bootstrapped[rel] = srcHash;
            matchedKnownInstall = true;
          }
        }

        if (matchedKnownInstall) {
          for (const item of pendingMissing) {
            await atomicReplaceFile(targetRoot, item.srcBytes, item.destPath);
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
        const srcBytes = await readSource(name, rel);
        const destPath = join(stagedService, rel);
        await mkdir(dirname(destPath), { recursive: true });
        await writeFile(destPath, srcBytes);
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
