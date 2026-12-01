# 004 · 谁适合执行，资源是否可用

“用最快的模型做掉它”不是派工规则。制作客户报价需要会读 Excel、理解价格规则、能访问项目资料，并能生成可核对的文件。订阅充足但不会处理表格的 Agent，仍然不适合接单。

AI Workspace 根据任务范围、资料、验收条件和可验证证据选择执行能力。Super-Agent 收单、转交更新、跟进，并抽查实际文件后签通过或退回。Agent Bridge 调用本地 Agent 并返回运行结果，不保存业务权威，也不做业务验收。订阅、并发和网络只是资源信号。历史额度池方案 `b58cca6` 仅作参考。

## 1. 先看能力，再看资源

| 维度 | 要问的问题 | 证据 |
|---|---|---|
| 专业技能 | 是否懂台账、合同对照、资料核查或现场方案 | 已验证同类产物、技能说明或人工指定 |
| 输入输出格式 | 能否读写 XLSX、DOCX、PDF 或项目资料 | 实际可回读的输入和产物 |
| 权限和范围 | 能否访问所需资料和受控工作副本 | AIWS 任务 `scope` 和副本 ID |
| 可验证产物 | 能否给出文件、检查结果和版本证据 | `save_artifact`、工作稿、SHA-256 |
| 资源可用性 | 当前能否运行，是否已有任务占用 | 本地 Agent 状态、并发、订阅和网络信号 |

前四项有任一不满足时，不能因模型名、历史速度或订阅余额充足而派发。

## 2. 当前基础与目标缺口

AIWS 现有 `open_work`、`create_job`、`search_sources`、`read_source`、`checkout_draft`、`save_artifact`、`checkpoint_job` 和 `prepare_handoff`。证据见 `aiws_core/engine/aiws/mcp_server.py`。这些接口足以限定任务、资料和回写位置。

当前公开接口没有 `register_capability`、`list_available_agents`、`delegate_local_agent` 或订阅池裁决接口。能力先通过现有技能、SOP 和配置表达，不默认新建能力注册服务。实现前，不能把 Super-Agent、DSH profile 或 Bridge 任务表说成 AIWS 的能力权威。

需要补充持久化时，能力配置至少包括：

```text
capability_id, agent_kind, skills[], input_formats[], output_formats[],
allowed_actions[], evidence[], availability, resource_signals[], updated_at
```

关键能力必须关联可回读产物、检查结果或人工确认。资源未知必须标为 `unknown`，不假定可用。

## 3. 委派和回写

1. AIWS 从任务 `scope`、资料哈希和 `acceptance` 生成请求。
2. AIWS 从现有技能、SOP 和配置筛选候选人。缺少技能、格式能力、资料权限或可验证产物能力时，证据不符，禁止派发。
3. Super-Agent 将人工补充和进度关联回任务。无法关联时进入待分流。
4. Agent Bridge 调用本地 Agent。提示词和 `cwd` 只提供执行上下文，不能构成强制隔离。执行者必须通过受控资料、副本和写入入口限制范围。
5. 执行者回写产物、检查结果和未解决事项。AIWS 用 `checkpoint_job` 或 `save_work_checkpoint` 保存状态。
6. Super-Agent 抽查实际文件和证据后签通过或退回。AIWS 只核对结论绑定的版本和凭据、保存结论，并按退回重派。发布使用已确认的具体版本。

Bridge 成功不等于业务完成。报价任务即使运行成功，也要由 Super-Agent 抽查公式结果、资料版本和成果文件，再签通过或退回。

## 4. 资源信号的通用规则

| 信号 | 可以做 | 不可以做 |
|---|---|---|
| Agent 正在运行 | 降低并发可用性或排队 | 推断它能完成另一项工作 |
| 订阅或 API 可用 | 作为候选条件 | 推算未知余额或承诺完成时间 |
| 并发上限 | 防止同一资源超额使用 | 代替业务验收 |
| 网络、凭据或工具失败 | 标为不可用并转交或等待 | 伪造成功状态 |
| 历史成功产物 | 提升同类任务可信度 | 忽略范围、资料版本和权限 |

多个执行者共用账号或本机资源时，占用、启动、结束和失败必须回写同一 AIWS 任务链路。未来资源存储可选择文件或数据库，但只能有一个裁决点，不能让文件、SQLite、Super-Agent 和 Bridge 各自扣减后再猜测结果。

## 5. 中断、恢复和验收

Bridge 无回执、Agent 失联或工具重启时，AIWS 不把任务直接标为完成或失败。它保留最后检查点、产物哈希和运行证据，由 Super-Agent 决定重试、换人、等待人工或继续执行。

`prepare_work_context`、`resume_job` 和 `resume_session` 提供跨对话上下文。`accept_handoff` 只说明绑定会话领取，不能说明已执行或已交付。

上线前至少验证：候选者按技能和证据选择而非只按余额，资料变更会阻止旧输入继续使用，Bridge 成功但产物不合格时任务仍未完成，无回执时不会重复启动，人工补充无法关联时进入待分流，多个任务争用同一资源时只有一个裁决点。
