# 配置参考指南 (Configuration)

`ccs-ssh-sync` 的配置文件、侧车状态库与日志默认保存在 `%USERPROFILE%\.cc-switch\` 目录下（与 CC Switch 主配置同目录，也可以通过环境变量分离）。

---

## 1. 配置文件路径：`remote-sync.json`

运行 `node src/cli.js sync` 或 `install` / `start` 时会自动初始化默认配置：

```json
{
  "version": 1,
  "pollIntervalMs": 30000,
  "providerLabelFormat": "{source} · {provider}",
  "sources": [
    {
      "id": "wsl",
      "type": "wsl",
      "label": "WSL",
      "enabled": true,
      "distro": null,
      "onlyRunning": true
    }
  ]
}
```

### 顶层字段

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `version` | `number` | `1` | 固定为 `1` |
| `pollIntervalMs` | `number` | `30000` | 守护进程轮询间隔（毫秒），最低限制 `5000` |
| `providerLabelFormat` | `string` | `"{source} · {provider}"` | 写入 `proxy_request_logs.provider_id` 的格式模板，支持 `{source}` 与 `{provider}` 占位符 |
| `sources` | `Source[]` | `[wsl]` | 同步源对象数组；同 `id` 仅保留第一项 |

---

## 2. 同步源字段详解 (`sources[]`)

### 2.1 通用字段（所有 `type` 均支持）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 否 | 唯一标识符（自动规范化为 `[a-z0-9._-]`），默认由 `host` / `distro` / `path` / `type` 推导 |
| `type` | `"ssh" \| "wsl" \| "dir"` | **是** | 同步源类型 |
| `label` | `string` | 否 | UI 展示的来源名称（对应 `{source}`，最长 48 字符，如 `"GPU-01"`、`"MacStudio"`） |
| `enabled` | `boolean` | 否 | 是否启用该源，默认 `true` |
| `tools` | `string[]` | 否 | 仅采集指定工具列表（如 `["claude", "codex", "agy"]`），不设或 `null` 表示全部 12 类 |
| `env` | `Record<string, string>` | 否 | 传递给采集器的自定义工具主目录环境变量（如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`） |

### 2.2 SSH 源 (`type: "ssh"`)

```json
{
  "id": "gpu-server",
  "type": "ssh",
  "label": "GPU Server",
  "enabled": true,
  "host": "gpu01.internal",
  "user": "dora",
  "port": 22,
  "identityFile": "C:/Users/doras/.ssh/id_ed25519",
  "sshOptions": ["ProxyJump=bastion.internal", "ServerAliveInterval=10"],
  "timeoutMs": 45000,
  "maxBytesPerTick": 16777216,
  "tools": ["codex", "claude", "agy"],
  "env": {
    "CODEX_HOME": "/data/dora/.codex"
  }
}
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `host` | `string` | **是** | 目标主机名、IP 或 `~/.ssh/config` 中配置的 `Host` 别名 |
| `user` | `string` | 缺省按 SSH 配置 | SSH 登录用户名 |
| `port` | `number` | `22`（或 SSH config） | SSH 端口 (`1`–`65535`) |
| `identityFile` | `string` | 缺省按 SSH agent | 私钥路径（对应 CLI `--key`） |
| `sshOptions` | `string[]` | `[]` | 附加给 `ssh` 的 `-o` 参数列表（插件已内置 `BatchMode=yes` 与 `ConnectTimeout=8`） |
| `timeoutMs` | `number` | `45000` | 单次 SSH 轮询超时毫秒数（最小 `3000`） |
| `maxBytesPerTick` | `number` | `16777216` (16 MB) | 单轮最大回传字节（最小 `65536`）；超出部分将在下一轮（守护模式间隔 1.5s）自动追平 |

### 2.3 WSL 源 (`type: "wsl"`)

```json
{
  "id": "wsl-ubuntu",
  "type": "wsl",
  "label": "WSL",
  "enabled": true,
  "distro": "Ubuntu-22.04",
  "user": "dora",
  "onlyRunning": true
}
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `distro` | `string \| null` | `null`（全部运行中） | 指定发行版名称；`null` 表示自动遍历所有匹配发行版 |
| `user` | `string` | 自动扫描 `/home/*` | 仅采集指定 Linux 用户名 |
| `onlyRunning` | `boolean` | `true` | `true` 时只扫描 `wsl -l -q --running` 中处于运行状态的发行版，不唤醒休眠 VM；传入 `--include-stopped` 可临时扫描已停止发行版 |

