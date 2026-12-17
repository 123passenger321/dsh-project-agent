/**
 * cowork 专属模式：预设校验 + 安装器测试。
 *
 * 直接运行（本机沙箱禁止子进程，不要用 node --test）：
 *   node test/preset.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkPresetFile, checkPresetText } from '../scripts/check-preset.mjs'
import { applyInstall, checkInstall, planInstall, uninstall } from '../install.mjs'
import { withTempDir } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const COWORK_DIR = path.resolve(HERE, '..')
const PRESET_PATH = path.join(COWORK_DIR, 'cordis.patch.yml')
const LINK_SPEC = 'link:' + COWORK_DIR.replace(/\\/g, '/')

/** 造假 profile：<root>/dsh-home/profiles/demo/package.json。 */
async function makeProfile(root, patchText) {
  const dshHome = path.join(root, 'dsh-home')
  const profileDir = path.join(dshHome, 'profiles', 'demo')
  await mkdir(profileDir, { recursive: true })
  const profilePath = path.join(profileDir, 'package.json')
  const pkg = { name: 'demo-profile', private: true, dsh: { profile: { bundles: [] } }, dependencies: {} }
  await writeFile(profilePath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  if (patchText !== undefined) await writeFile(path.join(profileDir, 'cordis.patch.yml'), patchText, 'utf8')
  return {
    dshHome,
    profileDir,
    profilePath,
    linkPath: path.join(profileDir, 'node_modules', '@local', 'cowork'),
    options: { dshHome, profile: 'demo', workspace: COWORK_DIR },
  }
}

/** 清掉链接，避免临时目录清理时碰到 junction。 */
async function dropLink(profileDir) {
  const linkPath = path.join(profileDir, 'node_modules', '@local', 'cowork')
  // Windows junction 不能 unlink（EPERM），要先用 rmdir 摘掉链接本身。
  try {
    await rmdir(linkPath)
    return
  } catch {
    // 继续尝试 unlink（非 Windows 的目录符号链接）。
  }
  try {
    await unlink(linkPath)
  } catch {
    // 链接不存在时忽略。
  }
}

async function backupNames(profileDir) {
  const names = await readdir(profileDir)
  return names.filter((name) => name.startsWith('package.json.cowork-backup-'))
}

/** 收集一个预设里所有插件名（含 cordis:group 内嵌的插件）。 */
function pluginNames(preset) {
  const names = new Set()
  const walk = (plugins) => {
    for (const item of plugins) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.name === 'string') names.add(item.name)
      if (Array.isArray(item.config)) walk(item.config)
    }
  }
  walk(preset.config.plugins)
  return names
}

// ------------------------------------------------------------ 预设校验

test('真实 cordis.patch.yml 解析出两个预设，且块标量 / !!js / group 结构正确', async () => {
  const result = await checkPresetFile(PRESET_PATH)
  assert.equal(result.ok, true, '问题：' + result.problems.join('；'))
  assert.deepEqual(result.problems, [])

  const top = result.parsed[0]
  assert.ok(Array.isArray(top.insert), '顶层 insert 应为数组')
  const presetRows = top.insert.filter((row) => row && row.name === '@deepseek-ai/dsh-agent-preset')
  assert.equal(presetRows.length, 2, '应恰好解析出 2 个 Agent 预设')
  const byId = new Map(presetRows.map((row) => [row.config.id, row]))
  assert.deepEqual([...byId.keys()].sort(), ['cowork', 'cowork-create'])

  const cowork = byId.get('cowork')
  assert.equal(cowork.id, 'preset-cowork')
  assert.equal(cowork.config.name, 'Cowork 协同')
  assert.equal(typeof cowork.config.order, 'number')
  assert.ok(cowork.config.plugins.length >= 15)
  const coworkNames = pluginNames(cowork)
  assert.ok(coworkNames.has('@deepseek-ai/dsh-tool-registry-ptc'), 'Cowork 协同应含 tool-executor-ptc')
  assert.ok(coworkNames.has('@deepseek-ai/dsh-tool-fs'))
  assert.ok(coworkNames.has('@local/cowork'))

  const create = byId.get('cowork-create')
  assert.equal(create.id, 'preset-cowork-create')
  assert.equal(create.config.name, 'Cowork 创造')
  assert.equal(typeof create.config.order, 'number')
  assert.ok(create.config.plugins.length >= 15)
  const createNames = pluginNames(create)
  assert.ok(createNames.has('@deepseek-ai/dsh-tool-cordis'), 'Cowork 创造应含 tool-cordis')
  assert.ok(createNames.has('@deepseek-ai/dsh-tool-skill'))
  assert.ok(createNames.has('@deepseek-ai/dsh-skill-filesystem'))
  assert.ok(!createNames.has('@deepseek-ai/dsh-tool-registry-ptc'), 'Cowork 创造不应含 tool-executor-ptc')
  const skillFs = create.config.plugins.find((item) => item.name === '@deepseek-ai/dsh-skill-filesystem')
  assert.ok(skillFs, '应找到 skill-filesystem 行')
  assert.ok(Array.isArray(skillFs.config.customSkillDirs), 'skill-filesystem 应配置 customSkillDirs 数组')

  assert.notEqual(cowork.config.name, create.config.name, '两个预设 name 必须不同')
  assert.notEqual(cowork.config.order, create.config.order, '两个预设 order 必须不同')

  const persona = cowork.config.plugins.find((item) => item.name === '@deepseek-ai/dsh-persona')
  assert.ok(persona, '应找到 persona 插件')
  assert.ok(persona.config.prefix.includes('Operating rules'), '块标量应保留内容与换行')
  assert.ok(persona.config.prefix.includes('Provenance and self-healing'), 'v0.2 溯源/自愈协议应写进人格')
  assert.ok(persona.config.prefix.endsWith('kimi-not-needed is never repaired and never rerun.'), '|- 应去掉末尾换行')

  const jsRows = cowork.config.plugins.filter(
    (item) => typeof item.disabled === 'string' && item.disabled.startsWith('!!js'),
  )
  assert.equal(jsRows.length, 2, '!!js 表达式应原样保留')

  const planning = cowork.config.plugins.find((item) => item.id === 'planning')
  assert.equal(planning.group, true)
  assert.ok(Array.isArray(planning.config))
})

