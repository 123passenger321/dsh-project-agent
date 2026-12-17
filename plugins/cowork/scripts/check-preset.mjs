#!/usr/bin/env node
/**
 * cowork 专属模式预设校验器。
 *
 * 预设的唯一真源是 cowork/cordis.patch.yml：它在同一个 insert 列表里向 DSH 插入
 * 两个 Agent 预设（@deepseek-ai/dsh-agent-preset）：「Cowork 协同」与「Cowork 创造」。
 * 本文件提供三件事：
 *   1) parseYaml(text)：只覆盖本文件用法的迷你 YAML 解析器（不引第三方库）；
 *   2) checkPresetText(text) / checkPresetFile(path)：逐条断言并给出中文问题；
 *   3) CLI：node scripts/check-preset.mjs [预设文件路径]
 *
 * 约定：成功打印 PRESET_OK 并以 0 退出；失败逐条打印中文问题并以 1 退出。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PRESET_PLUGIN_NAME = '@deepseek-ai/dsh-agent-preset'
const PERSONA_NAME = '@deepseek-ai/dsh-persona'
const COWORK_NAME = '@local/cowork'
const DEFAULT_MODES = ['auto', 'demo', 'mock']
const REQUIRED_PRESET_COUNT = 2
const COWORK_PRESET_ID = 'cowork'
const CREATE_PRESET_ID = 'cowork-create'
const PTC_PLUGIN_NAME = '@deepseek-ai/dsh-tool-registry-ptc'
const CORDIS_PLUGIN_NAME = '@deepseek-ai/dsh-tool-cordis'
const SKILL_FS_NAME = '@deepseek-ai/dsh-skill-filesystem'
const COWORK_REQUIRED_PLUGIN_NAMES = [
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
  '@deepseek-ai/dsh-tool-registry-ptc',
  '@local/cowork',
]
const CREATE_REQUIRED_PLUGIN_NAMES = [
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
  '@deepseek-ai/dsh-tool-cordis',
  '@deepseek-ai/dsh-tool-skill',
  '@local/cowork',
]

// ------------------------------------------------------------ 小工具

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function describeValue(value) {
  if (value === undefined) return '未设置'
  if (typeof value === 'string') return '「' + value + '」'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

// ------------------------------------------------------------ 迷你 YAML 解析器

/**
 * 去掉行尾注释（尊重单/双引号）。块标量内容不经过这里，所以不会被误伤。
 */
function stripComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (inDouble) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1
          continue
        }
        inSingle = false
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i)
    }
  }
  return line
}

/**
 * 把一行拆成 key / value：找第一个后面紧跟空格或行尾的 ASCII 冒号，
 * 引号内的冒号不算（例如 '双模型协同模式：...' 里的全角冒号本来也不是冒号）。
 */
function splitKeyValue(text) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inDouble) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1
          continue
        }
        inSingle = false
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === ':') {
      const next = text[i + 1]
      if (next === undefined || next === ' ' || next === '\t') {
        return { key: text.slice(0, i).trim(), value: text.slice(i + 1) }
      }
    }
  }
  return null
}

function parseScalar(raw) {
  const text = raw.trim()
  if (text === '') return ''
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    const inner = text.slice(1, -1)
    try {
      return JSON.parse('"' + inner + '"')
    } catch {
      return inner
    }
  }
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true'
  if (/^(null|~)$/i.test(text)) return null
  if (/^[-+]?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?$/.test(text)) return Number(text)
  if (/^[-+]?\.[0-9]+([eE][-+]?[0-9]+)?$/.test(text)) return Number(text)
  return text
}

function parseKey(raw) {
  const text = raw.trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text)
    } catch {
      return text.slice(1, -1)
    }
  }
  return text
}

/** 行级缩进解析器：支持顶层列表、嵌套 map、列表项 map、块标量、!!js。 */
class MiniYamlParser {
  constructor(text) {
    this.lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
    this.cursor = 0
  }

