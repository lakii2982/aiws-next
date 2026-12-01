# 001 · 任务怎样保存，中断后怎样继续

一次交付分为改代码、跑检查和交付结果。假设检查已经跑完，服务却在保存进度时重启，接手的人能不能看到上一次的结果？设计要求系统恢复到最后一次完整记录，不能再派一遍任务或再发一次成果。

本篇约定任务编号、依赖关系、写入顺序和恢复规则。文件格式及兼容要求见第 1、4、6 节。插件使用 SQLite，文件与数据库的对应关系须经 M1 恢复测试确认。 [总体设计](000-ai-workbench.zh-CN.md) · [验证结果](m0-results.zh-CN.md)

## 1. 存储布局（任务与使命如何保存）

以下是必须保持的**逻辑文件协议与兼容布局**。它定义“权威事件日志 + 单一兼容快照”的行为，不预先决定 v7 插件的物理持久化映射：

```text
.workspace/
  jobs/JOB-<n>/job.json      # 唯一兼容快照：保留 v1 全部字段 + 可选 orchestration 字段 + applied_txn（原子替换写入）
  jobs/JOB-<n>/events.jsonl  # 事务信封日志（只追加、不修改，作为状态恢复的权威历史记录）
```

两项关键约束：

1. **使命就是一条普通的根任务，不另建目录**：一个“使命（Mission）”在存储上直接是一条 `kind=goal` 的普通任务（`JOB-<n>`），使命编号（`mission_id`）直接复用该根任务的编号（JID），**不设立独立的 `missions/` 目录**。这样既沿用既有任务管理逻辑，也避免两套任务编号互相转换。
2. **只保留唯一快照 `job.json`，不另设 `state.json`**：已应用事务号（`applied_txn`）等编排运行元数据直接存进 `job.json`。历史上若同时维护 `job.json` 与 `state.json` 两个快照文件，在两次替换之间断电就会造成两个视图不一致；合并为单一快照后，彻底消除了双视图分叉窗口。

## 2. 字段规格与状态映射

### 2.1 v1 基础字段与升级标记兼容

- **基础格式保持不变**：现有 v1 任务的所有字段原样保留，格式版本号（`schema_version`）恒为 `1`。没有 `orchestration` 字段的老任务文件天然合法。
- **M1 阶段不修改历史升级标记文件**：在与 AIWS 标准版历史升级链路的兼容前提下，M1 **不改动** `engine/upgrade-schema.txt`，继续保持其中的精确匹配标记 `employee-additive-v1`。原因是旧版启动器会在激活新版本前，用自身内置常量整串比对候选版本的声明文件；如果在旧启动器认识新标记之前就修改该文件，旧启动器会直接拒绝升级。未来若标准版侧确需引入新标记，必须先发布能够识别新能力的启动器，再更新声明文件。插件内 TypeScript 使命存储自身独立管理结构演进，不走标准版的 `upgrade-schema` 通道。

### 2.2 `orchestration` 编排扩展字段（全部可缺省）

所有与多步骤编排相关的信息统一挂在 `job.json` 的可选命名空间 `orchestration` 下；未开启编排或老版本任务可以完全缺省这些字段。不同字段有明确的写入归属（结构字段由使命事务独占写入，运行字段由节点事务独占写入，互不覆盖，详见 §5）：

