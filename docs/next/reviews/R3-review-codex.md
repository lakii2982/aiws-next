# 规格包 R3 评审 · codex

## TL;DR（≤200字）

暂缓冻结跨仓写契约，放行 M0。八项中七项部分解决，点火项未解决。四时刻正文和验收测试要求相反。同一 revision 可对应两份合法写入。重试可能同时换 Assignment、另开票。DSH 关票还可能提前解锁下游。先用同一组请求与回执验证两仓对首次写入、停写和完成的判断一致。

## R2 八项阻塞逐项验收

编号沿用 [R2 原评](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/reviews/R2-review-codex.md:57>)。下文 000–005 指本次[规格工作树](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next>)，`D/` 相对 [DSH 的 src 目录](</Users/lakii2982/项目/DSH-SUPERAGENT/src>)（`bf6dcc8`），`A/` 相对 [AIWS 的 engine 目录](</Users/lakii2982/项目/AI Workspace/aiws_core/engine>)（`717b85e`）。判词评的是两仓照文档各自实现后能否通过同一断言。另用现有 Engine、Policy 与 MemoryRepositories 做了进程内核验，执行器和消息端口用替身。跨进程崩溃、真实飞书和升级链属于待验项。

| 项 | 判词 | 依据 | 残留风险 |
|---|---|---|---|
| 1. 日志提交、旧写与启动器 | **部分** | 001:48–76 改为一行一个事务、一个快照，截半行不会接受半组事件。001:20 保留 `employee-additive-v1` 是正确的。旧启动器先用自身常量整串比对候选，再做候选验证与激活。见 A/upgrade.py:21、158、239–252。 | 日志领先时，v1 可从旧快照写出与日志末行**相同**的 revision。折叠和整份导入都可能丢已提交的修改，详见回归 1。旧版注册还会先写请求映射再落 job。只剩映射时重投直接 get，单快照没修这个窗口。见 A/aiws/jobs.py:103–121。 |
| 2. 三版本、规划租约与游标 | **部分** | 001:80–90 分开 job 写版本、图结构版本和已应用事务号。续租不再作废图意图，使命与节点各写自己的字段。003:13–15、37 明确过期接管、epoch 加一、处理后用 renew 写游标。旧 claim/renew 使用 token 和 job revision，确实需要专用入口。见 A/aiws/workflow.py:11–37、service.py:200–203。 | `revise_task_graph` 的签名没带租约，子意图和预留也没规定如何栅住旧会话。若新会话只接管未改图，旧会话仍能提交相同 graph_revision。处理成功后、renew 前崩溃会再处理同页。若先推游标才落待派项，又会漏派。应由服务端在使命锁中分配新 epoch，renew/release 核对可信 session 与 epoch，只允许游标单调前进。游标必须指向一个使命顺序或各 job 的位置向量，因为每个 job 都有 txn 1。处理期间先持久化幂等结果和待派项再推进游标，续租自身的 txn 也不应反复唤醒 planner。 |
| 3. 意图重投与裁决回读 | **部分** | 002:24–45 用节点派工代次构造 ID，把使命移出路由，把扩权留在 AIWS，并区分历史 accept 与当前可执行性。DSH 确有 filtered、ignore 和 policyChanged 后重排同一 Trigger 的路径。见 D/core/intake.ts:23–32、evals.ts:116–135、241–252。 | 发送前断言没有指定可跨重启读取的权威摘要。内存实测同 Trigger ID 改正文仍返回 `duplicate`，保存的仍是旧正文。接收方须在入域事务比对规范化摘要，固定同键异载荷拒绝和同载荷重放回包。查询还须分清已存待评、超时终结、重评中、查无记录与查询不可用。 |
| 4. 根授权上限与撤销 | **部分** | 002:49–63 的强度规则吻合源码。内存实测列名 bot 在普通 auto 模式匹配启用规则后是 `inferred`，企业策略对同一请求返回 `not_human`。Mandate 从本次 Eval 取 actor、strength、policyVersion。见 D/policy.ts:209–232、264–291、core/evals.ts:338–347。 | grant 中的 glob 不能直接喂给目录前缀比较。实测 `covers("engine/aiws/**","engine/aiws/jobs.py")` 为假。空路径又表示整仓。必须在可信目标端解析仓和路径、取动作交集、核对累计预算。现有写槽管并发，CLI 越界检查发生在退出后，普通模式运行中也缺撤权校验。实例确认条件见回归 4。见 D/core/scope.ts:17–32、app/sessions.ts:310–322、executor/agents.ts:619–626。 |
| 5. supervisor 机器重试 | **部分** | 002:78–85 改为受信调用方，带预期 Assignment 和 request_id。内存实测 failed Report 后 Assignment 仍 running，修正后的 failed 前置条件可达。旧人工工具只收 ticket_id，Engine 会结束旧代并排队新代。见 D/app/tools/main.ts:161–165、core/tickets.ts:175–188。 | `permission=read/write` 是 CLI 能力，`assignmentId` 是运行归属，两者都不能证明 supervisor 身份。宿主须从绑定记录取实例、票、代次和失败证据，Engine 在替换事务内核对当前代、人停、最新输入、grant 的 machine_retry 与剩余额度，持久保存回执。现有 `ReportState` 没有 timed_out。M2 超时与换将详见回归 3。 |
| 6. 源端流序号与补账 | **部分** | 002:70–76 已把序号放回源端事务，规定 7、9 到达时连续水位停 7，补 8 后才能到 9。普通关票实测只出现 `ticket.ended`，没有 `assignment.ended`。DSH 已有可嵌套 Store 事务和事务内 Effects 入队，可复用。见 D/app/store.ts:140–159、effects.ts:57–65、core/tickets.ts:368–385。 | 001:109–110 只回本地 txn。缺流的确切标识、接收序号与连续水位、缺口及补拉边界。002:94 又允许不落 stage 事实。若 9 被当作已应用或缺失的是流尾最后一条，两端可能都以为已对齐。最小改动与 M2 降级见下文。 |
| 7. 并发预留与结算 | **部分** | 004:37–52 的 `occupied_slots + slots ≤ cap` 修掉了 2+2>3 的超卖。所有池共享同一使命预算锁的方向可行，bound 不随 TTL 回收、结算归原窗口也正确。一次只申请一个池即可实现跨池竞争时保护使命余额。 | 第 3 步只累计活跃预留和 est_cost，没扣已耗 attempt，也没原子扣最后一个硬名额。bind 前后还存在过期抢占、绑定成功但未启动、启动成功但回执丢失三种不同结果。run_ref 与 run_id、可信窗口何时固化，以及 release/settle 的合法前态都未定。详见回归 6。 |
| 8. 根 Worker 点火、答复与验收 | **未解决** | 002:12–20 的 T1 建票、T3 授权、T4 首写符合保留原生 accept 的方向 / 002:67 已规定同话题多待答时不改状态。可同一规格 002:103 仍要求合同阶段**无票且无 Assignment**，与 003:14、61 的联测互斥。 | 现有根会话从首轮就有写工具，launch 甚至可在打开会话前准备工作区。合同签发者、T3 写入口、同一张卡改版后回复所指的版本都未闭合。即使消除了话题歧义，也不能证明首次业务写经过点火或旧批准不能作用于新制品。详见回归 2、5。 |

