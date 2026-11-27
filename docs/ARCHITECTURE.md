# 架构与内部实现说明 (Architecture)

本文档面向维护者与贡献者，说明 `ccs-ssh-sync` 的模块边界、同步流水线、持久化状态设计以及跨平台兼容约定。

---

## 1. 模块布局

```text
ccs-ssh-sync/
├── install.cmd                 # Windows 双击 / 终端一键安装入口（无 PowerShell 执行策略限制）
├── install.ps1                 # PowerShell 一键安装包装脚本
├── scripts/
│   └── install.js              # 一键自动发现 WSL / SSH、写入配置、装自启并首次同步脚本
├── src/
│   ├── auto-discover.js        # OpenSSH config/known_hosts 解析、BatchMode 连通性探测与 WSL 去重
│   ├── cli.js                  # 命令行入口（sync/status/setup/discover/add-*/install/reset 等）
│   ├── config.js               # 配置规范化、默认 WSL 源、标签模板与路径解析
│   ├── daemon.js               # 常驻轮询调度器（PID 管理、信号处理、defer 快速追平）
│   ├── windows-install.js      # Windows 隐藏 VBS 生成、HKCU Run 注册表自启与启停控制
│   ├── sync-engine.js          # 核心编排：发现 -> 解析 -> 定价 -> 写入 CC Switch DB -> 落盘游标
│   ├── ccswitch-db.js          # CC Switch SQLite 动态 schema 探测写入、就地富化与安全备份/重置
│   ├── state-store.js          # 独立侧车库 remote-sync-state.db 管理
│   ├── pricing.js              # model_pricing 候选匹配与 BigInt 定点费用核算
│   ├── protobuf.js             # 零依赖 wire Protobuf 解码器（用于 Antigravity conversations/<sid>.db）
│   ├── zstd-frames.js          # RFC 8878 / Skippable 帧边界扫描器（支持尾部半帧断点续传）
│   ├── tools.js                # 12 类 AI 工具元数据注册与时间戳/行切分工具函数
│   ├── parsers/                # 各工具专用增量/全量解析器
│   │   ├── index.js            # 统一路由分发
│   │   ├── agy.js              # Antigravity + T3 Code ACP + 伴随 DB 富化
│   │   ├── claude.js           # Claude Code JSONL（链式耗时 + workflows 深度发现）
│   │   ├── codex.js            # Codex CLI（.jsonl / .zst / .zstd + 心跳去重）
│   │   ├── kimi.js             # Kimi Code wire/session（RequestIndex 状态机）
│   │   ├── dsh.js              # DeepSeek Harness（分帧 Zstd 增量流）
│   │   ├── omp.js              # Oh My Pi / Pi
│   │   ├── zcode.js            # ZCode SQLite 快照解析
│   │   ├── opencode.js         # OpenCode SQLite 快照解析（V1/V2/Mixed）
│   │   ├── gemini.js           # Gemini CLI session JSON/JSONL
│   │   ├── copilot.js          # GitHub Copilot CLI events.jsonl
│   │   └── codebuddy.js        # CodeBuddy JSONL
│   └── sources/                # 数据源收集器
│       ├── local-wsl.js        # 本机 WSL (Lxss + \\wsl.localhost) 与自定义 dir 扫描
│       ├── ssh.js              # OpenSSH 单次往返控制端
│       ├── ssh-probe.py        # 远端主采集器（Python 3，内置 sqlite3.backup()）
│       └── ssh-probe.js        # 远端无 Python 时的 Node.js 回退采集器
└── test/                       # 基于 node:test 的单元测试与端到端模拟测试
    ├── pricing.test.js
    ├── zstd-and-parsers.test.js
    └── sync-and-update-resilience.test.js
```

---

## 2. 双库隔离与持久化设计

插件与 CC Switch 主库通过严格的职责分离避免升级冲突：

### 2.1 `cc-switch.db`（由 CC Switch 所有，插件仅合规增补）

- 读取：`PRAGMA user_version`、`PRAGMA table_info(proxy_request_logs)`、`model_pricing`、`usage_daily_rollups`。
- 写入：仅在 `proxy_request_logs` 中写入/更新 `data_source = 'remote_sync'` 的行。
- 命名空间隔离：
  - `request_id` 统一为 `remote:<sourceId>:<appType>:<nativeIdentity>`，不会与 CC Switch 原生代理请求或 `_codex_session`、`_agy_session`、`_kimi_session` 发生主键碰撞。
  - `provider_id` 按 `providerLabelFormat`（默认 `{source} · {provider}`）命名，例如 `GPU-01 · Claude` 或 `WSL · Antigravity`，保证不触发 CC Switch 原生“重建本地会话用量”时的误清理逻辑。

### 2.2 `remote-sync-state.db`（由插件独占维护）

包含四张内部表（定义见 [state-store.js](../src/state-store.js)）：

| 表名 | 主键 | 作用 |
| --- | --- | --- |
| `file_cursors` | `(source_id, rel_path)` | 记录 `last_modified_ns`（以文本形式保存，避开 JS `Number.MAX_SAFE_INTEGER` 溢出）、`file_size`、`byte_offset`、`line_offset` 以及工具专属 `parser_state` JSON（如 Agy `steps` + `nativeSig`、Claude `chain`/`timings`、Kimi `v: "step-usage-v2"` 等） |
| `synced_requests` | `request_id` | 持久化的 Tombstone 防复活账本；保证被 CC Switch `rollup_and_prune`（30 天剪枝）移入日表并删除明文的记录不会再次写入 |
| `source_state` | `source_id` | 记录各源最近成功时间、累计导入量、错误信息与 `deferred` 状态 |
| `meta` | `key` | 预留元数据键值 |