### 2.4 本地/挂载目录源 (`type: "dir"`)

```json
{
  "id": "workstation-bak",
  "type": "dir",
  "label": "Workstation",
  "enabled": true,
  "path": "Z:/remote-home-mirror"
}
```

---

## 3. CLI 添加多主机示例

```powershell
# 示例 1：使用 ~/.ssh/config 中已配好 ProxyJump 的 Host 别名
node src/cli.js add-ssh cluster-a100 --label "A100 Cluster"

# 示例 2：显式指定端口、私钥与工具子集，并透传 OpenSSH -o 选项
node src/cli.js add-ssh ubuntu@10.0.8.12 --port 2222 --key C:\Users\you\.ssh\id_ed25519 --tools codex,claude --opt StrictHostKeyChecking=accept-new --label "Prod-Build"

# 示例 3：限制单台 WSL 只同步 Ubuntu-22.04 并包含已停止状态
node src/cli.js add-wsl --distro Ubuntu-22.04 --include-stopped
```

---

## 4. 工具自定义目录环境变量 (`env`)

若远端工具日志未放在默认隐藏目录，可通过配置 `source.env` 或进程环境变量指定（支持 `~` 展开）：

| 环境变量 | 对应工具 | 默认目录 |
| --- | --- | --- |
| `CLAUDE_CONFIG_DIR` | `claude` | `~/.claude`（读取 `<dir>/projects`） |
| `CODEX_HOME` | `codex` | `~/.codex` |
| `KIMI_CODE_HOME` | `kimi` | `~/.kimi-code` & `~/.kimi` |
| `DSH_HOME` | `dsh` | `~/.dsh` |
| `PI_CODING_AGENT_DIR` | `omp` | `~/.omp/agent`（读取 `<dir>/sessions`） |
| `PI_CODING_AGENT_SESSION_DIR` | `pi` | `~/.pi/agent/sessions` |
| `ANTIGRAVITY_CLI_HOME` | `agy` | `~/.gemini/antigravity-cli` & `.gemini/antigravity` & T3 Code ACP |
| `ZCODE_HOME` | `zcode` | `~/.zcode` |
| `GEMINI_CLI_HOME` | `gemini` | `~/.gemini` |
| `COPILOT_HOME` | `copilot` | `~/.copilot` |
| `CODEBUDDY_HOME` | `codebuddy` | `~/.codebuddy` |
| `OPENCODE_DATA_HOME` | `opencode` | `~/.local/share/opencode` |

---

## 5. 本机路径覆写环境变量

用于在测试环境或便携部署模式下指定非默认数据库目录：

| 变量 | 说明 | 默认位置 |
| --- | --- | --- |
| `CC_SWITCH_CONFIG_DIR` | 覆盖整套 CC Switch 与插件默认目录 | `%USERPROFILE%\.cc-switch` |
| `CC_SWITCH_DB_PATH` | 单独覆盖目标 `cc-switch.db` 文件路径 | `<CC_SWITCH_CONFIG_DIR>\cc-switch.db` |
| `CC_SWITCH_SYNC_CONFIG` | 单独覆盖 `remote-sync.json` 路径 | `<CC_SWITCH_CONFIG_DIR>\remote-sync.json` |
| `CC_SWITCH_SYNC_STATE_DB` | 单独覆盖侧车 `remote-sync-state.db` 路径 | `<CC_SWITCH_CONFIG_DIR>\remote-sync-state.db` |
