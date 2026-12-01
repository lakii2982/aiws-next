# AIWS NEXT · 日常复杂工作的 AI 工作台

把一项需要翻资料、分几步、最后交成果的工作交给 AI Workspace。第一版在本地 DSH 主会话选择“工作主控”，可以对它说：“对照两份会议纪要和上次的事项表，做一份最新行动清单，再给我一页简报。负责人没有定的，留出来。”你收到的是能打开、能追溯来源、能继续修改的交付物。

**产品分工**　本地 DSH 工作主控接单、跟进、只读验收并在会话中交付。AI Workspace 保存项目资料、决定怎样分工和派给谁、记录进度与每版成果。每项任务都有独立的实时编排图，显示节点、依赖和条件连线、执行代理与实时状态。任务可混用 DSH 子代理和本地代理。本地代理由 Agent Bridge 调用，优先使用 ACP。工作区可根据实际结果改图，并保留历史版本。本地代理按要求处理材料、制作草稿或独立复核。日常使用无需 GitHub 账户、代码仓库或开发环境。

**目前进度**　任务图设计已在 2026 年 12 月 1 日确认。仓库现有本地工作主控、DSH 子代理的受限文件工具、Agent Bridge 派工、按版本读回 Office 文件和本地交付回执。隔离样本及真实链路的验收结果列在 [SDD 行动方案](docs/next/SDD-ACTION-PLAN.zh-CN.md)。飞书实发留到后续阶段。

## 打开本地工作主控

第一次试用可以照着[周会行动清单桌面使用说明](examples/daily-work/桌面试用指南.zh-CN.md)进行。里面有三条可直接发送的消息，以及最终文件的核对表。

1. 准备已初始化的标准 AI Workspace、可用的 DSH 模型，以及本机 Agent Bridge。在 DSH profile 的 `aiws-next-local-work` 条目中设置 `workspaceRoot` 为工作区绝对路径，设置 `launcher` 为标准 AI Workspace 的 `aiws` 启动器绝对路径。未设置时，插件继续读取 `AIWS_WORKSPACE` 与 `AIWS_MCP_LAUNCHER` 环境变量，并会在工作区同级寻找 `aiws_core/aiws`。Bridge 默认从已安装的本地插件中发现，也可用 `AIWS_AGENT_BRIDGE_SERVER` 指向其 `server/bridge.mjs`。
2. 在 DSH Desktop 或 DSH Web 新建会话，第一条消息前选 **AI Workspace 工作主控**。说明项目、可用材料和要交付的文件，已有任务可以直接报任务号。
3. 在工作主控会话顶部点「任务流程图」。选定任务后可查看步骤、依赖、实际代理、退回原因和文件版本。在「设置 → 本地代理」检查连接、添加或移除可派工的执行者。
4. 收到文件后可在本机查看。工作主控把所交付文件的路径和 SHA-256 写回同一 AI Workspace 任务；正式发布和对外发送另按用户授权办理。

| 要了解什么 | 阅读入口 |
|---|---|
| 产品服务谁，一项工作从接单到交付如何走完 | [产品与架构总设计](docs/next/000-ai-workbench.zh-CN.md) |
| 如何管理任务、资料、版本和跨聊天续接 | [AI Workspace 的工作记录](docs/next/001-task-graph.zh-CN.md) |
| 谁接单、谁验收、怎样处理用户的补充和停止指令 | [本地工作主控的接单与验收](docs/next/002-orchestrator-source.zh-CN.md) |
| 怎样派给本地代理，失败或中断后如何继续 | [派工与运行状态回写](docs/next/003-planner-loop.zh-CN.md) · [代理能力与资源选择](docs/next/004-pool-registry.zh-CN.md) |
| 怎样配置本地代理，怎样看任务图中的分工与调整 | [任务编排与代理设置 · 交互原型](design/workspace-orchestration/index.html) · [界面规格](docs/next/005-experience.zh-CN.md) |
| 用户会看到哪些进度、文件和待确认事项 | [主会话交互与本地交付](docs/next/005-experience.zh-CN.md) |
| 现有代码能用什么，要改什么，第一批怎样验收 | [SDD 开发行动方案](docs/next/SDD-ACTION-PLAN.zh-CN.md) |
| 当前宿主机制、产品边界与设计决策 | [DSH 重构架构](docs/next/006-dsh-runtime-architecture.zh-CN.md) |
| 怎样升级本机 Core 与插件并迁移旧任务图 | [本机发布与旧任务图迁移](docs/next/007-local-release.zh-CN.md) |

## 本地试装包

仓库根目录运行 `pnpm build` 和 `pnpm pack`，生成当前版本的试装包。新试用的 DSH Web 配置可用 `dsh plugin --profile <配置名> add <包的绝对路径>` 安装，配置的 `dsh.profile.bundles` 需包含 `aiws-next`。已有任务的本机配置使用上面的发布与迁移流程。

## 给维护者

本产品在本仓库独立维护。`docs/next/000` 至 `007` 和当前行动方案是有效的产品规格。源代码里的 GitHub 监听、仓库管理、分支检查和 PR 交付属于早期试装实现，退出业务产品的入口、权限模型和验收条件。`docs/` 下关于研发、部署和面板的旧文档以及 `design/panel-redesign/` 中的旧原型供维护旧实现时查阅。历史回归命令为 `pnpm check`。

前一版完整设计保存在提交 `b58cca6`。交接现场、实验与评审保留其当时的结论。[历史交接](HANDOFF.zh-CN.md) · [旧实验结果](docs/next/m0-results.zh-CN.md) · [上游来源](docs/upstream-reference.md) · [MIT 许可证](LICENSE)
