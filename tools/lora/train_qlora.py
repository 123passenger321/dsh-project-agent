#!/usr/bin/env python3
# LoRA / QLoRA 微调脚本：输入 export-dataset.mjs 导出的 train.jsonl / eval.jsonl。
# --dry-run 只校验数据与参数，不导入 torch/transformers；正式训练需要 torch、transformers、peft、datasets、accelerate（QLoRA 还需 bitsandbytes）。
import argparse
import json
import os
import sys
import time
from pathlib import Path


def read_jsonl(path):
    rows = []
    with open(path, 'r', encoding='utf-8') as f:
        for line_no, line in enumerate(f, 1):
            s = line.strip()
            if not s:
                continue
            try:
                rec = json.loads(s)
            except Exception as e:
                raise SystemExit(f'{path}:{line_no}: invalid JSON: {e}')
            if not isinstance(rec, dict):
                raise SystemExit(f'{path}:{line_no}: expected object')
            validate_record(rec, f'{path}:{line_no}')
            rows.append(rec)
    if not rows:
        raise SystemExit(f'{path}: no records')
    return rows


def validate_record(rec, where):
    msgs = rec.get('messages')
    if not isinstance(msgs, list) or not msgs:
        raise SystemExit(f'{where}: missing messages[]')
    roles = []
    for m in msgs:
        if not isinstance(m, dict):
            raise SystemExit(f'{where}: message must be an object')
        role = m.get('role')
        content = m.get('content')
        if role not in ('system', 'user', 'assistant', 'tool'):
            raise SystemExit(f'{where}: bad role {role!r}')
        if not isinstance(content, str) or not content.strip():
            raise SystemExit(f'{where}: empty content for role {role}')
        roles.append(role)
    if 'assistant' not in roles or 'user' not in roles:
        raise SystemExit(f'{where}: need at least one user and one assistant message')


def parse_args(argv=None):
    p = argparse.ArgumentParser(description='LoRA/QLoRA fine-tune a local chat model')
    p.add_argument('--model', required=True, help='base model directory or HF id')
    p.add_argument('--train', required=True)
    p.add_argument('--eval', default='')
    p.add_argument('--output', required=True)
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--epochs', type=float, default=2.0)
    p.add_argument('--max-seq-len', type=int, default=256)
    p.add_argument('--learning-rate', type=float, default=2e-4)
    p.add_argument('--lora-r', type=int, default=8)
    p.add_argument('--lora-alpha', type=int, default=16)
    p.add_argument('--lora-dropout', type=float, default=0.05)
    p.add_argument('--batch-size', type=int, default=1)
    p.add_argument('--grad-accum', type=int, default=4)
    p.add_argument('--seed', type=int, default=42)
    p.add_argument('--limit', type=int, default=0)
    p.add_argument('--eval-limit', type=int, default=0)
    p.add_argument('--use-4bit', dest='use_4bit', action='store_true', default=True)
    p.add_argument('--no-4bit', dest='use_4bit', action='store_false')
    p.add_argument('--device', choices=['auto', 'cpu'], default='auto')
    p.add_argument('--predict-output', default='', help='训练后在 eval 集上生成 predictions.jsonl（需同时给 --eval）')
    p.add_argument('--predict-max-new-tokens', type=int, default=128)
    return p.parse_args(argv)


def summarize_dry(args, train_rows, eval_rows):
    model_path = Path(args.model)
    return {
        'dryRun': True,
        'model': args.model,
        'modelExists': model_path.exists(),
        'trainCount': len(train_rows),
        'evalCount': len(eval_rows),
        'epochs': args.epochs,
        'maxSeqLen': args.max_seq_len,
        'learningRate': args.learning_rate,
        'lora': {'r': args.lora_r, 'alpha': args.lora_alpha, 'dropout': args.lora_dropout},
        'use4bit': args.use_4bit,
        'device': args.device,
    }


def _template_ids(tokenizer, msgs, add_generation_prompt):
    out = tokenizer.apply_chat_template(msgs, tokenize=True, add_generation_prompt=add_generation_prompt)
    # transformers 5 returns BatchEncoding (dict with input_ids); older versions return a list.
    if hasattr(out, 'keys'):
        out = out['input_ids']
    return [int(x) for x in out]