  expand(line) {
    return line.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length))
  }

  /** 跳过空行与整行注释，返回下一个有意义行的 { indent, text }；没有则 null。 */
  peek() {
    while (this.cursor < this.lines.length) {
      const withoutComment = stripComment(this.expand(this.lines[this.cursor]))
      if (withoutComment.trim() === '') {
        this.cursor += 1
        continue
      }
      const indent = withoutComment.length - withoutComment.trimStart().length
      return { indent, text: withoutComment.slice(indent).replace(/[ \t]+$/, '') }
    }
    return null
  }

  parse() {
    const value = this.parseBlock()
    const rest = this.peek()
    if (rest) {
      throw new Error('第 ' + (this.cursor + 1) + ' 行缩进不一致，无法解析：' + rest.text)
    }
    return value
  }

  parseBlock() {
    const first = this.peek()
    if (!first) return null
    const isSequenceItem = first.text === '-' || first.text.startsWith('- ')
    if (isSequenceItem) return this.parseSequence(first.indent)
    return this.parseMapping(first.indent)
  }

  parseSequence(indent) {
    const result = []
    while (true) {
      const line = this.peek()
      if (!line || line.indent !== indent) break
      if (!(line.text === '-' || line.text.startsWith('- '))) break
      const rest = line.text === '-' ? '' : line.text.slice(2)
      this.cursor += 1
      if (rest.trim() === '') {
        const next = this.peek()
        if (next && next.indent > indent) result.push(this.parseBlock())
        else result.push(null)
        continue
      }
      if (splitKeyValue(rest) !== null) {
        // "- key: value"：后续键与内容列对齐（缩进 = 连字符缩进 + 2）。
        result.push(this.parseMapping(indent + 2, rest))
        continue
      }
      result.push(parseScalar(rest))
    }
    return result
  }

  parseMapping(indent, firstText) {
    const result = {}
    let virtualText = firstText === undefined ? null : firstText
    while (true) {
      let lineText
      let lineIndent
      if (virtualText !== null) {
        lineText = virtualText
        lineIndent = indent
        virtualText = null
      } else {
        const line = this.peek()
        if (!line || line.indent !== indent) break
        if (line.text === '-' || line.text.startsWith('- ')) break
        this.cursor += 1
        lineText = line.text
        lineIndent = line.indent
      }
      const pair = splitKeyValue(lineText)
      if (!pair) throw new Error('无法解析映射行：' + lineText)
      const key = parseKey(pair.key)
      const rawValue = pair.value.trim()
      if (rawValue === '') {
        const next = this.peek()
        if (next && next.indent > lineIndent) result[key] = this.parseBlock()
        else result[key] = null
        continue
      }
      if (/^\|[-+]?$/.test(rawValue)) {
        result[key] = this.parseBlockScalar(lineIndent, rawValue)
        continue
      }
      if (rawValue.startsWith('!!js')) {
        // 保留 !!js 原样文本，交给 DSH 运行时求值。
        result[key] = rawValue
        continue
      }
      result[key] = parseScalar(rawValue)
    }
    return result
  }

  /** 块标量（| 与 |-）：保留换行，去掉公共缩进。 */
  parseBlockScalar(parentIndent, indicator) {
    const contentLines = []
    let pendingBlank = 0
    while (this.cursor < this.lines.length) {
      const line = this.expand(this.lines[this.cursor])
      if (line.trim() === '') {
        pendingBlank += 1
        this.cursor += 1
        continue
      }
      const indent = line.length - line.trimStart().length
      if (indent <= parentIndent) break
      for (let i = 0; i < pendingBlank; i += 1) contentLines.push('')
      pendingBlank = 0
      contentLines.push(line)
      this.cursor += 1
    }
    let common = Infinity
    for (const line of contentLines) {
      if (line.trim() === '') continue
      const indent = line.length - line.trimStart().length
      if (indent < common) common = indent
    }
    if (!Number.isFinite(common)) common = 0
    const body = contentLines
      .map((line) => (line.trim() === '' ? '' : line.slice(common)))
      .join('\n')
    if (indicator === '|-') return body
    if (indicator === '|+') return body + '\n'
    return body === '' ? '' : body + '\n'
  }
}

