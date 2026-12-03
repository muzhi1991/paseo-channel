# Publish from GitHub

Paseo accepts a public GitHub repository as the source of a registry listing. This project uses that route. The npm package is marked private to avoid an accidental npm publication. [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing)

### Prepare the revision

1. Use Node 22+, npm and Bun 1.3.11. From a clean checkout run `npm ci --ignore-scripts`. After editing a channel in `services/<name>/`, update its Bun lockfile alongside any dependency change. The source of the host plugin lives in `client/contribute.tsx`, `server/contribute.ts` and their imports.
2. Run `npm run build` at the repository root. It builds the plugin, four services and the WeCom history CLI from locked dependencies, and regenerates their license notices. Commit source, lockfiles and the matching `dist/` files together. When a service gains a source file, add it to `SHIPPED_FILES` in `server/seed-services.mjs`. The build uses that list to assemble an isolated source tree. Run `npm run typecheck`, `npm test` and `npm run test:wecom`. The **Release bundles** workflow rebuilds on pushes and PRs, detects modified and untracked build output, and exercises the installed templates without service dependencies.
3. Push the intended revision to your public GitHub repository. Record its full commit SHA. On a test host, replace `OWNER` and `COMMIT_SHA` below, install that revision, and confirm the Fakechat send/reply example in the README.

   ```sh
   paseo plugin install git:OWNER/paseo-channel --ref COMMIT_SHA
   paseo plugin ls paseo-channel
   ```

Paseo loads the prebuilt plugin directly. At first use the server expands its embedded service catalog locally. It uses the active Node executable for bundled launchers (including the desktop Electron helper); no install-time command runs. Keep the Node SQLite adapter in `scripts/node-sqlite.mjs` in sync with the vendored services when updating dependencies. New installations show WeCom, Telegram and Discord. To test Fakechat in a developer checkout, run `PASEO_HOME=/path/to/test-host node scripts/seed-services.mjs --example`. Existing Fakechat installations continue to receive updates. The seeder preserves local edits. Restart a separately operated HTTP daemon to pick up a new version.

[中文维护流程](publishing.zh-CN.md)

### Submit the listing

Open the official [submission form](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml). Suggested fields:

| Field | Value |
| --- | --- |
| Title | Paseo Channel |
| Source | Public GitHub repository URL and the commit SHA tested above |
| Primary category | Orchestration |
| Listing | English and Simplified Chinese overviews in the repository root |
| Icon | `assets/icon.png` (512 × 512). The editable artwork is in `assets/icon.svg`. |
| Screenshots | The agent receiving a Fakechat message is the listing thumbnail. The gallery also shows the binding menu and the HTTP and stdio setup forms. The manifest references all four images under `assets/`. |

The registry opens a review PR and pins the accepted revision. A direct Git install works once the repository is public. The shorter registry install command becomes available after approval. Submit subsequent Git revisions for review when publishing updates. [Registry review policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)
