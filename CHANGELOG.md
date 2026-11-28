# 更新日志 (Changelog)

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本规范。

## [Unreleased]

### 新增

- **与 DoraMonitor 桥接共存（时间水位线增量续写）**：`proxy_request_logs` 中 `data_source='dora_bridge'` 行的每工具 `MAX(created_at)` 定义续写起点——位于水位线之前（含）的本插件记录视为已写入，按请求跳过；水位线单调持久于 sidecar meta（`dora_bridge_skip_watermarks`），30 天归档剪枝不回退；边界请求（+120s 内）按使用指纹（app + 归一化模型 + tokens + ±10s 时间容差）核对去重，吸收两个项目时间戳来源差异。可与 DoraMonitor 的 CC Switch 桥接随时双向切换，无需 reset 数据。
- `node src/cli.js status` 显示各工具水位线；`node src/cli.js dora-watermark-reset` 在对方数据被手工清理后重置。

## [0.1.0] - 2026-11-27

首个公开发布版本，面向 Windows 版 [CC Switch](https://github.com/farion1231/cc-switch) 提供外置多主机用量增量同步插件。

### 核心功能 (Features)
- **免部署 SSH 远端增量拉取（`type: "ssh"`）**：单次 SSH 往返增量采集（`ssh-probe.py` 优先，`ssh-probe.js` 回退），支持分块 gzip 流与每轮流量上限（`maxBytesPerTick`）连续追平，并支持 `sqlite3.backup()` / `-wal`+`-shm` 并发一致性快照。
- **本机 WSL 零配置自动发现（`type: "wsl"`）**：通过注册表 `Lxss` 与 `wsl -l -q --running` 扫描运行中发行版，默认不唤醒已停止 VM。
- **自定义目录支持（`type: "dir"`）**：共享同一增量引擎与防重账本。
- **一键自动安装与主机识别**：新增 [install.cmd](install.cmd)、[install.ps1](install.ps1)、[scripts/install.js](scripts/install.js)、[src/auto-discover.js](src/auto-discover.js) 及 CLI 子命令 `discover` / `setup` / `install --auto`，自动发现本机 WSL 与 `~/.ssh/config`（支持 `Include` 与可选 `known_hosts`）主机、探测 `BatchMode` 免密连通性与远端运行时、自动过滤代码托管别名及本机回环 WSL 重复源。
- **CC Switch 更新持久生效**：外置运行、动态读取 `PRAGMA table_info(proxy_request_logs)` 与 `PRAGMA user_version`、独立维护侧车状态库 `remote-sync-state.db`（游标 + 防复活 Tombstone 账本）、通过 `wscript.exe` + `HKCU\...\Run` 静默开机自启；支持 `reset --yes` 先创建 `VACUUM INTO` 备份再仅删除 `remote_sync` 行。

### 解析器与采集对齐 (Parsers & Collectors)
- 支持 12 类 AI 编程工具：`claude`、`codex`、`kimi`、`dsh`、`omp`、`pi`、`agy`（含 T3 Code ACP）、`zcode`、`opencode`、`gemini`、`copilot`、`codebuddy`。
- 对齐 CC Switch 原生统计细节：
  - **Antigravity**：新增零依赖 Protobuf 解码器 [src/protobuf.js](src/protobuf.js)，解析配套 `conversations/<sid>.db` 的 `steps` 与 `gen_metadata`，还原真实模型、`orchestrator` 别名、`latency_ms` 与 `first_token_ms`，支持伴随库变更触发就地二次富化。
  - **Kimi Code**：移植 `RequestIndex` 状态机（`step.begin`、`llm.request`、`content.part`、`tool.call`、`step.end`）与 `completedMs`。
  - **Claude Code**：支持父链/`api-request`/`thinkingDurationMs` 耗时推算与深度 6 工作流（`subagents/workflows/wf_*/*.jsonl`）发现。
  - **DeepSeek Harness / Codex / Pricing**：内置 RFC 8878 分帧 Zstd 边界扫描流解压（[src/zstd-frames.js](src/zstd-frames.js)）、心跳去重以及基于用户实时 `model_pricing` 表的 `BigInt` 固定小数计费引擎（[src/pricing.js](src/pricing.js)）。

### 文档与测试 (Documentation & Tests)
- 重构 [README.md](README.md)（含实机效果图 [ccswitch-wsl-sync-preview.png](docs/assets/ccswitch-wsl-sync-preview.png)）并配齐 [架构说明](docs/ARCHITECTURE.md)、[配置指南](docs/CONFIGURATION.md)、[排查手册](docs/TROUBLESHOOTING.md)、[贡献指南](CONTRIBUTING.md) 与 GitHub Issue/PR 模板。
- 提供基于 `node:test` 的 13 项自动化测试（定价、Zstd 分帧、Protobuf/RequestIndex/父链耗时解析、增量游标升级富化、Schema 升级韧性、自动发现与防重）。
