# 000 设计评审 · codex

## TL;DR（≤200字）

建议修改后再实现自动派工。AIWS 管使命、DSH 管执行的分工可保留。企业模式会拒绝 planner Trigger，同一使命线程的两个节点还可能只开一张票。即使开票成功，现有 Outbox、任务日志和本地 CLI 也没有共同的恢复边界。M1 可先做兼容读模型，启用写入前须确定授权、提交点和双向对账协议。

## 阻塞级问题（不动工解决不了的）

以下引文中，A 指 `AI Workspace/aiws_core`，D 指 `DSH-SUPERAGENT`，均在 `/Users/lakii2982/项目/` 下。B 指本机 Codex 已安装的 `agent-bridge/0.5.0`。本文依据本地代码推演故障路径，表中验收项供实现时实测。草案章节均指 A 的 [A/engine/docs/next/000-ai-workbench.zh-CN.md:1–5](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:1>)。

### 1. 普通 Source 能提交候选，企业策略目前拒绝机器派工

草案 §3.1–3.3 假定一个获准的飞书使命可以派生子票。普通模式下，具名 planner 按机器人身份提交，须满足来源监听、机器人准入、`auto` 和启用规则匹配，默认 `observe` 只记“本会接受”。在 `enterprisePilot` 下，入口只对特定结构化 GitHub CI 为非人事件开例外，gate 拒绝非人建单，Worker 工具表还剔除了 `subagent_*` 与 `fleet`。即便飞书根请求已获准，首个子节点也可能在入域时就被过滤。[D/docs/002-authorization.md:77–101](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/002-authorization.md:77>) [D/src/policy.ts:200–244](</Users/lakii2982/项目/DSH-SUPERAGENT/src/policy.ts:200>) [D/src/policy.ts:264–271](</Users/lakii2982/项目/DSH-SUPERAGENT/src/policy.ts:264>) [D/src/app/sessions.ts:71–77](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/sessions.ts:71>) [D/src/app/sessions.ts:310–321](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/sessions.ts:310>)

**开工条件**是定义宿主可校验的派生授权。保留 planner 自己的 Source 身份，引用原始飞书 Trigger、根 Ticket/Mandate、受权项目和目标仓库；在目标 Engine 判定子动作、路径与预算是否落在授权内，扩权再回飞书取得新授权。`strength` 由 gate 给出，`Mandate.scope` 当前是文本，Ticket 的路径范围另有字段，空缺还代表整仓。三者不能从节点卡原样赋权。Policy 更新会重评在跑的 Eval；普通模式的在途票只接到通知，企业工具另有撤权检查，均须规定对待派、在途和恢复工作的处理。尤其要把人停根票的决定传至已开子票，并拦住尚在途中或恢复后重投的旧意图。[D/docs/001-domain.md:27–37](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/001-domain.md:27>) [D/src/core/evals.ts:338–347](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/evals.ts:338>) [D/src/core/model.ts:125–132](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/model.ts:125>) [D/src/core/model.ts:309–315](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/model.ts:309>) [D/docs/002-authorization.md:107–129](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/002-authorization.md:107>)

### 2. 同一使命 Thread 会把两个独立节点合成一张票

A、B 两个节点在同一轮 pass 前抵达同一主 Thread。`Intake` 仅凭 `trigger.id` 去重；`Evals.start` 把 pending 合成一个 Eval，选一个 primary；accept 用该 Eval ID 建**一张**票，整批 Trigger 共用一个 Decision。票订阅批次里各 Trigger 的 Threads。此后普通模式下同线程的机器消息还可扇出给活票，人的所属跟进由原 Worker 处理，可能根本不进新 Eval。§10.2 的“节点版本入 ID”只区分事件，§10.6 的时间排序也不能让已经执行的旧指令回退。[D/src/core/intake.ts:19–63](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/intake.ts:19>) [D/src/core/evals.ts:100–135](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/evals.ts:100>) [D/src/core/evals.ts:338–369](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/evals.ts:338>) [D/src/core/tickets.ts:37–55](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:37>) [D/docs/002-authorization.md:18–44](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/002-authorization.md:18>)

