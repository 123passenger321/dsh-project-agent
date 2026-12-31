#!/usr/bin/env node
// 把人工确认的问答 JSONL 导出为 LoRA 训练/评测集（零依赖）。
// 默认只收 confirmed:true；--allow-unconfirmed 用于明确标注的演示数据，并在 manifest 里标 demoOnly。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export function normalizeMessages(raw) {
  let messages = raw && raw.messages
  if (!Array.isArray(messages)) {
    if (typeof raw?.question === 'string' && typeof raw?.answer === 'string') {
      messages = [{ role: 'user', content: raw.question }, { role: 'assistant', content: raw.answer }]
    } else if (typeof raw?.prompt === 'string' && typeof raw?.response === 'string') {
      messages = [{ role: 'user', content: raw.prompt }, { role: 'assistant', content: raw.response }]
    }
  }
  if (!Array.isArray(messages) || !messages.length) return null
  const out = []
  for (const m of messages) {
    if (!m || typeof m !== 'object') return null
    const role = String(m.role || '')
    const content = typeof m.content === 'string' ? m.content.trim() : ''
    if (!['system', 'user', 'assistant'].includes(role) || !content) return null
    out.push({ role, content })
  }
  if (!out.some((m) => m.role === 'assistant')) return null
  if (!out.some((m) => m.role === 'user')) return null
  return out
}

export function normalizeRecord(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not-object' }
  const messages = normalizeMessages(raw)
  if (!messages) return { ok: false, reason: 'invalid-messages' }
  const confirmed = raw.confirmed === true
  const isDemo = raw.demo === true || raw.demoOnly === true || !confirmed
  const keywords = Array.isArray(raw.expected_keywords) ? raw.expected_keywords.filter((x) => typeof x === 'string' && x.trim()) : []
  return {
    ok: true,
    index,
    confirmed,
    demo: isDemo,
    record: {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : 'ex-' + String(index + 1).padStart(3, '0'),
      confirmed,
      ...(raw.demo === true ? { demo: true } : {}),
      ...(keywords.length ? { expected_keywords: keywords } : {}),
      messages,
    },
  }
}

export function parseJsonl(text) {
  const rows = []
  const errors = []
  const lines = String(text || '').split(/\r?\n/)
  lines.forEach((line, i) => {
    const s = line.trim()
    if (!s) return
    try { rows.push(JSON.parse(s)) } catch (e) { errors.push({ line: i + 1, error: String(e.message || e) }) }
  })
  return { rows, errors }
}

export function seededShuffle(list, seed = 42) {
  const a = [...list]
  let s = Number(seed) >>> 0 || 42
  const rnd = () => { s += 0x6D2B79F5; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
  return a
}

export function buildDataset(rawRecords, opts = {}) {
  const allowUnconfirmed = opts.allowUnconfirmed === true
  const evalRatio = Number.isFinite(Number(opts.evalRatio)) ? Math.min(Math.max(Number(opts.evalRatio), 0), 0.9) : 0.2
  const seed = Number.isFinite(Number(opts.seed)) ? Number(opts.seed) : 42
  const valid = []
  let skippedUnconfirmed = 0, invalid = 0
  rawRecords.forEach((raw, i) => {
    const n = normalizeRecord(raw, i)
    if (!n.ok) { invalid += 1; return }
    if (!n.confirmed && !allowUnconfirmed) { skippedUnconfirmed += 1; return }
    valid.push(n.record)
  })
  const shuffled = seededShuffle(valid, seed)
  let evalCount = valid.length >= 2 ? Math.round(valid.length * evalRatio) : 0
  if (valid.length >= 2) evalCount = Math.min(Math.max(evalCount, 1), valid.length - 1)
  const evalRows = shuffled.slice(0, evalCount)
  const trainRows = shuffled.slice(evalCount)
  return {
    train: trainRows, eval: evalRows,
    manifest: {
      schema: 'dsh-lora-dataset/v1',
      generatedAt: new Date().toISOString(),
      allowUnconfirmed,
      demoOnly: valid.some((r) => r.demo === true || r.confirmed !== true),
      confirmedCount: valid.filter((r) => r.confirmed === true).length,
      unconfirmedIncluded: valid.filter((r) => r.confirmed !== true).length,
      skippedUnconfirmed, invalid, trainCount: trainRows.length, evalCount: evalRows.length,
      evalRatio, seed,
    },
  }
}

export function parseArgs(argv) {
  const a = { input: '', outDir: '', evalRatio: 0.2, seed: 42, allowUnconfirmed: false }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--input') a.input = argv[++i] || ''
    else if (k === '--out-dir') a.outDir = argv[++i] || ''
    else if (k === '--eval-ratio') a.evalRatio = Number(argv[++i])
    else if (k === '--seed') a.seed = Number(argv[++i])
    else if (k === '--allow-unconfirmed') a.allowUnconfirmed = true
    else if (k === '--help' || k === '-h') a.help = true
  }
  return a
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help || !args.input || !args.outDir) {
    console.error('用法: node tools/lora/export-dataset.mjs --input <qa.jsonl> --out-dir <dir> [--eval-ratio 0.2] [--seed 42] [--allow-unconfirmed]')
    return 2
  }
  const text = fs.readFileSync(args.input, 'utf8')
  const { rows, errors } = parseJsonl(text)
  if (errors.length) { console.error('JSONL 解析失败: ' + JSON.stringify(errors.slice(0, 3))); return 1 }
  const ds = buildDataset(rows, args)
  if (!ds.train.length && !ds.eval.length) { console.error('没有可用记录（未确认问答被跳过；演示数据需显式加 --allow-unconfirmed）'); return 1 }
  fs.mkdirSync(args.outDir, { recursive: true })
  fs.writeFileSync(path.join(args.outDir, 'train.jsonl'), ds.train.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  fs.writeFileSync(path.join(args.outDir, 'eval.jsonl'), ds.eval.map((r) => JSON.stringify(r)).join('\n') + (ds.eval.length ? '\n' : ''), 'utf8')
  const manifest = { ...ds.manifest, source: path.basename(args.input), inputSha256: crypto.createHash('sha256').update(text).digest('hex') }
  fs.writeFileSync(path.join(args.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log(JSON.stringify({ ok: true, outDir: args.outDir, ...ds.manifest }))
  return 0
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) process.exitCode = runCli()
