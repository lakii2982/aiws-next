# M0 验证结果

> 2026-11-30 · 协议见 [m0-protocol.zh-CN.md](m0-protocol.zh-CN.md) · 执行：E2 主会话（脚本 `Workspace/dev/m0/e2_verify.py`，临时工作区）；E1/E3 codex（DSH `m0-verification` 分支，报告 `reviews/m0-e1e3-codex.md`）

## E2 · 存储与接管（aiws_core）——四项全绿

| # | 判定 | 证据与发现 |
|---|---|---|
| E2.1 | **绿** | 六类 v1 夹具（new / in_progress / review / completed / blocked / cancelled）现行 `Jobs` 读写全过，scan 无 issues；`upgrade-schema.txt` = `employee-additive-v1` 在 NEXT 上未改——旧启动器 token 预检前提成立 |
| E2.2 | **绿** | 等 revision 双写交错（新版追加 txn8 崩溃 + 旧版直写 rev8）：`applied < 末 txn ∧ rev 无对应 txn` 检测路径可行，双保留可判定（`baseline_import=v8-old-style` + `orphaned_txn=8` + fold 内容完好）；锁键 `'job:<jid>'` 是稳定字符串，flock 两代一致 |
| E2.3 | **绿** | 幂等重投返回同一 JID；崩溃窗口复现成功——映射指向不存在的 JOB → 重投得到 `NOT_FOUND: Job not found`。**规格精化**：修复必须是"重试按 payload 自愈重建"，**单纯调换写入顺序不行**（先 JOB 后映射会产生"JOB 在、映射丢 → 同 request_id 重复建 JOB"的对偶窗口）；附带验证：映射 payload 不匹配 → `CONFLICT: Request ID reused`（篡改防护有效） |
| E2.4 | **绿** | 未过期并发 claim → `CONFLICT`/`CLAIMED`；**renew 使 revision 2→3**——坐实"专用规划租约不得复用 claim/renew，否则每次续租都会作废图意图"（001 §5 前提）；过期后可接管（owner 换为 sessionB）；旧 token → `LEASE_REQUIRED`；空 next_steps release → `INVALID_ARGUMENT` |

**E2 结论**：001 的提交点协议、外来写双保留、专用租约三个关键前提在现行机制上全部可承载。**新增规格修订一条**（回写 001 §4/§6）：`create` 幂等重试遇"映射在、JOB 不存在"时**按 payload 自愈重建**（两种写入顺序都安全），而非报错或仅调序。

> **v7 宿主变更注记**：使命存储实现靶子改为 dsh-superagent 插件内 TS Store（000 §2.1）。E2 的结论性质不变——它验证的是**协议逻辑**（事务信封可判定、租约必须专用、幂等须自愈），这些已回写规格；M1 在 TS 实现时按 001 测试清单重新逐条验证。

## E1 / E3 · 点火授权与命令事实（DSH）

待 codex 实验完成（`m0-verification` 分支），结果合并于此。

## E1 / E3 · 点火授权与命令事实（codex，`m0-verification` 分支）

**总判：七组断言全部为红（21 过 / 23 败，44 用例），无一可直接冻结。** 详细证据与最小改动面见 [m0-e1e3-codex.md](reviews/m0-e1e3-codex.md)。

| 轨道 | 关键发现 | 改动面（估） |
|---|---|---|
| E1.1 四时刻 | T1 四个写入口（文件/shell/交付/子派工）全部成功——**写门禁不存在** | `Sessions.workOnly`、`dsh.ts launch/prepare`、`agents.ts launch`、`tools/delivery.ts`、子意图接收处；150-230 行 |
| E1.2 合同竞争 | 无事务内版本比较时双方都生效；加 CAS + 回执后四种交错只生效一次 | engine 共同事务入口 + model 合同版本 + kv；70-120 行 |
| E1.3 撤销断连 | 同步撤销代次前，遗留运行票已启动新 Assignment；写范围 stopping 但活跃数归零会误报 | runtime.initialize 同步 + executor 撤权衔接；**170-280 行** |
| E1.4 授权矩阵 | 普通模式三路径成立（可冻结）；企业模式 Source 未按设计停用 | SourceKind 接入 + registry 停用；65-120 行 |
| E3.1 意图回读 | 同 ID 异摘要**静默 duplicate**（无冲突拒绝）；查无/重评/超时区分需新读视图 | intake 摘要比较 + store-read 合并；75-130 行 |
| E3.2 重试换代 | 迟到报告**同时改新代与 PR 归属**；同请求两时刻两种结果；旧进程未退出仍建新代 | engine/tickets supervisor 命令 + report 代次复核；170-285 行 |
| E3.3 事实流水 | Effects 是通知队列不是事实流：五次业务变更键数 1/1/0/1/2，独立事实下界 3/3/2/2/4；**位置问题只入队通知** | Store 事实行 + 流内序号 + report/end 接入 + Effects fact_id；185-315 行 |

**结论**：完整四时刻/撤权/事实流水管线需动 DSH 核心约 700-1100 行并重验——**不在今晚交付范围**（README 记录为下一里程碑）。今晚 v1 采用"使命工具 + 使命存储 + 卡片投影"包在现有 Worker 管线之上：用户价值（飞书一句话→拆解→舰队执行→活卡→收口）不变，但跳过缺失的写门禁与撤权机制；安全边界退回到现有 DSH 语义（沙盒 worktree + 发布真人审批 + 人停拦截）。

## v1 夜间交付（2026-12-01 凌晨）

- 插件改名 **AIWS NEXT** 并实现使命存储 / 卡片体验 / 使命工具三层（实现报告见 reviews/build-*.md）。
- 全量 1531 测试通过；插件已安装进 DSH profile `aiws-next`，manager 在线、飞书 bot ready。
- 偏离：采用"使命层包在现有 Worker 管线之上"（M0 结论），完整四时刻管线留待下一里程碑。
- 遗留：manager→实例桥接健康检查 401（DSH 0.2.3 实例鉴权专项）、33 条历史消息排队、卡片未打真飞书。
- 交付文档：`/Users/lakii2982/项目/aiws-next-wt/integration/DELIVERY.zh-CN.md`。
