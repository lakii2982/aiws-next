# 使命存储（SQLite）实现报告 — build-store-kimi

分支：`feat/aiws-next-store` · 提交：`feat(mission): implement SQLite mission store with tests`
范围：仅 `src/mission/store.ts`（桩 → 实现）与 `tests/mission/**`（新增 9 文件）。`contracts.ts` 未改。

## 接口实现清单（MissionStoreApi 全 34 项）

| 分组 | 方法 | 实现要点 |
|---|---|---|
| 生命周期 | `close` | 关闭 `DatabaseSync` 连接 |
| 使命/图 | `createMission` / `getMission` / `listMissions` / `setMissionStatus` | grant 入 `grants` 表（grantId 为空自动编号 `G-n`）；missionId `MISSION-000n`、shortCode `M-0n`；revision=1、graphRevision=0，落首信封 `planned`。precheckOk 存 `kv` 表 |
| | `getNode` / `listNodes` | nodes 表按 missionId 索引 |
| | `reviseGraph` | 顺序：requestId 重放 → graphRevision CAS（STALE）→ 活跃租约 epoch 校验（LEASE_REQUIRED）→ nodeVersions 逐节点校验（STALE）→ 边引用存在（INVALID）→ DFS 无环（INVALID）→ 全量目标态 upsert/delete，受影响节点 graphRevision 置新值 → bump revision+graphRevision，回执存 `missions.last_graph_request_id/receipt` |
| 事件/事实 | `readEvents` | txn 单调、sinceTxn 游标、limit+1 探测 `nextCursor` |
| | `appendFact` / `watermark` | factId 唯一；同 factId 重放返回原回执 + `duplicate:true`；stream 取 `payload.stream` 否则 factId 前缀；received_seq 取 factId 末段数字（DSH 原事务分配的流序号，001 §3），无数字后缀回退 MAX+1；水位 = 从流最小已见序号起的连续前缀（重算实现） |
| 意图 | `recordIntent` / `setIntentState` / `queryIntent` | 同 ID 同 digest 返回原记录；异 digest 抛 CONFLICT；history 追加 `{at,state,reason?}`；mission 存在时随 `intent_submitted` 信封 bump revision |
| 租约 | `takePlanningLease` / `renewLease` / `releaseLease` | take：无活跃租约或已过期才可取，epoch=旧+1（首 1），冲突 CONFLICT；renew 校验 epoch+session+未过期，更新 cursor/expires，只 bump revision；release 校验后清空持有者但保留 epoch 行（保证 epoch 严格单向） |
| 撤销 | `revoke` / `revocationEpoch` | revocations 表 per-mission epoch 递增；导出 `assertNotRevoked(store, missionId, epoch)`，current > epoch 抛 REVOKED（002 §3 五个校验点的统一入口） |
| 池/执行者 | `upsertPool` / `getPool` / `listPools` | pools 表，concurrencyCap 单列 |
| | `bindExecutor` / `executorBinding` | kv 表 `binding:<id>` |
| | `reserve` | 事务内：requestId 幂等 → 惰性回收过期 reserved → 池校验 `occupied+slots ≤ cap`（occupied = bound/launched 恒占 + 未过期 reserved；OVERBOOKED）→ 使命校验 `已耗(settled 之 estCost)+在途(活跃 estCost)+本次 ≤ budget.attempts`（OVERBOOKED）→ 插入 `reserved` |
| | `bindRun` / `settleRun` / `releaseReservation` | 仅 reserved 且未过期可 bind；bound/launched 可 settle（记 actual、放槽）；任意未终态可 release；非法前态一律 INVALID |
| | `recordExecutorOutcome` / `getExecutorProfile` | attemptsByType 累加，completed 才计 successByType；附加 `beginInflight`/`endInflift`（±1，下限 0） |
| 投影 | `foldAt` | 取 `ts ≤ at` 且 txn 有序的全部信封重放，返回末信封快照 `{mission, nodes}`；无信封/无使命 NOT_FOUND |
| 合同/卡片 | `setContract` / `setCardRef` / `setPreferences` | 写 mission + 信封（contract_proposed/amended、note） |
| 预检 | `recordPrecheck` | kv 存结果；信封 `precheck_failed`（带 problems）或 note |

事务：全部写操作单连接 `BEGIN IMMEDIATE`/`COMMIT`，异常 `ROLLBACK`，支持嵌套（savepoint 语义 via depth 计数）。PRAGMA `journal_mode=WAL; synchronous=FULL`，风格对齐 `src/app/store.ts`（未 import 未修改）。

## 测试结果

