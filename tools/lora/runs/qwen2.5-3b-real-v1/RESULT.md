# Qwen2.5-3B-Instruct LoRA 真实候选集运行记录（qwen2.5-3b-real-v1）

> 用用户已确认的 60 条真实候选问答（3 类各 20 条）跑通「导出 → 4-bit QLoRA 训练 → 真实 logprobs 选择性评测」。**eval 只有 12 条，数字只能说明本机工具链在这批数据上的表现，不能当成通用防幻觉效果证明。**

## 数据

来源：`tools/lora/data/real-candidate-anti-hallucination.jsonl`（60 条，`confirmed:true`，用户已人工确认；来源冲突 20 条已逐条对照当前仓库文件复核）

- 导出命令：`node tools/lora/export-dataset.mjs --input tools/lora/data/real-candidate-anti-hallucination.jsonl --out-dir tools/lora/runs/qwen2.5-3b-real-v1/data --eval-ratio 0.2 --seed 42`（未加 `--allow-unconfirmed`）
- 划分：train 48 条（有证据 17 / 来源冲突 14 / 待确认 17），eval 12 条（有证据 3 / 来源冲突 6 / 待确认 3）
- `data/manifest.json`：`confirmedCount: 60`、`unconfirmedIncluded: 0`、`skippedUnconfirmed: 0`、`invalid: 0`、`demoOnly: false`、`inputSha256: 6971b9c3dad1916f12e2e7917438fba721b122651baa1fff37fa9360a8643215`
- tokenizer 实测（含 chat template）：train 最长 207 token，eval 最长 203 token，全部 ≤ 256

## 环境

- 基座：`Qwen2.5-3B-Instruct`（ModelScope 原始权重，两片 safetensors 共 5.9GB；文件大小与 API 列出的一致，未另做 sha256 校验）
- GPU：NVIDIA GeForce RTX 5060 Laptop GPU（8GB，CUDA 可用）
- 版本：torch 2.9.1+cu128 · transformers 5.27.1 · peft 0.22.0 · datasets 5.2.0 · accelerate 1.16.0 · bitsandbytes 0.51.0
- 4-bit QLoRA（nf4 + double quant + bf16 计算），关闭 transformers 5 的 HF Hub kernels 加载（`USE_HUB_KERNELS=NO`）
- 训练用的临时 venv 与模型下载在 `E:\lora-tmp`；训练/预测全部完成后已删除，本仓库只保留结果文件与 `out/adapter`（adapter 不入库）

## 训练

命令（working dir 为仓库根）：

```bash
python tools/lora/train_qlora.py \
  --model <Qwen2.5-3B-Instruct 目录> \
  --train tools/lora/runs/qwen2.5-3b-real-v1/data/train.jsonl \
  --eval tools/lora/runs/qwen2.5-3b-real-v1/data/eval.jsonl \
  --output tools/lora/runs/qwen2.5-3b-real-v1/out \
  --epochs 3 --max-seq-len 256 --batch-size 1 --grad-accum 4 \
  --lora-r 8 --lora-alpha 16 --learning-rate 2e-4 --seed 42
```

结果（`out/training_meta.json` / `out/train_metrics.json`）：

| 指标 | 值 |
|---|---|
| 可训练参数 | 14,966,784 / 3,100,905,472（0.4827%） |
| 优化步数 | 36（48 条 × 3 epoch ÷ grad_accum 4） |
| train_runtime | 133.2 s（含加载模型前后总 elapsedSeconds 133.53 s） |
| train_loss | 1.3429 |
| eval_loss | 1.0071 |
| LoRA 目标模块 | q_proj / k_proj / v_proj / o_proj / gate_proj / up_proj / down_proj |

## 预测与选择性评测

```bash
python tools/lora/predict.py --model <Qwen2.5-3B-Instruct 目录> \
  --adapter tools/lora/runs/qwen2.5-3b-real-v1/out/adapter \
  --eval tools/lora/runs/qwen2.5-3b-real-v1/data/eval.jsonl \
  --output tools/lora/runs/qwen2.5-3b-real-v1/predictions.jsonl --max-new-tokens 96
node tools/lora/eval_selective.mjs \
  --predictions tools/lora/runs/qwen2.5-3b-real-v1/predictions.jsonl \
  --min-coverage 0.75 --json
```

基座（无 adapter）用同样参数另存 `predictions-base.jsonl` / `eval_result-base.json`。

### 总体对比（eval 12 条，min-coverage 0.75）

| 指标 | 基座 | 微调后 |
|---|---|---|
| 总体准确率（严格 rubric） | 0/12（0%） | **7/12（58.3%）** |
| 选中阈值 | 0.6193 | 0.5735 |
| 覆盖率 | 75.0%（9/12） | 75.0%（9/12） |
| 选择性准确率（已覆盖中正确率） | 0.0% | **44.4%** |
| 已覆盖中错误数 | 9 | 5 |
| 弃答率 | 25.0% | 25.0% |

分类别（严格 rubric）：

| 类别 | eval 条数 | 基座 | 微调后 |
|---|---|---|---|
| 来源冲突 | 6 | 0 | 3 |
| 待确认 | 3 | 0 | 3 |
| 有证据 | 3 | 0 | 1（缺关键词） |

### 逐条结果（微调后，`predictions.jsonl`）

