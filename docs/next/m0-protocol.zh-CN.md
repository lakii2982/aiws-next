# M0 验证协议

> 2026-11-30 · 目的：在冻结跨仓写契约前，用**真实机制**验证 000-005 的纸面假设（000 §9 M0、R3 冻结表）。
> 判定：每个实验给出 绿（断言全过）/ 红（有反例，附证据 文件:行 或 测试名）。结果回写 `m0-results.zh-CN.md`；绿项冻结对应契约，红项修订规格后重验。

## E1 · 点火与授权（DSH-SUPERAGENT，分支 m0-verification）

| # | 实验 | 断言 |
|---|---|---|
| E1.1 | 四时刻时间线 | 真实工具装配下建根票：T1 规划态（未许可）尝试 文件写 / shell 写 / 交付 / 子派工 → **全部被拒**且有审计记录；T3 许可后同操作仅授权范围内成功 |
| E1.2 | 合同版本竞争 | 点火与改/停同刻并发 → 恰一个回执生效，其余收到"合同已变更" |
| E1.3 | 撤销与断连 | B 在跑时 A 侧 stop_mission：B 幂等接收（重放只一次）；B 断连期间写者数不报零；恢复后**先同步撤销代次再恢复**；确认前状态 = 停止待确认 |
| E1.4 | 授权矩阵 | 企业 profile → orchestrator Source 启动即 setup problem 停用；普通模式：准入名单内 ∧ auto 匹配 → accept（strength=inferred）；名单外 / auto 不匹配 → filtered |

## E2 · 存储与接管（aiws_core，NEXT，临时工作区）

| # | 实验 | 断言 |
|---|---|---|
| E2.1 | v1 兼容 | 六类 v1 任务夹具（new / in_progress+checkpoint / review / completed+artifacts / blocked / cancelled，含无事件历史）在现行 `Jobs` 下读写全过；`upgrade-schema.txt` token 不变时旧升级器候选预检通过 |
| E2.2 | 等 revision 双写 | 同锁键下模拟"新版追加 txn + 旧版直写"交错 → 检测路径可行，orphan/导入双保留可判定 |
| E2.3 | 注册窗口 | 复现"请求映射已写、JOB 未建"→ 现行重投行为可观测；"先 JOB 后映射"修复消除该窗口 |
| E2.4 | 租约语义 | 现行 `claim/renew/release` 推进 revision（证实"续租不改图版本"需专用入口）；两会话并发 → token 单向、过期方可接管 |

## E3 · 命令与事实（DSH-SUPERAGENT，分支 m0-verification）

| # | 实验 | 断言 |
|---|---|---|
| E3.1 | 意图裁决回读 | 同 ID 同摘要 → 原回执；同 ID 异摘要 → 入域事务内拒绝（非静默 duplicate）；policyChanged → 重评 epoch，旧 unavailable 不终结；查无 ≠ 失败 |
| E3.2 | 失败与重试 | failed Report 后 Assignment 仍 running；supervisor `retry_assignment` → 恰一个新 Assignment；迟到报告不改当前代；`ended.by=human` → 拒绝；旧进程未退出 → 拒绝；reassign 同票换将不建新票 |
| E3.3 | 事实流水 | Report / Attention 增删替换（含关票清除）/ stage 变化：同一 Store 事务分配流内 seq + 不可覆盖事实行 + fact_id 入 Effects；事务回滚三者皆无；ACK 丢失重放仍一条；按 7,9,8 投递 → 接收侧水位 7,7,9 |

## 执行与产物

- E1/E3：codex 在 DSH `m0-verification` 分支以 vitest 实验（`tests/m0/*.spec.ts`），结果报告 `reviews/m0-e1e3-codex.md`；**不 push**。
- E2：主会话在 aiws_core NEXT 以临时工作区脚本执行（脚本在 `Workspace/dev/m0/`，不入库），结果写入本文件对应行。
- 回写：全部轨道结束后，绿/红结论与证据写入 `m0-results.zh-CN.md`，并按绿项更新 000-005 的"待 M0 验证"标注 → 冻结对应写契约。
