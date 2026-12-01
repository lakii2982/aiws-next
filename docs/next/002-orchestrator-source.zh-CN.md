# 002 · Orchestrator Source 与派生授权规格（DSH）v2

> 状态：草案 v2 · 2026-11-30 · 上游：[000](000-ai-workbench.zh-CN.md) §3 · R2 修订：使命先建票后建、意图状态机、授权上限模型、撤销代次、supervisor 重试、流序号事实
> 范围：DSH-SUPERAGENT 新增 orchestrator bundle。

## 1. Source 定义与点火时序（R2 codex #8 修复）

- kind `orchestrator`，专属 bot 身份；**普通模式 only**（enterprisePilot 启动即 setup problem 停用；M0 验证"普通允许 / 企业拒绝"两条路径）。
- **四个时刻的次序**（R2 codex #8；不改 DSH「Eval accept 必建票」的领域铁律）：

```
T1 合同预览  飞书 Trigger → Eval(人) → 根 Ticket + Mandate（DSH 原生行为不变）
             → 根 Worker 以「规划只读」形态启动：起草合同、预检；无写工具
T2 合同落地  L1 作战合同卡（出卡不过派工闸门）
T3 执行许可  点火(倒计时/显式) → 写入口校验「本版合同已许可」→ 根 Worker 获得写工具
T4 首次写入  只在 T3 之后可能发生；根 Worker 与 planner 派单均以此为界
```

- **合同由 planner（持租约）起草与定稿**；根 Worker 在 T1 只做**只读预检采集**（只读文件视图、不执行任何 prepare 写操作），其产出作为 planner 输入——避免"起草者与拆单者割裂"（R3 antigravity）。
- 根 Worker 的写工具按许可**动态授予**（规划态预设无写工具；点火是唯一许可入口）；倒计时到点与人同刻改/停**争同一合同版本号**，单次结果 + 回执为准。
- **可逆类自动点火（v6 用户裁定）**：Policy 可配置自动点火——可逆类使命（独立 worktree + 本地写 + 本地检查）T2 合同卡为**通知**，T3 立即生效：无等待窗、无宽限窗、无重启补发问题（点火即发车，不存在 pending 点火态）；**门控类**（发布/合并/删除/共享工作区/跨 >2 仓）保持四时刻显式批准。
- **T4 写入口逐点验证**：会话工具守卫、CLI 启动/续跑、交付、子意图提交——全部校验"本版合同已许可 + 当前代次"；恢复与重放同样过检（R3 codex 回归2）。
- 子节点意图仍走 orchestrator Source → Eval(派生授权) → 子 Ticket（§2）。

## 2. 意图契约与生命周期

```json
{"intent_id": "I-<hash(mission_id,node_id,ticket_gen)>", "digest": "<归一化载荷 hash>",
 "mission_id": "JOB-3", "node_id": "JOB-9", "ticket_gen": 1,
 "node": {...}, "auth": {"grant_ref": "G-…", "root_ticket": "T-9"}}
```

- **ticket_gen = 建票代次**：仅当需要**新票**时递增（范围/授权变化）；同票换将与重试**不递增、不新建票**（走 §6 命令）——建票 ID 与意图 ID 不被重试复用，杜绝"一次失败既换 Assignment 又另开票"（R3 codex 回归3）。不是 graph_revision：无关改图不误伤意图。
- 适配器发送前**断言 payload 归一化一致**（同 intent_id 必同 digest），且**归一化摘要在 DSH 入域事务内持久比对**（实测：Intake 同 ID 异载荷会静默 duplicate——适配器侧断言之外，接收端必须在入域事务比摘要：同键同载荷回放原回执，同键异载荷拒绝，R3 codex 回归3）。
- 映射：`intent_id → Trigger.id → threads[0]`（一意图一票，mission 只作**不路由**的 Correlation 元数据，防订阅扇出）。

**意图状态机（AIWS 侧，`query_intent` 读取）**：