| 字段名 | 中文含义与用途 | 写入归属 / 适用对象 | 关键说明与约束 |
|---|---|---|---|
| `mission_id` | 所属使命编号 | 结构字段（使命事务） | 复用根任务 `JOB-<n>` 的 JID |
| `parent_id` | 父节点任务编号 | 结构字段（使命事务） | 指向树形拆解中的上级节点 |
| `edges[]` | 节点依赖关系列表 | 结构字段（使命事务） | 描述节点间的前后置依赖，提交时强制校验无环 |
| `kind` | 节点类型 | 结构字段（使命事务） | 如根使命为 `goal`，规划步骤为 `plan` 等 |
| `priority` | 任务优先级 | 结构字段（使命事务） | 用于调度排序 |
| `deadline` | 截止时间 | 结构字段（使命事务） | 使命或节点的时限约束 |
| `phase` | 编排细粒度阶段 | 运行字段（节点事务） | 共 9 个取值（见 §2.3）；字段缺省时由 v1 `status` 按 §2.3 反推 |
| `executor_expected` | 期望执行者画像编号 | 编排规划字段 | 记录规划器打算派给哪位执行者；与实际派出的运行实例分开保存 |
| `pool` | 派单额度池提示 | 编排提示字段 | 仅作调度参考提示，额度池余额与预留的权威记录见 [004-pool-registry.zh-CN.md](004-pool-registry.zh-CN.md) |
| `attempts[]` | 执行尝试历史列表 | 运行字段（节点事务） | 每条尝试含 8 个子字段：`n`（尝试序号）、`executor`（实际执行者）、`dsh_assignment_id`（DSH 原生派工记录编号）、`run_ids[]`（外部 CLI / 宿主运行编号列表）、`started_at`（开始时间）、`ended_at`（结束时间）、`outcome`（结果）、`report_ref`（报告引用）。**必须把 `dsh_assignment_id` 与外部 `run_ids[]` 分开存储**，因为一次 DSH 派工（Assignment）可能拉起多次外部 CLI 运行 |
| `orchestrator_binding` | 规划会话绑定信息 | 仅使命根节点 | 结构为 `{planner_session, lease_epoch, consumer_cursor}`，分别记录当前持有规划权的会话、规划租约代次、以及已确权处理的事件消费游标 |
| `card_ref` | 飞书任务进度卡片引用 | 仅使命根节点 | 结构为 `{platform_message_id, detached}`，记录飞书平台卡片消息编号及该消息是否已失效脱离（详见 [005-experience.zh-CN.md](005-experience.zh-CN.md)） |
| `preferences` | 用户偏好执行者设置 | 仅使命根节点 | 结构为 `{preferred_executors[], avoid_executors[]}`，承接用户在对话中用自然语言提出的偏好或回避要求，作为执行者选择约束（见 [003-planner-loop.zh-CN.md](003-planner-loop.zh-CN.md) §6） |
| `contract_version` / `ignite_at` / `ignition_mode` | 执行方案版本、计划开始时间与启动方式 | 仅使命根节点 | 持久化当前执行方案与启动控制信息（见 [005-experience.zh-CN.md](005-experience.zh-CN.md) §5）。按 v6 产品裁定，可逆工作默认立即开始执行，无需等待倒计时或宽限窗；倒计时与等待批准相关字段仅在有外部影响的受控使命中生效 |
| `short_code` | 使命短编号 | 仅使命根节点 | 格式为 `M-<nn>`，在注册使命时分配并持久映射到根任务 JID，用于飞书卡片顶栏显示和群聊短语指定目标使命（见 [005-experience.zh-CN.md](005-experience.zh-CN.md) §3） |
| `integrity` | 存储完整性标志 | 崩溃自愈系统写入 | 正常缺省；当检测到日志事务号空洞或乱序等损坏情况时置为 `corrupt`（见 §2.3 与 §4） |

> **快照根级补充字段**：`job.json` 同时保存 `applied_txn`（整数），记录本快照已同步到 `events.jsonl` 中的哪一条事务号，用于重启恢复时判断快照是否落后于日志。

### 2.3 编排阶段（`phase` 九态）与 v1 状态（`status` 六态）双向映射

为了既不破坏旧版工具对 6 个基础状态的识别，又能精确表达编排过程中的每一步进展，任务同时保留 v1 的 6 个 `status` 与编排层的 9 个 `phase`，并保持如下对应关系：

