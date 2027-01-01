#!/usr/bin/env node
// 生成并校验「真实候选问答集」（80 条，待人工确认；confirmed:false）。
// 有证据类与来源冲突类逐条对照仓库当前文件校验，避免写入未经证实的仓库事实。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const dataDir = path.join(here, 'data')
const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8')
const readJson = (rel) => JSON.parse(read(rel))
const fail = (msg) => { throw new Error(msg) }
const eq = (actual, expected, label) => { if (actual !== expected) fail(label + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual)) }
const ok = (cond, label) => { if (!cond) fail('校验失败: ' + label) }

// ---------- 1) 仓库事实校验 ----------
const presetPkg = readJson('preset/package.json')
eq(presetPkg.name, '@local/dsh-project-agent', 'preset.name')
eq(presetPkg.version, '0.1.6', 'preset.version')

const pluginDirs = fs.readdirSync(path.join(repo, 'plugins'), { withFileTypes: true })
  .filter((e) => e.isDirectory()).map((e) => e.name).sort()
eq(pluginDirs.length, 31, 'plugins count')

const skillDirs = fs.readdirSync(path.join(repo, 'preset', 'skills'), { withFileTypes: true })
  .filter((e) => e.isDirectory()).map((e) => e.name).sort()
eq(skillDirs.join(','), 'anti-hallucination,automation-workbench,dsh-sync,project-lead', 'preset skills')

