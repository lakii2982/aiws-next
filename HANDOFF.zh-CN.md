# 历史记录 · 研发插件试装交接

> 本文中的仓库、部署路径和修复优先级属于旧方案。日常复杂工作的新设计与实施顺序请从[独立仓库首页](README.md)进入。

> 本文保留拆分前的交接现场。现在的维护入口是独立仓库的 [README](README.md) 和[独立插件 SDD](docs/sdd/README.md)；其中每个日常工作任务以独立的实时编排图管理。历史路径、服务状态和测试数量按交接时点理解，不描述当前产品实现状态。

> 2026-12-01 · 上一棒：Claude（主会话）+ kimi/opencode/codex 三轨实现。
> 本文档 = 接手说明 + **设计(000-005) vs 实现 全量对照**。规格原文在 `/Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/`。

## 0. 一句话现状

插件 **AIWS NEXT**（dsh-superagent 改名演进）已装进 DSH Desktop 与独立 manager profile，1531 测试全绿；manager→实例桥接 401 已修；v1 交付的是"使命层包在现有 Worker 管线之上"的最小闭环。**设计中的自主编排管线（Source/Eval/四时刻/额度调度/完整体验）大部分尚未实现**，对照见 §3。

## 1. 环境与路径

| 项 | 值 |
|---|---|
| 实现仓库（worktree） | `/Users/lakii2982/项目/aiws-next-wt/integration`，分支 `feat/aiws-next` |
| 规格与决议档案 | `aiws_core/engine/docs/next/`（000-005、reviews/、m0-results） |
| manager profile | `~/.dsh/profiles/aiws-next`（manager，端口 50409，stateDir `~/.dsh/state/aiws-next`） |
| 仓库实例 profile | `~/.dsh/state/aiws-next/repositories/33f7de50-…/dsh-home/profiles/superagent-33f7de50`（端口 50664）⚠️ 不在 `~/.dsh/profiles` |
| 仓库记录 | id `33f7de50-c2a2-4170-8f2b-46b3f8eb6e8f`，remote `lakii2982/dsh-superagent-prototype`；repo token 在 manager.sqlite `kv.repositories`（勿外泄） |
| 飞书 bot | 「派蒙」cli `~/.local/bin/dsh-superagent-bot`，绑定群 `oc_585b4cc3703f99fa868dcff70943eb5d` |
| 服务脚本 | `scripts/aiws-next`；日志 `<repo>/.artifacts/aiws-next-*.log`（末行 `dsh web: …?token=` 为本次 web token） |
| Desktop | `~/.dsh/profiles/desktop` 已替换为 aiws-next（备份 `*.bak-aiwsnext`） |

## 2. 已完成（证据）

1. 改名 + 三层实现：使命存储 42 测试、卡片体验 44 测试、使命工具 10 测试；全量 1531 绿；typecheck/build 通过。
2. Desktop 安装（bundle/依赖/patch id 全替换；旧工件移为 `*.bak-*`）。
3. 积压队列：33 条 11/17-20 旧消息导出 `AI Workspace/Workspace/dev/aiws-next-backlog-20261117-20.jsonl` 并清零。
4. manager→实例 401 修复（commit `c5c6af5`，cookie 握手 + 401 重试 + 调用点传 stateDir）；实例 online，agent/feishu/delivery 就绪。
5. 实例 setup：GitHub 源通过；worker-bin 已重写。

## 3. 设计 vs 实现 全量对照

图例：✅ 已实现并测试 · 🟡 部分实现/语义打折 · ❌ 未实现 · ➖ 因 v7 宿主变更不再适用

### 3.1 架构层（000）

| 设计 | 状态 | 说明 |
|---|---|---|
| 单一 DSH 插件交付 | ✅ | v7 落地 |
| 通知而非提问 / 自治阶梯 | 🟡 | 卡片与工具语义遵循；自治阶梯靠 Worker 自觉，无强制 |
| 两层真相（Engine 运行时 / 使命存储）+ 对账协议 | 🟡 | 使命存储独立 SQLite；无连续序号水位对账、无快照重连对齐 |
| 双版本模型（main 不动 / NEXT 档案） | ✅ | aiws_core 未动 |
| SDD + 分级评审 | ✅ | 流程已跑三轮双盲 |
| 四时刻点火（T1 只读→T3 许可→T4 写） | ❌ | M0 证明需改核心；v1 直接可写 |
| 派生授权（grant 上限、六检查、物化路径/动作/预算） | ❌ | 仅有 grant 记录，无 Eval 侧核验 |
| 撤销代次 + 跨实例停工确认 | ❌ | 存储有 revoke/epoch，无 DSH 侧执行 |
| 机器重试 / 同票换将窄命令 | ❌ | M0 E3.2 反例在案 |
| 事实流水（Store 事务内 seq + 不可覆盖行 + Effects fact_id） | 🟡 | 使命事实走 appendFact（工具调用时）；DSH 域事件未接入 |
| M1-M4 里程碑 | 🟡 | M2 最小闭环以"Worker 自编排"形态达成；M1 存储✅；M3/M4 大部分❌ |