| 编排阶段（`phase`，九态） | 对应 v1 状态（`status`，六态） | 给产品/操作人的日常含义 | 关键边界说明 |
|---|---|---|---|
| `planned` | `new` | 已拆入计划，前置任务尚未完成，暂不可派发 | 缺省反推：无 `phase` 的老 `new` 任务按新建态处理 |
| `claimable` | `new` | 前置依赖已全部验收通过，等待派发执行 | 与 `planned` 共享对外 `new` 状态 |
| `claimed` | `in_progress` | 已被认领或已下发，准备启动执行 | 活跃运行中 |
| `running` | `in_progress` | 执行者正在实际干活 | 活跃运行中 |
| `failed` | `in_progress` | 本次执行尝试失败，但使命仍活跃，系统可自动重试或更换执行者 | **真实细态以 `phase` 为准**；对外仍投影为 `in_progress`，避免旧视图误判整个任务已结束 |
| `blocked` | `blocked` | 等待人工输入或外部条件解除阻塞 | 沿用 v1 原有阻塞语义 |
| `review` | `review` | 执行已产出结果，等待独立审核与验收 | 只有验收全部通过才进入 `completed` |
| `completed` | `completed` | 已通过验收正式完成 | 可解锁依赖该节点的下游节点 |
| `superseded` | `cancelled` | 该节点已被系统重规划后的新方案替代 | **区分机器替代与人工取消**：人工停止仍沿用 `cancelled` 的 v1 原义；系统改图替代通过 `phase=superseded` 识别，便于历史轨迹回放 |

**特别区分存储损坏标志（`corrupt`）**：
- `corrupt` **不是** `phase` 的第十个业务状态，而是独立的存储完整性标志（`orchestration.integrity = corrupt`）。
- 一旦任务被标记为 `corrupt`，系统自动将其切换为**只读保护状态**（拒绝所有新写入，防止二次破坏），并由诊断工具 `orchestra doctor` 报告详情，等待人工核查修复。

## 3. 事件记录与完整写入

### 3.1 事务信封结构

为了防止一次操作包含多条事件时中途断电、导致“写了一半生效一半”，`events.jsonl` 采用**一行即一个完整逻辑事务**的信封格式，每次写入通过**单次追加并刷盘（`append + fsync`）**原子落地。如果写入中途崩溃导致文件末尾留下不完整半行，恢复时将整条半行截断丢弃，整笔事务作废。

示例（事务号 42）：

```json
{
  "txn": 42,
  "ts": "2026-11-30T10:15:00Z",
  "actor": "planner",
  "actor_kind": "planner|adapter|worker|system|human",
  "events": [
    {
      "type": "replanned",
      "human_summary": "换 Codex 接手节点 #3",
      "payload": {}
    }
  ],
  "causal": {
    "fact_id": "dsh1:T-9:3",
    "prev_txn": 41
  },
  "revision_after": 12
}
```

字段说明：
- `txn`：本任务事件流内严格单调递增的事务号。
- `ts`：事务发生时间戳。
- `actor` 与 `actor_kind`：执行本次写入的操作者标识与角色类别（五选一：`planner` 规划器、`adapter` DSH 适配器、`worker` 执行者、`system` 系统内部组件、`human` 真人）。写入接口按调用方角色白名单鉴权，**模型不得自行声明或伪造调用身份**。
- `events[]`：本事务包含的事件列表；其中所有面向进度的事件都**必填 `human_summary`（不超过 60 字）**，直接作为飞书活卡片进展说明与执行汇总明细的数据来源。
- `causal`：因果关联信息。`prev_txn` 指向紧邻的上一条事务号；`fact_id` 为来自 DSH 的外部事实唯一编号，格式为 `<实例>:<聚合类型><ID>:<流序号>`（如 `dsh1:T-9:3`）。
  - 流序号由 DSH Store 在原业务事务内单调分配（见 [002-orchestrator-source.zh-CN.md](002-orchestrator-source.zh-CN.md) §5）；
  - 使命存储按每条外部流维护**已连续收到的最后一条记录序号（`watermark`）**；
  - 同一 `fact_id` 且内容一致的重复上报，幂等返回原回执；同一 `fact_id` 但内容不同，返回 `CONFLICT` 拒绝。
- `revision_after`：本事务保存到磁盘完成后对应的任务写版本号（`revision`）。

### 3.2 事件类型全清单（共 33 种）

为便于产品、操作与工程各方对齐，下表按用途分组列出全部 33 种事件类型（每个事件类型的最小载荷字段清单在实现 PR 的测试夹具 `fixtures` 中固化）：

