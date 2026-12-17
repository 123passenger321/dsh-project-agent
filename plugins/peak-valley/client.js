/**
 * DeepSeek time-of-day pricing chip.
 *
 * DeepSeek bills peak and off-peak tokens by Beijing wall-clock time: Monday to
 * Friday 09:00-12:00 and 14:00-18:00 (China legal holidays excluded) are peak,
 * every other instant (weekends and holidays all day included) is off-peak, and
 * the off-peak rate is half the peak rate.
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *
 * The chip registers into `conversation.session.header.actions`: the Session
 * title row's own action row, right after the shipped chips. That row already
 * exists, so the chip borrows its height instead of adding one, and the
 * transcript keeps every pixel it had — nothing of this plugin sits in the
 * reading column. The chip is content-sized and shrinks inside the row it gets,
 * its hover tooltip carries the clock, the countdown, and the full rule.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-peak-valley',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'peak-valley'

    /** China Standard Time is UTC+8 all year; shifting the instant exposes its wall clock through getUTC*. */
    const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
    const DAY_MS = 24 * 60 * 60 * 1000

    /** Peak windows as minutes after Beijing midnight: 09:00-12:00 and 14:00-18:00. */
    const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]

    /**
     * China legal holidays as inclusive Beijing-date ranges.
     * State Council 2026 schedule: 国办发明电〔2025〕7 号, published 2025-11-04.
     * Weekends are off-peak regardless, so 调休 workdays need no override here:
     * DeepSeek treats the weekend itself as off-peak.
     * Extend this table when a newer schedule is published.
     */
    const HOLIDAY_RANGES = [
      ['2026-01-01', '2026-01-03'],
      ['2026-02-15', '2026-02-23'],
      ['2026-04-04', '2026-04-06'],
      ['2026-05-01', '2026-05-05'],
      ['2026-06-19', '2026-06-21'],
      ['2026-09-25', '2026-09-27'],
      ['2026-10-01', '2026-10-07'],
    ]

    const zh = {
      subject: 'DeepSeek',
      'status.peak': '峰时',
      'status.valley': '谷时',
      'note.peak': '标准价',
      'note.valley': '半价',
      'note.detail.peak': '按标准价格计费',
      'note.detail.valley': '价格为峰时价的 5 折',
      'next.peak': '距峰时 {remaining}',
      'next.valley': '距谷时 {remaining}',
      'remaining.dh': '{days} 天 {hours} 小时',
      'remaining.hm': '{hours} 小时 {minutes} 分',
      'remaining.ms': '{minutes} 分 {seconds} 秒',
      clock: '北京时间 {time}',
      'weekday.0': '周日',
      'weekday.1': '周一',
      'weekday.2': '周二',
      'weekday.3': '周三',
      'weekday.4': '周四',
      'weekday.5': '周五',
      'weekday.6': '周六',
      aria: 'DeepSeek 计价时段：{mode}，{next}',
      'rule.title': 'DeepSeek 峰谷计价',
      'rule.peak': '峰时：北京时间周一至周五 09:00–12:00、14:00–18:00（中国法定节假日除外）',
      'rule.valley': '谷时：其余全部时段，含周末与法定节假日全天；价格为峰时的 5 折',
      'rule.holidays': '法定节假日按 2026 年国务院办公厅放假安排内置，新年份公布后需更新插件。',
    }

    const en = {
      subject: 'DeepSeek',
      'status.peak': 'Peak',
      'status.valley': 'Off-peak',
      'note.peak': 'standard rate',
      'note.valley': 'half price',
      'note.detail.peak': 'billed at the standard rate',
      'note.detail.valley': 'half the peak rate',
      'next.peak': 'Peak in {remaining}',
      'next.valley': 'Off-peak in {remaining}',
      'remaining.dh': '{days}d {hours}h',
      'remaining.hm': '{hours}h {minutes}m',
      'remaining.ms': '{minutes}m {seconds}s',
      clock: 'Beijing {time}',
      'weekday.0': 'Sun',
      'weekday.1': 'Mon',
      'weekday.2': 'Tue',
      'weekday.3': 'Wed',
      'weekday.4': 'Thu',
      'weekday.5': 'Fri',
      'weekday.6': 'Sat',
      aria: 'DeepSeek pricing period: {mode}, {next}',
      'rule.title': 'DeepSeek time-of-day pricing',
      'rule.peak': 'Peak: Monday to Friday 09:00-12:00 and 14:00-18:00 Beijing time, excluding China legal holidays.',
      'rule.valley': 'Off-peak: every other time, including weekends and holidays all day; half the peak rate.',
      'rule.holidays': 'Holidays follow the 2026 State Council schedule built into this plugin; update it when a newer schedule is published.',
    }

    /** Two-digit zero padding. */
    function pad2(value) {
      return value < 10 ? '0' + value : String(value)
    }

    /** `{name}` interpolation over one dictionary, used when no locale service is bound. */
    function dictionaryTranslate(dict) {
      return (key, params) => {
        const template = dict[key] !== undefined ? dict[key] : key
        if (params === undefined) return template
        return template.replace(/\{(\w+)\}/g, (match, name) =>
          params[name] !== undefined ? String(params[name]) : match)
      }
    }

    /** Fallback translator: follows the browser language so the chip never renders raw keys. */
    function fallbackTranslate() {
      const language = typeof navigator === 'undefined' ? '' : String(navigator.language || '')
      return dictionaryTranslate(language.toLowerCase().startsWith('zh') ? zh : en)
    }

    /** Expand inclusive date ranges into a key set of YYYY-MM-DD strings. */
    function buildHolidaySet() {
      const set = new Set()
      for (const [from, to] of HOLIDAY_RANGES) {
        const start = Date.parse(from + 'T00:00:00Z')
        const end = Date.parse(to + 'T00:00:00Z')
        for (let at = start; at <= end; at += DAY_MS) {
          set.add(new Date(at).toISOString().slice(0, 10))
        }
      }
      return set
    }

    const HOLIDAYS = buildHolidaySet()

    /** Beijing wall-clock fields for one instant. `month` is 0-based like Date. */
    function beijingParts(instant) {
      const shifted = new Date(instant + BEIJING_OFFSET_MS)
      return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth(),
        day: shifted.getUTCDate(),
        hours: shifted.getUTCHours(),
        minutes: shifted.getUTCMinutes(),
        weekday: shifted.getUTCDay(),
      }
    }

    /** Date key of one Beijing wall-clock day. */
    function dateKey(parts) {
      return parts.year + '-' + pad2(parts.month + 1) + '-' + pad2(parts.day)
    }

    /** Instant of a Beijing wall-clock time on the given 0-based month/day. */
    function beijingInstant(parts, minuteOfDay) {
      return Date.UTC(
        parts.year,
        parts.month,
        parts.day,
        Math.floor(minuteOfDay / 60),
        minuteOfDay % 60,
      ) - BEIJING_OFFSET_MS
    }

    /** Whether the day bills at the peak rate: a weekday that is not a China legal holiday. */
    function isPeakDay(parts) {
      if (parts.weekday === 0 || parts.weekday === 6) return false
      return !HOLIDAYS.has(dateKey(parts))
    }

    /** Whether the instant falls inside one of the peak windows of a peak day. */
    function isPeakInstant(parts) {
      if (!isPeakDay(parts)) return false
      const minute = parts.hours * 60 + parts.minutes
      return PEAK_WINDOWS.some(([from, to]) => minute >= from && minute < to)
    }

    /** First peak start at or after tomorrow, skipping weekends and holidays. */
    function nextPeakDayStart(parts) {
      const tomorrow = beijingInstant(parts, 0) + DAY_MS
      for (let offset = 0; offset < 400; offset += 1) {
        const candidate = beijingParts(tomorrow + offset * DAY_MS)
        if (isPeakDay(candidate)) {
          return { at: beijingInstant(candidate, PEAK_WINDOWS[0][0]), to: 'peak' }
        }
      }
      return { at: beijingInstant(parts, PEAK_WINDOWS[0][0]) + DAY_MS, to: 'peak' }
    }

    /**
     * The next pricing flip and the period it enters.
     * @param parts - Beijing wall-clock fields of the current instant.
     * @returns the instant of the next boundary and whether it starts `peak` or `valley`.
     */
    function nextTransition(parts) {
      const minute = parts.hours * 60 + parts.minutes
      if (isPeakDay(parts)) {
        for (const [from, to] of PEAK_WINDOWS) {
          if (minute < from) return { at: beijingInstant(parts, from), to: 'peak' }
          if (minute < to) return { at: beijingInstant(parts, to), to: 'valley' }
        }
      }
      return nextPeakDayStart(parts)
    }

    /** Countdown copy for the next flip, coarse enough to stay readable. */
    function formatRemaining(ms, t) {
      const total = Math.max(0, Math.floor(ms / 1000))
      const days = Math.floor(total / 86400)
      const hours = Math.floor((total % 86400) / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (days > 0) return t('remaining.dh', { days, hours })
      if (hours > 0) return t('remaining.hm', { hours, minutes })
      return t('remaining.ms', { minutes, seconds })
    }

    /** One ticking instant, so the chip flips exactly on the boundary. */
    function useNow() {
      const [now, setNow] = React.useState(() => Date.now())
      React.useEffect(() => {
        const handle = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(handle)
      }, [])
      return now
    }

    /**
     * Content-sized box: the width follows its copy and the space the title row
     * leaves it; the height is the title row's own 20px box.
     */
    const CHIP_STYLE = {
      display: 'inline-flex',
      flex: 'none',
      alignItems: 'center',
      gap: '5px',
      boxSizing: 'border-box',
      height: '20px',
      maxWidth: '100%',
      minWidth: '0',
      padding: '0 7px',
      border: '0.5px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.24))',
      borderRadius: '5px',
      background: 'var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08))',
      color: 'var(--dsw-alias-label-secondary, #5f6673)',
      fontSize: '12px',
      lineHeight: '16px',
      fontVariantNumeric: 'tabular-nums',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      WebkitUserSelect: 'none',
      userSelect: 'none',
    }

    const NOTE_STYLE = {
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      color: 'var(--dsw-alias-label-tertiary, #8b929c)',
    }

    /** The pricing chip. */
    function PricingChip({ t }) {
      const now = useNow()
      const translate = typeof t === 'function' ? t : fallbackTranslate()
      const parts = beijingParts(now)
      const peak = isPeakInstant(parts)
      const accent = peak
        ? 'var(--dsw-alias-state-warn-primary, #c8791c)'
        : 'var(--dsw-alias-state-success-primary, #2f9e63)'
      const modeLabel = translate(peak ? 'status.peak' : 'status.valley')
      const transition = nextTransition(parts)
      const nextLabel = translate(
        transition.to === 'peak' ? 'next.peak' : 'next.valley',
        { remaining: formatRemaining(transition.at - now, translate) },
      )
      const clock = translate('clock', {
        time: translate('weekday.' + parts.weekday)
          + ' ' + pad2(parts.hours) + ':' + pad2(parts.minutes),
      })
      // The hover tooltip carries what the chip has no room for: clock, countdown, and the rule.
      const rules = [
        translate('rule.title'),
        modeLabel + ' · ' + translate(peak ? 'note.detail.peak' : 'note.detail.valley'),
        clock + ' · ' + nextLabel,
        translate('rule.peak'),
        translate('rule.valley'),
        translate('rule.holidays'),
      ].join('\n')

      return h('span', {
        className: 'dsh-peak-valley',
        'data-mode': peak ? 'peak' : 'valley',
        'data-peak-valley': '',
        role: 'group',
        title: rules,
        'aria-label': translate('aria', { mode: modeLabel, next: nextLabel }),
        style: CHIP_STYLE,
      },
        h('span', {
          key: 'dot',
          'aria-hidden': 'true',
          style: {
            flex: 'none',
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: accent,
          },
        }),
        h('span', {
          key: 'subject',
          style: { flex: 'none', color: 'var(--dsw-alias-label-tertiary, #8b929c)', fontWeight: '500' },
        }, translate('subject')),
        h('span', { key: 'status', style: { flex: 'none', fontWeight: '600', color: accent } }, modeLabel),
        h('span', {
          key: 'sep',
          'aria-hidden': 'true',
          style: { flex: 'none', color: 'var(--dsw-alias-label-tertiary, #8b929c)' },
        }, '·'),
        h('span', { key: 'note', style: NOTE_STYLE }, translate(peak ? 'note.peak' : 'note.valley')),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'peak-valley: dictionaries')
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'peak-valley',
          order: 100,
          locale: NS,
        }, PricingChip))
      },
    }
  },
})
