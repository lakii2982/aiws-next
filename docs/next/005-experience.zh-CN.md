# 005 · 体验规格：活卡片、点火、时间旅行、舰队、晨报（DSH + AIWS）v3

> 状态：草案 v3.1 · 2026-11-30 · 上游：[000](000-ai-workbench.zh-CN.md) §7 · v3 修订（R3 收敛）：8 态状态机 + PREPARING、转移矩阵与优先级、验收卡双形态修复、L2 豁免清单、渐进信任口径、T1 插话三类处置、Projector 自持节流、按钮权限矩阵、短语词表、晨报分发、M2 闭环四补丁、可编码附表 §12-13
> v3.1（v6 产品裁定"通知而非提问"）：可逆类发话即开跑（点火通知化，删倒计时/宽限/信任期）；IGNITING 仅门控类；选择题自选推荐项；非发布交付免验收卡；停止改 10s 可撤销；预算触顶通知化。
> 宪法：DSH docs/000-philosophy（最少注意力）、005-panel（信息架构）。

## 1. 卡片协议与通道

- **Feishu Interactive Card JSON 2.0**（`schema:"2.0"` + `config.update_multi:true`，群聊原位 PATCH 必需）；更新走 `PATCH /im/v1/messages/:message_id`；单卡 ≤30KB；节点标题 ≤32 字、微语 ≤60 字；超限截断优先级：正文明细 → 账单行 → 假设列表（顶栏与状态永不被截）。
- `feishu-channel.ts` 改造：新增 `messages-create(interactive)` 与 PATCH 调用；`sendFeishu` 返回 `{status, platformMessageId}`；`platformMessageId` 落 `Thread.meta` 与 mission `orchestration.card_ref`。
- 对内（Notices）不变；对外仅 Outbox → feishu-channel。

## 2. 驱动：Card Projector（确定性投影）

- **Card Projector** 订阅使命事件流 + pools 索引，折叠 → 卡片 JSON。**节流由 Projector 自持**（30s trailing 窗口）——不用 `Effects` 合并（其 `ON CONFLICT DO UPDATE` 会重置 due，语义不合，R3 antigravity）；PATCH 经 Outbox `patchCard` 发送；按钮即时 PATCH 带 `bypass:true`。
- **M2 驱动**（无推送订阅）：adapter 每次 `report_event` 落盘回调直接触发本地 Projector 刷新；活跃 mission 另加 3-5s 轻轮询兜底。
- 仅**里程碑事件**驱动刷新（派单/完成/重试/换将/切池/阻塞/阶段切换/L1/L2）；无 `human_summary` 的事件不触发。

## 3. 卡片 8 态状态机（含 PREPARING）

| # | 态 | 色带（官方枚举） | 主区 | 按钮 |
|---|---|---|---|---|
| 0 | PREPARING（T1） | wathet | `正在检查工作区并起草作战方案…` | `[取消]` |
| 1 | PRECHECK_FAILED | orange | 缺失项清单 | `[重新预检] [放弃]` |
| 2 | IGNITING（T2） | blue | 合同摘要 + `将于 HH:MM 发车` | `[立刻发车] [改假设] [先停一下]`（M2：底栏印 `回复「1」发车 · 回复「停」取消`） |
| 3 | RUNNING（T3 后） | turquoise | `✓ n/m` + 在跑 ≤2 行 | `[暂停派单] [时间轴]` |
| 4 | PAUSED | grey | 暂停原因 + 在途数 | `[恢复] [停止使命]` |
| 5 | WAITING_HUMAN | orange | `待拍板 n 项`（不展开正文） | `[查看/去拍板]` |
| 6 | BUDGET_HALTED | red | 熔断原因 + 成果摘要（M2 文案见 003 §7） | `[看账单] [收尾]` |
| 7 | PENDING_ACCEPT | green | `待验收 · 请在最新验收卡操作` + 1 行摘要 | **无按钮**（按钮在新发 L2 验收卡上，§8） |
| 8 | CLOSED | grey（冻结） | 终态一行 + 账单 | 只读 `[时间轴]` |

