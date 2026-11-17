# 本地验证矩阵

2026-11-17；Mac arm64；Node v26.5.0。Harness基础版本来自子房commit `871d389f039af71671362198f872a272817a3d96`；实际代码hash及执行时间见 smoke.json。本次仅新增评测包，未修改引擎、门禁或启动器。

| 项目 | 状态 | 证据／边界 |
| --- | --- | --- |
| 5用例完整性与可算标准答案 | 通过 | 容量7项结果复算、简报标准示例长度、manifest与文件齐全 |
| 真实Harness角色历史/系统策略/流式 | 通过 | 注入假provider，不是模型质量 |
| 真实Harness流中取消 | 通过 | 合成未完成流；取消后拒绝继续 |
| 任务模式门禁 | 通过 | provider和engine调用均为0 |
| Runtime重复发送/切换会话/重读状态 | 通过 | 临时状态，假provider，回复只落原会话 |
| ChatGPT 5题质量 | 未运行 | 无输出，无分数 |
| Codex 5题质量 | 未运行 | 无输出，无分数 |
| 子房5题真实模型质量 | 未运行 | 无外网模型、真实Key，无分数 |
| 真实目录归档执行 | 不支持/未运行 | 子房任务门禁保持关闭，仅有文本规划题 |
| DOCX修订/Word保真 | 不支持/未运行 | 只有合成文本预检题，没有宣称文件交付 |

命令（从项目根目录）：

```sh
/usr/bin/caffeinate -d /opt/homebrew/bin/node benchmarks/office-replay/smoke.cjs
```

结果：5/5 smoke通过；`quality_scores=null`。假provider不是任何真实模型；quality-runs.csv 的15行原始记录均为not_run，得分留空。未发模型请求、未读取个人材料、未寻找或使用凭据。

临时常亮：命令使用caffeinate作用域保护。命令完成后 `pmset -g assertions` 显示 PreventUserIdleDisplaySleep=0，且无本次caffeinate持有者；未改永久电源设置。
