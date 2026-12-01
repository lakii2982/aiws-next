# AIWS NEXT · 交接文档（给 Codex）

> 2026-12-01 · 上一棒：Claude（主会话）+ kimi/opencode/codex 三轨实现。本文档是自包含的接手说明：现状、唯一剩余任务（含完整实现方案）、运维手册、坑清单。

## 0. 一句话现状

插件 **AIWS NEXT**（dsh-superagent 改名演进）已装进 DSH Desktop 与独立 manager profile，全量 1531 测试绿；manager→实例桥接 401 已修（cookie 握手）；**只剩"实例→manager 的飞书机器人身份验证被 manager 自身 web 鉴权拦成 401"**，按 §3 的 B 方案实现后即可全链路就绪。

## 1. 环境与路径

| 项 | 值 |
|---|---|
| 实现仓库（worktree） | `/Users/lakii2982/项目/aiws-next-wt/integration`，分支 `feat/aiws-next` |
| 规格与决议档案 | `/Users/lakii2982/项目/AI Workspace/aiws_core/engine/docs/next/`（000-005 + reviews/ + m0-results） |
| manager profile | `~/.dsh/profiles/aiws-next`（mode manager，端口 **50409**，stateDir `~/.dsh/state/aiws-next`） |
| 仓库实例 profile | `~/.dsh/state/aiws-next/repositories/33f7de50-…/dsh-home/profiles/superagent-33f7de50`（端口 **50664**）⚠️ 不在 `~/.dsh/profiles` |
| 仓库记录 | id `33f7de50-c2a2-4170-8f2b-46b3f8eb6e8f`，remote `lakii2982/dsh-superagent-prototype`；repo token 存于 `~/.dsh/state/aiws-next/manager.sqlite` 的 `kv` 表 `repositories` 行（勿外泄） |
| 飞书 bot | 「派蒙」cli `~/.local/bin/dsh-superagent-bot`，绑定群 `oc_585b4cc3703f99fa868dcff70943eb5d`（SuperAgent） |
| 服务脚本 | `scripts/aiws-next`（start/stop/status；日志在 `<repo>/.artifacts/aiws-next-*.log`，最后一行 `dsh web: …?token=` 是本次启动的 web token） |
| Desktop | `~/.dsh/profiles/desktop` 已替换为 aiws-next（备份 `*.bak-aiwsnext`），打开 App 即生效 |

## 2. 已完成（含证据）

1. **改名 + 三层实现**：使命存储（`src/mission/`，42 测试）、卡片体验（`src/experience/`，44 测试）、使命工具+接线（`src/orchestrator/`，10 测试）。`pnpm vitest run` 84 文件 1531 全绿；`pnpm typecheck`、`pnpm build` 通过。
2. **Desktop 安装**：desktop profile 的 bundle/依赖/patch id 全部替换为 aiws-next；旧 `worker-bin` 等旧命名工件已移走（`*.bak-*`）。
3. **积压队列**：33 条 11/17-20 历史消息已导出 `AI Workspace/Workspace/dev/aiws-next-backlog-20261117-20.jsonl` 并清零（`update inbox set delivered=1`）。
4. **manager→实例 401 修复**（commit `c5c6af5`）：`instanceRequest` 增加 cookie 握手（从实例日志取 web token → `GET /?token=` 取 Set-Cookie → 带 cookie+Bearer 调用，401 重握一次），所有调用点传 `this.machine.stateDir`。验证：manager state 显示实例 online、agent/feishu/delivery 全 ok。
5. **实例侧 setup**：GitHub 源已配置并通过（`gh api repos/…` 直连可用）；worker-bin 已由新版重写。

## 3. 唯一剩余任务：实例→manager 身份验证 401（B 方案，保留鉴权）

**根因**：DSH 0.2.3 的 `dsh-host-authentication-token` 插件给**所有** HTTP 路由加了 web-cookie 鉴权。实例 setup 调 `${manager}/orchestrator/internal/<repo>/feishu-bots`（`src/deployment.ts` `resolveFeishuBot`，Bearer repo token）被 web 层拦成 401（manager 自己的 `authorized()` 根本到不了）。实测：带 cookie 则 200。

**实现步骤**：