- `pnpm typecheck`（tsc --noEmit）：**通过**。
- `pnpm vitest run tests/mission`：**8 文件 42 测试全绿**（真实输出 `Test Files 8 passed (8) / Tests 42 passed (42)`）。
  - events.spec：信封 txn 单调 + revisionAfter、readEvents 三分页游标、未知使命。
  - graph.spec：双连接同库 CAS 一胜一败（STALE）、成环 INVALID、悬空边 INVALID、nodeVersions 不匹配 STALE、requestId 重放原回执且不重复生效、lease epoch 不符 LEASE_REQUIRED、释放后拒写。
  - lease.spec：epoch 首 1 且单向、活跃期 take 冲突、过期接管、旧 session/旧 epoch renew 拒绝、renew 只 bump revision 不动 graphRevision。
  - intents.spec：同 digest 幂等、异 digest CONFLICT、状态机 history。
  - facts.spec：7/9 水位停 7、补 8 到 9、factId 重放 duplicate、payload.stream 覆盖、流间独立。
  - reservations.spec：2+2>3 拒 / 2+1=3 过、requestId 幂等不占槽、使命最后一次 attempt 双池一成一败（OVERBOOKED）、TTL 只回收 reserved（bound 过期仍占槽直至 settle）、非法前态 INVALID。
  - revocation.spec：epoch 递增、assertNotRevoked 当前代通过/旧代 REVOKED、dispatch 校验点模式。
  - fold-at.spec：按 ts 折叠到目标时刻快照、过早 NOT_FOUND；执行者画像累加与 inflight ±1 下限、绑定往返。
- 全量 `pnpm vitest run`：81 文件中 52 个文件级失败为**分支既有问题**（用 `git stash` 在干净树上复现，同批文件同样失败），与本次改动无关；`tests/mission` 之外未触碰。

## 与契约/规格的偏差及裁定

1. **received_seq 来源**：契约未定义。按 001 §3「流序号由 DSH Store 原事务分配」取 factId 数字后缀；无后缀时回退 per-stream MAX+1。这是 7/9→水位 7 语义成立的唯一自洽读法。
2. **水位锚点**：从流最小已见序号起算连续前缀（001/002 的「迟到旧代进历史桶」），而非从 1。若从 1 算，首见即 7 时水位为 0，与任务书「收到 7、9 时 watermark 停 7」矛盾。
3. **foldAt 实现**：信封行内保存 post-write 快照（`events.snapshot`），折叠 = 重放 `ts≤at` 信封取末态，而非从业务事件 payload 推导状态（规格未定义事件→状态的推导规则）。行为等价于按 ts 重放的快照。
4. **snapshot 列**：`events` 表额外含 `snapshot` TEXT 列（契约外存储细节）；`EventEnvelope` JSON 本身不变。
5. **Envelope 覆盖范围**：使命域写（createMission/reviseGraph/租约/状态/合同/卡片/偏好/预检/撤销/recordIntent）各落一封；池预留与意图裁决属跨使命/AIWS 侧操作，不落使命信封（规格 004 的 reservations 为独立 append-only 流，本版未建其信封表）。
6. **`launchRun(reservationId)`**：契约外辅助方法，补齐 bound→launched 迁移（状态机完整）。
7. **`beginInflight`/`endInflight`**：契约外辅助方法，inflight ±1（下限 0），由调用方括住 run 生命周期。
8. **构造函数**：`new MissionStore(dbPath, options?)`，options 含 `leaseTtlMs`（默认 30s）与可注入时钟 `now()`——仅为 TTL/过期测试的确定性，默认行为不变。
9. **`assertNotRevoked`**：按任务书导出为独立函数（参数为 `Pick<MissionStoreApi,'revocationEpoch'>`），reviseGraph 内部不内联撤销校验（撤销是 mission 级、由调用方在准入/启动/恢复/重试/交权五点调用）。
10. **MissionRecord 无 integrity 字段**：契约将 `integrity?: 'corrupt'` 放在 NodeRecord；corrupt 只读拒写语义随节点级 doctor 功能，M2 未实现（raise CORRUPT 的入口未挂）。

## 遗留风险

- **多进程并发**：CAS/占用校验依赖单连接事务内的读改写；跨进程写同一库文件靠 SQLite 文件锁 + BEGIN IMMEDIATE 串行化，正确但非高并发设计（与 001 单写者租约语义一致）。
- **foldAt 存储成本**：每信封一份全量快照，长使命事件流下 `events` 表膨胀快；后续可按 txn 区间做快照分级。
- **过期 reserved 惰性回收**：仅在 reserve/bind/settle/release 入口 reap；无后台清扫，查询侧（若有 listReservations 类 API）需自带未实现。
- **intent 重评（policyChanged 新 evaluation epoch）**：状态机 history 已能承载，但契约无 epoch 字段，未实现「历史 accept 不复活」的显式门禁（002 §8 测试项 2 的部分语义）。
- **图补丁并发下的节点中断收敛**（001 §5 第 4 条读侧重放）依赖本实现单事务内节点投影原子写入，未实现「节点投影延迟写入+读侧重放」的复杂路径。
- 全量测试套件 52 个既有文件级失败（干净树可复现）建议另行排查，不在本任务范围。