**转移矩阵**（`(当前, 事件) → 下一态`，R3 antigravity）：

| 事件 | PREPARING | IGNITING | RUNNING | PAUSED | WAITING_HUMAN | BUDGET_HALTED | PENDING_ACCEPT |
|---|---|---|---|---|---|---|---|
| precheck_failed | →PRECHECK_FAILED | — | — | — | — | — | — |
| contract_proposed | →IGNITING | →IGNITING | — | — | — | — | — |
| ignited（许可生效） | — | →RUNNING | — | — | — | — | — |
| 插话改图（contract_amended） | — | 留 IGNITING（重置） | — | — | — | — | — |
| mission_paused / resumed | — | — | ⇄ PAUSED | ⇄ RUNNING | 保留徽章 | — | — |
| attention_set / cleared | — | — | →WAITING_HUMAN / →RUNNING | 留 PAUSED+徽章 | 保持/→RUNNING | — | — |
| budget_halted | — | — | →BUDGET_HALTED | — | — | — | — |
| 交付（review 开始） | — | — | →PENDING_ACCEPT | — | — | — | — |
| acceptance_passed / 放弃 | — | — | →RUNNING / — | — | — | — | →RUNNING / →CLOSED |
| mission_closed / stopped | →CLOSED（`已取消 · 未产生任何写入`） | →CLOSED | →CLOSED | →CLOSED | →CLOSED | →CLOSED | →CLOSED |

优先级：PAUSED / BUDGET_HALTED **覆盖展示态**（其余以徽章叠加，如 PAUSED + `待拍板 2 项`）；用户/系统动作永远以最新持久化事实为准。**可逆类路径（v6）**：PREPARING → RUNNING **直达**（自动点火，合同卡为通知）；IGNITING 与倒计时仅**门控类**存在。多使命：顶栏 `[M-04 · aiws+dsh]`，`M-<nn>` 在 register 时分配并持久映射到 mission JID（001 `orchestration.short_code`）。

## 4. 降级与诚实

- PATCH 瞬时失败（断网/5xx/429）：Projector 指数退避，只保留最新快照，恢复后一次 PATCH。
- PATCH 永久失败码清单（并入 `gone()` 判定）：`230011`（消息被撤回）、编辑次数/时效超限、目标非卡片消息、`2300xx not found`。
- 原 message 被撤回 → **续建发往群顶层 `chat_id`**（新卡，底栏 `↻ 状态卡已续建`），card_ref 回写由 Projector 经 AIWS 受控写入（actor=`system:projector`）。
- 底栏绝对时间戳 `更新于 HH:MM`（跨日显 `MM-DD HH:MM`）；离线恢复立即刷新真实态；Panel 顶部实时连接状态。

## 5. L1 作战合同与点火（v6：通知化）

- **可逆类（独立 worktree + 本地写 + 本地检查）发话即开跑**：PREPARING（只读预检）→ 自动点火 → RUNNING。合同卡在开跑后 30 秒内出现，是**通知**（3 行蓝图 + 默认假设，"我将这样做"），不是门——随时可插话改道、可停。无倒计时、无宽限窗、无信任期（v6 用户裁定）。
- **门控类**（发布/合并/删除/共享工作区/跨 >2 仓）保留四时刻（002 §1）：合同卡 = 请示（含绝对发车时刻与 `ignite_at+10s` 解锁、宽限窗、重启防补发——仅此路径存在这些机制）。
- 预检（planner 定稿合同，根 Worker 只读采集）：dirty → 默认独立 worktree 写进假设；池/授权预检；硬失败 → `precheck_failed` 卡（[重新预检] [放弃]），**非阻断**——其余可跑部分继续。
- 合同持久化字段（001 §2.2）：`contract_version / ignite_at / ignition_mode`。
- **T1 期间用户插话三类处置**：

| 发言 | 行为 | 严禁 |
|---|---|---|
| 催发车（"开干"） | 可逆类已在跑 → 回"已在进行"；门控类 → 不预存为批准，提示走批准流程 | 跳过门控 |
| 补约束（"别动旧表"/"用 Codex"） | 并入合同/图，不弹差异卡 | 丢弃 |
| 反悔（"停"/"算了"） | 立即终止，CLOSED（`已取消 · 未产生任何写入`） | 等合同生成完再取消 |

