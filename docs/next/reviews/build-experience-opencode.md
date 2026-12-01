# AIWS NEXT 体验层实现报告（opencode）

- 仓库：`/Users/lakii2982/项目/aiws-next-wt/experience`
- 分支：`feat/aiws-next-experience`
- 提交：`7b24302 feat(experience): deterministic card projector and feishu channel`（未 push）
- 改动范围：仅 `src/experience/**` 与 `tests/experience/**`；未改 `src/mission`、`src/app`、`src/sources`、`src/index.ts`、`package.json`。

## 1. 实现清单

### 1.1 `src/experience/projector.ts` — `CardProjector implements Projector`

- **事件折叠**：`ProjectorInput.recentEvents` 按 `ts` 升序折叠；同时间戳/不可解析时间戳保留调用方顺序。折叠 `precheck_failed / contract_proposed / contract_amended / ignited / mission_paused / mission_resumed / attention_set / attention_cleared / budget_halted / acceptance_requested / acceptance_passed / acceptance_rejected / mission_closed`。
- **8 态 + 优先级**（005 §3）：
  - `CLOSED > BUDGET_HALTED > PAUSED > 其余`。
  - 无 contract 且未点火 → `PREPARING`；`precheck_failed` 仅在仍处于准备阶段时 → `PRECHECK_FAILED`（迟到失败不替换已开跑/已签合同卡）。
  - contract 且 `explicit` 且未 ignited → `IGNITING`；`ignited`、`auto` 或 mission phase 已推进（`claimable/claimed/running/review/completed/failed`；有合同时含 `blocked`）→ `RUNNING`。
  - `mission_paused` 未 `resumed` → `PAUSED`；`attention_set` 未清 → `WAITING_HUMAN`；`budget_halted` → `BUDGET_HALTED`；`acceptance_requested` → `PENDING_ACCEPT`；`mission_closed` / `status=closed` / `phase=superseded` → `CLOSED`。
  - `PENDING_ACCEPT` 优先于 `WAITING_HUMAN`；attention 仍以 `waiting` 徽章保留。
- **CardModel**：
  - `done/total`：只统计 `task/review` 节点，`completed` 计入 `done`。
  - `running`：`running` 的 work 节点按 priority 降序、nodeId 升序，最多 2 条；executor 取「未结束 attempt → 最后 attempt → executorExpected → 未派单」；动作取节点标题并截 32 字。
  - `microReport`：按时间序取最新非空 `humanSummary`，`trim()` 后截断到 60 字符（超出为 59 字 + `…`）。
  - `poolLights`：按 poolId 去重并排序；`updatedAt` 原样保留绝对时间；`waiting = attention 未清计数`，`CLOSED` 清空。
  - **按钮**（中文 label + `action` + `payload{missionId,...}`）：
    - `PREPARING`：取消
    - `PRECHECK_FAILED`：重新预检 / 放弃
    - `IGNITING`：立刻发车 / 改假设 / 先停一下（带 `contractVersion`）
    - `RUNNING`：暂停派单（带 `graphRevision`）/ 时间轴
    - `PAUSED`：恢复 / 停止使命
    - `WAITING_HUMAN`：查看/去拍板
    - `BUDGET_HALTED`：看账单 / 收尾
    - `PENDING_ACCEPT`：无按钮（按钮在 L2 验收卡）
    - `CLOSED`：时间轴
    - preflight（PREPARING / PRECHECK_FAILED）payload 不含 `decision_id`。
- **`toFeishuCard`**：
  - `schema:"2.0"`、`config.update_multi:true`、`header.title` 为 `plain_text` `${shortCode} · ${title}`、`header.template` 仅取 `blue/wathet/turquoise/orange/red/grey/green`，非法值回退 `grey`。
  - body：状态行 → `待拍板 n 项` 徽章（PAUSED/BUDGET_HALTED/PENDING_ACCEPT）→ `✓ n/m` → 运行行 → 明细（仓库，当前为空）→ 微语 → 池灯（最多 12 个，溢出 `+n`）→ 按钮 → 绝对时间底栏。
  - **按钮按 Card 2.0 官方形态**输出为 `tag:"button"` + `behaviors:[{type:"callback", value:{...payload, action}}]`；Card 2.0 已废弃 1.0 的 `action` 交互模块，因此没有使用 `actions` 包装元素（详见 §4 风险）。
  - **截断**：明细 → 微语 → 按钮 → 池灯 → 运行行 → 顶栏标题（最后兜底）；实际阈值留 1 KB 余量：`30*1024 - 1024 = 29696 bytes`（序列化 UTF-8）。顶栏只在仍超限时缩短标题，永不删除 header。
