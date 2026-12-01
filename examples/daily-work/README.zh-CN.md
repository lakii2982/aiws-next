# 日常复杂工作隔离样本

本目录只包含 S1、S2 的虚构材料和验收程序。它不会发送消息、写入 AI Workspace，也不读取目录外的业务资料。

输入固定在 `inputs/`。执行者应将当前版本的 `行动清单.xlsx` 与 `事项简报.docx` 写入自己的受控产物位置。验收入口如下：

```sh
node examples/daily-work/verify-sample.mjs \
  --actions /path/to/行动清单.xlsx \
  --brief /path/to/事项简报.docx \
  --expect accept
```

`accept` 验收行动表、待确认事项、来源与一页简报的必要事实。它不比对整份文件的黄金哈希，因此可检查任意代理产生的版本。加入 `--expect reject` 时，必须发现纪要 A 第 3 段的设备清册遗漏。输出是机器可读的 JSON，包含输入哈希和被检查的文件哈希。

在具备受控 LibreOffice 的验收环境中追加 `--render`，并通过 `AIWS_OFFICE_BIN` 指定该环境的可执行文件。验收会把一页简报导出为 PDF，检查页数为一。

`build-sample.mjs` 仅用于生成演示所需的正确稿和故意漏项稿。它不属于产品运行路径。