**开工条件**是明确一次授权工作的粒度。一个可行落位是以“节点的一次建票意图”为主 Thread，把使命 ID 作为关联元数据，飞书原话题由根票接收。提交同一意图始终生成同一个 Trigger ID，内容摘要不同即报冲突；加优先级、改依赖只提交图修订，同范围重试指向旧票，范围变化才产生新的建票意图。迟到意图携带原图版本，准入和执行前核验是否仍有效；已运行的旧版本按宿主停工回执移交。验收应同时发两个可执行节点，再把两条消息反序重放，最终仍得到两份可独立追踪的裁决，各只关联自己的工作。[D/docs/001-domain.md:27–37](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/001-domain.md:27>) [A/engine/docs/next/000-ai-workbench.zh-CN.md:73–85](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:73>)

### 3. 换将、结束 Assignment 和使命验收是三种不同的决定

§3.1、§5.3 把换 CLI、Assignment 终态、下游解锁连在一起。DSH 的 Assignment 绑定 Ticket 的 Worker，同一 Worker 可以启动多个外部 CLI。现有 retry 只接受特定故障阶段，通过人用入口启动，沿用原 Session、目录、分支和模型；宿主重启也可能自行替换 Assignment。更关键的是，`waiting/blocked/failed` 只是 Report；重试可发 `assignment.ended`，正常关票却可只发 `ticket.ended`。按前一个事件解锁依赖，会在“刚刚重试”时提前开工，又会漏掉成功关票。[D/docs/003-execution.md:139–156](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/003-execution.md:139>) [D/src/app/tools/main.ts:161–165](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/tools/main.ts:161>) [D/src/core/assignments.ts:101–135](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/assignments.ts:101>) [D/src/core/tickets.ts:368–385](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:368>) [D/src/core/tickets.ts:403–412](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:403>) [D/docs/013-worker-local-agents.zh-CN.md:23–34](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/013-worker-local-agents.zh-CN.md:23>)

**开工条件**是按所有者落状态。AIWS 决定节点目标、依赖、替代和验收；Engine 独占开合票、重试和更换 Assignment；在节点上分别记录期望执行者、实际 Assignment 和其下的外部运行 ID。保持同范围的机器重试须由 DSH 增加有策略依据、校验当前 Assignment 的窄命令；人停单的授权不可借用。超时先查 DSH 与进程，确认旧写者停止后才移交写权限；迟到报告保留历史，只接受当前代次的结果。DSH 的 `ready` 在无跟随 PR 时可直接关票，有 PR 时可能等审；AIWS 的完成仍须通过验收项、受检版本和必要发布，只有这一步解锁有相应完成依赖的下游。[D/docs/003-execution.md:96–118](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/003-execution.md:96>) [D/src/core/tickets.ts:164–188](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:164>) [D/src/executor/dsh.ts:543–558](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/dsh.ts:543>) [A/engine/aiws/jobs.py:167–189](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:167>)

### 4. 跨库投递缺持久回执和补账，两个方向都能永久分叉

§2.2 把 Receipt 也列给 Engine，实际 Receipt 由 Outbox 独写，排队工作由 Effects 独写。§3.5 的原子性只覆盖本地状态与发送意图。现有 Outbox 面向 Channel，可在不再监听或目的地消失时记为 dropped；同票同会话较早的消息失败三次后，后面的消息可以先送。Effects 对相同 `(kind,key)` 会替换待发载荷。现有域事件还没有通用的 Report、Attention 设置/清除或 stage 变更事件。这些语义均会影响使命历史。[D/docs/007-architecture.md:259–269](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:259>) [D/src/app/outbox.ts:26–50](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/outbox.ts:26>) [D/src/app/effects.ts:59–64](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/effects.ts:59>) [D/src/core/ports.ts:92–109](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/ports.ts:92>)

