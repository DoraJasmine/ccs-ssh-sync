# ccs-ssh-sync

> **CC Switch 外置多主机用量增量同步插件** —— 将 **SSH 远端主机（核心）+ 本机 WSL + 自定义目录** 的 AI 编程工具使用明细实时增量汇聚到 Windows 版 [CC Switch](https://github.com/farion1231/cc-switch)，并随 CC Switch 版本升级持久生效。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

<p align="center">
  <img src="docs/assets/ccswitch-wsl-sync-preview.png" alt="CC Switch 中合并显示 Windows 本机与 WSL · Antigravity 的请求日志、费用、速度与首字耗时" width="100%" />
</p>

> 上图效果说明：在 Windows 版 CC Switch 的「使用统计 / 请求日志」中，本机记录（`会话日志`）与远端/WSL 记录（`WSL · Antigravity`）统一合并展示总成本、请求数、真实消耗 Tokens 与缓存命中率；同时在列表与筛选器中按 `<来源> · <工具>` 独立归因，完整还原单次请求耗时、生成速度（`tok/s`）与首字延迟（`TTFT`）。

---

## 目录

- [1. 项目功能](#1-项目功能)
- [2. 支持情况](#2-支持情况)
- [3. 快速开始](#3-快速开始)
- [4. 原理解析](#4-原理解析)
- [5. 项目文档与开源维护](#5-项目文档与开源维护)

---

## 1. 项目功能

设计理念参考自 [DoraMonitor](https://github.com/DoraJasmine/DoraMonitor) 的跨机多源遥测聚合思路：将 **SSH 远端服务器作为一等同步源**，WSL 作为本机内置发现源之一，作为一个完全外置的守护进程运行：

1. **免部署 SSH 远端增量拉取（`type: "ssh"`）**
   - 直接复用本机 OpenSSH（`C:\Windows\System32\OpenSSH\ssh.exe` / `ssh`），**无需在远端服务器常驻任何后台服务**。
   - 每次轮询仅**单次 SSH 往返**：远端优先使用系统自带 `python3`（缺失时自动回退 `node`），对照本地游标仅打包发生变更的字节切片（`delta`）或一致性 SQLite 热快照（`sqlite3.backup()`），经 gzip 分块压缩回传。
2. **本机 WSL 零配置自动发现（`type: "wsl"`）**
   - 通过 Windows 注册表（`HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss`）与 `wsl.exe -l -q --running` 扫描运行中的发行版（`\\wsl.localhost\<distro>\<home>`），默认不唤醒处于 Stopped 状态的 WSL 虚拟机。
3. **CC Switch 更新后持续生效（Update-Resilient）**
   - 不修改、不覆盖、不向 CC Switch 安装目录打补丁，也不向 `cc-switch.db` 注入非标准表、触发器或视图，完全兼容 CC Switch 原生 WebDAV/S3 云同步及 30 天自动归档剪枝（`rollup_and_prune`）。
   - 每次写入前动态读取 `PRAGMA table_info(proxy_request_logs)` 与 `PRAGMA user_version`，自动适配 CC Switch 后续版本新增列或迁移脚本。
   - 游标与防重复 Tombstone 账本独立存放在 `%USERPROFILE%\.cc-switch\remote-sync-state.db`；若检测到用户重装/清空了 `cc-switch.db`，会自动重置游标并完整重填历史记录。
4. **来源可区分、总量可合并，与原生采集器 1:1 对齐**
   - 写入 `data_source = 'remote_sync'`，`provider_id` 格式化为 `<来源名> · <工具/供应商>`（如 `GPU-Server · Codex`、`WSL · Antigravity`、`WSL · Kimi`、`WSL · OMP · openai-codex`）。
   - 移植了 CC Switch 原生 Rust 采集器的细节逻辑（包括 Antigravity `conversations/<sid>.db` Protobuf 解码、Kimi `RequestIndex`、Claude 父链/耗时链、`model_pricing` 固定小数定价），避免速率、首字、模型名丢失或被「重建 Codex 用量」按钮误删。
5. **零第三方依赖**
   - 仅使用 **Node.js `>= 22.13`** 标准库（内置 `node:sqlite` 与分帧 `zlib.zstdDecompressSync`），无需安装 `node_modules` 或编译任何原生扩展。

---

## 2. 支持情况

### 2.1 同步源类型（Sources）

| 类型 | `type` | 适用场景 | 增量能力 |
| --- | --- | --- | --- |
| **SSH 远端主机** | `ssh` | Linux / macOS 开发机、GPU 算力机、云主机、容器 | 单次往返增量字节拉取 + `gzip` 分块 + 每轮流量上限（`maxBytesPerTick`）分批追平 |
| **本机 WSL** | `wsl` | Windows 本机运行中的 WSL2 / WSL1 发行版（默认开启） | `\\wsl.localhost` 字节偏移增量 + SQLite Sidecar（`-wal`/`-shm`）签名比对 |
| **本地/挂载目录** | `dir` | 网络映射盘、移动硬盘、任意同步到本机的工具主目录 | 与本地游标引擎共享同一套增量扫描器 |

### 2.2 支持同步的 AI 编程工具（12 类）

| 工具 ID | 应用名称 | 扫描路径（相对用户主目录） | 原生特性对齐 |
| --- | --- | --- | --- |
| `claude` | Claude Code | `.claude/projects/**`（最深 6 层，含 `subagents/workflows/wf_*`） | 流式分片评分合并、1h 缓存 `1.6x` 计费、父链/`thinkingDurationMs` 计算耗时与 TTFT |
| `codex` | Codex CLI | `.codex/{sessions,archived_sessions}/**`（`.jsonl` / `.zst` / `.zstd`） | 心跳快照去重、`token_usage_record`、`TOTAL` 输入语义 |
| `kimi` | Kimi Code | `.kimi-code/sessions/**`、`.kimi/sessions/**` | `RequestIndex` 状态机（`step.begin`/`llm.request`/`step.end`）、`completedMs` 与首字/流式耗时 |
| `dsh` | DeepSeek Harness | `.dsh/sessions/*/*/session.v4.jsonl(.zstd)` | 内置分帧 Zstd 边界扫描增量解压、按 Account / API 供应商拆行 |
| `omp` | Oh My Pi | `.omp/agent/sessions/**/*.jsonl` | `model_usage`、供应商归因、优先沿用 `usage.cost` |
| `pi` | Pi Agent | `.pi/agent/sessions/**/*.jsonl` | 同 `omp` 增量模型与上报费用解析 |
| `agy` | Antigravity（CLI / Desktop / T3 Code ACP） | `.gemini/antigravity{-cli,}/brain/**`、`.t3/userdata/providers/antigravity/*/antigravity-acp/brain/**` | 伴随 `conversations/<sid>.db` Protobuf 解码真实模型、orchestrator 别名替换、耗时与 TTFT，并支持旧记录自动二次富化 |
| `zcode` | ZCode | `.zcode/cli/db/db.sqlite` | SQLite 一致性快照、`fresh input` 归一化、运行中记录过滤 |
| `opencode` | OpenCode | `.local/share/opencode/opencode.db` | V1 / V2 / Mixed 表结构兼容、`reasoning` Token 并入输出计费 |
| `gemini` | Gemini CLI | `.gemini/tmp/*/chats/session-*.json[l]` | `thoughts` Token 计费、`TOTAL` 输入语义 |
| `copilot` | GitHub Copilot CLI | `.copilot/session-state/*/events.jsonl` | `tokenDetails` 提取与计费卡归属识别 |
| `codebuddy` | CodeBuddy | `.codebuddy/projects/**/*.jsonl` | 主/子代理会话日志增量采集 |

---

## 3. 快速开始

### 3.1 环境要求

- **Windows 本机**：安装 Windows 版 [CC Switch](https://github.com/farion1231/cc-switch) 与 **Node.js `>= 22.13`**（推荐 `v24+`）。
- **SSH 远端主机**（仅当使用 `ssh` 源时需要）：
  - 本机已配置密钥免密登录（支持 OpenSSH `BatchMode=yes` 与 `~/.ssh/config` 别名）。
  - 远端宿主具备 `python3`（推荐）或 `node`。

### 3.2 一键自动识别与安装（推荐）

仓库内置了一键安装脚本，会自动发现**本机 WSL 发行版**以及 **`~/.ssh/config`（含 `Include`）中的 SSH 主机**：自动检测 `BatchMode=yes` 免密连通性与远端 `python3`/`node` 运行时，智能过滤 `github.com` 等代码托管别名并防止与本机 WSL 重复计费，随后自动配置并安装 Windows 开机静默自启 + 执行首次同步。

```powershell
# 1. 克隆仓库（零第三方依赖，无需 npm install）
git clone git@github.com:DoraJasmine/ccs-ssh-sync.git
cd ccs-ssh-sync

# 2. 预览本机自动发现到的 WSL 与 SSH 源（可选，Dry Run 不改磁盘）
node scripts/install.js --dry-run

# 3. 执行全自动发现、配置合入、安装自启并完成首次同步
# Windows 下可直接在资源管理器双击 install.cmd，或在终端运行：
.\install.cmd
# 也可以直接运行 Node 脚本或 CLI：
# node scripts/install.js
# node src/cli.js setup
```

> 常用自动安装参数：
> - `--include-known-hosts`：同时扫描 `~/.ssh/known_hosts` 中的明文历史主机并测试免密连通；
> - `--add-unreachable`：将 `~/.ssh/config` 中暂不可连通的主机按 `enabled: false` 写入配置，密钥就绪后可直接 `enable`；
> - `--prefer-ssh-wsl`：当 SSH 主机指向本机 WSL（如 `Host wsl`）时，优先走 SSH 并自动停用本地 WSL 源防双算。

### 3.3 手动管理同步源（可选）

如果后续需要手动增删 SSH 服务器、开关源或调整守护进程：

```powershell
# 手动触发一次增量同步
node src/cli.js sync

# 手动添加 SSH 远端主机（支持 ~/.ssh/config 别名或 user@host）
node src/cli.js add-ssh gpu-server --user dora --port 22 --label "GPU-01"
node src/cli.js sync --source gpu-server

# 单独安装 Windows 静默开机自启守护进程
node src/cli.js install

# 查看守护进程状态、同步游标与各供应商入库汇总
node src/cli.js status
```

`install` 会在项目内生成本机路径专用的 `scripts/launch-hidden.vbs`（已列入 `.gitignore`，不污染 Git 工作区），在注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 写入 `CCSwitchRemoteSync`，并在后台无窗口持续运行（默认每 **30 秒**增量同步一次；存在未传完分片时会自动在 1.5 秒内连续追平）。

### 3.4 常用 CLI 命令速查

| 命令 | 说明 |
| --- | --- |
| `.\install.cmd` / `node scripts/install.js [--dry-run] [--include-known-hosts]` | 一键自动识别本机 WSL 与 `~/.ssh` 主机、写配置、装自启并执行首次同步 |
| `node src/cli.js discover` / `setup` | CLI 预览发现结果（`discover`）或执行自动安装（`setup`） |
| `node src/cli.js sync [--source <id>] [--force] [--include-stopped] [--json]` | 手动执行一次完整增量同步（存在 deferred 分片时自动多轮追平） |
| `node src/cli.js add-ssh <host\|user@host> [options]` | 新增或更新 SSH 源（支持 `--id` `--label` `--user` `--port` `--key` `--tools` `--opt`） |
| `node src/cli.js add-wsl [--id <id>] [--label <label>] [--distro <name>] [--user <u>] [--include-stopped]` | 新增或更新 WSL 自动发现源 |
| `node src/cli.js add-dir <path> [--id <id>] [--label <label>]` | 新增自定义目录源 |
| `node src/cli.js enable <id>` / `disable <id>` / `remove <id>` | 启用、禁用或移除指定同步源 |
| `node src/cli.js list` / `status [--json]` | 查看已配置的同步源列表或运行总览统计 |
| `node src/cli.js install [--auto]` / `uninstall` | 安装或卸载 Windows 开机静默自启，并启停守护进程（`--auto` 附带自动发现） |
| `node src/cli.js start` / `stop` / `restart` / `daemon` | 启停、重启后台进程或前台运行守护进程 |
| `node src/cli.js backfill-costs` | 按当前 CC Switch `model_pricing` 重算历史 `$0` 记录 |
| `node src/cli.js reset [--source <id>] --yes` | 先对 `cc-switch.db` 创建 `VACUUM INTO` 安全备份，再仅清理插件写入的 `remote_sync` 数据 |

默认配置与状态文件位于 `%USERPROFILE%\.cc-switch\`（可通过 `CC_SWITCH_CONFIG_DIR` 覆盖）：
- `remote-sync.json` —— 同步源清单、轮询间隔与标签模板
- `remote-sync-state.db` —— 独立存储文件游标与防重复账本
- `logs/remote-sync.log` —— 滚动守护日志（单文件上限自动截断）

---

## 4. 原理解析

```mermaid
flowchart LR
  subgraph Sources["多主机数据源"]
    WSL["本机 WSL (wsl.localhost)"]
    SSH["SSH 远端主机 (ssh -o BatchMode=yes sh -s)"]
    DIR["本地 / 挂载目录"]
  end

  subgraph Probe["单次往返增量收集"]
    Delta["mtimeNs + size 对比 / byteOffset 切片 / Zstd 分帧边界"]
    Snap["SQLite 一致性快照 (sqlite3.backup + Protobuf 伴随库)"]
  end

  subgraph Engine["本地解析、富化与定价引擎"]
    Parsers["12 类工具 Parser (流式合并 / RequestIndex / 父链耗时)"]
    Pricing["PricingCatalog (匹配 model_pricing 并固定小数计费)"]
  end

  subgraph Storage["隔离存储边界"]
    CCS[("cc-switch.db (data_source='remote_sync', 动态 PRAGMA 列)")]
    Sidecar[("remote-sync-state.db (file_cursors / synced_requests)")]
  end

  WSL --> Delta
  WSL --> Snap
  DIR --> Delta
  DIR --> Snap
  SSH -->|gzip NDJSON 流| Delta
  SSH -->|gzip NDJSON 流| Snap
  Delta --> Parsers
  Snap --> Parsers
  Parsers --> Pricing
  Pricing -->|写入 / 仅更新 remote_sync| CCS
  CCS -->|提交成功后落盘游标与 Tombstone| Sidecar
```

插件围绕三个核心难题展开设计：

### 4.1 如何做到远端免部署 + 高效增量？

- **零远端常驻**：对于 `type: "ssh"`，宿主端直接构造一段单次 POSIX Shell 脚本，利用 base64 heredoc 在同一条管道里传入本机的增量游标请求（`req.json`）以及自包含的探测脚本（[ssh-probe.py](src/sources/ssh-probe.py) 或回退 [ssh-probe.js](src/sources/ssh-probe.js)）。
- **两级过滤减少传输量**：
  1. 远端先对全部候选路径检查 `(mtime_ns, file_size, nativeSig)`；完全未变化的文件直接跳过，**零文件内容读取、零网络传输**。
  2. 对追加写日志（如 `claude`、`agy`、`dsh`、`omp`、`copilot`、`codebuddy`），仅从上次成功提交的 `byteOffset` 读取新增后缀并按 gzip 分块流式返回；对超大容量初次追平按 `mtime_ns` 倒序优先同步最新会话，并用 `maxBytesPerTick`（默认 16 MB）控制单轮网络与内存开销。
- **SQLite 并发热备份安全**：对 `zcode`、`opencode` 及 Antigravity `conversations/<sid>.db` 等 SQLite 文件，Python 探测端使用 `sqlite3.backup()`，本机/Node 回退端连同 `-wal` 与 `-shm` 一起原子暂存到隔离临时目录后只读打开，绝不锁死正在运行的远端 Agent。

### 4.2 如何保证统计口径、速率与首字延迟和 CC Switch 完全一致？

- **伴随数据库与状态机富化**：
  - **Antigravity**：仅看 JSONL 会丢失耗时与真实子模型；[protobuf.js](src/protobuf.js) 解析 `conversations/<sid>.db` 的 `steps.metadata`（Tag 20→3）与 `gen_metadata.data`（Tag 1→11/12/19/21），精确提取 TTFT、Streaming 耗时和模型 ID，并通过签名 `nativeSig` 检测在原 JSONL 未改动时也能触发增量 `enrichRecords` 回填。
  - **Kimi**：还原 `kimi_session.rs` 的 `RequestIndex` 状态机，将 `llm.request`、`content.part`、`tool.call` 与 `step.end` 匹配同一 Turn，剔除人工确认或工具调用停顿空档。
  - **Claude**：沿着 `parentUuid`、`api-request` 与 `thinkingDurationMs` 链回溯真实请求起点，并扫描深度 6 下的 `subagents/workflows/wf_*/*.jsonl`。
- **精确 Token 语义与定价**：[pricing.js](src/pricing.js) 直接读取用户 `cc-switch.db` 当前的 `model_pricing` 表（而不是写死价格），兼容 `LEGACY(0)` / `TOTAL(1)` / `FRESH(2)` 三种 `input_token_semantics`、`CACHE_INCLUSIVE_APPS`（`codex`、`gemini` 等缓存包含扣减），以及 Claude `1.6x` 1 小时缓存写入费用；成本使用 `BigInt` 定点数计算，消除浮点精度误差。

### 4.3 如何做到 CC Switch 更新、剪枝与重装都不丢不错？

- **严格的外置安全边界**：`ccs-ssh-sync` 只以高超时 WAL 事务（`PRAGMA busy_timeout = 5000`，每次分片 400 行）对 `proxy_request_logs` 执行 `INSERT OR IGNORE` 与限定 `data_source = 'remote_sync'` 的 `UPDATE`。
- **适配未来 Schema 变更**：每次打开 `cc-switch.db` 时执行 `PRAGMA table_info(proxy_request_logs)`，仅投影目标库当前存在的列（详见 [ccswitch-db.js](src/ccswitch-db.js)），即便未来 CC Switch 新增或重排扩展列也不会写库报错。
- **防重账本与防复活**：`synced_requests` 独立记录已经同步过的 `request_id`。当 CC Switch 运行 30 天汇总剪枝（`rollup_and_prune`）把明文日志合并进 `usage_daily_rollups` 并删去旧 `proxy_request_logs` 行时，`ccs-ssh-sync` 会识别到这些 ID 已在账本中而跳过，**绝不重复导入已经汇总过的历史数据**；反之，若整个 `cc-switch.db` 被重置为空库（账本有记录但库中 0 条远端数据），`reconcileIfCcSwitchReset` 会自动清空游标并重新完成全量回填。

---

## 5. 项目文档与开源维护

### 文档目录

| 文档 | 内容说明 |
| --- | --- |
| [架构与内部协议说明](docs/ARCHITECTURE.md) | 目录模块划分、StateDB 表结构、SSH NDJSON 流协议、Protobuf/Zstd 解析细节 |
| [详细配置指南](docs/CONFIGURATION.md) | `remote-sync.json` 全字段、多台 SSH / JumpHost 示例、环境变量与工具过滤 |
| [常见问题排查](docs/TROUBLESHOOTING.md) | WSL/SSH 连接排查、重复计数处理、`速率/耗时/费用` 为空原因、安全回滚步骤 |
| [贡献指南](CONTRIBUTING.md) | 本地开发测试、如何扩展新的 CLI 解析器或数据源、数据库修改安全准则 |
| [更新日志](CHANGELOG.md) | 版本演进与主要变更记录 |

### 运行全部测试

```powershell
node --test test/*.test.js
```

> 欢迎提交 Issue 或 Pull Request 补充更多 AI 工具解析器与远程环境适配！

## License

[MIT](./LICENSE)