/** 解析 YAML 文本（只覆盖预设文件用到的语法子集）。 */
export function parseYaml(text) {
  return new MiniYamlParser(text).parse()
}

// ------------------------------------------------------------ 断言

function flattenPlugins(plugins, out) {
  for (const item of plugins) {
    if (!isPlainObject(item)) continue
    out.push(item)
    if (item.name === 'cordis:group' && Array.isArray(item.config)) flattenPlugins(item.config, out)
  }
  return out
}

/** 检查一个预设的插件名集合是否包含指定插件；缺失时逐条记问题。 */
function requirePluginNames(label, allNames, requiredNames, problems) {
  for (const name of requiredNames) {
    if (!allNames.has(name)) problems.push('预设 ' + label + ' 缺少必需插件：' + name)
  }
}

/**
 * 单个预设的通用校验；返回 { allPlugins, allNames } 供区分校验复用。
 * 返回 null 表示 plugins 不是数组，无法继续。
 */
function checkPresetConfig(label, config, problems) {
  const prefix = '预设 ' + label + '：'
  if (typeof config.id !== 'string' || config.id.trim() === '') {
    problems.push(prefix + 'config.id 必须是非空字符串')
  }
  if (typeof config.name !== 'string' || config.name.trim() === '') {
    problems.push(prefix + 'config.name 必须是非空字符串')
  } else if (!config.name.includes('Cowork')) {
    problems.push(prefix + 'config.name 必须包含「Cowork」，实际为 ' + describeValue(config.name))
  }
  if (typeof config.description !== 'string' || config.description.trim() === '') {
    problems.push(prefix + 'config.description 必须是非空字符串')
  }
  if (typeof config.order !== 'number' || !Number.isFinite(config.order)) {
    problems.push(prefix + 'config.order 必须是数字，实际类型为 ' + typeName(config.order))
  }

  // plugins 列表
  const plugins = config.plugins
  if (!Array.isArray(plugins)) {
    problems.push(prefix + 'config.plugins 必须是数组')
    return null
  }
  if (plugins.length < 15) {
    problems.push(prefix + 'config.plugins 至少需要 15 个插件，实际只有 ' + plugins.length + ' 个')
  }
  plugins.forEach((item, index) => {
    if (!isPlainObject(item)) {
      problems.push(prefix + 'config.plugins 第 ' + (index + 1) + ' 项必须是对象')
      return
    }
    if (typeof item.name !== 'string' || item.name.trim() === '') {
      problems.push(prefix + 'config.plugins 第 ' + (index + 1) + ' 项缺少 name')
    }
  })
  const seenIds = new Set()
  for (const item of plugins) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '') continue
    if (seenIds.has(item.id)) problems.push(prefix + 'config.plugins 内 id 重复：' + item.id)
    else seenIds.add(item.id)
  }

  const allPlugins = flattenPlugins(plugins, [])
  const allNames = new Set(allPlugins.map((item) => item.name).filter((name) => typeof name === 'string'))

  // persona 人设前缀
  const persona = allPlugins.find((item) => item.name === PERSONA_NAME)
  if (!persona) {
    problems.push(prefix + '缺少 persona 插件（' + PERSONA_NAME + '），无法校验人设前缀')
  } else {
    const personaConfig = isPlainObject(persona.config) ? persona.config : {}
    const personaPrefix = personaConfig.prefix
    if (typeof personaPrefix !== 'string' || personaPrefix.trim() === '') {
      problems.push(prefix + 'persona 插件缺少非空的 config.prefix')
    } else if (!personaPrefix.includes('Cowork')) {
      problems.push(prefix + 'persona.config.prefix 必须包含「Cowork」')
    }
  }

  // cordis:group 行
  allPlugins
    .filter((item) => item.name === 'cordis:group')
    .forEach((group, index) => {
      const groupLabel = typeof group.id === 'string' && group.id !== '' ? group.id : '第 ' + (index + 1) + ' 个'
      if (group.group !== true) problems.push(prefix + 'cordis:group 行（' + groupLabel + '）必须设置 group: true')
      if (!Array.isArray(group.config)) problems.push(prefix + 'cordis:group 行（' + groupLabel + '）的 config 必须是数组')
    })

  // @local/cowork 行
  const cowork = allPlugins.find((item) => item.name === COWORK_NAME)
  if (!cowork) {
    problems.push(prefix + '未找到 name 为 ' + COWORK_NAME + ' 的插件行')
  } else {
    const coworkConfig = isPlainObject(cowork.config) ? cowork.config : null
    if (!coworkConfig) {
      problems.push(prefix + COWORK_NAME + ' 插件缺少 config 对象')
    } else {
      if (typeof coworkConfig.outputDir !== 'string' || coworkConfig.outputDir.trim() === '') {
        problems.push(prefix + COWORK_NAME + ' 的 config.outputDir 必须是非空字符串')
      }
      if (!DEFAULT_MODES.includes(coworkConfig.defaultMode)) {
        problems.push(
          prefix + COWORK_NAME + ' 的 config.defaultMode 必须是 auto、demo、mock 之一，实际为 ' + describeValue(coworkConfig.defaultMode),
        )
      }
    }
  }

  return { allPlugins, allNames }
}