## 6. L1b 变更差异卡

插话改图 → 原位 PATCH 主卡为差异摘要：`保留已完成 n ｜ 取代在途 k（标注弃置进度）｜ 新增 m`；IGNITING 态内 60s 静默倒计时 + `[立刻生效] [撤销本次变更]`；**RUNNING 态内不倒计时、立即生效并回一行确认**；冷启动前 3 次或含高危动作时**不自动生效**，等显式确认。话题内同步回一行文本 `已按新要求重排：保留 n / 替换 k / 新增 m`。

## 7. L2 决策卡

- 模板（v6）：**选择题变通知题**——planner **自选推荐项并继续**，卡上一行注明"已选 A，理由 X；不同意再说"；只有**不可逆/外部副作用**的选择才等待答复。正文 ≤150 字；堆栈进折叠附件。
- **豁免清单**（不受 3 条/日限制的提问）：发布审批、环境硬阻断（带自助修复深链）、urgent 全图阻塞；`≥4h` 间隔仅在"仍有并行分支在跑 **或** 上一条未回复"时生效。
- 非豁免项：全局 ≤3 条/日，超限转琥珀徽章 + 下一聚合窗口。
- 路由与短语：**短语仅在该使命话题内生效**；主群裸发且活跃使命 =1 时执行，>1 时单行消歧（支持 `M-04 停` 前缀）；词表（M2）：`停`=取消/停止使命（**单击 + 10s 可撤销窗**代替二次确认）、`改:…`=插话——发车无需短语（自动点火，v6）；M3 扩：`暂停 / 恢复 / 退回`。非授权人短语 → 静默忽略 + 本人私聊提示。
- 按钮载荷：`{mission_id, action, contract_version|graph_revision, attention_id, decision_id?, artifact_hash?, nonce}`——验收/发布按钮必带 `decision_id + artifact_hash`（R3 antigravity 可编码 #5）；nonce 去重表落 DSH 侧（TTL 24h）；3s Toast 反馈；`graph_revision` 过期 → Toast + 返回最新卡片。
- 权限矩阵：`[发车]`（仅门控类）→ grant.operator；`[停止使命]` → operator + stop_rights（单击 + 10s 可撤销窗，v6）；`[退回重做]` 原因 → M2 话题文字回复、M3 Card form；其余群成员只读（点击仅本人 Toast）。

## 8. L3 晨报与证据验收卡

- **验收分级（v6）**：**发布类使命**才发 L2 证据验收卡（四段 + `[批准发布]` 按钮 + 推送）——外部副作用必须人授权；**非发布使命不发验收卡、不要求任何确认**：终态通知（改动 ≤3 行 + 证据 + 分支/PR 链接）+ 活卡 CLOSED 即完成（000 §3.6 L.c）。主活卡在验收期间 PATCH 为 PENDING_ACCEPT 摘要（无按钮）；旧验收卡原位冻结 `已由第 k 轮交付取代`。
- 验收卡四段字段：①改动（模块名 + ≤3 行）②证据（`命令/通过数/diff 增删/越界扫描结果`）③reviewer 结论（模型、轮次、修复数）④按钮。高亮块机器字段（Projector 判定源）：`checks_skipped[] / unverified_criteria[] / independent_review / truncated_by_budget`——任一非空即置顶琥珀 `⚠ 未验证/未完成项`，顶栏 orange，按钮换 `[仍要采纳] [继续补完] [放弃]`；`[仍要采纳]` 需枚举接受哪些缺项、**不隐式授权发布**；`[继续补完]` 在 M3 需先走新 grant（M2 无此按钮）。
- 发布：`[批准发布]` 核验真人（原消息 + `decision_id` + `artifact_hash`）；模型 confirm 不算；验收决策只消费一次、过期归历史。
- 晨报：22:00–08:30 非致命聚合，**09:00 发出**（08:30–09:00 窗口内到达的项进当日晨报，无盲区）；**按 grant.operator 每人各发一张 DM**（配置了指挥群则聚合发指挥群，绝不发普通多人群）；DM 卡持久 message_id、被处理项原位标 `✓`；按钮四元组反路由回原根票；超 24h 未响应 → 提醒 stop_rights 备用审批人；DM 拍板后原群活卡微语落款 `@甲 已批准方案 A`。

