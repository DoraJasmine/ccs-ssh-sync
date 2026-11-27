# 更新日志 (Changelog)

本项目所有核心功能、解析器对齐及文档变更记录如下。

## [Unreleased]

### 新增 (Added)
- **一键自动识别与安装脚本**：新增 `install.cmd`、`install.ps1`、`scripts/install.js`、`src/auto-discover.js` 及 CLI 命令 `setup` / `discover` / `install --auto`。自动扫描本机 WSL 发行版及 `~/.ssh/config`（含 `Include` 与可选 `known_hosts`），并发验证 `BatchMode=yes` 免密连通性与远端 `python3`/`node` 运行时，自动跳过代码托管别名和回环 WSL 重复源，完成配置合入、开机自启与首次同步。

### 文档 (Documentation)
- 重构 `README.md` 阅读结构（效果展示 → 核心功能 → 支持矩阵 → 快速开始 → 原理解析 → 文档与维护）。
- 将实机多源合并效果截图纳入 [docs/assets/ccswitch-wsl-sync-preview.png](docs/assets/ccswitch-wsl-sync-preview.png)。
- 配齐开源与维护文档：[架构说明](docs/ARCHITECTURE.md)、[配置指南](docs/CONFIGURATION.md)、[问题排查](docs/TROUBLESHOOTING.md)、[贡献指南](CONTRIBUTING.md) 与 GitHub Issue 模板。

## [1.0.1] - 2026-11-27 (`4feb005`)

### 新增与对齐 (Added / Changed)
- **Antigravity 原生延迟与模型解析**：新增零依赖 Protobuf 解码器 [src/protobuf.js](src/protobuf.js)，解析配套 `conversations/<sid>.db` 中的 `steps` 与 `gen_metadata`，准确提取 `latency_ms`、`first_token_ms` 及真实模型 ID，并适配 T3 Code ACP 会话路径。
- **Kimi `RequestIndex` 完整状态机**：关联 `step.begin`、`llm.request`、`content.part`、`tool.call` 与 `step.end`，解决 `agent-loop` 未知模型问题并用 `completedMs` 对齐批提交耗时。
- **Claude 耗时链与深层工作流**：补全父链 / `api-request` / `thinkingDurationMs` 延迟估算，并将 `.claude/projects` 遍历深度扩展到 6 层（覆盖 `subagents/workflows/wf_*/*.jsonl`）。
- **历史行就地二次富化与升级感知**：扩展 `CcSwitchDb.enrichExistingRequests` 与 `sync-engine.js`，支持根据游标版本标记（`steps`、`timings`、`v`）与伴随库签名变化自动回填已有 `remote_sync` 明细而不重复导入或复活已剪枝行。
- 补充针对 Protobuf 解码、Kimi/Claude 耗时及升级回填的单元与集成测试（9/9 通过），并将 `__pycache__/` 与 `*.pyc` 加入 `.gitignore`。

## [1.0.0] - 2026-11-27 (`14a33ae`)

### 初始发布 (Initial Release)
- 实现面向 CC Switch 的外置多主机增量同步插件 `ccs-ssh-sync`。
- 支持 `ssh`（单次往返增量 + `python3` / `node` 双端探针）、`wsl`（Lxss + `\\wsl.localhost` 自动发现）与 `dir` 三类数据源。
- 覆盖 12 类 AI 编程工具会话与 SQLite 日志收集，对齐 CC Switch `model_pricing` 固定小数核算与 3 种输入 Token 语义。
- 提供纯内置分帧 Zstd 解压器（`src/zstd-frames.js`）、独立侧车防重与游标账本（`remote-sync-state.db`）、动态 Schema 适配（`PRAGMA table_info`）与 Windows 隐藏自启守护进程（`HKCU Run` + `wscript.exe`）。