/**
 * 校验预设 YAML 文本：同一个 insert 列表里必须恰好两个 Agent 预设
 * （config.id = cowork 的「Cowork 协同」与 config.id = cowork-create 的「Cowork 创造」）。
 * @returns {{ok:boolean, problems:string[], parsed:any}}
 */
export function checkPresetText(text) {
  const problems = []
  let parsed = null
  try {
    parsed = parseYaml(text)
  } catch (error) {
    problems.push('YAML 解析失败：' + errorText(error))
    return { ok: false, problems, parsed: null }
  }

  // 1) 顶层结构与 insert
  if (!Array.isArray(parsed)) {
    problems.push('顶层必须是 YAML 列表（第一行形如「- insert:」）')
    return { ok: false, problems, parsed }
  }
  if (parsed.length !== 1) problems.push('顶层必须恰好 1 个元素，实际有 ' + parsed.length + ' 个')
  const top = parsed[0]
  const insert = isPlainObject(top) ? top.insert : null
  if (!Array.isArray(insert)) {
    problems.push('顶层第一个元素必须包含 insert 数组')
    return { ok: false, problems, parsed }
  }

  // 2) 收集所有 Agent 预设行
  const presetRows = insert.filter((row) => isPlainObject(row) && row.name === PRESET_PLUGIN_NAME)
  if (presetRows.length !== REQUIRED_PRESET_COUNT) {
    problems.push(
      'insert 中 name 为 ' + PRESET_PLUGIN_NAME + ' 的预设行必须恰好 ' + REQUIRED_PRESET_COUNT + ' 个，实际有 ' + presetRows.length + ' 个',
    )
  }
  presetRows.forEach((row, index) => {
    if (typeof row.id !== 'string' || row.id.trim() === '') {
      problems.push('第 ' + (index + 1) + ' 个预设行缺少非空 id（如 preset-cowork / preset-cowork-create）')
    }
  })

  // 3) 每个预设的通用校验
  const presets = []
  presetRows.forEach((row, index) => {
    const label = typeof row.id === 'string' && row.id.trim() !== '' ? row.id : '第 ' + (index + 1) + ' 个预设'
    const config = isPlainObject(row.config) ? row.config : null
    if (!config) {
      problems.push('预设行 ' + label + ' 缺少 config 对象')
      return
    }
    const details = checkPresetConfig(label, config, problems)
    if (details) presets.push({ row, label, config, allPlugins: details.allPlugins, allNames: details.allNames })
  })

  // 4) 两个预设之间的区分校验
  if (presets.length === REQUIRED_PRESET_COUNT) {
    const ids = presets.map((preset) => (typeof preset.config.id === 'string' ? preset.config.id : ''))
    if (new Set(ids).size !== ids.length) {
      problems.push('两个预设的 config.id 必须互不相同（当前为 ' + ids.map((id) => describeValue(id)).join('、') + '）')
    }
    const orders = presets
      .map((preset) => preset.config.order)
      .filter((order) => typeof order === 'number' && Number.isFinite(order))
    if (orders.length === REQUIRED_PRESET_COUNT && new Set(orders).size !== orders.length) {
      problems.push('两个预设的 config.order 必须不同（当前都是 ' + orders[0] + '）')
    }
    const names = presets
      .map((preset) => (typeof preset.config.name === 'string' ? preset.config.name : ''))
      .filter((name) => name !== '')
    if (names.length === REQUIRED_PRESET_COUNT && names[0] === names[1]) {
      problems.push('两个预设的 config.name 必须互不相同（当前都是 ' + describeValue(names[0]) + '）')
    }

    const byId = new Map()
    for (const preset of presets) {
      if (typeof preset.config.id === 'string' && preset.config.id !== '') byId.set(preset.config.id, preset)
    }

    // 协同模式（基于 PTC）
    const coworkPreset = byId.get(COWORK_PRESET_ID)
    if (!coworkPreset) {
      problems.push('缺少 config.id 为 ' + COWORK_PRESET_ID + ' 的预设（Cowork 协同）')
    } else {
      requirePluginNames(coworkPreset.label, coworkPreset.allNames, COWORK_REQUIRED_PLUGIN_NAMES, problems)
    }

    // 创造模式（基于 cordis）
    const createPreset = byId.get(CREATE_PRESET_ID)
    if (!createPreset) {
      problems.push('缺少 config.id 为 ' + CREATE_PRESET_ID + ' 的预设（Cowork 创造）')
    } else {
      requirePluginNames(createPreset.label, createPreset.allNames, CREATE_REQUIRED_PLUGIN_NAMES, problems)
      if (createPreset.allNames.has(PTC_PLUGIN_NAME)) {
        problems.push('预设 ' + createPreset.label + ' 不应包含 ' + PTC_PLUGIN_NAME + '（创造模式基于 cordis，与协同模式区分）')
      }
      const skillFs = createPreset.allPlugins.find((item) => item.name === SKILL_FS_NAME)
      if (!skillFs) {
        problems.push('预设 ' + createPreset.label + ' 缺少 ' + SKILL_FS_NAME + '（需配置 customSkillDirs）')
      } else {
        const skillFsConfig = isPlainObject(skillFs.config) ? skillFs.config : null
        if (!skillFsConfig || !Array.isArray(skillFsConfig.customSkillDirs)) {
          problems.push('预设 ' + createPreset.label + ' 的 ' + SKILL_FS_NAME + ' 必须配置 config.customSkillDirs 数组')
        }
      }
    }
  }

  return { ok: problems.length === 0, problems, parsed }
}