| 故障窗口 | 按草案留下的状态 | 两端应如何收敛 |
|---|---|---|
| 图已提交，planner 在发 Trigger 前退出 | AIWS 有待派节点，DSH 无记录；若无后续消息可永远不醒 | 图修订与待派意图同次提交；只选一个投递者。Source 重启按游标重送，以相同 ID 查询 disposition、Decision 和 Ticket；`filtered/ignore/unavailable` 也有去向。 |
| Engine 已开票或关票，AIWS 不在线；或 AIWS 已落盘但 ACK 丢失 | 漏报让节点永久等待；重放会重复记 attempt、用量或验收 | 在 Engine 原事务中用现有 Effects 写入每个事实独立的键。提交后调用 MCP，AIWS 先持久化去重记录和事实，再返回同一回执。永久拒绝留待处理，可按 ID 修复重送。 |
| 旧 Assignment 结束事件晚于新 Assignment 开始，或旧票在人回复后重开 | 看板可能倒退、重复解锁，或继续把恢复工作显示成已结案 | 每个 DSH 实例及聚合有连续序号，消费方记录已应用水位。缺号补拉，过期代次只进历史。重连时按实例、Trigger、Ticket、Assignment 比较 DSH 快照与 AIWS 绑定；当前态可对齐，缺失历史须从持久事实补回。 |

可把审计事实保存在现有 Store，再由 Effects 送出。Runtime 已在同步 Engine 回调内入队消息，适合在同事务落投递意图；跨进程调用应在提交后执行。把 Report、恢复、Attention 变更及清除连到实际发生变更的位置；仅订阅现有事件名会漏报。飞书回执与 AIWS 入账回执各自独立。[D/src/app/runtime.ts:145–161](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/runtime.ts:145>) [D/src/app/store.ts:134–161](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/store.ts:134>) [D/src/core/assignments.ts:112–135](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/assignments.ts:112>) [D/docs/007-architecture.md:595–608](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:595>)

### 5. 事件日志没有唯一提交点，无法兑现“删掉 job.json 即可重建”

§4.2 的样例只有 `ts/actor/type/payload`。现实现先写 revision 快照，再写作为提交点的 `job.json`，最后生成 HANDOFF。若先写新日志后崩溃，旧读取入口仍看到旧 revision；若先写任务后崩溃，重放日志会回退任务。产物字节另有 prepared/committed 日志与修复；租约、反馈和检查点也各会推进 revision。仅记录派工事件既丢失旧任务基线，也重建不了这些字段。已有创建逻辑就暴露了这类窗口：先持久化请求 ID 到新 JOB 的映射，再保存 JOB；两步之间退出，同键重试会读一个尚不存在的 JOB。按节点加锁还无法阻止两个 planner 分别提交“A 依赖 B”和“B 依赖 A”。[A/engine/aiws/jobs.py:73–89](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:73>) [A/engine/aiws/jobs.py:103–121](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:103>) [A/engine/aiws/jobs.py:191–205](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:191>) [A/engine/aiws/jobs.py:299–330](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:299>) [A/engine/aiws/workflow.py:11–37](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/workflow.py:11>) [A/engine/docs/next/000-ai-workbench.zh-CN.md:124–146](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:124>)

**开工条件**是选择一个可恢复的提交点。若选文件日志，本地迁移先记录含完整有效任务状态、原 revision 与产物引用的基线；其后所有写入口在同一锁内检查版本，写入完整记录并同步到磁盘，再原子替换带已应用序号的快照。每条记录要有版本、事件 ID、来源、因果引用和序号，区分相同 ID 重试与不同载荷冲突；明确尾行部分写入的识别与修复。启动先追平快照和索引再服务。整图改边须对使命根 revision 做一次 CAS，原子验证节点版本、依赖存在、无环和项目授权；可在根日志一次提交图补丁，再派生各节点视图。产物日志以原操作 ID 与文件 hash 衔接，重放恢复记录不得再次写业务字节、发布或派工。

### 6. schema v2 按现稿落盘会破坏 v1 读写和升级回退

