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

DSH 原生子代理可直接制作与复核。本地 CLI 派工另需兼容的 Agent Bridge。可通过 `bridgeServer` 或 `AIWS_AGENT_BRIDGE_SERVER` 指定其可执行的 `bridge.mjs`，已有安装也支持旧版 Codex 插件缓存入口。Agent Bridge 由操作者单独安装。当前本地代理文件隔离使用 macOS 的 `sandbox-exec`。按需设置 `materialRoots`，指定可被用户明确引用的本地资料目录。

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
