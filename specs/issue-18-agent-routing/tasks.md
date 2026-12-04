# 任务清单 · 工作标签和本次点名派工

[功能规格](spec.md) · [实施计划](plan.md)

## 开发

- [x] T001 [US1] 在 `src/office/bridge.ts` 和 `src/office/plugin.ts` 增加标签读写，复用 `src/office/ledger.ts` 的序列化写入。由 `tests/office/bridge-contract.spec.ts` 验证旧设置、并行更新与重新读取（FR-001）。
- [x] T002 [US1] 在 `src/office-client/agents.tsx`、`rpc.ts`、`contract.ts` 接入编辑、清空和回读。由 `tests/office/client.spec.tsx` 验证交互和回读未确认的反馈（FR-001）。
- [x] T003 [US2] 在 `src/office/host.ts`、`plugin.ts` 和 `engine.ts` 接入点名约束与标签选择。用 `tests/office/host-intake.spec.ts`、`tests/office/engine.spec.ts` 核对既有执行资格、空标签、点名优先及不可用时的阻塞（FR-002、FR-003）。
- [x] T004 [US3] 在 `src/office/host.ts` 和 `src/office-client/graph.tsx` 投影选派依据和实际代理。由 `tests/office/client.spec.tsx` 核对现有任务和历史尝试的呈现（FR-004）。

## 验收

- [x] T005 [US1] 在隔离 DSH 设置页保存、修改、清空标签并重开回读，验证两个代理可以共用一项标签（SC-001）。
- [ ] T006 [US2] 在隔离 DSH 原会话复验普通委派、空标签、点名及点名后无法派工，留存运行编号或阻塞证据与标签回读（SC-002）。
- [ ] T007 [US3] 在隔离 DSH 任务图核对选派依据、执行回报及历史记录，保留与运行对应的证据（SC-003）。
- [ ] T008 执行 `pnpm check`，独立审阅规格、实现和验收证据，在关联 PR 记录结果及仍待验证的范围。

## 验证记录

2026-12-04 在独立 profile 的 DSH 0.2.3-alpha.2 使用合成简报验收。主控使用本地固定响应驱动，外部助手调用本机真实 CLI。设置页回读了 Codex 和 Kimi 的共享标签及多个标签，清空后重启仍为空，派工资格保留。

早期候选中，点名 Kimi 的 JOB-0001 和按共享标签分配给 Codex 的 JOB-0002 都登记了实际产物。停用的 OpenCode 在 JOB-0003 没有产生运行，原对话明确改派后才启动新的步骤版本。