- **时间**：固定 `Asia/Shanghai`、`hourCycle:'h23'`，输出 `MM-DD HH:MM`；不可解析值截 32 字符。同一输入在 `TZ=UTC/Asia/Shanghai/America/New_York` 下一致。

### 1.2 `src/experience/feishu-cards.ts` — `FeishuCardChannel implements CardChannel`

- `sendCard(chatId, card)`：`im +messages-send --chat-id <chatId> --msg-type interactive --content <card JSON>`；解析 `message_id`（顶层或 `data/message/result` 包裹），返回 `{platformMessageId}`；任何异常吞掉返回 `{}`。
- `patchCard(messageId, card)`：`im messages patch --message-id <id> --data '{"content":"<card JSON 字符串>"}'`；成功 `{ok:true}`；失败 `{ok:false, permanent:<bool>}`，不抛。
- **永久失败**：`230011`（撤回）、`230013/230020/230021`、`2300xx + not found/withdrawn/撤回`，以及消息含 withdrawn/撤回/not found/not an interactive card/expired/edit limit/超限/时效等。
- **瞬时失败**：网络、5xx、429 等 → `permanent:false`，上游按 30s 节流/指数退避重发或重试。
- 可选 `botId`：若传入且 runner 支持 `withFeishuBot`，发送/更新固定到该机器人。
- 无新依赖；`CardChannel` 作为 `FeishuCardChannel` 的别名导出。

### 1.3 测试 `tests/experience/*.spec.ts`

- `projector.spec.ts`（36 例）：
  - 8 态逐条 + 优先级矩阵（CLOSED/BUDGET/PAUSED 覆盖、PENDING_ACCEPT vs WAITING_HUMAN、closed 清 waiting、superseded）。
  - 事件按时间排序（newest-first 输入也能正确折叠）。
  - `microReport` 最新/60 字截断/空白忽略；running ≤2、排序、executor 选择、32 字动作；done/total；池灯去重排序。
  - 9 态按钮 label/action/payload；IGNITING `contractVersion`、RUNNING `graphRevision`；preflight 无 `decision_id`。
  - Card JSON 2.0 结构、header 文案/颜色枚举、按钮 `behaviors`、固定时区时间。
  - 30KB：明细最先丢、微语次之、按钮最后；2000 按钮；100 池灯；超长标题；超长 poolId/executor/非法 updatedAt 对抗用例。
- `feishu-cards.spec.ts`（8 例）：发送命令与 chatId、嵌套 message id、失败吞掉、PATCH 双重 stringify、瞬时/永久分类、空 id、bot 固定、`permanentFailure` 边界。

## 2. 验证结果（真实命令）

```text
$ pnpm install --prefer-offline
Done in 832ms

$ pnpm typecheck
tsc --noEmit  → exit 0，无输出

$ pnpm vitest run tests/experience
Test Files  2 passed (2)
     Tests  44 passed (44)

$ TZ=UTC pnpm vitest run tests/experience
Test Files  2 passed (2)
     Tests  44 passed (44)

$ pnpm build
✔ Build complete（ESM + CJS，exit 0）
```

- 全量 `pnpm vitest run` 在本 worktree 有既存失败（52 个文件失败，示例：`skills/aiws-next-feishu/SKILL.md` 缺失导致 `tests/cards.spec.ts` 加载失败）。该失败与本改动无关；本次新增的 2 个测试文件全绿。
- `pnpm build` 不覆盖未被 `src/index.ts` 引用的新模块（本任务禁止改 `index.ts`），构建通过只证明未破坏既有构建。

## 3. PATCH 能力结论与降级策略

- 已核对本机 `lark-cli`：
  - `lark-cli im --help` 列出 `messages patch`；`lark-cli schema im.messages.patch` 明确：更新 interactive 卡片、bot/user 身份、消息 14 天内、`content` 为 JSON 字符串且 ≤30 KB、scope `im:message:update`。
  - `lark-cli im +messages-send --help` 支持 `--chat-id`、`--msg-type interactive`、`--content`。