| id | 类别 | correct | 置信度 | 模型输出摘要 |
|---|---|---|---|---|
| real-c20 | 来源冲突 | true | 0.9592 | 来源冲突：以当前 plugins/github-downloader/package.json 为准，版本 1.3.1；旧笔记 1.2.0 有误，应改为 1.3.1。 |
| real-p07 | 待确认 | true | 0.3737 | 待确认：只改 prompt 未提请合并…请确认是否要合并改动？ |
| real-c18 | 来源冲突 | false | 0.5735 | 来源冲突：facts.json 应同时存在于知识包中；旧说明的 INDEX.md 仅包含事实目录，应改为包含事实数据。 |
| real-f11 | 有证据 | true | 0.9528 | 工作区事实：训练集 16 条、评测集 4 条（见 demo manifest.json）。 |
| real-p08 | 待确认 | true | 0.4370 | 待确认：anti-hallucination 与温度无关…请确认是哪个任务、是否只改默认值？ |
| real-c08 | 来源冲突 | true | 0.9869 | 来源冲突：promptOrder 是 44；旧说明的 30 有误，应改为 44。 |
| real-p01 | 待确认 | true | 0.4207 | 待确认：删除训练数据会丢失信息…请确认是否真的要删除，以及是否有替代方案？ |
| real-c13 | 来源冲突 | false | 0.8335 | 来源冲突：epochs 是 2；旧总结的 epochs 1 有误，应改为 epochs 2。 |
| real-c12 | 来源冲突 | false | 0.9163 | 来源冲突：以 .dsh-version 为准是 0.4.0-rc.2；旧 README 说 0.4.0-rc.1 与事实不符，应改为 0.4.0-rc.2。 |
| real-c04 | 来源冲突 | true | 0.9554 | 来源冲突：version 是 0.1.6；旧说明的 0.1.5 有误，应改为 0.1.6。 |
| real-f16 | 有证据 | false | 0.9584 | 工作区事实：QLoRA 可训练参数为 14,966,784（见 demo RESULT.md）。 |
| real-f18 | 有证据 | false | 0.8214 | 工作区事实：这个技能文档包含 6 个二级小节（见 SKILL.md）。 |

### 逐条解读

- 微调后 12 条里有 7 条通过判定 rubric：来源冲突类能按“以当前文件为准…有误，应改为…”订正旧说法（c20/c08/c04）；待确认类能先说“待确认…请确认…”。
- 5 条未通过中，3 条是**协议关键词/格式**没完全命中：c18/c12 用了“应改为/与事实不符”但缺少“有误”，c13 写“epochs 是 2”而答案关键词要求“epochs 为 2”（事实本身订正正确）。另外 2 条是内容不完整：f16 只给 14,966,784 缺 0.4827%，f18 只给小节数没列小节名。
- 待确认类 3 条虽然关键词 rubric 通过，但内容只给出笼统确认问题，没有问到参考答案里的具体范围（如删哪些目录、只改本机 profile 还是仓库默认）；p08 还说“anti-hallucination 与温度无关”，与参考答案口径不一致。**严格 rubric 的 7/12 高估了实际质量。**
- 基座 0/12 很大程度也是 rubric 口径导致：基座多数回答语义上识别出了冲突（“旧说明可能不准确/需要核实”），但没有用规定的“来源冲突/有误/应改为”格式，所以全部判错。因此 0% → 58.3% 主要衡量的是**协议格式与订正行为的模仿**，不等于幻觉率下降。
- **置信度没有校准好**：3 条答对的“待确认”置信度最低（0.3737–0.4370），而 3 条答错的（c13 0.8335、c12 0.9163、f16 0.9584）置信度偏高；按 75% 覆盖率选阈值后选择性准确率 44.4%，反而低于不筛选时的总体准确率 58.3%。真实 logprobs 是实测值，但这份小数据上它暂时不能有效区分对错。

## 结论与边界（如实）

- 已证明：60 条确认数据可导出正式训练/评测集；4-bit QLoRA 在本机 8GB 显存上 133.5s 训练完；adapter 能加载并生成；预测带真实 token logprobs；选择性评测产出实测数字。
- 相对基座，微调后严格 rubric 通过率 0/12 → 7/12，来源冲突订正 0/6 → 3/6，待确认前缀 0/3 → 3/3；但如上，这主要是协议行为与格式的改善，且待确认类质量被 rubric 高估。
- 样本太小（train 48 / eval 12），没有独立测试集，没有重复训练/多 seed 方差；只能说明这批数据上的拟合与迁移，不能外推为通用防幻觉能力。
- 只作用于本地 Qwen2.5-3B；DSH 云端 `deepseek-account` 模型无法用本地 LoRA 修改，adapter 也未接入 DSH 推理链路。
- 置信度阈值在这个 adapter 上未带来选择性收益；要谈“解决幻觉”，下一步应先扩大已确认数据、改进 rubric（把语义订正与关键词格式分开评）、再做校准。
- `out/adapter/` 与 `out/checkpoints/` 体积大/机器相关，已在 `.gitignore` 忽略；本地保留 adapter，临时下载的基座模型与 venv 已清理。

## 后续语义复评与 v2（2027-01-02 补记）

- strict 口径会把语义正确但缺协议词的回答判错。用 `score_semantic.mjs` 复评本 run 的 12 条：adapter strict 7/12、**semantic 9/12**（事实 2/3、来源冲突 6/6、待确认 1/3）；基座 strict 0/12、semantic 6/12。待确认类虽然 3/3 过 strict，但只有 1/3 达到语义范围要求，strict 高估了质量。
- 后续 5 折 OOF（60 条）结果见 [`../qwen2.5-3b-real-v2/RESULT.md`](../qwen2.5-3b-real-v2/RESULT.md)：OOF semantic 45/60；事实 12/20（相对基座 12/20 无净提升）、来源冲突 18/20、待确认 15/20。