test('坏样例：删掉 persona 行 / 改名 @local/cowork / order 设为字符串都会被拒绝', async () => {
  const text = await readFile(PRESET_PATH, 'utf8')

  const withoutPersona = text
    .split('\n')
    .filter((line) => !line.includes("'@deepseek-ai/dsh-persona'"))
    .join('\n')
  const noPersona = checkPresetText(withoutPersona)
  assert.equal(noPersona.ok, false)
  assert.ok(
    noPersona.problems.some((problem) => problem.includes('persona')),
    '应提示 persona 问题：' + noPersona.problems.join(' | '),
  )

  const renamed = checkPresetText(text.replace("name: '@local/cowork'", "name: '@local/cowork-renamed'"))
  assert.equal(renamed.ok, false)
  assert.ok(
    renamed.problems.some((problem) => problem.includes('@local/cowork')),
    '应提示 @local/cowork 问题：' + renamed.problems.join(' | '),
  )

  const badOrder = checkPresetText(text.replace('order: 7', "order: '七'"))
  assert.equal(badOrder.ok, false)
  assert.ok(
    badOrder.problems.some((problem) => problem.includes('order')),
    '应提示 order 问题：' + badOrder.problems.join(' | '),
  )

  const sameId = checkPresetText(text.replace('id: cowork-create', 'id: cowork'))
  assert.equal(sameId.ok, false)
  assert.ok(
    sameId.problems.some((problem) => problem.includes('互不相同')),
    '应提示两个预设的 config.id 相同：' + sameId.problems.join(' | '),
  )
})

// ------------------------------------------------------------ 安装 / 检查 / 卸载

test('applyInstall：依赖、bundles、链接就位；重复安装幂等；checkInstall 由 false 变 true', async () => {
  await withTempDir(async (root) => {
    const profile = await makeProfile(root)
    try {
      const before = await checkInstall(profile.options)
      assert.equal(before.ok, false)
      assert.ok(before.steps.some((step) => step.name === 'dependencies' && step.status === 'missing'))

      const result = await applyInstall(profile.options)
      assert.equal(result.ok, true)

      const raw = await readFile(profile.profilePath, 'utf8')
      const pkg = JSON.parse(raw)
      assert.equal(pkg.dependencies['@local/cowork'], LINK_SPEC)
      assert.deepEqual(pkg.dsh.profile.bundles, ['@local/cowork'])
      assert.equal(raw.endsWith('\n'), true)
      assert.ok((await backupNames(profile.profileDir)).length >= 1)

      const linkStat = await lstat(profile.linkPath)
      assert.equal(linkStat.isDirectory() || linkStat.isSymbolicLink(), true)
      // 不同 Windows 文件系统上，junction 在 lstat 里可能表现为目录或符号链接；
      // realpath 会解析到 workspace，由此证明链接指向本仓库而不是复制了一份。
      const resolvedLink = await realpath(profile.linkPath)
      assert.notEqual(path.resolve(profile.linkPath), resolvedLink)
      assert.equal(resolvedLink, await realpath(COWORK_DIR))

      const again = await applyInstall(profile.options)
      assert.equal(again.ok, true)
      const pkgAgain = JSON.parse(await readFile(profile.profilePath, 'utf8'))
      assert.equal(pkgAgain.dsh.profile.bundles.filter((item) => item === '@local/cowork').length, 1)
      assert.equal(pkgAgain.dependencies['@local/cowork'], LINK_SPEC)

      const after = await checkInstall(profile.options)
      assert.equal(after.ok, true)
      assert.ok(after.steps.every((step) => step.status === 'ok'), JSON.stringify(after.steps))

      const plan = await planInstall(profile.options)
      assert.equal(plan.ok, true)
    } finally {
      await dropLink(profile.profileDir)
    }
  })
})