def build_encoder(tokenizer, max_seq_len):
    def encode(rec):
        msgs = [m for m in rec['messages'] if m.get('role') in ('system', 'user', 'assistant')]
        prompt_msgs = []
        for m in msgs:
            if m['role'] == 'assistant':
                break
            prompt_msgs.append(m)
        full_ids = _template_ids(tokenizer, msgs, False)
        prompt_ids = _template_ids(tokenizer, prompt_msgs, True)
        if len(full_ids) > len(prompt_ids) and full_ids[:len(prompt_ids)] == prompt_ids:
            labels = [-100] * len(prompt_ids) + full_ids[len(prompt_ids):]
        else:
            labels = list(full_ids)
        input_ids = full_ids[:max_seq_len]
        labels = labels[:max_seq_len]
        if not any(x != -100 for x in labels):
            labels = list(input_ids)
        return {'input_ids': input_ids, 'attention_mask': [1] * len(input_ids), 'labels': labels}
    return encode


def main(argv=None):
    # transformers 5 默认会从 HF Hub 拉 kernels-community 内核并校验证书；离线/受限网络下直接关闭，走普通 torch 实现。
    os.environ.setdefault('USE_HUB_KERNELS', 'NO')
    args = parse_args(argv)
    train_rows = read_jsonl(args.train)
    eval_rows = read_jsonl(args.eval) if args.eval else []
    if args.limit and args.limit > 0:
        train_rows = train_rows[:args.limit]
    if args.eval_limit and args.eval_limit > 0:
        eval_rows = eval_rows[:args.eval_limit]
    if args.dry_run:
        print(json.dumps(summarize_dry(args, train_rows, eval_rows), ensure_ascii=False, indent=2))
        return 0
    if args.predict_output and not eval_rows:
        raise SystemExit('--predict-output requires --eval')
    try:
        import torch
        import transformers
        import peft
        from datasets import Dataset
        from transformers import AutoModelForCausalLM, AutoTokenizer, TrainingArguments, Trainer, set_seed, BitsAndBytesConfig
        from peft import LoraConfig, get_peft_model, prepare_model_for_kbit_training, TaskType
    except Exception as e:
        raise SystemExit('missing training deps: ' + str(e) + '; install torch/transformers/peft/datasets/accelerate/bitsandbytes (see tools/lora/README.md)')
    out_dir = Path(args.output)
    out_dir.mkdir(parents=True, exist_ok=True)
    set_seed(args.seed)
    use_cuda = args.device != 'cpu' and torch.cuda.is_available()
    dtype = (torch.bfloat16 if (use_cuda and torch.cuda.is_bf16_supported()) else torch.float16) if use_cuda else torch.float32
    tokenizer = AutoTokenizer.from_pretrained(args.model, trust_remote_code=True, use_fast=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token or tokenizer.unk_token
    tokenizer.padding_side = 'right'

    def load_kwargs(quantized):
        kw = {'trust_remote_code': True}
        if quantized:
            kw['quantization_config'] = BitsAndBytesConfig(
                load_in_4bit=True, bnb_4bit_quant_type='nf4',
                bnb_4bit_compute_dtype=dtype, bnb_4bit_use_double_quant=True)
            kw['device_map'] = 'auto'
        elif use_cuda:
            kw['device_map'] = 'auto'
        return kw

    def load_model(quantized, dt):
        kw = load_kwargs(quantized)
        try:
            return AutoModelForCausalLM.from_pretrained(args.model, dtype=dt, **kw), quantized
        except TypeError:
            return AutoModelForCausalLM.from_pretrained(args.model, torch_dtype=dt, **kw), quantized

    quantized = bool(args.use_4bit and use_cuda)
    try:
        model, quantized = load_model(quantized, dtype)
    except Exception as e:
        if quantized:
            print('[warn] 4-bit load failed, falling back to fp16/bf16:', repr(e), flush=True)
            quantized = False
            model, quantized = load_model(False, dtype)
        else:
            raise
    if use_cuda:
        print('[device] cuda:', torch.cuda.get_device_name(0), 'dtype:', dtype, '4bit:', quantized, flush=True)
    else:
        print('[device] CPU only (slow)', flush=True)
    if quantized:
        model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=True)
    model.config.use_cache = False
    lora_cfg = LoraConfig(
        r=args.lora_r, lora_alpha=args.lora_alpha, lora_dropout=args.lora_dropout,
        bias='none', task_type=TaskType.CAUSAL_LM,
        target_modules=['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'],
    )
    model = get_peft_model(model, lora_cfg)
    if use_cuda and not quantized:
        model.enable_input_require_grads()
        model.gradient_checkpointing_enable()
    model.print_trainable_parameters()
    encode = build_encoder(tokenizer, args.max_seq_len)
    train_ds = Dataset.from_list([encode(r) for r in train_rows])
    eval_ds = Dataset.from_list([encode(r) for r in eval_rows]) if eval_rows else None

    def collate(features):
        maxlen = max(len(f['input_ids']) for f in features)
        pad_id = tokenizer.pad_token_id
        batch = {'input_ids': [], 'attention_mask': [], 'labels': []}
        for f in features:
            pad = maxlen - len(f['input_ids'])
            batch['input_ids'].append(f['input_ids'] + [pad_id] * pad)
            batch['attention_mask'].append(f['attention_mask'] + [0] * pad)
            batch['labels'].append(f['labels'] + [-100] * pad)
        return {k: torch.tensor(v, dtype=torch.long) for k, v in batch.items()}

    targs = TrainingArguments(
        output_dir=str(out_dir / 'checkpoints'),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        per_device_eval_batch_size=1,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.learning_rate,
        logging_steps=1,
        save_strategy='no',
        report_to=[],
        bf16=(use_cuda and dtype == torch.bfloat16),
        fp16=(use_cuda and dtype == torch.float16),
        optim='adamw_torch',
        gradient_checkpointing=use_cuda,
        max_grad_norm=1.0,
        dataloader_pin_memory=False,
        remove_unused_columns=False,
        seed=args.seed,
    )
    trainer = Trainer(model=model, args=targs, train_dataset=train_ds, data_collator=collate)
    started = time.time()
    train_result = trainer.train()
    elapsed = round(time.time() - started, 2)
    eval_metrics = {}
    if eval_ds is not None:
        try:
            eval_metrics = trainer.evaluate(eval_dataset=eval_ds)
        except Exception as e:
            eval_metrics = {'error': repr(e)}
    adapter_dir = out_dir / 'adapter'
    trainer.model.save_pretrained(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))
    prediction_meta = {}
    if args.predict_output:
        import predict as predict_mod
        try:
            trainer.model.config.use_cache = True
        except Exception:
            pass
        for name in ('gradient_checkpointing_disable',):
            fn = getattr(trainer.model, name, None)
            if callable(fn):
                try:
                    fn()
                except Exception:
                    pass
        preds = predict_mod.generate_predictions(
            trainer.model, tokenizer, eval_rows,
            max_new_tokens=args.predict_max_new_tokens,
            low_conf_threshold=-1.5, verbose=True)
        predict_mod.write_predictions(preds, args.predict_output)
        acc = sum(1 for r in preds if r['correct']) / len(preds) if preds else 0
        prediction_meta = {
            'predictionOutput': os.path.basename(args.predict_output),
            'predictionCount': len(preds),
            'predictionStrictAccuracy': round(acc, 4),
        }
        print(f'[predict] {len(preds)} predictions, strict accuracy={acc:.3f}, saved={args.predict_output}', flush=True)
    meta = {
        'schema': 'dsh-lora-run/v1',
        'createdAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'model': args.model,
        'trainFile': os.path.basename(args.train),
        'evalFile': os.path.basename(args.eval) if args.eval else '',
        'trainCount': len(train_rows),
        'evalCount': len(eval_rows),
        'epochs': args.epochs,
        'maxSeqLen': args.max_seq_len,
        'learningRate': args.learning_rate,
        'lora': {'r': args.lora_r, 'alpha': args.lora_alpha, 'dropout': args.lora_dropout},
        'use4bit': quantized,
        'device': 'cuda' if use_cuda else 'cpu',
        'gpu': torch.cuda.get_device_name(0) if use_cuda else None,
        'torch': torch.__version__,
        'transformers': transformers.__version__,
        'peft': peft.__version__,
        'trainLoss': train_result.training_loss,
        'trainMetrics': train_result.metrics,
        'evalMetrics': eval_metrics,
        'elapsedSeconds': elapsed,
        'logHistory': trainer.state.log_history,
        'adapterDir': str(adapter_dir),
        **prediction_meta,
    }
    (out_dir / 'training_meta.json').write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (out_dir / 'train_metrics.json').write_text(json.dumps({'elapsedSeconds': elapsed, 'trainLoss': train_result.training_loss, 'trainMetrics': train_result.metrics, 'evalMetrics': eval_metrics, 'logHistory': trainer.state.log_history}, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print('[done] adapter=' + str(adapter_dir) + ' loss=' + str(train_result.training_loss) + ' elapsed=' + str(elapsed) + 's', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())