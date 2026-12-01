# 001 · 日常工作怎样留住项目、任务和交付

客户要求“按刚发的规格书更新报价，今天给可发版本”。这件事包含项目、原始资料、任务、草稿、成果版本、检查证据和下一步。换对话、换执行者或机器重启后，这些事实仍须能被回读和核对。

AI Workspace 是项目、任务、资料、交付版本和状态的唯一业务权威，也是派工方。Super-Agent 只收单、转交人工更新、跟进、验收和交付。本地 Agent 经 Agent Bridge 执行方案并回写，Bridge 不做业务验收。历史方案 `b58cca6` 中的单插件使命图和事件流仅供迁移参考，不能成为第二个权威库。

## 1. 当前可用的权威接口

| 业务动作 | 公开接口 | 文件级证据 |
|---|---|---|
| 选择项目和任务 | `open_work`、`resolve_job`、`resume_job` | `aiws_core/engine/aiws/mcp_server.py` |
| 创建受限任务 | `create_job`（具名参数 `title`、`goal`、`scope`、`acceptance`、`request_id`） | 同文件。任务有明确 `scope` 与验收条件 |
| 查找和回读资料 | `search_sources`、`read_source(expected_hash)` | 同文件和 `engine/INTERFACE_SPEC.md`，原件变化返回 `STALE_INDEX` |
| 收取原始附件 | `receive_source` | 同文件。只收正文、Base64 或受控 `copy_id`，不读任意本机路径 |
| 保存草稿和产物 | `checkout_draft`、`commit_draft`、`save_artifact`、`write_work_file` | 同文件。草稿副本和任务上下文受控 |
| 发布和发送记录 | `request_publication`、`resolve_publication`、`publish_file`、`record_sent` | 同文件。`record_sent` 不发送外部消息 |
| 接续和交接 | `checkpoint_job`、`prepare_work_context`、`bind_session`、`resume_session`、`prepare_handoff` | 同文件。`accept_handoff` 只记录会话领取，不证明交付或人工接收 |

本轮对照标准版源码 `879efa1` 的公开入口；接口细节见 `aiws_core/engine/INTERFACE_SPEC.md`。它规定 `scope`、SHA-256、`revision`、租约和成果版本校验。

## 2. 保存材料和工作结果的规则

1. 资料先入项目 `资料/`，再以 `read_source` 回读。原件哈希变化后，不得继续把旧引用当作最新事实。
2. 任务必须写明目标、范围、验收条件、资料版本、产物和未完成事项。任务状态只由 AIWS 更新。
3. 工作稿、过程材料和成果分开保存。`publish_file` 只发布指定哈希版本，发布和覆盖仍需明确确认。
4. 执行者只能读取任务范围内资料，只写 AIWS 返回的受控位置。聊天、附件和 Agent 输出不自动扩大权限。
5. Bridge 的“成功”只表示运行成功。Super-Agent 抽查实际文件并按验收条件签通过或退回，AIWS 核对验收决定绑定的版本和凭据、保存该结论，并按退回结果重派。

## 3. 委派、回写与验收

1. AIWS 根据任务范围、资料哈希和验收条件形成执行请求。
2. Super-Agent 将人工补充、追问和进度关联回原任务。无法关联时进入待分流，不猜测项目。
3. AIWS 按步骤走宿主的 DSH 子会话，或通过 Agent Bridge 启动本地代理，两者均返回草稿、检查结果和运行记录。
4. 文件通过 `save_artifact`、`commit_draft` 或受控工作文件回写，状态通过 `checkpoint_job` 或 `save_work_checkpoint` 回写。
5. Super-Agent 抽查实际文件和检查证据，签通过或退回。AIWS 核对结论对应的版本和凭据并保存，退回时按原任务范围重派。需要正式交付时，再处理已确认的具体版本。

例如 Codex 生成报价草稿、Kimi 校对术语、人工补充客户价格时，三者都回写同一个 AIWS 任务。Super-Agent 抽查实际报价文件和公式检查后签通过或退回，不能因收到“完成了”就关闭任务。

## 4. 跨对话和恢复

新对话先验证当前用户和会话有权查看该任务，再通过 `bind_session` 绑定任务，通过 `resume_session` 取得当前状态。开始工作前用 `prepare_work_context` 读取资料变化、主稿、项目记忆和未处理事项。长期决定用 `save_memory_note` 保存，临时指令用 `record_task_feedback` 留在任务内。

`checkpoint_job` 的 `revision` 不匹配时必须重读，不能覆盖。`recover_artifacts` 只在任务范围、哈希和受控日志均匹配时补回文件清单。恢复只恢复状态和文件记录，不重跑 Agent、不重复发消息或发布成果。

## 5. 目标缺口和验收

当前公开接口没有本地 Agent 能力目录、Agent Bridge 派发器或自动验收裁决。目标实现应补齐以下能力。

| 能力 | 验收条件 |
|---|---|
| 能力配置 | 优先复用现有技能和配置，记录技能、输入输出格式、权限、可验证产物和当前可用性 |
| AIWS 派发 Bridge | 每次委派携带任务、范围、输入哈希、期望产物和回写要求，重试不重复启动 |
| 混合执行与编排图历史 | 每个任务有独立、版本化的节点与连线。每次运行对应原任务、稳定节点编号、图和输入版本、计划及实际执行者、DSH 子会话或 Bridge 运行编号。能查出哪版新增、替代或改接了节点和连线，为什么改，受检文件是哪一版。移除本地代理仍保留已发生的记录。 |
| Super-Agent 人工回传 | 消息可关联项目和任务，无法关联时只进入待分流 |
| 验收回写 | Super-Agent 的通过或退回结论可绑定具体文件版本和凭据，由 AIWS 保存并按退回重派 |

验收实例。客户补发规格书后，Super-Agent 通过 `receive_source` 收件，AIWS 用 `read_source` 核对版本。AIWS 将“更新报价并校验总价”委派给合适的本地 Agent。Agent 回写工作稿、公式检查和证据，Super-Agent 抽查实际文件后签通过或退回，AIWS 保存结论。用户再确认要发布的报价版本。
