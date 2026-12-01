# 001 · 任务图与事件存储规格（AIWS）v2

> 状态：草案 v2 · 2026-11-30 · 上游：[000](000-ai-workbench.zh-CN.md) §4 · R2 修订：事务信封、单快照、外来写入吸收、三版本分离、token 不动
> **v7 宿主变更**：实现靶子从 aiws_core（Python）改为 dsh-superagent 插件内使命存储（TypeScript，跑在 DSH Store 上）。本稿协议（事务信封、三版本、租约、图 CAS、意图状态机）语言无关，全部保留；`upgrade-schema.txt` 相关条目仅适用于 aiws_core 标准版，与插件无关。
> 范围：`engine/aiws/orchestration/` 新模块 + `jobs.py` 最小改动。

## 1. 存储布局

```
.workspace/
  jobs/JOB-<n>/job.json      # 唯一兼容快照：v1 字段全集 + orchestration + applied_txn（原子替换）
  jobs/JOB-<n>/events.jsonl  # 事务信封流（append-only，真相）
```

**使命 = `kind=goal` 的普通 job**（`JOB-<n>`），mission_id 复用其 JID，不设 `missions/` 目录。无 state.json（并入 job.json，消灭双视图分叉）。

## 2. 字段规格

### 2.1 v1 字段

原样保留，`schema_version` 恒为 1。**M1 不改 `engine/upgrade-schema.txt`**——保持 `employee-additive-v1` token，旧启动器照常接受（R2 codex #1 结论：改 token 需旧程序先理解，做不到）。

### 2.2 orchestration 可选字段（全部可缺省）

| 字段 | 说明 |
|---|---|
| `mission_id` / `parent_id` / `edges[]` / `kind` / `priority` / `deadline` | 结构字段（归属**使命事务**） |
| `phase` | 九态（§2.3），缺省由 status 反推 |
| `executor_expected` | 期望执行者画像 ID |
| `pool` | 派单池提示（余额在 004） |
| `attempts[]` | `{n, executor, dsh_assignment_id, run_ids[], started_at, ended_at, outcome, report_ref}`——**DSH 原生 ID 与外部 run ID 分开存**（codex：一 Assignment 可有多个 CLI run） |
| `orchestrator_binding` | `{planner_session, lease_epoch, consumer_cursor}`（使命节点专用） |
| `card_ref` | `{platform_message_id, detached}`（005 卡片） |
| `preferences` | `{preferred_executors[], avoid_executors[]}`（用户自然语言偏好，003 §6 约束输入） |
| `contract_version / ignite_at / ignition_mode` | 合同与点火持久化字段（005 §5；倒计时/宽限仅门控类使命存在，v6） |
| `short_code` | 使命短编号 `M-<nn>`（卡片显示与短语路由，005 §3） |

### 2.3 phase ↔ status 投影

| phase | status | 备注 |
|---|---|---|
| planned / claimable | new | |
| claimed / running / failed | in_progress | failed 使命仍活跃，truth 在 phase |
| blocked | blocked | 待人消息解锁（v1 语义） |
| review | review | |
| completed | completed | |
| superseded | cancelled | 机器替代；人停单仍是 `cancelled` 的 v1 原义 |

`corrupt` 不是 phase，是**存储完整性标志**（`orchestration.integrity = corrupt`），只读拒写、`orchestra doctor` 报告。

## 3. 事件流：事务信封（R2 codex #1 修复）

**一行 = 一个逻辑事务**，单次 append + fsync 原子落地；半行即整个事务作废（截尾）。

```json
{"txn": 42, "ts": "...", "actor": "planner", "actor_kind": "planner|adapter|worker|system|human",
 "events": [{"type": "replanned", "human_summary": "换 Codex 接手节点 #3", "payload": {...}}],
 "causal": {"fact_id": "dsh1:T-9:3", "prev_txn": 41}, "revision_after": 12}
```

- `human_summary ≤60 字`：**所有进度类事件必填**（卡片与账单的数据源，R2 双侧要求）。
- `fact_id = <实例>:<聚合类型><ID>:<流序号>`——流序号由 **DSH Store 原事务分配**（002 §5），AIWS 按流维护连续水位；同 fact_id 重放返回原回执。
- 事件类型表：`baseline_import / planned / replanned / intent_submitted / intent_dispatched / intent_rejected / claim / started / heartbeat / artifact_saved / checkpoint / report_received / acceptance_requested / acceptance_passed / acceptance_rejected / completed / failed / timed_out / executor_switched / scope_violation_blocked / quota_snapshot / attention_set / attention_cleared / superseded / note / precheck_failed / contract_proposed / contract_amended / ignited / mission_paused / mission_resumed / budget_halted / mission_closed`。
  - 后 8 个为**使命级状态事件**（8 态卡片的状态机驱动源，005 §3/§12；R3 antigravity 补齐）。
  - **`executor_switched` 与重试分开**（账单"换将 x 次"统计口径，R2 antigravity #4）；`scope_violation_blocked` 独立（"拦截 n 次越界"）。
  - 每个事件类型的最小 payload 清单在实现 PR 的 fixtures 中固化；`replanned` 必须带**诊断便签**（幽灵节点数据源）。

## 4. 写协议与崩溃修复

