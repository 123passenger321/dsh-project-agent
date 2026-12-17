import test from 'node:test'
import assert from 'node:assert/strict'
import { planHeuristic, parsePlanJSON, validatePlan, renderPlanMarkdown } from '../lib/plan.mjs'

const TASK = '帮我做智能眼镜项目：1. 梳理需求与竞品；2. 实现离线识别核心代码；3. 写一篇中文总结报告'
const FENCE = String.fromCharCode(96).repeat(3)

test('显式编号清单被拆成多个子任务且 kind 合理', () => {
  const plan = planHeuristic(TASK, { maxSubtasks: 8 })
  assert.ok(plan.subtasks.length >= 3, '子任务数量 ' + plan.subtasks.length)
  const kinds = plan.subtasks.map((s) => s.kind)
  assert.ok(kinds.includes('coding'), '应识别出编码类子任务：' + kinds.join(','))
  for (const st of plan.subtasks) {
    assert.ok(st.id && st.title && st.prompt)
    assert.ok(st.weight >= 1 && st.weight <= 5)
    assert.ok(Array.isArray(st.dependsOn))
    assert.ok(typeof st.zhOutput === 'boolean')
  }
})

test('短而明确的任务直接生成一个成品步骤且结果确定', () => {
  const a = planHeuristic('随便做点什么', { maxSubtasks: 8 })
  const b = planHeuristic('随便做点什么', { maxSubtasks: 8 })
  assert.equal(a.subtasks.length, 1)
  assert.match(a.subtasks[0].prompt, /本步就是完整任务/)
  assert.match(a.subtasks[0].prompt, /严格服从【总任务】/)
  assert.doesNotMatch(a.subtasks[0].title, /^需求理解$/)
  assert.deepEqual(a.subtasks.map((s) => s.title), b.subtasks.map((s) => s.title))
})

test('较长的无结构任务仍可使用通用模板', () => {
  const task = '需要系统梳理并分阶段处理这个复杂事项。'.repeat(20)
  const plan = planHeuristic(task, { maxSubtasks: 8 })
  assert.ok(plan.subtasks.length >= 3)
})

test('validatePlan 修 id、去重、裁剪数量、夹取权重', () => {
  const raw = {
    task: 't',
    subtasks: [
      { title: 'a', weight: 99, kind: '乱写' },
      { title: 'a', weight: -3, kind: 'coding' },
      { title: 'b', weight: 'x', kind: 'writing' },
      { title: 'c', weight: 3, kind: 'analysis' },
      { title: 'd', weight: 3, kind: 'analysis' },
      { title: 'e', weight: 3, kind: 'analysis' },
      { title: 'f', weight: 3, kind: 'analysis' },
      { title: 'g', weight: 3, kind: 'analysis' },
      { title: 'h', weight: 3, kind: 'analysis' },
    ],
  }
  const plan = validatePlan(raw, { maxSubtasks: 4 })
  assert.ok(plan.subtasks.length <= 4)
  const ids = plan.subtasks.map((s) => s.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const st of plan.subtasks) {
    assert.ok(st.weight >= 1 && st.weight <= 5)
    assert.ok(['analysis', 'coding', 'review', 'writing', 'long_context', 'translation', 'ideation', 'factcheck', 'other'].includes(st.kind))
  }
})

test('validatePlan 丢弃不存在或成环的 dependsOn', () => {
  const plan = validatePlan({
    task: 't',
    subtasks: [
      { id: 'T1', title: 'a', dependsOn: ['T2'] },
      { id: 'T2', title: 'b', dependsOn: ['T1'] },
      { id: 'T3', title: 'c', dependsOn: ['T9'] },
    ],
  }, { maxSubtasks: 8 })
  for (const st of plan.subtasks) {
    for (const dep of st.dependsOn) assert.ok(plan.subtasks.some((s) => s.id === dep))
  }
  assert.equal(plan.subtasks.find((s) => s.id === 'T3').dependsOn.length, 0)
})

test('parsePlanJSON 兼容围栏包裹与前后废话', () => {
  const body = JSON.stringify({ title: 'x', goal: 'g', subtasks: [{ title: '一', kind: 'coding', weight: 3 }] })
  const good = '好的，计划如下：\n\n' + FENCE + 'json\n' + body + '\n' + FENCE + '\n完毕'
  const plan = parsePlanJSON(good, TASK)
  assert.ok(plan)
  assert.equal(plan.subtasks.length, 1)
  assert.equal(plan.subtasks[0].kind, 'coding')
  assert.equal(parsePlanJSON('完全没有 json', TASK), null)
})

test('renderPlanMarkdown 输出包含子任务标题与权重信息', () => {
  const plan = planHeuristic(TASK, { maxSubtasks: 8 })
  const md = renderPlanMarkdown(plan)
  assert.ok(typeof md === 'string' && md.length > 20)
  for (const st of plan.subtasks) assert.ok(md.includes(st.title), '缺少 ' + st.title)
})


test('短单步把约字数转成可核验的净正文范围', () => {
  const plan = planHeuristic('写一份约 150 字的中文说明', { maxSubtasks: 8 })
  assert.equal(plan.subtasks.length, 1)
  assert.match(plan.subtasks[0].prompt, /128～173 字/)
  assert.match(plan.subtasks[0].prompt, /超出就压缩后再输出/)
})
