# AI Workspace NEXT

新插件面向日常复杂办公。用户从本地 DSH 主会话交办，主控负责编排和调度，执行者制作和独立复核，AI Workspace 记录任务、版本与交付。

**开发从这里开始**　[独立插件 SDD](docs/sdd/README.md) 是新工程的设计入口。[桌面验收手册](docs/sdd/04-desktop-acceptance.zh-CN.md) 给出实际操作、预期结果和应保存的证据。该手册当前是待执行规格。

## 已安装旧版的使用资料

下列资料用于维护和使用旧版。新工程的开发顺序、接口和验收条件见上面的 SDD。

第一次试用可以照着[周会行动清单桌面使用说明](examples/daily-work/桌面试用指南.zh-CN.md)进行。里面有三条可直接发送的消息，以及最终文件的核对表。

1. 准备已初始化的标准 AI Workspace、可用的 DSH 模型，以及本机 Agent Bridge。在 DSH profile 的 `aiws-next-local-work` 条目中设置 `workspaceRoot` 为工作区绝对路径，设置 `launcher` 为标准 AI Workspace 的 `aiws` 启动器绝对路径。未设置时，插件继续读取 `AIWS_WORKSPACE` 与 `AIWS_MCP_LAUNCHER` 环境变量，并会在工作区同级寻找 `aiws_core/aiws`。Bridge 默认从已安装的本地插件中发现，也可用 `AIWS_AGENT_BRIDGE_SERVER` 指向其 `server/bridge.mjs`。
2. 在 DSH Desktop 或 DSH Web 新建会话，第一条消息前选 **AI Workspace 工作主控**。说明项目、可用材料和要交付的文件，已有任务可以直接报任务号。
3. 在工作主控会话顶部点「任务流程图」。选定任务后可查看步骤、依赖、实际代理、退回原因和文件版本。在「设置 → 本地代理」检查连接、添加或移除可派工的执行者。
4. 收到文件后可在本机查看。工作主控把所交付文件的路径和 SHA-256 写回同一 AI Workspace 任务；正式发布和对外发送另按用户授权办理。

### 旧版试装包

仓库根目录运行 `pnpm build` 和 `pnpm pack`，生成当前版本的试装包。新试用的 DSH Web 配置可用 `dsh plugin --profile <配置名> add <包的绝对路径>` 安装，配置的 `dsh.profile.bundles` 需包含 `aiws-next`。已有任务的本机配置可查阅[旧版发布与迁移说明](docs/next/007-local-release.zh-CN.md)。

[历史交接](HANDOFF.zh-CN.md) · [旧实验结果](docs/next/m0-results.zh-CN.md) · [上游来源](docs/upstream-reference.md) · [许可证](LICENSE)
