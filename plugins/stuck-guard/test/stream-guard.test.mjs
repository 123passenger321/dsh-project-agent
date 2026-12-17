// test/stream-guard.test.mjs
// 输出复读守卫的纯函数与流包装测试：node --test test/stream-guard.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { __internals } from '../index.js'

const { repeatRatio, guardStream, normalizeConfig } = __internals

const LOOP = '**执行**。\n\n时间紧。执行。\n\n我不能再循环。立刻查。\n\n'.repeat(60)

const NORMAL = [
  '这次训练用的是混合数据：CE-CSL 4973 条、CSL 去重后 4000 条，验证集 1016 条，测试集 1001 条。',
  '启动脚本先做去重，再按八比一比一划分，最后把三方数据拼成一个拼接数据集。',
  '日志显示预载花了十二分钟，主要时间耗在遍历两万多个关键点缓存文件。',
  '训练阶段每轮一百四十一个批次，打开混合精度后显存峰值大约九 GB。',
  '第二十轮取得最优开发集错误率百分之七十八点七五，对应测试集百分之七十七点八一，之后开始过拟合。',
  '对比之前 M1b 的百分之六十八点六九和百分之六十四点一七，这次差了十个百分点，不能算退步一点点。',
  '我怀疑有三个原因：第一，三套数据的标注粒度不同，词级和句级混在一起。',
  '第二，学习率千分之三对九十六的批大小偏大，前期震荡明显。',
  '第三，早停耐心值设成十六太晚，最优轮次之后又多跑了六十轮。',
  '下一步先把评估按来源拆开，分别看两个数据集的错误率，再决定是调参还是换融合方式。',
  '如果拆分后新增数据单边就很差，说明问题在数据分布，不在优化器。',
  '如果两边都还行、只是混合后变差，那更像是词表冲突，需要重新设计输出头。',
  '另外还要检查空白标签占比，之前百分之九十三点七会让时序对齐很难学到有效边界。',
  '解码端可以试束搜索，宽度八到十六，配合长度惩罚，看看能不能把删除错误压下去。',
  '训练日志里还有一条警告：某些样本的帧数超过六十四，被截断了，可能影响长句。',
  '我打算先抽五十条长句做人工核对，确认截断是否真的丢了关键动作。',
  '这些检查都不需要重新训练，跑一遍离线评估就能得到结论。',
  '评估脚本要复用训练器的模型构建和词表，避免两份代码产生口径差异。',
  '如果时间允许，再补一个按说话人分组的误差表，看看是否某几个人拖低了平均。',
  '最后把结论写进实验记录，附上运行编号、权重路径和复现命令，方便下次对照。',
  '在没有确认根因之前，不建议直接重跑一百八十轮，那样只会浪费显卡时间。',
  '我先把数据加载、评估、解码三条链路各自跑通，再决定下一轮实验的配置。',
  '这次先记录现象，不急着改代码，避免把偶发问题当成稳定规律。',
  '这次运行编号里带着日期和时间，权重文件与指标文件都放在同一个运行目录。',
  '我把日志里的警告单独摘出来，逐条确认是否影响训练和评估。',
  '如果只是少量样本被截断，可以在数据加载阶段加长最大帧数，再跑一次小规模验证。',
  '训练脚本的参数全部来自配置文件，命令行只覆盖数据根目录和运行编号。',
  '配置文件记录了模型层结构、优化器、调度器和数据增强，复现时可以逐项对照。',
  '我把关键指标导成表格，方便和之前的实验放在一起比较。',
  '如果后续确认是数据分布问题，就需要重新设计采样比例，而不是继续调学习率。',
  '在结论出来之前不动主分支，所有实验都在独立目录里跑。',
  '训练完成后我先核对运行目录里是否有模型权重、词表、配置和指标四类文件。',
  '如果缺少任何一类，就说明保存流程有问题，需要先修保存逻辑再谈指标。',
  '评估时固定随机种子，避免同一份权重在不同批次顺序下给出不同结果。',
  '我还会把解码参数记进配置文件，保证下次复现时不用靠记忆。',
  '如果束搜索的收益不明显，就先回到贪心解码，把时间留给数据清洗。',
  '数据清洗的重点是剔除无手部关键点的片段，以及动作与标注明显不对齐的样本。',
  '这些判断都要看原始视频，不能只看缓存里的统计值。',
  '抽样核对的记录会写进实验日志，注明样本编号和判断依据。',
  '等这些基础工作做完，再决定是否值得投入下一轮大规模训练。',
  '现在先把当前结论整理清楚，避免在同一个问题上反复试错。',
  '训练平台的监控页可以直接看每轮指标，但我还是以运行目录里的文件为准。',
  '页面展示和历史记录可能有延迟，最终口径要用落盘的指标文件。',
  '如果两者不一致，先查日志时间戳，再查是否有重复写入。',
  '这类问题之前出现过，原因是两个采集进程同时写同一个输出文件。',
  '所以每次启动前先确认没有残留进程，再开始新的运行。',
].join('\n')

function makeChunks(text, type = 'reasoning') {
  const chunks = [{ type: 'block-start', index: 0, blockType: type }]
  for (let i = 0; i < text.length; i += 120) {
    chunks.push({
      type: type === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: 0,
      text: text.slice(i, i + 120),
    })
  }
  chunks.push({ type: 'block-end', index: 0, block: { type, text } })
  return chunks
}

async function* streamOf(chunks) {
  for (const chunk of chunks) yield chunk
}

async function collect(text, nextFactory) {
  const next = nextFactory ?? (() => streamOf(makeChunks(text)))
  const out = []
  for await (const chunk of guardStream(next, normalizeConfig({}))) out.push(chunk)
  return out
}

test('repeatRatio：正常长文低，复读文本高', () => {
  assert.ok(NORMAL.length > 1200, '正常样本文本要足够长')
  assert.ok(repeatRatio(NORMAL) < 0.4, '正常文本重复率应低于 0.4')
  assert.ok(repeatRatio(LOOP) > 0.8, '复读文本重复率应高于 0.8')
})

test('guardStream：正常文本原样通过', async () => {
  const out = await collect(NORMAL)
  const deltas = out.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')
  assert.equal(deltas, NORMAL)
  assert.ok(!deltas.includes('已折叠'))
})

test('guardStream：复读文本被折叠并给出提示', async () => {
  const out = await collect(LOOP)
  const deltas = out.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')
  assert.ok(deltas.length < LOOP.length, '折叠后长度应小于原文')
  assert.ok(deltas.endsWith('已折叠后续内容。'), '应追加折叠提示')
  const end = out.find((c) => c.type === 'block-end')
  assert.ok(end && end.block.text === deltas, 'block-end 文本应与流式文本一致')
})

test('guardStream：next 返回函数时也能工作', async () => {
  const out = await collect(LOOP, () => () => streamOf(makeChunks(LOOP)))
  const deltas = out.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')
  assert.ok(deltas.length < LOOP.length)
  assert.ok(deltas.endsWith('已折叠后续内容。'))
})

test('guardStream：文本块（text-delta）同样折叠', async () => {
  const chunks = makeChunks(LOOP, 'text')
  const out = []
  for await (const c of guardStream(() => streamOf(chunks), normalizeConfig({}))) out.push(c)
  const deltas = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.ok(deltas.length < LOOP.length)
  assert.ok(deltas.endsWith('已折叠后续内容。'))
})
