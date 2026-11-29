# 生成草稿的分词编译与预算内段落切换

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

manifest 的字节偏移以 UTF-8 计算。ack 绑定草稿、词表和 endByte；used 表示已结 token 数。reserve 是输出所需 token 的最小剩余额度。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。

## 分词编译

`lib/tokenizer.mjs` 在 UTF-8 字节切片上做确定性 BPE：

- 合并规则按词表顺序（`before` 越靠前 rank 越小）优先应用。
- 已知初始符号按最长匹配；没有覆盖的代码点回退到逐字节符号。
- 控制标记优先于普通符号，整段识别，且永不参与合并。
- `literal "<END>" requires escape` 声明的文本只有在显式登记为字面副本时
  才不当成控制标记；跨分片拼出的 `<` + `END>` 仍合成一个控制段。
- `holdTail` 冻结触及末尾符号的合并：末尾 token 仍可能被后续输入延长，
  不能按已固定计费。

`lib/vocab.mjs` 把声明与 `records.vocab` 合成可执行词表，并报告：

- `control-prefix-overlap`：控制标记互为前缀。
- `merge-builds-control`：合并结果包含控制标记，普通数据可能被解释成标记。
- `control-symbol-overlap`：初始符号与控制标记互相包含。
- `control-identity-changes`：同一文本在跨版本间改变身份。
- `merge-priority-mismatch` / `control-set-mismatch`：声明与词表不一致。

每个版本还会列出 `continuableTexts`：在分片末尾仍可能被后续输入延长的文本。

## 一致边界与预算截断

`lib/boundary.mjs`：

- `findConsistentBoundary` 找出同时满足以下条件的字节位置：旧版已结分词边界、
  新旧前缀分词一致、整份草稿新版分词也在此断开（不会被后续输入延长）。
- `cutForBudget` 只在允许暴露的位置截断，并拒绝：
  切断 UTF-8 字符、切开 token、切开控制/字面标记、
  把普通数据尾部留成控制标记前缀（流式时 `guardTail` 连文末也检查）、
  进入 `boundary ... inside "..."` 或硬词界声明的受保护串内部、
  丢弃已确认文本或超出 token 总额。

## 换表计划

`lib/plan.mjs` 的 `planSwitch` 给出：

- `confirmed`：已确认文本与已结 token 数（`settled` 只按旧账）。
- `consistent`：可继续的一致边界与随边界前移而保留的 token。
- `retokenize`：必须重分词的字节区间、跨确认末尾的 token、会退役的已结 token。
- `billing`：`settledUsed` 不因新版 token 更少而回退；`newConfirmedCount` 与
  `estimatedUsed` 只是估算，差额不是退款。
- `budget`：在 `maxTokens - reserve` 内的截断结果与每个候选位置的拒绝证据。

示例夹具的结论：已结边界在字节 9（旧表冻结分词 `al|pha`，6 个 token）；
新版把 `alpha`+`beta` 合成 `alphabeta` 并跨过 9，因此可继续的一致边界回退到 4，
区间 [4,9) 需要重分词，已结 6 保留，新版估算 5 仅作参考。

## 继续生成

`lib/continue.mjs` 的 `continueDraft` 办理一次本地续写：

- 对追加后的完整缓冲重新找一致边界，追加字节与已结 token 合并时回退边界，
  不把已付费字符再计一次。
- 流式（默认）冻结末尾合并；`streaming: false` 视为定稿。
- 只在追加段 token 边界或 `canCutAfter` 声明处截断；控制段要么完整保留、
  要么整体拒绝。
- 计费：`settledUsed` 不变，只有起点在旧确认末尾之后的 token 计入
  `appendedSettledTokens`；跨边界合并在 `mergeCrossesSettled` 标记。

## 命令行

```sh
node draft.mjs                                   # 计划摘要
node draft.mjs --json                            # 全量计划
node draft.mjs --from v1 --to v2 --draft D1
node draft.mjs --cut 13                          # 核对某暴露位置
node draft.mjs --append 'beta'                   # 流式继续生成
node draft.mjs --append '<END>' --literal        # 追加字面标记
node draft.mjs --append 'beta' --final           # 定稿追加
node draft.mjs other-fixtures/                   # 另一份同格式资料
```
