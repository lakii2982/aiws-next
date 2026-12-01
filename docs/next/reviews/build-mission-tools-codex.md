# AIWS NEXT 使命工具与 Runtime 接线

分支 `feat/aiws-next`，本地提交 `9870392`，提交标题为 `feat(orchestrator): mission tools and runtime wiring`。提交包含四个文件。Worker 的使命工具链已经通过离线验收；当前分支的真实飞书活卡片仍有集成阻断。

## 实现清单

| 工具 | 行为 |
| --- | --- |
| `mission_start` | 从票据生成本地写入授权、仓库范围与两项硬预算。取得规划租约，写入线性步骤和自动点火合同，记录含前三个步骤标题的计划摘要，绑定来源飞书会话并强制刷新首卡。重复登记返回原使命与节点。 |
| `mission_step` | 先校验票据归属、关闭状态和预算。通过租约及图版本校验更新阶段、执行者和尝试记录。完成节点和解锁后继在同一个图补丁内提交。 |
| `mission_delegate` | 在相同预算与票据边界内登记执行者和运行尝试，追加 `executor_switched` 微语。实际派发沿用 Worker 的 `subagent_*` 和 `fleet`。 |
| `mission_finish` | 保留已完成节点，将其余节点标为 superseded，记录交付或中止事实及关闭事实，关闭使命、尽力释放租约、强制刷新终态卡。 |
| `mission_status` | 给出标题、开闭状态、节点阶段与执行者，以及最近五条摘要。Worker 仅能查询自己的票据。主会话未指定 ID 且有多个使命时返回可选择的使命清单。多行文本放在 `text` 字段中以符合 DSH 的工具输出对象约束。 |

每张根票通过持久化的 grant ID 定位一个使命，重复登记不会重置预算。已有租约优先使用 `MissionRecord.orchestratorBinding`。同一 Worker 已获得租约回执时，也能用该回执续租。所有卡片刷新都在事实写入之后执行，投影或传输异常不会回滚使命操作。

## 接线点

- `src/orchestrator/mission-tools.ts` 导出 Worker 工具和主会话只读工具，只通过使命存储契约操作数据。
- `src/app/runtime.ts` 在状态目录打开 `mission.db`，组装 `MissionTargets`、`CardProjector`、`CardService` 和按 bot 标识选择的 `LarkCardChannel`。存储初始化失败时记录警告并跳过使命工具注册。后续初始化失败和正常关闭都会清理已打开的存储。
- `src/app/sessions.ts` 增加五个工具名，在 Worker 实际获得使命工具时注入指定提示词。主会话只注册状态查询。
- `tests/orchestrator/mission-tools.spec.ts` 使用内存 FakeStore、FakeProjector、记录发送与更新的 FakeCardChannel，以及真实 CardService。调用通过工具的 Zod 参数校验。

## 验证

| 检查 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过。 |
| `pnpm vitest run tests/orchestrator` | 1 个文件，10 项通过。涵盖重复登记、建图、合同与租约、发卡、解锁、微语、双预算、委派、异常隔离、两种收口与分页查询。 |
| `pnpm test` | 74 个文件中 22 个通过、52 个失败。已运行的 264 项测试中 248 项通过、16 项失败。 |
| 干净基线 `3e67b98` 的 `pnpm test` | 73 个文件中 21 个通过、52 个失败。已运行的 254 项测试中 239 项通过、15 项失败。 |

逐条比对后，本次多出的一项失败是 `tests/docs.spec.ts` 的测试索引一致性检查。新增的指定 spec 需要登记到 `docs/007-architecture.md`，该文件在允许修改的范围之外。既有模块索引断言同样会列出新模块；它在基线已失败。另有 45 个套件在导入时被改名后缺失的 `skills/aiws-next-feishu/SKILL.md` 阻断。定向测试仅隔离了与使命无关的资源说明模块。

额外在临时副本运行真实 Runtime 和 Sessions，以存储可用、构造抛错各验证一次。前者的主会话有只读查询，Worker 有五项工具及提示词。后者保持原工具集，Worker 提示词不引导调用缺失工具。为加载测试入口，临时副本补齐了改名后的 packaged skill 路径。

## 合轨前的阻断与风险

1. 当前 integration 提交仍随附存储和投影器两个桩。存储桩在构造时抛错，因此该提交单独启动时跳过使命工具。仅替换存储后，工具可以登记、更新与收口，投影器桩抛错时不会发送卡片。
2. 使用存储轨 `ed60e9c` 的真实 SQLite、体验轨当时的投影器和记录用通道，完成了 `start → running → delegate → completed → finish`。一个节点 completed，剩余节点 superseded。首卡发出，终态在同一消息上更新为灰色 CLOSED，使命事实流水位为 6。验证使用临时数据库，飞书群内投递未验收。
3. 真实存储的 `appendFact` 将事实写入 `facts` 表，`readEvents` 当前只读取 `events` 表。状态查询和卡片读不到 Worker 的委派、完成和收口微语，预算熔断事实同样不能驱动红色状态。实际首卡的微语为 `contract v1`，收口卡为租约释放记录。存储轨需确保使命事实进入 `readEvents` 可读的事件流，投影需优先展示业务里程碑。该存储快照也没有在 `getMission` 返回值中填充租约绑定。重新创建 Worker 后，若旧租约仍有效且找不到回执，可能需要等旧租约过期。
4. 按任务约定复用了现有 LarkCardChannel。经本机 CLI 帮助和 Commands 源码核对，发卡入口为 `im +messages-send`，卡片更新入口为 `im messages patch`；当前通道调用的是 `+messages-create` 和 `+messages-update`。此外，`Commands.lark` 已返回解包后的对象，通道现有 ID 提取只处理字符串。托管模式另受 `src/manager/protocol.ts` 命令白名单限制，交互卡发送及更新均未列入。发送与原位更新仍需在真实部署验收。
5. CardService 的同状态更新沿用 30 秒节流。窗口内事件已记录，下次刷新才反映在卡片上。开始、收口和展示状态切换可立即刷新。预算按本次明确要求在每次 step/delegate 前置检查，最后一次尝试用尽额度后，完成上报也会熔断，Worker 仍可调用 finish 收口。

完整测试日志分别位于 [基线日志](/tmp/aiws-next-baseline-3e67b98-test.log) 和 [交付提交日志](/tmp/aiws-next-9870392-test.log)。
