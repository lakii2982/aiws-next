# R3 评审决议（v4 复核）

> 2026-11-30 · 原始评审：[codex](R3-review-codex.md) · [antigravity](R3-review-antigravity.md)
> 结论：**方向确认，暂缓冻结跨仓写契约，放行 M0 验证**（codex 判定）。v5 修订清单如下，全部采纳。

## codex（7/8 部分解决、1 未解决 → v5 收口）

1. **同 revision 双写竞态**（回归1）：锁键两代统一；**NEXT 工作区不与 v0.2 旧实例并发**（单机产品，升级前停旧实例）；导入时 fold-orphan 与 import 冲突 → 双保留 + `orphaned` 标记 + doctor 报告；注册先落 JOB 再写请求映射（消除只剩映射窗口）。
2. **租约与栅栏**（回归2+）：`register/revise` 签名带 `lease_epoch`；授权命令校验当前 epoch（旧会话延迟改图/派工无新副作用）；游标在 renew 内写回；**待派项与图补丁同一事务**，唯一投递者按游标拉取。
3. **摘要权威**（回归3部分）：规范化摘要在 **DSH 入域事务内比对**（实测同 ID 异载荷会静默 duplicate）；查询区分 已存待评/超时终结/重评中/查无/查询不可用 五态。
4. **路径物化**（回归4）：grant 路径存**规范化前缀**（glob 由目标端展开，`covers("engine/aiws/**",…)` 实测为假）；撤销时**撤回在途写能力并终止在途写者**；`stopped` 仅在宿主确认退出后置位；恢复先同步撤销代次。
5. **supervisor 身份**（回归5部分）：宿主绑定记录提供 实例/票/代次/失败证据；换将独立命令 `reassign_assignment`（同票、预期代、目标执行者）；超时证据 = 宿主运行计时器 `AgentRun(timeout)` / 停止回执（DSH 无通用 timed_out Report）。
6. **事实与水位**（回归6部分）：`report_event` ACK 返回 `{txn, received_seq, watermark}`；M2 最小挂钩点 = Report 落库 / Attention 增删替换（含关票清除）/ stage 变化，同一 Store 事务分配流内 seq；Effects 行可删，历史以事实行为准。
7. **预留状态机**（回归7）：`reserved → bound(run_ref) → launched → settled`，每步合法前态固定；bind 前断电=TTL 回收，bind 后未启动=保留待停止确认；使命预算按 已耗+在途+本次 **原子记账**。
8. **点火四时刻**（未解决 → v5 收口）：002 §8 测试与正文矛盾修复；**合同由 planner（持租约）起草定稿**，根 Worker T1 只做只读预检；T4 写入口（会话工具/CLI 启动续跑/交付/子意图）验证许可+代次；验收不得由 `ticket.ended` 直接映射 completed——reviewer 结论 + 受检 hash + 必要发布状态**同一节点提交核对**才解锁一次；`[仍要采纳]` 枚举可接受缺项、不隐式授权发布。

## antigravity（体验 5.5→7.5、宪法 7.0→8.5 → v5 收口可编码性）

- **8 态卡片**：新增 `PREPARING`（T1 1-2 秒内发卡，一行"正在检查工作区并起草作战方案…"）；状态**转移矩阵** + 优先级（PAUSED/BUDGET_HALTED 覆盖展示但保留徽章）；色带映射官方枚举（无 amber→orange）。
- **使命级事件补齐**（001 §3）：`precheck_failed / contract_proposed / contract_amended / ignited / mission_paused / mission_resumed / budget_halted / mission_closed`。
- **验收卡双形态修复**：交付**新发 L2 证据验收卡**（承载按钮+推送）；主活卡 PATCH 为 PENDING_ACCEPT **无按钮**（"待验收 · 请在最新验收卡操作"）；旧验收卡原位冻结"已由第 k 轮交付取代"。
- **L2 豁免清单**：预算熔断、硬环境阻断、最终交付验收、urgent 全图阻塞不受 3 条/日限制；≥4h 仅在"仍有并行分支在跑或上一条未回复"时生效。
- **渐进信任口径**：同工作区**成功验收 ≥3 次**解锁资格；必须用户在验收卡**显式开启**，绝不静默切换；M2→M3 同样不静默。
- **T1 用户插话三类处置**：催发车=轻提示不预存批准；补约束=并入合同不弹差异卡；反悔=立即终止 CLOSED（"已取消 · 未产生任何写入"）。
- **M2 闭环四补丁**：底栏印 `回复「1」发车 · 回复「停」取消`；Projector 由 report_event 落盘回调触发；熔断文案不提供"续"（无 grant 通道），诚实收口；完成时发**极简终态消息**（改动 ≤3 行 + 检查结果 + 分支/PR 链接）+ 活卡 CLOSED；插话生效回一行确认（保留 n/替换 k/新增 m）。
- **可编码附表**（005 §12-13）：4 类 Card JSON 2.0 模板、PATCH 永久失败码清单、按钮权限矩阵与载荷补 `decision_id/artifact_hash`、短语词表与 `M-04` 映射、晨报按 operator 分发+DM 卡自刷新、Effects 节流归 Projector 自持（`effects.ts` 的 `ON CONFLICT` 会重置 due，不能用作 30s 节流）。
- 小项：000 头部 v3 残留、§7.1"一句话动作"旧词、Manager 单仓子侧栏并轨说明。

## 冻结路线（codex 表格采纳）

- **现在可固定**：M1 旧 token 不动；机器身份强度来自本次 gate；续租不改图版本；事实入账后才 ACK。
- **M0 补三组可回读验证**：点火与授权（T1-T4 + 断连撤销）；旧写/图/接管（等 revision 冲突、注册映射窗口、租约抢夺）；DSH 命令与事实（摘要比对、真实 failed、受管超时、人停、水位 7-7-9）。
- M0 结果回写规格后，冻结 M1/M2 写接口；004（预留/结算）留 M3 以双池竞争验收后冻结。