### 3.2 任务图与存储（001）

| 设计 | 状态 | 说明 |
|---|---|---|
| 事务信封（一行一逻辑写） | ✅ | events 表，txn 单调 |
| 三版本（revision/graphRevision/applied_txn） | ✅ | 租约不碰 graphRevision |
| 图 CAS + 无环 + 节点前置版本 | ✅ | reviseGraph |
| 专用规划租约（epoch 单向） | ✅ | take/renew/release |
| 意图幂等（同 ID 同 digest / 异 digest 冲突） | ✅ | recordIntent |
| 事实水位（7,9→7；补 8→9） | ✅ | appendFact + watermark |
| 预留防超卖（occupied+slots≤cap、使命级原子、TTL 只收 reserved） | ✅ | reserve/bind/settle/release |
| foldAt 时间折叠 | ✅ | 快照式（非事件重放推导） |
| 派生索引（tasks/pools/executors/intents 四表） | 🟡 | pools/executors/intents 有表；tasks 看板查询未做 |
| v1 任务迁移 / upgrade-schema | ➖ | 宿主改为插件 Store，不涉及 aiws_core 迁移 |
| integrity=corrupt 只读拒写 + doctor | ❌ | 字段在，无置位入口 |
| gap_pull 缺号补拉 | ❌ | 仅有连续水位计算 |

### 3.3 编排器与授权（002）

| 设计 | 状态 | 说明 |
|---|---|---|
| orchestrator Source（Trigger→Eval→Ticket） | ❌ | v1 用 Worker 工具替代，未经 Eval 闸门 |
| 意图信封 intent_id=hash(mission,node,ticket_gen) | 🟡 | 存储有意图记录；未生成 DSH Trigger |
| 一意图一票 / 主 Thread | ❌ | 依赖 Source |
| 派生授权六检查 + needs_human 扩权卡 | ❌ | |
| 根票联动（仅根票回群、Attention 三元组转达） | ❌ | |
| 机器重试 retry_assignment / 换将 reassign | ❌ | |
| DSH→AIWS 事实（Report/Attention/stage 挂钩） | ❌ | 仅工具主动上报 |
| 企业模式停用 orchestrator | ❌ | |

### 3.4 Planner 循环（003）

| 设计 | 状态 | 说明 |
|---|---|---|
| planner 会话/预设 + 单一规划责任 | ❌ | 由接单 Worker 自任 planner |
| 租约接管（epoch+游标续读） | 🟡 | 存储支持；无会话级接管 |
| observe→diagnose→plan→dispatch→verify 自主循环 | 🟡 | Worker 用工具手动走；无事件驱动唤醒 |
| 失败分类学 + 策略穷尽才升级 | 🟡 | 提示词层约定，无强制 |
| 执行者选择（画像打分 + 探索） | ❌ | 静态主备 |
| 预算熔断（attempts + wallClock） | ✅ | mission_step 前置检查 |
| 质量门（异模型 reviewer、三条件唯一消费） | ❌ | |
| 心跳/失联判定 | ❌ | |

### 3.5 额度池（004）

| 设计 | 状态 | 说明 |
|---|---|---|
| 池/窗口/置信度模型 | ✅ | pools 表 |
| 三通道采集（probe/report/estimate） | ❌ | 无采集器 |
| ccswitch watcher + 启动身份绑定 | ❌ | |
| 原子预留协议 | ✅ | 存储层完整，未接调度 |
| 阈值与调度权重 | ❌ | poolHint 未消费 |
| 探针语义 | ❌ | |

### 3.6 体验（005）

