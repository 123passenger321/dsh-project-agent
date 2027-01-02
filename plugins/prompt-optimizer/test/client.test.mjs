import test from 'node:test'
import assert from 'node:assert/strict'

/** 极简 React 模拟：只实现组件用到的 createElement / Fragment / useState / useRef / useEffect。 */
function createMiniReact() {
  let stateSlots = []
  let refSlots = []
  let cursor = 0
  let current = null
  let scheduled = false
  let effectCleanups = []
  let effectDeps = []
  let effectIndex = 0

  const schedule = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      rerender()
    })
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in stateSlots)) stateSlots[index] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        stateSlots[index] = typeof value === 'function' ? value(stateSlots[index]) : value
        schedule()
      }
      return [stateSlots[index], set]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in refSlots)) refSlots[index] = { current: initial }
      return refSlots[index]
    },
    useEffect(fn, deps) {
      const index = effectIndex++
      const prev = effectDeps[index]
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]))
      if (changed) {
        if (typeof effectCleanups[index] === 'function') effectCleanups[index]()
        effectDeps[index] = deps || []
        const cleanup = fn()
        if (typeof cleanup === 'function') effectCleanups[index] = cleanup
      }
    },
  }

  function renderTree(Component, props) {
    cursor = 0
    effectIndex = 0
    return Component(props)
  }

  let rerender = () => {}
  return {
    React,
    mount(Component, props) {
      current = props
      rerender = () => { renderTree(Component, current) }
      return {
        tree: () => renderTree(Component, current),
        setProps(next) { current = next; rerender() },
      }
    },
  }
}

function collect(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) collect(child, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children || []).map(textOf).join('')
}

function findButton(tree) {
  return collect(tree).find(node => node.type === 'button')
}

function findStatus(tree) {
  return collect(tree).find(node => node.type === 'span' && node.props?.role === 'status')
}

async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

/** 加载 client.js 并完成 apply，返回 OptimizeButton 与收到的 slot 注册信息。 */
async function loadClient() {
  let definition = null
  globalThis.window = {
    __ModuleLoader__: {
      load(def) { definition = def },
    },
  }
  const url = new URL('../client.js', import.meta.url)
  url.searchParams.set('t', String(Math.random()))
  await import(url.href)
  assert.ok(definition, 'client module registered')
  const React = createMiniReact()
  const module = definition.factory((name) => {
    if (name === 'react') return React.React
    throw new Error(`unexpected require: ${name}`)
  })
  let component = null
  let slotMeta = null
  const ctx = {
    effect(fn) { return fn() },
    locale: {
      register() { return () => {} },
      bind() { return (key) => ({
        'button.label': '优化提示词', 'button.busy': '优化中', 'button.undo': '撤销', 'button.retry': '重试',
        'button.title': 'title', 'button.titleUndo': 'titleUndo',
        'hint.model': '已用当前模型优化', 'hint.fallback': '模型不可用，已用本地规则整理',
        'hint.undoWindow': '10 秒内可撤销', 'hint.draftChanged': '草稿在优化期间被改动，结果未覆盖',
        'hint.busy': '正在改写草稿…', 'hint.empty': '先写点内容再优化', 'hint.failed': '优化失败',
        'stat.sections': '段', 'stat.chars': '字',
      }[key] ?? key) },
    },
    slots: {
      inject(_name, cb) { return cb() },
      register(meta, comp) { slotMeta = meta; component = comp; return () => {} },
    },
  }
  module.apply(ctx)
  assert.ok(component, 'OptimizeButton registered')
  return { React, component, slotMeta }
}

function setupDraft(draft, phase = 'plain') {
  const state = { draft, phase }
  return {
    state,
    useInput: (selector) => selector(state),
    inputActions: { setDraft(text) { state.draft = text } },
  }
}

test('client applies optimized draft, shows visible stats, and supports undo', async () => {
  const { React, component } = await loadClient()
  const draft = setupDraft('帮我写个脚本')
  let request = null
  globalThis.fetch = async (url, options) => {
    request = { url, options }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          optimized: '目标：写脚本\n\n要求：\n- 别改原图\n\n输出格式：\n- 输出到 out\n\n验收标准：\n- 原图未改',
          engine: 'model', inputChars: 6, outputChars: 42,
          sections: ['目标', '要求', '输出格式', '验收标准'],
        }
      },
    }
  }
  const view = React.mount(component, { useInput: draft.useInput, inputActions: draft.inputActions })
  let tree = view.tree()
  let button = findButton(tree)
  assert.equal(textOf(button), '优化提示词')
  await button.props.onClick()
  await waitFor(() => draft.state.draft !== '帮我写个脚本')
  tree = view.tree()
  button = findButton(tree)
  assert.equal(draft.state.draft.startsWith('目标：写脚本'), true)
  assert.equal(textOf(button), '撤销')
  const statusText = textOf(findStatus(tree))
  assert.ok(statusText.includes('已用当前模型优化'), statusText)
  assert.ok(statusText.includes('4 段'), statusText)
  assert.ok(statusText.includes('6→42 字'), statusText)
  assert.ok(statusText.includes('10 秒内可撤销'), statusText)
  assert.equal(request.url, '/api/prompt-optimizer')
  assert.equal(request.options.method, 'POST')

  await button.props.onClick()
  await waitFor(() => draft.state.draft === '帮我写个脚本')
  tree = view.tree()
  assert.equal(draft.state.draft, '帮我写个脚本')
  assert.equal(textOf(findButton(tree)), '优化提示词')
  assert.equal(findStatus(tree), undefined)
})

test('client shows visible error and keeps the draft when the request fails', async () => {
  const { React, component } = await loadClient()
  const draft = setupDraft('原草稿')
  globalThis.fetch = async () => ({ ok: false, status: 404, async json() { return { ok: false, error: 'HTTP 404' } } })
  const view = React.mount(component, { useInput: draft.useInput, inputActions: draft.inputActions })
  await findButton(view.tree()).props.onClick()
  await waitFor(() => textOf(findStatus(view.tree())).includes('优化失败'))
  const tree = view.tree()
  assert.equal(draft.state.draft, '原草稿')
  assert.equal(textOf(findButton(tree)), '重试')
  assert.ok(textOf(findStatus(tree)).includes('优化失败'), textOf(findStatus(tree)))
})

test('client does not overwrite a draft edited during optimization', async () => {
  const { React, component } = await loadClient()
  const draft = setupDraft('原草稿')
  let release
  globalThis.fetch = () => new Promise((resolve) => {
    release = () => resolve({
      ok: true,
      status: 200,
      async json() {
        return { ok: true, optimized: '优化结果', engine: 'rule', inputChars: 3, outputChars: 4, sections: ['目标'] }
      },
    })
  })
  const view = React.mount(component, { useInput: draft.useInput, inputActions: draft.inputActions })
  const click = findButton(view.tree()).props.onClick()
  await waitFor(() => typeof release === 'function')
  draft.state.draft = '我又改了'
  release()
  await click
  await waitFor(() => findStatus(view.tree()) !== undefined && textOf(findButton(view.tree())) === '重试')
  assert.equal(draft.state.draft, '我又改了')
  assert.ok(textOf(findStatus(view.tree())).includes('草稿在优化期间被改动'))
})