## 回归问题（v4 新引入）

1. **同一 revision 的两笔写，恢复顺序决定丢哪一笔。** 假设快照为 `applied_txn=7, revision=7`。新版追加含图修改的 txn 8、`revision_after=8` 并 fsync，替换快照前退出。旧版随后从快照 7 写入反馈，成功返回 revision 8，但保留 applied_txn 7。此时按 001:70 折叠会有覆盖反馈的风险，按 001:74 原样导入整份快照又会撤销图修改。这一交错即使新旧都用同一把锁也成立。若两代锁键不同，导入取样与替换之间还可插入另一次旧写。M1 应定一条可执行策略，例如回退前在共同锁下追平、显式交还旧写权，再接管时导入。若承诺任意交错兼容，则需按基线摘要和字段归属合并，有冲突时保留两份证据。明确导入是否再推进 revision、重复修复是否复用同一回执。现有 `record_feedback` 锁内重读但无需调用方给 revision。读侧修复应复用写入口已持有的 `job:<jid>` 锁，否则可能发生重复取锁。目录扫描须能发现只有 events 的任务。[旧写、快照与枚举](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:57>)、[反馈入口](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/jobs.py:191>)、[文件锁](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/core.py:72>)、[服务入口锁序](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/service.py:91>)

2. **T1 创建了运行记录，T3 还没有可执行的授写边界。** 实际 accept 同事务存根票、首个 pending Assignment，并入队 launch。Worker 进程/会话在队列被处理后才启动。当前只有 router/worker 两个 preset，首轮后拒绝切 preset，ensure 还会选择 `danger-full-access`。Worker 装配既有 profile 的 write/edit/shell/委派，又有本地 executor/delivery 工具，子会话继承限制。仅改提示词或只把一次 CLI 调用设成 read 都挡不住其他入口。建议 T1 让根 Worker 在只读文件视图采集预检和合同草稿。持租约 planner 唯一定稿蓝图、注册/修订图，Projector 只投影已持久化的合同版本。T2 绑定合同与消息，T3 由宿主对该版本原子许可。T4 前在会话工具守卫、CLI 启动/续跑、交付及子意图的实际入口重新验证许可和当前代次。恢复或重放同样过检。把预览期允许的控制记录、出卡与受限的仓库准备分别写清，尤其是可执行配置命令的 prepare 路径。否则一次预启动就可能产生 T4 声称尚未允许的效果。按 005:52–55、60–61，若点火后立即首写，10 秒内到达的取消可能已无可回退窗口。若承诺宽限，须让首次业务写等到窗口结束。若只支持停止后续工作，回执须讲清已发生的效果。改图的 60 秒静默生效也必须重新检查显式授权条件。[建票](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:37>)、[launch 入队](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/dsh.ts:419>)、[启动前准备](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/dsh.ts:627>)、[preset 生命周期](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/sessions.ts:142>)、[动态工具与子会话](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/sessions.ts:305>)、[运行时工具装配](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/runtime.ts:130>)

