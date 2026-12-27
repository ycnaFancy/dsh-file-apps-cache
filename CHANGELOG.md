# Changelog

## 0.4.0

面向 DeepSeek Harness 0.4.0-rc.1（Cordis 4.3.0）复核与适配。

### Changed

- `engines.dsh` 收紧为 `>=0.4.0-rc.1 <0.5.0-0`：0.4.0-rc.1 起至 0.4.x 的预发布与正式版均接受，不再声明未验证的 0.5+；0.3.0-rc.4 内核继续使用 0.3.0 版本。
- `test/contract.mjs` 不再写死内核版本 `0.3.0-rc.4`：默认校验语义化版本格式，可用第二个参数或 `DSH_EXPECT_VERSION` 显式指定期望版本；新增断言确认 0.3.x 旧线被 `engines.dsh` 拒绝。
- 更新 README、cordis.patch.yml、host/index.js 与项目概览中的内核版本说明。

### Verified

- 对 0.4.0-rc.1 内核逐项核对：`DesktopFiles.applications(request: { path }, signal)` 仍校验路径后调用实例字段 `this.fileApplications`；typert 入参仍只有 `path`（无 `hostId`）；Cordis 4.3.0 仍提供 `Symbol.for('cordis.original')`；客户端 `dsh-client-ui-open-in-app` 的 `FIRST_ANSWER_WAIT_MS` 仍为 300 ms；`dsh-app-boot` 的 `evaluatePluginCompatibility` 以 `includePrerelease: true` 判定 `engines.dsh`。
- 0.4.0-rc.1 真实内核契约测试（Cordis + DesktopFiles + app-boot）通过，`test/harness.mjs` 通过。
- 无代码逻辑改动（未发现 0.4.0-rc.1 破坏面）。

## 0.3.0

适配 DSH 0.3.0-rc.4：注入 `desktopFiles`，替换 `desktopFiles.fileApplications`，保持常驻 worker、三层降级与卸载恢复；`engines.dsh` 为 `>=0.3.0-rc.4`。

## 0.2.x

早期版本，面向使用 `sessionController.fileApplications` 的 0.2.x 内核。