/** 读取并校验预设文件；读取失败也转成一条中文问题。 */
export async function checkPresetFile(filePath) {
  const target = path.resolve(String(filePath))
  let text
  try {
    text = await readFile(target, 'utf8')
  } catch (error) {
    return { ok: false, problems: ['无法读取预设文件 ' + target + '：' + errorText(error)], parsed: null }
  }
  return checkPresetText(text)
}

// ------------------------------------------------------------ CLI

function defaultPresetPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cordis.patch.yml')
}

function printUsage() {
  console.log('用法：node scripts/check-preset.mjs [预设文件路径]')
  console.log('  不传路径时校验 ../cordis.patch.yml（cowork 包根目录）。')
  console.log('  成功打印 PRESET_OK 并以 0 退出；失败逐条打印中文问题并以 1 退出。')
}

async function main(argv) {
  const args = argv.filter((arg) => arg !== '')
  if (args.includes('--help') || args.includes('-h')) {
    printUsage()
    return 0
  }
  const explicit = args.find((arg) => !arg.startsWith('-'))
  const target = explicit ? path.resolve(explicit) : defaultPresetPath()
  const result = await checkPresetFile(target)
  if (result.ok) {
    console.log('PRESET_OK')
    return 0
  }
  console.log('预设校验失败：' + target)
  for (const problem of result.problems) console.log(' - ' + problem)
  return 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error('错误：' + errorText(error))
      process.exitCode = 1
    })
}
