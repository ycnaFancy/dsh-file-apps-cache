# dsh-file-apps-cache

为 DeepSeek Harness 桌面版的交付物右键菜单提供稳定、快速的「打开方式」列表。通过常驻 PowerShell 辅助进程执行 Windows Shell 关联查询，避免每次右键都启动新进程并编译 C# 辅助代码。

## 背景

Windows Shell 的文件关联查询需要调用 PowerShell 与 `Add-Type` 编译一小段 C#。原实现每次右键都新建一个临时目录并执行编译，单次耗时约 950–1250 ms，超过上下文菜单提供者的 1000 ms 截止时间，导致列表为空或出现提示。本插件把关联查询改为常驻 worker，首次约 45–161 ms，热查询约 43–59 ms。

## 功能

- 常驻 worker：复用同一个 PowerShell 进程处理文件关联查询。
- 三层降级：worker 不可用时退回原慢路径；并发慢查询可被抢跑结果填补；按扩展名缓存最近结果。
- 兜底预算：worker 超过 800 ms 无响应即降级，不阻塞右键菜单。
- 资源清理：插件卸载时恢复宿主原有 `fileApplications` 行为并关闭 worker。

## 目录结构

```text
dsh-file-apps-cache/
├─ host/index.js      宿主侧注册与降级逻辑
├─ assets/worker.ps1  常驻 PowerShell worker
├─ assets/assoc.cs    Shell 关联的 C# 辅助代码
├─ cordis.patch.yml   插件接线
├─ test/harness.mjs   测试脚手架
├─ package.json
└─ README.md
```

## 环境要求

- Windows 桌面环境。
- Node.js 22 及以上。
- DeepSeek Harness 0.2.1-rc.1 及以上。

## 安装

按 DSH 插件常规方式把目录加入 desktop profile 的本地依赖并列入 bundle，重启宿主后生效。

## 来源说明

`assets/assoc.cs` 中的 Shell 关联查询代码从同机插件 `dsh-native-command` 复制而来，发布时请一并核对原文件的许可与署名要求。

## 许可

MIT，见 LICENSE。