**提交顺序保证（Crash-Safe）**：
在一次同步轮次中，只有当 `ccDb.insertRequests(...)` 与 `ccDb.enrichExistingRequests(...)` 的 WAL 事务成功提交之后，才会调用 `stateStore.recordSyncedRequests(...)` 和 `stateStore.upsertCursorsBatch(...)`。若写入 `cc-switch.db` 中途异常，游标不会推进，下一轮会自动重试而无数据丢失。

---

## 3. SSH 单次往返协议（NDJSON + gzip 分块）

[ssh.js](../src/sources/ssh.js) 通过 `ssh ... sh -s` 在单个进程调用中通过 `stdin` 发送如下结构：

1. 使用 base64 heredoc 写入临时目录下的 `req.json`（含 `cursors` 精简摘要、`env`、`tools` 过滤、`maxBytes` 与 `force` 标记）。
2. 检查远端环境：优先将 `ssh-probe.py` 解码并运行；若缺失 `python3`，回退执行 `ssh-probe.js`。退出前 `trap 'rm -rf "$_ccs_dir"' EXIT INT TERM` 自动清理远端临时目录。
3. 远端按 **NDJSON**（每行一条 JSON）向 `stdout` 输出：
   - `{ "t": "file", "tool": ..., "rel": ..., "mode": "delta"|"full"|"sqlite-single"|"sqlite-bundle", "baseOffset": ..., "mtimeNs": ..., "gz": "<base64>", "nativeGz"?: ... }`
   - 单文件 gzip 后超过 1 MB（`CHUNK_GZ_BYTES = 1024 * 1024`）时拆分为 `{ "t": "file_start" }` → N × `{ "t": "chunk", "b64": ... }` → `{ "t": "file_end" }`，防止单行 JSON 过长影响管道稳定性。
   - `{ "t": "warn", "rel": ..., "error": ... }`：单个文件读取异常不中断整个主机采集。
   - `{ "t": "meta", "home": ..., "hostname": ..., "discovered": ..., "changed": ..., "sent": ..., "deferred": ..., "bytesGz": ... }`：汇报本轮统计；若 `deferred > 0`，本地守护进程或 CLI 会加速下一轮继续拉取，直到全部追平。

---

## 4. 解析器升级与历史行二次富化机制

当解析器新增提取能力（例如接入 `agy` 原生 Protobuf DB、升级 `kimi` 至 `step-usage-v2` 或启用 `claude` 耗时链），系统需要让老用户平滑补充已有明细字段而不产生重复条目：

1. 采集层识别到 `cursor.parserState` 缺少新版标记（如 `agy` 缺失 `steps`、`kimi` 缺失 `v`、`claude` 缺失 `timings`）或 `agy` 的伴随 `.db` 签名 `nativeSig` 发生变化时，标记 `parserUpgradeNeeded` / `nativeSigChanged` 与 `enrichExisting = true`。
2. 解析器产出全部/更新候选记录；[sync-engine.js](../src/sync-engine.js) 通过 `synced_requests` 分流：
   - 尚未见过的 ID → `unseen` → `ccDb.insertRequests`（随后落盘 Tombstone）。
   - 已存在于 `synced_requests` 且来自 `enrichExisting` 或 `parsed.enrichRecords` 的记录 → `enrichCandidates` → `ccDb.enrichExistingRequests`。
3. `enrichExistingRequests` 执行带严格条件比对的 `UPDATE ... WHERE request_id = ? AND data_source = 'remote_sync' AND (...)`：
   - 仅当 `model`、`request_model`、Token、费用、`latency_ms`、`first_token_ms` 或 `created_at` 确实发生变化时才更新；
   - 若旧记录已被 `rollup_and_prune` 从 `proxy_request_logs` 清理，SQL `UPDATE` 匹配 0 行，不会将旧明细“复活”。

---

## 5. 定价模型与语义归一化

[pricing.js](../src/pricing.js) 完全镜像 CC Switch Rust 端 `PricingCatalog`：
- 按精确匹配 → 去日期后缀 → 去推理强度后缀（`-minimal/-low/-medium/-high/-xhigh`）→ 同系列前缀兜底的顺序匹配 `cc-switch.db` 内的 `model_pricing` 行。
- 支持三种输入 Token 语义：
  - `INPUT_TOKEN_SEMANTICS_LEGACY (0)` / `INPUT_TOKEN_SEMANTICS_TOTAL (1)`：在 `CACHE_INCLUSIVE_APPS`（`codex`、`gemini`、`grokbuild`）或兼容模式下从 `input_tokens` 扣除 `cache_read_tokens` 后作为计费 `fresh_input`，避免缓存命中部分被按全价重复计费。
  - `INPUT_TOKEN_SEMANTICS_FRESH (2)`：直接使用解析后的净新增输入 Token。
- 所有金额运算全部采用 `BigInt` 放大微元后转为 6 位小数美元字符串（与 `cc-switch.db` 列格式完全一致）。