可选顶层字段与默认值有机会做到加法。直接写 `schema_version=2` 或把 `status` 换成 §4.1 的枚举，现有 `Jobs.validate` 分别报 `SCHEMA_UNSUPPORTED` 或 `INVALID_DATA`；旧 `scan` 会跳过异常任务。新列表遗漏 `in_progress/cancelled`，旧 checkpoint 限定字段、状态迁移、完成条件及显式重开，旧“活跃任务”只排除已完成和已取消。飞书模式按六种状态映射，读走远端权威，写先远端再本地；远端回执不明确时有单独的 pending 对账。飞书群只是入口，不能据此推定任务权威模式。[A/engine/aiws/jobs.py:5–8](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:5>) [A/engine/aiws/jobs.py:39–89](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:39>) [A/engine/aiws/jobs.py:150–189](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:150>) [A/engine/aiws/jobs.py:246–261](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:246>) [A/engine/aiws/remote_store.py:16](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/remote_store.py:16>) [A/engine/aiws/remote_store.py:95–120](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/remote_store.py:95>)

`upgrade-schema.txt` 当前只有一个 token，升级器整串精确匹配；追加一行也会拒绝候选版本。升级还会在激活前用候选代码读取真实工作区，失败时恢复程序指针。若“读时升级”写回新版文件，回退的旧程序就可能读不了。**可先交付**纯读默认值，保留 v1 对外状态，另加可选编排阶段；明确六态双向投影、已取消/重开语义、旧写者如何同步日志或被有序停用。单列 schema/迁移 PR，和索引、看板分开。用六类旧任务及无事件历史样本验证升级、中断重跑、回滚读取和继续写入。飞书 active 模式须指定日志与远端谁提交、如何处理 `REMOTE_UNCERTAIN`；若首发仅支持本地权威，应让 active 工作区继续原路径并明确显示能力范围。[A/AGENTS.md:24–31](</Users/lakii2982/项目/AI Workspace/aiws_core/AGENTS.md:24>) [A/engine/upgrade-schema.txt:1](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/upgrade-schema.txt:1>) [A/engine/upgrade.py:154–159](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/upgrade.py:154>) [A/engine/upgrade.py:246–268](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/upgrade.py:246>) [A/engine/ARCHITECTURE.md:23–27](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/ARCHITECTURE.md:23>)

### 7. 群聊、planner 与宿主 CLI 之间缺少可执行的权限边界

§3.3 允许 planner 外包规划；§5.2 允许先改权威任务图，再过派工 Eval。如果 planner 还能改验收项、写入伪造的运行事实、取消节点或调用发布确认，后续 Eval 即使拒绝也撤不回这些效果。飞书正文、引用、附件、历史记忆和 CLI 报告都会进模型上下文。它们可以提供事实，授权必须由可信来源给出。AIWS 明确说明 scope、租约和确认字段约束工具内流程；普通 Worker 以操作系统用户运行，插件 CLI 自带权限，worktree 和事后 diff 都挡不住已经发生的工作区外写入或外发。[A/engine/docs/next/000-ai-workbench.zh-CN.md:167–198](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:167>) [D/docs/002-authorization.md:3–22](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/002-authorization.md:3>) [D/docs/003-execution.md:23–33](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/003-execution.md:23>) [D/docs/013-worker-local-agents.zh-CN.md:27–40](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/013-worker-local-agents.zh-CN.md:27>) [A/engine/ARCHITECTURE.md:23–27](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/ARCHITECTURE.md:23>)

**开工条件**是按角色落实权限。planner 只读获准范围并提交受校验的图修订；DSH 适配器独占运行事实写入；发布入口核验有确认权的发言人、原始飞书消息、决定 ID 和确切制品 hash，模型给出的 `confirm=true` 不构成人的同意。消息正文和引用作为标明来源的数据传递；分包只获得本节点所需材料，工单目录、凭据、网络目的地和可用工具由宿主限定。受治理的 `orchestrator_agent` 已有沙箱探测、只向当前 Assignment 回报与越界 diff 核验，可先复用。其他 CLI 达到同等隔离及终止能力后再授予写权，纯规划委托也走同一受控入口。验收覆盖未授权群成员的引用、目标仓未授权、旧版成果确认和工作区外写入被拒绝。[D/src/executor/agents.ts:179–215](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/agents.ts:179>) [D/src/executor/agents.ts:610–623](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/agents.ts:610>) [D/docs/007-architecture.md:562–573](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:562>) [A/engine/INTERFACE_SPEC.md:83–88](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/INTERFACE_SPEC.md:83>) [A/engine/INTERFACE_SPEC.md:100–102](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/INTERFACE_SPEC.md:100>)