test('dryRun 不产生任何文件改动', async () => {
  await withTempDir(async (root) => {
    const profile = await makeProfile(root)
    const beforeText = await readFile(profile.profilePath, 'utf8')
    const result = await applyInstall(Object.assign({}, profile.options, { dryRun: true }))
    assert.equal(result.ok, true)
    assert.equal(result.dryRun, true)
    assert.equal(await readFile(profile.profilePath, 'utf8'), beforeText)
    assert.equal(existsSync(path.join(profile.profileDir, 'node_modules')), false)
    assert.ok(result.steps.some((step) => step.status === 'will'))
    assert.deepEqual(await backupNames(profile.profileDir), [])
  })
})

test('uninstall：删除依赖、bundles 条目与链接；备份保留且幂等', async () => {
  await withTempDir(async (root) => {
    const profile = await makeProfile(root)
    try {
      const installed = await applyInstall(profile.options)
      assert.equal(installed.ok, true)

      const result = await uninstall(profile.options)
      assert.equal(result.ok, true)

      const pkg = JSON.parse(await readFile(profile.profilePath, 'utf8'))
      assert.equal(pkg.dependencies['@local/cowork'], undefined)
      assert.deepEqual(pkg.dsh.profile.bundles, [])
      assert.equal(existsSync(profile.linkPath), false)
      assert.ok((await backupNames(profile.profileDir)).length >= 1)

      const again = await uninstall(profile.options)
      assert.equal(again.ok, true)
      const pkgAgain = JSON.parse(await readFile(profile.profilePath, 'utf8'))
      assert.deepEqual(pkgAgain.dsh.profile.bundles, [])
    } finally {
      await dropLink(profile.profileDir)
    }
  })
})

test('profile 不存在：中文报错且不创建目录', async () => {
  await withTempDir(async (root) => {
    const dshHome = path.join(root, 'not-installed')
    await assert.rejects(
      () => applyInstall({ dshHome, profile: 'ghost', workspace: COWORK_DIR }),
      (error) => {
        assert.match(error.message, /不存在/)
        return true
      },
    )
    assert.equal(existsSync(dshHome), false)

    const check = await checkInstall({ dshHome, profile: 'ghost', workspace: COWORK_DIR })
    assert.equal(check.ok, false)
    assert.equal(check.steps[0].status, 'missing')
  })
})

test('setDefault：把 agent-preset-registry 的 selectedDefault 改为 cowork', async () => {
  await withTempDir(async (root) => {
    const patchText = [
      '- id: agent-preset-registry',
      '  name: "@deepseek-ai/dsh-agent-preset-registry"',
      '  config:',
      '    default: standard',
      '    selectedDefault: ops-ptc',
      '- id: agent-loop',
      '  name: "@deepseek-ai/dsh-agent-loop"',
      '  config:',
      '    agents: []',
      '',
    ].join('\n')
    const profile = await makeProfile(root, patchText)
    try {
      const result = await applyInstall(Object.assign({}, profile.options, { setDefault: true }))
      assert.equal(result.ok, true)
      const text = await readFile(path.join(profile.profileDir, 'cordis.patch.yml'), 'utf8')
      assert.match(text, /selectedDefault: cowork/)
      assert.doesNotMatch(text, /selectedDefault: ops-ptc/)
      assert.ok((await readdir(profile.profileDir)).some((name) => name.startsWith('cordis.patch.yml.cowork-backup-')))
      const defaultStep = result.steps.find((step) => step.name === 'default')
      assert.equal(defaultStep.status, 'ok')
    } finally {
      await dropLink(profile.profileDir)
    }
  })
})

test('setDefault 找不到 agent-preset-registry：安装仍成功，只提示无法设置默认', async () => {
  await withTempDir(async (root) => {
    const profile = await makeProfile(root, '- id: nothing\n  name: "x"\n')
    try {
      const result = await applyInstall(Object.assign({}, profile.options, { setDefault: true }))
      assert.equal(result.ok, true)
      const defaultStep = result.steps.find((step) => step.name === 'default')
      assert.equal(defaultStep.status, 'skip')
      assert.match(defaultStep.detail, /无法设置默认模式/)
    } finally {
      await dropLink(profile.profileDir)
    }
  })
})
