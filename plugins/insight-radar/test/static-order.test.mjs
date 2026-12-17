import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'client.js'), 'utf8')

function panelBlock() {
  const start = source.indexOf('    function Panel(props) {')
  const end = source.indexOf('    function PanelTitle()', start)
  assert.ok(start >= 0 && end > start, 'Panel function not found')
  return source.slice(start, end)
}

test('Panel 内顶层 const 不得在声明前使用（TDZ 自查）', () => {
  const block = panelBlock()
  const declRe = /^      const ([A-Za-z_$][w$]*)\s*=/gm
  const problems = []
  let m
  while ((m = declRe.exec(block))) {
    const name = m[1]
    const declAt = m.index
    const useRe = new RegExp('\\b' + name.replace(/\$/g, '\\$') + '\\b', 'g')
    let u
    while ((u = useRe.exec(block))) {
      if (u.index >= declAt) break
      problems.push(name + ' @ ' + u.index + ' before decl @ ' + declAt)
      break
    }
  }
  assert.deepEqual(problems, [])
})