1. **`scripts/aiws-next`**：`start` 成功后（含 already-running 分支），从最新日志解析 `token=`，写入 `~/.dsh/state/<profile>/web-token`（单行）。
2. **`src/deployment.ts`**：
   - `ManagedRepositoryConfig` 与 `ManagedConfig` schema 增加可选 `managerStateDir: string`。
   - 新增导出（带 per-url 缓存）：
     ```ts
     export async function managerCookie(managed: ManagedRepositoryConfig): Promise<string | undefined>
     export function forgetManagerCookie(url: string): void
     ```
     实现：读 `join(managed.managerStateDir,'web-token')` → `fetch(`${managed.url}/?token=${token}`,{redirect:'manual'})` → 取 `headers.getSetCookie()` 拼 `name=value`；缓存键 `managed.url`。
   - `resolveFeishuBot` 的 feishu-bots fetch 加 `cookie` 头；401 时 `forgetManagerCookie` 后重试一次。
3. **`src/infra/commands.ts`** `lark()` 的 managed 分支：同样加 cookie 头 + 401 重握（复用上面两个导出）。
4. **`src/manager/instances.ts` `provision()`**：把 patch 三行（webserver/aiws-next/feishu）的写出**移出** `alreadyProvisioned` 早退分支，使已 provision 的 profile 也每次重写；`aiws-next.config.managed` 增加 `managerStateDir: directory`（directory 即 manager stateDir）。
5. **验证**：
   ```bash
   pnpm typecheck && pnpm vitest run && pnpm build
   python3 scripts/aiws-next stop --profile aiws-next
   env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy python3 scripts/aiws-next start --profile aiws-next --url http://127.0.0.1:50409 --timeout 60
   # 用最新 .artifacts 日志里的 token 取 cookie 后：
   curl -b jar -H 'x-orchestrator-request: 1' -X POST http://127.0.0.1:50409/orchestrator/manager/repositories/33f7de50-c2a2-4170-8f2b-46b3f8eb6e8f/start
   # 期望 manager state readiness 五项全 ok（repository 不再 error）
   ```

## 4. 运维手册

- **启动/停止**：`python3 scripts/aiws-next start|stop --profile aiws-next --url http://127.0.0.1:50409`。⚠️ 用 `env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy` 启动：本机代理 127.0.0.1:18080 已死，带代理 env 会让实例内 `gh` TLS 超时。
- **查健康**：管理 API 需要 cookie（`curl -c jar "http://127.0.0.1:50409/?token=<日志token>"`）+ 头 `x-orchestrator-request: 1`；manager 路由前缀 `/orchestrator/manager/`，实例 `/orchestrator/api/`，桥接 `/orchestrator/internal/<repo>/{receive,lark,feishu-bots}`。
- **实例重启后 setup 不重跑**：setup 问题会**陈旧**地留在 store；触发重检 = 对实例 `PUT /orchestrator/instance/settings/source:<id>`（原值即可，带 Bearer + cookie）。
- **杀进程小心**：`lsof -i :50664` 的 ESTABLISHED 行会列出 **manager** 的 pid，别误杀（已踩过）。
- **积压队列**：manager.sqlite `inbox` 表 `delivered=0` 即积压；当前为 0。
- **33 条旧消息**：内容全是 11/17-20 旧指令，已归档勿恢复投递。

## 5. 测试注意

- `tests/service-script.spec.ts` 会操作真实脚本：跑全量前**先停掉真实服务**，且其 `run()` 已固定 `DSH_AIWS_NEXT_PROFILE: 'superagent'`（默认 profile 改名后必须显式指定）。
- `tests/mission/fold-at.spec.ts` 依赖单调时钟（store 已内置 `lastTsMs+1`），勿改回 `Date.now()`。

## 6. 设计规格与下一里程碑

- 规格：`aiws_core/engine/docs/next/000-005`（v7 单插件交付 + v6 通知而非提问）；M0 反例与最小改动面在 `m0-results.zh-CN.md` + `reviews/m0-e1e3-codex.md`。
- 下一里程碑：完整四时刻管线（T1 写门禁、合同版本、跨实例撤权、入域摘要比对、事实流水），M0 已量化改动面 700-1100 行。
- **PR 一律用中文**（用户硬性偏好）。

## 7. 不要做的事

- 不要删 `~/.dsh/profiles/superagent-manager` 与 `~/.dsh/state/superagent*`（回退路径）。
- 不要往真实飞书群发测试卡片（未经用户同意）。
- 不要 `git push`（用户未要求）。
