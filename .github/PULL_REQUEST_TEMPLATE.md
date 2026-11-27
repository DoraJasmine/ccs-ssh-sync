## 变更摘要
请简要说明本 PR 解决的问题或新增的能力。

## 关联 Issue
- Closes #

## 检查清单
- [ ] 无新增第三方运行依赖（保持 Node.js >= 22.13 标准库）
- [ ] 若新增/修改工具发现规则，已同步更新 `local-wsl.js`、`ssh-probe.py` 与 `ssh-probe.js`
- [ ] 未对 `cc-switch.db` 写入非标准表/触发器或修改 `data_source != 'remote_sync'` 行
- [ ] 已运行全部测试并全部通过：`node --test test/pricing.test.js test/zstd-and-parsers.test.js test/sync-and-update-resilience.test.js`
- [ ] 如涉及配置/支持列表变化，已同步更新 `README.md` / `docs/`