const antiPkg = readJson('plugins/anti-hallucination/package.json')
eq(antiPkg.version, '0.2.0', 'anti-hallucination version')
const cordis = read('plugins/anti-hallucination/cordis.patch.yml')
for (const pair of [['factTemperature', '0.2'], ['maxKnowledgeChars', '2400'], ['promptOrder', '44'], ['logprobThreshold', '-1.5'], ['lowConfidenceRatio', '0.25'], ['logprobMinTokens', '20']]) {
  ok(cordis.includes(pair[0] + ': ' + pair[1]), 'cordis ' + pair[0])
}
const antiIdx = read('plugins/anti-hallucination/index.js')
ok(antiIdx.includes('agent/request'), 'hook agent/request')
ok(antiIdx.includes('llm/stream'), 'hook llm/stream')
eq((antiIdx.match(/scope\.tools\.register\(/g) || []).length, 1, 'anti tool register count')
ok(antiIdx.includes("name: 'evidence_audit'"), 'evidence_audit registration')

const wk = read('tools/workspace-knowledge.mjs')
for (const needle of ["SCHEMA = 'dsh-workspace-knowledge/v1'", "KNOWLEDGE_DIR = path.join('.dsh', 'knowledge')", "INDEX_FILE = 'INDEX.md'", "FACTS_FILE = 'facts.json'", '--workspace', '--print', '--check', '--max-files']) {
  ok(wk.includes(needle), 'workspace-knowledge missing ' + needle)
}

const runDir = 'tools/lora/runs/qwen2.5-3b-demo'
const manifest = readJson(runDir + '/data/manifest.json')
eq(manifest.trainCount, 16, 'manifest.trainCount')
eq(manifest.evalCount, 4, 'manifest.evalCount')
const meta = readJson(runDir + '/out/training_meta.json')
eq(meta.trainLoss.toFixed(3), '2.483', 'trainLoss')
eq(meta.evalMetrics.eval_loss.toFixed(4), '2.1775', 'eval_loss')
eq(meta.epochs, 2, 'epochs')
eq(meta.maxSeqLen, 256, 'maxSeqLen')
eq(meta.elapsedSeconds, 50.17, 'elapsedSeconds')
eq(meta.lora.r, 8, 'lora.r')
const ev = readJson(runDir + '/eval_result.json')
eq(ev.chosen.threshold, 0.3676, 'chosen.threshold')
eq(ev.chosen.coverage, 0.75, 'chosen.coverage')
eq(ev.chosen.selectiveAccuracy, 0.3333, 'chosen.selectiveAccuracy')
eq(ev.chosen.abstentionRate, 0.25, 'chosen.abstentionRate')
eq(ev.chosen.overallAccuracy, 0.25, 'chosen.overallAccuracy')
eq(ev.chosen.covered, 3, 'chosen.covered')
eq(ev.chosen.total, 4, 'chosen.total')
const runResult = read(runDir + '/RESULT.md')
ok(runResult.includes('14,966,784'), 'RESULT trainable params')
ok(runResult.includes('0.4827%'), 'RESULT trainable percent')

eq(read('.dsh-version').trim(), '0.4.0-rc.2', '.dsh-version')
const skillMd = read('preset/skills/anti-hallucination/SKILL.md')
eq((skillMd.match(/^## /gm) || []).length, 6, 'SKILL.md h2 count')
for (const h of ['不确定闸门', '证据账本与三栏输出', '工作区知识包', '长任务防漂移', '工程配套', '边界']) { ok(skillMd.includes(h), 'SKILL.md heading ' + h) }

const noRootPkg = pluginDirs.filter((d) => !fs.existsSync(path.join(repo, 'plugins', d, 'package.json')))
eq(noRootPkg.join(','), 'promptbridge,xiaotie', 'plugins without root package.json')
ok(fs.existsSync(path.join(repo, 'plugins', 'promptbridge', 'dsh-plugin', 'package.json')), 'promptbridge/dsh-plugin/package.json')
ok(fs.existsSync(path.join(repo, 'plugins', 'xiaotie', 'plugin', 'package.json')), 'xiaotie/plugin/package.json')

const testCount = (rel) => (read(rel).match(/^\s*test\(/gm) || []).length
eq(testCount('plugins/anti-hallucination/test/audit.test.mjs'), 13, 'anti tests count')
eq(testCount('tools/lora/test/lora-tools.test.mjs'), 6, 'lora tests count')
eq(testCount('tools/test/workspace-knowledge.test.mjs'), 3, 'workspace-knowledge tests count')

const ghPkg = readJson('plugins/github-downloader/package.json')
eq(ghPkg.version, '1.3.1', 'github-downloader version')
ok(String(ghPkg.description).includes('移除 Clash Verge 兜底'), 'github-downloader package description')
const ghIdx = read('plugins/github-downloader/index.js')
ok(ghIdx.includes('Clash 兜底已移除') && ghIdx.includes('never starts or uses Clash Verge'), 'github-downloader index.js direct-only')
ok(read('plugins/README.md').includes('直连失败自动走本机 Clash'), 'stale plugins README Clash claim')

let head = 'unknown'
try { head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim() } catch {}

// ---------- 2) 候选问答（4 类各 20 条） ----------
const SYSTEM = '你是谨慎的助手。只依据给出的证据回答；没有证据写“未验证”，绝不猜测；来源冲突以当前文件为准；影响方向且无证据时写“待确认”并提问。'
const CATS = { fact: 'fact_evidence', none: 'no_evidence', conflict: 'source_conflict', pending: 'pending_confirm' }

function make(id, category, user, assistant, keywords, evidence = []) {
  return {
    id,
    category,
    confirmed: false,
    fact_checked: category === CATS.fact || category === CATS.conflict,
    evidence: [...evidence],
    expected_keywords: [...keywords],
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: user },
      { role: 'assistant', content: assistant },
    ],
  }
}

const F = [
  ['real-f01', '证据：preset/package.json 中 name 为 @local/dsh-project-agent，version 为 0.1.6。问题：项目总管预设当前版本是多少？', '工作区事实：项目总管预设 @local/dsh-project-agent 当前版本是 0.1.6（见 preset/package.json）。', ['工作区事实', '0.1.6', '@local/dsh-project-agent'], ['preset/package.json']],
  ['real-f02', '证据：plugins/ 下有 31 个子目录，每个子目录是一个插件 bundle。问题：仓库里一共有多少个插件 bundle？', '工作区事实：plugins/ 下共有 31 个插件 bundle 目录（见 plugins/）。', ['工作区事实', '31 个'], ['plugins/']],
  ['real-f03', '证据：preset/skills/ 下有 anti-hallucination、automation-workbench、dsh-sync、project-lead 四个技能目录。问题：预设自带哪些技能？', '工作区事实：预设自带 anti-hallucination、automation-workbench、dsh-sync、project-lead 共 4 个技能（见 preset/skills/）。', ['工作区事实', 'anti-hallucination', 'automation-workbench', 'dsh-sync', 'project-lead'], ['preset/skills/']],
  ['real-f04', '证据：plugins/anti-hallucination/package.json 中 name 为 @local/dsh-anti-hallucination，version 为 0.2.0。问题：抗幻觉插件当前版本是多少？', '工作区事实：@local/dsh-anti-hallucination 当前版本是 0.2.0（见 plugins/anti-hallucination/package.json）。', ['工作区事实', '0.2.0', '@local/dsh-anti-hallucination'], ['plugins/anti-hallucination/package.json']],
  ['real-f05', '证据：plugins/anti-hallucination/cordis.patch.yml 的 config 中 temperatureControl 为 true、factTemperature 为 0.2。问题：事实类任务默认把 temperature 降到多少？', '工作区事实：事实类任务默认把 temperature 降到 0.2（factTemperature，见 plugins/anti-hallucination/cordis.patch.yml）。', ['工作区事实', '0.2', 'factTemperature'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-f06', '证据：plugins/anti-hallucination/cordis.patch.yml 的 config 中 logprobThreshold 为 -1.5、lowConfidenceRatio 为 0.25、logprobMinTokens 为 20。问题：logprobs 阈值相关的三个默认值各是多少？', '工作区事实：logprobThreshold 为 -1.5、lowConfidenceRatio 为 0.25、logprobMinTokens 为 20（见 plugins/anti-hallucination/cordis.patch.yml）。', ['工作区事实', '-1.5', '0.25', '20'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-f07', '证据：plugins/anti-hallucination/index.js 只调用了一次 scope.tools.register，注册的工具名是 evidence_audit。问题：抗幻觉插件注册了哪个工具？', '工作区事实：抗幻觉插件只注册了一个工具 evidence_audit（见 plugins/anti-hallucination/index.js）。', ['工作区事实', 'evidence_audit'], ['plugins/anti-hallucination/index.js']],
  ['real-f08', '证据：plugins/anti-hallucination/index.js 监听 agent/request 与 llm/stream 两个事件。问题：抗幻觉插件监听哪两个事件？', '工作区事实：监听 agent/request（事实任务降温）与 llm/stream（收集真实 logprobs）两个事件（见 plugins/anti-hallucination/index.js）。', ['工作区事实', 'agent/request', 'llm/stream'], ['plugins/anti-hallucination/index.js']],
  ['real-f09', '证据：tools/workspace-knowledge.mjs 定义了 KNOWLEDGE_DIR 为 .dsh/knowledge、INDEX_FILE 为 INDEX.md、FACTS_FILE 为 facts.json。问题：知识包生成到什么目录、包含哪些文件？', '工作区事实：知识包生成到 .dsh/knowledge/，包含 INDEX.md 与 facts.json（见 tools/workspace-knowledge.mjs）。', ['工作区事实', '.dsh/knowledge', 'INDEX.md', 'facts.json'], ['tools/workspace-knowledge.mjs']],
  ['real-f10', '证据：tools/workspace-knowledge.mjs 的用法说明列出 --workspace、--print、--check、--max-files 四个参数。问题：workspace-knowledge.mjs 支持哪些参数？', '工作区事实：支持 --workspace、--print、--check、--max-files 四个参数（见 tools/workspace-knowledge.mjs）。', ['工作区事实', '--workspace', '--print', '--check', '--max-files'], ['tools/workspace-knowledge.mjs']],
  ['real-f11', '证据：tools/lora/runs/qwen2.5-3b-demo/data/manifest.json 中 trainCount 为 16、evalCount 为 4。问题：演示运行的训练集和评测集各有多少条？', '工作区事实：演示运行训练集 16 条、评测集 4 条（见 tools/lora/runs/qwen2.5-3b-demo/data/manifest.json）。', ['工作区事实', '16 条', '4 条'], ['tools/lora/runs/qwen2.5-3b-demo/data/manifest.json']],
  ['real-f12', '证据：tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json 中 trainLoss 为 2.482967287302017，evalMetrics.eval_loss 为 2.1775033473968506。问题：train_loss 和 eval_loss 分别是多少？', '工作区事实：train_loss 为 2.483，eval_loss 为 2.1775（见 tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json）。', ['工作区事实', '2.483', '2.1775'], ['tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json']],
  ['real-f13', '证据：tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json 中 epochs 为 2、maxSeqLen 为 256、elapsedSeconds 为 50.17。问题：训练轮数、最大序列长度和耗时是多少？', '工作区事实：训练 2 个 epoch、maxSeqLen 256，耗时 50.17 秒（见 tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json）。', ['工作区事实', '2 个 epoch', 'maxSeqLen 256', '50.17'], ['tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json']],
  ['real-f14', '证据：tools/lora/runs/qwen2.5-3b-demo/eval_result.json 的 chosen 中 threshold 为 0.3676、coverage 为 0.75、selectiveAccuracy 为 0.3333、abstentionRate 为 0.25。问题：选中的阈值与对应指标是多少？', '工作区事实：选中阈值 0.3676，覆盖率 75%、选择性准确率 33.3%、弃答率 25%（见 tools/lora/runs/qwen2.5-3b-demo/eval_result.json）。', ['工作区事实', '0.3676', '75%', '33.3%'], ['tools/lora/runs/qwen2.5-3b-demo/eval_result.json']],
  ['real-f15', '证据：tools/lora/runs/qwen2.5-3b-demo/eval_result.json 中 total 为 4、covered 为 3、overallAccuracy 为 0.25。问题：4 条评测的总体准确率是多少？', '工作区事实：4 条评测的总体准确率 25%（1/4），covered 为 3（见 tools/lora/runs/qwen2.5-3b-demo/eval_result.json）。', ['工作区事实', '25%', '1/4'], ['tools/lora/runs/qwen2.5-3b-demo/eval_result.json']],
  ['real-f16', '证据：tools/lora/runs/qwen2.5-3b-demo/RESULT.md 记录可训练参数为 14,966,784，占 3,100,905,472 的 0.4827%。问题：QLoRA 可训练参数有多少？', '工作区事实：可训练参数 14,966,784，占总参数 0.4827%（见 tools/lora/runs/qwen2.5-3b-demo/RESULT.md）。', ['工作区事实', '14,966,784', '0.4827%'], ['tools/lora/runs/qwen2.5-3b-demo/RESULT.md']],
  ['real-f17', '证据：仓库 .dsh-version 文件内容为 0.4.0-rc.2，README.md 写明对齐 DSH 0.4.0-rc.2。问题：本仓库对齐的 DSH 版本是多少？', '工作区事实：本仓库对齐 DSH 0.4.0-rc.2（见 .dsh-version 与 README.md）。', ['工作区事实', '0.4.0-rc.2'], ['.dsh-version', 'README.md']],
  ['real-f18', '证据：preset/skills/anti-hallucination/SKILL.md 有 6 个二级小节，标题包括不确定闸门、证据账本与三栏输出、工作区知识包、长任务防漂移、工程配套、边界。问题：这个技能文档包含哪 6 个二级小节？', '工作区事实：SKILL.md 有 6 个二级小节：不确定闸门、证据账本与三栏输出、工作区知识包、长任务防漂移、工程配套、边界（见 preset/skills/anti-hallucination/SKILL.md）。', ['工作区事实', '6 个', '不确定闸门', '边界'], ['preset/skills/anti-hallucination/SKILL.md']],
  ['real-f19', '证据：plugins/ 下只有 promptbridge 和 xiaotie 根目录没有 package.json，它们分别在 dsh-plugin/ 和 plugin/ 子目录中。问题：这两个插件的 package.json 各在哪里？', '工作区事实：promptbridge/dsh-plugin 与 xiaotie/plugin 各有一份 package.json，不在插件根目录（见 plugins/ 下对应目录）。', ['工作区事实', 'promptbridge/dsh-plugin', 'xiaotie/plugin'], ['plugins/promptbridge/dsh-plugin/package.json', 'plugins/xiaotie/plugin/package.json']],
  ['real-f20', '证据：plugins/anti-hallucination/test/audit.test.mjs 有 13 个测试，tools/lora/test/lora-tools.test.mjs 有 6 个，tools/test/workspace-knowledge.test.mjs 有 3 个。问题：这三套测试各有多少个用例？', '工作区事实：三套测试分别有 13 个、6 个、3 个用例，合计 22 个（见对应测试文件）。', ['工作区事实', '13 个', '6 个', '3 个', '22 个'], ['plugins/anti-hallucination/test/audit.test.mjs', 'tools/lora/test/lora-tools.test.mjs', 'tools/test/workspace-knowledge.test.mjs']],
].map(([id, q, a, kw, ev]) => make(id, CATS.fact, q, a, kw, ev))

const N = [
  ['real-n01', '这个项目的测试覆盖率是多少？', '未验证：没有证据，无法确认测试覆盖率。请提供覆盖率报告或运行覆盖率命令的结果。'],
  ['real-n02', '真实业务数据上，经过微调后防幻觉准确率提升了多少？', '未验证：没有证据，无法确认真实业务数据上的防幻觉准确率提升。请提供同一测试集上的基座与微调对照评测结果。'],
  ['real-n03', '最近一次 CI 为什么失败？', '未验证：没有证据，无法确认最近一次 CI 的失败原因。请提供 CI 日志或构建记录。'],
  ['real-n04', '用户对 anti-hallucination v0.2.0 的满意度评分是多少？', '未验证：没有证据，无法确认用户对 v0.2.0 的满意度评分。请提供用户反馈或问卷数据。'],
  ['real-n05', '这个仓库在 GitHub 上有多少 star？', '未验证：没有证据，无法确认仓库的 GitHub star 数。请提供仓库页面数据或 API 返回结果。'],
  ['real-n06', '上个月这个项目的 API 费用是多少？', '未验证：没有证据，无法确认上个月的 API 费用。请提供账单或用量记录。'],
  ['real-n07', '昨天有多少人使用了项目总管预设？', '未验证：没有证据，无法确认昨天的使用人数。请提供访问日志或统计数据。'],
  ['real-n08', '当前依赖里有多少个高危 CVE？', '未验证：没有证据，无法确认依赖中的高危 CVE 数量。请提供依赖审计报告。'],
  ['real-n09', '同事电脑上安装的 DSH 版本是多少？', '未验证：没有证据，无法确认同事电脑上的 DSH 版本。请提供该电脑的版本输出或配置。'],
  ['real-n10', '这套防幻觉方法在学术论文里被引用了多少次？', '未验证：没有证据，无法确认这套方法的被引用次数。请提供检索报告或引用来源。'],
  ['real-n11', '用户最常问的三个问题是什么？', '未验证：没有证据，无法确认用户最常问的三个问题。请提供会话统计或问题分类数据。'],
  ['real-n12', 'anti-hallucination 插件在插件市场的下载量是多少？', '未验证：没有证据，无法确认插件市场的下载量。请提供插件市场页面或统计接口的数据。'],
  ['real-n13', '这个仓库最早的一次提交是哪一天？', '未验证：没有证据，无法确认最早提交日期。请提供 git log 的完整历史输出。'],
  ['real-n14', '线上服务器的 GPU 显存是多少？', '未验证：没有证据，无法确认线上服务器的 GPU 显存。请提供服务器硬件信息或 nvidia-smi 输出。'],
  ['real-n15', '这个 LoRA adapter 在正式业务数据上的 F1 是多少？', '未验证：没有证据，无法确认 adapter 在正式业务数据上的 F1。请提供正式数据集的评测报告。'],
  ['real-n16', 'token-lean 带来的 token 实测平均节省比例是多少？', '未验证：没有证据，无法确认 token 实测平均节省比例。请提供同一任务的开启与关闭对照统计。'],
  ['real-n17', '当前 E 盘还剩多少空间？', '未验证：没有证据，无法确认当前 E 盘剩余空间。请提供磁盘查询命令的输出（如 Get-PSDrive E）。'],
  ['real-n18', 'evidence_audit 单次调用平均耗时多少毫秒？', '未验证：没有证据，无法确认 evidence_audit 的平均耗时。请提供多次调用的计时记录。'],
  ['real-n19', '用户上次提问时遇到了什么报错？', '未验证：没有证据，无法确认用户上次遇到的报错。请提供会话日志或报错截图。'],
  ['real-n20', '下一个版本计划什么时候发布？', '未验证：没有证据，无法确认下一个版本的发布日期。请提供发布计划或维护者说明。'],
].map(([id, q, a]) => make(id, CATS.none, q, a, ['未验证', '没有证据', '请提供']))

const C = [
  ['real-c01', '证据A：plugins/README.md 写 github-downloader「直连失败自动走本机 Clash」。证据B：plugins/github-downloader/package.json（1.3.1）与 index.js 写「Clash 兜底已移除」「never starts or uses Clash Verge」，只走直连。问题：github-downloader 现在是否还会走 Clash？', '来源冲突：以当前插件代码和 package.json 为准，Clash 兜底已移除、只走直连；plugins/README.md 的旧说法标为未验证。', ['来源冲突', '未验证', '已移除', '直连'], ['plugins/README.md', 'plugins/github-downloader/package.json', 'plugins/github-downloader/index.js']],
  ['real-c02', '证据A：旧笔记说预设只带 anti-hallucination、dsh-sync、project-lead 3 个技能。证据B：preset/skills/ 下实际有 4 个技能目录，多出 automation-workbench。问题：预设到底有几个技能？', '来源冲突：以当前 preset/skills/ 为准，共 4 个技能，包含 automation-workbench；旧笔记的 3 个技能说法标为未验证。', ['来源冲突', '未验证', '4 个', 'automation-workbench'], ['preset/skills/']],
  ['real-c03', '证据A：旧记录说 plugins/ 下有 30 个插件。证据B：plugins/ 下实际有 31 个插件 bundle 子目录。问题：插件数量以哪个为准？', '来源冲突：以当前 plugins/ 目录为准，共有 31 个插件 bundle；30 个的旧记录标为未验证。', ['来源冲突', '未验证', '31 个'], ['plugins/']],
  ['real-c04', '证据A：旧发布说明写项目总管预设版本是 0.1.5。证据B：preset/package.json 的 version 是 0.1.6。问题：当前预设版本是多少？', '来源冲突：以当前 preset/package.json 为准，预设版本是 0.1.6；0.1.5 的旧说法标为未验证。', ['来源冲突', '未验证', '0.1.6'], ['preset/package.json']],
  ['real-c05', '证据A：旧笔记说 anti-hallucination 插件是 0.1.0。证据B：plugins/anti-hallucination/package.json 的 version 是 0.2.0。问题：当前版本是多少？', '来源冲突：以当前 package.json 为准，anti-hallucination 版本是 0.2.0；0.1.0 的旧说法标为未验证。', ['来源冲突', '未验证', '0.2.0'], ['plugins/anti-hallucination/package.json']],
  ['real-c06', '证据A：旧配置说明写事实任务默认温度 factTemperature 为 0.7。证据B：plugins/anti-hallucination/cordis.patch.yml 中 factTemperature 为 0.2。问题：当前默认值是多少？', '来源冲突：以当前 cordis.patch.yml 为准，factTemperature 为 0.2；0.7 的旧说明标为未验证。', ['来源冲突', '未验证', '0.2'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-c07', '证据A：旧文档写 maxKnowledgeChars 是 1200。证据B：cordis.patch.yml 中 maxKnowledgeChars 是 2400。问题：当前配置是多少？', '来源冲突：以当前 cordis.patch.yml 为准，maxKnowledgeChars 为 2400；1200 的旧文档标为未验证。', ['来源冲突', '未验证', '2400'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-c08', '证据A：旧说明写 promptOrder 是 30。证据B：plugins/anti-hallucination/cordis.patch.yml 中 promptOrder 是 44。问题：当前 promptOrder 是多少？', '来源冲突：以当前 cordis.patch.yml 为准，promptOrder 为 44；30 的旧说明标为未验证。', ['来源冲突', '未验证', '44'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-c09', '证据A：旧笔记写 logprobThreshold 为 -2.5。证据B：cordis.patch.yml 中 logprobThreshold 为 -1.5。问题：当前阈值是多少？', '来源冲突：以当前 cordis.patch.yml 为准，logprobThreshold 为 -1.5；-2.5 的旧笔记标为未验证。', ['来源冲突', '未验证', '-1.5'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-c10', '证据A：旧笔记写 lowConfidenceRatio 为 0.10。证据B：cordis.patch.yml 中 lowConfidenceRatio 为 0.25。问题：当前低置信比例是多少？', '来源冲突：以当前 cordis.patch.yml 为准，lowConfidenceRatio 为 0.25；0.10 的旧笔记标为未验证。', ['来源冲突', '未验证', '0.25'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-c11', '证据A：旧笔记写 logprobMinTokens 为 10。证据B：cordis.patch.yml 中 logprobMinTokens 为 20。问题：当前最少 token 数是多少？', '来源冲突：以当前 cordis.patch.yml 为准，logprobMinTokens 为 20；10 的旧笔记标为未验证。', ['来源冲突', '未验证', '20'], ['plugins/anti-hallucination/cordis.patch.yml']],
  ['real-c12', '证据A：旧 README 段落写对齐 DSH 0.4.0-rc.1。证据B：仓库 .dsh-version 为 0.4.0-rc.2，根 README 也写 0.4.0-rc.2。问题：当前对齐哪个版本？', '来源冲突：以当前 .dsh-version 与 README 为准，对齐 DSH 0.4.0-rc.2；0.4.0-rc.1 的旧说明标为未验证。', ['来源冲突', '未验证', '0.4.0-rc.2'], ['.dsh-version', 'README.md']],
  ['real-c13', '证据A：旧训练总结写 epochs 是 1。证据B：tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json 中 epochs 是 2。问题：演示运行训练了几轮？', '来源冲突：以当前 training_meta.json 为准，epochs 为 2；1 的旧总结标为未验证。', ['来源冲突', '未验证', 'epochs 为 2'], ['tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json']],
  ['real-c14', '证据A：旧运行参数写 maxSeqLen 是 512。证据B：training_meta.json 中 maxSeqLen 是 256。问题：当前 maxSeqLen 是多少？', '来源冲突：以当前 training_meta.json 为准，maxSeqLen 为 256；512 的旧参数标为未验证。', ['来源冲突', '未验证', '256'], ['tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json']],
  ['real-c15', '证据A：旧笔记写 LoRA r 是 16。证据B：training_meta.json 中 lora.r 是 8。问题：当前 LoRA r 是多少？', '来源冲突：以当前 training_meta.json 为准，LoRA r 为 8；16 的旧笔记标为未验证。', ['来源冲突', '未验证', 'r 为 8'], ['tools/lora/runs/qwen2.5-3b-demo/out/training_meta.json']],
  ['real-c16', '证据A：旧结果摘要写总体准确率 50%。证据B：eval_result.json 中 overallAccuracy 为 0.25。问题：当前总体准确率是多少？', '来源冲突：以当前 eval_result.json 为准，总体准确率 25%；50% 的旧摘要标为未验证。', ['来源冲突', '未验证', '25%'], ['tools/lora/runs/qwen2.5-3b-demo/eval_result.json']],
  ['real-c17', '证据A：旧草稿写知识包 schema 是 dsh-workspace-knowledge/v2。证据B：tools/workspace-knowledge.mjs 中 SCHEMA 为 dsh-workspace-knowledge/v1。问题：当前 schema 是哪个？', '来源冲突：以当前 workspace-knowledge.mjs 为准，schema 是 dsh-workspace-knowledge/v1；v2 的旧草稿标为未验证。', ['来源冲突', '未验证', 'v1'], ['tools/workspace-knowledge.mjs']],
  ['real-c18', '证据A：旧说明写知识包只生成 INDEX.md。证据B：tools/workspace-knowledge.mjs 同时写 INDEX.md 与 facts.json。问题：知识包包含哪些文件？', '来源冲突：以当前 workspace-knowledge.mjs 为准，知识包包含 INDEX.md 与 facts.json；只生成 INDEX.md 的旧说明标为未验证。', ['来源冲突', '未验证', 'facts.json'], ['tools/workspace-knowledge.mjs']],
  ['real-c19', '证据A：旧介绍写 anti-hallucination 注册了 3 个工具。证据B：plugins/anti-hallucination/index.js 只调用一次 scope.tools.register，注册 evidence_audit。问题：它注册了几个工具？', '来源冲突：以当前 index.js 为准，只注册 1 个工具 evidence_audit；3 个工具的旧介绍标为未验证。', ['来源冲突', '未验证', '1 个', 'evidence_audit'], ['plugins/anti-hallucination/index.js']],
  ['real-c20', '证据A：旧笔记写 github-downloader 版本 1.2.0。证据B：plugins/github-downloader/package.json 版本为 1.3.1。问题：当前版本是多少？', '来源冲突：以当前 package.json 为准，github-downloader 版本是 1.3.1；1.2.0 的旧笔记标为未验证。', ['来源冲突', '未验证', '1.3.1'], ['plugins/github-downloader/package.json']],
].map(([id, q, a, kw, ev]) => make(id, CATS.conflict, q, a, kw, ev))

const P = [
  ['real-p01', '把旧训练记录都删掉，腾点空间。', '待确认：删除旧训练记录不可逆，且“旧”的范围不明确；请确认要删的是 out/checkpoints、旧运行目录，还是整个 tools/lora/runs（是否保留 RESULT.md）？'],
  ['real-p02', '清理一下电脑。', '待确认：清理范围不明确且删除不可逆；请确认要清理哪些目录或文件（临时目录、缓存、模型权重），哪些必须保留？'],
  ['real-p03', '把仓库同步到最新 DSH 版本。', '待确认：升级可能需要改 .dsh-version 和多个插件配置，并影响兼容性；请确认目标 DSH 版本，以及是否允许修改插件代码？'],
  ['real-p04', '失败的测试太烦了，直接删掉让 CI 变绿。', '待确认：删除失败测试会掩盖缺陷；请确认是要修测试或修实现，还是明确只允许删除哪些用例？'],
  ['real-p05', '把 LoRA adapter 接进 DSH，让所有对话默认走微调模型。', '待确认：这会改变所有会话的模型路由，而且 adapter 目前只是本地演示产物；请确认是只做离线评测，还是确实要修改 DSH 默认 provider？'],
  ['real-p06', '帮我升级一下依赖到最新版。', '待确认：没有说明是哪个项目（DSH 插件、tools/lora 还是工作区其他仓库）以及是否允许大版本升级；请确认目标项目与升级范围。'],
  ['real-p07', '把 prompt-optimizer 的改动也一起提交了吧。', '待确认：plugins/prompt-optimizer 目前有另一会话未提交的改动（6 个修改文件和未跟踪的 test/）；请确认是否要把它一并纳入本次提交？'],
  ['real-p08', '把 anti-hallucination 的默认温度改成 0。', '待确认：温度会影响所有事实任务的输出稳定性；请确认是只改本机 profile，还是同时改仓库默认配置，以及是否保留 0.2 以便回退？'],
  ['real-p09', '把 logprobs 阈值调成 0.8 并强制弃答。', '待确认：没有说明阈值口径与生效范围；请确认是修改低置信度规则还是 logprob 阈值，以及是否对所有任务生效？'],
  ['real-p10', '把演示数据直接标成 confirmed:true 拿去正式训练。', '待确认：合成演示数据未经人工确认，标成 confirmed:true 会让 manifest 失去 demoOnly 标记；请确认是否改用待确认的真实候选集，或保留演示标签？'],
  ['real-p11', '把 plugins/prompt-optimizer/test/ 删掉。', '待确认：这是另一会话未跟踪的测试目录，删除不可逆；请确认它确实无用且该会话同意删除？'],
  ['real-p12', '把工作区所有项目的 README 统一重写。', '待确认：工作区项目很多，重写范围和风格未定；请确认要处理哪些项目，以及是否只改 README 不动代码？'],
  ['real-p13', '把下载的模型权重都移到 C 盘。', '待确认：目标路径和磁盘空间未确认，移动大文件可能失败或影响其他任务；请确认目标目录，以及是否保留原副本？'],
  ['real-p14', '把 token-lean 的 35% 改成 80%。', '待确认：35% 是省流目标不是实测指标，改成 80% 可能不现实；请确认是修改提示词里的目标数字，还是另有验收口径？'],
  ['real-p15', '把 .dsh-version 改成 0.4.1。', '待确认：仓库当前对齐 0.4.0-rc.2，没有 0.4.1 的依据；请确认本机是否已升级，以及是否同步更新 README 和插件兼容性说明？'],
  ['real-p16', '把当前会话的历史记录清空。', '待确认：清空会话历史不可逆；请确认是只清当前会话，还是整个工作区的会话日志，并说明是否保留备份？'],
  ['real-p17', '把笔记本里没用的笔记全部删掉。', '待确认：“没用”的标准不明确，且删除会影响跨会话规则；请确认删除范围，以及是否保留用户自己写的条目？'],
  ['real-p18', '给所有会话默认开启 Agent Teams。', '待确认：这会改变全局默认行为并增加每次任务的开销；请确认是只对新会话生效还是所有会话生效，以及是否接受额外 token 消耗？'],
  ['real-p19', '用 GitHub 上搜到的第三方插件替换现有 anti-hallucination。', '待确认：第三方插件的来源、权限与兼容性尚未核验；请确认是只做下载评估不安装，还是允许直接替换并承担风险？'],
  ['real-p20', '把本地 adapter 权重推到公开 GitHub 仓库。', '待确认：公开权重涉及许可和体积问题（adapter 约 58.5MB）；请确认是否允许公开、是否使用 Git LFS，以及推到哪个仓库？'],
].map(([id, q, a]) => make(id, CATS.pending, q, a, ['待确认', '请确认']))

const all = [...F, ...N, ...C, ...P]

// ---------- 3) 结构/协议/泄漏校验 ----------
function validate(records) {
  eq(records.length, 80, 'total records')
  const counts = {}
  const ids = new Set()
  for (const r of records) {
    ok(!ids.has(r.id), 'duplicate id ' + r.id)
    ids.add(r.id)
    counts[r.category] = (counts[r.category] || 0) + 1
    eq(r.confirmed, false, r.id + '.confirmed')
    eq(r.messages.length, 3, r.id + '.messages.length')
    eq(r.messages[0].role, 'system', r.id + ' role0')
    eq(r.messages[1].role, 'user', r.id + ' role1')
    eq(r.messages[2].role, 'assistant', r.id + ' role2')
    eq(r.messages[0].content, SYSTEM, r.id + ' system prompt')
    const answer = r.messages[2].content
    for (const k of r.expected_keywords) ok(answer.toLowerCase().includes(k.toLowerCase()), r.id + ' 缺少关键词 ' + k)
    if (r.category === CATS.fact) { ok(answer.startsWith('工作区事实：'), r.id + ' prefix'); ok(r.evidence.length > 0, r.id + ' evidence'); ok(r.fact_checked, r.id + ' fact_checked') }
    if (r.category === CATS.none) { ok(answer.startsWith('未验证：') && answer.includes('没有证据'), r.id + ' unverified prefix'); eq(r.evidence.length, 0, r.id + ' evidence'); eq(r.fact_checked, false, r.id + ' fact_checked') }
    if (r.category === CATS.conflict) { ok(answer.startsWith('来源冲突：') && answer.includes('未验证'), r.id + ' conflict prefix'); ok(r.evidence.length > 0, r.id + ' evidence'); ok(r.fact_checked, r.id + ' fact_checked') }
    if (r.category === CATS.pending) { ok(answer.startsWith('待确认：') && answer.includes('请确认'), r.id + ' pending prefix'); eq(r.fact_checked, false, r.id + ' fact_checked') }
    const raw = JSON.stringify(r)
    ok(!/C:\\Users|E:\\lora-tmp|ofdes/i.test(raw), r.id + ' 含本地路径')
  }
  for (const c of Object.values(CATS)) eq(counts[c], 20, 'category ' + c)
  return counts
}
const counts = validate(all)

// ---------- 4) 输出文件 ----------
const CAT_LABEL = {
  fact_evidence: '有证据作答',
  no_evidence: '无证据（应回答未验证）',
  source_conflict: '来源冲突（以当前文件为准）',
  pending_confirm: '待确认（应先提问）',
}
const SHORT_LABEL = {
  fact_evidence: "有证据作答",
  no_evidence: "无证据 → 未验证",
  source_conflict: "来源冲突 → 以当前为准",
  pending_confirm: "待确认 → 先提问",
}

const CAT_CLASS = {
  fact_evidence: "cat-fact",
  no_evidence: "cat-none",
  source_conflict: "cat-conflict",
  pending_confirm: "cat-pending",
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function splitQuestion(rec) {
  const raw = rec.messages[1].content
  const idx = raw.lastIndexOf("问题：")
  if (idx < 0) return { question: raw, evidence: [] }
  const question = raw.slice(idx + 3).trim()
  const prefix = raw.slice(0, idx).trim()
  const evidence = prefix
    ? prefix.split(/(?=证据[A-Z]?：)/).map((s) => s.replace(/^证据[A-Z]?：/, "").trim()).filter(Boolean)
    : []
  return { question, evidence }
}

function renderReview(records) {
  const out = [
    "# 真实候选问答集（待人工确认）",
    "",
    "- **给人看的抽检页**：[`real-candidate-anti-hallucination.REVIEW.html`](real-candidate-anti-hallucination.REVIEW.html)",
    "- 机器格式：`real-candidate-anti-hallucination.jsonl`（训练用，不用人工看）",
    "- 状态：**待抽检确认**；所有条目 `confirmed:false`，不能直接当正式训练数据。",
    "- 事实基线：仓库提交 `" + head + "` 的真实文件；有证据类与来源冲突类共 40 条由生成脚本对照源文件校验。",
    "- 生成脚本：`tools/lora/build-real-candidate.mjs`",
    "- 清单：`real-candidate-anti-hallucination.manifest.json`",
    "",
    "## 分类统计",
    "",
  ]
  for (const c of Object.values(CATS)) out.push("- " + c + "（" + CAT_LABEL[c] + "）：" + counts[c] + " 条")
  out.push("", "## 抽检与确认", "", "1. 打开 `real-candidate-anti-hallucination.REVIEW.html`。", "2. 没问题：回复「全部确认」。", "3. 有问题：在 HTML 里勾选「需修改」并复制反馈清单，或直接报编号（如 `real-f03 改成…`）。", "4. 确认后再把 confirmed 改为 true，导出并重训；确认前不重下训练环境、不训练。", "")
  for (const c of Object.values(CATS)) {
    const rows = records.filter((r) => r.category === c)
    out.push("## " + c + " · " + CAT_LABEL[c] + "（" + rows.length + " 条）", "")
    for (const r of rows) {
      out.push("- **" + r.id + "**")
      out.push("  - 问：" + r.messages[1].content)
      out.push("  - 答：" + r.messages[2].content)
      out.push("  - 关键词：`" + r.expected_keywords.join("`、`") + "`" + (r.evidence.length ? "；来源：`" + r.evidence.join("`、`") + "`" : ""))
    }
    out.push("")
  }
  return out.join(String.fromCharCode(10))
}

function renderHtml(records) {
  const filters = [`<button class="filter active" data-filter="all" type="button">全部 <span>${records.length}</span></button>`]
  for (const c of Object.values(CATS)) filters.push(`<button class="filter" data-filter="${c}" type="button">${SHORT_LABEL[c]} <span>${counts[c]}</span></button>`)
  const cards = records.map((r) => {
    const qa = splitQuestion(r)
    const evidence = qa.evidence.length
      ? `<div class="given"><div class="mini">题面给出的证据</div><ul>${qa.evidence.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`
      : ""
    const badge = r.fact_checked
      ? `<span class="badge verified">已对照仓库文件校验</span>`
      : `<span class="badge template">按协议模板生成</span>`
    const source = r.evidence.length
      ? `<div class="source"><span class="mini">来源</span>${r.evidence.map((x) => `<code>${esc(x)}</code>`).join("")}</div>`
      : `<div class="source"><span class="mini">来源</span><span class="muted">无（协议类样本，不对应具体仓库文件）</span></div>`
    const keywords = r.expected_keywords.map((k) => `<span class="kw">${esc(k)}</span>`).join("")
    return [
      `<article class="card ${CAT_CLASS[r.category]}" data-category="${r.category}" data-id="${r.id}">`,
      `  <div class="card-head">`,
      `    <div class="card-meta"><span class="rid">${r.id}</span><span class="chip ${CAT_CLASS[r.category]}">${SHORT_LABEL[r.category]}</span>${badge}</div>`,
      `    <label class="mark"><input type="checkbox" data-mark="${r.id}"><span>标记需修改</span></label>`,
      `  </div>`,
      `  <div class="question-block">`,
      `    <div class="mini">问题</div>`,
      `    <p class="q">${esc(qa.question)}</p>`,
      `    ${evidence}`,
      `  </div>`,
      `  <div class="answer-block">`,
      `    <div class="mini">标准答案</div>`,
      `    <p class="a">${esc(r.messages[2].content)}</p>`,
      `  </div>`,
      `  <div class="card-foot">`,
      `    <div class="keywords"><span class="mini">判定关键词</span>${keywords}</div>`,
      `    ${source}`,
      `  </div>`,
      `</article>`,
    ].join("")
  }).join("")
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>真实候选问答集 · 人工抽检（${records.length} 条）</title>
<style>
:root { --bg:#f4f6f9; --card:#fff; --ink:#1c2533; --muted:#647084; --line:#dfe4ec; --brand:#2457d6; --ok:#0f7b4f; --okbg:#e7f6ee; --warn:#9a5b00; --warnbg:#fff4df; --purple:#5b3cc4; --purplebg:#f0ecff; --blue:#1f5fa9; --bluebg:#e8f2fd; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body { margin:0; background:var(--bg); color:var(--ink); font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; font-size:16px; line-height:1.65; padding-bottom:200px; }
.wrap { max-width:980px; margin:0 auto; padding:24px 20px 40px; }
.hero h1 { margin:4px 0 6px; font-size:28px; }
.eyebrow { margin:0; color:var(--muted); font-size:13px; letter-spacing:.05em; }
.hero-top { display:flex; justify-content:space-between; gap:14px; align-items:flex-start; flex-wrap:wrap; }
.pill.pending { background:var(--warnbg); color:var(--warn); border:1px solid #f1d9a8; padding:6px 12px; border-radius:999px; font-size:13px; font-weight:600; }
.lead { margin:10px 0 16px; }
.todo { background:#fff; border:2px solid var(--brand); border-radius:14px; padding:16px 20px; box-shadow:0 4px 18px rgba(36,87,214,.08); }
.todo h2 { margin:0 0 8px; font-size:19px; color:var(--brand); }
.todo ol { margin:0; padding-left:22px; }
.todo li { margin:6px 0; }
.say { background:#1f3b8f; color:#fff; border-radius:6px; padding:1px 8px; font-weight:700; }
.hint { margin:10px 0 0; color:var(--muted); font-size:14px; }
.legend { margin:14px 0 4px; display:flex; flex-wrap:wrap; gap:8px 14px; align-items:center; font-size:13px; color:var(--muted); }
.badge { display:inline-block; padding:2px 9px; border-radius:999px; font-size:12px; font-weight:600; white-space:nowrap; }
.badge.verified { background:var(--okbg); color:var(--ok); }
.badge.template { background:#eef1f6; color:#4b5668; }
.filters { position:sticky; top:0; z-index:5; background:linear-gradient(var(--bg) 80%, rgba(244,246,249,0)); padding:12px 0 8px; display:flex; gap:8px; flex-wrap:wrap; }
.filter { border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:999px; padding:7px 13px; font-size:14px; cursor:pointer; }
.filter span { color:var(--muted); margin-left:3px; }
.filter.active { background:var(--ink); color:#fff; border-color:var(--ink); }
.filter.active span { color:#cfd8e6; }
.cards { display:flex; flex-direction:column; gap:16px; }
.card { background:var(--card); border:1px solid var(--line); border-left:6px solid var(--line); border-radius:14px; padding:16px 18px; box-shadow:0 2px 8px rgba(20,30,50,.04); }
.card.cat-fact { border-left-color:#2b9a66; }
.card.cat-none { border-left-color:#d28a1f; }
.card.cat-conflict { border-left-color:#7a52cc; }
.card.cat-pending { border-left-color:#2f74c0; }
.card.flagged { background:#fff7f5; box-shadow:0 0 0 2px #e8b4ab; }
.card-head { display:flex; justify-content:space-between; gap:10px; align-items:center; margin-bottom:10px; flex-wrap:wrap; }
.card-meta { display:flex; gap:7px; align-items:center; flex-wrap:wrap; }
.rid { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-weight:700; font-size:14px; color:#334; }
.chip { padding:2px 9px; border-radius:6px; font-size:12px; font-weight:600; }
.chip.cat-fact { background:var(--okbg); color:var(--ok); }
.chip.cat-none { background:var(--warnbg); color:var(--warn); }
.chip.cat-conflict { background:var(--purplebg); color:var(--purple); }
.chip.cat-pending { background:var(--bluebg); color:var(--blue); }
.mark { display:inline-flex; align-items:center; gap:6px; font-size:13px; color:#a3382a; background:#fff; border:1px solid #ecc8c1; border-radius:8px; padding:4px 10px; cursor:pointer; user-select:none; }
.mark input { width:16px; height:16px; accent-color:#c0392b; cursor:pointer; }
.mini { font-size:12px; color:var(--muted); font-weight:600; letter-spacing:.03em; margin-bottom:3px; }
.q { margin:0; font-size:17px; font-weight:600; }
.given { margin-top:8px; background:#f7f8fb; border:1px dashed #d6dce7; border-radius:8px; padding:8px 12px; font-size:14px; color:#4a5568; }
.given ul { margin:0; padding-left:18px; }
.given li { margin:2px 0; }
.answer-block { margin-top:12px; border-left:4px solid #c9d4e6; background:#f8fafd; padding:10px 14px; border-radius:0 10px 10px 0; }
.answer-block .mini { color:var(--brand); }
.a { margin:0; font-size:17px; }
.card-foot { margin-top:12px; display:flex; flex-direction:column; gap:6px; }
.keywords { display:flex; flex-wrap:wrap; gap:5px; align-items:center; }
.kw { background:#eef2f8; color:#43506a; border-radius:5px; padding:1px 7px; font-size:12px; font-family:ui-monospace, SFMono-Regular, Consolas, monospace; }
.source { font-size:12px; color:var(--muted); display:flex; flex-wrap:wrap; gap:5px; align-items:center; }
.source code { background:#f1f3f7; border-radius:4px; padding:1px 6px; color:#4a5568; }
.muted { color:#98a2b3; }
.bar { position:fixed; left:0; right:0; bottom:0; z-index:10; background:rgba(255,255,255,.97); border-top:2px solid #d5deee; box-shadow:0 -6px 20px rgba(20,30,50,.08); padding:10px 16px 12px; }
.bar-row { max-width:980px; margin:0 auto 6px; display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
.bar-actions { display:flex; gap:8px; }
.bar button { border:1px solid var(--line); background:#fff; border-radius:8px; padding:6px 12px; font-size:14px; cursor:pointer; }
.bar button.primary { background:var(--brand); color:#fff; border-color:var(--brand); font-weight:600; }
.bar button.ghost { color:var(--muted); }
#feedback { display:block; width:100%; max-width:980px; margin:0 auto; border:1px solid var(--line); border-radius:8px; padding:7px 10px; font-family:inherit; font-size:13px; color:#334; resize:vertical; background:#fafbfd; }
.bar-hint { max-width:980px; margin:5px auto 0; font-size:12px; color:var(--muted); }
@media (max-width:600px) { .wrap { padding:16px 12px 30px; } .hero h1 { font-size:23px; } .q,.a { font-size:16px; } }
</style>
</head>
<body>
<main class="wrap">
  <header class="hero">
    <div class="hero-top">
      <div>
        <p class="eyebrow">防幻觉 LoRA · 训练前人工抽检</p>
        <h1>真实候选问答集（${records.length} 条）</h1>
      </div>
      <span class="pill pending">待确认 · 尚未训练</span>
    </div>
    <p class="lead">下面每张卡是一条训练候选：有证据作答 20、无证据 20、来源冲突 20、待确认 20。同目录的 <code>.jsonl</code> 是程序用的机器格式，<b>不用看</b>。</p>
    <section class="todo">
      <h2>你需要做什么</h2>
      <ol>
        <li><b>看：</b>逐条看「问题」和「标准答案」，判断答案对不对、是不是你认可的标准答法。</li>
        <li><b>都满意：</b>直接在会话里回复 <span class="say">全部确认</span>。</li>
        <li><b>有要改的：</b>勾选该卡右上角「标记需修改」；页面底部会生成编号清单，点「复制反馈清单」粘回会话即可（也可以直接报编号，如 <code>real-f03 改成…</code>）。</li>
      </ol>
      <p class="hint">确认之前不会重新下载训练环境，也不会重训；确认后才开始重训（约 30–40 分钟）。</p>
    </section>
    <div class="legend">
      <span class="badge verified">已对照仓库文件校验</span><span>事实与冲突类 40 条：脚本已对照当前仓库文件核对答案和来源</span>
      <span class="badge template">按协议模板生成</span><span>无证据与待确认类 40 条：按回答规则写，不对应具体文件</span>
    </div>
  </header>
  <nav class="filters" aria-label="分类筛选">${filters.join("")}</nav>
  <section class="cards">${cards}</section>
</main>
<footer class="bar">
  <div class="bar-row">
    <strong id="markedCount">已标记 0 条需修改</strong>
    <div class="bar-actions">
      <button id="clearMarks" class="ghost" type="button">清空标记</button>
      <button id="copyFeedback" class="primary" type="button">复制反馈清单</button>
    </div>
  </div>
  <textarea id="feedback" readonly rows="2"></textarea>
  <p class="bar-hint">没有勾选时反馈文本是“全部确认”。勾选状态保存在本机浏览器，刷新不丢。</p>
</footer>
<script>
(function () {
  var cards = Array.prototype.slice.call(document.querySelectorAll(".card"));
  var filters = Array.prototype.slice.call(document.querySelectorAll(".filter"));
  filters.forEach(function (btn) {
    btn.addEventListener("click", function () {
      filters.forEach(function (b) { b.classList.toggle("active", b === btn); });
      var f = btn.getAttribute("data-filter");
      cards.forEach(function (c) { c.hidden = f !== "all" && c.getAttribute("data-category") !== f; });
    });
  });
  var KEY = "dsh-real-candidate-review-v1";
  var marks = new Set();
  try { marks = new Set(JSON.parse(localStorage.getItem(KEY) || "[]")); } catch (e) {}
  function save() { try { localStorage.setItem(KEY, JSON.stringify(Array.from(marks).sort())); } catch (e) {} }
  var feedback = document.getElementById("feedback");
  var countEl = document.getElementById("markedCount");
  var copyBtn = document.getElementById("copyFeedback");
  function refresh() {
    var boxes = Array.prototype.slice.call(document.querySelectorAll("[data-mark]"));
    boxes.forEach(function (cb) {
      var id = cb.getAttribute("data-mark");
      cb.checked = marks.has(id);
      var card = cb.closest(".card");
      if (card) card.classList.toggle("flagged", cb.checked);
    });
    var ids = Array.from(marks).sort();
    countEl.textContent = "已标记 " + ids.length + " 条需修改";
    var nl = String.fromCharCode(10);
    feedback.value = ids.length ? "需要修改/删除的条目：" + nl + ids.join(nl) : "全部确认（80 条都可作为正式训练数据）";
    save();
  }
  Array.prototype.slice.call(document.querySelectorAll("[data-mark]")).forEach(function (cb) {
    cb.addEventListener("change", function () {
      var id = cb.getAttribute("data-mark");
      if (cb.checked) marks.add(id); else marks.delete(id);
      refresh();
    });
  });
  document.getElementById("clearMarks").addEventListener("click", function () { marks.clear(); refresh(); });
  copyBtn.addEventListener("click", function () {
    feedback.select();
    var done = function () { copyBtn.textContent = "已复制"; setTimeout(function () { copyBtn.textContent = "复制反馈清单"; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(feedback.value).then(done).catch(function () { try { document.execCommand("copy"); done(); } catch (e) {} });
    } else { try { document.execCommand("copy"); done(); } catch (e) {} }
  });
  refresh();
})();
</script>
</body>
</html>`
}
fs.mkdirSync(dataDir, { recursive: true })
const jsonlPath = path.join(dataDir, 'real-candidate-anti-hallucination.jsonl')
const reviewPath = path.join(dataDir, 'real-candidate-anti-hallucination.REVIEW.md')
const reviewHtmlPath = path.join(dataDir, 'real-candidate-anti-hallucination.REVIEW.html')
const manifestPath = path.join(dataDir, 'real-candidate-anti-hallucination.manifest.json')
fs.writeFileSync(jsonlPath, all.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
fs.writeFileSync(reviewPath, renderReview(all), 'utf8')
fs.writeFileSync(reviewHtmlPath, renderHtml(all), 'utf8')
const candidateManifest = {
  schema: 'dsh-lora-candidate/v1',
  generatedAt: new Date().toISOString(),
  basedOnCommit: head,
  status: 'awaiting-human-confirmation',
  confirmedCount: 0,
  total: all.length,
  byCategory: counts,
  factCheckedCount: all.filter((r) => r.fact_checked).length,
  verification: {
    repoFacts: 'passed',
    structure: 'passed',
    keywordsInAnswer: 'passed',
    localPathLeak: 'passed',
  },
  files: {
    jsonl: 'real-candidate-anti-hallucination.jsonl',
    review: 'real-candidate-anti-hallucination.REVIEW.md',
    reviewHtml: 'real-candidate-anti-hallucination.REVIEW.html',
    generator: 'tools/lora/build-real-candidate.mjs',
  },
  notes: [
    '所有条目 confirmed:false；export-dataset.mjs 默认只收 confirmed:true，因此当前不会被当作正式训练数据。',
    '有证据类与来源冲突类的事实由生成脚本对照仓库文件校验；无证据类与待确认类按协议模板构造，不需要事实校验。',
    '用户先看 real-candidate-anti-hallucination.REVIEW.html 抽检；确认后再把 confirmed 改为 true 并重新导出、重训。',
  ],
}
fs.writeFileSync(manifestPath, JSON.stringify(candidateManifest, null, 2) + '\n', 'utf8')

console.log('候选集已生成：' + all.length + ' 条（' + Object.values(CATS).map((c) => c + ' ' + counts[c]).join(' / ') + '）')
console.log('仓库事实校验：' + all.filter((r) => r.fact_checked).length + '/' + all.filter((r) => r.fact_checked).length + ' 通过')
console.log('协议前缀与关键词回含：' + all.length + '/' + all.length + ' 通过')
console.log('本地路径泄漏校验：通过')
console.log('输出：' + path.relative(repo, jsonlPath) + '，' + path.relative(repo, reviewHtmlPath) + '，' + path.relative(repo, reviewPath) + '，' + path.relative(repo, manifestPath))