## 重要问题（设计缺口/风险，附建议）

### §8 需要能支撑一次掉线恢复的最小 MCP 契约

草案列出工具名，但无法据此实现“读取权威图 → 提交 → 找回裁决 → 恢复消费”。当前 AIWS 是本地 stdio MCP，CLI 与 MCP 共用服务；DSH 的 Source 宿主已有 `receive`、事务和自有游标。建议按下表划分读写调用者，优先扩展已有接口。同一修订只由一个组件投递；例如 orchestrator Source 经 MCP 拉取已提交意图，在 DSH 本地将接收与游标推进放进同一事务。唤醒只作提示，重启可从已确认位置补读。[A/engine/docs/next/000-ai-workbench.zh-CN.md:247–256](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:247>) [A/engine/ARCHITECTURE.md:7–12](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/ARCHITECTURE.md:7>) [D/src/app/source-context.ts:42–66](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/source-context.ts:42>)

| 谁调用谁 | 必须可观察或执行的操作 | 必须约定的回包与拒绝 |
|---|---|---|
| planner → AIWS | 按获权使命读权威图、节点和当前版本；原子注册或修订；申请或接管规划租约 | 返回 `mission_id/graph_revision`、节点绑定与当前代次。写入携带预期版本、请求 ID、载荷摘要和租约；同请求返回原回执，冲突返回可重新规划的当前版本。 |
| Source ↔ AIWS / DSH | 按游标取待派意图；按实例和 Trigger ID 查接收、决策及绑定；查询 Ticket 当前 Assignment、stage 和实际执行主机 | 区分待评、过滤、策略拒绝、重评、已开票、结果未知。未知先查原记录；规定实例重启、分页中断、权限撤回与失效游标的行为。 |
| DSH 适配器 → AIWS | 以受认证的实例身份报告运行事实和用量；planner 按使命读取增量，按序号补缺；从一致快照加游标接管 | 回传已持久化事件 ID、接受序号、水位或缺口。相同 ID 不同载荷拒绝。看板返回索引水位和滞后，派工前读权威记录。 |
| Worker / 审核人 → AIWS | 用已有 `claim_job/renew_claim/release_job`、`save_work_checkpoint`、成果发布与验收入口；将独立评审绑定到 attempt 和证据 hash | 区分租约过期、revision 冲突、审批待决和版本过期。写稿会推进 job revision，下一次 checkpoint 使用保存回执；`graph_revision` 与单任务 revision 各自比较。 |

建议在握手中报告协议版本和所支持的操作。现有 `open_work` 对项目歧义返回候选，已有人工发布决定可绑定具体版本；应把这些语义接入飞书。已有 `orchestrator_read` 能按 Ticket 查看 Assignment、输入和结果，可作为对账读端。白名单由宿主按会话身份下发，使 planner 无法冒充采集器、DSH 或审核人。[A/engine/INTERFACE_SPEC.md:13–25](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/INTERFACE_SPEC.md:13>) [A/engine/INTERFACE_SPEC.md:74–88](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/INTERFACE_SPEC.md:74>) [A/engine/INTERFACE_SPEC.md:100–102](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/INTERFACE_SPEC.md:100>) [D/docs/007-architecture.md:591–614](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:591>)

### 飞书入口、Planner 唤醒与人答复都有明确的现有所有者

首次飞书 accept 会原子建立根 Ticket **并启动首个 Worker**。若 planner 也接收同一指令，两者可能同时拆单。现有 Sessions 把 relay 给主会话，普通 notice 不唤醒；`evaluateDue` 处理 Eval 到期、待处理队列与恢复，缺少 CLI 存活或心跳观测。仅创建 planner 预设，无法获得无人在线时的续跑。应指定根 Worker 与 planner 的单一规划责任、使命到会话/消费游标的持久绑定、合并唤醒与故障接管；让适配器采集心跳，Passes 安排到期检查，避免把“无消息”认作“进程已死”。[D/src/core/tickets.ts:37–55](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:37>) [D/docs/007-architecture.md:93–94](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:93>) [D/docs/007-architecture.md:233–239](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:233>) [D/docs/007-architecture.md:622–635](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:622>) [A/engine/docs/next/000-ai-workbench.zh-CN.md:87–93](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:87>)

