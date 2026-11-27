# 贡献指南 (Contributing)

感谢你对 `ccs-ssh-sync` 的关注！欢迎通过 Issue 和 Pull Request 一起扩展支持的 AI 编程工具、改进增量性能或优化跨平台兼容。

---

## 1. 开发原则与安全红线

在本仓库提交改动时，请务必遵守以下原则：

1. **零第三方运行依赖**
   - 所有生产代码仅依赖 Node.js `>= 22.13` 内置模块（`fs`、`path`、`zlib`、`crypto`、`child_process`、`node:sqlite` 等）。
   - SSH 远端探针（[ssh-probe.py](src/sources/ssh-probe.py) 与 [ssh-probe.js](src/sources/ssh-probe.js)）同样严禁引入第三方包，确保开箱即跑在极简服务器与容器上。
2. **尊重 `cc-switch.db` 数据主权**
   - 严禁创建非原生表、视图或触发器，严禁删除、修改 `data_source != 'remote_sync'` 的任何本机或其它来源记录。
   - 所有写入列必须在运行时通过 `PRAGMA table_info(proxy_request_logs)` 动态筛选交集，不假定固定列数。
3. **双端一致性（Local/WSL 与 SSH Probe）**
   - 新增或修改工具文件发现路径、扫描深度或伴随文件签名逻辑时，必须**同步更新**以下三处收集器并保持 `relPath` / 字段结构一致：
     - [src/sources/local-wsl.js](src/sources/local-wsl.js)
     - [src/sources/ssh-probe.py](src/sources/ssh-probe.py)
     - [src/sources/ssh-probe.js](src/sources/ssh-probe.js)

---

## 2. 如何新增一个 AI 工具解析器

以新增工具 `mytool` 为例：

1. **注册工具描述**：在 [src/tools.js](src/tools.js) 的 `TOOLS` 中添加条目（`id`、`appType`、`providerLabel`、`envVar`、`scanMode`：`delta` / `full` / `sqlite`、`roots` 或 `files`）。
2. **编写 Parser**：在 `src/parsers/mytool.js` 实现 `parseMytoolFile(fileDelta, ctx)`，返回：
   ```js
   {
     records,         // 新增日志记录数组（requestId 格式：remote:<sourceId>:<appType>:<uniqueId>）
     enrichRecords,   // 同文件后续流式追加/二次富化记录数组（可为空数组）
     nextByteOffset,  // 本次已消费的安全完整字节偏移
     nextLineOffset,
     nextParserState, // 可序列化状态（如缓存状态或 JSON 字符串），用于游标升级与增量合并
   }
   ```
   并在 [src/parsers/index.js](src/parsers/index.js) 注册。
3. **接入三端发现器**：在 `local-wsl.js`、`ssh-probe.py`、`ssh-probe.js` 添加目录扫描逻辑，并保持 `requestId` 确定性与幂等性。
4. **补充单元测试**：在 [test/zstd-and-parsers.test.js](test/zstd-and-parsers.test.js) 添加格式解析与增量边界测试，确保与 CC Switch 原生费用/Token 语义（`LEGACY` / `TOTAL` / `FRESH`）一致。

---

## 3. 本地验证与提交规范

提交 PR 前请在本地完整运行：

```powershell
# 运行全量测试（Pricing、Parsers & Protobuf/Zstd、同步与更新升级韧性）
node --test test/pricing.test.js test/zstd-and-parsers.test.js test/sync-and-update-resilience.test.js

# 语法校验（含 Python 探针检查）
node --check src/cli.js
node --check src/sync-engine.js
node --check src/sources/ssh-probe.js
# 若本机含 Python 3 或 WSL：
python3 -m py_compile src/sources/ssh-probe.py
```

Commit 信息推荐使用简洁清晰的语义化描述（如 `feat: ...`、`fix: ...`、`docs: ...`、`test: ...`）。提交前请检查 `git status`，确保没有把本地临时生成的 `scripts/launch-hidden.vbs`、`.db`、`.log` 或 `__pycache__/` 提交进仓库。
