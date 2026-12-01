# 历史记录 · 研发插件试装交付（2026-12-01 凌晨）

> 本文只记录当时原型的试装。当前日常工作产品的交付条件见[独立插件桌面验收手册](docs/sdd/04-desktop-acceptance.zh-CN.md)。

> 一晚上的 SDD 自驱交付记录：设计 → M0 验证 → 三轨并行实现 → 集成 → 安装。**如实写清做了什么、验证了什么、没做到什么。**

## 1. 交付物：一个完整的 DSH 插件

- 插件名 **AIWS NEXT**（内部 id `aiws-next`），由 dsh-superagent 演进改名而来。
- 安装位置：DSH profile `~/.dsh/profiles/aiws-next`（依赖 link 到本仓库），服务由 `scripts/aiws-next` 托管在 tmux（`dsh-aiws-next`），面板 `http://127.0.0.1:50409`（登录 token 见 `.artifacts/aiws-next-aiws-next-*.log` 最新一行 `dsh web:`）。
- 状态（已验证）：manager 在线；飞书机器人「派蒙」connected=ready；仓库 `lakii2982/dsh-superagent-prototype` 已登记、1 条群绑定；有 **33 条历史消息排队**（旧状态遗留，实例离线期间积压，见 §5）。

## 2. 已实现并验证的能力

| 能力 | 状态 | 验证 |
|---|---|---|
| 使命存储（事件溯源、三版本、图 CAS、规划租约、意图幂等、事实水位、预留防超卖、撤销代次） | ✅ 实现 | `tests/mission` 8 文件 42 测试 |
| 卡片体验层（8 态投影、30KB 截断、飞书 Card 2.0 JSON、发送/原位 PATCH、永久失败分类） | ✅ 实现 | `tests/experience` 44 测试（含实际 lark CLI 命令核对） |
| 使命工具（mission_start/step/delegate/finish/status）+ Runtime 接线 + Worker 提示词 | ✅ 实现 | `tests/orchestrator` 10 测试（真实 CardService + 假存储） |
| 真实存储集成演练 | ✅ 验证 | codex 以真实 SQLite 跑通 start→running→delegate→completed→finish，首卡发出、同消息更新为 CLOSED |
| 全仓库回归 | ✅ 1531/1531 通过 | `pnpm vitest run` 84 文件全绿；`pnpm typecheck`；`pnpm build` |
| 插件启动 | ✅ 验证 | 实例进程无插件激活错误，`mission.db` 已由 MissionStore 创建 |

## 3. 关键设计偏离（M0 结论驱动）

M0 实验（codex，44 用例 21 过 23 败）证明：设计的**完整四时刻管线**（T1 写门禁、合同版本、跨实例撤权、入域摘要比对、事实流水）需要改造 DSH 核心约 700-1100 行——一晚上做不到且风险不可控。因此 v1 采用**使命层包在现有 Worker 管线之上**：接单 Worker 用使命工具登记/拆解/更新，`subagent_*` 舰队照旧执行，卡片由确定性投影驱动。安全边界退回到现有 DSH 语义（沙盒 worktree、发布真人审批、人停拦截）。完整管线列为下一里程碑（规格 001-005 + M0 反例清单已就位）。

## 4. 今晚修复的集成问题（全部有测试覆盖）

改名一致性（skills 目录、测试路由键、service 脚本、文档索引）、事件流读取不到事实、同毫秒时间戳导致 foldAt 串帧（改为单调时钟）、manager 命令白名单加入卡片发送/PATCH、per-repo 实例 profile 重写到新 id（并清理外来 `worker-bin`）、worker 上下文预算 +4.7k（五个使命工具）。

## 5. 已知问题（明早需要你决定/处理的）

1. **manager→仓库实例的桥接健康检查 401**：实例本体可独立启动并通过 `/orchestrator/api/state` 返回完整状态，但 manager 用 `Authorization: Bearer <repo-token>` 调 `/orchestrator/instance/health` 被当前 DSH 的 `authentication-token` 插件拦成 401，导致 manager 判定"仓库实例未启动"并在超时后结束子进程。旧实例在你机器上此前同样处于离线（33 条积压为证），所以这**不全是改名引入**；需要针对 DSH 0.2.3 的实例鉴权做一次专项排查（可能只需给 instance 路径加豁免或按 URL token 约定传参）。
2. **33 条积压消息**：一旦仓库实例上线，manager 会按序投递这些历史消息并触发评估。建议先打开面板决定：清空队列 / 暂停后逐条处理 / 直接放行。
3. **卡片未打真飞书**：发送与 PATCH 命令按 lark CLI 实机帮助核对过，但未向真实群发过测试卡（避免半夜打扰团队）。
4. 旧 `superagent-manager` profile 与旧实例目录未动，可随时回退。

## 6. 明早的验证步骤（3 分钟）

1. 打开 `http://127.0.0.1:50409`（token 从最新日志 `dsh web:` 行复制）→ 应看到 manager 面板、仓库与飞书机器人状态。
2. 在仓库详情尝试启动实例；若仍出现 401/未启动，日志在 `~/.dsh/state/aiws-next/logs/33f7de50-*.log`，我按 §5.1 专项修复。
3. 在绑定的飞书群发一句话（先处理积压队列），Worker 应调用 mission_start 建使命并在群里出现活卡片。
