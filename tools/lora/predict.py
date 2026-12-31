#!/usr/bin/env python3
# 用基座或 LoRA adapter 批量生成，并用真实 token logprob 计算置信度，输出 predictions.jsonl 供 eval_selective.mjs 使用。
import argparse
import json
import math
import os
import re
import sys
from pathlib import Path


def read_jsonl(path):
    rows = []
    with open(path, 'r', encoding='utf-8') as f:
        for line_no, line in enumerate(f, 1):
            s = line.strip()
            if not s:
                continue
            try:
                rows.append(json.loads(s))
            except Exception as e:
                raise SystemExit(f'{path}:{line_no}: invalid JSON: {e}')
    return rows


def norm(s):
    return re.sub(r'[\s\W_]+', '', str(s or '').lower())


def is_correct(pred, row):
    kws = row.get('expected_keywords')
    if isinstance(kws, list) and kws:
        p = str(pred or '').lower()
        return all(str(k).lower() in p for k in kws)
    ref = ''
    for m in reversed(row.get('messages') or []):
        if m.get('role') == 'assistant':
            ref = m.get('content') or ''
            break
    return norm(pred) == norm(ref)


def parse_args(argv=None):
    p = argparse.ArgumentParser(description='Generate predictions with confidence from real token logprobs')
    p.add_argument('--model', required=True)
    p.add_argument('--adapter', default='')
    p.add_argument('--eval', required=True)
    p.add_argument('--output', required=True)
    p.add_argument('--max-new-tokens', type=int, default=96)
    p.add_argument('--limit', type=int, default=0)
    p.add_argument('--device', choices=['auto', 'cpu'], default='auto')
    p.add_argument('--no-4bit', dest='use_4bit', action='store_false', default=True)
    return p.parse_args(argv)


def main(argv=None):
    # transformers 5 默认会从 HF Hub 拉 kernels-community 内核并校验证书；离线/受限网络下直接关闭，走普通 torch 实现。
    os.environ.setdefault('USE_HUB_KERNELS', 'NO')
    args = parse_args(argv)
    rows = read_jsonl(args.eval)
    if args.limit and args.limit > 0:
        rows = rows[:args.limit]
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig
    use_cuda = args.device != 'cpu' and torch.cuda.is_available()
    dtype = (torch.bfloat16 if (use_cuda and torch.cuda.is_bf16_supported()) else torch.float16) if use_cuda else torch.float32
    tokenizer = AutoTokenizer.from_pretrained(args.model, trust_remote_code=True, use_fast=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token or tokenizer.unk_token
    kw = {'trust_remote_code': True}
    quantized = bool(args.use_4bit and use_cuda)
    if quantized:
        kw['quantization_config'] = BitsAndBytesConfig(
            load_in_4bit=True, bnb_4bit_quant_type='nf4',
            bnb_4bit_compute_dtype=dtype, bnb_4bit_use_double_quant=True)
        kw['device_map'] = 'auto'
    elif use_cuda:
        kw['device_map'] = 'auto'
    try:
        model = AutoModelForCausalLM.from_pretrained(args.model, dtype=dtype, **kw)
    except TypeError:
        model = AutoModelForCausalLM.from_pretrained(args.model, torch_dtype=dtype, **kw)
    except Exception as e:
        if quantized:
            print('[warn] 4-bit load failed, retrying non-quantized:', repr(e), flush=True)
            kw.pop('quantization_config', None)
            quantized = False
            try:
                model = AutoModelForCausalLM.from_pretrained(args.model, dtype=dtype, **kw)
            except TypeError:
                model = AutoModelForCausalLM.from_pretrained(args.model, torch_dtype=dtype, **kw)
        else:
            raise
    if args.adapter:
        from peft import PeftModel
        model = PeftModel.from_pretrained(model, args.adapter)
    model.eval()
    out = []
    for idx, row in enumerate(rows):
        msgs = [m for m in row.get('messages', []) if m.get('role') in ('system', 'user', 'assistant')]
        prompt_msgs = []
        reference = ''
        for m in msgs:
            if m['role'] == 'assistant':
                reference = m['content']
                break
            prompt_msgs.append(m)
        prompt = tokenizer.apply_chat_template(prompt_msgs, tokenize=False, add_generation_prompt=True)
        inputs = tokenizer(prompt, return_tensors='pt', add_special_tokens=False)
        if use_cuda:
            inputs = {k: v.to(model.device) for k, v in inputs.items()}
        with torch.no_grad():
            gen = model.generate(
                **inputs, max_new_tokens=args.max_new_tokens, do_sample=False,
                return_dict_in_generate=True, output_scores=True,
                pad_token_id=tokenizer.pad_token_id, eos_token_id=tokenizer.eos_token_id)
        in_len = inputs['input_ids'].shape[1]
        gen_ids = gen.sequences[0][in_len:].tolist()
        logps = []
        scores = getattr(gen, 'scores', None) or []
        for tok, logits in zip(gen_ids, scores):
            if tok == tokenizer.eos_token_id:
                break
            lp = torch.log_softmax(logits[0].float(), dim=-1)[tok].item()
            logps.append(float(lp))
        pred = tokenizer.decode(gen_ids, skip_special_tokens=True).strip()
        avg = sum(logps) / len(logps) if logps else None
        conf = round(math.exp(avg), 4) if avg is not None else None
        question = ''
        for m in prompt_msgs:
            if m['role'] == 'user':
                question = m['content']
        rec = {
            'id': row.get('id') or f'eval-{idx + 1}',
            'question': question,
            'reference': reference,
            'prediction': pred,
            'correct': bool(is_correct(pred, row)),
            'confidence': conf,
            'avg_logprob': round(avg, 4) if avg is not None else None,
            'logprob_tokens': len(logps),
        }
        out.append(rec)
        print(f'[{idx + 1}/{len(rows)}] correct={rec["correct"]} conf={rec["confidence"]} pred={pred[:80]!r}', flush=True)
    outp = Path(args.output)
    outp.parent.mkdir(parents=True, exist_ok=True)
    outp.write_text('\n'.join(json.dumps(r, ensure_ascii=False) for r in out) + '\n', encoding='utf-8')
    acc = sum(1 for r in out if r['correct']) / len(out) if out else 0
    print(f'[done] {len(out)} predictions, accuracy={acc:.3f}, saved={outp}', flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