| 设计 | 状态 | 说明 |
|---|---|---|
| 8 态卡片 + 转移矩阵 + 优先级 | ✅ | 投影器 |
| Card Projector（确定性、不唤醒 LLM） | ✅ | |
| 30s 节流 + 状态切换即时 + 永久失败续建 | ✅ | CardService |
| 飞书 Card 2.0 发送/原位 PATCH | 🟡 | 命令按 lark CLI 核对；**未打真飞书** |
| 池健康灯（群内无百分比） | ✅ | |
| L1 作战合同（可逆自动点火） | 🟡 | 合同记录+auto 模式；无门控类显式批准流 |
| L1b 变更差异卡 | ❌ | |
| L2 决策卡（自选推荐项/豁免清单/3 条每日） | ❌ | |
| L3 晨报 + 证据验收卡 | ❌ | |
| 时间旅行 + 幽灵节点 UI | 🟡 | foldAt 有；无 Panel 页 |
| 舰队名牌/战账单 | 🟡 | 画像表有；无 UI |
| 按钮回调 / 话题短语路由 / M-04 编号 | ❌ | short_code 有字段 |
| Panel 三级页（Inbox/Missions/Pools&Crew） | ❌ | 沿用旧面板 |

### 3.7 运维/交付

| 项 | 状态 |
|---|---|
| manager web 鉴权拦实例身份验证 | ❌ **唯一阻塞**，B 方案见 §4 |
| 卡片真机 e2e | ❌ |
| Desktop 安装 | ✅ |
| 旧 profile/回退路径保留 | ✅ |

## 4. 唯一阻塞项：实例→manager 身份验证 401（B 方案）

**根因**：DSH 0.2.3 `dsh-host-authentication-token` 给所有路由加 web-cookie 鉴权；实例 `resolveFeishuBot`（`src/deployment.ts`）Bearer 调 `/orchestrator/internal/<repo>/feishu-bots` 被拦 401。带 cookie 实测 200。

**实现步骤**：
1. `scripts/aiws-next`：start 成功后把日志 token 写入 `~/.dsh/state/<profile>/web-token`。
2. `src/deployment.ts`：`ManagedRepositoryConfig`/`ManagedConfig` 加可选 `managerStateDir`；新增 `managerCookie(managed)`（读 web-token → `GET /?token=` 取 Set-Cookie，per-url 缓存）与 `forgetManagerCookie(url)`；`resolveFeishuBot` 加 cookie 头 + 401 重握。
3. `src/infra/commands.ts` `lark()` managed 分支：同样加 cookie + 401 重握。
4. `src/manager/instances.ts` `provision()`：patch 三行写出移出 `alreadyProvisioned` 早退；`managed` 增加 `managerStateDir: directory`。
5. 验证：`pnpm typecheck && pnpm vitest run && pnpm build` → 停服务 → `env -u HTTPS_PROXY … start` → POST 实例 start → manager state readiness 五项全 ok。

## 5. 运维手册

- 启动/停止：`python3 scripts/aiws-next start|stop --profile aiws-next --url http://127.0.0.1:50409`；**必须** `env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy`（本机代理 18080 已死，否则实例内 gh TLS 超时）。
- 查健康：cookie（`curl -c jar "…/?token=<日志token>"`）+ `x-orchestrator-request: 1`；前缀 manager `/orchestrator/manager/`、实例 `/orchestrator/api/`、桥接 `/orchestrator/internal/<repo>/…`。
- setup 陈旧：实例重启不重跑 setup；触发重检 = `PUT /orchestrator/instance/settings/source:<id>`（原值，Bearer+cookie）。
- 杀进程小心：`lsof -i :50664` 的 ESTABLISHED 行含 **manager** pid，勿误杀。
- 队列：manager.sqlite `inbox.delivered=0` 即积压，当前 0。

## 6. 测试注意

- `tests/service-script.spec.ts` 操作真实脚本：跑全量前先停真实服务；其 `run()` 已固定 `DSH_AIWS_NEXT_PROFILE: 'superagent'`。
- `tests/mission/fold-at.spec.ts` 依赖 store 单调时钟（`lastTsMs+1`），勿改回 `Date.now()`。

## 7. 建议的接手顺序

1. §4 B 方案（打通全链路）。
2. 真机飞书卡片 e2e（先发测试群，需用户同意）。
3. 002 编排器 Source + 派生授权（把 Worker 自编排升级为 Eval 闸门管线）。
4. 004 采集器 + 调度权重；003 planner 会话化。
5. 005 剩余体验（L1b/L2/L3/时间旅行 UI/按钮回调）。
6. 四时刻管线（M0 已量化 700-1100 行，单独排期）。

## 8. 不要做的事

- 不删 `~/.dsh/profiles/superagent-manager` 与 `~/.dsh/state/superagent*`（回退路径）。
- 不往真实飞书群发测试卡片（未经用户同意）。
- 不 `git push`（用户未要求）。
- **PR 一律用中文**（用户硬性偏好）。
