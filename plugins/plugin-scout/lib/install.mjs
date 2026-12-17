/**
 * plugin-scout 安装执行器（W3）。
 *
 * 职责：
 *  1) confirm 门禁：安装第三方插件必须由调用方显式传 confirm:true；
 *  2) 调用运行时 pluginManager 的 installBundle / removeBundle / listBundles；
 *  3) 把管理器的失败码翻译成中文 nextStep（语气参照 plugin_manager 的 ERROR_STEPS）；
 *  4) 安装成功后按契约写入 provenance ledger。
 *
 * 约定：预期失败一律返回 { ok:false, ... }，不 throw；只有参数类型错误才 throw TypeError。
 * 零第三方依赖：仅使用运行时提供的能力（node 内置能力由调用方注入）。
 */

/** InstallationResult.application 的合法取值。 */
const APPLICATIONS = new Set(['applied', 'restart-required', 'failed', 'cancelled', 'overridden', 'skipped'])

/** 视为「安装成功」的 application。 */
const SUCCESS_APPLICATIONS = new Set(['applied', 'restart-required', 'overridden'])

/** manager.error.code → 中文 nextStep。 */
const NEXT_STEPS = Object.freeze({
  'needs-confirmation': '安装第三方插件前先向用户确认；确认后以 confirm:true 重新调用安装。',
  'manager-unavailable': '当前运行时没有可用的插件管理器（pluginManager 服务）；请在 DSH desktop 中启用插件管理后重试。',
  'no-install-spec': '该候选没有可用的安装规格（installSpec）；请先执行 inspect，或改用 name@version 形式的目标。',
  'incompatible-version': '插件声明的 engines.dsh 与当前运行时版本不兼容；请升级 DSH 或选择兼容版本。',
  'build-blocked': '插件的安装/构建脚本需要用户批准；请核对 approvedBuilds 后重试，或在插件管理器中手动批准。',
  'not-bundle': '该包不是 DSH bundle（缺少 dsh.bundle.patch）；无法作为插件安装，请换用其它候选。',
  'already-installed': '该插件已安装；如需升级请用 name@version 指定新版本，或先 remove 再安装。',
  'not-found': '在注册表/仓库中找不到该包；请核对包名与安装规格（installSpec）后重试。',
  network: '访问注册表/仓库时网络失败；请检查网络、代理与镜像配置后重试。',
  timeout: '安装请求超时；请稍后重试，或检查注册表可达性与网络状况。',
  'stop-profile': '插件管理器正在停止/切换 profile，暂时无法写入；请等 profile 稳定后重试。',
  'management-required': '该操作必须由用户在插件管理界面完成；请提示用户手动安装。',
  'operation-error': '安装过程中抛出异常；请查看日志后重试。',
  'install-failed': '插件管理器未返回成功结果；请查看返回内容或日志后重试。',
  cancelled: '安装已被取消；如仍需安装请重新发起并确认。',
  'invalid-name': '请提供要移除的插件名（name），例如 @scope/pkg 或 owner/repo。',
})

/** application → 兜底中文 nextStep。 */
const APPLICATION_NEXT_STEPS = Object.freeze({
  applied: '安装已生效；现在可以调用其工具，或用 plugin_scout_list 查看已安装插件。',
  'restart-required': '安装已写入但需要重启运行时/会话后才会加载；请重启 DSH 后再调用其工具。',
  overridden: '已按覆盖方式安装；请核对版本与工具是否生效。',
  failed: '安装失败；请查看错误信息与日志，修复后重试。',
  cancelled: '安装已取消；如仍需安装请重新发起并确认。',
  skipped: '安装未执行；按提示补充参数后重试。',
})

/** remove 场景的 application → 中文 nextStep。 */
const REMOVE_APPLICATION_NEXT_STEPS = Object.freeze({
  applied: '插件已移除；如需重装可再次执行 plugin_scout_install。',
  'restart-required': '卸载结果需要重启运行时/会话后才会完全生效；请重启 DSH。',
  overridden: '已按覆盖方式卸载；请核对插件是否已从工具列表消失。',
  failed: '移除失败；请查看错误信息后重试。',
  cancelled: '移除已取消；如仍需移除请重新发起。',
  skipped: '移除未执行；按提示补充参数后重试。',
})

// ---------------------------------------------------------------- 小工具

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 安全取字符串（数字/布尔转字符串，其余返回 ''）。 */
function textOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return ''
}

/** 取错误消息文本。 */
function messageOf(error) {
  return textOf(error?.message) || textOf(error) || '未知错误'
}