多仓 manager 已将同一 bot/群绑定到一个仓，话题固定到仓，回复要求该仓及 bot 拥有原消息。跨仓子票不能直接假设自己可回群。建议根票持有原 bot/群/话题/消息 ID，仅由根票汇总回复；子票需人工处理时，关联具体 Attention ID、子票与版本，由根票转达并验证回答者。两个子票同时提问、旧问题被撤回、群中他人引用“同意”，都不应让下一条回复误批。跨仓派工另在目标仓校验权限。[D/src/manager/store.ts:150–159](</Users/lakii2982/项目/DSH-SUPERAGENT/src/manager/store.ts:150>) [D/src/manager/store.ts:181–197](</Users/lakii2982/项目/DSH-SUPERAGENT/src/manager/store.ts:181>) [D/src/manager/runtime.ts:805–817](</Users/lakii2982/项目/DSH-SUPERAGENT/src/manager/runtime.ts:805>) [D/src/core/assignments.ts:104–123](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/assignments.ts:104>) [D/docs/000-philosophy.md:9–15](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/000-philosophy.md:9>)

### agent-bridge 接入还差一次可对账的“启动外部进程”

DSH 的 `subagent_*` 在完成时唤醒 Worker；本机已安装的 bridge 0.5.0 支持 Codex、Kimi、OpenCode、Antigravity，Claude 可经 DSH 自身委派。bridge 的 `delegate_task` 在宿主创建新 ID、启动独立 runner 后返回，客户端凭 ID 查询结果。其输入契约没有调用方的幂等键或 Assignment 身份。若进程启动成功而响应丢失，重放会再起一个进程。取消返回 `canceling` 时，旧进程可能仍在写。建议在可信执行适配器及 bridge 接收端按同一委派键恢复原运行，持久关联实例、Ticket、Assignment、CLI 和 bridge task ID；丢回执可反查，重启后补取结果，取消确认后才让出写权限，迟到结果保留在原运行。仅有 DSH 侧的映射表，覆盖不了“远端已启动、本地尚未取得 ID”的窗口。[D/docs/013-worker-local-agents.zh-CN.md:17–34](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/013-worker-local-agents.zh-CN.md:17>) [B/README.md:3–9](</Users/lakii2982/.codex/plugins/cache/agent-bridge-local/agent-bridge/0.5.0/README.md:3>) [B/server/bridge.mjs:186–222](</Users/lakii2982/.codex/plugins/cache/agent-bridge-local/agent-bridge/0.5.0/server/bridge.mjs:186>) [B/server/bridge.mjs:270–307](</Users/lakii2982/.codex/plugins/cache/agent-bridge-local/agent-bridge/0.5.0/server/bridge.mjs:270>) [B/server/bridge.mjs:425–460](</Users/lakii2982/.codex/plugins/cache/agent-bridge-local/agent-bridge/0.5.0/server/bridge.mjs:425>)

### 额度快照只能提供调度依据，预算上限还缺执行机制

§5.4–6.3 中，两个 Worker 可能同时读到同一笔池余量并各自派工。切换 CCSWITCH 后，运行中的 CLI 还可能使用启动时的身份；旧窗口的用量晚到，也可能被计入新窗口。Assignment Report 的现有字段是状态、摘要、时间和检查，受治理 CLI 的运行结果另有 usage；不能假定每个后端都给出同口径用量。建议按实际启动固定池、绑定版本及窗口，分别标明采样时间、单位和缺失值。派单时原子预留使命预算与共享池并发名额，按 run 去重结算；用量未知或外部消耗无法估计时降低并发，硬预算用已能计量的次数、时长等执行限制。一次便宜探针成功只能证明当时能调用，不能测出剩余额度。[A/engine/docs/next/000-ai-workbench.zh-CN.md:193–235](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:193>) [D/src/core/model.ts:224–234](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/model.ts:224>) [D/src/app/tools/executor.ts:43–49](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/tools/executor.ts:43>)