## 9. Panel 与 Deep Link

顶层只有 **Inbox / Missions / Pools & Crew**；Manager mode 选中单仓后，子侧栏保留 `Repository / Flow / Configuration`，**单仓 `Tasks` 并入 Missions 下钻页**（一个仓库的票 = 单节点 Mission，R3 antigravity 宪法 #7）。时间旅行：`fold_events(mission, t)` 含**当时池水位条**（quota_snapshot 联动）；幽灵层默认关。Deep Link：未配置 `panel_public_url` 时 `[查看 diff]` → GitHub PR diff（无 PR → 话题内文件清单），`[时间轴]` 标"桌面 Panel 查看"。

## 10. 零设置红线

Settings 只暴露 3 项：**自动发车策略、安静时段与晨报时刻、单使命默认硬预算**；其余全部常量（各阈值见上文括号值），偏好走自然语言 → mission `preferences`。

## 11. 数据契约

`human_summary` 必填（进度事件）；`executor_switched` 与重试分型；`scope_violation_blocked` 独立；池隐私：群内只显健康灯，百分比仅 DM/Panel；交付账单同规则，未知口径只列次数/时长。

## 12. 附表 A：卡片 JSON 2.0 最小模板（骨架）

```json
{"schema": "2.0", "config": {"update_multi": true},
 "header": {"title": {"tag": "plain_text", "content": "[M-04 · aiws+dsh] <标题>"},
            "template": "wathet|blue|turquoise|orange|red|grey|green"},
 "body": {"elements": [/* 摘要行 / 节点行 / 微语 / 截断说明 */]},
 "i18n_elements": {}}
```

各态差异只在 `template` 与 body 元素集；按钮（M3+）为 `actions` 元素，载荷含 §7 全字段；完整 4 态模板（L0 活卡 / L1 合同 / L2 决策与验收 / L3 晨报）在实现 PR 的 fixtures 中冻结为 golden files。

## 13. 附表 B：M2 闭环清单

| 环节 | M2 实现 |
|---|---|
| 发话→发车 | 可逆类自动点火：PREPARING→RUNNING 直达（合同卡为通知）；门控类显式批准 |
| 活卡更新 | report_event 落盘回调触发 Projector + 3-5s 轮询兜底；30s PATCH 节流 |
| 换将 | 静态主备序列 + `reassign_assignment`；`executor_switched` 事件 |
| 熔断 | 两硬维度；诚实收口文案（无"续"选项，003 §7）|
| 完成收口 | 新发极简终态消息（改动 ≤3 行 + 检查结果 + 分支/PR 链接）+ 活卡 CLOSED |

## 14. 测试清单

1. 协议：PATCH 成功/429/断网/四类永久失败码；撤回续建到群顶层；card_ref 回写。
2. 状态机：8 态 × 转移矩阵全覆盖；优先级叠加（PAUSED+WAITING_HUMAN）；CLOSED 冻结。
3. 点火：冷启动前 3 次显式；`ignite_at+10s` 才解锁写；10s 宽限回退；重启两窗口行为；T1 三类插话处置。
4. 验收双形态：新发验收卡 + 主卡无按钮；旧卡冻结；唯一消费；`[仍要采纳]` 不触发发布。
5. L2 预算：豁免类直通；非豁免 3 条/日 + 徽章聚合；≥4h 条件生效。
6. 路由：话题内生效；主群 =1 执行 / >1 消歧 / `M-04` 前缀；非授权静默。
7. 晨报：按 operator 分发；DM 自刷新；08:30-09:00 盲区；24h 升级提醒；群内落款。
8. M2 闭环：§13 五环节端到端（含双端重启 + 反序重放）。