| 分组 | 事件类型（正式标识） | 含义与关键统计口径 |
|---|---|---|
| **基线与规划（3 种）** | `baseline_import`、`planned`、`replanned` | `baseline_import` 用于迁移导入或吸收外来写入；`replanned` **必须附带诊断说明（诊断便签）**，供时间轴回放解释为何改图或替代旧节点 |
| **意图派发（3 种）** | `intent_submitted`、`intent_dispatched`、`intent_rejected` | 记录建票意图从提交、成功建票到被过滤/拒绝的全过程 |
| **执行生命周期（7 种）** | `claim`、`started`、`heartbeat`、`artifact_saved`、`checkpoint`、`report_received`、`completed` | 记录认领、启动、心跳保活、产物保存、检查点、收到执行报告与最终完成 |
| **验收评审（3 种）** | `acceptance_requested`、`acceptance_passed`、`acceptance_rejected` | 记录提交审核、验收通过、验收打回；注意只有满足验收全部条件才写入 `acceptance_passed` 并解锁下游（见 [003-planner-loop.zh-CN.md](003-planner-loop.zh-CN.md) §5） |
| **异常、更换与拦截（5 种）** | `failed`、`timed_out`、`executor_switched`、`scope_violation_blocked`、`superseded` | **`executor_switched` 必须与同执行者重试分开记录**（保证执行汇总中“更换执行者 N 次”口径准确）；**`scope_violation_blocked` 独立记录**（保证“拦截越界 N 次”可核对）；`superseded` 记录节点被新方案替代 |
| **额度、人工介入与备注（4 种）** | `quota_snapshot`、`attention_set`、`attention_cleared`、`note` | `quota_snapshot` 记录当时额度池快照供时间轴回放；`attention_set/cleared` 记录需要或解除人工处理；`note` 记录崩溃自愈修复等系统说明 |
| **使命级状态事件（8 种）** | `precheck_failed`、`contract_proposed`、`contract_amended`、`ignited`、`mission_paused`、`mission_resumed`、`budget_halted`、`mission_closed` | 专用于驱动飞书 8 态任务进度卡片的状态切换（依次对应预检失败、方案提出、方案变更、批准/启动执行、暂停派单、恢复执行、达到预算上限停止、使命关闭；详见 [005-experience.zh-CN.md](005-experience.zh-CN.md) §3、§12） |

## 4. 写入、重启和旧版改写

### 4.1 正常写入的 4 步提交顺序

对单个任务执行任何写入操作，都必须在持有该任务文件锁的前提下严格按以下顺序完成：

1. **版本核对**：检查调用方传入的预期写版本（`revision`）与当前最新快照是否一致；不一致立即报 `CONFLICT`。
2. **先落事务日志**：把完整的单行事务信封追加写入 `events.jsonl`，并执行 `fsync` 确保保存到磁盘。这是唯一提交点。
3. **原子替换快照**：在内存中将本事务应用到最新状态，更新 `applied_txn` 为本事务号，通过写临时文件后原子替换的方式更新 `job.json`。
4. **释放锁**。

### 4.2 五类崩溃与异常现场的自愈规则

当进程在任意一步突然退出、断电，或旧版程序绕过事件流直接修改了 `job.json` 时，**读路径在持有任务锁的前提下自动执行修复**（目录扫描必须能发现只有 `events.jsonl` 而缺少 `job.json` 的任务）：

