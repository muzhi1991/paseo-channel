// Settings are synchronized to Paseo clients. Keep their bearer credentials sealed
// to the service and URL; only the daemon has the key needed to use them.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

async function key(create: boolean, filename = "credential.key") {
  const dir = join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "plugin-data",
    "paseo-channel",
  );
  const path = join(dir, filename);
  try {
    return await readFile(path);
  } catch (err) {
    if (!create || (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID());
  await writeFile(tmp, randomBytes(32), { flag: "wx", mode: 0o600 });
  try {
    await link(tmp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    await unlink(tmp);
  }
  return readFile(path);
}

export async function sealToken(id: string, url: string, token: string) {
  const iv = randomBytes(12);
  let material = await key(true);
  // Keep a damaged primary file intact so restoring it from backup still works.
  const recovery = material.length !== 32;
  if (recovery) material = await key(true, "credential.recovery.key");
  const cipher = createCipheriv("aes-256-gcm", material, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([id, url])));
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return (
    (recovery ? "r1." : "") +
    Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")
  );
}
export async function readToken(id: string, url: string, sealed: string) {
  try {
    const recovery = sealed.startsWith("r1.");
    const data = Buffer.from(recovery ? sealed.slice(3) : sealed, "base64");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      await key(false, recovery ? "credential.recovery.key" : "credential.key"),
      data.subarray(0, 12),
    );
    cipher.setAuthTag(data.subarray(12, 28));
    cipher.setAAD(Buffer.from(JSON.stringify([id, url])));
    return (
      cipher.update(data.subarray(28), undefined, "utf8") + cipher.final("utf8")
    );
  } catch {
    throw Error("需要重新保存此服务的 Token");
  }
}