3. **一次失败可能既换 Assignment 又另开票。** 002:30 要求换将/重试递增 dispatch_epoch，该字段参与建票 ID，按 002:32 产生新的 Trigger/主 Thread。003:31–33 同时要求在原票换 Assignment。两个消费者各照一条文档执行，即可留下两张有效票。应让建票代次只标识新的建票授权，同票换将/同执行者重试沿用票，以预期 Assignment 和幂等请求推进新代。给换将补上命令或在同一受控替换操作中明确目标执行者，不能只定义 `executor_switched` 事后事件。超时也需分层。Passes 调的是 Engine.evaluateDue，处理 Eval 到期、待评和恢复。受管 CLI 另有运行计时器，超时生成 `AgentRun(status=failed,errorKind=timeout)`，没有通用 Assignment 的 timed_out Report。可用绑定旧代的宿主超时证据与停止回执驱动替换。等待用户、单次分包超时都不足以单独证明整代已停。提交后回执丢失，重试请求应先取回原新代 ID。[Passes](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/passes.ts:63>)、[evaluateDue](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/engine.ts:75>)、[Worker 工具接收 permission](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/tools/executor.ts:139>)、[宿主绑定 Assignment](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/agents.ts:553>)、[CLI 超时结果](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/agents.ts:620>)、[失败后人工跟进](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/stage.ts:9>)