/** 字符串数组去重；非数组返回 null（便于区分「没有」与「空数组」）。 */
function stringList(value) {
  if (!Array.isArray(value)) return null
  const result = []
  const seen = new Set()
  for (const item of value) {
    const text = textOf(item)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result.length > 0 ? result : null
}

/** 把 manager 返回值里的 error 归一化为 {code,message}；没有则 null。 */
function normalizeError(raw) {
  if (!isObject(raw)) return null
  const error = raw.error
  if (!error) return null
  if (typeof error === 'string') return { code: 'install-failed', message: error.trim() || '插件管理器返回错误' }
  if (!isObject(error)) return { code: 'install-failed', message: messageOf(error) }
  return {
    code: textOf(error.code) || 'install-failed',
    message: textOf(error.message) || '插件管理器返回错误',
  }
}

/** 归一化 manager 返回的 application。 */
function normalizeApplication(raw) {
  const application = textOf(raw?.application)
  if (APPLICATIONS.has(application)) {
    // 成功态却带 error 时按 failed 处理；失败/取消态保留原值，便于上层区分。
    if (raw?.error && SUCCESS_APPLICATIONS.has(application)) return 'failed'
    return application
  }
  if (raw?.ok === true) return 'applied'
  return 'failed'
}

/** 归一化失败信息；application 为 failed 但 manager 没给原因时补一个兜底码。 */
function failureOf(raw, application) {
  const error = normalizeError(raw)
  if (error) return error
  if (application === 'failed') return { code: 'install-failed', message: '插件管理器未返回失败原因' }
  return null
}

/** 为一次执行结果挑选中文 nextStep（action: 'install'|'remove'）。 */
function nextStepFor(application, error, action = 'install') {
  const code = textOf(error?.code)
  const table = action === 'remove' ? REMOVE_APPLICATION_NEXT_STEPS : APPLICATION_NEXT_STEPS
  return NEXT_STEPS[code] || table[application] || '请检查返回内容后重试。'
}

/** 生成 ISO 时间戳；now 非法时退化为真实时间。 */
function isoNow(clock) {
  let value
  try {
    value = Number(clock())
  } catch {
    value = Number.NaN
  }
  const ms = Number.isFinite(value) ? value : Date.now()
  try {
    return new Date(ms).toISOString()
  } catch {
    return new Date().toISOString()
  }
}

/** 从 manager 返回值 / recordExtra / inspection.__record 中挑选评分。 */
function pickScore(raw, extra, record) {
  for (const value of [raw?.score, extra?.score, record?.score]) {
    if (Number.isFinite(Number(value))) return Number(value)
  }
  return null
}

/**
 * 组装 LedgerEntry。
 *
 * 字段优先级：options.recordExtra（Lead 传入的最新上下文） > inspection.__record（旧兜底）
 *            > inspection 自身字段 > manager 返回值。
 * name 按契约取 manager 返回的 result.bundle ?? inspection.pkg.name。
 *
 * @param {object} inspection
 * @param {object|undefined} raw  manager 返回值
 * @param {{bundle:string,spec:string,version:string|null,score:number|null,installedAt:string,extra:object,record:object}} meta
 */
function buildLedgerEntry(inspection, raw, meta) {
  const extra = isObject(meta.extra) ? meta.extra : {}
  const record = isObject(meta.record) ? meta.record : {}
  const pkg = isObject(inspection.pkg) ? inspection.pkg : {}
  const inspectionTools = stringList(inspection.declaredTools)
  // recordExtra / __record 的 tools 覆盖 inspection.declaredTools。
  const extraTools = stringList(extra.tools) ?? stringList(record.tools)
  const moduleTools = Array.isArray(inspection.tools)
    ? inspection.tools.map((item) => textOf(item?.module)).filter(Boolean)
    : []
  const tools = extraTools ?? inspectionTools ?? (moduleTools.length > 0 ? [...new Set(moduleTools)] : [])
  const rawVerdict = textOf(extra.verdict) || textOf(record.verdict) || textOf(inspection.verdict)
  const verdict = ['huge', 'useful', 'marginal'].includes(rawVerdict) ? rawVerdict : 'useful'
  const commit =
    textOf(extra.commit) || textOf(record.commit) || textOf(inspection.commit) || textOf(inspection.source?.commit) || null
  const source =
    textOf(extra.source) ||
    textOf(record.source) ||
    textOf(inspection.source) ||
    textOf(inspection.sourceKind) ||
    textOf(raw?.kind) ||
    'github'
  const name =
    textOf(raw?.bundle) ||
    textOf(pkg.name) ||
    textOf(extra.name) ||
    textOf(record.name) ||
    textOf(inspection.fullName) ||
    textOf(inspection.id) ||
    meta.spec

  return {
    name,
    fullName: textOf(extra.fullName) || textOf(record.fullName) || textOf(inspection.fullName),
    installSpec: textOf(record.installSpec) || textOf(inspection.installSpec) || meta.spec,
    version: textOf(record.version) || meta.version || null,
    commit,
    score: Number.isFinite(Number(extra.score))
      ? Number(extra.score)
      : Number.isFinite(Number(record.score))
        ? Number(record.score)
        : (meta.score ?? 0),
    verdict,
    tools,
    installedAt: meta.installedAt,
    lastUsedAt: null,
    uses: 0,
    source,
  }
}

// ---------------------------------------------------------------- 工厂

/**
 * 创建安装执行器。
 * @param {object} deps
 * @param {object} [deps.manager] pluginManager 服务（installBundle/removeBundle/listBundles）
 * @param {object} [deps.ledger] provenance ledger（record/remove）
 * @param {{info?:Function,warn?:Function,debug?:Function}} [deps.log] 日志
 * @param {() => number} [deps.now] 毫秒时间戳
 */
export function createInstaller(deps = {}) {
  const { manager, ledger, log, now } = deps
  const clock = typeof now === 'function' ? now : Date.now

  const warn = (...args) => {
    try {
      if (log && typeof log.warn === 'function') log.warn(...args)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }
  const debug = (...args) => {
    try {
      if (log && typeof log.debug === 'function') log.debug(...args)
    } catch {
      /* ignore */
    }
  }

  const hasInstall = () => Boolean(manager) && typeof manager.installBundle === 'function'
  const hasRemove = () => Boolean(manager) && typeof manager.removeBundle === 'function'
  const hasList = () => Boolean(manager) && typeof manager.listBundles === 'function'

  /**
   * 安装一个已 inspect 的候选。
   * @param {object} inspection
   * @param {{confirm?:boolean, approvedBuilds?:string[], requestId?:string, record?:boolean,
   *          saveExact?:boolean, recordExtra?:object}} [options]
   *   recordExtra: {fullName?,score?,verdict?,source?,tools?,commit?}，覆盖 ledger 同名/补充字段。
   * @returns {Promise<object>} InstallResult
   */
  async function install(inspection, options = {}) {
    if (!isObject(inspection)) {
      throw new TypeError('install(inspection, options) 需要 Inspection 对象')
    }
    if (options !== undefined && options !== null && typeof options !== 'object') {
      throw new TypeError('install 的 options 必须是对象')
    }
    const opts = isObject(options) ? options : {}

    // 1) confirm 门禁：默认拒绝，必须显式确认。
    if (opts.confirm !== true) {
      const error = { code: 'needs-confirmation', message: '安装第三方插件需要用户确认：传 confirm:true' }
      debug('[plugin-scout] 安装被确认门禁拦截', inspection.fullName ?? inspection.id)
      return { ok: false, application: 'skipped', error, nextStep: nextStepFor('skipped', error) }
    }

    // 2) manager 不可用。
    if (!hasInstall()) {
      const error = { code: 'manager-unavailable', message: '当前运行时没有可用的插件管理器（pluginManager.installBundle）' }
      return { ok: false, application: 'skipped', error, nextStep: nextStepFor('skipped', error) }
    }

    // 3) 没有安装规格。
    const spec = textOf(inspection.installSpec)
    if (spec === '') {
      const error = { code: 'no-install-spec', message: '该 Inspection 没有 installSpec，无法安装' }
      return { ok: false, application: 'skipped', error, nextStep: nextStepFor('skipped', error) }
    }

    const request = {
      enabled: true,
      saveExact: opts.saveExact !== false,
      approvedBuilds: opts.approvedBuilds,
      requestId: opts.requestId,
    }

    let raw
    try {
      debug('[plugin-scout] 调用 installBundle', spec, request)
      raw = await manager.installBundle(spec, request)
    } catch (error) {
      // 不吞异常：转成可序列化的失败结果。
      warn('[plugin-scout] installBundle 抛出异常:', messageOf(error))
      const failure = { code: 'operation-error', message: messageOf(error) }
      return { ok: false, application: 'failed', error: failure, nextStep: nextStepFor('failed', failure) }
    }

    const record = isObject(inspection.__record) ? inspection.__record : {}
    const extra = isObject(opts.recordExtra) ? opts.recordExtra : {}
    const pkg = isObject(inspection.pkg) ? inspection.pkg : {}
    const application = normalizeApplication(raw)
    const error = failureOf(raw, application)
    const ok = !error && SUCCESS_APPLICATIONS.has(application)
    const safeRaw = isObject(raw) ? raw : undefined

    const bundle =
      textOf(safeRaw?.bundle) ||
      textOf(pkg.name) ||
      textOf(extra.name) ||
      textOf(record.name) ||
      textOf(safeRaw?.name) ||
      textOf(inspection.fullName) ||
      textOf(inspection.id)
    const version = textOf(safeRaw?.version) || textOf(record.version) || textOf(inspection.version) || textOf(pkg.version) || null
    const score = pickScore(safeRaw, extra, record)

    /** @type {{ok:boolean, application:string, bundle?:string, version?:string|null, score?:number|null, packageResult?:any, nextStep:string, error?:object, ledger?:object}} */
    const result = { ok, application }
    if (bundle) result.bundle = bundle
    if (version) result.version = version
    if (score !== null) result.score = score
    if (safeRaw !== undefined) result.packageResult = safeRaw.packageResult !== undefined ? safeRaw.packageResult : safeRaw
    if (error) result.error = error
    result.nextStep = nextStepFor(application, error)
    // restart-required 时把管理器给出的原因（如有）并入 nextStep，便于用户决定何时重启。
    if (application === 'restart-required') {
      const reason = textOf(safeRaw?.reason) || textOf(safeRaw?.message) || textOf(safeRaw?.restartReason)
      if (reason) result.nextStep = `${result.nextStep}（原因：${reason}）`
    }

    // 4) 只有真正 applied 且未禁用记录时才写 ledger（restart-required 先不记账）。
    if (application === 'applied' && opts.record !== false) {
      const entry = buildLedgerEntry(inspection, safeRaw, {
        bundle: bundle || spec,
        spec,
        version,
        score,
        installedAt: isoNow(clock),
        extra,
        record,
      })
      try {
        if (ledger && typeof ledger.record === 'function') {
          const saved = await ledger.record(entry)
          if (isObject(saved) && isObject(saved.entry)) {
            result.ledger = saved.entry
          } else if (isObject(saved) && saved.ok === false) {
            warn('[plugin-scout] ledger.record 返回失败:', saved.error?.message ?? '')
          } else {
            result.ledger = entry
          }
        }
      } catch (ledgerError) {
        // ledger 写入失败不应让安装结果变成失败，只记录告警。
        warn('[plugin-scout] 写入 ledger 失败:', messageOf(ledgerError))
      }
    }

    return result
  }

  /**
   * 移除一个已安装插件。
   * @param {string} name
   * @returns {Promise<object>} InstallResult
   */
  async function remove(name) {
    if (typeof name !== 'string') throw new TypeError('remove(name) 需要字符串插件名')
    const bundle = name.trim()
    if (bundle === '') {
      const error = { code: 'invalid-name', message: '插件名不能为空' }
      return { ok: false, application: 'skipped', error, nextStep: nextStepFor('skipped', error, 'remove') }
    }
    if (!hasRemove()) {
      const error = { code: 'manager-unavailable', message: '当前运行时没有可用的插件管理器（pluginManager.removeBundle）' }
      return { ok: false, application: 'skipped', error, nextStep: nextStepFor('skipped', error, 'remove') }
    }

    let raw
    try {
      debug('[plugin-scout] 调用 removeBundle', bundle)
      raw = await manager.removeBundle(bundle)
    } catch (error) {
      warn('[plugin-scout] removeBundle 抛出异常:', messageOf(error))
      const failure = { code: 'operation-error', message: messageOf(error) }
      return { ok: false, application: 'failed', bundle, error: failure, nextStep: nextStepFor('failed', failure, 'remove') }
    }

    const application = normalizeApplication(raw)
    const error = failureOf(raw, application)
    const ok = !error && SUCCESS_APPLICATIONS.has(application)

    const result = { ok, application, bundle }
    if (isObject(raw) && raw.packageResult !== undefined) result.packageResult = raw.packageResult
    if (error) result.error = error
    result.nextStep = nextStepFor(application, error, 'remove')

    if (ok && ledger && typeof ledger.remove === 'function') {
      try {
        await ledger.remove(bundle)
      } catch (ledgerError) {
        warn('[plugin-scout] 清理 ledger 失败:', messageOf(ledgerError))
      }
    }

    return result
  }

  /**
   * 列出运行时已安装的 bundle。
   * @returns {Promise<{ok:true,bundles:any[]}|{ok:false,error:{code:string,message:string}}>}
   */
  async function listBundles() {
    if (!hasList()) {
      return { ok: false, error: { code: 'manager-unavailable', message: '当前运行时没有可用的插件管理器（pluginManager.listBundles）' } }
    }
    let raw
    try {
      raw = await manager.listBundles()
    } catch (error) {
      return { ok: false, error: { code: 'operation-error', message: messageOf(error) } }
    }
    if (Array.isArray(raw)) return { ok: true, bundles: raw }
    if (isObject(raw)) {
      if (raw.ok === false) {
        return { ok: false, error: normalizeError(raw) ?? { code: 'operation-error', message: 'listBundles 返回失败' } }
      }
      if (Array.isArray(raw.bundles)) return { ok: true, bundles: raw.bundles }
    }
    return { ok: true, bundles: [] }
  }

  return { install, remove, listBundles }
}
