# AI Workspace NEXT

AI Workspace NEXT 是 DeepSeek Harness（DSH）的独立办公插件。从当前对话交办，主控可以调度 DSH 子代理或已启用的本地代理。用户可查看任务流程图、先看计划、暂停执行，并在原对话取得经过独立复核的文件。

## 从 DSH 插件市场安装或升级

1. 打开 DSH 的「插件」，在实验性插件中启用「自定义插件索引」（Custom plugin indexes）。
2. 打开「发现」的索引源管理，添加下方地址，搜索 `aiws-next`。
3. 首次安装时，选择兼容版本并点击「安装」。后续版本发布后，在同一索引点击「刷新」，再点击 AI Workspace NEXT 旁的「更新」，按 DSH 提示确认。

```text
https://raw.githubusercontent.com/lakii2982/aiws-next/market/index.json
```

索引的每个版本绑定完整 Git 提交，包含编译好的服务端、客户端和类型声明。发布者会在 GitHub Release 中同时提供固定名称的安装包和 SHA-256。日常安装建议使用稳定版；预发布版本可在版本列表中单独选择。[最新稳定版](https://github.com/lakii2982/aiws-next/releases/latest) · [全部版本](https://github.com/lakii2982/aiws-next/releases)

### 已经使用本地测试包

DSH 只允许市场直接更新来自同一 Git 仓库的安装。旧版 `file:` 安装即使显示「有新版本」，也需要先迁移一次来源。要保留现有桌面 profile 的插件配置，可从「发现」的目标版本详情复制完整 Git 提交，把下面的 `COMMIT` 换成该值，执行命令。随后重新打开 DSH，在「已安装」中核对版本。使用自定义 profile 时，将 `desktop` 换成实际名称。

```sh
dsh plugin --profile desktop add "git+https://github.com/lakii2982/aiws-next#COMMIT"
```

如果 pnpm 返回成功而「已安装」仍显示旧版本，可备份 profile 的 `package.json`、`pnpm-lock.yaml` 和 `cordis.patch.yml`，然后用 `dsh plugin --profile desktop remove aiws-next` 移除旧依赖，重新执行上面的安装命令并重启 DSH。工作区文件存放在独立的 Core 工作区。

来源迁移完成后，后续升级可直接在「插件 → 发现」中完成。

## 连接工作区

在 DSH 中配置插件 `aiws-next` 的 `workspaceRoot` 和 `launcher`，分别指向已初始化的 AI Workspace 工作区和公共 Core 启动程序。也可在启动 DSH 的环境中设置 `AIWS_WORKSPACE` 与 `AIWS_CORE_LAUNCHER`。profile 的配置补丁示例：

```yaml
- id: aiws-next
  config:
    workspaceRoot: /absolute/path/to/Workspace
    launcher: /absolute/path/to/aiws_core/aiws
```

安装包通过 `dsh.bundle.patch` 注册「AI Workspace 工作主控」和步骤执行者。新建工作主控会话即可交办。Core 保存项目、任务修订及交付记录。[AI Workspace Core](https://github.com/lakii2982/ai-workspace)

主控和 DSH 子代理都能用终端、文件、搜索、技能、网页和 Office 工具，也能调用宿主提供的 MCP 工具。简单查询由主控直接处理。分派给子代理的步骤可按交办范围主动取数、制作和复核文件。例如，已安装并登录飞书 CLI 时，执行者可用飞书技能和 `lark-cli` 直接查表。具体可用范围由 DSH 会话、当前登录账号和数据源权限决定。

需要固定版本的材料可用 `work_materials` 登记。默认支持工作区、桌面、文稿和下载目录，可通过 `materialRoots` 添加目录。步骤以 `inputs/` 中的副本为版本依据，使用文件工具制作的成果写入 `outputs/`，再由 `step_submit` 登记。正式交付保留独立复核和文件版本核对。

本地 CLI 派工另需安装 Agent Bridge。可通过 `bridgeServer` 或 `AIWS_AGENT_BRIDGE_SERVER` 指定 `bridge.mjs`，已有安装也支持旧版 Codex 插件缓存入口。插件沿用本机环境，按每次派工分开保存工作目录和运行记录。连接检查供排查使用，旧检查失败不会阻止新派工。

**本地代理的权限由 Agent Bridge 和 CLI 决定。** 插件已移除额外的 macOS 文件沙箱。部分 Bridge 适配器会自动批准操作，执行者可能访问任务目录以外的文件和已登录服务。请在设置中只启用你信任的本地代理。

## 独立开发与发行

所有改动从本仓库 issue 开始，经关联 PR 和 GitHub 检查合并到 `main`。每次发行前须验证 DSH 能从已发布版本升级到本次候选。[开发与发行规范](AGENTS.md)

开发基线为 DSH `0.2.3-alpha.2`，Node.js 24，以及仓库声明的 pnpm 版本。

```sh
pnpm install --frozen-lockfile
pnpm check
```

服务端和执行器在 `src/office/`，桌面界面在 `src/office-client/`。提交源码变更时一并提交重建的 `lib/`，使 DSH 能按 Git 提交直接安装。测试位于 `tests/office/`。真实 Core 验收可设置 `AIWS_TEST_CORE_CLI` 和 `AIWS_TEST_CORE_MCP`；真实 Bridge 验收可设置 `AIWS_OFFICE_BRIDGE_SMOKE=1`，并准备已登录的本地代理。

发布时同步更新 `package.json` 的版本、重建 `lib/`，然后为该提交推送匹配的 `vX.Y.Z` 标签。预发布标签可使用 `vX.Y.Z-rc.N`。发行工作流会校验版本及构建，生成 `aiws-next.tgz` 和 `SHA256SUMS`，公开 Release 后更新 `market` 分支的索引。市场用户刷新索引后即可获取新版本。

## English

AI Workspace NEXT is an independent DeepSeek Harness plugin for delegating office work, inspecting its progress, reviewing outputs in a separate run, and delivering the verified file to the original conversation. Enable **Custom plugin indexes**, add the index URL above in **Plugins → Discover**, and select `aiws-next`. Configure the workspace and AI Workspace Core launcher before opening the controller preset. Agent Bridge is optional for local CLI delegation.

[MIT License](LICENSE)