4. **撤销五处复核仍漏掉运行中的下一次写。** B 实例已启动，A 撤销根授权后，B 可以留在同一个 Worker 回合，不再经过准入、启动、恢复、重试或交权。普通模式的现行 guard 没有逐写复核 grant。应在权威端固定本撤销代次的目标实例/绑定票集合，保存停工意图及每实例回执，重连先同步撤销再恢复 launch。在线宿主撤回后续写能力并终止在途写者，确认涵盖 Worker、后台任务及外部 run。断连时须规定凭何种仍有效的许可可继续写，以及何时拒写。DSH 的 `ended.by=human` 在停止进程前已落库，只有宿主确认旧写者退出后才能回 `stopped`。离线或退出未确认继续显示“停止待确认”。已自然结束、以后可被人跟进唤醒的子票也要验撤销代次。[关票与异步停工](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:368>)、[恢复旧票](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/tickets.ts:257>)、[退出确认与继续占槽](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/dsh.ts:528>)

5. **验收的一次消费存在两个相反的错误结果。** 002:94–96 将 stage/关票映射成 `completed`，而 003:41、005:76 要求审核当前 attempt、制品 hash 和必要发布。内存实测无关联 PR 的票从 ready 直接关为 completed，此时没有 AIWS reviewer 记录。若映射直接推进节点，会误解锁。若 reviewer 已通过但必要发布尚未成功，先把决定标成“已消费”又会使后来的有效发布无法解锁。应先分别保存受权 reviewer 结论、真人发布决定与发布成功回执，在同一节点提交中核对当前 attempt、验收标准版本、受检 hash 及所需发布状态，只有最后一项满足才解锁一次。无关节点改图不使本决定过期，同 hash 的旧 attempt 也不能批准新 attempt。相同决定重投返回原回执，不同载荷冲突，迟到旧决定进历史。`仍要采纳` 要明定可接受的缺项，不能隐式授权发布。原位 PATCH 复用同一 message_id，单凭原消息或 graph_revision 不能识别旧卡版本。按钮和 M2 文本回复都须从可信入站身份解析到唯一的待决记录。同话题两个待答或无法定位旧版时保持待决。AIWS 已有按 decision_id/hash 幂等发布与草稿变更失效，可复用，但现有公开入口未携带飞书回答人。[报告触发原生关票](</Users/lakii2982/项目/DSH-SUPERAGENT/src/core/assignments.ts:112>)、[飞书入站身份及回复目标](</Users/lakii2982/项目/DSH-SUPERAGENT/src/sources/feishu-trigger.ts:64>)、[发布决定恢复](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/desk.py:238>)、[公开发布接口](</Users/lakii2982/项目/AI Workspace/aiws_core/engine/aiws/mcp_server.py:332>)

6. **预留的“已绑定”和“已启动”中间可以断电。** 004:43 要求启动前 bind，004:50 豁免 bound 的 TTL，但 004:70 说“未启动回收”。绑定后、spawn 前宕机会永久占槽。反过来，TTL 回收与迟到 bind 若都成功，就会无槽启动。按同一账本提交序列裁定 `reserved → bound` 和 `reserved → expired`，仅成功绑定的宿主可启动。bound 的 run_ref 必须稳定可查。确认启动已撤销且迟到指令不能再启动，或收到进程已停的可信回执后，方可释放。远端状态未知继续占用。占用槽位须同时计入未过期 reserved 和未释放 bound。固定获取使命锁和池锁的顺序，用同一笔记录扣除**已耗 + 在途承诺 + 本次申请**的各适用硬维度并校验池槽。窗口与身份在绑定时保存。重复 bind、release、settle、跨池换订和同 request_id 异载荷都须有唯一结果。现有 DSH 也是先保存运行记录再 spawn，可用这个间隙检验恢复。004 属 M3。[运行记录与 spawn 顺序](</Users/lakii2982/项目/DSH-SUPERAGENT/src/executor/agents.ts:576>)

**M2 砍单后的结论。** 可以做出单后端的竖切样例，当前条文还不能用作端到端签收。最小路径是用一个可唯一定位且有权限的文本回复点火，在同一 Ticket 上从主执行者切到备执行者，由独立 reviewer 对实际 hash 给结论，AIWS 解锁一个依赖节点或保持待审。对不要求发布的样例可直接检验解锁。需要发布的样例要么接上已有真人决定入口，要么停在待发布。固定单后端也能实现两个硬熔断，但使命级“最后一次 attempt”必须在授权派发或换代时原子记账。wall-clock 截止后禁止新派，在途收敛。M2 的事实漏投靠源端未 ACK 行持久重送、相同 ID 去重，可验反序、丢 ACK 和双端重启。已丢历史只能显示缺口并阻止依赖该事实的推进，M3 再验主动补拉。活卡应能只读 mission/节点，池索引、按钮和动态扩权卡都不是这条路径的前提。见 000:301–307、001:99–114、002:99、003:31–50、005:14、48–56。