写一个 job（锁内）：校验 `revision` → 追加事务行 + fsync → 由内存态原子替换 `job.json`（写入 `applied_txn`）→ 释放锁。

| 崩溃现场 | 修复（读路径自愈，锁内） |
|---|---|
| txn 已落盘、job.json 未替换（applied_txn < 末 txn） | 折叠缺失 txn 重建 job.json；记 `note` repair |
| 尾行半截 | 截断到最后完整 txn（半事务整体丢弃） |
| txn 号空洞/乱序 | `integrity=corrupt`，只读 + doctor 报告 |
| job.json 丢失 | 全量折叠重建 |
| **外来写入**（旧入口直接改 job.json，revision 前进但无对应 txn） | 锁键两代统一；先折叠自身未应用 txn，再 `baseline_import` 吸收外来状态；两者冲突（同 revision 两笔写，R3 codex 回归1）→ **双保留**：外来状态入库 + 冲突 txn 标 `orphaned` + doctor 报告；注册流程先落 JOB 再写请求映射（消除"只剩映射"窗口） |

重放铁律：只重建状态，不重写业务字节、不发布、不派工。

## 5. 三版本与图事务（R2 codex #2 修复）

- `revision`：任意写入递增（含租约续期、checkpoint）。
- `graph_revision`：**仅结构变更递增**（节点增删、边变、kind/scope 变）；租约命令不碰它 → 续租不再误伤意图。
- `applied_txn`：快照对应的最后事务号。
- **规划租约专用命令**（不走 claim_job）：`take_planning_lease(mission, epoch)` / `renew(epoch, consumer_cursor)` / `release(epoch)`——单写者语义，绑定 planner 会话与游标，只 bump `revision`。
- `revise_task_graph(mission_id, patch, expected_graph_revision, node_expected_versions{build}, lease_epoch, request_id)`（**带租约**：epoch 不符即拒，旧会话延迟改图无新副作用，R3 codex 回归2）：
  1. 取 mission 锁（**锁序：mission → node，单向；同锁只取一次**）；
  2. CAS `expected_graph_revision`；校验无环、节点存在、patch 内节点前置版本匹配、scope 在授权内；
  3. mission 事务：结构字段 + 图补丁（全量目标态）；bump graph_revision；
  4. 节点投影延迟写入（各自锁），节点失败 → 读侧按 mission 补丁重放收敛（幂等）。
  5. 同 request_id 返回原回执。
- **结构字段只由使命事务写**；节点运行字段（phase/attempts/assignment 镜像）只由节点事务写——两域不交叉，根治"根锁内覆盖节点验收"（R2 codex #2 例二）。

## 6. v1 兼容与迁移

- 读：无 orchestration = 合法 v1。
- 旧写者：revision 乐观锁强制重读；外来写由 §4 `baseline_import` 吸收。
- 迁移 PR：为活跃 job 写 `baseline_import` 首事务（含完整状态、原 revision、产物引用与哈希）；**`create` 幂等重试遇"映射在、JOB 不存在"时按 payload 自愈重建**（M0 E2.3：单纯调序会产生对偶的重复建 JOB 窗口）；六类旧任务夹具各验升级/中断重跑/回退读/回退写/再升级。
- 任务权威：仅本地权威；飞书 active 工作区走原路径并标注"工作台版未接管"。

## 7. 派生索引

M2 不建多表（antigravity M2 砍单）：看板直接读 mission 快照 + 节点列表。M3 起建 `tasks/pools/executors/intents` 四表（字段见 R2 前稿），可整体重建。

## 8. MCP 工具面（错误码沿用现有 `INVALID_ARGUMENT / NOT_FOUND / CONFLICT`）

| 工具 | 参数要点 | 回包 |
|---|---|---|
| `register_task_graph` | goal、根节点、acceptance、预算、request_id、首租约（planner session + epoch） | `mission_id, revision, graph_revision, lease`；同 request_id 幂等回执 |
| `revise_task_graph` | §5 参数（含 lease_epoch） | 新 `graph_revision` + 受影响节点 + 待派项游标；`CONFLICT` 带当前版本 |
| `read_events` | mission/job、since_txn、limit | txn 页 + `next_cursor` |
| `report_event` | fact_id、事件体 | 已落盘 `{txn, received_seq, watermark}`（连续水位）；已知 fact_id 原回执；同 ID 异载荷 `CONFLICT` |
| `query_intent` | intent_id | 意图状态机当前态 + 有序裁决历史（002 §2） |
| `fold_events` | mission、t、include_quota | 时刻 t 的折叠态（005 §5） |
| `board_query` | 过滤、分页 | M3 起提供；M2 无 |
| `pool_status` / `executor_profile` | id | M3 起提供 |

业务处置（filtered/needs_human/unknown）与传输未知分开编码，不塞进 error 码。

## 9. 测试清单

1. 事务信封四崩溃现场 + 外来写入吸收（回退写不丢）。
2. 续租不 bump graph_revision；意图不因续租失效。
3. 图事务：并发一胜一败、成环拒绝、节点前置版本冲突、节点中断后收敛。
4. 迁移：六夹具 × 五操作；token 未变、旧启动器能装新工作区。
5. 幂等：同 fact_id、同 request_id 重放。