| 异常 / 崩溃现场 | 如何识别 | 自动修复动作（全程在锁内执行） |
|---|---|---|
| **1. 事务已保存，快照未更新** | `job.json` 中的 `applied_txn` 小于 `events.jsonl` 末尾事务号，且快照无外来前进 | 从 `applied_txn + 1` 起按序折叠缺失的事务，原子重建 `job.json`，并追加一条类型为 `note` 的修复记录 |
| **2. 日志末尾出现半截未写完的行** | 末行 JSON 不完整或缺少合法行尾 | 直接截断文件至最后一条完整事务；未写完的半笔事务整体丢弃，绝不部分生效 |
| **3. 事务号出现空洞或乱序** | 相邻完整记录的 `txn` 不连续或倒退 | 不擅自猜测补号；将任务标记为 `orchestration.integrity = corrupt`，切为只读拒写，并由 `orchestra doctor` 报告人工处理 |
| **4. `job.json` 快照丢失** | 存在 `events.jsonl` 但不存在 `job.json` | 从第 1 条事务开始全量折叠事件流，重新生成完整 `job.json` |
| **5. 外来写入（旧版入口直接改了 `job.json`）** | `job.json` 的 `revision` 前进，但 `events.jsonl` 中没有对应事务 | 新旧两代写入入口统一使用同一把锁键（如 `'job:<jid>'`），且工作台为单机使用、升级前须先停止旧版实例不并发混跑。自愈时：先折叠自身尚未应用到快照的事务，再写入一条 `baseline_import` 事务吸收外来状态。**若遇到同 `revision` 双写冲突**（例如快照为 `applied_txn=7, revision=7`，新版写入 `txn=8, revision_after=8` 后崩溃，旧版随后基于快照 7 直接写出 `revision=8`），采用**双保留策略**：外来快照通过 `baseline_import` 入库保留，同时将冲突的未应用事务标记为 `orphaned` 留存证据，并由 `orchestra doctor` 报告人工核查，绝不静默丢弃任一笔已确认的写入 |

### 4.3 创建任务的重试与恢复

- **创建任务时的崩溃窗口自愈（M0 E2.3 精化结论）**：在注册新任务时，需要同时记录“幂等请求映射”和“任务本身”。如果只采用“先写映射、后建任务”，中间崩溃会导致重试报 `NOT_FOUND`；但如果单纯调换为“先建任务、后写映射”，中间崩溃又会产生对偶问题——重试时找不到映射从而按同一 `request_id` 建出重复任务。因此本规格规定：**当创建请求的幂等重试遇到“请求映射已存在，但对应 JOB 文件不存在”时，按原请求的载荷自愈重建该任务**；同时保留篡改防护——若相同 `request_id` 携带了不同载荷，依然返回 `CONFLICT` 拒绝。
- **重放恢复硬性约束**：任何日志折叠、崩溃自愈或快照重建过程，**只允许重建任务状态与元数据**；严禁再次写入业务文件字节、严禁触发对外发布操作、严禁重新向外部派工。产物记录通过原操作编号与文件内容的哈希值衔接，确保不会重复产生业务副作用。

## 5. 版本、规划租约和改图

### 5.1 为什么必须分离三个版本号

如果把“规划器续租”和“修改任务图结构”混用同一个版本号，规划器每续一次租约，就会把已准备好的待派发意图和待答复记录误判为过期（M0 E2.4 已实测证实旧版 `renew_claim` 会推进 `revision`）。因此，系统将版本职责严格拆分为三个独立计数器：

| 版本字段 | 中文含义 | 什么时候递增 | 绝不影响什么 |
|---|---|---|---|
| `revision` | 任务写版本 | 该任务的**任意一次写入**均递增（包括规划租约续期、保存检查点、更新运行状态等） | 不代表任务图结构发生了变化 |
| `graph_revision` | 任务图结构版本 | **仅在任务图结构变更时递增**（增删节点、修改依赖边、变更节点 `kind` 或授权范围 `scope`） | **规划租约命令绝不递增它**——续租不会使任何待派意图失效 |
| `applied_txn` | 快照已应用事务号 | 每次将事务应用并替换 `job.json` 快照时更新为最新 `txn` | 仅用于判断快照与日志的同步进度 |

### 5.2 专用规划租约命令（独立于旧 `claim_job`）

规划权用于保证同一时刻只有一个规划器会话在主导同一个使命的拆解与改图，**不复用旧版 `claim_job / renew_claim / release_job`**，而是提供 3 个专用命令：

