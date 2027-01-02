import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

let captured
globalThis.window = { __ModuleLoader__: { load(mod) { captured = mod } } }
const clientPath = path.resolve(import.meta.dirname, '..', 'client.js')
await import(pathToFileURL(clientPath).href)
const plugin = captured.factory()
const { createReviewSwitcher, isReviewTarget, apply } = plugin.__test

function makeList(rows) {
  let snapshot = { ids: Object.keys(rows), byId: rows }
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    set(rows) { snapshot = { ids: Object.keys(rows), byId: rows }; for (const fn of listeners) fn() },
    listeners,
  }
}

test('isReviewTarget only matches blank forgeReview sessions not already on the project preset', () => {
  assert.equal(isReviewTarget({ blank: true, retainedBy: { forgeReview: 1 } }), true)
  assert.equal(isReviewTarget({ blank: true, retainedBy: { forgeReview: 1 }, projectionValues: { agentPreset: 'standard' } }), true)
  assert.equal(isReviewTarget({ blank: true, retainedBy: { forgeReview: 1 }, projectionValues: { agentPreset: 'project' } }), false)
  assert.equal(isReviewTarget({ blank: false, retainedBy: { forgeReview: 1 } }), false)
  assert.equal(isReviewTarget({ blank: true, retainedBy: { mainView: 1 } }), false)
  assert.equal(isReviewTarget(undefined), false)
})

test('createReviewSwitcher selects project once for a retained blank session', async () => {
  const calls = []
  const rows = { s1: { blank: true, retainedBy: { forgeReview: 1 }, projectionValues: { agentPreset: 'standard' } } }
  const list = makeList(rows)
  const stop = createReviewSwitcher({ list, select: async (id, preset) => { calls.push([id, preset]); return { ok: true, value: preset } } })
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(calls, [['s1', 'project']])
  list.set({ ...rows })
  await Promise.resolve()
  assert.equal(calls.length, 1, 'no repeated selection for the same session')
  list.set({ ...rows, s2: { blank: true, retainedBy: { forgeReview: 1 } } })
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(calls[1], ['s2', 'project'])
  stop()
})

test('createReviewSwitcher ignores normal blank sessions and started review sessions', async () => {
  const calls = []
  const list = makeList({
    normal: { blank: true, retainedBy: { mainView: 1 } },
    started: { blank: false, retainedBy: { forgeReview: 1 } },
  })
  const stop = createReviewSwitcher({ list, select: async (id, preset) => { calls.push([id, preset]); return { ok: true } } })
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(calls, [])
  stop()
})

test('createReviewSwitcher handles refusal and rejection without retrying', async () => {
  let calls = 0
  const warnings = []
  const list = makeList({ s1: { blank: true, retainedBy: { forgeReview: 1 } }, s2: { blank: true, retainedBy: { forgeReview: 1 } } })
  const stop = createReviewSwitcher(
    {
      list,
      select: async (id) => {
        calls++
        if (id === 's1') return { ok: false, error: { message: 'locked' } }
        throw new Error('network down')
      },
    },
    { info: () => {}, warn: (m) => warnings.push(m) },
  )
  await new Promise(r => setTimeout(r, 0))
  assert.equal(calls, 2)
  assert.equal(warnings.length, 2)
  list.set({ s1: { blank: true, retainedBy: { forgeReview: 1 } }, s2: { blank: true, retainedBy: { forgeReview: 1 } } })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(calls, 2, 'refused sessions are not retried')
  stop()
})

test('apply subscribes via ctx.effect and disposes', async () => {
  const calls = []
  const rows = { s1: { blank: true, retainedBy: { forgeReview: 1 } } }
  const list = makeList(rows)
  let disposer
  const ctx = {
    sessions: { list },
    remote: { agentPresets: { select: async (id, preset) => { calls.push([id, preset]); return { ok: true } } } },
    effect(fn) { disposer = fn() },
  }
  apply(ctx)
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(calls, [['s1', 'project']])
  assert.equal(typeof disposer, 'function')
  disposer()
  assert.equal(list.listeners.size, 0)
})
