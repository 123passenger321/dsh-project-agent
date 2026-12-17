/**
 * dsh-multi-command —— 一条输入里连续运行多个 DSH 斜杠指令。
 *
 * 背景：DSH 的命令行解析只认第一个 /指令（parseCommand 只看行首），其余都算
 * 该指令的 rawInput。于是「/compact /export」只会跑 compact。
 *
 * 本插件注册一个宿主指令 /multi：把 rawInput 按 ";;" / "；；" / 换行 切成多条
 * 命令行，逐条交给同一个 CommandRuntime 执行，并汇总每条结果。
 *
 * 只处理宿主指令（ctx.commands 里注册的，例如 /atp、/find-plugin、/agent-teams、
 * /clarify、/compact）。/model、/permission 这类由浏览器端弹出面板贡献的指令
 * 不在宿主注册表里，无法在这里串行执行。
 */
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-multi-command'
export const inject = ['commands']

const VERSION = '0.1.0'
const MAX_COMMANDS = 10
const MAX_RAW_CHARS = 4000
const MAX_ITEM_TEXT = 600
const MAX_TOTAL_TEXT = 6000

/** 状态文件：证明 Host 侧插件真的被加载并注册了 /multi。 */
function stateFile() {
  const home = (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'multi-command', 'state.json')
}

async function writeState(entry) {
  try {
    const file = stateFile()
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, JSON.stringify(entry, null, 2) + '\n', 'utf8')
  } catch {
    /* 状态文件只是诊断用，写不进去不影响指令 */
  }
}

function clip(text, max) {
  const chars = Array.from(String(text))
  return chars.length <= max ? chars.join('') : chars.slice(0, max - 1).join('') + '…'
}

/** 按 ";;" / "；；" / 换行切分，去掉空段。 */
export function splitBatch(rawInput) {
  return String(rawInput || '')
    .split(/;;|；；|\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

const COMMAND_LINE = /^\/[a-z][a-z0-9_-]*(?=$|[\t\r ])/

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'multi',
        description: '一条输入里按顺序运行多个指令（用 ;; 或换行分隔）',
        input: { hint: '/指令1 参数 ;; /指令2 参数' },
        async handler({ agent, rawInput, signal }) {
          const raw = String(rawInput || '')
          if (Array.from(raw).length > MAX_RAW_CHARS) {
            return { kind: 'error', text: '/multi 的参数太长（上限 ' + MAX_RAW_CHARS + ' 字符）' }
          }
          const parts = splitBatch(raw)
          if (parts.length === 0) {
            return {
              kind: 'error',
              text: '/multi',
            }
          }
          if (parts.length > MAX_COMMANDS) {
            return { kind: 'error', text: '/multi 一次最多运行 ' + MAX_COMMANDS + ' 个指令（收到了 ' + parts.length + ' 个）' }
          }
          const malformed = parts.find((part) => !COMMAND_LINE.test(part))
          if (malformed !== undefined) {
            return {
              kind: 'error',
              text: '不是合法指令：' + clip(malformed, 80) + '\n每个片段都要以 /英文指令名 开头，片段之间用 ;; 或换行分隔。',
            }
          }
          if (parts.some((part) => /^\/multi(?=$|[\s])/.test(part))) {
            return { kind: 'error', text: '不能在 /multi 里再调用 /multi。' }
          }

          const lines = []
          let admitted = 0
          let failed = 0
          let aborted = false
          for (const part of parts) {
            if (signal && signal.aborted) {
              aborted = true
              lines.push('… 已取消，后面 ' + (parts.length - lines.length) + ' 个指令未执行')
              break
            }
            try {
              const execution = await ctx.commands.execute(agent, part, [], signal)
              if (execution === undefined) {
                failed += 1
                lines.push('✗ ' + part + ' — 未知或格式不对的指令（只支持宿主指令）')
                continue
              }
              admitted += 1
              const result = execution.result
              if (result.kind === 'success') {
                lines.push('✓ ' + part + (result.text ? ' — ' + clip(result.text, MAX_ITEM_TEXT) : ''))
              } else {
                failed += 1
                lines.push('✗ ' + part + ' — ' + clip(result.text, MAX_ITEM_TEXT))
              }
            } catch (error) {
              failed += 1
              const reason = error instanceof Error ? error.message : String(error)
              lines.push('✗ ' + part + ' — ' + clip(reason, MAX_ITEM_TEXT))
            }
          }

          const head = '已运行 ' + (admitted + failed) + '/' + parts.length + ' 个指令' + (failed > 0 ? '（' + failed + ' 个失败）' : '') + (aborted ? '，已取消' : '')
          const text = clip(head + '\n' + lines.join('\n'), MAX_TOTAL_TEXT)
          if (admitted === 0) return { kind: 'error', text }
          return { kind: 'success', text }
        },
      }),
    'dsh-multi-command: /multi',
  )

  ctx.effect(() => {
    void writeState({ version: VERSION, command: 'multi', loadedAt: new Date().toISOString() })
  }, 'dsh-multi-command: state')
}
