# 003 · Planner 会话与编排循环规格（DSH）v2

> 状态：草案 v2 · 2026-11-30 · 上游：[000](000-ai-workbench.zh-CN.md) §5 · R2 修订：专用租约命令、M2 静态换将、DSH 超时复用、验收唯一关联、偏好输入
> 范围：planner 预设、单一规划责任、唤醒、循环五阶段、执行者选择、熔断、验收。

## 1. planner 会话与预设

- 预设 `planner`：工具面 = AIWS 编排白名单（register/revise/read_events/report? **否**——`report_event` 是适配器专用，planner 不持有，R2 codex #7）+ orchestrator 意图提交 + `retry_assignment`（经 supervisor 身份，不是模型身份）+ 一次性 subagent_*（仅草拟规划）。禁用 shell、fleet、发布。
- 预算（Q4 已裁定）：独立编排器日预算 + 使命内编排开销计入使命；**触顶 = 通知**（自动停止 + 结果 + 续跑指引），不是提问；M3 起先自动降级（换池/换模型）再停（v6）。

## 2. 单一规划责任与租约（R2 codex #2 修复）

- 规划权 = **专用命令**（001 §5）：`take_planning_lease(mission, epoch)` / `renew(epoch, consumer_cursor)` / `release(epoch)`。单写者，绑 session + 游标，**只 bump revision，不 bump graph_revision**——续租不再使意图 stale。
- 飞书 accept 原子建根票，根 Worker 以**规划只读**形态启动（002 §1 T1）；点火许可后才获得写工具。**合同起草与定稿 = planner（持租约）**，根 Worker 只做只读预检采集（避免起草者与拆单者割裂，R3 antigravity）；拆单唯一入口 = 持租约 planner；根 Worker 只执行根票工作。
- 崩溃接管：租约过期 → 新会话 take（epoch+1）→ 从持久 `consumer_cursor` 续读；接管前旧会话可能仍活：双方写前校验 epoch（单一胜者），旧会话的下游动作被拒。

## 3. 唤醒与输入

| 输入 | 通道 | 合并 |
|---|---|---|
| 事件增量 | inbox relay | ≤50 txn/批 |
| stage/Attention 事实 | adapter → notice | 同 pass 合并 |
| 池水位 | M3 起 | 仅跨阈值 |
| 人的插话 | 根 Thread 可靠回调 | 最高优先级即时 |
| 租约/预算到期 | Passes.evaluateDue | 兜底 |

防抖：同节点 60s 内多次事实合并一次唤醒；**静默不触发判定**。

## 4. 失败判定与重试（v2）

- **M2 复用 DSH 现有 Assignment 超时**（不建进程探针）：超时证据 = 受管 CLI 运行计时器的 `AgentRun(timeout)` 或停止回执（DSH **无通用 timed_out Report**，R3 codex）；supervisor 走 `retry_assignment` / `reassign_assignment`（002 §6）；先确认旧进程退出（`stopping→stopped`），未确认前不交写权。
- 同票换将走 reassign，不新建票；只有范围/授权变化才新票（新 ticket_gen 意图）。
- 失联判定需证据（超时回执/进程退出确认），事件静默不算。
- 换将路径 = 换 executor 的新 Assignment（事件 `executor_switched`）；同 executor 重试 = 另一路径（不计数为换将）。

## 5. 循环五阶段

- **observe**：按游标读 txn；处理完才推进游标（确权后写回 `renew(epoch, cursor)`）。
- **diagnose**（证据强制，分类）：执行者失败（Report/退出摘要）→ 换将或降模型；越界（越界 diff）→ 打回；依赖变化（哈希）→ 子图重估；环境/凭据 → **自助修复深链 + 非阻断**（其余支线继续跑，修复后自动恢复，无需人说"继续"）；质量不达标 → 打回附批注；**策略穷尽才升级**（≥3 种不同策略失败，或该节点耗掉自身预算的 20% 红线）→ 弃支线绕行；绕行后目标不可达才 L2（v6 自治阶梯）。
- **plan**：策略空间全量；每次 `revise_task_graph`（graph_revision CAS）+ `replanned`（带诊断便签）。
- **dispatch**：依赖已验收解锁 → 选执行者（§6）→ **M3 起**原子预留（004）→ 提交意图（002 §2）。M2 无预留，用使命硬熔断约束。
- **verify**：reviewer 异模型族；证据 = 真实 diff + 检查结果 + 越界扫描；**验收唯一消费（三条件同一节点提交核对）**：受权 reviewer 结论 + 当前 attempt 受检 hash + 必要发布成功状态——三者齐才 `acceptance_passed`，只解锁一次（R3 codex 回归5）；无 PR 的票 `ready→completed` **不得直接推进节点**（002 §7 映射）；`[仍要采纳]` 枚举可接受缺项、不隐式授权发布；相同决定重投返回原回执，过期验收归历史。

## 6. 执行者选择

- **M2（静态）**：每使命声明主备序列（如 `claude-code → codex → kimi`），失败按序换将；无打分无探索（antigravity M2 砍单）。偏好：使命 `orchestration.preferences`（用户自然语言 → preferred/avoid 列表）约束序列。
- **M3+（动态）**：约束过滤（能力/池水位/写冲突/在途）→ 打分 `w1·成功率 + w2·池余量 + w3·成本 − w4·在途 − w5·近期失败`；预算充足时 10% 探索，紧张时关闭。

## 7. 预算熔断

- **M2 两个硬维度**：`max_attempts`、`max_wall_clock`（可计量整数）。触顶 = **停派新单、在途收敛、L2 上报**；**M2 熔断文案不提供"续"选项**（无新 grant 通道）："已触达上限（attempts/时长），已完成 n/m 项，代码见分支 `…`；如需继续请发起新使命"（R3 antigravity M2 #3）。**不把预测 tokens 当硬额度**（002/004 口径统一）。
- M3 起 token_est 仅作软预留参考。
- 使命预算可经图修订**调低不可调高**；调高 = 新 grant（002 §3）。

## 8. prompts 骨架（planner.md）

身份与边界（负面清单：不写事实、不发布、不执行）→ 输入协议 → 诊断表（§5 引用）→ 派单纪律（意图幂等、优先预留）→ 说话纪律（000 §3.6 自治阶梯：先自解→挂起→通知→提问；选择题自选推荐项并继续）→ 升级路径（策略穷尽/触顶/不可行）。

## 9. 测试清单

1. 租约：续租不使意图 stale；过期接管 epoch 单向；旧会话写被拒。
2. 点火时序：合同阶段根 Worker 无写工具；许可后写工具生效；倒计时与改/停同刻争同一合同版本（与 002 §1 联测）。
3. 换将：reassign 同票换将**只得一个新 Assignment**，迟到报告不改当前代；静态主备序列按序切换；`executor_switched` 只计换将。
4. 验收：唯一消费、过期归历史、歧义答复不改状态、发布门未过不解锁。
5. 熔断：两硬维度各自触顶 → 停派 + L2。
