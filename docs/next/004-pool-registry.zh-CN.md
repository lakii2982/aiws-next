# 004 · 额度池注册与预留规格（AIWS）v2

> 状态：草案 v2 · 2026-11-30 · 上游：[000](000-ai-workbench.zh-CN.md) §6 · R2 修订：防超卖公式、使命级多池原子预留、run 绑定、窗口结算
> **v7 宿主变更**：Pool Registry 实现为 dsh-superagent 插件内 TS 模块（存储用 DSH Store，权威文件协议不变）；Setup 探测与 watcher 同属插件。
> 范围：**整份属于 M3**（M2 零依赖，antigravity 砍单采纳）。池模型、绑定、采集、预留协议。

## 1. 数据模型

权威文件 `.workspace/pools/POOL-<n>.json`；运行预留 `.workspace/pools/reservations.jsonl`（事务式追加）。

```json
{"pool_id": "POOL-1", "provider": "kimi", "auth_ref": "ccswitch:profile-x",
 "windows": [{"kind": "5h", "started_at": "...", "resets_at": "...",
              "limit": null, "used": 0.42, "unit": "ratio|tokens|requests",
              "source": "probe|report|estimate", "confidence": 0.9, "sampled_at": "..."}],
 "concurrency_cap": 3}
```

executor 绑定：`{executor_id, pool_id, identity_fingerprint, bound_at}`——按**执行进程启动时**凭据指纹固定（000 §6.1）；切换只影响后续派单；在途 run 记启动时池。

## 2. 采集三通道

| 通道 | 触发 | 置信度 |
|---|---|---|
| probe | Setup 探测（启动/设置变更）+ watcher 定时 | 高（可用性与水位分开存：`probe_ok` 只证可用，不折算余额） |
| report | Assignment 终态 usage（单位随池：tokens/requests/时长；DSH Report 原生只有状态/摘要/时间/可选 checks——缺失即缺失，不虚构） | 中 |
| estimate | 编排层计数 | 低 |

合并：高置信覆盖低置信；同级取最新；陈旧 >2h 降档。`limit=null` 的池以相对水位 + resets_at 运作，UI 标"估算"。

## 3. ccswitch watcher

配置变更 → `pool.switched`（executor, old, new）→ planner inbox；探测失败 → setup problem；手动环境变量切换靠下次上报的 identity_fingerprint 漂移发现（记事件 + 重绑，误差入置信度）。

## 4. 原子预留协议（v2：防超卖）

```
reserve(request_id, mission_id, node_id, pool_id, slots, est_cost, ttl)
  单权威操作（pool 锁 + mission 预算锁，固定顺序）：
  1) 幂等：request_id 已存在 → 返回原 reservation
  2) cap 校验：occupied_slots + slots ≤ concurrency_cap      ← 不是 active < cap（R2 codex #7）
  3) 使命级：本使命所有池的活跃预留 + est_cost ≤ 使命软预算
  4) 记录 {reservation_id, request_id, mission, node, pool, slots, est_cost, state: reserved}
bind_run(reservation_id, run_ref)   # 启动前写入；此后 TTL 不再回收
settle(reservation_id, run_id, actual, window_ref)  # 差额释放；记账归窗口
release(reservation_id, reason)     # 取消/被过滤/启动失败
```

- **预留状态机**（R3 codex 回归6）：`reserved → bound(run_ref 稳定可查) → launched → settled`；每步合法前态固定——bind 前断电 = TTL 回收 reserved；**bind 成功未启动 = 保留**，走"停止确认 → release"，不因 TTL 释放；启动成功但回执丢失 = bind 记录可查可续。
- **使命级原子记账**：授权派发/换代时按 `已耗 + 在途承诺 + 本次申请` 扣各硬维度并校验池槽（固定先使命锁后池锁）；同一笔记录同时扣，防"最后一次 attempt 双花"。
- **使命级多池原子**：同一使命的"最后的 attempt/预算"不能在两个池各预留一次（单操作校验，R2 codex #7 双花例）。
- **启动前身份复核**：绑定后若凭据身份已切换 → 先成功换订到新池再启动，或失败回退，不带着旧预留起跑。
- **TTL 只回收 `reserved`（未启动）**；`bound` 的预留即使进程卡死也走"停止确认 → release"，不因 TTL 释放仍工作的槽位。
- **跨窗口结算**：`settle` 按 run 的 `window_ref` 记入原窗口；迟到结算冲减原窗口，不回滚新窗口。
- 去重：reservation_id / run_id 双键；重投返回原回执。

## 5. 阈值与调度

| 状态 | 判定 | 行为 |
|---|---|---|
| 充裕 | headroom > soft(30%) | 正常 |
| 紧张 | hard(10%) < headroom ≤ soft | 降权重、关探索、并发减半 |
| 枯竭 | ≤ hard 或 limit 未知且 used > 85% | 停该池派单 + `quota_snapshot` + planner 改道/排队/降级 |
| 不可知 | 全通道失败 | L2 上报，不假装知道 |

硬预算只用可计量维度（attempt/墙钟/可归因 tokens，与 003 §7 一致）。

## 6. 测试清单

1. 超卖：occupied+slots 边界（2+2>3 拒、2+1=3 过）；并发 reserve 序列化。
2. 使命级双花：最后 attempt 同时向两池预留 → 一成一败。
3. 身份切换：bind 后凭据换 → 换订或拒启动；在途 run 记旧池。
4. TTL：未启动回收；已启动不回收，须停止确认。
5. 结算：跨窗口迟到冲减原窗口；幂等重投。