1. `take_planning_lease(mission, epoch)`：获取或接管规划权。仅当尚无有效租约或原租约已过期时允许接管，新租约代次（`lease_epoch`）严格单调递增。
2. `renew(epoch, consumer_cursor)`：在持有当前有效 `epoch` 时续期，同时持久化已确权处理完的事件消费游标（`consumer_cursor`），防止崩溃重连后漏读或重复派发。
3. `release(epoch)`：主动释放规划权。

行为约定：三项命令均为单写者语义，持久化写入使命根节点的 `orchestrator_binding`（绑定 `planner_session`、`lease_epoch`、`consumer_cursor`），**只递增 `revision`，绝不递增 `graph_revision`**。

### 5.3 改图操作（`revise_task_graph`）

规划器每次修改任务图结构（拆解新节点、调整依赖、替代旧节点等），都必须调用统一的图修订事务：

```text
revise_task_graph(
  mission_id,
  patch,
  expected_graph_revision,
  node_expected_versions,   // 补丁中涉及各节点的前置预期版本映射（如原稿示意的 node_expected_versions{build}）
  lease_epoch,
  request_id
)
```

**租约代次防越权**：请求必须携带当前规划租约代次 `lease_epoch`。如果发生过租约过期接管，旧规划会话恢复后发来的延迟改图请求会因 `lease_epoch` 不符被直接拒绝，不会产生任何新的图变更或派工副作用。

**5 步事务执行顺序**：

1. **按固定顺序加锁**：先获取使命根锁，再按需获取节点锁。全程严格遵循**单向锁序 `mission → node`**，且同一把锁在单次操作内**只获取一次**（根任务自身也在受影响列表内时不得重复加锁），彻底避免死锁。
2. **原子前置校验**：
   - 对 `expected_graph_revision` 执行比较并交换检查（CAS），不匹配则返回 `CONFLICT` 及当前最新版本号；
   - 校验修改后的依赖图无环、引用的所有节点均合法存在（不含越权跨使命边）；
   - 校验 `node_expected_versions` 中涉及节点的当前版本完全匹配；
   - 校验所有节点的授权范围（`scope`）仍落在根授权上限之内。
3. **提交使命事务**：在使命根事务内一次性持久化结构字段变更、完整目标态图补丁，以及本次变更产生的待派发意图项（**图修订与待派项同一事务提交**，由唯一投递者 `orchestrator Source` 按游标拉取，消除“图已提交但规划器退出导致漏派”的窗口），并递增 `graph_revision`。
4. **节点投影延迟收敛**：受影响的各个子节点在各自节点锁内写入投影更新。如果中途某节点写入失败或进程重启，读路径只需按使命已提交的图补丁重放即可幂等收敛，不会留下半成品图。
5. **幂等回执**：相同 `request_id` 且相同载荷重复提交时，直接返回原回执；相同 `request_id` 但载荷不同，返回 `CONFLICT`。

### 5.4 结构与运行信息分别写入

为避免“使命级改图顺手把某个子节点刚刚提交的验收结果覆盖掉”，系统严格划分两类字段的写入权限：

- **结构字段**（`mission_id`、`parent_id`、`edges[]`、`kind`、`priority`、`deadline` 等）：**只能由使命事务写入**。
- **节点运行字段**（`phase`、`attempts[]`、DSH 派工镜像、验收结果等）：**只能由对应节点的事务写入**。

两域边界永不交叉，使命改图不会覆写节点的运行与验收记录，节点运行更新也不会篡改全局图结构。

## 6. 兼容旧任务与迁移验证

- **向后兼容读取**：任何不含 `orchestration` 字段的既有 v1 `job.json` 均视为合法任务，读取时按 §2.3 自动反推 `phase`。
- **旧版写者共存**：旧版写入路径继续受 `revision` 乐观锁保护，冲突时强制重读；若旧版程序回退后直接写入了 `job.json`，新版重新接管时通过 §4 的 `baseline_import` 吸收外来写入，不丢失任何已提交修改。
- **迁移基线与自愈**：
  - 独立迁移步骤会为每个活跃旧任务写入首条 `baseline_import` 事务，完整保存原任务状态、原 `revision`、以及全部已有产物引用与校验哈希。
  - 创建任务的幂等重试遵循 §4.3 自愈规则：遇到“映射已存在、JOB 文件缺失”时按原载荷自愈重建（M0 E2.3 精化结论）。