```
submitted → accepted(ticket_id) → [ticket 生命周期见 003]
          → filtered(code)          # 终态，带审计
          → rejected(code)          # 终态
          → needs_human(expansion)  # 待扩权（AIWS 记录 + L2 卡，非 DSH DecisionKind）
          → unknown                 # 查询不到 ≠ 失败，不改 ID 重投
query_intent 返回须区分：已存待评 / 超时终结 / 重评中 / 查无记录 / 查询不可用——五者处置不同（R3 codex 回归3）
policyChanged 重评：产生新 evaluation epoch，旧 unavailable 不终结新评估；回包含有序裁决历史
```

重投纪律：同 intent 重投返回"历史票 + **当前**是否可执行"（stage/当前 Assignment），**绝不用历史 accept 复活旧授权**。

## 3. 派生授权（v2：根 grant 是上限，不是身份）

**Grant 结构**（随使命登记，AIWS 持久化，签发人=授权飞书用户）：

```json
{"grant_id": "G-7", "operator": "feishu:ou_…", "root_ticket": "T-9",
 "repos": ["aiws_core"], "paths": ["engine/aiws/**"],
 "actions": {"read": true, "write_local": true, "create_pr": true, "publish": false},
 "budgets": {"attempts": 12, "wall_clock_h": 48, "tokens_est": 800000},
 "machine_retry": true, "stop_rights": ["requester", "policy:admins"]}
```

- **子票的 strength 由本次 Eval gate 决定**（orchestrator bot 至多 inferred），根 grant 只约束**上限**：动作权限包含、路径收窄（空路径=继承根，根空=整仓但不外扩）、预算不超、仓库属于授权集、Policy 版本仍持有（R2 codex #4）。
- 目标 Engine 侧**物化**：结构化 paths → DSH ticket 路径范围；actions → 工具/写入权限位；budgets → 子票预算。
- 不通过 → **按自治阶梯处理（v6）**：① **先缩范围**——planner 重规划出 grant 内可达的方案（自解）；② 无解 → **支线挂起**（不阻塞整体），扩权请求**聚合**进下一聚合窗口；③ 仅当全图阻塞才即时 `needs_human`（L2 卡发根会话）。人批准 → **新 grant** + 新意图（ticket_gen+1）；拒绝 → 支线保持挂起并记录，不重复打扰。
- **撤销代次**：`stop_mission(root)` 写 mission 撤销代次（AIWS 权威）。各 DSH 实例（每仓独立 stateDir，停单**不是单库事务**）幂等接收停工意图：`stopping → stopped` 需**实例确认**；离线实例显示"停止待确认"，不向用户谎称已停。撤销通知同时**撤回在途执行者的写能力并终止在途写者**（普通模式现行 guard 不做逐写复核——撤销必须主动撤工具 + 终止，R3 codex 回归4）；`stopped` 仅在宿主确认旧写者退出后置位；恢复 launch 前先同步撤销代次；已自然结束、可被人跟进唤醒的子票同样复核代次。执行前在五个点复核代次：准入、启动、恢复、机器重试、交权。
- 停权：根会话中 grant.stop_rights 定义的人（发起人 + policy:admins）；群的无关成员无权停。

## 4. 根票联动

- 根票持有原 bot/群/话题/消息 ID；仅根票回原群；子票 Attention 转达卡携带 `attention_id + 子票 + graph_revision`，答复经可信回调解析到**当前**待答项——歧义（同话题多待答）不改状态（R2 codex #8）。
- 人停根票：§3 撤销代次 + `stop_mission` 窄命令；`ended.by=human, outcome=stopped`；恢复投递、迟到意图、机器重试均先验代次。

## 5. DSH→AIWS 事实（v2：Store 事务内分配流序号）

