import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installServiceFiles } from "../server/seed-services.mjs";
export { SHIPPED_FILES } from "../server/seed-services.mjs";

export async function seedServices({
  sourceDir = fileURLToPath(new URL("../services/", import.meta.url)),
  targetRoot = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "paseo-channel", "services"),
  includeExample = false,
} = {}) {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  return installServiceFiles({
    targetRoot, includeExample, names: entries.filter(e => e.isDirectory()).map(e => e.name),
    readSource: (name, file) => readFile(join(sourceDir, name, file)),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await seedServices({ includeExample: process.argv.includes("--example") });
