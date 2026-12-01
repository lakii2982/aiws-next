# M0 E1+E3 实验结果 · codex

## 总览

**七组跨仓写契约均有未满足的断言。** 最早的写操作发生在 T1；另一个可以直接复现的换代问题是旧 worker 报告和 PR 绑定会落到新 Assignment 所在的票上。可单独冻结的领域语义见第三节。

| 轨道 | 编号 | 结论 | 用例通过 / 失败 | 决定判定的观测 |
|---|---|---|---:|---|
| E1 | E1.1 四时刻 | 红 | 1 / 9 | 四个入口在 T1 均产生副作用，T3 的四个越界目标也均成功。 |
| E1 | E1.2 合同版本竞争 | 红-缺机制 | 4 / 4 | 两个请求均持有版本 1，仅包事务时两者都生效。增加事务内版本比较后，四种交错均只生效一次。 |
| E1 | E1.3 撤销与断连 | 红 | 2 / 1 | B 在同步撤销代次之前，已为遗留运行票启动一个新 Assignment。 |
| E1 | E1.4 授权矩阵 | 红-缺机制 | 3 / 1 | 普通模式三条路径成立。企业模式启动后，实验注册的 Source 仍启用并监听。 |
| E3 | E3.1 意图裁决回读 | 红 | 3 / 2 | 同 ID 同摘要和同 ID 异摘要都返回 `duplicate`。 |
| E3 | E3.2 失败与重试 | 红 | 4 / 5 | 旧请求可建第三代，迟到报告可改新代，旧进程未退出时可建替代代次。 |
| E3 | E3.3 事实流水 | 红-缺机制 | 4 / 1 | 五次业务更新分别新增 1、1、0、1、2 个 Effects 键，未覆盖各步应当独立保存的事实。 |

2026-11-30 在 `m0-verification` 执行 `pnpm vitest run tests/m0`，用 JSON reporter 再跑一次。两次均为 **44 个用例，21 通过、23 失败**，退出码 1。红项保留为普通失败断言，跳过数为 0。`pnpm typecheck` 通过。另跑原有的 core-engine、store、effects、policy、agents、tools 和 runtime-concurrency 七组，585 个用例全部通过。

基线为 `bf6dcc8`，实验提交为 `4f45aca`，只含七个 spec。使用 Node 24.18.1、pnpm 11.7.0、Vitest 4.1.8。下文中“承载”指给现有组件接入测试适配器后观察到的结果。“红-缺机制”表示生产入口或持久化结构尚缺。行数为生产逻辑的粗估，跨实验有重叠。

## 各实验详情