- **结论：本机 lark-cli 支持卡片原地更新，因此 `patchCard` 直接走 `im messages patch`，不需要「不支持则每 30s 重发新卡」的降级。**
- 降级/重试策略：
  - 瞬时失败 → `{ok:false, permanent:false}`，由 Projector 节流/退避后重试同一 `message_id`。
  - 永久失败 → `{ok:false, permanent:true}`，由上游续建新卡（撤回/超时/非卡片/不存在）。
  - `sendCard` 失败 → `{}`，不抛；上游可据此决定是否重试。
- **Managed（企业）部署限制**：`Commands.lark` 在 managed 模式转发到 manager，而 `src/manager/protocol.ts` 的允许列表目前只放行既有读命令与 `+messages-reply` 等，不含 `+messages-send` / `messages patch`。因此 managed 模式下本通道会 `sendCard → {}`、`patchCard → {ok:false,permanent:false}`。修复需要改 `src/manager/**`（本任务禁止路径），已在遗留风险登记。

## 4. 图片与按钮形态说明

- 005 §12 写「按钮为 `actions` 元素」，但飞书官方 Card 2.0 文档（`lark-cli` 内嵌 `components/button.md`）明确：2.0 已废弃 1.0 的 `action` 交互模块，按钮直接放 `body.elements`，交互用 `behaviors:[{type:'callback',value}]`。
- 本实现选择 **可被平台接受的 2.0 形态**：按钮作为 `body.elements` 的 `button` 元素，`value` 同时携带 `action` 与 `payload`。若产品验收强制要求字面 `actions` 包装，需要再与平台/规格对齐。

## 5. 独立复核记录

- 复核子代理：`mm-deep`（只读，独立于实现过程）。
- 首轮发现并已修复：
  1. 无 contract 但 phase 已推进（可逆类自动点火空窗）被误判 PREPARING/IGNITING；已改为 phase 优先，并覆盖 `blocked` 有合同场景。
  2. PAUSED/BUDGET_HALTED/PENDING_ACCEPT 丢失 attention 徽章；已加独立徽章行。
  3. 30KB 上界对超长 poolId/executor/非法 updatedAt 不成立；已截断 + 追加降级变体 + 1 KB 余量。
  4. 更新时间随宿主时区漂移；已固定 `Asia/Shanghai`，测试用固定字面量并在 `TZ=UTC` 复跑。
  5. 迟到的 `precheck_failed` 劫持 RUNNING/PENDING_ACCEPT；已按 005 §3 矩阵限制为仅准备阶段生效。
  6. CLOSED 仍带 waiting、microReport 未 trim 等小问题。
  7. 测试假绿：颜色改由 `project()` 结果断言；补 contractVersion/badge/对抗 30KB/无 contract running 用例。
- 复核结论：**可提交**（P3 建议与 managed bridge 已知风险除外）。

## 6. 遗留风险 / 未完成项

1. **冻结契约字段缺口**：
   - `ProjectorInput` 无仓库来源，`CardModel.repos` 恒为 `[]`，顶栏只能是 `M-04 · 标题`，无法显示 `M-04 · aiws+dsh`。
   - `CardModel` 无合同摘要/`igniteAt`，IGNITING 主区无法显示「合同摘要 + 将于 HH:MM 发车」。
   - `CardModel` 无交付摘要，PENDING_ACCEPT 只能显示固定文案。
   - 事件窗口不携带 `attention_id / decision_id / artifact_hash / nonce`，按钮无法满足 005 §7 的完整载荷与去重；payload 按任务要求用 camelCase（`missionId/contractVersion/graphRevision`）。
2. **Managed 部署**：需单独 PR 扩展 manager bridge 允许列表（`src/manager/protocol.ts`、`src/manager/runtime.ts`），并校验 chat 归属与 bot；否则 enterprise 下卡片通道不可用且 `sendCard` 静默。
3. **未做真实飞书 E2E**：没有测试群，未实际发送/PATCH；平台侧 30KB 计数口径（含样式标签）、Card 2.0 客户端版本兼容、`i18n_elements:{}` 容忍度均未实测。
4. **按钮 payload 契约**：005 §7 为 snake_case 且要求 `nonce`，与本次任务要求的 `{missionId,...}` 不一致，待回调处理落地时一次性定稿。
5. **截断顺序扩展**：规格只定义「明细→微语→按钮」，为守住 30KB，实际在按钮之后追加丢弃池灯、运行行；仅极端输入触发。
6. **blocked 且无 contract** 仍判 PREPARING（合同持久化丢失才可能命中），按 005 v6「合同卡 30 秒内到达」的窗口取舍。
7. 全量测试套件在本 worktree 有既存失败（缺 packaged skills 文件等），未作为本次验收依据。
