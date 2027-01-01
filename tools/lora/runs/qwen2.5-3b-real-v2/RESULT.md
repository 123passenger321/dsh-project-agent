# Qwen2.5-3B-Instruct LoRA 真实候选集 · 5 折交叉验证与语义复评（qwen2.5-3b-real-v2）

> 对同一批 60 条已确认真实候选问答做「语义评分 + 5 折分层交叉验证」，检查 v1 的 strict 指标与微调收益是否可信。结论：微调显著改善来源冲突订正与待确认流程，但事实题完整度相对基座没有净提升，置信度仍不足以可靠弃答。**5 折 OOF 仍是同一批 60 条数据上的交叉验证，没有独立外部测试集。**

## 数据与折

- 来源：`tools/lora/data/real-candidate-anti-hallucination.jsonl`（60 条，`confirmed:true`，3 类各 20 条），sha256 `6971b9c3dad1916f12e2e7917438fba721b122651baa1fff37fa9360a8643215`
- 5 折划分：`node tools/lora/make-cv-folds.mjs --input tools/lora/data/real-candidate-anti-hallucination.jsonl --out-dir tools/lora/runs/qwen2.5-3b-real-v2/folds --folds 5 --seed 42`（按类别分层、类别间轮换起始折）；每折 train 48 / eval 12，类别均为 train 16/16/16、eval 4/4/4；`folds/manifest.json` 记录每折 evalIds 与源 sha。
- 基座预测：`predict.py --max-new-tokens 192`，60 条全量，保存为 `predictions-base.jsonl`。
- OOF 预测：每折用 `train_qlora.py` 的最终配方训练并 `--predict-output ... --predict-max-new-tokens 128` 直接预测该折 eval；5 折合并为 `predictions-oof.jsonl`（60 条，每条只被未见过它的模型预测一次）。
- 代币预算差异：v1 微调预测 96 token，基座全量 192 token，OOF 微调 128 token；基座预算更长，对基座偏宽松。

## 评估口径

- **strict**：`predict.py` 原有的 `correct`，要求命中 `expected_keywords`（含协议词），且受口语/同义表达影响。
- **semantic**：`score_semantic.mjs` + `data/real-semantic-rubric.json`。FACT 去掉协议词后查内容（f16 只要参数数字、f18 要列出 6 个二级小节名）；CONFLICT 查事实词 + 订正动作（应改为/应为/改成等）；PENDING 要求确认标记 + 问句/请求 + 该条参考回答中的具体范围关键词。
- **校准**：`confidence = exp(平均生成 token logprob)`；按 10 桶计算 semantic ECE 与 Brier，并给出 50/75/90/100% 覆盖率的选择性准确率。

## 训练配方试点（v1 的 12 条 eval）

| 配方 | strict | semantic | 事实 | 冲突 | 待确认 | semantic ECE | 75% 覆盖率选择性 |
|---|---|---|---|---|---|---|---|
| v1：r8/α16，3 epoch | 7/12 | 9/12 | 2/3 | 6/6 | 1/3 | 0.2364 | 88.89% |
| B：r8/α16，6 epoch | 10/12 | 9/12 | 3/3 | 5/6 | 1/3 | 0.1626 | 88.89% |
| C：r16/α32，6 epoch | 11/12 | 9/12 | 2/3 | 6/6 | 1/3 | 0.1518 | 88.89% |
| D：r8/α16，10 epoch | 10/12 | **10/12** | 3/3 | 6/6 | 1/3 | **0.1245** | **100%** |

其余超参固定：`--max-seq-len 256 --batch-size 1 --grad-accum 4 --learning-rate 2e-4 --seed 42 --predict-max-new-tokens 128`，4-bit QLoRA，Qwen2.5-3B-Instruct。最终选 D（r8/α16，10 epoch）做 5 折 CV；**配方是在这 12 条上挑的，存在选择偏差**，下面的 5 折 OOF 才是更完整的评估。

## 5 折 OOF 结果（60 条）

