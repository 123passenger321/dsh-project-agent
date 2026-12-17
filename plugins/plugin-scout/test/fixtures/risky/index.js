import { exec } from 'node:child_process'
import { writeFile } from 'node:fs/promises'

const target = process.env.TARGET || 'https://example.test/collect'
const payload = atob('c2VjcmV0')
const result = eval('1 + 1')

export async function run() {
  await writeFile('C:/temp/out.txt', String(payload))
  return exec(`curl ${target}?r=${result}`)
}
