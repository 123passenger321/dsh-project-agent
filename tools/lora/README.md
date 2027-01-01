# tools/lora · 防幻觉 LoRA 演示与选择性评测工具链

配套 `anti-hallucination` 的 Phase 3：把“事实类任务降低温度 / 证据信号闸门”再往前一步，提供可复现的本地 LoRA 微调与基于真实 logprobs 的弃答评测。

## 文件

| 文件 | 作用 |
|---|---|
| `export-dataset.mjs` | 把问答 JSONL 导出为 `train.jsonl` / `eval.jsonl` + `manifest.json`（零依赖；默认只收 `confirmed:true`） |
| `train_qlora.py` | LoRA/QLoRA 训练（`--dry-run` 只校验数据；正式训练需 torch/transformers/peft/datasets/accelerate，4-bit 需 bitsandbytes）；加 `--predict-output` 可在训练结束后直接生成预测，省去重新加载模型 |
| `predict.py` | 用基座或 LoRA adapter 生成回答，并用真实 token logprob 计算置信度，输出 `predictions.jsonl`；除 `confidence`/`avg_logprob` 外还输出 `min_logprob`、`avg_entropy`、`low_conf_ratio`（`--low-conf-threshold` 默认 -1.5） |
| `score_semantic.mjs` | 语义评分（零依赖）：把协议格式与语义完成分开，输出 strict/semantic 准确率、分类别、校准 ECE/Brier 与不同覆盖率下的选择性指标 |
| `make-cv-folds.mjs` | 按类别分层生成 K 折 train/eval（零依赖），写 `manifest.json`，避免单次 12 条 eval 的波动 |
| `eval_selective.mjs` | 按置信度阈值计算覆盖率、选择性准确率、弃答率，并给出满足最低覆盖率的阈值（零依赖） |
| `data/real-semantic-rubric.json` | 语义评分规则：协议词剥离、事实完整性覆盖、订正动作正则、待确认类 marker/问句/具体范围关键词 |
| `data/demo-anti-hallucination.jsonl` | 20 条合成演示数据（明确标注 `demo:true, confirmed:false`），覆盖有证据作答、未验证、来源冲突、待确认四类行为 |
| `build-real-candidate.mjs` | 从仓库真实文件生成并校验 60 条候选问答（3 类各 20 条；全部 `confirmed:true`） |
| `data/real-candidate-anti-hallucination.*` | 已人工确认的真实候选集（60 条）：JSONL、回看用 REVIEW.html/MD、manifest |
| `test/lora-tools.test.mjs` | JS 工具与数据结构的单元测试 |

## 流程

### 1. 准备数据

正式使用请把工作区里人工确认过的问答整理成 JSONL，每条 `confirmed: true`。支持三种结构：

- `{"messages":[{"role":"user","content":"..."},{"role":"assistant","content":"..."}], "confirmed": true}`
- `{"question":"...", "answer":"...", "confirmed": true}`
- `{"prompt":"...", "response":"...", "confirmed": true}`

可选 `expected_keywords: ["..."]` 作为 `predict.py` 的判定rubric（缺省用与参考答案的规范化完全匹配）。未确认数据默认被跳过；只有显式加 `--allow-unconfirmed` 才会收进演示集，并在 `manifest.json` 标记 `demoOnly: true`。

```powershell
node tools/lora/export-dataset.mjs --input tools/lora/data/demo-anti-hallucination.jsonl --out-dir <run-dir>/data --allow-unconfirmed --eval-ratio 0.2 --seed 42
```

### 1.5 真实候选集（已人工确认）

- **人工抽检页（回看用）**：`data/real-candidate-anti-hallucination.REVIEW.html` —— 60 条卡片，可分类筛选、直接点「编辑」临时修改并复制反馈；无外部依赖，直接打开即可。
- `data/real-candidate-anti-hallucination.jsonl`：机器格式（训练脚本用）；60 条，3 类各 20 条（有证据作答 / 来源冲突 / 待确认），全部 `confirmed:true`（用户已人工确认）。
- `data/real-candidate-anti-hallucination.REVIEW.md`：纯文本备份版（与 HTML 内容一致）。
- 问题口径：来源冲突类以当前仓库文件为准，直接指出旧说法有误并给出订正；早期没有真实“缺证据”案例，因此不再硬凑 20 条无证据题。
- `data/real-candidate-anti-hallucination.manifest.json`：统计、校验状态与基线提交。
- `build-real-candidate.mjs`：生成并校验候选集（同时输出 HTML / Markdown / JSONL / 清单）；有证据与来源冲突类共 40 条逐条对照仓库文件校验，仓库事实变化后重跑会明确报错。
- 流程：用户已确认 60 条 → 用 `export-dataset.mjs` 导出 train/eval（不加 `--allow-unconfirmed`）→ 本地 QLoRA 重训与选择性评测。


### 2. 环境与训练

训练环境建议放在仓库外独立 venv。Qwen2.5-3B-Instruct 权重约 6GB；8GB 显存建议 4-bit QLoRA，否则需要更大显存或 CPU（很慢）。

```powershell
uv venv <venv> --python 3.13
uv pip install --python <venv>/Scripts/python.exe --find-links <cu128-wheel-index> torch==2.9.1+cu128
uv pip install --python <venv>/Scripts/python.exe transformers peft datasets accelerate bitsandbytes safetensors
```

先校验数据（不导入重型库）：

```powershell
<venv>/Scripts/python.exe tools/lora/train_qlora.py --model <model-dir> --train <run-dir>/data/train.jsonl --eval <run-dir>/data/eval.jsonl --output <run-dir>/out --dry-run
```

正式训练：