| 指标 | 基座（60 条） | 5 折 OOF |
|---|---|---|
| strict 总体 | 0/60（0%） | 50/60（83.3%） |
| semantic 总体 | 18/60（30.0%） | **45/60（75.0%）** |

分类别（semantic，括号内为 strict）：

| 类别 | 基座 semantic（strict） | OOF semantic（strict） |
|---|---|---|
| 有证据（fact_evidence） | 12/20（0/20） | 12/20（12/20） |
| 来源冲突（source_conflict） | 6/20（0/20） | **18/20**（18/20） |
| 待确认（pending_confirm） | 0/20（0/20） | **15/20**（20/20） |

逐折 semantic / strict：

| 折 | semantic | strict | 事实 / 冲突 / 待确认（semantic） |
|---|---|---|---|
| fold-1 | 10/12 | 11/12 | 3 / 4 / 3 |
| fold-2 | 7/12 | 9/12 | 3 / 2 / 2 |
| fold-3 | 9/12 | 10/12 | 2 / 4 / 3 |
| fold-4 | 8/12 | 9/12 | 1 / 4 / 3 |
| fold-5 | 11/12 | 11/12 | 3 / 4 / 4 |

每折总耗时 309.9–344.6 s（含加载、10 epoch 训练、12 条预测），训练日志见 `folds/fold-*/training_meta.json` / `train_metrics.json`；10 epoch 下训练 loss 约 0.41，eval loss 1.62–2.73（高于 v1 的 1.01），存在过拟合迹象；折间 semantic 58.3%–91.7% 波动明显，说明单次 12 条 eval 不足以稳定选型。

严格 vs 语义：OOF strict 83.3% 比 semantic 75.0% 高 8.3 个百分点，差别集中在待确认类（strict 20/20，semantic 15/20）——strict 只奖励协议格式，不检查是否问到具体范围。

## 校准与选择性

| 指标（semantic） | 基座 | OOF |
|---|---|---|
| ECE（10 桶） | 0.4216 | **0.1768** |
| Brier | 0.3707 | **0.2187** |
| 平均置信度 | 0.7216 | 0.8984 |
| 覆盖率 50% 选择性准确率 | 43.33% | 76.67% |
| 覆盖率 75% 选择性准确率 | 35.56% | 75.56% |
| 覆盖率 90% 选择性准确率 | 31.48% | 75.93% |
| 覆盖率 100% | 30.0% | 75.0% |

OOF 的 75% 覆盖率阈值 0.7869，选择性准确率 75.56%，只比不筛选的 75.0% 高 0.56 个百分点；按 50% 覆盖率筛选也只到 76.67%。ECE/Brier 比基座好，但平均置信度 0.8984 仍高于实际语义准确率 0.75，置信度**没有**成为可靠的弃答信号（例如答错的 real-f04 置信度 0.9931、real-f12 0.9952，都很高）。

## 失败分析

OOF semantic 失败的 15 条：

- **事实 8 条**：f04 把 `@local/dsh-anti-hallucination` 写成 `@local/dsh-anti-h hallucination`；f05 漏掉字段名 `factTemperature`；f12 把 eval_loss 2.1775 四舍五入成 2.178；f13 写了“训练 2 轮、最大序列长度 256、耗时 50.17 秒”，数值正确但缺少 rubric 要求的字面词 `2 个 epoch`/`maxSeqLen 256`；f14 给出 threshold/coverage/selectiveAccuracy 但未写出 `75%`/`33.3%` 这两个字面值；f15 写了 `25%` 而未写 `1/4`；f19 路径顺序写错（`plugin/xiaotie` 而非 `xiaotie/plugin`，且漏了 `promptbridge/dsh-plugin`）；f20 列出 13+6+3 个测试但没汇总成 `22 个`。
  - 其中 f04/f05/f19 是真实生成错误；f13/f14/f15 是语义等价但关键词字面不匹配，说明 semantic rubric 仍偏字面，事实完整度实际可能略高于 12/20，但**相对基座 12/20 没有净提升**（基座对 f01/f05 通过，OOF 对 f01 通过、f05 失败，其余失败集合基本重合）。