## 跨文档不一致（表）

| 位置 | 不一致或缺口 | 定稿要求 |
|---|---|---|
| R2 决议:17 / 000:136、263、345 / 002:3、12–20、103 / 003:14、61 | 决议和 002 测试都写点火后才建根票。正文 T1 已建根票。000 又说 planner 出合同，002 指根 Worker 起草。 | 明定 T1 人的 Eval、pending Assignment 和异步预览，T2 的合同签发者及使命绑定，T3 的许可人，以及 T4 的首次业务写。根票与子意图的 gate 分开验，按选定时序改测试。 |
| 000:67、174–176、186、208、286 / 001:20、80–89、107–108 | 000 仍要求追加 token 和按根 revision 做图 CAS。001 保持 token 不动、使用 expected_graph_revision。000 的请求带租约/摘要并回代次，001 注册/修订签名、回包不完整。 | 明列记录 schema、升级 token、协议能力三者。给 register/take/renew/release/revise 的 session、预期 epoch、到期时间、版本、游标及回执样本。同键同载荷先回执，再对新请求做 CAS。另将 000:174 的 `assignment_ref/attempt_ref` 与 001:30 的 `attempts[].dsh_assignment_id/run_ids[]` 统一到同一份可读样例。 |
| 000:114、149、286–287 / 001:84–90、105–111 / 002:24–45 / 003:37–40 | 000 要图和待派意图同次提交、唯一 Source 投递。001 的图事务没有待派项，003 又在改图/预留后单独提交。建票代次还被重试复用。 | 固定节点的建票键、原子待派记录和唯一投递者。给出拉待派页、游标/重放、异载荷冲突与领取者失效的机器回包。规划租约与已合法提交的待投工作分别校验。 |
| 000:182、288 / 001:55–60、109–110 / 002:72–76、89–99 | 000 仍举 `ticket_opened/assignment_ended/attention`。002 表写 `assignment started`，源码名为 `assignment.started`。同表让 stage 派生 Attention/完成，又将 Attention 列为独立源。§99 的“加粗必需项”在表中没有标记。 | 发布一张 M2 必须生产的映射表，区分原生事件、线上的事实与节点投影。固定实例身份、聚合类型和具体 ID、seq、票/Assignment、摘要。建票事实须处理人类根票没有子 intent_id 的情形。 |
| 000:287–289 / 001:103–116 / 002:34–45、61、74 | report_event 回本地 txn，000 要已接收序号和水位。`unknown` 同时靠近业务查询和传输失败。旧 epoch、旧 Assignment、异摘要和暂缺事实没有可判别的拒绝原因。 | 区分传输失败、意图业务态和命令拒绝。沿用 AIWS 的 `CONFLICT` 等错误码，加可判别原因与当前版本/绑定。DSH 领域拒绝给出映射。固定 `gap_pull(stream, after_seq, limit)` 读取 DSH 源端历史，返回升序事实、next、源端流尾与最早可读序号。已裁剪或实例重建返回显式缺口。AIWS 可对 9 返回“已持久化 9、连续至 7”，先缓存 9，补齐后再按序更新投影。 |
| 000:163、258、303–304 / 005:8–15、27–36、48–56、67–76 | M2 只收文本但冷启动规定“显式点按钮”。L2 是独立新消息，005 却笼统共用 `card:<mission_id>`。现有 sendFeishu 只回 sent/gone，Outbox 以消息 ID 去重，首发和 PATCH 没有相同语义。 | M2 明定可信文本等价动作，分开进度快照键、每个待答/验收决定的投递键。首发存平台 ID，双仓落引用中断可重取。延迟 PATCH 不回滚新版/已关闭卡，gone 续建使旧按钮失效。[飞书发送](</Users/lakii2982/项目/DSH-SUPERAGENT/src/sources/feishu-channel.ts:19>)、[Outbox 收据](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/outbox.ts:26>) |
| 000:286、301、303 / 002:8、61、82–85 / 003:8、31–33 / 004:4 | 000 的 M0“企业/普通允许与拒绝”没有标执行者。企业 Source 禁用时本来就无机器 accept。planner 工具表又列受信 retry。M2 测换将却只有 retry 签名。 | 用“企业人类根票可按策略受理、机器 Source 停用，普通模式机器允许/拒绝”建矩阵。模型只提换将请求，宿主独立鉴别、执行。M2 扩权可停待人，M3 再上扩权卡和多池预留。 |

