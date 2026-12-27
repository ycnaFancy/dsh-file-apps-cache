# dsh-file-apps-cache

为 DeepSeek Harness 桌面版的交付物右键菜单提供稳定、快速的「打开方式」列表。通过常驻 PowerShell 辅助进程执行 Windows Shell 关联查询，避免每次右键都启动新进程并编译 C# 辅助代码。

## 兼容版本

- 本版本（0.4.0）面向 **DeepSeek Harness 0.4.0-rc.1 起的 0.4.x**（`engines.dsh` 为 `>=0.4.0-rc.1 <0.5.0-0`）。
- 0.3.0-rc.4 把文件关联查询移到了 `dsh-api-workspace-files` 的 `DesktopFiles` 服务；0.4.0-rc.1 的公开面与内部字段未变：插件注入 `desktopFiles`，替换 `desktopFiles.fileApplications`；`applications({ path }, signal)` 的 `canOpenPath()`、Host 路径校验、错误映射与 abort 语义仍由内核负责，typert 入参仍只有 `path`（没有 `hostId`），客户端 `FIRST_ANSWER_WAIT_MS` 仍为 300 ms。
- 仍在使用 0.3.0-rc.4 的内核请用本仓库的 0.3.0 版本；0.2.x 内核使用 `sessionController.fileApplications`，请用 0.2.x 版本。

## 背景

Windows Shell 的文件关联查询需要调用 PowerShell 与 `Add-Type` 编译一小段 C#。内核默认的 `nativeFileApplications` 每次查询都新建一个临时目录并重新编译，单次耗时约 950–1250 ms。当前客户端首次打开某扩展名的右键菜单时只等 `FIRST_ANSWER_WAIT_MS = 300 ms`，超时后先渲染「默认应用」空行，等 `associations` 快照到达再就地替换；慢查询会让首次打开出现明显空白。本插件把关联查询改为常驻 worker，warm-up 后单次约 13–160 ms（本机多次实测 13–62 ms）。

## 功能

- 常驻 worker：复用同一个 PowerShell 进程处理文件关联查询，`Add-Type` 只编译一次。
- 三层降级：worker 不可用时退回内核原始慢路径；并发慢查询可被抢跑结果填补；按扩展名缓存最近结果。
- 兜底预算：worker 超过 800 ms 无响应即先返回缓存或空列表，后台结果写入缓存供下次使用。
- 资源清理：插件卸载时恢复 `desktopFiles.fileApplications` 原值并关闭 worker。

## 目录结构

```text
dsh-file-apps-cache/
├─ host/index.js             宿主侧注册、worker 管理与降级逻辑
├─ assets/worker.ps1         常驻 PowerShell worker
├─ assets/assoc.cs           Shell 关联的 C# 辅助代码
├─ cordis.patch.yml          插件接线与默认配置
├─ test/harness.mjs          用假 desktopFiles 服务的单元/时序测试
├─ test/contract.mjs         对已安装内核的真实契约检查（Cordis + DesktopFiles + app-boot）
├─ 项目概览.md
├─ CHANGELOG.md
├─ package.json
└─ README.md
```

## 环境要求

- Windows 桌面环境。
- Node.js 22 及以上。
- DeepSeek Harness 0.4.0-rc.1 至 0.4.x（`package.json` 的 `engines.dsh` 为 `>=0.4.0-rc.1 <0.5.0-0`）。

## 安装

按 DSH 插件常规方式把目录加入 desktop profile 的本地依赖并列入 bundle，重启宿主后生效。

## 验证

```powershell
# 仓库内时序测试（不需要 DSH 安装目录）
node test/harness.mjs

# 真实契约测试：参数为装有 @deepseek-ai 子包的 node_modules 目录（须是磁盘上的真实目录；
# 0.4.0-rc.1 桌面版把包放在 resources/app.asar 的 dsh/node_modules 里，需先提取出来）
node test/contract.mjs "D:\path\to\dsh\node_modules\@deepseek-ai" 0.4.0-rc.1
# 第二个参数（或环境变量 DSH_EXPECT_VERSION）可选；不给时只校验内核版本号格式，兼容性由 engines.dsh 判定检查负责
```

契约测试覆盖：`engines.dsh` 对当前内核版本的判定（并拒绝 0.2.x 与 0.3.x 旧线）、`cordis.patch.yml` 能被 `dsh-app-boot` 解析、真实 Cordis 注册 `dsh-api-workspace-files` 的 `DesktopFiles` 后插件能挂载并替换其 `fileApplications`，以及 `ctx.desktopFiles.applications()` 经真实服务路径返回 worker 结果并在 dispose 后恢复原值。

## 来源说明

`assets/assoc.cs` 中的 Shell 关联查询代码从同机插件 `dsh-native-command` 复制而来，发布时请一并核对原文件的许可与署名要求（见 `THIRD_PARTY_NOTICES.md`）。

## 许可

MIT，见 LICENSE。
