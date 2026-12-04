# 任务清单 · 工作标签和本次点名派工

[功能规格](spec.md) · [实施计划](plan.md)

## 开发

- [x] T001 [US1] 在 `src/office/bridge.ts` 和 `src/office/plugin.ts` 增加标签读写，复用 `src/office/ledger.ts` 的序列化写入。由 `tests/office/bridge-contract.spec.ts` 验证旧设置、并行更新与重新读取（FR-001）。
- [x] T002 [US1] 在 `src/office-client/agents.tsx`、`rpc.ts`、`contract.ts` 接入编辑、清空和回读。由 `tests/office/client.spec.tsx` 验证交互和回读未确认的反馈（FR-001）。
- [x] T003 [US2] 在 `src/office/host.ts`、`plugin.ts` 和 `engine.ts` 接入点名约束与标签选择。用 `tests/office/host-intake.spec.ts`、`tests/office/engine.spec.ts` 核对既有执行资格、空标签、点名优先及不可用时的阻塞（FR-002、FR-003）。
- [x] T004 [US3] 在 `src/office/host.ts` 和 `src/office-client/graph.tsx` 投影选派依据和实际代理。由 `tests/office/client.spec.tsx` 核对现有任务和历史尝试的呈现（FR-004）。

## 验收

- [x] T005 [US1] 在隔离 DSH 设置页保存、修改、清空标签并重开回读，验证两个代理可以共用一项标签（SC-001）。
- [x] T006 [US2] 在隔离 DSH 原会话复验普通委派、空标签、点名及点名后无法派工，留存运行编号或阻塞证据与标签回读（SC-002）。
- [x] T007 [US3] 在隔离 DSH 任务图核对选派依据、执行回报及历史记录，保留与运行对应的证据（SC-003）。
- [x] T008 执行 `pnpm check`，独立审阅规格、实现和验收证据，在关联 PR 记录结果及仍待验证的范围。

## 验证记录

2026-12-04 在独立 profile 的 DSH 0.2.3-alpha.2 使用合成简报验收。主控使用本地固定响应驱动，外部助手调用本机真实 CLI。设置页回读了 Codex 和 Kimi 的共享标签及多个标签，清空后重启仍为空，派工资格保留。

早期候选中，点名 Kimi 的 JOB-0001 和按共享标签分配给 Codex 的 JOB-0002 都登记了实际产物。停用的 OpenCode 在 JOB-0003 没有产生运行，原对话明确改派后才启动新的步骤版本。

最终候选包 SHA-256 为 `a50b64e564e54ff04232e516924f1bbc11029462bbd8630e317bf2cf28295cb5`。安装后对照任务图、运行账本和文件内容取得以下结果。

| 情形 | 桌面验收结果 |
| --- | --- |
| 留空偏好 | JOB-0005 完成一次原生写稿。 |
| 需要 DSH 的步骤 | JOB-0006 仅列原生入口，JOB-0009 使用固定输入范围。两者都在 DSH 完成，外部运行数为零。 |
| 标签选人 | JOB-0007 有合格外部候选，Kimi 匹配两项标签并完成。实际 ACP 运行号为 `t_req_08241ddcfd8f64279bf182286b59d9c4b64d1f8b4149b138d219dac7ed42180e`。 |
| 本次点名 | JOB-0008 由指定 Kimi 完成一次，实际运行号为 `t_req_3bd47de5cadcc7d5ae3bc95e7ac77fd8378df4dee20029886b7c78338a8c2cb8`。JOB-0010 的停用入口没有启动，用户在同一对话改派后的新版本完成一次。 |
| 历史兼容 | 用已发布的 0.4.0 生成旧任务，换装最终候选后重新打开流程图，核对了相同的步骤 ID、运行次数和产物 SHA-256。 |

最终源码的 `pnpm check` 在启用锁定 Python、OCR、文件能力及 Bridge 冒烟检查后通过 247 项用例。组件套件、发行脚本测试和候选包内 Core 项目回读、Bridge 目录查询均通过。桌面主控使用固定规划响应，外部执行使用真实 CLI；本轮验收没有评估线上主控模型对自由表达的命中率。
