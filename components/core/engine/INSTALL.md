# 安装与初始化

## 给本地 Agent 的执行指南

AI Workspace NEXT 自带 Core。日常 DSH 安装和更新走 NEXT 插件市场。以下使用同一仓库中的 Core，为 CLI 或另一个 MCP 客户端建立本地入口。

NEXT 启动内置 Core 和受管 Office 操作时，共用按依赖锁创建的本机 Python 环境。`node components/core/run.mjs --python-path` 可查看实际使用的解释器。部署环境如需指定已准备好的解释器，可设置 `AIWS_NEXT_PYTHON`。

1. 检查系统是 macOS/Linux，运行 `git --version` 和 `uv --version`。缺 Git 时走系统安装方式，例如 macOS 的 Command Line Tools 或 Linux 的包管理器。缺 uv 时按 [uv 官方安装说明](https://docs.astral.sh/uv/getting-started/installation/)安装到用户目录。用独立安装器时，另存官方脚本后运行 `UV_NO_MODIFY_PATH=1 sh <下载的脚本>`，检查 `$HOME/.local/bin/uv --version`。需要系统管理员权限或交互确认时，交给用户操作那一步，再继续。
2. 检出 [AI Workspace NEXT](https://github.com/lakii2982/aiws-next) 对应发行标签，Core 位于 `components/core/`。选定与代码目录分开的工作区，已有工作区沿用原数据路径。
3. 在 NEXT 仓库根目录执行 `./components/core/install.sh "<数据目录>" --agent codex`，Claude Code 使用 `--agent claude`，其他客户端使用 `--agent cli`。安装器用 uv 准备 Python 3.12 和该组件的锁定依赖，并以这次安装的 Core 作为客户端入口。
4. 核对安装输出的 `core`、`workspace`、`doctor` 和 `mcp`。安装器验证核心服务能启动。Codex 还需信任 `session_directories` 中实际打开的目录，再新建会话调用 `verify_desktop_binding`，核对返回的工作空间路径。
5. 返回工作空间路径、已验证的入口和当前客户端需要的最后一步。给用户一句可直接发给 Agent 的任务，例如「创建『个人知识整理』项目，建一个资料盘点任务，保存下一步，下次从这里接续」。工作区初始为空，用户同时给了真实项目目标时直接创建首个项目与任务。

## 配置与排障

- Codex 在数据目录下写入 `.codex/config.toml`。Claude Code 使用数据目录内的 `.mcp.json`。服务通过安装回执中的 `launcher` 执行 `--mcp`，并通过 `AIWS_WORKSPACE` 绑定数据目录。客户端配置参考 [Codex MCP](https://developers.openai.com/codex/mcp) 和 [Claude Code MCP](https://code.claude.com/docs/en/mcp)。
- 在 Codex 的绑定入口，`required = true` 要求核心在会话启动时连通。所有 AIWS 项目任务从其中一个绑定目录开会话，在会话内通过核心选择项目。已有会话、直接打开的项目子目录和其他 Codex 项目应先验证绑定。核心不可用时暂停任务。
- 安装可以重复执行。安装器更新旧版默认 Agent 规则。在标准安装根目录首次生成一段指向工作空间的开工说明。已有自定义说明和审批设置均保留；安装回执的 custom_instructions 会列出需要启用 AIWS 插件或补充 open_work 约定的入口。
- Python 或依赖安装失败时修复网络或代理后重试。CLI 报异常时用核心入口执行 `doctor`。MCP 启动失败时核对客户端配置中的核心入口与数据目录。
- 移除工具时可以删除源码检出中的虚拟环境和对应 MCP 条目，资料仍位于独立工作空间。私有备份可能包含业务资料、项目 Git 历史和本地设置，保存在可信位置。
- Windows 原生环境缺少本版使用的文件锁，使用 Linux 或 WSL 中的本地 Agent 和终端。飞书适配器保留供已有兼容环境使用，本地初始化无需启用它。

## 开发与测试

从 NEXT 仓库根目录在隔离数据目录安装并运行内置 Core 的测试：

```sh
uv venv --python 3.12 components/core/engine/.venv
uv pip install --python components/core/engine/.venv/bin/python --no-deps \
  -r components/core/engine/requirements.lock -e components/core/engine
uv pip check --python components/core/engine/.venv/bin/python
components/core/engine/.venv/bin/python -m pytest components/core/engine/tests -q
```

改动涉及安装或升级时，使用临时工作区实际安装、备份和回读验证。分支、提交和发布规则见 NEXT 仓库根目录 `AGENTS.md`。

## 旧版升级

从旧 Core 迁移时，用原启动器对原工作区 `backup`，再执行 `./components/core/install.sh "<原数据目录>" --agent <客户端>` 重新绑定客户端。安装会沿用原任务、资料和自定义设置。用安装回执里的新启动器检查 `doctor` 和项目清单。

已使用 NEXT 安装的独立 Core 可用其 `aiws --workspace "<数据目录>" upgrade` 更新。默认跟随 NEXT 最新已发布的稳定标签，`AIWS_CHANNEL=preview` 跟随 `main`，`AIWS_UPGRADE_SHA` 可指定已核验的完整提交。升级从对应提交提取 `components/core`，先在备份副本上验证，再切换该数据目录的活跃版本。
