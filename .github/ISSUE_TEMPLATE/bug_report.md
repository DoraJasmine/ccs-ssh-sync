---
name: Bug Report
about: 报告数据采集缺失、同步报错、费用差异或守护进程异常
title: "[Bug] "
labels: bug
---

## 问题描述
请简要描述遇到的问题（例如：某工具未同步到数据、延迟/成本与 CC Switch 原生不一致、SSH 连接异常等）。

## 环境信息
- **Windows / Node.js 版本** (`node -v`)：
- **CC Switch 版本**：
- **数据源类型** (`ssh` / `wsl` / `dir`)：
- **远端系统与运行环境**（如 Ubuntu 22.04 + Python 3.10）：
- **相关工具名称**（如 `claude` / `codex` / `agy` / `kimi` 等）：

## 复现或排查输出
1. 运行 `node src/cli.js status` 的输出（请脱敏主机 IP/用户名等隐私信息）：
```text

```
2. 最近日志片段（`%USERPROFILE%\.cc-switch\logs\remote-sync.log`）：
```text

```

## 期望行为
你预期应该采集或展示成什么结果？
