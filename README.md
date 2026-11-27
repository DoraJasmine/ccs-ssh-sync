# ccs-ssh-sync

外置于 [CC Switch](https://github.com/farion1231/cc-switch) 的多主机用量增量同步插件：支持 **SSH 远端主机（核心）+ 本机 WSL + 自定义目录**，将各环境下的 AI 编程工具会话明细精确同步到 Windows 版 CC Switch 的 `cc-switch.db`，且在 **CC Switch 更新或系统重启后持续生效**。

> 参考了 [DoraMonitor](https://github.com/DoraJasmine/DoraMonitor) 的跨机多源同步思路：SSH 远端服务器作为一等同步源，WSL 作为本机上的一个内置数据源。

## 核心特性

1. **免部署 SSH 远端增量拉取（`type: "ssh"`）**
   - 直接调用系统自带 OpenSSH（Windows OpenSSH / `ssh`），无需在远端服务器常驻任何后台服务。
   - 每次轮询仅单次 SSH 往返：远端优先使用 `python3`（无 `python3` 时自动回退 `node`）对比本地游标，仅回传发生变更的日志增量字节（`delta`）或一致性 SQLite 快照（`sqlite3.backup()`），经 gzip 分块压缩传输。
   - 完整保留单次请求时间戳、Session ID、耗时、首字延迟与原始模型名，在 CC Switch 的 24 小时趋势、请求日志明细、供应商统计、模型统计中与本机记录完全一致。
2. **本机 WSL 零配置自动发现（`type: "wsl"`）**
   - 通过注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss` 与 `wsl.exe -l -q --running` 扫描运行中的发行版（`\\wsl.localhost\<distro>\<home>`），默认不唤醒已停止的 WSL 虚拟机。
3. **CC Switch 更新零失效（Update-Resilient）**
   - 完全独立于 CC Switch 安装目录与二进制文件，不打补丁、不向 `cc-switch.db` 注入非标准表/触发器/视图（兼容 CC Switch 自带的 WebDAV/S3 同步与 30 天归档剪枝 `rollup_and_prune`）。
   - 每次写入前动态检查 `PRAGMA table_info(proxy_request_logs)` 与 `PRAGMA user_version`，自适应未来 CC Switch 数据库 schema 迁移。
   - 独立在 `%USERPROFILE%\.cc-switch\remote-sync-state.db` 维护游标与已导入防重账本；若检测到 `cc-switch.db` 被清空或替换，自动清除旧游标并重新回填。
   - 通过 `wscript.exe` + `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 静默开机自启后台守护进程。
4. **来源可区分、总量可合并**
   - 写入 `data_source = 'remote_sync'`，`provider_id` 按 `<来源名> · <工具/供应商>` 归因（如 `GPU-Server · Codex`、`WSL · Kimi`、`WSL · OMP · openai-codex`）。
   - 总览与各应用页自动聚合「本机 + WSL + SSH 主机」用量，同时支持在供应商筛选器按主机区分查看，并避免被 CC Switch 原生「重建 Codex 用量」按钮误删。
5. **零第三方依赖**：仅依赖 **Node.js >= 22.13**（内置 `node:sqlite` 与分帧 `zlib.zstdDecompressSync`）。

## 支持的工具

| 工具 | 数据位置 | 特性支持 |
| --- | --- | --- |
| `claude` (Claude Code) | `~/.claude/projects/**/*.jsonl` | 字节偏移增量、流式分片更新合并、1h 缓存 1.6x 计费 |
| `codex` (Codex CLI) | `~/.codex/{sessions,archived_sessions}/**/rollout-*.jsonl(.zst/.zstd)` | 支持 Zstd 归档、去重心跳快照、`TOTAL` 语义兼容 |
| `kimi` (Kimi Code) | `~/.kimi-code/sessions` / `~/.kimi/sessions` | `step-usage-v2` 对齐、延迟与首字耗时提取 |
| `dsh` (DeepSeek Harness) | `~/.dsh/sessions/*/*/session.v4.jsonl(.zstd)` | 纯内置分帧 Zstd 增量流解压、账号/API 供应商拆分 |
| `omp` / `pi` (Oh My Pi / Pi) | `~/.omp/agent/sessions` / `~/.pi/agent/sessions` | `model_usage`、provider 识别、`usage.cost` 优先沿用 |
| `agy` (Antigravity) | `~/.gemini/antigravity{-cli,}/brain/**/transcript*.jsonl` | 多级模型 ID 映射与回填更新 |
| `zcode` (ZCode) | `~/.zcode/cli/db/db.sqlite` | WAL 安全快照、fresh input 归一化与错误状态保留 |
| `opencode` (OpenCode) | `~/.local/share/opencode/opencode.db` | V1 / V2 / Mixed 布局支持、`reasoning` token 合并 |
| `gemini` (Gemini CLI) | `~/.gemini/tmp/*/chats/session-*.json[l]` | `thoughts` 并入输出计费 |
| `copilot` (GitHub Copilot CLI) | `~/.copilot/session-state/*/events.jsonl` | `tokenDetails` 提取与卡归属识别 |
| `codebuddy` (CodeBuddy) | `~/.codebuddy/projects/**/*.jsonl` | 主/子代理日志增量读取 |

## 快速开始

### 1. 克隆仓库

```powershell
git clone git@github.com:DoraJasmine/ccs-ssh-sync.git
cd ccs-ssh-sync
```

> 要求本机安装 **Node.js >= 22.13**（推荐 v24+）与 Windows 版 CC Switch。

### 2. 添加同步源并执行首次同步

默认配置会自动启用一个本机 `wsl` 源；你可以按需添加一台或多台 SSH 服务器：

```powershell
# 手动触发一次增量同步（默认同步已启用的 WSL 等源）
node src/cli.js sync

# 添加 SSH 远端主机（支持 ~/.ssh/config 中的 Host 别名，或 user@host）
node src/cli.js add-ssh gpu-server --user dora --port 22 --label "GPU Server"
node src/cli.js sync --source gpu-server

# 若某台 WSL 也开启了 sshd 且你改用 SSH 拉取，可禁用默认 wsl 源防重复统计：
# node src/cli.js disable wsl
```

### 3. 安装后台静默自启（推荐）

```powershell
node src/cli.js install
```

这会在当前目录生成本机专属的 `scripts/launch-hidden.vbs`（已列入 `.gitignore`），写入注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\CCSwitchRemoteSync`，并立即启动静默后台守护进程（默认每 30 秒增量同步一次）。之后即使重启电脑或升级 CC Switch，同步都会自动恢复运行。

## CLI 命令参考

| 命令 | 说明 |
| --- | --- |
| `node src/cli.js sync [--source <id>] [--force] [--include-stopped] [--json]` | 手动执行一次同步（存在大量待追平文件时自动连续批次拉取） |
| `node src/cli.js add-ssh <host\|user@host> [--id <id>] [--label <label>] [--user <u>] [--port <p>] [--key <path>] [--tools <a,b>] [--opt <K=V>]` | 新增或更新 SSH 远端主机源 |
| `node src/cli.js add-wsl [--id <id>] [--label <label>] [--distro <name>] [--user <u>] [--include-stopped]` | 新增或更新 WSL 自动发现源 |
| `node src/cli.js add-dir <path> [--id <id>] [--label <label>]` | 新增自定义目录源 |
| `node src/cli.js enable <id>` / `disable <id>` / `remove <id>` | 启用、禁用或删除同步源 |
| `node src/cli.js list` | 查看已配置的同步源 JSON |
| `node src/cli.js status [--json]` | 查看守护进程状态、开机自启状态与已入库各源统计 |
| `node src/cli.js install` / `uninstall` | 安装或卸载 Windows 静默自启并启停后台进程 |
| `node src/cli.js start` / `stop` / `restart` / `daemon` | 启动/停止/重启后台进程或前台运行守护进程 |
| `node src/cli.js backfill-costs` | 按 CC Switch 当前 `model_pricing` 重算历史 0 成本遥测记录 |
| `node src/cli.js reset [--source <id>] --yes` | 先对 `cc-switch.db` 创建 `VACUUM INTO` 安全备份，再仅清理插件同步的数据 |

## 配置文件说明

默认数据与配置位于 `%USERPROFILE%\.cc-switch\`（可通过环境变量 `CC_SWITCH_CONFIG_DIR` 覆盖）：

- `remote-sync.json`：轮询周期（`pollIntervalMs`，默认 `30000`）、标签模板（`providerLabelFormat`，默认 `"{source} · {provider}"`）及 `sources[]` 列表。
- `remote-sync-state.db`：独立存储文件游标与防重复账本。
- `logs/remote-sync.log`：守护进程滚动日志。

## 测试

```powershell
node --test test/*.test.js
```

## License

[MIT](./LICENSE)
