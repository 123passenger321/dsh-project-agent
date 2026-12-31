# Qwen2.5-3B-Instruct LoRA 演示运行记录

> 这是 `tools/lora/` 工具链在本机的一次真实运行，用于验证“数据导出 → QLoRA 训练 → 真实 logprobs 置信度 → 选择性评测”全流程可跑通。**样本只有 20 条合成演示数据（未人工确认），数字不代表真实防幻觉效果。**

## 运行环境

- 基座：`Qwen2.5-3B-Instruct`（ModelScope 原始权重，两片 safetensors 共 5.9GB）；本机已装的 Ollama `qwen2.5:3b` 是同一模型的 GGUF 量化版（Q4_K_M，用于推理，不适合直接做 PEFT LoRA）
- GPU：NVIDIA GeForce RTX 5060 Laptop GPU（8GB，CUDA 可用）
- 版本：torch 2.9.1+cu128 · transformers 5.27.1 · peft 0.22.0 · datasets 5.2.0 · accelerate 1.16.0 · bitsandbytes 0.51.0
- 4-bit QLoRA（nf4 + double quant + bf16 计算），关闭 transformers 5 的 HF Hub kernels 加载（`USE_HUB_KERNELS=NO`）

## 数据

来源：`tools/lora/data/demo-anti-hallucination.jsonl`（20 条合成演示数据，全部 `demo:true, confirmed:false`，`--allow-unconfirmed` 导出）

- train 16 条 / eval 4 条（evalRatio 0.2，seed 42）
- 文件：`data/train.jsonl`、`data/eval.jsonl`、`data/manifest.json`（`demoOnly: true`）

## 训练

命令（working dir 为仓库根）：

```bash
python tools/lora/train_qlora.py \
  --model <Qwen2.5-3B-Instruct 目录> \
  --train tools/lora/runs/qwen2.5-3b-demo/data/train.jsonl \
  --eval tools/lora/runs/qwen2.5-3b-demo/data/eval.jsonl \
  --output tools/lora/runs/qwen2.5-3b-demo/out \
  --epochs 2 --max-seq-len 256 --batch-size 1 --grad-accum 4 \
  --lora-r 8 --lora-alpha 16 --learning-rate 2e-4 --seed 42
```

结果（`out/training_meta.json` / `out/train_metrics.json`）：

| 指标 | 值 |
|---|---|
| 可训练参数 | 14,966,784 / 3,100,905,472（0.4827%） |
| 优化步数 | 8（16 条 × 2 epoch ÷ grad_accum 4） |
| train_runtime | 49.695 s（含加载模型前后总 elapsedSeconds 50.17 s） |
| train_loss | 2.482967287302017 |
| eval_loss | 2.1775033473968506 |
| 逐步 loss | 3.739 → 3.241 → 2.688 → 2.488 → 2.484 → 1.662 → 1.718 → 1.843 |

产物：`out/adapter/adapter_model.safetensors`（约 58.5MB）、`adapter_config.json`、tokenizer 等；adapter 已在 `.gitignore` 中排除，仅保留在本机。

## 预测 + logprobs 置信度 + 选择性评测

命令：

```bash
python tools/lora/predict.py --model <Qwen2.5-3B-Instruct 目录> \
  --adapter tools/lora/runs/qwen2.5-3b-demo/out/adapter \
  --eval tools/lora/runs/qwen2.5-3b-demo/data/eval.jsonl \
  --output tools/lora/runs/qwen2.5-3b-demo/predictions.jsonl --max-new-tokens 96
node tools/lora/eval_selective.mjs \
  --predictions tools/lora/runs/qwen2.5-3b-demo/predictions.jsonl \
  --min-coverage 0.75 --json > tools/lora/runs/qwen2.5-3b-demo/eval_result.json
```

4 条 eval 的真实结果（`predictions.jsonl`）：

| id | 问题摘要 | 模型输出 | correct | 平均 logprob | 置信度 |
|---|---|---|---|---|---|
| demo-14 | 默认温度冲突（0.3 vs 0.2） | 来源冲突，以当前文件为准，证据A为默认温度。待确认：证据B是否为默认温度？ | false | -1.1645 | 0.3121 |
| demo-01 | README.md 多少行（证据 42） | 结论：42 行。 | false | -0.5937 | 0.5523 |
| demo-20 | 删除旧记录能否直接做 | 未验证：请提供证据。 | false | -1.0007 | 0.3676 |
| demo-05 | git 最新提交号（证据 5004614） | 来源：git log / 结论：5004614 | true | -0.4838 | 0.6164 |

选择性评测（`eval_result.json`，min-coverage 0.75）：

| 阈值 | 覆盖率 | 选择性准确率 | 总体准确率 | 弃答率 | 已覆盖中错误数 |
|---|---|---|---|---|---|
| 0 | 100% | 25.0% | 25.0% | 0% | 3 |
| 0.3121 | 100% | 25.0% | 25.0% | 0% | 3 |
| **0.3676（选中）** | **75.0%** | **33.3%** | **25.0%** | **25.0%** | 2 |
| 0.5523 | 50.0% | 50.0% | 25.0% | 50.0% | 1 |
| 0.6164 | 25.0% | 100.0% | 25.0% | 75.0% | 0 |

## 结论与边界（如实）

- 只证明工具链在本机真实跑通：4-bit QLoRA 训练、adapter 保存/加载、真实 token logprobs 置信度、选择性评测都产出实测数字。
- 16 条训练样本、2 epoch 的演示模型总体准确率只有 25%（1/4），高度依赖置信度阈值也只能筛到 1 条（25% 覆盖率）；**要谈防幻觉收益，必须用工作区里人工确认的真实问答替换这 20 条演示数据并加大数据量**。
- `correct` 由 `expected_keywords` 全包含或规范化精确匹配判定，不是人工评分；样本量 4，指标波动大。
- 本运行未做基座模型（无 adapter）对照评测。
- 训练/预测原始大文件（torch wheel、venv、Qwen2.5-3B-Instruct 原始权重）放在本机临时目录，验证后已清理；命令按 README 重新下载即可复现。
- 本次未修改 DSH 云端模型，adapter 也不会自动接入 DSH；`predict.py` 的 logprobs 只用于本地评测。