- **六类历史任务夹具（必须逐类验证）**：
  迁移验证必须覆盖以下 **6 类 v1 旧任务样本**（且包含**没有事件历史**的老样本，与 [M0 验证协议](m0-protocol.zh-CN.md) E2.1 一致）：
  1. `new`（新建未启动任务）
  2. `in_progress`（进行中任务，含已有检查点 `checkpoint`）
  3. `review`（待审核任务）
  4. `completed`（已完成任务，含已有交付产物 `artifacts`）
  5. `blocked`（已阻塞任务）
  6. `cancelled`（已取消任务）

  每类夹具都必须完整通过 **5 项连续操作验证**：① 升级迁移 → ② 迁移中途中断后重跑 → ③ 回退到旧版程序读取 → ④ 回退到旧版程序继续写入 → ⑤ 再次升级接管。
- **任务权威范围限制**：首发版本**仅支持本地权威工作区**。对于已经启用飞书远端任务权威（`active` 模式）的工作区，继续沿用原有路径运行，并在界面明确标注“工作台版未接管”，远端双向对账留待后续版本实现。

## 7. 用于查询的索引

- **M2 阶段（不建多表索引）**：为优先跑通端到端最小闭环，M2 不引入多表 SQLite 索引；状态展示与看板直接读取使命快照与节点列表。
- **M3 及之后（四张派生索引表）**：按需建立 SQLite 派生索引，包含 4 张表：`tasks`（任务）、`pools`（额度池）、`executors`（执行者）、`intents`（派单意图）。
- **索引可以重建**：索引可整体重建，且其异常不得影响派工与授权判断。重建输入必须是使命存储的权威快照与事件流。v7 中它们映射为文件、DSH Store 或 SQLite 的方式须经实现设计验证，并完整保留本规格的恢复和审计语义。

## 8. 模块接口和错误处理

按 v7 单插件产品形态，跨仓库 MCP 协议层已取消，以下接口在插件内部作为**使命存储模块契约**提供（见 [000-ai-workbench.zh-CN.md](000-ai-workbench.zh-CN.md) §8），接口名称、核心参数、回包字段与错误语义保持不变。所有写入操作均按调用方角色白名单鉴权（例如 `report_event` 仅限 DSH 适配器调用，规划器会话不持有该权限）。

| 接口名称 | 调用方与生效阶段 | 核心入参 | 预期回包与幂等规则 |
|---|---|---|---|
| `register_task_graph` | 规划器（M1 起） | 目标 `goal`、根节点定义、验收标准 `acceptance`、预算、幂等键 `request_id`、首个规划租约（`planner_session` + `epoch`） | 返回 `mission_id`、`revision`、`graph_revision`、`lease`；相同 `request_id`（同载荷）幂等返回原回执 |
| `revise_task_graph` | 规划器（M1 起） | §5 全部参数（`mission_id`、`patch`、`expected_graph_revision`、`node_expected_versions`、`lease_epoch`、`request_id`） | 返回新 `graph_revision`、受影响节点列表、待派项游标；版本或租约冲突返回 `CONFLICT` 并附当前版本 |
| `read_events` | 规划器 / 投影器 / Panel（M1 起） | `mission` 或 `job` 编号、`since_txn`、`limit` | 返回事务分页列表与下一页游标 `next_cursor` |
| `report_event` | **仅 DSH 适配器**（M1 起；规划器不可调） | `fact_id`、事件内容体 | 保存到磁盘后返回 `{txn, received_seq, watermark}`（本地事务号、本次收到的流序号、该流已连续收到的最后一条记录序号）；已知同载荷 `fact_id` 返回原回执；同 `fact_id` 异载荷返回 `CONFLICT` |
| `query_intent` | 规划器 / 适配器（M2 起） | `intent_id` | 返回意图状态机当前状态及有序裁决历史（完整状态与 5 种查询情形见 [002-orchestrator-source.zh-CN.md](002-orchestrator-source.zh-CN.md) §2） |
| `fold_events` | Panel 时间轴（M4 起） | `mission`、指定时刻 `t`、`include_quota` | 返回时刻 `t` 的折叠任务图状态与当时额度快照（见 [005-experience.zh-CN.md](005-experience.zh-CN.md) §5、§9） |
| `board_query` | Panel 看板（M3 起；M2 无） | 过滤条件、分页参数 | 返回基于派生索引的分页查询结果 |
| `pool_status` | 规划器 / Panel（M3 起） | 额度池 `id` | 返回池当前状态与多窗口余量信息 |
| `executor_profile` | 规划器 / Panel（M3 起） | 执行者 `id` | 返回执行者静态能力与动态画像统计 |

