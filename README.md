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

DSH 插件随包安装和更新 Core 与 Agent Bridge。升级时沿用原工作区，在 DSH 中配置 `workspaceRoot`，或在启动环境设置 `AIWS_WORKSPACE`。已有独立 Core 安装的工作区也可以直接指定为 `workspaceRoot`。

```yaml
- id: aiws-next
  config:
    workspaceRoot: /absolute/path/to/Workspace
```

首次使用时，先用插件自带的 Core 初始化工作区。将下面第一个路径换成 DSH 中 `aiws-next` 的实际安装目录，第二个路径与 `workspaceRoot` 一致。已有工作区可直接使用。

```sh
node /path/to/aiws-next/components/core/run.mjs --workspace /absolute/path/to/Workspace init
```

从源码运行时，同一入口也可通过 `pnpm core --workspace /absolute/path/to/Workspace init` 调用。Core 默认由 `uv` 按包内锁文件准备 Python 环境，也可设置 `AIWS_NEXT_PYTHON` 指向已安装相同依赖的 Python 3.11 或以上版本。

在「AI Workspace 工作主控」交办。主控可以登记材料、选人、局部改计划、检查登记文件的版本和字节、退回补证、组织独立复核并交付。业务取数、匹配和制表在图中列出的具体执行步骤完成。材料通过 `work_materials` 登记，工作区、桌面、文稿和下载目录以外的路径可通过 `materialRoots` 授权。执行者在步骤中取得固定输入，交回的成果按版本保存。

原生执行者可读取已授权的飞书视图，或在仅使用固定文件的步骤中处理资料。外部代理通过包内 Bridge 调用本机已安装并登录的 CLI。DSH 按步骤选择能证明实际生效的非 Astra 模型和推理强度的入口。外部 CLI 的宿主权限由运行它的环境决定。

### v0.5.0 新增工作标签与本次点名

在本机 DSH 打开「设置 → 本地代理」，点击「添加」启用需要的代理。点击「编辑标签」，每行填写一个常交给该代理的工作，例如「表格复核」，再点击「保存标签」。多个代理可使用同一个标签。清空后保存即可移除标签，没有标签也可以派工。

在「AI Workspace 工作主控」用自然语言交办。需要指定本次执行者时，可以说「这次由 Codex 整理材料」。点名优先于工作标签。指定入口无法接单时会显示原因，经你同意后才可换人。打开任务流程图的步骤详情可查看选派依据，执行端回报后可核对实际代理。

## 独立开发与发行

所有改动从本仓库 issue 开始，经关联 PR 和 GitHub 检查合并到 `main`。每次发行前须验证 DSH 能从已发布版本升级到本次候选。[开发与发行规范](AGENTS.md)

开发基线为 DSH `0.2.3-alpha.2`，Node.js 24，以及仓库声明的 pnpm 版本。

```sh
pnpm install --frozen-lockfile
pnpm check
```

服务端和执行器在 `src/office/`，桌面界面在 `src/office-client/`。提交源码变更时一并提交重建的 `lib/`，使 DSH 能按 Git 提交直接安装。Core 和 Bridge 的源码及回归测试分别在 `components/core` 和 `components/agent-bridge`，后续修订直接提交本仓库。执行 `pnpm test:components` 可复验组件。NEXT 测试位于 `tests/office/`。设置 `AIWS_OFFICE_TEST_LOCKED=1` 可用包内 Core 在隔离工作区运行集成验收；真实 Bridge 验收可设置 `AIWS_OFFICE_BRIDGE_SMOKE=1`，并准备已登录的本地代理。

发布时同步更新 `package.json` 的版本、重建 `lib/`，然后为该提交推送匹配的 `vX.Y.Z` 标签。预发布标签可使用 `vX.Y.Z-rc.N`。发行工作流会校验版本及构建，生成 `aiws-next.tgz` 和 `SHA256SUMS`，公开 Release 后更新 `market` 分支的索引。市场用户刷新索引后即可获取新版本。

## English

AI Workspace NEXT is an independent DeepSeek Harness plugin for delegating office work, inspecting its progress, reviewing outputs in a separate run, and delivering the verified file to the original conversation. Enable **Custom plugin indexes**, add the index URL above in **Plugins → Discover**, and select `aiws-next`. Configure the workspace path before opening the controller preset. Core and Agent Bridge have shipped with the plugin since v0.4.0. In v0.5.0, you can give local agents work tags, name an agent for a specific step, and see the selection reason and actual worker in the task graph. Local CLI delegation uses an installed provider CLI with verifiable model and reasoning settings.

[MIT License](LICENSE)