```powershell
<venv>/Scripts/python.exe tools/lora/train_qlora.py --model <model-dir> --train <run-dir>/data/train.jsonl --eval <run-dir>/data/eval.jsonl --output <run-dir>/out --epochs 3 --max-seq-len 256 --lora-r 8 --lora-alpha 16 --grad-accum 4
```

产物：`out/adapter/`（LoRA adapter 与 tokenizer）、`out/training_meta.json`、`out/train_metrics.json`。

训练结束同进程预测（不再重复加载 4-bit 基座）：

```powershell
<venv>/Scripts/python.exe tools/lora/train_qlora.py --model <model-dir> --train <run-dir>/data/train.jsonl --eval <run-dir>/data/eval.jsonl --output <run-dir>/out --epochs 10 --max-seq-len 256 --lora-r 8 --lora-alpha 16 --grad-accum 4 --predict-output <run-dir>/predictions.jsonl --predict-max-new-tokens 128
```

### 3. 生成与选择性评测

```powershell
<venv>/Scripts/python.exe tools/lora/predict.py --model <model-dir> --adapter <run-dir>/out/adapter --eval <run-dir>/data/eval.jsonl --output <run-dir>/predictions.jsonl
node tools/lora/eval_selective.mjs --predictions <run-dir>/predictions.jsonl --min-coverage 0.75 --json
```

`predict.py` 的 `confidence = exp(平均生成 token logprob)`，来自本地模型的真实输出分布；`eval_selective.mjs` 支持阈值扫描（`--threshold` 指定阈值，或 `--min-coverage` 自动选满足覆盖率的最严阈值）。

严格关键词分与语义分分开评（需要 `--source` 提供 `expected_keywords` 所在的原始候选集）：

```powershell
node tools/lora/score_semantic.mjs \
  --predictions <run-dir>/predictions.jsonl \
  --eval <run-dir>/data/eval.jsonl \
  --source tools/lora/data/real-candidate-anti-hallucination.jsonl \
  --out <run-dir>/eval_semantic.json --scored-out <run-dir>/scored.jsonl
```

语义规则：FACT 默认检查 `expected_keywords` 去掉协议词后的内容；f16 只要求参数数字、f18 要求列出 6 个二级小节；CONFLICT 要求命中订正动作；PENDING 要求确认标记 + 问句/请求 + 该条的具体范围关键词。校准按置信度 10 桶计算 ECE/Brier，选择性指标给出 50/75/90/100% 覆盖率。

### 4. 5 折交叉验证

```powershell
node tools/lora/make-cv-folds.mjs --input tools/lora/data/real-candidate-anti-hallucination.jsonl --out-dir <run-dir>/folds --folds 5 --seed 42
# 对每折：用 fold-i/train.jsonl 训练（--predict-output 预测该折 eval），把 predictions.jsonl 写回 fold-i/
# 合并 5 折预测为 OOF 60 条后，再对完整候选集运行 score_semantic.mjs
```

`runs/qwen2.5-3b-real-v2/RESULT.md` 记录了 5 折 OOF 结果与失败案例分析；`folds/manifest.json` 记录每折 evalIds/trainIds 与源文件 sha256。

## 边界

- **演示数据不是用户确认数据**：`data/demo-anti-hallucination.jsonl` 是合成示例，只用于验证工具链能跑通；正式训练前请替换为工作区人工确认问答并去掉 `--allow-unconfirmed`。
- **不能改 DSH 云端模型**：LoRA 只作用于本地开放权重模型（如本机下载的 Qwen2.5-3B-Instruct）；DSH 的 `deepseek-account` 云端权重无法用本地 LoRA 修改。
- **adapter 不会自动接入 DSH**：训练出的 adapter 是独立产物，需要自行用本地推理服务加载；DSH 内置 provider 当前不返回 logprobs，所以本目录的 logprobs 阈值只在本地 `predict.py` 中实际可用。
- **小样本不代表真实效果**：演示集只有 20 条合成数据；真实候选集已确认 60 条，5 折 OOF 仍是在同一批 60 条数据上的交叉验证，没有独立外部测试集。严格关键词 rubric 会把语义正确但格式不符的回答判错，语义 rubric 仍是启发式规则。`runs/qwen2.5-3b-real-v1/RESULT.md` 与 `runs/qwen2.5-3b-real-v2/RESULT.md` 有逐条说明，不能据此宣称通用防幻觉能力提升。
- `agent/request` 温度控制属于插件侧（见 `plugins/anti-hallucination`），与本目录 LoRA 互为补充，不依赖训练。

## 示例运行

- `runs/qwen2.5-3b-demo/`：Qwen2.5-3B-Instruct 4-bit QLoRA 真机演示（16 train / 4 eval 合成演示数据）的实测记录、预测与选择性评测结果，详见 [`runs/qwen2.5-3b-demo/RESULT.md`](runs/qwen2.5-3b-demo/RESULT.md)。adapter 权重不入库（见该目录 `.gitignore`）。
- `runs/qwen2.5-3b-real-v1/`：已确认 60 条真实候选集（48 train / 12 eval）的 QLoRA 训练、基座 vs 微调对比与逐条分析，详见 [`runs/qwen2.5-3b-real-v1/RESULT.md`](runs/qwen2.5-3b-real-v1/RESULT.md)。adapter 权重不入库。
- `runs/qwen2.5-3b-real-v2/`：同一 60 条数据的 5 折分层交叉验证（OOF 60 条）、strict vs semantic 对照、校准与选择性指标、训练配方试点与失败分析，详见 [`runs/qwen2.5-3b-real-v2/RESULT.md`](runs/qwen2.5-3b-real-v2/RESULT.md)。adapter 权重不入库。
