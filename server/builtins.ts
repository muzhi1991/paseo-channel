import { gunzipSync } from "node:zlib";
import { installServiceFiles } from "./seed-services.mjs";

declare const __CHANNEL_TEMPLATES__: string;
let pending: Promise<void> | undefined;

// The release contains the catalog. A directory checkout used in source tests
// can seed an explicit fixture instead. No host shell or package manager is used.
export function ensureBuiltins(targetRoot: string) {
  if (typeof __CHANNEL_TEMPLATES__ === "undefined") return;
  pending ??= Promise.resolve().then(() => {
    const files: Record<string, Record<string, string>> =
      JSON.parse(gunzipSync(Buffer.from(__CHANNEL_TEMPLATES__, "base64")).toString());
    return installServiceFiles({
      targetRoot, names: Object.keys(files),
      readSource: (name, file) => Buffer.from(files[name][file]),
    });
  }).catch(error => { pending = undefined; throw error; });
  return pending;
}
