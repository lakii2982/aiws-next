# 实施计划 · 工作标签和本次点名派工

**分支** `feat/office-agent-routing` · **日期** 2026-12-04 · [功能规格](spec.md)

## 宿主与兼容性

以 `package.json` 锁定的 DSH `0.2.3-alpha.2` 为开发基线。复用本机设置页、Typert RPC、工作主控工具、任务账本和流程图现有接入点。改动在同一 DSH 插件内交付，由同一个主控编排。旧设置文件及任务记录可缺少新增字段。使用隔离 DSH profile、独立工作区和当前候选验证。

## 实现

1. **工作标签。** 在已有代理设置账本 `agents.json` 增加按代理 ID 保存的可选字段，继续使用现有锁和原子写入。`OfficeBridge.list()` 返回已保存标签，包括留有标签但当前未发现的代理。`aiwsOffice/setAgentTags` 复用本机所有者权限。设置页允许每行一项，保存后按列表回读结果反馈。涉及 `src/office/{bridge,plugin}.ts`，复用现有 ledger 和 `src/office-client/{agents.tsx,rpc.ts,contract.ts}`。
2. **本次选派。** 主控从自然语言交办取得本次点名或工作标签，通过已有工具传到步骤规格。`src/office/host.ts` 提供本机入口和可核验的配置，派工时再次核对当前启用状态、能力及工作范围，`src/office/engine.ts` 在准备运行前选派并冻结。本次点名限制候选，普通交办用标签区分合格候选，空标签沿用按能力选人的路径。沿用既有输入验证、执行资格检查、启动对账和独立复核约束。
3. **运行解释。** 在已有尝试上保存选派依据。流程图步骤详情分别读取选派依据和实际执行回报，旧记录缺少新字段时仍可查看。涉及 `src/office/{host,engine}.ts`、`src/office-client/{contract.ts,graph.tsx}`。

## 验证

用现有 `tests/office/` 的 Bridge、主控接单、引擎和桌面客户端测试覆盖设置回读、旧记录、资格限制、点名阻塞和运行解释。按仓库要求执行 `pnpm check`，并按 [任务清单](tasks.md)复验隔离桌面。桌面证据记录候选、宿主版本、独立 profile、交办条件及实际运行号。产品发行遵循已有流程。[仓库开发与发行规范](../../AGENTS.md)
