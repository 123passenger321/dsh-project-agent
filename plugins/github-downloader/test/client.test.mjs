import { test } from 'node:test'
import assert from 'node:assert/strict'

test('client module registers the sidebar tab, page and guide entry', async () => {
  let captured = null
  globalThis.window = {
    __ModuleLoader__: {
      load(module) {
        captured = module
      },
    },
  }
  await import('../client.js')
  assert.ok(captured)
  assert.equal(captured.id, '@local/dsh-github-downloader')

  const StubReact = {
    createElement: (...args) => ({ args }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
  }
  const registrations = []
  const disposers = []
  const effect = (fn) => {
    const value = fn()
    if (typeof value === 'function') disposers.push(value)
    return value
  }
  const ctx = {
    locale: {
      bind: () => (key) => key,
      register: (namespace, dictionaries) => registrations.push({ kind: 'locale', namespace, dictionaries }),
    },
    effect,
    sidebarRightTabs: {
      register: (value) => registrations.push({ kind: 'tab', value }),
    },
    sidebarRight: { active: () => null, openTab() {}, close() {} },
    slots: {
      inject: (_name, callback) => callback(),
      register: (value) => registrations.push({ kind: 'slot', value }),
    },
  }
  const module = captured.factory((name) => {
    assert.equal(name, 'react')
    return StubReact
  })
  assert.deepEqual([...module.inject].sort(), ['locale', 'sidebarRight', 'sidebarRightTabs', 'slots'])
  module.apply(ctx)
  assert.equal(registrations.filter((item) => item.kind === 'locale').length, 1)
  assert.equal(registrations.filter((item) => item.kind === 'tab').length, 1)
  assert.equal(registrations.filter((item) => item.kind === 'slot').length, 3)
  assert.ok(registrations.find((item) => item.kind === 'tab').value.guide.length === 1)
  for (const disposer of disposers) disposer()
  delete globalThis.window
})