**错误码与业务状态严格分离**：
- 技术与并发错误沿用现有错误码：`INVALID_ARGUMENT`（参数不合法）、`NOT_FOUND`（记录不存在）、`CONFLICT`（版本冲突、租约代次不符或同键异载荷）。
- **业务处置结果**（如 `filtered` 被策略过滤、`needs_human` 等待人工扩权、`unknown` 状态待确认）与**传输/查询不可用**必须使用独立字段编码，**严禁混塞进错误码**，避免调用方把“暂时查不到”误判为“业务已失败”而重复建单。

## 9. 验收条件

以下 5 组用例全部通过且结果可从公开接口重新查询，方可签收使命存储契约（M0 E2 已在历史 Python 机制上验证了核心前提，插件内 TypeScript 实现须在 M1 逐条重新验收）：

1. **事务信封崩溃自愈与外来写入吸收**：
   - 分别注入 4 类崩溃现场：① 事务已保存但未替换快照；② 尾行写入半截；③ 事务号出现空洞/乱序（预期结果：标记 `integrity=corrupt`、只读拒写并由 `orchestra doctor` 报告）；④ 删除 `job.json`（预期结果：全量折叠重建）。
   - 注入旧入口直接修改 `job.json`（含与未应用事务同 `revision` 的双写交错）：预期结果是不丢失回退写入，同版本冲突触发双保留（`baseline_import` 入库 + 冲突事务标 `orphaned` + doctor 报告），且恢复过程不重写业务文件、不触发发布或派工。
2. **三版本隔离与专用规划租约**：
   - 规划器连续调用 `renew` 续租：预期结果是 `revision` 递增、`graph_revision` 保持不变，已提交的待派意图不会失效。
   - 模拟租约过期后新会话以更大 `epoch` 接管：预期结果是旧会话后续发出的 `revise_task_graph`、`renew`、`release` 全部被拒，无新副作用。
3. **任务图并发事务与收敛**：
   - 两个并发 `revise_task_graph` 竞争同一 `expected_graph_revision`：预期结果是一胜一败，败方收到 `CONFLICT` 与最新版本号。
   - 提交会形成依赖环的补丁、或节点前置版本不匹配的补丁：预期结果是全部拒绝且不留部分写入。
   - 注入节点投影写入中途失败：预期结果是读路径按使命补丁重放后自动收敛为一致状态。
4. **六类历史夹具迁移与兼容**：
   - 使用 6 类 v1 旧任务样本（`new`、`in_progress` 含 checkpoint、`review`、`completed` 含 artifacts、`blocked`、`cancelled`，包含无事件历史样本），逐类执行 5 项操作（升级、中断重跑、回退读、回退写、再升级）：预期结果是读写全部无损通过。
   - 在历史标准版兼容链路下验证 `upgrade-schema.txt` 仍为 `employee-additive-v1`，旧启动器预检通过；模拟“创建请求映射存在但 JOB 文件丢失”后重投：预期结果是按原载荷自愈重建，而同 `request_id` 异载荷返回 `CONFLICT`。
5. **幂等重放与冲突防护**：
   - 对相同 `fact_id`（`report_event`）和相同 `request_id`（`register_task_graph`、`revise_task_graph`）重复调用：预期结果是返回原回执、不重复记账或建节点；相同键携带不同载荷调用：预期结果是一律返回 `CONFLICT`。
