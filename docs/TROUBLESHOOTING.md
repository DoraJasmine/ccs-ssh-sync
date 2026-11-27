# 常见问题排查 (Troubleshooting)

---

## 1. SSH 连接与远端采集排查

### Q1：`SSH exited with code 255: Permission denied` 或连接卡住
插件调用系统 OpenSSH 时固定携带 `-o BatchMode=yes -o ConnectTimeout=8`，确保后台无人值守时不弹出交互密码框导致守护进程挂起。请先在 PowerShell 手动验证：

```powershell
ssh -o BatchMode=yes -o ConnectTimeout=8 <user>@<host> "python3 --version || node -v"
```

- 如果提示输入密码或 passphrase：
  1. 配置密钥无密码免密登录，或启动 Windows **OpenSSH Authentication Agent (`ssh-agent`)** 并将私钥通过 `ssh-add` 托管；
  2. 或通过 `--key <路径>` 指定无口令部署私钥。
- 如果 `python3` 与 `node` 均未在默认非交互 `PATH` 中，请确认远端 `/usr/bin/python3` 或安装位置已加入 `/etc/profile` / 默认 `$PATH`。

### Q2：单轮 SSH 拉取存在 `deferred` 文件（未一次性同步完）
这是 `maxBytesPerTick`（默认 16 MB/轮）保护机制的正常表现，优先保障最新会话先入库且避免超时。
- **命令行**：`node src/cli.js sync` 会自动连续运行多轮（最多 30 轮），直到 `deferred = 0`。
- **守护进程**：后台服务检测到 `deferred > 0` 时会自动把下一轮等待从 30s 缩短为 1.5s，数秒内自动追平。

---

## 2. 数据去重、速率/耗时/成本异常排查

### Q3：同一批记录在 CC Switch 里被计算了两次（如 `WSL · ...` 与 `wsl-ssh · ...`）
通常是因为**同时开启了 `type: "wsl"` 与指向同一台 WSL 用户的 `type: "ssh"`**。
两个源的 `source.id` 不同，生成的 `provider_id`（`WSL · Codex` 与 `<SSH标签> · Codex`）不同，因此都会被写入。

**解决方法**：保留其中一个即可，建议关闭其中一个并清理重复来源的数据：

```powershell
# 停用 ssh-wsl（或停用 wsl），然后仅按该源 ID 安全清除已入库的重复行
node src/cli.js disable <重复的source_id>
node src/cli.js reset --source <重复的source_id> --yes
```

### Q4：为什么 Antigravity / Kimi / Claude 少数历史记录仍显示 `速率 —`、`耗时 —` 或费用 `$0`？
请从以下几类情况排查：
1. **刚刚升级插件代码或拉入历史会话**：执行 `node src/cli.js restart` 与 `node src/cli.js sync`，插件会在检测到旧格式游标时触发一次性回填（`enriched`）。
2. **Antigravity 会话缺少配套 `.db`**：若旧会话的 `~/.gemini/antigravity*/conversations/<session_id>.db` 已被本地清理，仅凭 JSONL 无法恢复原生 Protobuf 耗时和子模型名，此时该条记录保持原有字段是正常现象。
3. **费用显示 `$0`**：
   - 在 `cc-switch.db` 的 `model_pricing` 表中尚无该模型定价记录（例如某些内部测试代号或尚未建表的新模型）；
   - 请求本身的 `status_code = 499`（用户/客户端中止，Token 为 `0`）或厂商上报 `cost_multiplier = 0`；
   - 若 CC Switch 更新后新增了该模型的 `model_pricing`，只需运行一次 `node src/cli.js backfill-costs` 即可补算历史 `$0` 记录。

### Q5：我在 CC Switch 里手动执行了“重建/清除本地某工具用量”，会影响插件同步的数据吗？
不会误删，但反过来请注意：
- **CC Switch 的「重建本地用量」**仅清理原生本地源（如 `codex_session`），不删除 `data_source = 'remote_sync'`，这是刻意保护的。
- **若整库 `cc-switch.db` 被删或重置为空库**：插件会在下一次 `sync` 时自动识别账本与主库的不一致（`dbResetDetected = true`），清空旧游标并完整回填全部分片。

---

## 3. 后台守护进程与数据回滚

### Q6：如何确认后台进程真的在工作？查看日志在哪？
```powershell
node src/cli.js status
Get-Content "$env:USERPROFILE\.cc-switch\logs\remote-sync.log" -Tail 40 -Wait
```

### Q7：如何彻底安全地卸载或撤回插件写入的数据？
`reset` 操作会在删除前使用 SQLite `VACUUM INTO` 对整个 `cc-switch.db` 生成一致性备份到 `%USERPROFILE%\.cc-switch\backups\`：

```powershell
# 1. 仅清理所有插件导入的 remote_sync 数据（本机数据绝对保留）
node src/cli.js reset --yes

# 2. 若需完全停用自启服务
node src/cli.js uninstall
```