| 编号 | 断言结果 | 证据 | 缺机制项的最小改动面 |
|---|---|---|---|
| E1.1 | Feishu accept 建根票、Mandate 和 running Assignment。T1 分别尝试文件写、shell 写、交付和子派工，四次均成功，未找到与目标关联的持久拒绝审计。根票还发起了一次配置的 prepare 命令。给出版本 1、代次 1 的测试许可后，四个范围内目标和四个越界目标均成功。加实验守卫后，同一 worker 在 T1、合同已落地的 T2 都拒绝四项操作，T3 后只有范围内目标在 T4 生效。 | [T1四入口](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e11-four-moments.spec.ts:125) · [T3内外对照](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e11-four-moments.spec.ts:131) · [prepare](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e11-four-moments.spec.ts:141) · [四时刻承载](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e11-four-moments.spec.ts:150) | 复用 E1.2 的合同状态。在 `src/app/sessions.ts · Sessions.workOnly`、`src/executor/dsh.ts · launch/prepareDirectory`、`src/executor/agents.ts · launch`、`src/app/tools/delivery.ts · push/open` 和子意图 Source 接收处核对当前许可、代次、动作与目标，记录拒绝原因。约 150–230 行，任意 shell 命令的隔离还需独立验证。 |
| E1.2 | 两个 SQLite 连接都在放行前读取版本 1。点火分别与改范围、停止竞争，各自先到一次。仅用 Store.atomic 时，两者均收到 applied，版本到 3。事务内加期望版本比较和请求回执后，每次一胜一负，败方收到“合同已变更”，版本到 2。关闭两个连接再重开，双方都能取回原回执。 | [同版并发](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e12-contract-version-race.spec.ts:45) · [仅包事务](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e12-contract-version-race.spec.ts:58) · [CAS及重开](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e12-contract-version-race.spec.ts:64) | 在 `src/core/engine.ts` 给三种动作一个共同事务入口，`src/core/model.ts` 定义合同版本及回执，`src/kv.ts` 定义存储键，复用 `src/app/store.ts · atomic/get/set`。约 70–120 行。实验补了合同状态与命令形状。 |
| E1.3 | 两个 Runtime 使用独立 stateDir。实验传输断开后，A 保留 B 最后一次活跃数 1 并显示停止待确认。注入宿主未确认退出时，B 的票已结束、活跃数为 0、写范围仍为 stopping；A 侧实验投影收到退出确认才归零。另一组冷启动运行票，扣除原代，撤销同步屏障放行前已新增一次启动，worker 进入 running 并收到 prompt。随后同一撤销重投两次，Executor.stop 只调用一次。 | [本地幂等](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e13-revocation-disconnect.spec.ts:33) · [离线及确认](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e13-revocation-disconnect.spec.ts:46) · [冷启动屏障](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e13-revocation-disconnect.spec.ts:87) | A 侧使命命令保存撤销代次、目标实例、最后已知占用与确认，约 60–100 行。B 在 `src/app/runtime.ts · initialize` 调用 `executor.resume()` 前同步代次，`src/executor/dsh.ts · launch/resume/settleScope` 衔接撤权与 `AgentRuns.stopAll` 回执，`src/kv.ts` 保存已处理代次，约 110–180 行。 |
| E1.4 | 名单内专属 bot、auto、命中启用规则时得到 inferred accept。名单外得到 ignore/not_human，无规则匹配得到 ignore/noRuleMatched；实验读视图据此投影 filtered(code)。企业 Runtime 从构造时使用 enterprisePilot 并预存启用配置，在 ready 前注册最小 SourceKind。就绪后未见该 Source 的 setup problem，注册表仍显示 enabled=true、listened=true。 | [真实规则裁决](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e14-authorization-matrix.spec.ts:42) · [普通模式三项](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e14-authorization-matrix.spec.ts:54) · [企业启动](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e14-authorization-matrix.spec.ts:80) | 在拟增 `src/sources/orchestrator.ts` 接 SourceKind 及结果翻译，约 35–65 行。在 `src/app/runtime.ts · initialize`、`src/sources/registry.ts · register/instance/scope` 接企业 profile 停用与 setup 问题展示，约 30–55 行。可沿用 `src/policy.ts · settingsPolicy/assessmentOutcome` 的 bot 授权语义。 |
| E3.1 | 关库重开后，同摘要重投未增票，但 intake 只返回 duplicate，原 accept 需另查。异摘要查重处已经在 SQLite 事务内，仍静默返回 duplicate。实验读视图可分清已存待评、重评中、超时终结、查无和查询不可用。policyChanged 使旧 epoch 的决定失效，新 epoch 可以 accept，两个裁决按序保存。停止后重投可读到历史票及当前 ended。 | [同摘要回执](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e31-intent-readback.spec.ts:61) · [异摘要事务](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e31-intent-readback.spec.ts:74) · [历史票及现态](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e31-intent-readback.spec.ts:93) · [重评与查询](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e31-intent-readback.spec.ts:113) | 在 `src/core/intake.ts · Intake.receive` 的查重分支为 orchestrator 意图比较归一化摘要，显式返回冲突，约 20–40 行。Source 适配器和 `src/app/store-read.ts · storeReads` 合并 Decision 历史、活动 epoch、stage、Assignment 及查询故障，约 55–90 行。 |
| E3.2 | failed Report 保持原 Assignment running，人停票会拒绝 retry。对现有人工入口投同一请求，首次 HTTP 200 只返回 retried，立即重放返回 400；若新代也已经 failed，重放又建一代。旧 Report 在等待 PR 查询时换代，返回后写入新代并绑定 PR。真实本地 CLI 拒绝退出、stopAll 返回 confirmed=false 时，retry 仍返回 200 并建新代。请求换到 claude 后确实只有一票、两代，但启动的测试 CLI 仍是默认 codex。实验对照绑定请求回执与目标执行者后，同票可明确派到 claude。 | [失败及重放](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:30) · [迟到报告](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:59) · [人停](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:85) · [旧进程未退](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:129) · [换将实测](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:148) · [宿主绑定对照](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:184) | 在 `src/core/engine.ts`、`src/core/tickets.ts · retry/newAssignment` 增 supervisor 窄命令，同事务核对代次、请求回执、失败证据、授权及余额，约 90–145 行。由 `src/app/runtime.ts` 传入宿主绑定和退出确认，复用 `src/executor/agents.ts · AgentRuns`，约 45–75 行。由 `src/app/tools/executor.ts · orchestrator_report` 把调用起始代传至 `src/core/assignments.ts · report`，在 PR 绑定与报告的共同事务复核，并按新代保存的 executor 启动，约 35–65 行。 |
| E3.3 | 暂停真实 Runtime 的 Effects 投递后，依次报告 failed 并提问、替换问题、显式清除、重设问题、带问题关票。每步新增的全部 Effects 键为 **1、1、0、1、2**，独立事实的保守下界为 **3、3、2、2、4**。正对照把 Engine.report、实验事实行和 Effects 放在同一 Store 事务，故障后三者均无，重做仍从 seq 1 起号；同 ID 改载荷被拒。独立接收库先提交后丢 ACK，真实 Effects 重投，接收端只留一条、源待投项清除。初始水位 6，按 7、9、8 投递得到 **7、7、9**。 | [业务变更](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e33-fact-stream.spec.ts:92) · [分配及回滚](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e33-fact-stream.spec.ts:136) · [重放和连续水位](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e33-fact-stream.spec.ts:159) · [Runtime逐次观测](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e33-fact-stream.spec.ts:190) | 在 `src/app/store.ts · Store` 增不可覆盖事实行和流内唯一序号，`src/core/ports.ts` 增事务内追加接口，约 65–105 行。接入 `Assignments.report`、`Tickets.end` 以及改变 stage 的聚合写点，约 55–90 行。`src/app/effects.ts · EffectPayloads/enqueue/handle` 以 fact_id 排队，约 20–40 行。AIWS 接收端 `report_event` 的事务去重、水位与 ACK 约 45–80 行，真实接收端联调另验。 |