- 新增域事件在**事实发生处**打点：`report.final / attention.set / attention.cleared / ticket.stage_changed / ticket.ended`。
- 事实与**流序号**在 DSH Store **原事务内**持久化（每聚合一条流）；Effects 仅负责投递，携带 `(实例, 聚合, 流序号)`，同 key 不覆盖不同事实。
- AIWS 侧：**先持久化事实 + 去重回执 + 连续水位再 ACK**；收到 7、9 → 水位停 7，补 8 后前进；迟到旧代进历史桶；`gap_pull(fact_stream, after_seq)` 补拉；实例重建后上报新实例标识并标注缺口。
- 普通关票只发 `ticket.ended`，**不假设必有 `assignment.ended`**；同一 Assignment 的多次 Report、已清除 Attention 均可在事实历史 API 回读（R2 codex #6）。
- `report_event` ACK = `{txn, received_seq, watermark}`（连续水位）；**M2 最小挂钩点**：Report 落库、Attention 增/删/替换（含关票清除）、stage 变化——同一 Store 事务内分配流内 seq、插入不可覆盖的事实行、以 fact_id 入 Effects，提交后发送；Effects 行可删，**历史以事实行为准**（R3 codex 回归6）。
- 飞书 `sent/dropped` 与 AIWS 入账 ACK 互相独立。

## 6. 机器重试与换将窄命令（v2：supervisor 调用）

- `retry_assignment(ticket, expected_assignment_id, request_id, evidence)`——**同执行者重试**（不新建票）。
- `reassign_assignment(ticket, expected_assignment_id, executor, request_id, evidence)`——**同票换将**（目标执行者进命令，不是事后事件；R3 codex 回归3）。
- **调用方 = 宿主侧受信 supervisor**：身份由宿主绑定记录提供（实例/票/代次/失败证据），Engine 在替换事务内核对当前代、人停、最新输入、grant 的 `machine_retry` 与剩余额度；`permission` 与 `assignmentId` 都不能单独证明 supervisor 身份（R3 codex 回归5）。
- 前置：当前 Assignment 未 ended 且最新 Report ∈ {failed}，或宿主超时证据（受管 CLI 运行计时器的 `AgentRun(timeout)` / 停止回执——DSH **没有**通用 timed_out Report，R3 codex）；旧执行进程已确认退出；提交后回执丢失时，重试请求先取回原新代 ID。
- 幂等：request_id；`ended.by=human` 永不重试/换将。

## 7. 事件命名映射（唯一表，跨文档引用）

| DSH 源事件 | AIWS 事实 `type` | actor | 关键载荷 |
|---|---|---|---|
| ticket.created | `intent_dispatched`（票已建） | adapter | ticket_id, intent_id |
| assignment started | `claim` | adapter | assignment_id |
| report.final | `report_received` | adapter | 结论, checks, usage |
| ticket.stage_changed | 由 stage 投影（不单独落事实，映射为 `attention_set/cleared` 或 `completed`） | adapter | stage |
| attention.set / cleared | `attention_set` / `attention_cleared` | system（AIWS 派生） | attention_id, 压缩问题 |
| ticket.ended | `report_received`（附 outcome）→ 节点**转 review**；**不直接映射 completed**（验收三条件核对在 003 §5） | adapter | reason |
| 心跳 | `heartbeat` | adapter | 窗口 |

（M2 只实现加粗必需项；其余随里程碑。）

## 8. 测试清单

1. 点火时序（T1–T4）：T1 根票照建、根 Worker 只读预检（无写工具、不执行 prepare 写操作）；T2 合同由 planner 定稿并持久化 `contract_version`；T3 许可后写工具生效；T4 前所有写入口验证许可与代次；倒计时与改/停争同一合同版本（时间线断言）。
2. 意图状态机：六态转换 + policyChanged 重评 + 历史 accept 不复活。
3. 授权：根上限六检；strength 由 gate；物化路径/动作/预算正确；扩权全流程。
4. 撤销：多实例（在线/离线各一），离线显示"停止待确认"，恢复后补确认；五复核点逐一注入。
5. 事实：流序号连续水位（7、9→等 8）、重放、gap_pull、实例重建。
6. 重试：failed/timed_out 可重试、上一条报告未落不得重试、人停拒绝、旧进程未退出拒绝。