## 冻结判定与条件

**现在不冻结跨仓写契约。** 可立即固定的约束包括 M1 保持旧 token、机器身份强度取自本次 gate、续租不改图版本，以及事实入账后才 ACK。000:301 的单意图冒烟只覆盖正常路径。冻结写接口还需要下面各组可回读的结果。

| 验证阶段 | 冻结所需的可观测结果 |
|---|---|
| M0 · 点火与授权 | 在真实 DSH 工具装配中，对同一根票记录 T1–T4。T3 前直接写、CLI/子会话写、产生交付和子派工均被拒。T3 后只有当版授权内的动作成功。令改/停与点火争同一版，只有一个回执生效。对实例 B 断连再恢复，停工确认按撤销代次核对，确认前写者数不报零。 |
| M0 · 旧写、图与接管 | 旧安装器通过 token 检查并完成候选验证。六类 v1 任务进入 M1 迁移夹具。注入回归 1 的等 revision 冲突、注册只剩请求映射、图已提交未投递、处理成功未写游标。重启后合法写均能解释，根图/待派项一致。两会话抢租约，旧会话的延迟改图、续租、释放和派工均无新副作用。 |
| M0 · DSH 命令与事实 | 对同 ID 同/异摘要、policyChanged 重评、真实 failed、受管超时、人停、旧进程未退逐个读回裁决。一次同票替换只得一个新 Assignment，迟到报告不改当前代。最小事实改动可复用 Engine 的命令事务。在 Report、Attention 增删替换（含关票清除）和 stage 变化处取值，同一 Store 事务按 `(instance, aggregate_type, aggregate_id)` 取下一号、插入带流内唯一序号的事实行并以 fact_id 入 Effects，提交后发送。可复用 `Store.atomic` 和领域 emit，在尚无事件的修改处补钩子。事务回滚三者皆无，ACK 丢失重送仍是一条。按 7、9、8 投递，水位依次为 7、7、9。不能用会在成功后删除的 Effects 行充历史。[Store 事务](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/store.ts:140>)、[Effects 队列](</Users/lakii2982/项目/DSH-SUPERAGENT/src/app/effects.ts:130>) |
| M1/M2 与 M3 分批冻结 | 把 M0 结果回写 000–003 和 005，统一签名、错误原因、事件表与正反两组报文后，冻结 M1/M2 用到的写接口。M2 以双端重启后“票数、可写执行者数、已验收 hash、连续水位”四项对账签收。004 留到 M3，以两池争最后一额、bind 与 TTL 竞争、绑定后启动前崩溃、跨窗重复结算均通过，再冻结预留/结算接口。 |

## 评分（1-10）：规格完整性 / 可实施性 / 与DSH契合度

| 规格完整性 | 可实施性 | 与 DSH 契合度 |
|---|---|---|
| **7/10**。已有核心状态、归属和故障场景，写接口与验收样本仍给出互斥结果。 | **5/10**。原生事务、文件锁和运行回执可复用，跨仓接管、停写确认、验收唯一消费仍需确定提交边界。 | **6/10**。建票、gate 强度和 failed 路径已对齐。preset 热切换、Assignment 超时与关票投影仍和实际行为有差距。 |
