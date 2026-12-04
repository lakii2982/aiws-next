# 从 Issue 到可验收的插件变更

[产品 SDD](../docs/sdd/README.md)维护全局产品约定。这里按 Issue 保存本次改动的规格、计划和任务。先看[实施交接](../docs/sdd/05-development-handoff.zh-CN.md)了解当前版本能证明什么，再按[项目宪法](../.specify/memory/constitution.md)决定怎样利用 DSH 已有能力。

| 任务 | 开发记录 | 验收方式 |
| --- | --- | --- |
| 文档维护、格式修正、恢复已约定行为的小缺陷 | Issue 写清问题，复用现有条款与用例 | 检查差异，按影响运行现有测试。缺陷附复现条件和修复结果 |
| 新能力、用户行为或集成契约变化 | Issue → 功能规格 → 实现计划 → 任务清单 | 将需求逐项对应到测试或可重复的桌面操作。由独立审阅者核对结果 |
| 涉及权限、持久化、宿主契约或升级兼容 | 沿用功能流程，在计划里标出受影响的版本、数据与权限边界 | 在隔离环境验证故障、恢复及旧版本兼容，明确实际发布所需授权 |

## 下一项业务开发怎样开始

1. 从用户在 DSH 要取得的结果写 Issue 和验收条件。从最新的 `main` 建工作分支，有在途修改时另开 worktree。只做设计的委托在规格确认后交付。
2. 对照 [R01–R10](../docs/sdd/README.md#需求索引) 及[桌面验收手册](../docs/sdd/04-desktop-acceptance.zh-CN.md)。只引用确实受影响的条款、反例或接口。在计划里指出能复用的宿主接口及其版本证据，或标明缺口。
3. 在 Codex 的项目对话中使用 `$speckit-specify`，把 Issue 和用户场景一同给出。明确本次 `SPECIFY_FEATURE_DIRECTORY=specs/issue-<实际编号>-<简短主题>`。在同一目录维护 `spec.md`、`plan.md` 和 `tasks.md`，从 Issue 或 PR 链入。已有功能规格时直接续用对应目录、记录相关 Issue。业务验收口径有歧义时用 `$speckit-clarify`，请用户判断具体场景及结果。
4. 规格确认后用 `$speckit-plan`、`$speckit-tasks` 形成计划和工作项，用 `$speckit-analyze` 对照需求、任务及宪法。获得实施授权后用 `$speckit-implement`，最后用 `$speckit-converge` 核对缺口。产品约定发生变化时更新对应 SDD 条款。详情优先引用，避免重复维护。
5. 在 PR 写入 `Closes #实际编号`，链接功能目录，将每项验收条件对应到测试结果、桌面证据或具体缺口。按[现行开发与发行规范](../AGENTS.md)通过独立审查和既有 GitHub 检查。发布按版本另行验证。P0-B 从下一项真实业务需求开始，按影响选择[业务反例](../docs/sdd/p0-baseline.zh-CN.md#p0-b-业务验收索引)。

## Agent 接续与模板维护

Codex 在本仓库发现 `.agents/skills/speckit-*`。Claude Code 由根目录 `CLAUDE.md` 引入同一份 `AGENTS.md`。使用其他开发 Agent 时，先读取根指令；可打开同名 `SKILL.md`，按其中步骤使用仓库模板。这里的开发工具与 DSH 产品内置的办公技能分别维护。

每个工作树有自己的 `.specify/feature.json`，该文件被 Git 忽略。换工作树继续已有规格时，在该次命令显式设置 `SPECIFY_FEATURE_DIRECTORY` 指向已有目录，核对输出中的路径。可在仓库根用以下命令读取实际模板、检查已有任务的文档；将示意路径换成真实值。

```sh
.specify/scripts/bash/resolve-template.sh spec-template --json
SPECIFY_FEATURE_DIRECTORY=specs/issue-N-topic \
  .specify/scripts/bash/check-prerequisites.sh --json --require-tasks --include-tasks
```

本仓库固定使用 [GitHub Spec Kit v1.4.7](https://github.com/github/spec-kit/releases/tag/v1.4.7)，上游提交为 `d368e78c2a790f0312b09ec599edde34404a1b1d`，[MIT 许可证](../.specify/LICENSE)随仓库保留。开发机的 Bash 脚本和 Agent 技能可直接使用。刷新工具版本时，使用 Python 3.11+ 与 uv，在**临时空目录**生成并对比文件，保留项目宪法和模板覆盖。当前设置的复现命令如下。

```sh
uvx --from git+https://github.com/github/spec-kit.git@v1.4.7 specify init \
  --here --non-interactive --ignore-agent-tools --integration codex \
  --integration-options='--events false' --script sh
```
