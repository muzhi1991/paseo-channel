# 升级 Channel 和发布插件

桌面用户安装插件后直接选择企微、Telegram 或 Discord。服务目录在首次使用时由插件从内嵌资源写入。插件通过当前宿主的 Node 可执行文件启动服务，安装和运行都不需要系统 `node`、npm 或 Bun。Bun 仅用于维护者安装锁定依赖和运行上游测试。

## 维护者更新一个服务

1. 在 `services/<服务名>/` 修改源码，或合入上游更新。变更依赖时在该目录更新 `package.json`、运行 `bun install --ignore-scripts` 并提交相应的 `bun.lock`。新增源码文件时，一并加入 `server/seed-services.mjs` 的 `SHIPPED_FILES`。每个服务都从自己的锁文件单独构建。
2. 使用 Node 22 或以上和 Bun 1.3.11。在仓库根目录运行下列命令。改动插件本身或其依赖后也走同一流程。

   ```sh
   npm ci --ignore-scripts
   npm run build
   npm run typecheck
   npm test
   npm run test:wecom
   ```

3. 将源码、锁文件、`client/dist/`、`server/dist/` 和受影响的 `services/<服务名>/dist/` 一起提交。构建会生成运行文件和第三方许可。GitHub 的 **Release bundles** 工作流会在推送和 PR 中从干净检出重建，产物与提交不一致时检查失败。
4. 在测试宿主用 `paseo plugin install git:OWNER/paseo-channel --ref COMMIT_SHA` 安装候选提交。在设置里验证服务，并用 Fakechat 走一遍收发。用同一个提交 SHA 更新[市场审核](publishing.md#submit-the-listing)。

## 已安装用户如何升级

通过 Paseo 更新插件后，首次使用时会同步服务目录里的预构建文件。已有绑定继续用保存的启动命令；默认启动命令会在下次启动时使用更新版本。需要马上切换时，可在 Agent 空闲后点 **重新连接**。独立运行的企微 HTTP 服务由其管理员重启。用户自行编辑过的启动脚本保留，可对照新版模板手动合入更改。

在测试宿主启用 Fakechat 示例时，从开发目录运行 `PASEO_HOME=/测试宿主路径 node scripts/seed-services.mjs --example`。现有 Fakechat 安装会继续升级。升级企微或 Telegram 的 SQLite 用法后，也要验证 `scripts/node-sqlite.mjs` 与锁文件、数据库迁移和只读模式兼容。
