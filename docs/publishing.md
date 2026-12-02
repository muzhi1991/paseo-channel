# Publish from GitHub

Paseo accepts a public GitHub repository as the source of a registry listing. This project uses that route. The npm package is marked private to avoid an accidental npm publication. [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing)

### Prepare the revision

1. Run `npm ci`, `npm run typecheck` and `npm test` from a clean checkout. Use a temporary `PASEO_HOME` to try installation without writing to your regular service catalog. When Bun is installed, also run `npm run test:wecom` (which runs `bun install --frozen-lockfile --ignore-scripts` and `bun test` inside `services/wecom`) so the full WeCom integration suite runs against locked dependencies; root `npm test` skips Bun-dependent WeCom execution checks when Bun is absent.
2. Include the runtime entry points, npm lockfile, four template directories (`discord`, `fakechat`, `telegram`, and `wecom` — with `wecom` carrying an Apache-2.0 `LICENSE` matching this repository) with their Bun locks and licenses, plugin manifest, both overviews, and the images under `assets/` in the commit.
3. Push the intended revision to your public GitHub repository. Record its full commit SHA. On a test host, replace `OWNER` and `COMMIT_SHA` below, install that revision, and confirm the Fakechat send/reply example in the README.

   ```sh
   paseo plugin install git:OWNER/paseo-channel --ref COMMIT_SHA
   paseo plugin ls paseo-channel
   ```

The managed Git build installs locked production dependencies and copies bundled template sources into the host’s service catalog. A user separately prepares the dependencies of the local services they choose. HTTP-only setups do not need Bun.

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
