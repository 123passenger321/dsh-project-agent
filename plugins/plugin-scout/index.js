/**
 * plugin-scout —— DSH Host 插件：按任务需求到 GitHub / 插件市场发现并安装「极大提升」插件，然后直接调用其工具。
 *
 * 设计：
 *   - 纯 Node 实现，零第三方依赖；所有网络/解析逻辑在 lib/ 下，可按模块单测；
 *   - 本文件只做「DSH 适配 + 编排」：注册 8 个模型可调用工具、走 DSH 审批、调用 pluginManager 安装、调用 tools 注册表执行新工具；
 *   - 安装第三方代码属于高危操作：必须 confirm:true + 会话内审批（approval 服务）双门禁；默认不自动安装；
 *   - 安装来源一律固定版本：npm 用 name@version，GitHub 用 git+https://...#commit 的 40 位提交号，可审计、可回滚。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { resolveConfig } from './lib/config.mjs'
import { analyzeTask, scoreTextMatch } from './lib/needs.mjs'
import { createGithub } from './lib/github.mjs'
import { discoverCandidates, loadIndex, mergeCandidates, DEFAULT_INDEXES, DEFAULT_HUBS } from './lib/sources.mjs'
import { inspectCandidate } from './lib/manifest.mjs'
import { scoreInspection, rankScored } from './lib/score.mjs'
import { buildGitSpec } from './lib/resolve.mjs'
import { createLedger } from './lib/provenance.mjs'
import { createInstaller } from './lib/install.mjs'
import { listAvailableTools, invokeTool, resolveToolName } from './lib/invoke.mjs'
import {
  renderStatus,
  renderFind,
  renderInspect,
  renderInstall,
  renderInvoke,
  renderAuto,
  renderList,
  renderRemove,
} from './lib/render.mjs'

export const name = 'plugin-scout'
export const inject = ['tools']

const CRED_KEY = 'plugin-scout.github'
const MAX_FIND_INSPECT = 8

/** 把任意值压成可读文本（兜底渲染）。 */
function renderValue(value, limit = 12000) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…（已截断，共 ${text.length} 字符）`
}

/** 统一工具定义：execute 返回 { text, data }，渲染只输出 text；抛错也转成可读失败结果。 */
function tool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters ?? {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : renderValue(value) }],
    },
    execute: async (args, exec) => {
      try {
        return await def.execute(args ?? {}, exec)
      } catch (error) {
        const message = error?.message ?? String(error)
        return {
          text: `plugin-scout 执行失败：${message}`,
          data: { ok: false, error: { code: error?.code ?? 'operation-error', message } },
        }
      }
    },
  }
}

/** 结果包装：成功 payload 抛错也兜住，永远给模型一段可读文本；data 必须是严格 JSON（去掉 undefined/NaN）。 */
function result(renderFn, payload) {
  let text
  try {
    text = renderFn(payload)
  } catch (error) {
    text = `渲染失败：${error?.message ?? error}\n\n${renderValue(payload)}`
  }
  let data
  try {
    data = JSON.parse(JSON.stringify(payload))
  } catch {
    data = { ok: false, error: { code: 'serialize-failed', message: '结果不是可序列化 JSON，详见 text' } }
  }
  return { text, data }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function apply(ctx, config = {}) {
  const bootLog = (message) => {
    try {
      const dshHome = process.env.DSH_HOME || path.join(homedir(), '.dsh')
      const bootFile = path.join(dshHome, 'plugin-scout', 'boot.log')
      mkdirSync(path.dirname(bootFile), { recursive: true })
      appendFileSync(
        bootFile,
        `[${new Date().toISOString()}] pid=${process.pid} ${message}\n`,
      )
    } catch {
      /* 诊断日志失败不影响插件 */
    }
  }
  bootLog(`apply start; tools=${typeof ctx.get('tools')?.register}; config=${JSON.stringify(config ?? {})}`)
  const cfg = resolveConfig(config, process.env, {
    runtimeVersion: process.env.DSH_RUNTIME_VERSION ?? null,
  })

  let logger = console
  if (typeof ctx.logger === 'function') {
    try {
      logger = ctx.logger('plugin-scout')
    } catch {
      logger = console
    }
  }
  const log = logger

  const nodeFs = { readFile, writeFile, rename, rm, mkdir }
  const ledger = createLedger({ fs: nodeFs, file: cfg.ledgerFile, now: () => Date.now() })

  // manager 按调用时解析：不同 profile 可能没有插件管理服务。
  const managerFacade = {
    installBundle(spec, options) {
      const manager = ctx.get('pluginManager')
      if (!manager) throw new Error('当前 profile 未挂载 pluginManager 服务，无法安装插件')
      return manager.installBundle(spec, options)
    },
    removeBundle(bundleName) {
      const manager = ctx.get('pluginManager')
      if (!manager) throw new Error('当前 profile 未挂载 pluginManager 服务，无法卸载插件')
      return manager.removeBundle(bundleName)
    },
    listBundles() {
      const manager = ctx.get('pluginManager')
      if (!manager) throw new Error('当前 profile 未挂载 pluginManager 服务')
      return manager.listBundles()
    },
  }
  const installer = createInstaller({ manager: managerFacade, ledger, log, now: () => Date.now() })

  const deps = {
    // 测试钩子：单测可通过 config.__deps 注入 fake fetch / 固定时钟；生产不传。
    fetch: config?.__deps?.fetch ?? ((...args) => globalThis.fetch(...args)),
    now: config?.__deps?.now ?? (() => Date.now()),
    log,
    env: config?.__deps?.env ?? process.env,
    timeoutMs: cfg.timeoutMs,
    // 让 sources 的 git installSpec 与 resolve 使用同一实现，避免两份规则漂移。
    buildGitSpec: (source) => buildGitSpec(source),
  }

  // ------------------------------------------------------------ 服务访问

  const getTools = () => ctx.get('tools')
  const getManager = () => ctx.get('pluginManager')
  const getApproval = () => ctx.get('approval')
  const getMarket = () => {
    try {
      return ctx.get('pluginMarket')
    } catch {
      return undefined
    }
  }

  /** 从 DSH 凭据读 GitHub Token（可选；失败返回 undefined）。 */
  let tokenLoaded = false
  async function ensureToken() {
    if (tokenLoaded) return cfg.githubToken
    tokenLoaded = true
    if (cfg.githubToken) return cfg.githubToken
    const credentials = ctx.get('credentials')
    if (!credentials) return null
    try {
      const record = await credentials.readRecord(CRED_KEY)
      if (record && record.kind === 'api-key' && record.key) cfg.githubToken = String(record.key)
    } catch (error) {
      log.warn?.(`读取 plugin-scout GitHub 凭据失败：${error?.message ?? error}`)
    }
    return cfg.githubToken
  }

  /** 建 GitHub 客户端（token 就绪后缓存）。 */
  let github = null
  async function getGithub() {
    await ensureToken()
    if (!github) {
      github = createGithub(deps, {
        token: cfg.githubToken,
        timeoutMs: cfg.timeoutMs,
        cacheTtlMs: cfg.cacheTtlMs,
        maxBytes: cfg.maxFileBytes,
        userAgent: cfg.userAgent,
      })
    }
    return github
  }

  /** 已注册工具名（用于计算能力增量）。 */
  function registeredToolNames(agent) {
    const tools = getTools()
    if (!tools || typeof tools.definitions !== 'function') return []
    try {
      return tools.definitions(agent).map((definition) => definition.name)
    } catch {
      return []
    }
  }

  /** 已安装的 bundle 名（pluginManager 可用时）。 */
  async function installedBundleNames() {
    const manager = getManager()
    if (!manager) return []
    try {
      const bundles = await manager.listBundles()
      return (bundles ?? []).map((bundle) => bundle.name).filter(Boolean)
    } catch {
      return []
    }
  }

  /** 解析器：把 owner/repo、包名、index 条目名解析成 Candidate。 */
  async function resolveCandidate(target, version, agent) {
    const text = String(target ?? '').trim()
    if (text === '') throw new TypeError('target 不能为空')

    // 1) owner/repo
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text) && !text.startsWith('@')) {
      const gh = await getGithub()
      const repo = await gh.getRepo(text)
      if (repo.ok) return candidateFromRepo(repo.repo, version)
      log.warn?.(`getRepo(${text}) 失败：${repo.error?.code} ${repo.error?.message}，改用市场索引匹配`)
    }

    // 2) 市场索引里的条目（按包名 / 标题 / repository 匹配）
    const indexes = await marketIndexUrls()
    for (const url of indexes) {
      const loaded = await loadIndex(url, deps, cfg)
      if (!loaded.ok) continue
      const entry = loaded.entries.find(
        (candidate) =>
          candidate.name === text ||
          candidate.title === text ||
          candidate.fullName === text ||
          candidate.repositoryUrl === text,
      )
      if (entry) return version === undefined ? entry : { ...entry, version }
    }

    // 3) npm 包名（含 @scope/name、name@version）
    const at = text.lastIndexOf('@')
    const pkgName = text.startsWith('@') && at <= 0 ? text : at > 0 ? text.slice(0, at) : text
    const pkgVersion = version ?? (at > 0 ? text.slice(at + 1) : undefined)
    if (/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(pkgName)) {
      return npmCandidate(pkgName, pkgVersion ?? null)
    }

    // 4) GitHub 仓库搜索
    const gh = await getGithub()
    const found = await gh.searchRepositories(text, { limit: 5 })
    if (found.ok && found.items.length > 0) return candidateFromRepo(found.items[0], version)
    throw new Error(`无法解析 target：${text}（支持 owner/repo、npm 包名、插件市场条目名）`)
  }

  /** npm 包直接构造候选（jsDelivr 体检，无需 GitHub API）。 */
  function npmCandidate(pkgName, version) {
    return {
      id: `npm:${pkgName}${version ? `@${version}` : ''}`,
      kind: 'index',
      fullName: '',
      owner: '',
      name: pkgName,
      title: pkgName,
      description: {},
      category: undefined,
      keywords: [],
      labels: [],
      stars: null,
      updatedAt: null,
      homepage: null,
      repositoryUrl: null,
      installSpec: version ? `${pkgName}@${version}` : null,
      source: { type: 'npm', version: version ?? undefined },
      indexUrl: null,
      hubRepos: [],
      discoveredBy: 'npm',
    }
  }

  /** GitHub 仓库 → Candidate。 */
  function candidateFromRepo(repo, version) {
    const [owner, repoName] = String(repo.fullName).split('/')
    return {
      id: `github:${repo.fullName}`,
      kind: 'github',
      fullName: repo.fullName,
      owner,
      name: repoName,
      title: repo.fullName,
      description: repo.description ? { en: repo.description } : {},
      category: undefined,
      keywords: repo.topics ?? [],
      labels: [],
      stars: repo.stars ?? null,
      updatedAt: repo.updatedAt ?? null,
      homepage: repo.htmlUrl ?? null,
      repositoryUrl: repo.htmlUrl ?? `https://github.com/${repo.fullName}`,
      installSpec: null,
      source: { type: 'git', version },
      indexUrl: null,
      hubRepos: [],
      discoveredBy: 'github-search',
    }
  }

  /** 当前可用的市场索引 URL（配置 + pluginMarket 服务里已配置的）。 */
  async function marketIndexUrls() {
    const urls = [...cfg.indexes]
    const market = getMarket()
    if (market && typeof market.listIndexes === 'function') {
      try {
        for (const index of market.listIndexes()) {
          if (index && typeof index.url === 'string' && index.error === undefined && !urls.includes(index.url)) urls.push(index.url)
        }
      } catch (error) {
        log.warn?.(`读取 pluginMarket 已配置索引失败：${error?.message ?? error}`)
      }
    }
    return urls
  }

  /** 体检 + 打分。 */
  async function inspectAndScore(candidate, need, agent) {
    const inspection = await inspectCandidate(candidate, deps, cfg)
    // 评分层需要候选的 stars/updatedAt/description/category 等元数据（体检结果本身没有）。
    if (inspection && typeof inspection === 'object') inspection.candidate = candidate
    if (!inspection.ok) return { candidate, inspection, score: null }
    const names = [...registeredToolNames(agent), ...(await installedBundleNames())]
    const baseScore = scoreInspection(inspection, need, {
      registeredToolNames: names,
      runtimeVersion: cfg.runtimeVersion,
      config: cfg,
    })
    const score = refineScore(baseScore, inspection, candidate, need)
    return { candidate, inspection, score }
  }

  /** 审批：install 前必须过会话审批；没有 approval 服务时退化为 confirm:true。 */
  async function requireApproval(exec, subject, justification) {
    const approval = getApproval()
    if (!approval || typeof approval.request !== 'function' || !exec?.agent) {
      return { ok: true, warning: '当前 profile 没有审批服务，仅依赖 confirm:true 作为用户确认' }
    }
    try {
      const outcome = await approval.request({
        agent: exec.agent,
        toolName: 'plugin_scout_install',
        ...(exec.callId === undefined ? {} : { callId: exec.callId }),
        reason: `${subject}：${justification}`,
        signal: exec.signal,
      })
      if (outcome === 'allowed-once') return { ok: true }
      return {
        ok: false,
        error: {
          code: `approval-${outcome}`,
          message:
            outcome === 'rejected'
              ? '用户拒绝了安装审批；没有安装任何东西。把候选与风险说明交给用户，等用户决定后再重试。'
              : '审批未完成（取消或没有可用审批者）；没有安装任何东西。',
        },
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'approval-unavailable',
          message: `无法发起审批（${error?.message ?? error}）；为安全起见没有安装。可让用户改用 plugin_manager 手动安装。`,
        },
      }
    }
  }

  /** owner 白/黑名单。 */
  function ownerPolicyViolation(candidate) {
    const owner = String(candidate?.owner ?? '').toLowerCase()
    if (cfg.allowedOwners.length > 0 && !cfg.allowedOwners.includes(owner)) {
      return { code: 'owner-not-allowed', message: `owner ${owner || '(未知)'} 不在 allowedOwners 白名单内` }
    }
    if (cfg.blockedOwners.includes(owner)) {
      return { code: 'owner-blocked', message: `owner ${owner} 在 blockedOwners 黑名单内` }
    }
    return null
  }

  /** 找出 ledger 里某个工具所属的条目并记账。 */
  async function touchLedgerForTool(toolName) {
    const loaded = await ledger.load()
    if (!loaded.ok) return
    const entry = loaded.entries.find(
      (item) => Array.isArray(item.visibleTools) && item.visibleTools.includes(toolName),
    )
    if (!entry) return
    await ledger.update(entry.name, {
      lastUsedAt: new Date().toISOString(),
      uses: (Number(entry.uses) || 0) + 1,
    })
  }

  /** 安装完成后新增的工具（用安装前后注册表差集）。 */
  function diffTools(before, agent, declaredModules = []) {
    const after = new Set(registeredToolNames(agent))
    const added = [...after].filter((toolName) => !before.includes(toolName))
    return added.sort()
  }

  function toolDefinitionOf(toolName, agent) {
    const tools = getTools()
    if (!tools || typeof tools.get !== 'function') return null
    try {
      return tools.get(toolName, agent) ?? null
    } catch {
      return null
    }
  }

  /** 体检结果的可序列化摘要：find/auto 的模型输出不需要 patch 原文，避免结果过大。 */
  function inspectionDigest(inspection) {
    if (!inspection) return null
    const pkg = inspection.pkg ?? null
    return {
      ok: inspection.ok,
      isBundle: inspection.isBundle,
      packageDir: inspection.packageDir ?? '',
      pkg: pkg
        ? {
            name: pkg.name,
            version: pkg.version,
            description: pkg.description,
            license: pkg.license,
            engines: pkg.engines,
          }
        : null,
      declaredTools: inspection.declaredTools ?? [],
      tools: inspection.tools ?? [],
      security: inspection.security,
      installSpec: inspection.installSpec,
      commit: inspection.commit,
      version: inspection.version,
      compatibility: inspection.compatibility,
      notes: inspection.notes ?? [],
      error: inspection.error ?? null,
    }
  }

  /** 把「候选 + 分数」合并成渲染层能直接消费的形状。 */
  function displayEntry(candidate, score) {
    return score ? { candidate, score, inspection: inspectionDigest(score.inspection) } : { candidate }
  }

  const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0))

  /** 候选「聚焦度」：标题/包名/分类/关键词与任务需求的匹配，避免长描述里顺带提到一个词就高分。 */
  function focusOf(candidate, need) {
    const text = [
      candidate.fullName,
      candidate.name,
      candidate.title,
      candidate.category,
      (candidate.keywords ?? []).join(' '),
      (candidate.labels ?? []).join(' '),
    ]
      .filter((item) => typeof item === 'string' && item !== '')
      .join(' ')
    return clamp01(scoreTextMatch(text, need)?.relevance ?? 0)
  }

  /**
   * 复核分数：把「标题/分类聚焦度」计入 relevance，并把与需求分类不符的候选降权。
   * 官方分数保留在 score.base 里，便于解释；reasons 会追加一条 focus 说明。
   */
  function refineScore(score, inspection, candidate, need) {
    if (!score || score.ok !== true) return score
    const categories = Array.isArray(need.categories) ? need.categories : []
    const category = typeof candidate.category === 'string' ? candidate.category : ''
    const categoryMatch = category !== '' && categories.includes(category)
    const focus = focusOf(candidate, need)
    const baseRelevance = Number(score.relevance) || 0
    let relevance = Math.round(baseRelevance * (0.55 + 0.45 * focus))
    if (categoryMatch) relevance = Math.min(35, relevance + 6)
    relevance = Math.max(0, Math.min(35, relevance))
    const total = Math.max(
      0,
      Math.min(100, Math.round(relevance + score.capability + score.quality + score.compatibility + score.docs - score.penalty)),
    )
    const securityLevel = inspection?.security?.level ?? 'ok'
    const isHuge = total >= cfg.minBoostScore && relevance >= 21 && (score.deltaTools?.length ?? 0) > 0 && securityLevel !== 'risk'
    const verdict = isHuge ? 'huge' : total >= 60 && (score.deltaTools?.length ?? 0) > 0 ? 'useful' : total >= 40 ? 'marginal' : 'reject'
    const notices = []
    if (categoryMatch) notices.push(`分类命中 ${category}`)
    else if (category !== '') notices.push(`分类 ${category} 与需求分类不符，已降权`)
    if (focus < 0.3) notices.push('标题/包名与需求关联弱')
    return {
      ...score,
      base: { total: score.total, relevance: baseRelevance, verdict: score.verdict, isHuge: score.isHuge },
      total,
      relevance,
      verdict,
      isHuge,
      focusRelevance: focus,
      categoryMatch,
      reasons: [
        {
          code: 'focus',
          weight: relevance - baseRelevance,
          text: `聚焦度 ${(focus * 100).toFixed(0)}%${notices.length > 0 ? `（${notices.join('；')}）` : ''}；相关度 ${baseRelevance}→${relevance}`,
        },
        ...(Array.isArray(score.reasons) ? score.reasons : []),
      ],
    }
  }

  /** 粗排：聚焦度为主、全文匹配为辅，决定体检哪几个候选。 */
  function rankForInspection(candidates, need) {
    return candidates
      .map((candidate) => {
        const focus = focusOf(candidate, need)
        const prematch = clamp01(candidate.prematch?.relevance ?? 0)
        const categoryMatch = candidate.category && (need.categories ?? []).includes(candidate.category) ? 1 : 0
        return { candidate, focus, score: focus * 0.7 + prematch * 0.3 + categoryMatch * 0.05 }
      })
      .sort((a, b) => b.score - a.score || (Number(b.candidate.stars) || 0) - (Number(a.candidate.stars) || 0))
  }

  function describeTool(toolName, agent) {
    const definition = toolDefinitionOf(toolName, agent)
    if (!definition) return { name: toolName, description: null, parameters: null }
    return { name: toolName, description: definition.description ?? null, parameters: definition.parameters ?? null }
  }

  // ------------------------------------------------------------ 工具：status

  const tools = []

  tools.push(
    tool({
      name: 'plugin_scout_status',
      description:
        'Check plugin-scout readiness: configured plugin-market indexes, GitHub API rate limit, whether the profile plugin manager is available, the installed-by-scout ledger, and the safety settings. Call this first.',
      parameters: {
        probe: { type: 'boolean', description: 'Also HEAD-check every configured index URL (default false).' },
      },
      execute: async (args, exec) => {
        const manager = getManager()
        const ledgerState = await ledger.load()
        let bundles = []
        if (manager) {
          try {
            const listed = await manager.listBundles()
            bundles = (listed ?? []).map((bundle) => ({ name: bundle.name, version: bundle.version, enabled: bundle.enabled }))
          } catch (error) {
            log.warn?.(`listBundles 失败：${error?.message ?? error}`)
          }
        }
        const probes = []
        if (args.probe) {
          for (const url of await marketIndexUrls()) {
            const started = Date.now()
            try {
              const response = await deps.fetch(url, {
                method: 'HEAD',
                signal: AbortSignal.timeout(cfg.timeoutMs),
                headers: { 'user-agent': cfg.userAgent },
              })
              probes.push({ url, ok: response.ok, status: response.status, durationMs: Date.now() - started })
            } catch (error) {
              probes.push({ url, ok: false, error: error?.message ?? String(error), durationMs: Date.now() - started })
            }
          }
        }
        const gh = await getGithub()
        const rate = gh.rate()
        const payload = {
          ok: true,
          config: {
            indexes: cfg.indexes,
            hubs: cfg.hubs,
            githubToken: Boolean(cfg.githubToken),
            minBoostScore: cfg.minBoostScore,
            minRelevance: cfg.minRelevance,
            autoInstall: cfg.autoInstall,
            allowedOwners: cfg.allowedOwners,
            blockedOwners: cfg.blockedOwners,
            ledgerFile: cfg.ledgerFile,
            runtimeVersion: cfg.runtimeVersion,
          },
          manager: { available: Boolean(manager), bundles },
          ledger: {
            ok: ledgerState.ok,
            count: ledgerState.entries?.length ?? 0,
            entries: (ledgerState.entries ?? []).slice(0, 5),
            warnings: ledgerState.warnings ?? [],
          },
          github: { rate, token: Boolean(cfg.githubToken) },
          probes,
          tools: { total: registeredToolNames(exec.agent).length },
        }
        return result(renderStatus, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：find

  tools.push(
    tool({
      name: 'plugin_scout_find',
      description:
        'Given what the current task needs, analyze the requirement, search configured plugin-market indexes + curated GitHub lists + GitHub repository search, health-check the top candidates (bundle manifest, tools it adds, security flags), and return a ranked shortlist with a 0-100 "boost score". Read-only: installs nothing.',
      parameters: {
        task: { type: 'string', required: true, description: 'The current task or capability need, in the user\'s words (Chinese or English).' },
        sources: {
          type: 'array',
          items: { type: 'string' },
          description: 'Restrict discovery sources: index, github, hub. Omit for all.',
        },
        inspect: { type: 'boolean', description: 'Health-check the top candidates and score them (default true).' },
        top: { type: 'number', description: `How many candidates to inspect and score, 1-${MAX_FIND_INSPECT} (default 3).` },
        limit: { type: 'number', description: 'How many discovery results to return, 1-20 (default 10).' },
      },
      execute: async (args, exec) => {
        const task = String(args.task ?? '').trim()
        if (task === '') throw new TypeError('task 不能为空')
        const need = analyzeTask(task, { maxQueries: cfg.maxSearchQueries })
        const discovery = await discoverCandidates(need, deps, { ...cfg, indexes: await marketIndexUrls() })
        if (!discovery.ok) {
          return result(renderFind, { ok: false, need, error: discovery.error, sources: discovery.sources ?? [], candidates: [] })
        }
        const wanted = Array.isArray(args.sources) && args.sources.length > 0 ? args.sources : null
        let candidates = discovery.candidates
        if (wanted) candidates = candidates.filter((candidate) => wanted.includes(candidate.kind) || wanted.includes(candidate.discoveredBy))
        for (const candidate of candidates) {
          candidate.prematch = scoreTextMatch(
            `${candidate.title ?? ''} ${candidate.description?.zh ?? ''} ${candidate.description?.en ?? ''} ${candidate.keywords?.join(' ') ?? ''} ${candidate.category ?? ''}`,
            need,
          )
        }
        const limit = Math.min(20, Math.max(1, Number(args.limit) || 10))
        const wantInspect = args.inspect !== false
        const top = Math.min(MAX_FIND_INSPECT, Math.max(1, Number(args.top) || 3))
        // 先按「聚焦度」选体检目标，避免长描述顺带命中关键词的候选占满名额。
        const inspectionOrder = rankForInspection(candidates, need)
        const inspected = []
        if (wantInspect) {
          for (const { candidate } of inspectionOrder.slice(0, top)) {
            const entry = await inspectAndScore(candidate, need, exec.agent)
            inspected.push(entry)
          }
        }
        const scored = rankScored(
          inspected.filter((entry) => entry.score).map((entry) => ({ ...entry.score, candidate: entry.candidate, inspection: entry.inspection })),
        )
        const scoredIds = new Set(scored.map((entry) => entry.candidate.id))
        const displayCandidates = [
          ...scored.map((entry) => displayEntry(entry.candidate, entry)),
          ...inspectionOrder
            .filter(({ candidate }) => !scoredIds.has(candidate.id))
            .map(({ candidate }) => displayEntry(candidate, null)),
        ].slice(0, limit)
        const payload = {
          ok: true,
          task,
          need,
          sources: discovery.sources ?? [],
          errors: discovery.errors ?? [],
          rate: discovery.rate ?? null,
          total: candidates.length,
          candidates: displayCandidates,
          ranked: scored.map((entry) => ({
            candidate: entry.candidate,
            total: entry.total,
            verdict: entry.verdict,
            isHuge: entry.isHuge,
            relevance: entry.relevance,
            capability: entry.capability,
            quality: entry.quality,
            compatibility: entry.compatibility,
            docs: entry.docs,
            penalty: entry.penalty,
            deltaTools: entry.deltaTools,
            risks: entry.risks,
            reasons: entry.reasons,
            inspection: inspectionDigest(entry.inspection),
          })),
          best: scored[0]
            ? {
                candidate: scored[0].candidate,
                total: scored[0].total,
                verdict: scored[0].verdict,
                isHuge: scored[0].isHuge,
                inspection: inspectionDigest(scored[0].inspection),
              }
            : null,
          thresholds: { minBoostScore: cfg.minBoostScore, minRelevance: cfg.minRelevance },
        }
        return result(renderFind, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：inspect

  tools.push(
    tool({
      name: 'plugin_scout_inspect',
      description:
        'Health-check one plugin before installing: resolve owner/repo, npm package (name@version) or a plugin-market entry name; then report its bundle patch, the DSH plugin rows/tools it adds, static security flags, compatibility, and the exact pinned install spec. Installs nothing.',
      parameters: {
        target: { type: 'string', required: true, description: 'owner/repo, npm package name, name@version, or a market index entry name/title.' },
        version: { type: 'string', description: 'Exact version to inspect for npm-sourced plugins.' },
      },
      execute: async (args, exec) => {
        const candidate = await resolveCandidate(args.target, args.version, exec.agent)
        const need = analyzeTask(`${candidate.title ?? ''} ${candidate.description?.zh ?? candidate.description?.en ?? ''}`)
        const inspection = await inspectCandidate(candidate, deps, cfg)
        if (inspection && typeof inspection === 'object') inspection.candidate = candidate
        let score = null
        if (inspection.ok) {
          const names = [...registeredToolNames(exec.agent), ...(await installedBundleNames())]
          score = scoreInspection(inspection, need, {
            registeredToolNames: names,
            runtimeVersion: cfg.runtimeVersion,
            config: cfg,
          })
        }
        const ownerIssue = ownerPolicyViolation(candidate)
        const payload = {
          ok: inspection.ok,
          candidate,
          inspection,
          score,
          installable: Boolean(inspection.ok && inspection.installSpec),
          ownerPolicy: ownerIssue,
          nextStep: !inspection.ok
            ? '这个目标不是可安装的 DSH 插件 bundle；换一个候选，或让用户确认它的安装方式。'
            : ownerIssue
              ? `策略拒绝：${ownerIssue.message}`
              : inspection.security.level === 'risk'
                ? '体检发现高风险特征（见 security.flags）。除非用户明确接受风险，否则不要安装。'
                : `可安装。确认后调用 plugin_scout_install {target:${JSON.stringify(args.target)}, confirm:true}。`,
        }
        return result(renderInspect, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：install

  tools.push(
    tool({
      name: 'plugin_scout_install',
      description:
        'Install one health-checked plugin into the current DSH profile with a pinned version/commit, then list the tools it just added. Requires confirm:true AND an in-session approval prompt. High risk: installed plugins run host code outside the workspace sandbox; read the candidate security flags first.',
      parameters: {
        target: { type: 'string', required: true, description: 'owner/repo, npm package name, name@version, or market index entry name.' },
        confirm: { type: 'boolean', required: true, description: 'Set true only after the user agreed to install this exact plugin.' },
        version: { type: 'string', description: 'Exact version for npm-sourced plugins.' },
        approvedBuilds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Package names whose install scripts the user explicitly approved (pass only names from a prior pendingBuilds result).',
        },
        saveExact: { type: 'boolean', description: 'Save the exact dependency version (default true).' },
        allow_risky: { type: 'boolean', description: 'Allow installing despite a risk-level security flag. Only with explicit user acceptance.' },
      },
      execute: async (args, exec) => {
        const candidate = await resolveCandidate(args.target, args.version, exec.agent)
        const inspection = await inspectCandidate(candidate, deps, cfg)
        if (inspection && typeof inspection === 'object') inspection.candidate = candidate
        const need = analyzeTask(`${candidate.title ?? ''} ${candidate.description?.zh ?? candidate.description?.en ?? ''}`)
        const score =
          inspection.ok
            ? scoreInspection(inspection, need, {
                registeredToolNames: [...registeredToolNames(exec.agent), ...(await installedBundleNames())],
                runtimeVersion: cfg.runtimeVersion,
                config: cfg,
              })
            : null

        const fail = (error, extra = {}) =>
          result(renderInstall, { ok: false, target: args.target, candidate, inspection, score, error, ...extra })

        if (!inspection.ok) {
          return fail({ code: 'not-installable', message: inspection.error?.message ?? '体检未通过，不能安装' })
        }
        const ownerIssue = ownerPolicyViolation(candidate)
        if (ownerIssue) return fail(ownerIssue, { nextStep: '修改 allowedOwners/blockedOwners，或换一个候选。' })
        if (inspection.security.level === 'risk' && args.allow_risky !== true) {
          return fail(
            { code: 'risky-plugin', message: '体检判定为高风险（install 脚本/进程执行/混淆代码等），未安装。' },
            { security: inspection.security, nextStep: '把 security.flags 给用户看；只有用户明确接受风险后，才允许传 allow_risky:true。' },
          )
        }
        if (args.confirm !== true) {
          return fail({ code: 'needs-confirmation', message: '安装第三方插件需要用户明确确认：传 confirm:true。' })
        }
        const approval = await requireApproval(
          exec,
          `安装插件 ${inspection.pkg?.name ?? candidate.name}`,
          `来自 ${candidate.fullName || candidate.name} 的 Host 插件；安装后将运行其代码。固定安装规格：${inspection.installSpec}`,
        )
        if (!approval.ok) return fail(approval.error, { nextStep: '审批未通过，没有安装。' })

        const before = registeredToolNames(exec.agent)
        const installResult = await installer.install(inspection, {
          confirm: true,
          approvedBuilds: Array.isArray(args.approvedBuilds) ? args.approvedBuilds : undefined,
          saveExact: args.saveExact !== false,
          record: true,
          recordExtra: {
            fullName: candidate.fullName,
            score: score?.total ?? 0,
            verdict: score?.verdict ?? 'marginal',
            source: candidate.discoveredBy ?? candidate.kind,
            tools: inspection.declaredTools ?? [],
            commit: inspection.commit ?? null,
          },
        })

        // 安装后等待 HMR 把新工具挂上（最多 15s），再取差集。
        let newTools = []
        if (installResult.ok) {
          const deadline = Date.now() + 15000
          for (;;) {
            newTools = diffTools(before, exec.agent)
            if (newTools.length > 0 || Date.now() >= deadline) break
            await sleep(500)
          }
          if (installResult.ledger && ledger) {
            await ledger.update(installResult.ledger.name, { visibleTools: newTools })
          }
        }
        const payload = {
          ok: installResult.ok,
          target: args.target,
          candidate,
          inspection,
          score,
          approval: approval.warning ? { ok: true, warning: approval.warning } : { ok: true },
          result: installResult,
          newTools: newTools.map((toolName) => describeTool(toolName, exec.agent)),
          newToolNames: newTools,
          nextStep: installResult.ok
            ? newTools.length > 0
              ? `插件已安装并生效。可以用 plugin_scout_invoke 调用：${newTools.slice(0, 5).join(', ')}。`
              : '插件已安装但工具尚未在当前会话出现：把 installResult.nextStep 告诉用户（可能需要重启 DSH）。'
            : (installResult.nextStep ?? '安装失败；把 error 与 packageResult 交给用户。'),
        }
        return result(renderInstall, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：invoke

  tools.push(
    tool({
      name: 'plugin_scout_invoke',
      description:
        'Invoke a tool that a scout-installed plugin registered, with arguments you provide, and return its result. Use plugin_scout_invoke without tool to list available scout-installed tools and their parameters.',
      parameters: {
        tool: { type: 'string', description: 'Exact tool name (or unique suffix).' },
        name: { type: 'string', description: 'Alias of tool.' },
        arguments: { type: 'object', additionalProperties: true, description: 'Arguments object for that tool.' },
        timeout_ms: { type: 'number', description: 'Max wait in ms (default 120000, max 600000).' },
      },
      execute: async (args, exec) => {
        const toolsService = getTools()
        const requested = args.tool ?? args.name
        if (!requested) {
          const listed = listAvailableTools({ tools: toolsService, agent: exec.agent }, { limit: 80 })
          const loaded = await ledger.load()
          const owned = new Set((loaded.entries ?? []).flatMap((entry) => entry.visibleTools ?? []))
          const available = (listed.ok ? listed.tools : []).filter((item) => owned.size === 0 || owned.has(item.name))
          return result(renderInvoke, {
            ok: true,
            tool: null,
            available,
            note: owned.size === 0 ? 'ledger 里还没有可见工具记录；下面是全部可见工具。' : '下面是 plugin-scout 安装的插件当前可见的工具。',
            nextStep: '把 tool 与 arguments 一起再调一次。',
          })
        }
        const timeoutMs = Math.min(600000, Math.max(5000, Number(args.timeout_ms) || cfg.invokeTimeoutMs))
        const invoked = await invokeTool({
          tools: toolsService,
          agent: exec.agent,
          signal: exec.signal,
          callId: `scout-${Date.now().toString(36)}`,
          name: String(requested),
          arguments: args.arguments && typeof args.arguments === 'object' ? args.arguments : {},
          timeoutMs,
        })
        if (invoked.ok && !invoked.isError) await touchLedgerForTool(invoked.tool)
        const payload = {
          ok: invoked.ok && !invoked.isError,
          tool: invoked.tool ?? requested,
          text: invoked.ok ? invoked.text : '',
          isError: Boolean(invoked.isError),
          error: invoked.ok === false ? invoked.error : undefined,
          available: invoked.ok ? undefined : invoked.available,
          nextStep: invoked.ok && !invoked.isError ? '把结果用于当前任务。' : '检查工具名与参数；若工具不存在，先 plugin_scout_list 看已装插件。',
        }
        return result(renderInvoke, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：auto

  tools.push(
    tool({
      name: 'plugin_scout_auto',
      description:
        'One-call pipeline: analyze the task need, discover candidates, health-check and score the top ones, pick the best "huge improvement" plugin, install it after approval, and optionally immediately invoke one of its tools with the arguments you pass. Pass confirm:false for a dry run that only recommends.',
      parameters: {
        task: { type: 'string', required: true, description: 'The current task/capability need.' },
        confirm: { type: 'boolean', required: true, description: 'true = install the best candidate after approval; false = dry run (recommend only).' },
        min_score: { type: 'number', description: 'Override the "huge improvement" threshold (0-100).' },
        top: { type: 'number', description: 'Candidates to inspect, 1-8 (default 4).' },
        tool: { type: 'string', description: 'After installing, invoke this tool (name or unique suffix).' },
        tool_arguments: { type: 'object', additionalProperties: true, description: 'Arguments for the immediate invocation.' },
        allow_risky: { type: 'boolean', description: 'Allow installing a risk-flagged plugin with explicit user acceptance.' },
      },
      execute: async (args, exec) => {
        const task = String(args.task ?? '').trim()
        if (task === '') throw new TypeError('task 不能为空')
        const need = analyzeTask(task, { maxQueries: cfg.maxSearchQueries })
        const discovery = await discoverCandidates(need, deps, { ...cfg, indexes: await marketIndexUrls() })
        if (!discovery.ok) {
          return result(renderAuto, { ok: false, task, need, error: discovery.error, sources: discovery.sources ?? [] })
        }
        const discovered = discovery.candidates.map((candidate) => ({
          ...candidate,
          prematch: scoreTextMatch(
            `${candidate.title ?? ''} ${candidate.description?.zh ?? ''} ${candidate.description?.en ?? ''} ${candidate.keywords?.join(' ') ?? ''} ${candidate.category ?? ''}`,
            need,
          ),
        }))
        const inspectionOrder = rankForInspection(discovered, need).slice(
          0,
          Math.min(MAX_FIND_INSPECT, Math.max(1, Number(args.top) || 4)),
        )

        const examined = []
        for (const { candidate } of inspectionOrder) {
          const entry = await inspectAndScore(candidate, need, exec.agent)
          if (entry.inspection.ok) examined.push(entry)
        }
        const minScore = Math.min(100, Math.max(0, Number(args.min_score) || cfg.minBoostScore))
        const ranked = rankScored(examined.map((entry) => ({ ...entry.score, candidate: entry.candidate, inspection: entry.inspection })))
        const best = ranked[0] ?? null
        const alternatives = ranked.slice(1, 5)

        const base = {
          task,
          need,
          sources: discovery.sources ?? [],
          errors: discovery.errors ?? [],
          candidates: ranked.map((entry) => displayEntry(entry.candidate, entry)),
          examined: examined.map((entry) => ({ candidate: entry.candidate, inspection: inspectionDigest(entry.inspection), score: entry.score })),
          best: best
            ? { candidate: best.candidate, total: best.total, verdict: best.verdict, isHuge: best.isHuge, inspection: inspectionDigest(best.inspection) }
            : null,
          alternatives: alternatives.map((entry) => ({ candidate: entry.candidate, total: entry.total, verdict: entry.verdict })),
          threshold: minScore,
        }
        if (!best) {
          return result(renderAuto, { ...base, ok: true, installed: null, nextStep: '没有找到可安装的候选；换更具体的能力描述，或让用户直接给插件名。' })
        }
        if (best.total < minScore) {
          return result(renderAuto, {
            ...base,
            ok: true,
            qualified: false,
            installed: null,
            nextStep: `没有达到「极大提升」阈值（${minScore}）。可以降低 min_score 重试，或把 alternatives 给用户选择。`,
          })
        }
        if (args.confirm !== true) {
          return result(renderAuto, {
            ...base,
            ok: true,
            qualified: true,
            installed: null,
            nextStep: `最佳候选是 ${best.inspection?.pkg?.name ?? best.candidate.name}（${best.total} 分）。确认后传 confirm:true 安装。`,
          })
        }

        const ownerIssue = ownerPolicyViolation(best.candidate)
        if (ownerIssue) {
          return result(renderAuto, { ...base, ok: false, qualified: true, installed: null, error: ownerIssue, nextStep: '策略拒绝安装。' })
        }
        if (best.inspection.security.level === 'risk' && args.allow_risky !== true) {
          return result(renderAuto, {
            ...base,
            ok: false,
            qualified: true,
            installed: null,
            error: { code: 'risky-plugin', message: '最佳候选被判定为高风险，未自动安装。' },
            security: best.inspection.security,
            nextStep: '把风险项给用户看；用户明确接受后再带 allow_risky:true 重试。',
          })
        }
        const approval = await requireApproval(
          exec,
          `自动安装插件 ${best.inspection?.pkg?.name ?? best.candidate.name}`,
          `来源 ${best.candidate.fullName || best.candidate.name}；安装规格 ${best.inspection.installSpec}`,
        )
        if (!approval.ok) {
          return result(renderAuto, { ...base, ok: false, qualified: true, installed: null, error: approval.error, nextStep: '审批未通过，没有安装。' })
        }

        const before = registeredToolNames(exec.agent)
        const installResult = await installer.install(best.inspection, {
          confirm: true,
          saveExact: true,
          record: true,
          recordExtra: {
            fullName: best.candidate.fullName,
            score: best.total,
            verdict: best.verdict,
            source: best.candidate.discoveredBy ?? best.candidate.kind,
            tools: best.inspection.declaredTools ?? [],
            commit: best.inspection.commit ?? null,
          },
        })
        let newTools = []
        if (installResult.ok) {
          const deadline = Date.now() + 15000
          for (;;) {
            newTools = diffTools(before, exec.agent)
            if (newTools.length > 0 || Date.now() >= deadline) break
            await sleep(500)
          }
          if (installResult.ledger) await ledger.update(installResult.ledger.name, { visibleTools: newTools })
        }

        let invocation = null
        if (installResult.ok && args.tool) {
          const requested = resolveToolName(String(args.tool), newTools.length > 0 ? newTools : registeredToolNames(exec.agent))
          if (requested) {
            const invoked = await invokeTool({
              tools: getTools(),
              agent: exec.agent,
              signal: exec.signal,
              callId: `scout-auto-${Date.now().toString(36)}`,
              name: requested,
              arguments: args.tool_arguments && typeof args.tool_arguments === 'object' ? args.tool_arguments : {},
              timeoutMs: cfg.invokeTimeoutMs,
            })
            invocation = {
              ok: invoked.ok && !invoked.isError,
              tool: requested,
              text: invoked.ok ? invoked.text : '',
              isError: Boolean(invoked.isError),
              error: invoked.ok === false ? invoked.error : undefined,
            }
            if (invocation.ok) await touchLedgerForTool(requested)
          } else {
            invocation = { ok: false, tool: args.tool, error: { code: 'unknown-tool', message: `${args.tool} 不在安装后可见工具中` }, available: newTools }
          }
        }

        const payload = {
          task,
          need,
          sources: discovery.sources ?? [],
          errors: discovery.errors ?? [],
          threshold: minScore,
          candidates: ranked.map((entry) => displayEntry(entry.candidate, entry)),
          examined: examined.map((entry) => ({ candidate: entry.candidate, inspection: inspectionDigest(entry.inspection), score: entry.score })),
          best: best
            ? { candidate: best.candidate, total: best.total, verdict: best.verdict, isHuge: best.isHuge, inspection: inspectionDigest(best.inspection) }
            : null,
          alternatives: alternatives.map((entry) => ({ candidate: entry.candidate, total: entry.total, verdict: entry.verdict })),
          ok: installResult.ok && (invocation === null || invocation.ok),
          qualified: true,
          installed: installResult,
          install: installResult,
          newTools: newTools.map((toolName) => describeTool(toolName, exec.agent)),
          newToolNames: newTools,
          invocation,
          invoke: invocation,
          nextStep: !installResult.ok
            ? (installResult.nextStep ?? '安装失败。')
            : invocation
              ? invocation.ok
                ? '插件已安装并已调用；把结果用于当前任务。'
                : '插件已安装，但调用失败；检查参数或让用户重试。'
              : newTools.length > 0
                ? `插件已安装。可用工具：${newTools.slice(0, 6).join(', ')}；需要时用 plugin_scout_invoke 调用。`
                : '插件已安装但工具未出现在当前会话；告知用户可能需要重启 DSH。',
        }
        return result(renderAuto, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：list

  tools.push(
    tool({
      name: 'plugin_scout_list',
      description: 'List plugins installed by plugin-scout (from the local ledger): pinned spec, score, tools, install time and usage count.',
      parameters: {
        limit: { type: 'number', description: 'Max entries to return, 1-50 (default 20).' },
      },
      execute: async (args) => {
        const loaded = await ledger.load()
        const limit = Math.min(50, Math.max(1, Number(args.limit) || 20))
        const entries = [...(loaded.entries ?? [])]
          .sort((a, b) => String(b.installedAt ?? '').localeCompare(String(a.installedAt ?? '')))
          .slice(0, limit)
        const payload = {
          ok: loaded.ok,
          entries,
          total: loaded.entries?.length ?? 0,
          warnings: loaded.warnings ?? [],
          ledgerFile: cfg.ledgerFile,
          nextStep: entries.length === 0 ? '还没有用 plugin-scout 装过插件；先 plugin_scout_find。' : '用 plugin_scout_invoke 调用这些插件提供的工具。',
        }
        return result(renderList, payload)
      },
    }),
  )

  // ------------------------------------------------------------ 工具：remove

  tools.push(
    tool({
      name: 'plugin_scout_remove',
      description: 'Uninstall a plugin previously installed by plugin-scout (deselects the bundle, removes the dependency, and deletes the ledger record).',
      parameters: {
        name: { type: 'string', required: true, description: 'Bundle/package name from plugin_scout_list.' },
      },
      execute: async (args) => {
        const name = String(args.name ?? '').trim()
        if (name === '') throw new TypeError('name 不能为空')
        const removed = await installer.remove(name)
        const payload = {
          ok: removed.ok,
          name,
          result: removed,
          nextStep: removed.ok ? '已卸载；工具会在热重载后消失。' : (removed.nextStep ?? '卸载失败，把错误交给用户。'),
        }
        return result(renderRemove, payload)
      },
    }),
  )

  // 用 ctx.inject 而不是一次性 ctx.get：冷启动时 tools 服务可能尚未就绪，
  // inject 会等它可用再注册；每次就绪/重载都重新注册，避免注册丢失后工具“消失”。
  const registerTools = (scope) => {
    const service = scope.get('tools')
    if (!service || typeof service.register !== 'function') {
      bootLog('REGISTER SKIP: tools 服务不可用')
      return
    }
    for (const definition of tools) {
      scope.effect(() => service.register(definition))
    }
    bootLog(`registered ${tools.length} tools: ${tools.map((definition) => definition.name).join(',')}`)
  }

  try {
    if (typeof ctx.inject === 'function') ctx.inject(['tools'], registerTools)
    else registerTools(ctx)
  } catch (error) {
    bootLog(`REGISTER FAIL: ${error?.stack ?? error}`)
    throw error
  }

  log.info?.(`plugin-scout 已注册 ${tools.length} 个工具（ledger=${cfg.ledgerFile}，minBoostScore=${cfg.minBoostScore}）`)
}
