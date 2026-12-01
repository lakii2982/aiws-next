# 本机发布与旧任务图迁移

AIWS NEXT 的任务图由 AIWS Core 保存。升级时先验证已打包的插件和指定 Core 提交，再迁移旧图。准备包、读取旧图和打开会话都不会发起派工。

## 准备与检查

维护者需要已安装的 AIWS Core 启动器、目标工作区、现有 DSH 配置，以及源仓的 Node.js 和 pnpm 环境。使用精确的 Core 提交 SHA 和已确认迁移的任务编号。在正式环境切换前，先在独立副本验证 Core、包和对应工作的完整读回。副本应使用本地数据，并将绝对工作路径重定位到副本自己的任务目录。

```sh
pnpm build
pnpm pack --pack-destination "$archive_dir"
```

设置 `workspace`、`launcher`、`profile_dir`、`core_sha`、`archive` 和 `jid`。把 `.tgz` 保存在非临时目录，以便重试或回滚时指向同一包。发布工具使用现有启动器旁的 Python 环境。

```sh
release() {
  "$(dirname "$launcher")/engine/.venv/bin/python" ops/local-release.py "$1" \
    --workspace "$workspace" --launcher "$launcher" --profile-dir "$profile_dir" \
    --core-sha "$core_sha" --archive "$archive" --job "$jid"
}

release stage
release verify-plugin
```

保存 `stage` 输出的 `plugin` 绝对路径为 `staged_plugin`。发布包以内容摘要存放在目标配置下，Core 以提交号存放在启动器的发布目录。暂存只为该插件安装生产依赖，并验证包内迁移命令可运行。

`verify-plugin` 使用已暂存的 Core 和插件，在全新临时目录中以虚构项目触发 Core 的 16 KiB 简报压缩。它检查首次接单、同一会话重试得到同一任务、重开后恢复绑定、没有旧图时的读取结果，以及任务记录和绑定的字节内容。该命令可以在 Core 指针切换前运行。`activate-plugin` 会再次运行这项验收，验收失败时保留现有插件链接。

## 切换与读回

确认选中的旧任务没有在途执行，且该配置已经打开的旧工作主控会话停止修改图。Core 指针切换时若仍有客户端调用，工具会返回忙。等当前调用结束再重试。切换只写当前工作区的版本指针，其他工作区通过原指针继续运行。

```sh
release activate-core

migrate() {
  node "$staged_plugin/lib/work-graph-migration.js" \
    --workspace "$workspace" --launcher "$launcher" --job "$jid" "$@"
}

migrate --check
```

`--check` 输出待迁移任务、已经存在于 Core 的任务、节点数和执行尝试数。`pending` 有任务时，执行 `migrate --apply` 再运行 `migrate --check`。`missingLegacy` 显示 Core 中存在但没有旧图的任务，可直接执行 `release activate-plugin`。`--apply` 按 Core 的任务修订号写入，并逐项比对完整图的读回结果。旧账本留在 `.workspace/local-work/graphs.json`，已写入 Core 的任务可以安全重试。遇到他人活跃的租约，应等该任务的持有人结束操作。已有授权令牌也可通过仅当前用户可读的 JSON 文件传入 `--lease-file`，文件内容为任务编号到令牌的映射。

```sh
release activate-plugin
```

用稳定启动器确认选择的任务、节点、尝试和修订号，再在 DSH 验收该任务会话。插件切换只修改 `aiws-next` 的安装链接和依赖记录。已经运行的 DSH 进程可能仍持有旧模块，在桌面端当前会话安全结束后，按正常流程重新加载运行环境。发布脚本不关闭 DSH 或 Agent Bridge 进程。

```sh
"$launcher" --workspace "$workspace" call get_orchestration --params "{\"jid\":\"$jid\"}"
```

## 回滚

如果插件已切换，先还原该配置的插件链接和依赖记录。如果 Core 已切换，再还原该工作区的 Core 指针。原来的安装目标需要一直保留到验收完成。两个命令都核对当前指针，遇到更新后的配置或其他版本会提示复核。

```sh
release rollback-plugin
release rollback-core
```

回滚保留已写入 Core 的新增图字段和历史检查点。再次使用新版时先复查该任务已有编排，随后恢复新版插件。若期间有新版本的任务进展，优先读回 Core 的当前图。
