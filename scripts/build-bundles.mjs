// Maintainer build. Paseo installations use the checked-in output.
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { gzipSync } from "fflate";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { SHIPPED_FILES } from "./seed-services.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => readFile(file, "utf8");
const scratch = await mkdtemp(path.join(tmpdir(), "paseo-channel-build-"));

// Retain the copyright notices for the packages actually included in each bundle.
async function licenses(directory, inputs, output) {
  const packages = new Set();
  for (const input of inputs) {
    const match = path.resolve(directory, input).match(/^(.*[/\\]node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+)/);
    if (match) packages.add(match[1]);
  }
  const notices = [];
  for (const pkg of packages) {
    const manifest = JSON.parse(await read(path.join(pkg, "package.json")));
    const files = (await readdir(pkg)).filter(name => /^(licen[sc]e|copying|notice)([.-].*)?$/i.test(name)).sort();
    const contents = await Promise.all(files.map(name => read(path.join(pkg, name))));
    if (!contents.length) {
      // Some locked npm tarballs omit a LICENSE file. Preserve the upstream
      // notice or the license section included with the package.
      const fallback = {
        "@sapphire/async-queue": "sapphire-MIT.txt",
        "@sapphire/snowflake": "sapphire-MIT.txt",
        "tr46": "tr46-MIT.txt",
        "@wecom/aibot-node-sdk": "MIT.txt",
      }[manifest.name];
      if (fallback && manifest.license === "MIT") {
        contents.push(manifest.repository.url, await read(path.join(root, "scripts/licenses", fallback)));
      } else {
        const readme = await read(path.join(pkg, "README.md"));
        const license = readme.match(/\(The MIT License\)[\s\S]+?IN THE SOFTWARE\./i);
        if (!license) throw Error("Missing license file for " + manifest.name);
        contents.push(license[0]);
      }
    }
    notices.push([manifest.name + "@" + manifest.version, ...contents.map(s => s.trim())].join("\n\n"));
  }
  await writeFile(output, [...new Set(notices)].sort().join("\n\n-----\n\n") + "\n");
}

try {
  for (const [name, files] of Object.entries(SHIPPED_FILES)) {
    const source = path.join(root, "services", name);
    const dist = path.join(source, "dist");
    const cwd = path.join(scratch, name);
    await mkdir(cwd, { recursive: true });
    // Build outside the checkout so an optional import cannot pick up a developer's
    // root node_modules, .env or untracked service files.
    for (const file of files.filter(file => !file.startsWith("dist/"))) {
      await cp(path.join(source, file), path.join(cwd, file), { recursive: true });
    }
    const bun = args => execFileSync("bun", args, { cwd, stdio: "inherit" });
    bun(["install", "--frozen-lockfile", "--ignore-scripts"]);
    const entries = [["server.ts", "server.mjs"]];
    if (name === "wecom") entries.push(["src/cli.ts", "history.mjs"]);
    const inputs = new Set();
    await mkdir(dist, { recursive: true });
    for (const [entry, output] of entries) {
      const result = await build({
        absWorkingDir: cwd, entryPoints: [entry], outfile: path.join(dist, output),
        bundle: true, minify: true, metafile: true, format: "esm",
        platform: "node", target: "node22",
        alias: { "bun:sqlite": path.join(root, "scripts/node-sqlite.mjs") },
        banner: { js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);" },
      });
      for (const input of Object.keys(result.metafile.inputs)) inputs.add(input);
    }
    await licenses(cwd, inputs, path.join(dist, "THIRD-PARTY.txt"));
  }

  const templates = {};
  for (const [name, files] of Object.entries(SHIPPED_FILES)) {
    templates[name] = {};
    for (const file of files) templates[name][file] = await read(path.join(root, "services", name, file));
  }
  // Pin the encoder and timestamp so CI and maintainers produce identical bytes.
  const payload = Buffer.from(gzipSync(Buffer.from(JSON.stringify(templates)), { level: 9, mtime: 0 })).toString("base64");
  for (const side of ["client", "server"]) {
    const server = side === "server";
    const dist = path.join(root, side, "dist");
    await mkdir(dist, { recursive: true });
    const result = await build({
      absWorkingDir: root,
      entryPoints: [side + "/contribute." + (server ? "ts" : "tsx")],
      outfile: path.join(dist, "plugin.mjs"),
      bundle: true, minify: true, metafile: true, format: "esm",
      define: server ? { __CHANNEL_TEMPLATES__: JSON.stringify(payload) } : {},
      platform: server ? "node" : "browser", target: server ? "node22" : "es2022",
      jsx: "automatic",
      external: ["@getpaseo/plugin", "react", "react-native", "@tanstack/react-query"],
      // The host provides the exact 'zod' entry, but MCP also imports versioned subpaths.
      plugins: [{ name: "host-zod", setup(b) {
        b.onResolve({ filter: /^zod$/ }, () => ({ path: "zod", external: true }));
      } }],
    });
    if (server) await licenses(root, Object.keys(result.metafile.inputs), path.join(dist, "THIRD-PARTY.txt"));
  }

} finally {
  await rm(scratch, { recursive: true, force: true });
}
