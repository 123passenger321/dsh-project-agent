/**
 * dsh-github-downloader —— 浏览器半边。
 *
 * 在右侧栏注册「GitHub 下载」页：
 *   - 粘贴任意 GitHub 链接（仓库 / blob / tree / releases / gist / owner/repo）；
 *   - 选择六种下载方式之一（或 auto）；
 *   - 解析预览、启动、取消、重试、打开目录；
 *   - 实时进度与历史（数据来自 /api/github-downloader）。
 *
 * 约束：无构建步骤，只能 require 平台共享的 react；样式只用 --dsw-alias-* 变量。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-github-downloader',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'github-downloader'
    const ID = '@local/dsh-github-downloader'
    const KIND = 'github-downloader'
    const API = '/api/github-downloader'

    const i18n = { t: (key) => key }

    const zh = {
      'tab.title': 'GitHub 下载',
      'guide.title': 'GitHub 下载器',
      'guide.description': '用 raw / API / zip / Release / Gist / git 六种方式下载 GitHub 文件',
      'title': 'GitHub 下载器',
      'subtitle': '粘贴链接，选一种方式；也可以直接让 DSH 用 github_download 工具下载。',
    }
    const en = {
      'tab.title': 'GitHub Download',
      'guide.title': 'GitHub Downloader',
      'guide.description': 'Download GitHub files via raw, API, zip, release, gist or sparse git clone',
      'title': 'GitHub Downloader',
      'subtitle': 'Paste a link and pick a strategy; or ask DSH to call the github_download tool.',
    }

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: 12,
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary)',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      title: { fontWeight: 600, fontSize: 13 },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.55 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'inherit',
        fontSize: 12,
        fontFamily: 'inherit',
      },
      textarea: { minHeight: 58, resize: 'vertical' },
      row: { display: 'flex', gap: 8, alignItems: 'center' },
      rowWrap: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      button: {
        padding: '5px 10px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      primary: {
        padding: '5px 12px',
        borderRadius: 6,
        border: 'none',
        background: 'var(--dsw-alias-brand-primary)',
        color: '#fff',
        fontSize: 12,
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      danger: {
        padding: '4px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-state-error-primary)',
        background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: 11,
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      job: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        background: 'var(--dsw-alias-bg-base)',
      },
      bar: { height: 6, borderRadius: 3, background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden' },
      fill: { height: '100%', background: 'var(--dsw-alias-brand-primary)', transition: 'width .2s' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, whiteSpace: 'pre-wrap' },
      success: { color: 'var(--dsw-alias-state-success-primary)' },
      chip: {
        display: 'inline-block',
        padding: '1px 6px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11 },
      pre: {
        margin: 0,
        padding: 8,
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l1)',
        fontSize: 11,
        lineHeight: 1.5,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
        maxHeight: 180,
        overflow: 'auto',
      },
    }

    const ACTIVE = new Set(['queued', 'resolving', 'downloading', 'extracting', 'git', 'cancelling'])
    const FINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted'])

    function formatBytes(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let size = value
      let index = 0
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
      }
      return size.toFixed(index === 0 ? 0 : 1) + ' ' + units[index]
    }

    function statusText(status) {
      return {
        queued: '排队中',
        resolving: '解析中',
        downloading: '下载中',
        extracting: '解压中',
        git: '克隆中',
        completed: '已完成',
        failed: '失败',
        cancelled: '已取消',
        interrupted: '已中断',
        cancelling: '正在取消',
      }[status] || status
    }

    function statusColor(status) {
      if (status === 'completed') return 'var(--dsw-alias-state-success-primary)'
      if (status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'cancelled' || status === 'interrupted') return 'var(--dsw-alias-label-secondary)'
      return 'var(--dsw-alias-brand-primary)'
    }

    function timeText(iso) {
      if (!iso) return ''
      try {
        return new Date(iso).toLocaleString('zh-CN', { hour12: false })
      } catch {
        return iso
      }
    }

    async function callApi(action, payload) {
      const options = payload
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }
        : { method: 'GET' }
      const response = await fetch(payload ? API : API + '?action=' + encodeURIComponent(action), options)
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error('接口返回非 JSON（HTTP ' + response.status + '）；插件是否已加载？')
      }
      if (!data.ok) throw new Error(data.error || 'HTTP ' + response.status)
      return data
    }

    function Icon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': 'true', style: { flex: '0 0 auto' } },
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 4, fill: 'currentColor', opacity: 0.16 }),
        h('path', { d: 'M12 6.5v7.2', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round' }),
        h('path', { d: 'M8.6 10.6 12 14l3.4-3.4', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' }),
        h('path', { d: 'M6.8 17.4h10.4', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round' }),
      )
    }

    function Title() {
      return h('span', { style: { display: 'inline-flex', gap: 6, alignItems: 'center' } }, h(Icon), i18n.t('tab.title'))
    }

    function JobCard({ job, onCancel, onRetry, onReveal }) {
      const progress = job.progress || {}
      const percent = Math.max(0, Math.min(100, Number(progress.percent) || (job.status === 'completed' ? 100 : 0)))
      const bits = []
      if (progress.bytes || progress.totalBytes) bits.push(formatBytes(progress.bytes) + ' / ' + formatBytes(progress.totalBytes))
      if (progress.filesTotal) bits.push(progress.filesDone + ' / ' + progress.filesTotal + ' 个文件')
      if (progress.current) bits.push(progress.current)
      return h(
        'div',
        { style: S.job },
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', justifyContent: 'space-between' } },
          h(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 } },
            h('span', { style: { ...S.chip, color: statusColor(job.status), borderColor: statusColor(job.status) } }, statusText(job.status)),
            h('span', { style: { ...S.mono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, job.mode),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 4 } },
            ACTIVE.has(job.status)
              ? h('button', { type: 'button', style: S.danger, onClick: () => onCancel(job.id) }, '取消')
              : null,
            job.status === 'failed' || job.status === 'cancelled' || job.status === 'interrupted'
              ? h('button', { type: 'button', style: S.button, onClick: () => onRetry(job.id) }, '重试')
              : null,
            job.dest ? h('button', { type: 'button', style: S.button, onClick: () => onReveal(job.dest) }, '打开目录') : null,
          ),
        ),
        h('div', { style: { ...S.muted, wordBreak: 'break-all' } }, job.url),
        ACTIVE.has(job.status) || job.status === 'completed'
          ? h('div', { style: S.bar }, h('div', { style: { ...S.fill, width: percent + '%' } }))
          : null,
        bits.length ? h('div', { style: S.muted }, bits.join(' · ')) : null,
        job.status === 'completed' && job.result
          ? h(
              'div',
              { style: { ...S.muted, ...S.success } },
              job.result.fileCount + ' 个文件 · ' + formatBytes(job.result.totalBytes) + ' · ' + job.dest,
            )
          : null,
        job.error ? h('div', { style: S.error }, job.error.message + (job.error.code ? '（' + job.error.code + '）' : '')) : null,
        job.createdAt ? h('div', { style: { ...S.muted, fontSize: 11 } }, timeText(job.createdAt)) : null,
      )
    }

    function modeLabel(mode) {
      if (mode === 'direct') return '直连'
      if (mode === 'proxy') return '全部走 Clash'
      return '自动'
    }

    function activityLine(entry) {
      const date = new Date(String(entry.at || ''))
      const pad = (value) => String(value).padStart(2, '0')
      const when = Number.isNaN(date.getTime())
        ? String(entry.at || '').replace('T', ' ').slice(5, 19)
        : pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
      if (entry.kind === 'download' && entry.action === 'proxy-use') return when + ' · 网络 · 代理下载 · ' + (entry.transport || 'clash')
      if (entry.kind === 'download' && entry.phase === 'end') {
        return when + ' · 下载' + (entry.status === 'completed' ? '完成' : entry.status === 'cancelled' ? '取消' : '失败') + ' · ' + (entry.net === 'clash' ? 'Clash' : '直连') + (entry.bytes ? ' · ' + formatBytes(entry.bytes) : '')
      }
      if (entry.kind === 'download') return when + ' · 开始下载 · ' + (entry.mode || '')
      if (entry.kind === 'net') return when + ' · 网络 · ' + (entry.action || '') + (entry.port ? ' · 端口 ' + entry.port : '') + (entry.host ? ' · ' + entry.host : '')
      if (entry.kind === 'search') return when + ' · 检索 · ' + String(entry.task || '').slice(0, 40) + ' → ' + (entry.candidates || 0) + ' 个候选'
      return when + ' · ' + (entry.kind || '事件')
    }

    function Panel() {
      const [state, setState] = useState({ loading: true, jobs: [], config: null, stats: null, network: null, activity: [], error: '' })
      const [url, setUrl] = useState('')
      const [mode, setMode] = useState('auto')
      const [dest, setDest] = useState('')
      const [token, setToken] = useState('')
      const [saveToken, setSaveToken] = useState(false)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [ref, setRef] = useState('')
      const [subpath, setSubpath] = useState('')
      const [asset, setAsset] = useState('')
      const [overwrite, setOverwrite] = useState(false)
      const [plan, setPlan] = useState(null)
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState(null)
      const destTouched = useRef(false)
      const saveTokenTouched = useRef(false)
      const aliveRef = useRef(true)

      const refresh = useCallback(async () => {
        try {
          const data = await callApi('state')
          setState({
            loading: false,
            jobs: data.jobs || [],
            config: data.config || null,
            stats: data.stats || null,
            network: data.network || null,
            activity: data.activity || [],
            error: '',
          })
          if (!destTouched.current) setDest(data.config?.dest || '')
          if (!saveTokenTouched.current && typeof data.config?.saveToken === 'boolean') setSaveToken(data.config.saveToken)
        } catch (error) {
          if (aliveRef.current) setState((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      useEffect(() => {
        aliveRef.current = true
        let timer = null
        const tick = async () => {
          await refresh()
          if (aliveRef.current) timer = setTimeout(tick, 1500)
        }
        tick()
        return () => {
          aliveRef.current = false
          if (timer) clearTimeout(timer)
        }
      }, [refresh])

      const run = async (name, task) => {
        setBusy(name)
        setMessage(null)
        try {
          return await task()
        } catch (error) {
          setMessage({ kind: 'error', text: error.message })
          return null
        } finally {
          setBusy('')
        }
      }

      const onResolve = () =>
        run('resolve', async () => {
          if (!url.trim()) throw new Error('先粘贴一个 GitHub 链接。')
          const data = await callApi('resolve', {
            action: 'resolve',
            url: url.trim(),
            mode,
            ref: ref.trim(),
            path: subpath.trim(),
            asset: asset.trim(),
            listFiles: true,
            limit: 30,
          })
          setPlan(data)
          return data
        })

      const onStart = () =>
        run('start', async () => {
          if (!url.trim()) throw new Error('先粘贴一个 GitHub 链接。')
          const data = await callApi('start', {
            action: 'start',
            url: url.trim(),
            mode,
            ref: ref.trim(),
            path: subpath.trim(),
            asset: asset.trim(),
            dest: dest.trim(),
            overwrite,
          })
          setPlan(null)
          setMessage({ kind: 'ok', text: '已加入队列：' + data.job.id })
          await refresh()
          return data
        })

      const onCancel = async (id) => {
        try {
          await callApi('cancel', { action: 'cancel', id })
          await refresh()
        } catch (error) {
          setMessage({ kind: 'error', text: error.message })
        }
      }

      const onRetry = async (id) => {
        try {
          await callApi('retry', { action: 'retry', id })
          await refresh()
        } catch (error) {
          setMessage({ kind: 'error', text: error.message })
        }
      }

      const onReveal = async (target) => {
        try {
          await callApi('reveal', { action: 'reveal', dest: target })
        } catch (error) {
          setMessage({ kind: 'error', text: error.message })
        }
      }

      const onSaveConfig = () =>
        run('config', async () => {
          const data = await callApi('config', {
            action: 'config',
            dest: dest.trim(),
            token: token.trim(),
            saveToken,
          })
          setToken('')
          setMessage({ kind: 'ok', text: '设置已保存。' })
          await refresh()
          return data
        })

      const onClear = () =>
        run('clear', async () => {
          await callApi('clear', { action: 'clear' })
          await refresh()
          return true
        })

      const onEnsureNet = () =>
        run('net', async () => {
          const data = await callApi('net-ensure', { action: 'net-ensure' })
          setMessage({
            kind: data.ok ? 'ok' : 'error',
            text: data.ok ? 'Clash 已就绪：127.0.0.1:' + data.port : 'Clash 未就绪：' + (data.error || '未知原因'),
          })
          await refresh()
          return data
        })

      const jobs = state.jobs || []
      const active = jobs.filter((job) => ACTIVE.has(job.status))
      const history = jobs.filter((job) => FINAL.has(job.status)).slice(0, 12)
      const config = state.config || {}
      const network = state.network || {}
      const activity = state.activity || []

      const networkCard = h(
        'div',
        { style: S.card },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
          h('div', { style: S.title }, '网络 · 工作痕迹'),
          h(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('span', { style: S.chip }, '模式：' + modeLabel(network.mode)),
            h(
              'span',
              { style: S.chip },
              'Clash：' + (network.running ? '运行中 · ' + network.port : network.installed ? '未运行' : '未安装'),
            ),
            h('button', { type: 'button', style: S.button, onClick: onEnsureNet, disabled: busy === 'net' }, busy === 'net' ? '启动中…' : '启动 Clash'),
          ),
        ),
        h('div', { style: S.muted }, 'GitHub 直连超时时自动切到 Clash；下面是最新动作（完整记录在 ~/.dsh/github-downloader/activity.jsonl）。'),
        activity.length
          ? h('div', { style: S.pre }, activity.slice(0, 8).map(activityLine).join('\n'))
          : h('div', { style: S.muted }, '还没有工作痕迹。'),
      )

      const planCard = plan
        ? h(
            'div',
            { style: { ...S.card, background: 'var(--dsw-alias-bg-base)' } },
            h('div', { style: S.title }, '解析结果'),
            h('div', { style: S.muted }, plan.description),
            plan.repo
              ? h(
                  'div',
                  { style: S.muted },
                  plan.repo.fullName +
                    (plan.repo.private ? ' · 私有' : ' · 公开') +
                    ' · 默认分支 ' +
                    plan.repo.defaultBranch +
                    ' · 约 ' +
                    formatBytes(plan.repo.sizeKb * 1024),
                )
              : null,
            plan.warning ? h('div', { style: S.error }, plan.warning) : null,
            plan.release
              ? h(
                  'div',
                  { style: S.muted },
                  'Release ' + (plan.release.tag || '(latest)') + '：' + plan.release.assets.map((item) => item.name).join(', '),
                )
              : null,
            plan.files && plan.files.entries && plan.files.entries.length
              ? h(
                  'div',
                  { style: S.pre },
                  plan.files.entries
                    .slice(0, 12)
                    .map((file) => file.path + '  ' + formatBytes(file.size))
                    .join('\n'),
                )
              : null,
          )
        : null

      return h(
        'div',
        { style: S.root },
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' } },
          h('div', { style: S.title }, i18n.t('title')),
          h(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            state.stats ? h('span', { style: S.chip }, '进行中 ' + state.stats.active + ' · 完成 ' + state.stats.completed) : null,
            h('button', { type: 'button', style: S.button, onClick: () => refresh() }, '刷新'),
          ),
        ),
        h('div', { style: S.muted }, i18n.t('subtitle')),

        networkCard,

        h(
          'div',
          { style: S.card },
          h('textarea', {
            style: { ...S.input, ...S.textarea },
            placeholder: 'https://github.com/owner/repo/tree/main/src  ·  或 owner/repo  ·  或 gist / releases 链接',
            value: url,
            onChange: (event) => setUrl(event.target.value),
          }),
          h(
            'div',
            { style: S.rowWrap },
            h(
              'select',
              { style: { ...S.input, width: 150 }, value: mode, onChange: (event) => setMode(event.target.value) },
              ['auto', 'raw', 'api', 'archive', 'release', 'gist', 'git'].map((item) => h('option', { key: item, value: item }, item)),
            ),
            h('input', {
              style: { ...S.input, flex: '1 1 220px', width: 'auto' },
              placeholder: '目标目录（绝对路径，留空用默认）',
              value: dest,
              onChange: (event) => {
                destTouched.current = true
                setDest(event.target.value)
              },
            }),
          ),
          h(
            'div',
            { style: S.rowWrap },
            h('button', { type: 'button', style: S.primary, onClick: onResolve, disabled: busy === 'resolve' }, busy === 'resolve' ? '解析中…' : '解析'),
            h('button', { type: 'button', style: S.primary, onClick: onStart, disabled: busy === 'start' }, busy === 'start' ? '提交中…' : '开始下载'),
            h('button', { type: 'button', style: S.button, onClick: () => setShowAdvanced((value) => !value) }, showAdvanced ? '收起高级' : '高级选项'),
          ),
          showAdvanced
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: S.rowWrap },
                  h('input', { style: { ...S.input, flex: '1 1 120px', width: 'auto' }, placeholder: 'ref（分支/标签/SHA）', value: ref, onChange: (event) => setRef(event.target.value) }),
                  h('input', { style: { ...S.input, flex: '1 1 160px', width: 'auto' }, placeholder: 'path（仓库内路径）', value: subpath, onChange: (event) => setSubpath(event.target.value) }),
                  h('input', { style: { ...S.input, flex: '1 1 140px', width: 'auto' }, placeholder: 'asset glob（Release）', value: asset, onChange: (event) => setAsset(event.target.value) }),
                ),
                h('label', { style: { ...S.muted, display: 'flex', gap: 6, alignItems: 'center' } },
                  h('input', { type: 'checkbox', checked: overwrite, onChange: (event) => setOverwrite(event.target.checked) }),
                  '覆盖已存在的文件',
                ),
              )
            : null,
          h(
            'div',
            { style: S.rowWrap },
            h('input', {
              style: { ...S.input, flex: '1 1 200px', width: 'auto' },
              type: 'password',
              placeholder: config.hasToken ? 'Token 已配置（输入新值可替换）' : '可选：GitHub Token（私有库 / 提高限额）',
              value: token,
              onChange: (event) => setToken(event.target.value),
            }),
            h('label', { style: { ...S.muted, display: 'flex', gap: 4, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked: saveToken, onChange: (event) => { saveTokenTouched.current = true; setSaveToken(event.target.checked) } }),
              '保存 Token',
            ),
            h('button', { type: 'button', style: S.button, onClick: onSaveConfig, disabled: busy === 'config' }, '保存设置'),
          ),
          h('div', { style: S.muted },
            'Token 来源：' + (config.tokenSource === 'env' ? '环境变量' : config.tokenSource === 'config' ? '本地配置' : '未配置') +
            ' · 默认目录：' + (config.dest || '—'),
          ),
          message ? h('div', { style: message.kind === 'error' ? S.error : S.success }, message.text) : null,
        ),

        planCard,
        state.error ? h('div', { style: S.error }, state.error) : null,

        h(
          'div',
          { style: S.card },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            h('div', { style: S.title }, '进行中'),
            history.length ? h('button', { type: 'button', style: S.button, onClick: onClear, disabled: busy === 'clear' }, '清空历史') : null,
          ),
          active.length === 0 ? h('div', { style: S.muted }, '没有正在进行的下载。') : null,
          active.map((job) => h(JobCard, { key: job.id, job, onCancel, onRetry, onReveal })),
        ),

        h(
          'div',
          { style: S.card },
          h('div', { style: S.title }, '历史'),
          history.length === 0 ? h('div', { style: S.muted }, '还没有下载记录。') : null,
          history.map((job) => h(JobCard, { key: job.id, job, onCancel, onRetry, onReveal })),
        ),

        h('div', { style: S.muted },
          '每次下载都会在目标目录写 .github-downloader.json（文件清单 + SHA-256）。私有库请填 Token，或设置 GITHUB_TOKEN 环境变量。',
        ),
      )
    }

    function GuideCard(props) {
      const openPage = () => {
        let before
        try {
          before = ctxRef.ctx.sidebarRight.active?.()
        } catch {
          before = undefined
        }
        ctxRef.ctx.sidebarRight.openTab(KIND)
        if (before && before.id && before.kind === 'guide') {
          try {
            ctxRef.ctx.sidebarRight.close(before.id)
          } catch {
            /* 关不掉就留着 */
          }
        }
      }
      return h(
        'button',
        { type: 'button', onClick: openPage, style: { ...S.card, cursor: 'pointer', textAlign: 'left', width: '100%' } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } }, h(Icon), h('span', { style: S.title }, props?.title || i18n.t('guide.title'))),
        h('div', { style: S.muted }, props?.description || i18n.t('guide.description')),
      )
    }

    const ctxRef = { ctx: null }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctxRef.ctx = ctx
        i18n.t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-github-downloader: dictionaries')
        ctx.effect(
          () =>
            ctx.sidebarRightTabs.register({
              id: ID,
              kind: KIND,
              title: () => i18n.t('tab.title'),
              guide: [
                {
                  id: KIND,
                  order: 80,
                  title: () => i18n.t('guide.title'),
                  description: () => i18n.t('guide.description'),
                  icon: Icon,
                },
              ],
            }),
          'dsh-github-downloader: tab type',
        )
        ctx.effect(
          () => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS }, Panel)),
          'dsh-github-downloader: page body',
        )
        ctx.effect(
          () => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: ID, locale: NS }, Title)),
          'dsh-github-downloader: tab title',
        )
        ctx.effect(
          () => ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({ name: 'sidebar.right.tab.guide.entry', key: ID }, GuideCard)),
          'dsh-github-downloader: guide entry',
        )
      },
    }
  },
})