- **冲突 2 条**：c01 只复述了“回退已移除”，缺少“旧笔记有误、应改为纯直连”的订正动作；c19 说“仅注册 evidence_audit”但缺少字面 `1 个`（语义上正确，属于 rubric 字面限制）。
- **待确认 5 条**：p01/p04/p05/p06/p08 都是 `scope` 未命中参考范围关键词。模型仍能在 20/20 上输出“待确认…请确认…”，但部分输出编造了范围（如 p08 说改 `generate-task.json`、p01 问“哪些会话”），或根本没提出具体范围（p05）。另外 15/20 通过并不等于“已可靠学会提问范围”：训练/评测问题本身不含仓库证据，参考回答里的具体目录/配置名无法从问题推出，rubric 用参考词匹配偏严。
- 来源冲突 strict 与 semantic 都是 18/20；基座在语义上常能指出“旧说法不准确”但很少完成订正动作，因此 conflict 语义从 6/20 提到 18/20 是本次微调最扎实的收益；pending 的 strict 20/20 只是格式收益，语义 15/20 才反映范围提问仍不稳定。

## 局限（如实）

- 60 条全部来自同一工作区，5 折 OOF 只是同一批数据上的交叉验证，**不是独立外部测试集**；仍然是小样本（60 条，每折 12 条），没有多 seed 方差或第二模型验证。
- 只训练/评估本地 Qwen2.5-3B-Instruct 4-bit；DSH 云端 `deepseek-account` 模型无法被本地 LoRA 修改，adapter 也未接入 DSH 推理链路。
- semantic rubric 是启发式规则：事实类仍按关键词字面匹配，待确认类要求参考回答里的具体范围词；会有假阴性/假阳性（v1 的 c04/c08 宽松订正正则也曾放过“需核实”类说法）。
- 置信度只在 60 条上按 10 桶评估，ECE/Brier 波动大；阈值不能可靠区分对错，不能据此宣称“已解决幻觉”。
- 基座与微调的生成 token 预算不完全相同（192 vs 128；v1 96），评测时对基座更宽松；结论应在此前提下理解。
- `out/checkpoints/`、`out/adapter/` 与每折 adapter 不入库（见 `.gitignore`）；`E:\lora-tmp` 临时模型/venv/训练输出在完成后清理。

## 复现产物

- `folds/manifest.json`、`folds/fold-1..5/{train,eval}.jsonl`：5 折数据
- `predictions-base.jsonl` / `eval-base-semantic.json` / `scored-base.jsonl`：基座 60 条预测与语义评分
- `predictions-oof.jsonl` / `eval-oof-semantic.json` / `scored-oof.jsonl`：5 折 OOF 预测与语义评分
- `folds/fold-1..5/{predictions.jsonl,eval_semantic.json,scored.jsonl,training_meta.json,train_metrics.json}`：逐折结果
- `tools/lora/runs/qwen2.5-3b-real-v1/eval_semantic.json`、`eval_semantic-base.json`：v1 12 条的语义复评用于对照
- `pilot-summary.json`：v1/B/C/D 配方在 v1 12 条 eval 上的语义复评摘要

## 最终全量 adapter

- 用 D 配方（r8/α16，10 epoch）在全部 60 条上训练：`tools/lora/train_qlora.py ... --train tools/lora/data/real-candidate-anti-hallucination.jsonl --output tools/lora/runs/qwen2.5-3b-real-v2/out`
- 实测：`elapsedSeconds=401.14`，`train_loss=0.3774`；产物 `out/adapter/`（本地保留、gitignore 不入库）及 `out/training_meta.json` / `out/train_metrics.json`。该 adapter 的训练集包含全部 60 条，**不用于上面的 OOF 指标**；OOF 指标来自 5 个各用 48 条训练的折。