## 改进建议

**M1 只有兼容读取部分可以独立开工。** 写端依赖派工身份、图修订粒度、事件顺序、权威模式和迁移提交点；派生索引可以后置。M2 的“全量触发器”包含 M3 才会产生的池水位，M2 的人答复及首个可信授权又依赖 M4 的飞书回路。建议调整验收顺序，保留现有系统边界。[A/engine/docs/next/000-ai-workbench.zh-CN.md:180–191](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:180>) [A/engine/docs/next/000-ai-workbench.zh-CN.md:258–265](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/000-ai-workbench.zh-CN.md:258>)

| 顺序 | 交付及验收 |
|---|---|
| M1 前置验证 | 用真实 DSH 策略路径和临时 AIWS 工作区跑通“一条飞书授权 → 一个节点 → 一份可回读的裁决”。验证企业模式的允许/拒绝、父子授权、根票归属和存储提交点，再定 schema。 |
| M1 存储 | 单独做兼容迁移与事件写入口；删掉派生快照与索引后能重建，迁移中断可续，旧版回退仍可接续任务。图与索引功能各自验收。 |
| M2 最小闭环 | 先接一个受控执行后端、原话题回复和固定预算。两节点独立裁决，模拟一次真实失败、换将、迟到报告、人工停止与两端重启；检查只有当前获权者能写，下游只解锁一次。将依赖池数据的触发器移至 M3。 |
| M3 / M4 | M3 接共享池、并发预留、切换和窗口重置，验收两种外壳争用同一池。M4 再验多仓授权、跨天接管、完整舰队覆盖和三级看板，原群只收到需要决策或可使用的结果。 |

每个阶段保留能判定成败的对账值：已接受的建票意图对应几张票、当前节点对应几个可写执行者、已验收版本的 hash、生产端与消费端的连续序号。让测试在“图已提交未发出”“接收方已落盘未 ACK”“旧写者未退出”和“飞书权威已写未读回”四处中断；重启后从公开入口回读这些值。已有 DSH 并发、路由及交付测试和 AIWS 的产物/远端恢复接口可复用。[D/docs/007-architecture.md:435–451](</Users/lakii2982/项目/DSH-SUPERAGENT/docs/007-architecture.md:435>) [A/engine/aiws/jobs.py:373–410](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:373>) [A/engine/aiws/remote_store.py:148–160](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/remote_store.py:148>)

## 开放问题（需要产品决策）

1. **一句飞书授权可以走多远？** 用户指派 A 项目后，哪些目标仓、写操作、预算和自动重试次数已包含在授权内？到达边界时由谁在原群确认，谁可以停止整个使命？
2. **使命何时算完成？** 无须发布的分析、待审 PR、必须正式移交的文档，各自以什么证据解锁下游？人后来在已结话题追加请求时，是重开原节点，还是新增有版本的新工作？
3. **首发覆盖哪种任务权威？** 是否必须让已启用飞书远端任务权威的工作区直接运行 v2？该决定影响迁移规模、停写窗口和支持回退的版本。
4. **共享订阅的调度承诺有多强？** 余量未知、工具在工作台外也消耗额度时，哪些使命可以继续按估算派工，哪些必须排队？planner、探针与独立 reviewer 是否共用同一使命预算？

## 评分（各1-10）：架构合理度 / 可实施性 / 与DSH领域模型的契合度

| 维度 | 分数 | 依据 |
|---|---:|---|
| 架构合理度 | **7/10** | 将长线使命留在 AIWS、把授权执行交给 DSH，有利于跨天恢复；两者间的提交与补账仍需定义。 |
| 可实施性 | **4/10** | 单仓受控闭环可复用现有组件；企业准入、旧数据回退和外部进程启动回执都需要改动实际接口。 |
| 与DSH领域模型的契合度 | **5/10** | 用 Source 提交候选符合模型；当前的一节点一票、机器重试、分包与 Assignment 等价等假设，与现有裁决和执行语义冲突。 |
