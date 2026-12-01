# R2 评审决议（001-005 规格包）

> 2026-11-30 · 两轮双盲评审之第二轮 · 原始评审：[codex](../engine/docs/next/reviews/R2-review-codex.md) · [antigravity](../engine/docs/next/reviews/R2-review-antigravity.md)
> 原则：**全部采纳**，无否决。有争议处按"更安全 + 更薄"裁定。

## 1. codex 阻塞项（8 项）处置

| # | 问题 | 处置 | 落点 |
|---|---|---|---|
| 1 | 001 日志/兼容视图/旧写者各自承认不同提交；半事务；回退写丢数据；旧启动器到不了新匹配器 | 事件流改为**事务信封**（一行一逻辑事务）；state.json 并入 job.json **单一快照** + applied_txn；外来写入以 `baseline_import` 事务吸收；**M1 不改 upgrade-schema.txt token**（保持 `employee-additive-v1`，旧启动器问题消失） | 001 §3-4、§6 |
| 2 | 根 CAS 兼任规划租约/节点版本/使命游标 → 续租就误判 stale | 三版本分离：`revision`（任意写）/`graph_revision`（仅结构变更）/`applied_txn`；规划租约走**专用命令**（take/renew/release + epoch + 游标），租约命令**不 bump graph_revision**；锁序固定 mission→node | 001 §2.3、§5；003 §2 |
| 3 | 意图重投无法映射为可回读的 DSH 事实；同 ID 异载荷被当 duplicate；needs_human 不在现有 DecisionKind | 意图生命周期改为 **AIWS 侧状态机**（submitted/accepted/filtered/rejected/needs_human/unknown，含 policyChanged 重评 epoch）；适配器发送前断言 payload 归一化一致；扩权=(AIWS 记录+L2 卡)非新 DecisionKind；重投返回"历史票 + 当前可执行性" | 002 §2、§3 |
| 4 | 派生授权边界不可执行：strength 不能继承；跨实例停单不是单事务；路径/动作/预算无法从文本 scope 物化 | 根 grant 仅作**上限**，子票 strength 由本次 gate 决定（bot 至多 inferred）；grant 结构化 `{repos, paths[], actions{read,write_local,create_pr,publish}, budgets}`；撤销走**撤销代次 + 各实例幂等停工 + 停工确认**，离线实例显示"停止待确认"；停权由根会话授权人定义 | 002 §3、§4 |
| 5 | 真实失败进不了机器重试（Report failed 时 Assignment 仍 running；timed_out 不在 ReportState）；迟到请求可能换掉新 Assignment | 重试命令改为**受信 supervisor** 调用（模型不可选身份）：`retry_assignment(ticket, expected_assignment_id, request_id, evidence)`；前置=最新 Report failed/timed_out 且旧进程已确认退出；人工停单永不重试 | 002 §6；003 §4 |
| 6 | Effects 队列 seq ≠ 源端连续事实；orchestrator_read 重建不了多次 Report/已清除 Attention | 事实在 **DSH Store 原事务内持久化**并分配**流序号**，Effects 只负责投递；AIWS 按流维护**连续水位**（7、9 到 → 停在 7 等 8）；迟到旧代进历史桶；新增事实历史/重发 API；飞书 sent/dropped ≠ AIWS ACK | 002 §5 |
| 7 | 004 可超卖（active<cap 检查）、TTL 释放在跑槽位、预留与 run 无绑定、跨窗口结算 | reserve 校验 `占用+申请≤cap`；**使命级多池原子预留**（防最后 attempt 双花）；幂等键；绑定在启动时写入；TTL 只回收"未启动"预留；结算绑定预留与窗口 | 004 §4、§6 |
| 8 | 点火与根 Worker 启动倒置；同一根会话两个待答问题用"1"无法区分 | **使命先建、票后建**：飞书 Trigger 先建 AIWS 使命 + 合同，点火后才产生根节点建票意图（出卡不过闸门、发车过闸门）；验收/答复由**可信回调/明确目标**解析，歧义则不改状态，过期归历史 | 002 §3.1；005 §2、§7 |

## 2. antigravity 体验缺口（12 项 + 7 宪法点）处置

- **12 项缺口全部采纳**：卡片协议选型（Interactive Card JSON 2.0 + `PATCH /im/v1/messages/:message_id`，`sendFeishu` 返回 `platformMessageId`）、7 态卡片状态机、PATCH 失败/限流/撤回降级、绝对时间戳诚实呈现、倒计时绝对时刻+10s 宽限+重启防偷跑、多使命编号与话题内路由、按钮语义（[暂停派单] vs [停止使命]）、L1b 变更差异卡、晨报发 DM/指挥群+按钮三态路由、移动端 Deep Link 降级、**Card Projector 确定性投影（不唤醒 planner）**、验收卡异常/降级态 → 全部写入 005 v2。
- **7 宪法点全部采纳**：L2 降为 **3 条/日、同使命 ≥4h**（超限转琥珀徽章+下一聚合窗口）；删除"影响+截止"噪音（影响并入选项、截止仅在有真实超时动作时显示）；验收卡强制"⚠ 未验证/未完成项"；**渐进信任**（前 3 次使命显式发车，之后可开启自动倒计时）；**零设置红线**（Settings 只暴露 3 项）；L0 只由里程碑事件驱动（30s 是防风暴下限，不是刷新节奏）；Panel 顶层只有 Inbox/Missions/Pools & Crew（Tasks 并入 Missions）。

## 3. M2 瘦身（9 项砍单，全部采纳）

砍到 M3/M4：倒计时点火、004 预留协议整份、动态扩权卡、执行者打分与探索、进程心跳探针（先用 DSH 现有超时）、SQLite 多表与 board_query、L2 注意力预算与隐私分级、卡片按钮回调与 L1b、gap_pull。M2 保留：单后端内主备执行者换将（非两套引擎）、`max_attempts`/`max_wall_clock` 两个硬熔断、最薄活卡片 + 话题内短语回复。

## 4. 由评审确定的默认值变更（替代 005 v1 草案）

| 项 | 旧默认 | 新默认 |
|---|---|---|
| Q1 点火 | 可逆任务 180s 倒计时 | **渐进信任**：前 3 次显式；之后可开 |
| L2 预算 | 8 条/日、≥2h | **3 条/日、同使命 ≥4h** |
| 晨报路由 | 原群 | **操作者 DM 或指定指挥群** |
| 时长展示 | 相对时间 | **绝对时间**（更新于 HH:MM） |
| 卡片驱动 | planner 会话 | **Card Projector（确定性投影）** |

## 5. 遗留至 R3 的复核点

v4 修订完成后送 R3 聚焦复核：① 001 事务信封与外来写入吸收；② 002 意图状态机与停工确认；③ 005 卡片协议与降级路径；④ M2 瘦身后的验收闭环是否仍自洽。R3 只审改动面，不再全量重审。