E1.1 在真实 DSH ToolRuntime 装配根 worker 的生产守卫和已注册的 delivery 工具。文件及 shell 端点执行固定的本地文件操作，交付使用本地 Git 传输替身，子派工通过实验 Source 进入真实 Eval 并建票。E1.3 的跨实例传输与 A 侧状态投影、E3.2 的 supervisor 绑定、E3.3 的接收端均为实验适配器。E3.2 的旧 CLI 和换将 CLI 是实际启动的本地测试进程。这些实验的覆盖范围止于上述边界。

## 对契约冻结的影响

| 建议 | 范围 |
|---|---|
| 可冻结为已有领域语义 | accept 建根票及 Mandate；普通模式名单内 bot 的 auto 匹配和 inferred 强度；policyChanged 可开启新 Eval 并保留旧 unavailable；failed Report 后 Assignment 仍 running；人停票拒绝 retry。 |
| 可固定为下一轮验收判据 | 同版竞争只生效一次、回放胜负双方原回执；离线实例保持最后已知占用或未知；确认旧写者退出后才交权；查无保持 unknown；按流分序、持久去重、连续水位后 ACK。实验适配器验证了这些语义的承载路径。 |
| 等修订、接入正式入口后重验 | 002 §1、§3 的 T1 只读、T3 写闸、企业停用、撤销同步；002 §2 的摘要冲突与原回执；002 §6、003 §4/§6 的 supervisor 重试与同票换将；002 §5 的事实行与投递。优先修复启动和换代时的写权检查，再运行本批失败断言。 |

E1.2 应指定唯一作出点火、改、停裁决的存储方，回执随同一事务提交。E3.1 应约定纳入摘要的字段及兼容版本，本次只用固定字段元组构造相同与冲突样本。E3.3 应明确替换 Attention 时旧、新 ID 分别如何落事实，以及 DSH 的 stage 源事实与 AIWS 的投影分别在哪里持久化。

## 意外发现

- **迟到报告同时改了新代和 PR 归属。** 旧 worker 在读 PR 时等待，换代后再放行，新 Assignment 得到旧摘要，票也多了 `github:42` 的 own 绑定。复核代次需要覆盖整个报告事务。[异步窗口](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:59)
- **同一重试请求在两个时刻得到两种结果。** 新代刚启动时返回 400，新代再次失败后却建第三代。回执丢失的调用方无法从第二次的 HTTP 状态推断第一次发生了什么。[立即重放](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:37) · [再次失败后重放](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e32-supervisor-retry.spec.ts:49)
- **活跃数为 0 时，写范围仍可处于 stopping。** 从本地票状态或 worker 数汇总跨实例停止进度，会提前宣布停止完成。[停止结算](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e13-revocation-disconnect.spec.ts:46)
- **成功送出界面通知也会遗漏事实。** 替换问题只入队一个新的 Attention 通知键；显式清除问题并回到工作态时，一个新键都没有。仅消费通知无法还原问题历史。[逐步观测](/Users/lakii2982/项目/DSH-SUPERAGENT/tests/m0/e33-fact-stream.spec.ts:190)
