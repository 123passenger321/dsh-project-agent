/* ==========================================================================
 * PromptBridge 控制台 · app.js
 * 零构建、零依赖的原生单页应用。
 * 负责：初始化加载、HTTP API、SSE 事件流、轮次时间线、校准面板、会话回放、
 *      设置弹窗、实时日志、Toast 错误提示。
 * ========================================================================== */
(function () {
  'use strict';

  /* ============================ 常量 / 图标 ============================ */

  var SSE_TYPES = [
    'run_started', 'round_started', 'thinking', 'prompt_ready', 'sending',
    'sent', 'waiting', 'wait_progress', 'reply_received', 'judgement',
    'round_done', 'run_done', 'error', 'log', 'status'
  ];

  var TYPE_LABELS = { input: '输入框', chat: '聊天区', exclude: '排除区' };
  var TYPE_SWATCH = { input: 'sw-green', chat: 'sw-blue', exclude: 'sw-red' };

  var STAGE_LABELS = {
    craft_first_prompt: '撰写首轮提示词',
    craft: '撰写提示词',
    optimize_next_prompt: '优化下一轮提示词',
    optimize: '优化提示词',
    judge: '评判目标达成情况',
    summarize: '压缩对话上下文',
    strategist: '调整策略',
    send: '准备投递',
    read: '读取目标回复'
  };

  var ICON_COPY = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
  var ICON_DEL = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>';
  var ICON_CHECK = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l5 5L20 6"/></svg>';

  /* ============================== 小工具 ============================== */

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) { node.className = cls; }
    if (text !== undefined && text !== null) { node.textContent = String(text); }
    return node;
  }

  function escapeHtml(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function toMs(ts) {
    var n = Number(ts);
    if (!isFinite(n) || n <= 0) { return 0; }
    return n > 1e12 ? n : Math.round(n * 1000);
  }

  function fmtTime(ts) {
    var ms = toMs(ts);
    if (!ms) { return ''; }
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtDateTime(ts) {
    var ms = toMs(ts);
    if (!ms) { return '—'; }
    var d = new Date(ms);
    return (d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtClock(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return pad2(m) + ':' + pad2(s);
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function numOr(v, dflt) {
    var n = Number(v);
    return isFinite(n) ? n : dflt;
  }

  function intVal(input, dflt, min, max) {
    var raw = input && input.value !== undefined ? String(input.value).trim() : '';
    var n = Number(raw);
    if (!isFinite(n) || raw === '') { return dflt; }
    return clamp(Math.round(n), min, max);
  }

  function debounce(fn, wait) {
    var timer = 0;
    return function () {
      var args = arguments, self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, wait);
    };
  }

  function nearBottom(container, threshold) {
    if (!container) { return true; }
    return container.scrollHeight - container.scrollTop - container.clientHeight < threshold;
  }

  function truncate(s, n) {
    s = String(s === undefined || s === null ? '' : s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  /* ============================== DOM 引用 ============================== */

  var dom = {};

  function cacheDom() {
    [
      'healthPill', 'healthDot', 'healthText', 'ocrPill', 'ocrDot', 'ocrText',
      'modelPill', 'modelName', 'targetPill', 'targetCount', 'ssePill', 'sseText',
      'btnRefreshAll', 'btnSettings',
      'btnReloadTargets', 'profileSelect', 'profileAvailBadge', 'profileAvailHint',
      'inpWindowTitle', 'inpProcessName', 'selSendKey', 'selReadMode',
      'inpReplyTimeout', 'inpSettleMs', 'windowSelect', 'btnRefreshWindows', 'windowHint',
      'boxModeSeg', 'modeHint', 'canvasWrap', 'canvasEmpty', 'calibCanvas', 'canvasLoading',
      'canvasMetaText', 'canvasMapping', 'boxList', 'btnScreenshot', 'btnClearBoxes',
      'btnSaveProfile', 'btnOcrTest', 'ocrResult',
      'runTargetChip', 'inpGoal', 'inpContext', 'inpMaxRounds', 'inpSummarizeEvery',
      'inpExtra', 'inpForbid', 'chkStopOnGoal', 'chkDryRun', 'btnStart', 'btnStop',
      'runSessionId', 'runStatusText', 'runStatusBadge', 'runRoundInfo', 'runElapsed',
      'timeline', 'timelineEmpty', 'runFooter', 'runFooterText', 'runFooterTs',
      'sessionCount', 'btnRefreshSessions', 'sessionList', 'btnClearLogs', 'logList', 'logEmpty',
      'toasts', 'settingsModal', 'btnCloseSettings', 'btnCancelSettings', 'btnSaveSettings',
      'btnTestLLM', 'setBaseUrl', 'setModel', 'setApiKey', 'apiKeyNote', 'btnToggleKey',
      'setTemperature', 'setMaxTokens', 'setTimeout', 'llmTestResult'
    ].forEach(function (id) { dom[id] = $(id); });
    dom.colCenter = $('colCenter');
    dom.centerScroll = dom.colCenter ? dom.colCenter.querySelector('.col-scroll') : null;
    dom.settingsOpen = false;
  }

  /* ================================ 状态 ================================ */

  var state = {
    booted: false,
    health: null,
    healthErrorShown: false,
    config: { llm: {}, profiles: [], settings: {} },
    targets: [],
    windows: [],
    sessions: [],
    selectedProfileId: '',
    appliedProfileId: '',
    selectedHwnd: null,
    maskedKey: '',
    es: null,
    esSession: null,
    sseState: 'off',
    replayMode: false,
    replayId: '',
    latestSessionId: '',
    logs: 0,
    live: {
      sessionId: '',
      status: 'idle',
      round: 0,
      cards: new Map(),
      startedAt: 0,
      clockTimer: 0,
      waitTimer: 0,
      activeRound: 0
    }
  };

  var calib = null;

  /* ============================== HTTP 层 ============================== */

  function ApiError(message, status, data) {
    this.name = 'ApiError';
    this.message = message || '请求失败';
    this.status = status || 0;
    this.data = data;
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function pickErr(data) {
    if (!data) { return ''; }
    if (typeof data === 'string') { return data; }
    return data.error || data.message || data.detail || '';
  }

  /**
   * 统一的 fetch 封装：JSON 编解码 / 超时 / 中文错误。
   * @returns {Promise<Object>}
   */
  function request(method, path, body, opts) {
    opts = opts || {};
    var timeoutMs = opts.timeout || 30000;
    var controller = null;
    var timer = 0;
    var init = { method: method, cache: 'no-store', headers: {} };
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      init.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    }
    if (body !== undefined && body !== null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (res) {
      if (timer) { clearTimeout(timer); }
      return res.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
        }
        if (!res.ok) {
          throw new ApiError(pickErr(data) || ('HTTP ' + res.status + ' ' + (res.statusText || '')), res.status, data);
        }
        if (opts.failOnOkFalse !== false && data && data.ok === false) {
          throw new ApiError(pickErr(data) || '操作未成功', res.status, data);
        }
        return data || {};
      });
    }, function (err) {
      if (timer) { clearTimeout(timer); }
      if (err && err.name === 'AbortError') {
        throw new ApiError('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒），请稍后重试');
      }
      throw new ApiError('无法连接后端服务，请确认 run.py 正在运行');
    });
  }

  var api = {
    health: function () { return request('GET', '/api/health', null, { timeout: 8000 }); },
    config: function () { return request('GET', '/api/config'); },
    saveConfig: function (payload) { return request('POST', '/api/config', payload); },
    testConfig: function (payload) {
      return request('POST', '/api/config/test', payload || {}, { timeout: 180000, failOnOkFalse: false });
    },
    windows: function () { return request('GET', '/api/windows', null, { timeout: 15000 }); },
    probe: function (payload) { return request('POST', '/api/probe', payload || {}, { timeout: 15000 }); },
    screenshot: function (payload) {
      return request('POST', '/api/screenshot', payload || {}, { timeout: 25000 });
    },
    ocrTest: function (payload) {
      return request('POST', '/api/ocr/test', payload || {}, { timeout: 90000, failOnOkFalse: false });
    },
    targets: function () { return request('GET', '/api/targets'); },
    saveTarget: function (payload) { return request('POST', '/api/targets', payload); },
    deleteTarget: function (id) {
      return request('DELETE', '/api/targets?id=' + encodeURIComponent(id));
    },
    run: function (payload) { return request('POST', '/api/run', payload); },
    stop: function (sid) { return request('POST', '/api/run/stop', { session_id: sid }); },
    sessions: function () { return request('GET', '/api/sessions'); },
    session: function (id) { return request('GET', '/api/sessions/' + encodeURIComponent(id), null, { timeout: 40000 }); },
    deleteSession: function (id) { return request('DELETE', '/api/sessions/' + encodeURIComponent(id)); }
  };

  /* =============================== Toast =============================== */

  var TOAST_ICONS = {
    error: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 7v6"/><circle cx="12" cy="17" r=".8" fill="currentColor" stroke="none"/></svg>',
    success: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l5 5L20 6"/></svg>',
    warn: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 4v10"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/></svg>',
    info: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 11v6"/><circle cx="12" cy="7" r="1" fill="currentColor" stroke="none"/></svg>'
  };

  function toast(type, title, message, opts) {
    type = TOAST_ICONS[type] ? type : 'info';
    opts = opts || {};
    var life = opts.life || (type === 'error' ? 7000 : 4200);
    if (!dom.toasts) { return; }
    var box = el('div', 'toast toast-' + type);
    box.style.setProperty('--toast-life', life + 'ms');

    var icon = el('span', 'toast-icon');
    icon.innerHTML = TOAST_ICONS[type];
    var body = el('div', 'toast-body');
    if (title) { body.appendChild(el('div', 'toast-title', title)); }
    if (message) { body.appendChild(el('div', 'toast-msg', message)); }
    var close = el('button', 'toast-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭提示');
    box.appendChild(icon);
    box.appendChild(body);
    box.appendChild(close);

    var removed = false;
    var remove = function () {
      if (removed) { return; }
      removed = true;
      box.classList.add('leaving');
      setTimeout(function () { if (box.parentNode) { box.parentNode.removeChild(box); } }, 220);
    };
    close.addEventListener('click', remove);
    box.addEventListener('click', function (evt) { if (evt.target === box) { remove(); } });

    dom.toasts.appendChild(box);
    while (dom.toasts.children.length > 5) {
      dom.toasts.removeChild(dom.toasts.firstElementChild);
    }
    setTimeout(remove, life);
  }

  /* ================================ 日志 ================================ */

  var LOG_LEVEL_LABEL = { info: 'INFO', debug: 'DBG', success: 'OK', warn: 'WARN', error: 'ERR' };

  function normalizeLevel(level) {
    var s = String(level || 'info').toLowerCase();
    if (s === 'warning' || s === 'warn') { return 'warn'; }
    if (s === 'err' || s === 'error' || s === 'fatal') { return 'error'; }
    if (s === 'success' || s === 'ok') { return 'success'; }
    if (s === 'debug' || s === 'trace') { return 'debug'; }
    return 'info';
  }

  function log(level, message) {
    level = normalizeLevel(level);
    if (!dom.logList) { return; }
    if (dom.logEmpty) { dom.logEmpty.hidden = true; }
    var follow = nearBottom(dom.logList, 40);
    var item = el('div', 'log-item lv-' + level);
    item.appendChild(el('span', 'log-time', fmtTime(Date.now())));
    item.appendChild(el('span', 'log-level', LOG_LEVEL_LABEL[level] || 'INFO'));
    item.appendChild(el('span', 'log-msg', String(message)));
    dom.logList.appendChild(item);
    state.logs++;
    while (dom.logList.children.length > 400) {
      dom.logList.removeChild(dom.logList.firstElementChild);
    }
    if (follow) { dom.logList.scrollTop = dom.logList.scrollHeight; }
  }

  /* ========================== 状态徽章 / 渲染 ========================== */

  function setStatusBadge(node, text, cls) {
    if (!node) { return; }
    node.textContent = text;
    node.className = 'status-badge ' + (cls || '');
  }

  function runStatusMeta(status) {
    var s = String(status || 'idle').toLowerCase();
    if (s === 'running') { return { text: '运行中', cls: 'running' }; }
    if (s === 'stopping') { return { text: '停止中', cls: 'stopping' }; }
    if (s === 'done' || s === 'completed' || s === 'finished') { return { text: '已完成', cls: 'done' }; }
    if (s === 'stopped' || s === 'cancelled') { return { text: '已停止', cls: 'warn' }; }
    if (s === 'error' || s === 'failed') { return { text: '出错', cls: 'error' }; }
    return { text: '空闲', cls: 'idle' };
  }

  function sessionStatusMeta(status) {
    var s = String(status || '').toLowerCase();
    if (s === 'running') { return { text: '运行中', cls: 'running' }; }
    if (s === 'stopping') { return { text: '停止中', cls: 'stopping' }; }
    if (s === 'done' || s === 'completed' || s === 'finished') { return { text: '已完成', cls: 'done' }; }
    if (s === 'error' || s === 'failed') { return { text: '出错', cls: 'error' }; }
    if (s === 'stopped' || s === 'cancelled') { return { text: '已停止', cls: 'warn' }; }
    return { text: s ? s : '未知', cls: 'idle' };
  }

  function setRunStatus(status, opts) {
    opts = opts || {};
    state.live.status = status;
    var meta = runStatusMeta(status);
    setStatusBadge(dom.runStatusBadge, meta.text, meta.cls);
    if (dom.runStatusText) { dom.runStatusText.textContent = meta.text; }
    var busy = status === 'running' || status === 'stopping';
    if (dom.btnStart) {
      dom.btnStart.disabled = busy;
      dom.btnStart.classList.toggle('is-busy', busy);
    }
    if (dom.btnStop) { dom.btnStop.disabled = !busy; }
    if (busy) {
      dom.runFooter.hidden = false;
    } else if (opts.hideFooter) {
      dom.runFooter.hidden = true;
    }
    if (status === 'running' && !state.live.startedAt) {
      startRunClock(Date.now());
    }
    if (!busy && status !== 'idle') {
      stopRunClock();
    }
  }

  function renderHealth(h) {
    state.health = h;
    var ok = h && h.ok;
    if (dom.healthDot) { dom.healthDot.className = 'dot ' + (ok ? 'dot-ok' : 'dot-bad'); }
    if (dom.healthText) {
      dom.healthText.textContent = ok
        ? '服务正常 · v' + (h.version || '1.0.0')
        : '服务异常';
    }
    var ocrOk = !!(h && h.ocr && h.ocr.ok);
    if (dom.ocrDot) { dom.ocrDot.className = 'dot ' + (h ? (ocrOk ? 'dot-ok' : 'dot-warn') : 'dot-idle'); }
    if (dom.ocrText) { dom.ocrText.textContent = h ? ('OCR ' + (ocrOk ? '可用' : '不可用')) : 'OCR 未知'; }
    if (ok) { state.healthErrorShown = false; }
  }

  function renderHealthFailure(err) {
    if (dom.healthDot) { dom.healthDot.className = 'dot dot-bad'; }
    if (dom.healthText) { dom.healthText.textContent = '后端未连接'; }
    if (dom.ocrDot) { dom.ocrDot.className = 'dot dot-idle'; }
    if (dom.ocrText) { dom.ocrText.textContent = 'OCR 未知'; }
    if (!state.healthErrorShown) {
      state.healthErrorShown = true;
      log('error', '健康检查失败：' + err.message);
    }
  }

  function renderTargetCount() {
    var total = state.targets.length;
    var okCount = state.targets.filter(function (t) {
      return t.available && t.available.ok;
    }).length;
    if (dom.targetCount) {
      dom.targetCount.textContent = total ? (okCount + '/' + total) : '—';
    }
  }

  /* -------------------------- 目标 Profile 相关 ------------------------- */

  function profiles() {
    return (state.config && Array.isArray(state.config.profiles)) ? state.config.profiles : [];
  }

  function findProfile(id) {
    var list = profiles();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) { return list[i]; }
    }
    return null;
  }

  function currentProfile() {
    return findProfile(state.selectedProfileId);
  }

  function renderProfileSelect() {
    var list = profiles();
    if (!dom.profileSelect) { return; }
    if (!list.length) {
      dom.profileSelect.innerHTML = '<option value="">未配置目标 Profile</option>';
      state.selectedProfileId = '';
      state.appliedProfileId = '';
      return;
    }
    if (!findProfile(state.selectedProfileId)) {
      state.selectedProfileId = list[0].id;
    }
    var html = '';
    list.forEach(function (p) {
      if (!p) { return; }
      var label = (p.name || p.id) + (p.kind === 'demo' ? ' · 演示目标' : '');
      html += '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(label) + '</option>';
    });
    dom.profileSelect.innerHTML = html;
    dom.profileSelect.value = state.selectedProfileId;
  }

  function updateProfileAvailability() {
    var t = null;
    for (var i = 0; i < state.targets.length; i++) {
      if (state.targets[i].id === state.selectedProfileId) { t = state.targets[i]; break; }
    }
    if (!t) {
      setStatusBadge(dom.profileAvailBadge, '未知', '');
      if (dom.profileAvailHint) { dom.profileAvailHint.textContent = '尚未获取目标可用性'; }
      return;
    }
    var av = t.available || {};
    var ok = !!av.ok;
    setStatusBadge(dom.profileAvailBadge, ok ? '可用' : '不可用', ok ? 'ok' : 'bad');
    if (dom.profileAvailHint) {
      dom.profileAvailHint.textContent = av.message || (ok ? '目标窗口已就绪' : '请打开目标软件并刷新');
      dom.profileAvailHint.title = av.message || '';
    }
  }

  function updateRunTargetChip() {
    var p = currentProfile();
    if (!dom.runTargetChip) { return; }
    if (!p) {
      dom.runTargetChip.textContent = '未选择目标';
      return;
    }
    dom.runTargetChip.textContent = (p.name || p.id) + (p.kind === 'demo' ? ' · 演示' : ' · 桌面');
    dom.runTargetChip.title = '目标 id：' + p.id;
  }

  function applyProfile(id, force) {
    var p = findProfile(id);
    if (!p) { return; }
    var changed = state.appliedProfileId !== id;
    state.selectedProfileId = id;
    if (dom.profileSelect) { dom.profileSelect.value = id; }
    updateRunTargetChip();
    updateProfileAvailability();
    if (!changed && !force) { return; }
    state.appliedProfileId = id;

    if (dom.inpWindowTitle) { dom.inpWindowTitle.value = p.window_title || ''; }
    if (dom.inpProcessName) { dom.inpProcessName.value = p.process_name || ''; }
    if (dom.selSendKey) { dom.selSendKey.value = p.send_key || 'enter'; }
    if (dom.selReadMode) { dom.selReadMode.value = p.read_mode || 'ocr'; }
    if (dom.inpReplyTimeout) { dom.inpReplyTimeout.value = p.reply_timeout_ms || 180000; }
    if (dom.inpSettleMs) { dom.inpSettleMs.value = p.settle_ms || 1500; }
    if (calib) { calib.setProfileBoxes(p); }
    autoSelectWindow(p.window_title || '');
    if (dom.windowHint) {
      if (p.kind === 'demo') {
        dom.windowHint.textContent = '演示目标：无需窗口与校准，直接运行即可（回复由 LLM 模拟）。';
      } else if (calib && calib.getBoxes().length) {
        dom.windowHint.textContent = '已载入 ' + calib.getBoxes().length + ' 个区域；可重新截屏后微调。';
      } else {
        dom.windowHint.textContent = '选择目标软件窗口后截屏，在画面上拖拽框选区域。';
      }
    }
  }

  /* ------------------------------ 窗口列表 ----------------------------- */

  function autoSelectWindow(titleSub) {
    if (!dom.windowSelect) { return; }
    var sub = String(titleSub || '').toLowerCase();
    var matched = null;
    if (sub) {
      for (var i = 0; i < state.windows.length; i++) {
        var w = state.windows[i];
        if (String(w.title || '').toLowerCase().indexOf(sub) >= 0) { matched = w; break; }
      }
    }
    if (matched) {
      dom.windowSelect.value = String(matched.hwnd);
      state.selectedHwnd = matched.hwnd;
    } else if (state.selectedHwnd) {
      var exists = state.windows.some(function (w) { return String(w.hwnd) === String(state.selectedHwnd); });
      if (!exists) { state.selectedHwnd = null; dom.windowSelect.value = ''; }
    }
  }

  function renderWindows() {
    if (!dom.windowSelect) { return; }
    var list = state.windows || [];
    var prev = state.selectedHwnd ? String(state.selectedHwnd) : '';
    var html = '';
    if (!list.length) {
      html += '<option value="">未找到可见窗口（点击刷新）</option>';
    } else {
      html += '<option value="">' + (prev ? '请保持或重选窗口' : '请选择目标窗口（共 ' + list.length + ' 个）') + '</option>';
      list.forEach(function (w) {
        var title = truncate(w.title || '（无标题）', 46);
        var proc = w.process || w['class'] || '';
        var label = title + (proc ? '  ·  ' + proc : '');
        html += '<option value="' + escapeHtml(String(w.hwnd)) + '">' + escapeHtml(label) + '</option>';
      });
    }
    dom.windowSelect.innerHTML = html;
    if (prev) {
      var stillThere = list.some(function (w) { return String(w.hwnd) === prev; });
      if (stillThere) { dom.windowSelect.value = prev; }
    }
  }

  /* ========================= 校准画布 / 框列表 ========================= */

  function renderCanvasMeta(info) {
    if (!dom.canvasMetaText) { return; }
    if (!info) {
      dom.canvasMetaText.textContent = '未加载截图';
      if (dom.canvasMapping) { dom.canvasMapping.textContent = ''; }
      return;
    }
    dom.canvasMetaText.textContent = '截图 ' + info.imgW + '×' + info.imgH +
      ' · 显示 ' + Math.round(info.displayScale * 100) + '%';
    if (dom.canvasMapping) {
      var sx = Number(info.scale[0]) || 1;
      var sy = Number(info.scale[1]) || 1;
      dom.canvasMapping.textContent = '截取 ' + info.rect.width + '×' + info.rect.height +
        ' · 缩放 ' + sx.toFixed(2) + '/' + sy.toFixed(2);
      dom.canvasMapping.title = '坐标映射：图像像素 → 逻辑坐标（基于截取区域左上角 ' +
        info.rect.left + ',' + info.rect.top + '）→ 屏幕物理像素（×' + sx + '）';
    }
  }

  function renderBoxList() {
    if (!dom.boxList || !calib) { return; }
    var boxes = calib.getBoxes();
    dom.boxList.textContent = '';
    if (!boxes.length) {
      dom.boxList.appendChild(el('div', 'box-list-empty',
        '还没有框选区域。选择类型后在画布上拖拽；也可直接用数值微调。'));
      return;
    }
    boxes.forEach(function (b) {
      var item = el('div', 'box-item t-' + b.type + (b.id === calib.selectedId ? ' selected' : ''));
      item.dataset.id = b.id;

      var head = el('div', 'box-item-head');
      var sw = el('i', 'sw ' + (TYPE_SWATCH[b.type] || 'sw-green'));
      var title = el('span', 'box-item-title');
      title.appendChild(sw);
      title.appendChild(document.createTextNode(TYPE_LABELS[b.type] || b.type));
      head.appendChild(title);
      head.appendChild(el('span', 'box-item-note', '屏幕坐标'));
      var del = el('button', 'box-del');
      del.type = 'button';
      del.title = '删除该区域';
      del.innerHTML = ICON_DEL;
      head.appendChild(del);
      item.appendChild(head);

      var coords = el('div', 'box-coords');
      var fields = [
        ['left', 'X', b.left], ['top', 'Y', b.top],
        ['width', 'W', b.width], ['height', 'H', b.height]
      ];
      fields.forEach(function (f) {
        var label = el('label');
        label.appendChild(el('span', null, f[1]));
        var input = el('input', 'coord');
        input.type = 'number';
        input.step = '1';
        input.dataset.k = f[0];
        input.value = String(f[2]);
        label.appendChild(input);
        coords.appendChild(label);
      });
      item.appendChild(coords);

      item.addEventListener('click', function (evt) {
        if (evt.target && evt.target.closest && evt.target.closest('.box-del')) { return; }
        calib.selectBox(b.id);
      });
      del.addEventListener('click', function (evt) {
        evt.stopPropagation();
        calib.removeBox(b.id);
      });
      coords.querySelectorAll('input.coord').forEach(function (inp) {
        inp.addEventListener('click', function (evt) { evt.stopPropagation(); });
        inp.addEventListener('change', function () {
          var patch = {};
          patch[inp.dataset.k] = Number(inp.value);
          calib.updateBox(b.id, patch);
        });
        inp.addEventListener('keydown', function (evt) {
          if (evt.key === 'Enter') { inp.blur(); }
        });
      });

      dom.boxList.appendChild(item);
    });
  }

  function setCanvasLoading(loading) {
    if (dom.canvasLoading) { dom.canvasLoading.hidden = !loading; }
    if (dom.btnScreenshot) { dom.btnScreenshot.disabled = loading; }
  }

  function initCalibration() {
    if (typeof window.Calibration !== 'function') {
      log('error', '校准模块 calibration.js 未加载，画布不可用');
      return null;
    }
    return new window.Calibration({
      canvas: dom.calibCanvas,
      wrap: dom.canvasWrap,
      emptyEl: dom.canvasEmpty,
      onChange: function () { renderBoxList(); },
      onSelect: function () { renderBoxList(); },
      onMapping: function (info) { renderCanvasMeta(info); }
    });
  }

  /* ============================ 轮次时间线 ============================ */

  function setFooter(text, opts) {
    opts = opts || {};
    if (!dom.runFooter) { return; }
    dom.runFooter.hidden = false;
    if (dom.runFooterText) { dom.runFooterText.textContent = text; }
    if (dom.runFooterTs) {
      dom.runFooterTs.textContent = opts.ts ? fmtTime(opts.ts) : '';
    }
    var dots = dom.runFooter.querySelector('.thinking-dots');
    if (dots) { dots.style.display = opts.dots === false ? 'none' : ''; }
  }

  function hideFooter() {
    if (dom.runFooter) { dom.runFooter.hidden = true; }
  }

  function startRunClock(tsMs) {
    state.live.startedAt = tsMs || Date.now();
    if (dom.runElapsed) { dom.runElapsed.hidden = false; }
    updateRunClock();
    if (state.live.clockTimer) { clearInterval(state.live.clockTimer); }
    state.live.clockTimer = setInterval(updateRunClock, 1000);
  }

  function updateRunClock() {
    if (!state.live.startedAt) { return; }
    if (dom.runElapsed) {
      dom.runElapsed.textContent = fmtClock(Date.now() - state.live.startedAt);
    }
  }

  function stopRunClock() {
    if (state.live.clockTimer) {
      clearInterval(state.live.clockTimer);
      state.live.clockTimer = 0;
    }
  }

  function setRoundInfo(n) {
    if (!dom.runRoundInfo) { return; }
    n = Number(n) || 0;
    if (n > 0) {
      dom.runRoundInfo.hidden = false;
      dom.runRoundInfo.textContent = '第 ' + n + ' 轮';
    }
  }

  function scrollTimelineIfNeeded(force) {
    var container = dom.centerScroll;
    if (!container) { return; }
    if (force || nearBottom(container, 320)) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function resetTimeline() {
    if (!dom.timeline) { return; }
    Array.prototype.slice.call(dom.timeline.querySelectorAll('.round-card, .run-hero'))
      .forEach(function (node) { node.parentNode.removeChild(node); });
    if (dom.timelineEmpty) { dom.timelineEmpty.hidden = false; }
    state.live.cards = new Map();
    state.live.round = 0;
    state.live.activeRound = 0;
    if (dom.runRoundInfo) { dom.runRoundInfo.hidden = true; }
    if (dom.runElapsed) { dom.runElapsed.hidden = true; }
    state.live.startedAt = 0;
    stopRunClock();
    hideFooter();
  }

  function renderRunHeader(meta) {
    if (!dom.timeline) { return; }
    meta = meta || {};
    var old = dom.timeline.querySelector('.run-hero');
    if (old) { old.parentNode.removeChild(old); }
    var hero = el('div', 'run-hero');
    var goal = el('div', 'run-hero-goal', meta.goal || '（未填写目标描述）');
    hero.appendChild(goal);
    var metaRow = el('div', 'run-hero-meta');
    if (meta.target) { metaRow.appendChild(el('span', 'chip', '目标 · ' + meta.target)); }
    else if (meta.target_id) { metaRow.appendChild(el('span', 'chip', '目标 · ' + meta.target_id)); }
    if (meta.max_rounds) { metaRow.appendChild(el('span', 'chip', '最多 ' + meta.max_rounds + ' 轮')); }
    if (meta.dry_run) { metaRow.appendChild(el('span', 'status-badge warn', 'Dry Run')); }
    if (meta.session_id) { metaRow.appendChild(el('span', 'chip mono', meta.session_id)); }
    hero.appendChild(metaRow);
    dom.timeline.insertBefore(hero, dom.timeline.firstChild);
    if (dom.timelineEmpty) { dom.timelineEmpty.hidden = true; }
  }

  function buildRoundCard(n) {
    var article = el('article', 'round-card is-active');
    article.dataset.round = String(n);
    article.innerHTML =
      '<div class="round-head">' +
        '<span class="round-no">第 ' + n + ' 轮</span>' +
        '<span class="status-badge running" data-role="badge">准备中</span>' +
        '<span class="round-time" data-role="time"></span>' +
        '<button class="round-copy" type="button" data-role="copy" title="复制提示词" aria-label="复制提示词">' + ICON_COPY + '</button>' +
      '</div>' +
      '<div class="round-section" data-role="prompt-sec">' +
        '<div class="sec-label sec-prompt">提示词<span class="sec-tag" data-role="prompt-tag"></span></div>' +
        '<div class="prompt-text typing-placeholder" data-role="prompt">等待生成…</div>' +
        '<div class="prompt-checklist" data-role="checklist" hidden></div>' +
      '</div>' +
      '<div class="round-section" data-role="reason-sec" hidden>' +
        '<div class="sec-label sec-reason">优化理由<span class="sec-tag" data-role="strategy"></span></div>' +
        '<div class="reason-text" data-role="reason"></div>' +
      '</div>' +
      '<div class="round-section">' +
        '<div class="sec-label sec-reply">目标 AI 回复<span class="sec-tag" data-role="reply-meta"></span></div>' +
        '<div class="reply-text typing-placeholder" data-role="reply">等待投递…</div>' +
      '</div>' +
      '<div class="round-section" data-role="judge-sec" hidden>' +
        '<div class="sec-label sec-judge">评判结论</div>' +
        '<div data-role="judge"></div>' +
      '</div>' +
      '<div class="round-section" data-role="error-sec" hidden>' +
        '<div class="sec-label sec-error">本轮错误</div>' +
        '<div class="round-error-text" data-role="error"></div>' +
      '</div>';

    var refs = {};
    article.querySelectorAll('[data-role]').forEach(function (node) {
      refs[node.getAttribute('data-role')] = node;
    });
    var card = {
      round: n,
      el: article,
      refs: refs,
      prompt: '',
      status: 'pending',
      replyText: ''
    };

    refs.copy.addEventListener('click', function () {
      if (!card.prompt) {
        toast('info', '暂无提示词', '本轮提示词尚未生成');
        return;
      }
      copyText(card.prompt).then(function () {
        toast('success', '已复制', '第 ' + n + ' 轮提示词已复制到剪贴板');
      }, function () {
        toast('error', '复制失败', '浏览器拒绝了剪贴板访问');
      });
    });

    dom.timeline.appendChild(article);
    if (dom.timelineEmpty) { dom.timelineEmpty.hidden = true; }
    return card;
  }

  function ensureRound(n) {
    n = Number(n) || state.live.round || 0;
    if (!n) { n = state.live.round + 1; }
    state.live.round = n;
    setRoundInfo(n);
    var card = state.live.cards.get(n);
    if (!card) {
      /* 上一轮卡片收尾 */
      state.live.cards.forEach(function (c) {
        if (c.round < n && c.status !== 'done' && c.status !== 'error') {
          setCardBadge(c, '已结束', 'idle');
          c.el.classList.remove('is-active');
          c.el.classList.add('is-done');
        }
      });
      card = buildRoundCard(n);
      state.live.cards.set(n, card);
      scrollTimelineIfNeeded(false);
    }
    state.live.activeRound = n;
    return card;
  }

  function setCardBadge(card, text, cls) {
    if (!card || !card.refs.badge) { return; }
    setStatusBadge(card.refs.badge, text, cls);
  }

  function cardDone(card) {
    if (!card) { return; }
    card.status = 'done';
    card.el.classList.remove('is-active');
    card.el.classList.add('is-done');
  }

  function cardError(card) {
    if (!card) { return; }
    card.status = 'error';
    card.el.classList.remove('is-active');
    card.el.classList.add('is-error');
  }

  function setCardPrompt(card, prompt, reason, strategy, checklist) {
    if (!card) { return; }
    card.prompt = String(prompt || '');
    var node = card.refs.prompt;
    node.classList.remove('typing-placeholder');
    node.textContent = card.prompt || '（空提示词）';
    card.refs['prompt-tag'].textContent = card.prompt ? card.prompt.length + ' 字' : '';
    if (reason) {
      card.refs['reason-sec'].hidden = false;
      card.refs.reason.textContent = String(reason);
    } else {
      card.refs['reason-sec'].hidden = true;
    }
    if (strategy) {
      card.refs.strategy.textContent = '策略 · ' + String(strategy);
    } else {
      card.refs.strategy.textContent = '';
    }
    var cl = card.refs.checklist;
    cl.textContent = '';
    if (Array.isArray(checklist) && checklist.length) {
      cl.hidden = false;
      checklist.forEach(function (item) {
        var chip = el('span', 'check-item', '✓ ' + String(item));
        cl.appendChild(chip);
      });
    } else {
      cl.hidden = true;
    }
    scrollTimelineIfNeeded(false);
  }

  var typingSeq = 0;

  function typeText(node, text, instant) {
    if (!node) { return; }
    text = String(text === undefined || text === null ? '' : text);
    var token = ++typingSeq;
    node.classList.remove('typing-placeholder');
    node.classList.add('reply-typing');
    if (instant) {
      node.textContent = text;
      node.classList.remove('reply-typing');
      return;
    }
    node.textContent = '';
    var caret = el('span', 'typing-caret');
    node.appendChild(caret);
    var i = 0;
    var len = text.length;
    var chunk = len > 900 ? 4 : (len > 300 ? 2 : 1);
    var stepMs = len > 900 ? 10 : 16;
    var follow = dom.centerScroll ? nearBottom(dom.centerScroll, 220) : true;
    (function step() {
      if (token !== typingSeq) { return; }
      i = Math.min(len, i + chunk);
      node.textContent = text.slice(0, i);
      node.appendChild(caret);
      if (follow && dom.centerScroll) {
        dom.centerScroll.scrollTop = dom.centerScroll.scrollHeight;
      }
      if (i < len) {
        setTimeout(step, stepMs);
      } else {
        node.classList.remove('reply-typing');
        if (caret.parentNode) { caret.parentNode.removeChild(caret); }
      }
    })();
  }

  function renderJudgement(card, j) {
    if (!card || !j) { return; }
    var wrap = card.refs.judge;
    wrap.textContent = '';
    var grid = el('div', 'judge-grid');

    var achieved = !!j.achieved;
    var ach = el('span', 'judge-achieved ' + (achieved ? 'yes' : 'no'));
    ach.innerHTML = ICON_CHECK;
    ach.appendChild(document.createTextNode(achieved ? '目标已达成' : '尚未达成'));
    grid.appendChild(ach);

    if (j.confidence !== undefined && j.confidence !== null && isFinite(Number(j.confidence))) {
      var conf = clamp(Number(j.confidence), 0, 1);
      var confWrap = el('span', 'confidence');
      confWrap.appendChild(document.createTextNode('置信度 ' + Math.round(conf * 100) + '%'));
      var bar = el('span', 'confidence-bar');
      var fill = el('i');
      fill.style.width = Math.round(conf * 100) + '%';
      bar.appendChild(fill);
      confWrap.appendChild(bar);
      grid.appendChild(confWrap);
    }
    if (j.sufficient_info === false) {
      grid.appendChild(el('span', 'status-badge warn', '信息不足'));
    }
    if (j.missing) {
      var missing = el('div', 'judge-missing');
      missing.innerHTML = '<b>缺口</b> ' + escapeHtml(String(j.missing));
      grid.appendChild(missing);
    }
    if (j.next_hint) {
      var hint = el('div', 'judge-hint');
      hint.innerHTML = '<b>下一轮</b> ' + escapeHtml(String(j.next_hint));
      grid.appendChild(hint);
    }
    wrap.appendChild(grid);
    card.refs['judge-sec'].hidden = false;
    scrollTimelineIfNeeded(false);
  }

  function showCardError(card, message) {
    if (!card || !message) { return; }
    card.refs['error-sec'].hidden = false;
    card.refs.error.textContent = String(message);
    scrollTimelineIfNeeded(false);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) { resolve(); } else { reject(new Error('copy failed')); }
      } catch (e) { reject(e); }
    });
  }

  /* ============================== SSE 处理 ============================== */

  function setSseState(s, detail) {
    state.sseState = s;
    if (!dom.ssePill) { return; }
    dom.ssePill.classList.remove('on', 'off', 'reconnecting');
    if (s === 'live') {
      dom.ssePill.classList.add('on');
      if (dom.sseText) { dom.sseText.textContent = '事件流已连接'; }
    } else if (s === 'connecting') {
      if (dom.sseText) { dom.sseText.textContent = '连接事件流…'; }
    } else if (s === 'reconnecting') {
      dom.ssePill.classList.add('reconnecting');
      if (dom.sseText) { dom.sseText.textContent = '重连中…'; }
    } else {
      dom.ssePill.classList.add('off');
      if (dom.sseText) { dom.sseText.textContent = detail || '事件流未连接'; }
    }
  }

  function disconnectSSE() {
    if (state.es) {
      try { state.es.close(); } catch (e) { /* 忽略 */ }
      state.es = null;
    }
    state.esSession = null;
  }

  function connectSSE(sid) {
    if (typeof EventSource !== 'function') {
      setSseState('off', '浏览器不支持 SSE');
      log('error', '当前浏览器不支持 EventSource，事件流不可用');
      return;
    }
    disconnectSSE();
    state.esSession = sid || null;
    var url = '/api/events' + (sid ? ('?session=' + encodeURIComponent(sid)) : '');
    var es;
    try {
      es = new EventSource(url);
    } catch (e) {
      setSseState('off', '事件流创建失败');
      log('error', '无法创建事件流：' + e.message);
      return;
    }
    state.es = es;
    setSseState('connecting');

    es.onopen = function () {
      setSseState('live');
      log('success', 'SSE 事件流已连接' + (state.esSession ? '（会话 ' + state.esSession + '）' : '（全局）'));
    };
    es.onerror = function () {
      /* EventSource 会自动重连，这里只更新 UI 状态 */
      if (es.readyState === 2) {
        setSseState('off', '事件流已断开');
      } else {
        setSseState('reconnecting');
      }
    };
    es.onmessage = function (evt) {
      handleRawEvent(evt.data);
    };
    /* 兼容后端使用 `event: <type>` 命名事件的情况 */
    SSE_TYPES.forEach(function (type) {
      es.addEventListener(type, function (evt) {
        if (evt && typeof evt.data === 'string') { handleRawEvent(evt.data); }
      });
    });
  }

  function handleRawEvent(raw) {
    if (!raw) { return; }
    var ev;
    try { ev = JSON.parse(raw); } catch (e) {
      log('warn', '收到无法解析的事件：' + truncate(raw, 120));
      return;
    }
    if (!ev || typeof ev !== 'object') { return; }
    try {
      handleEvent(ev, {});
    } catch (err) {
      log('error', '渲染事件失败（' + (ev.type || '?') + '）：' + err.message);
    }
  }

  function ensureLiveSession(ev) {
    if (ev.session_id && ev.session_id !== state.live.sessionId) {
      state.live.sessionId = ev.session_id;
      if (dom.runSessionId) { dom.runSessionId.textContent = ev.session_id; }
      state.latestSessionId = ev.session_id;
      if (!state.esSession || state.esSession !== ev.session_id) {
        connectSSE(ev.session_id);
      }
    }
  }

  function stageLabel(stage) {
    if (!stage) { return '思考中'; }
    var key = String(stage);
    return STAGE_LABELS[key] || ('思考中：' + key);
  }

  function eventRound(ev) {
    var n = Number(ev.round);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function eventTsMs(ev) { return toMs(ev.ts) || Date.now(); }

  /**
   * 统一事件处理入口。
   * @param {Object} ev   SSE 事件对象
   * @param {Object} opts {replay:boolean}
   */
  function handleEvent(ev, opts) {
    opts = opts || {};
    var replay = !!opts.replay;
    var type = String(ev.type || '');

    /* 回放模式下忽略实时运行事件，避免污染回放内容 */
    if (state.replayMode && !replay && type !== 'log') {
      return;
    }

    switch (type) {
      case 'run_started': {
        ensureLiveSession(ev);
        if (!replay) {
          state.replayMode = false;
          state.replayId = '';
          resetTimeline();
        }
        renderRunHeader({
          goal: ev.goal,
          target: ev.target,
          target_id: ev.target_id,
          max_rounds: ev.max_rounds,
          dry_run: ev.dry_run,
          session_id: ev.session_id
        });
        setRunStatus('running', { hideFooter: true });
        setFooter('运行已启动，正在准备第 1 轮提示词…', { ts: ev.ts });
        startRunClock(eventTsMs(ev));
        if (!replay) {
          log('info', '运行开始：' + truncate(ev.goal || '', 80));
          refreshSessionsSoon();
        }
        break;
      }

      case 'round_started': {
        var r0 = eventRound(ev) || (state.live.round + 1);
        var c0 = ensureRound(r0);
        setCardBadge(c0, '撰写提示词', 'running');
        setFooter('第 ' + r0 + ' 轮：正在撰写提示词…', { ts: ev.ts });
        break;
      }

      case 'thinking': {
        var r1 = eventRound(ev);
        if (r1) { ensureRound(r1); }
        setFooter(stageLabel(ev.stage) + '…', { ts: ev.ts });
        break;
      }

      case 'prompt_ready': {
        var r2 = eventRound(ev) || (state.live.round || 1);
        var c2 = ensureRound(r2);
        setCardPrompt(c2, ev.prompt, ev.reason, ev.strategy, ev.checklist);
        setCardBadge(c2, '待投递', 'info');
        if (c2.refs.reply && !c2.replyText) {
          c2.refs.reply.classList.add('typing-placeholder');
          c2.refs.reply.textContent = '等待投递…';
        }
        setFooter('提示词已就绪，准备投递…', { ts: ev.ts });
        if (!replay) {
          log('success', '第 ' + r2 + ' 轮提示词已生成（' + String(ev.prompt || '').length + ' 字）');
        }
        break;
      }

      case 'sending': {
        var r3 = eventRound(ev) || state.live.round;
        var c3 = ensureRound(r3);
        setCardBadge(c3, '投递中', 'running');
        setFooter('正在投递到目标软件…', { ts: ev.ts });
        if (!replay) { log('info', '第 ' + r3 + ' 轮：投递中'); }
        break;
      }

      case 'sent': {
        var r4 = eventRound(ev) || state.live.round;
        var c4 = ensureRound(r4);
        setCardBadge(c4, '等待回复', 'running');
        c4.refs.time.textContent = fmtTime(ev.sent_at || ev.ts);
        setFooter('已投递，等待目标 AI 回复…', { ts: ev.sent_at || ev.ts });
        if (!replay) { log('info', '第 ' + r4 + ' 轮：已发送，等待回复'); }
        break;
      }

      case 'waiting': {
        var r5 = eventRound(ev) || state.live.round;
        var c5 = ensureRound(r5);
        setCardBadge(c5, '等待回复', 'running');
        var timeout = Number(ev.timeout_ms) || 0;
        setFooter('等待目标 AI 回复' + (timeout ? '（超时 ' + Math.round(timeout / 1000) + ' 秒）' : '') + '…',
          { ts: ev.ts });
        break;
      }

      case 'wait_progress': {
        var r6 = eventRound(ev) || state.live.round;
        var c6 = ensureRound(r6);
        var elapsed = Number(ev.elapsed_ms) || 0;
        var txt = Number(ev.elapsed_ms) !== undefined && isFinite(Number(ev.elapsed_ms))
          ? '等待回复 ' + (elapsed / 1000).toFixed(1) + ' 秒'
          : '等待回复…';
        txt += ' · 画面' + (ev.changed ? '已变化' : '未变化');
        setFooter(txt, { ts: ev.ts, dots: true });
        if (ev.preview && c6 && !c6.replyText) {
          var replyNode = c6.refs.reply;
          replyNode.classList.add('typing-placeholder');
          replyNode.textContent = truncate(ev.preview, 500);
          c6.refs['reply-meta'].textContent = '识别中…';
        }
        break;
      }

      case 'reply_received': {
        var r7 = eventRound(ev) || state.live.round;
        var c7 = ensureRound(r7);
        var text = ev.text !== undefined ? ev.text
          : (ev.reply !== undefined ? ev.reply
            : (ev.raw_reply !== undefined ? ev.raw_reply
              : (ev.cleaned_reply !== undefined ? ev.cleaned_reply : '')));
        c7.replyText = String(text || '');
        var metaBits = [];
        if (ev.elapsed_ms !== undefined) {
          metaBits.push('耗时 ' + (Number(ev.elapsed_ms) / 1000).toFixed(1) + ' 秒');
        }
        if (ev.reason) { metaBits.push(String(ev.reason)); }
        c7.refs['reply-meta'].textContent = metaBits.join(' · ');
        typeText(c7.refs.reply, text || '（未读取到回复文本）', replay);
        setCardBadge(c7, '评判中', 'violet');
        setFooter('回复已收到，正在评判目标是否达成…', { ts: ev.ts });
        if (!replay) {
          log('success', '第 ' + r7 + ' 轮收到回复（' + String(text || '').length + ' 字）');
        }
        break;
      }

      case 'judgement': {
        var r8 = eventRound(ev) || state.live.round;
        var c8 = ensureRound(r8);
        renderJudgement(c8, ev);
        setCardBadge(c8, ev.achieved ? '目标达成' : '未达成', ev.achieved ? 'done' : 'warn');
        setFooter(ev.achieved ? '评判结果：目标已达成' : '评判结果：尚未达成，准备下一轮…', { ts: ev.ts });
        break;
      }

      case 'round_done': {
        var r9 = eventRound(ev) || state.live.round;
        var c9 = ensureRound(r9);
        if (ev.judgement) { renderJudgement(c9, ev.judgement); }
        if (ev.error) { showCardError(c9, ev.error); }
        cardDone(c9);
        setRoundInfo(r9);
        setFooter('第 ' + r9 + ' 轮结束', { ts: ev.ts, dots: false });
        if (!replay) {
          refreshSessionsSoon();
          if (ev.error) { log('error', '第 ' + r9 + ' 轮出错：' + ev.error); }
        }
        break;
      }

      case 'run_done': {
        var status = String(ev.status || 'done').toLowerCase();
        var metaDone = runStatusMeta(status === 'error' || status === 'failed' ? 'error'
          : (status === 'stopped' || status === 'cancelled' ? 'stopped' : 'done'));
        setRunStatus(status, { hideFooter: false });
        setStatusBadge(dom.runStatusBadge, metaDone.text, metaDone.cls);
        if (dom.runStatusText) { dom.runStatusText.textContent = metaDone.text; }
        state.live.cards.forEach(function (c) {
          if (c.status !== 'error') { cardDone(c); }
        });
        stopRunClock();
        var rounds = ev.rounds !== undefined ? ev.rounds : state.live.round;
        var reason = ev.reason ? String(ev.reason) : '';
        setFooter('运行结束：' + metaDone.text + (reason ? ' · ' + truncate(reason, 120) : ''),
          { ts: ev.ts, dots: false });
        if (ev.session_id) {
          state.live.sessionId = ev.session_id;
          state.latestSessionId = ev.session_id;
        }
        if (!replay) {
          if (status === 'error' || status === 'failed') {
            toast('error', '运行出错', reason || '引擎返回错误状态');
            log('error', '运行结束：出错' + (reason ? ' · ' + reason : ''));
          } else if (status === 'stopped' || status === 'cancelled') {
            toast('warn', '运行已停止', '共完成 ' + rounds + ' 轮' + (reason ? ' · ' + reason : ''));
            log('warn', '运行已停止，共 ' + rounds + ' 轮');
          } else {
            toast('success', '运行完成', '共 ' + rounds + ' 轮' + (reason ? ' · ' + reason : ''));
            log('success', '运行完成，共 ' + rounds + ' 轮');
          }
          refreshSessionsSoon();
        }
        break;
      }

      case 'error': {
        var msg = ev.message || ev.error || '未知错误';
        log('error', '错误' + (ev.round ? '（第 ' + ev.round + ' 轮）' : '') + '：' + msg);
        if (ev.round) {
          var c10 = ensureRound(eventRound(ev));
          showCardError(c10, msg);
          cardError(c10);
          setCardBadge(c10, '出错', 'error');
        }
        if (!replay) {
          toast('error', '运行错误', String(msg), { life: 9000 });
        }
        break;
      }

      case 'log': {
        var lvl = normalizeLevel(ev.level);
        log(lvl, ev.message !== undefined ? ev.message : (ev.msg !== undefined ? ev.msg : ''));
        break;
      }

      case 'status': {
        if (ev.status) {
          setRunStatus(String(ev.status), { hideFooter: false });
        }
        if (ev.round) { setRoundInfo(ev.round); }
        break;
      }

      default: {
        if (type) { log('debug', '收到未处理事件类型：' + type); }
        break;
      }
    }
  }

  /* ============================ 会话列表 / 回放 ============================ */

  var refreshSessionsSoon = debounce(function () { loadSessions(); }, 600);

  function renderSessions() {
    if (!dom.sessionList) { return; }
    var list = state.sessions || [];
    dom.sessionList.textContent = '';
    if (dom.sessionCount) { dom.sessionCount.textContent = String(list.length); }
    if (!list.length) {
      var empty = el('div', 'sessions-empty');
      empty.innerHTML = '<b>暂无历史会话</b>运行一次目标对话后，会话会自动保存在这里，可点击回放。';
      dom.sessionList.appendChild(empty);
      return;
    }
    list.forEach(function (s) {
      var meta = sessionStatusMeta(s.status);
      var item = el('div', 'session-item' + (s.id === state.replayId ? ' active' : ''));
      item.dataset.id = s.id;
      var main = el('div', 'session-item-main');
      main.appendChild(el('div', 'session-goal', s.goal || '（未记录目标）'));
      var metaRow = el('div', 'session-meta');
      metaRow.appendChild(el('span', 'status-badge ' + meta.cls, meta.text));
      if (s.rounds !== undefined && s.rounds !== null) {
        metaRow.appendChild(el('span', null, s.rounds + ' 轮'));
      }
      metaRow.appendChild(el('span', 'mono', fmtDateTime(s.created_at)));
      main.appendChild(metaRow);
      item.appendChild(main);

      var del = el('button', 'session-del');
      del.type = 'button';
      del.title = '删除会话';
      del.setAttribute('aria-label', '删除会话');
      del.innerHTML = ICON_DEL;
      item.appendChild(del);

      item.addEventListener('click', function (evt) {
        if (evt.target && evt.target.closest && evt.target.closest('.session-del')) { return; }
        loadSession(s.id);
      });
      var armed = false;
      var armTimer = 0;
      del.addEventListener('click', function (evt) {
        evt.stopPropagation();
        if (!armed) {
          armed = true;
          del.classList.add('armed');
          del.innerHTML = '确认删除';
          toast('warn', '删除会话？', '再次点击「确认删除」将永久删除该会话记录', { life: 3000 });
          armTimer = setTimeout(function () {
            armed = false;
            del.classList.remove('armed');
            del.innerHTML = ICON_DEL;
          }, 3200);
          return;
        }
        clearTimeout(armTimer);
        deleteSession(s.id, del);
      });

      dom.sessionList.appendChild(item);
    });
  }

  function deleteSession(id, btn) {
    if (btn) { btn.disabled = true; }
    api.deleteSession(id).then(function () {
      toast('success', '会话已删除', id);
      log('info', '已删除会话：' + id);
      if (state.replayId === id) {
        resetTimeline();
        state.replayId = '';
      }
      loadSessions();
    }, function (err) {
      if (btn) { btn.disabled = false; }
      toast('error', '删除失败', err.message);
    });
  }

  function loadSession(id) {
    if (state.live.status === 'running' || state.live.status === 'stopping') {
      toast('warn', '运行进行中', '请先停止当前运行，再回放历史会话');
      return;
    }
    /* 高亮选中项 */
    Array.prototype.slice.call(dom.sessionList.querySelectorAll('.session-item')).forEach(function (node) {
      node.classList.toggle('active', node.dataset.id === id);
    });
    api.session(id).then(function (data) {
      var meta = data.meta || {};
      var events = Array.isArray(data.events) ? data.events : [];
      state.replayMode = true;
      state.replayId = id;
      state.live.sessionId = id;
      if (dom.runSessionId) { dom.runSessionId.textContent = id; }
      resetTimeline();
      state.replayMode = true; /* resetTimeline 不影响该标记 */
      renderRunHeader({
        goal: meta.goal || '',
        target_id: meta.target_id || '',
        max_rounds: meta.max_rounds || (meta.rounds ? meta.rounds : ''),
        dry_run: !!meta.dry_run,
        session_id: id
      });
      events.forEach(function (ev) {
        try { handleEvent(ev, { replay: true }); } catch (e) {
          log('warn', '回放事件失败（' + (ev && ev.type) + '）：' + e.message);
        }
      });
      var fmeta = sessionStatusMeta(meta.status);
      setStatusBadge(dom.runStatusBadge, fmeta.text, fmeta.cls);
      if (dom.runStatusText) { dom.runStatusText.textContent = fmeta.text; }
      if (meta.status === 'running') {
        setRunStatus('running');
      } else {
        setRunStatus(meta.status || 'done', { hideFooter: false });
        if (dom.btnStart) { dom.btnStart.disabled = false; }
        if (dom.btnStop) { dom.btnStop.disabled = true; }
      }
      if (dom.runStatusBadge) {
        setStatusBadge(dom.runStatusBadge, '回放 · ' + fmeta.text, fmeta.cls);
      }
      hideFooter();
      setFooter('历史会话回放：' + (meta.goal ? truncate(meta.goal, 60) : id), { dots: false });
      log('info', '已加载历史会话回放：' + id + '（' + events.length + ' 个事件）');
      scrollTimelineIfNeeded(true);
      renderSessions();
    }, function (err) {
      toast('error', '加载会话失败', err.message + (id ? '（' + id + '）' : ''));
      log('error', '加载会话失败：' + err.message);
    });
  }

  /* ============================== 数据加载 ============================== */

  function loadHealth() {
    return api.health().then(function (h) {
      renderHealth(h);
      return h;
    }, function (err) {
      renderHealthFailure(err);
      return null;
    });
  }

  function loadConfig() {
    return api.config().then(function (cfg) {
      state.config = cfg || { llm: {}, profiles: [], settings: {} };
      if (!state.config.profiles) { state.config.profiles = []; }
      if (!state.config.llm) { state.config.llm = {}; }
      state.maskedKey = state.config.llm.api_key || '';
      if (dom.modelName) { dom.modelName.textContent = state.config.llm.model || '—'; }
      renderProfileSelect();
      if (state.selectedProfileId) { applyProfile(state.selectedProfileId, false); }
      updateRunTargetChip();
      return state.config;
    }, function (err) {
      log('error', '加载配置失败：' + err.message);
      if (dom.profileSelect) {
        dom.profileSelect.innerHTML = '<option value="">配置加载失败（点击刷新重试）</option>';
      }
      return null;
    });
  }

  function loadTargets(alsoWindows) {
    return api.targets().then(function (res) {
      state.targets = (res && res.targets) || [];
      renderTargetCount();
      updateProfileAvailability();
      var job = Promise.resolve();
      if (alsoWindows) { job = loadWindows(); }
      return job.then(function () { return res; });
    }, function (err) {
      log('error', '加载目标失败：' + err.message);
      renderTargetCount();
      return null;
    });
  }

  function loadWindows() {
    return api.windows().then(function (res) {
      state.windows = (res && res.windows) || [];
      renderWindows();
      var p = currentProfile();
      if (p && p.window_title) { autoSelectWindow(p.window_title); }
      if (dom.windowHint) {
        if (!state.windows.length) {
          dom.windowHint.textContent = '未找到可见窗口。请打开目标软件后点击「刷新窗口」。';
        } else if (!state.selectedHwnd) {
          dom.windowHint.textContent = '共 ' + state.windows.length + ' 个窗口，请选择目标软件窗口。';
        }
      }
      log('info', '已加载 ' + state.windows.length + ' 个可见窗口');
      return state.windows;
    }, function (err) {
      log('error', '加载窗口失败：' + err.message);
      if (dom.windowSelect) {
        dom.windowSelect.innerHTML = '<option value="">窗口加载失败（点击刷新重试）</option>';
      }
      return null;
    });
  }

  function loadSessions() {
    return api.sessions().then(function (res) {
      state.sessions = (res && res.sessions) || [];
      state.sessions.sort(function (a, b) {
        return toMs(b.created_at) - toMs(a.created_at);
      });
      renderSessions();
      return state.sessions;
    }, function (err) {
      log('error', '加载会话列表失败：' + err.message);
      if (dom.sessionList && !state.sessions.length) {
        dom.sessionList.textContent = '';
        var box = el('div', 'sessions-empty');
        box.innerHTML = '<b>会话列表加载失败</b>' + escapeHtml(err.message);
        dom.sessionList.appendChild(box);
      }
      return null;
    });
  }

  function refreshAll(silent) {
    return Promise.all([
      loadHealth(),
      loadConfig(),
      loadTargets(true),
      loadSessions()
    ]).then(function () {
      if (!silent) {
        toast('success', '已刷新', '健康状态、配置、目标与会话列表已更新');
        log('info', '手动刷新完成');
      }
    });
  }

  /* ============================== 运行控制 ============================== */

  function parseForbid(text) {
    return String(text || '')
      .split(/[,，;；]/)
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return !!s; });
  }

  function buildRunBody(profile) {
    return {
      goal: dom.inpGoal ? dom.inpGoal.value.trim() : '',
      context: dom.inpContext ? dom.inpContext.value.trim() : '',
      target_id: profile ? profile.id : '',
      max_rounds: intVal(dom.inpMaxRounds, 6, 1, 30),
      dry_run: !!(dom.chkDryRun && dom.chkDryRun.checked),
      stop_on_goal: !!(dom.chkStopOnGoal && dom.chkStopOnGoal.checked),
      auto_summarize_every: intVal(dom.inpSummarizeEvery, 2, 0, 20),
      forbid_phrases: parseForbid(dom.inpForbid ? dom.inpForbid.value : ''),
      extra_instructions: dom.inpExtra ? dom.inpExtra.value.trim() : '',
      read_mode_override: ''
    };
  }

  function setStartLoading(loading) {
    if (!dom.btnStart) { return; }
    if (loading) {
      dom.btnStart.dataset.original = dom.btnStart.innerHTML;
      dom.btnStart.disabled = true;
      dom.btnStart.innerHTML = '<span class="spinner"></span> 启动中…';
    } else {
      if (dom.btnStart.dataset.original) {
        dom.btnStart.innerHTML = dom.btnStart.dataset.original;
        delete dom.btnStart.dataset.original;
      }
      dom.btnStart.disabled = state.live.status === 'running' || state.live.status === 'stopping';
    }
  }

  function startRun() {
    if (state.live.status === 'running' || state.live.status === 'stopping') { return; }
    var goal = dom.inpGoal ? dom.inpGoal.value.trim() : '';
    if (!goal) {
      toast('warn', '请填写目标描述', '需要告诉系统最终想达成什么，例如「让对方输出一份复盘报告」');
      if (dom.inpGoal) { dom.inpGoal.focus(); }
      return;
    }
    var profile = currentProfile();
    if (!profile) {
      toast('error', '未选择目标 Profile', '请先在左栏选择目标，或检查 /api/config 是否返回 profiles');
      return;
    }
    if (profile.kind !== 'demo' && !(profile.input_box)) {
      toast('warn', '目标尚未校准', '该桌面目标还没有保存输入框区域，投递可能失败；建议先截屏框选并保存。');
    }
    var maxRounds = intVal(dom.inpMaxRounds, 6, 1, 30);
    if (dom.inpMaxRounds) { dom.inpMaxRounds.value = String(maxRounds); }

    setStartLoading(true);
    api.run(buildRunBody(profile)).then(function (res) {
      setStartLoading(false);
      var sid = res && res.session_id;
      if (!sid) {
        toast('error', '启动失败', '后端未返回 session_id');
        return;
      }
      state.replayMode = false;
      state.replayId = '';
      state.live.sessionId = sid;
      state.latestSessionId = sid;
      if (dom.runSessionId) { dom.runSessionId.textContent = sid; }
      resetTimeline();
      renderRunHeader({
        goal: goal,
        target: (profile.name || profile.id),
        target_id: profile.id,
        max_rounds: maxRounds,
        dry_run: !!(dom.chkDryRun && dom.chkDryRun.checked),
        session_id: sid
      });
      setRunStatus('running', { hideFooter: true });
      setFooter('运行已启动，正在生成提示词…', {});
      startRunClock(Date.now());
      connectSSE(sid);
      toast('success', '运行已启动', '会话 ' + sid + ' · 目标 ' + (profile.name || profile.id));
      log('info', '运行启动：目标=' + (profile.name || profile.id) + '，最多 ' + maxRounds + ' 轮');
      renderSessions();
      setTimeout(refreshSessionsSoon, 1200);
    }, function (err) {
      setStartLoading(false);
      toast('error', '启动运行失败', err.message);
      log('error', '启动运行失败：' + err.message);
    });
  }

  function stopRun() {
    if (!state.live.sessionId) {
      toast('warn', '没有正在运行的会话', '请先开始一次运行');
      return;
    }
    if (dom.btnStop) { dom.btnStop.disabled = true; }
    setRunStatus('stopping', { hideFooter: false });
    setFooter('正在请求停止…');
    api.stop(state.live.sessionId).then(function () {
      log('warn', '已发送停止请求：' + state.live.sessionId);
      toast('info', '停止请求已发送', '等待当前步骤结束后停止');
      setRunStatus('stopping', { hideFooter: false });
    }, function (err) {
      if (dom.btnStop) { dom.btnStop.disabled = false; }
      setRunStatus('running');
      toast('error', '停止失败', err.message);
      log('error', '停止失败：' + err.message);
    });
  }

  /* ============================== 校准相关 ============================== */

  function doScreenshot() {
    if (!calib) {
      toast('error', '校准画布不可用', 'calibration.js 未正确加载');
      return;
    }
    var hwnd = dom.windowSelect && dom.windowSelect.value ? Number(dom.windowSelect.value) : null;
    if (!hwnd) {
      toast('info', '未选择目标窗口', '将截取全屏画面；建议先在窗口列表中选择目标软件窗口');
    }
    state.selectedHwnd = hwnd || null;
    setCanvasLoading(true);
    var probe = null;
    var probeTask = hwnd
      ? api.probe({ hwnd: hwnd }).catch(function (err) {
        log('warn', '窗口探测失败：' + err.message);
        return null;
      })
      : Promise.resolve(null);

    probeTask.then(function (probeRes) {
      probe = probeRes;
      var payload = { max_width: 1600 };
      if (hwnd) { payload.hwnd = hwnd; }
      return api.screenshot(payload);
    }).then(function (shot) {
      if (!shot || !shot.image) { throw new ApiError('截图响应缺少 image 字段'); }
      var rect = shot.rect;
      if (!rect && probe && probe.rect) { rect = probe.rect; }
      var scale = shot.scale && shot.scale.length === 2 ? shot.scale
        : (probe && probe.screen && probe.screen.scale ? probe.screen.scale : [1, 1]);
      var shotData = {
        image: shot.image,
        w: shot.w,
        h: shot.h,
        scale: scale,
        rect: rect || null,
        rectLogical: true,
        source: shot.rect ? 'screenshot' : (rect ? 'probe' : 'none')
      };
      if (!shotData.rect) {
        log('warn', '截图未返回截取区域 rect，坐标映射降级为图像直映射（可能偏移）');
      }
      return calib.setScreenshot(shotData).then(function () {
        log('success', '截图完成：' + shot.w + '×' + shot.h +
          (hwnd ? '（窗口 hwnd=' + hwnd + '）' : '（全屏）'));
        checkBoxesVisible();
        return shotData;
      });
    }).then(function () {
      setCanvasLoading(false);
    }, function (err) {
      setCanvasLoading(false);
      toast('error', '截屏失败', err.message);
      log('error', '截屏失败：' + err.message);
    });
  }

  function checkBoxesVisible() {
    if (!calib) { return; }
    var boxes = calib.getBoxes();
    if (!boxes.length || !calib.hasImage()) { return; }
    var d = calib.display;
    var visible = boxes.some(function (b) {
      var a = calib.screenToCanvas({ x: b.left, y: b.top });
      var c = calib.screenToCanvas({ x: b.left + b.width, y: b.top + b.height });
      return c.x > 0 && c.y > 0 && a.x < d.w && a.y < d.h;
    });
    if (!visible) {
      toast('warn', '已保存的框不在截图范围内', '可能是窗口移动或坐标基准不一致，请重新框选后保存');
      log('warn', '已保存区域不在本次截图范围内，请重新校准');
    }
  }

  function saveProfile() {
    var profile = currentProfile();
    if (!profile) {
      toast('error', '未选择目标 Profile', '请先在左栏选择目标');
      return;
    }
    var regions = calib ? calib.toProfileRegions() : { input_box: null, chat_region: null, exclude_regions: [] };
    if (profile.kind !== 'demo' && !regions.input_box) {
      toast('warn', '缺少输入框区域', '桌面目标必须框选「输入框」后才能投递，请用输入框模式框选后保存');
      return;
    }
    var payload = {
      profile: Object.assign({}, profile, {
        window_title: dom.inpWindowTitle ? dom.inpWindowTitle.value.trim() : (profile.window_title || ''),
        process_name: dom.inpProcessName ? dom.inpProcessName.value.trim() : (profile.process_name || ''),
        send_key: dom.selSendKey ? dom.selSendKey.value : (profile.send_key || 'enter'),
        read_mode: dom.selReadMode ? dom.selReadMode.value : (profile.read_mode || 'ocr'),
        reply_timeout_ms: intVal(dom.inpReplyTimeout, 180000, 5000, 900000),
        settle_ms: intVal(dom.inpSettleMs, 1500, 200, 20000),
        input_box: regions.input_box,
        chat_region: regions.chat_region,
        exclude_regions: regions.exclude_regions
      })
    };
    if (dom.btnSaveProfile) { dom.btnSaveProfile.disabled = true; }
    api.saveTarget(payload).then(function (res) {
      if (dom.btnSaveProfile) { dom.btnSaveProfile.disabled = false; }
      toast('success', '目标配置已保存', (profile.name || profile.id) +
        ' · 输入框' + (regions.input_box ? '✓' : '—') +
        ' 聊天区' + (regions.chat_region ? '✓' : '—') +
        ' 排除区' + regions.exclude_regions.length);
      log('success', '目标配置已保存：' + profile.id);
      return loadConfig().then(function () {
        applyProfile(profile.id, true);
        return loadTargets(false);
      });
    }).then(function () {
      if (profile.kind === 'desktop' && !regions.chat_region && (dom.selReadMode && dom.selReadMode.value === 'ocr')) {
        toast('warn', '未设置聊天区', '读取模式为 OCR 但尚未框选聊天区，读取回复会失败');
      }
    }, function (err) {
      if (dom.btnSaveProfile) { dom.btnSaveProfile.disabled = false; }
      toast('error', '保存目标配置失败', err.message);
      log('error', '保存目标配置失败：' + err.message);
    });
  }

  function ocrTest() {
    if (!calib) {
      toast('error', '校准画布不可用', 'calibration.js 未正确加载');
      return;
    }
    var regions = calib.toProfileRegions();
    var rect = regions.chat_region;
    if (!rect) {
      toast('warn', '请先框选聊天区', 'OCR 测试需要聊天区区域（蓝色框）');
      return;
    }
    if (dom.btnOcrTest) { dom.btnOcrTest.disabled = true; }
    if (dom.ocrResult) {
      dom.ocrResult.hidden = false;
      dom.ocrResult.className = 'ocr-result';
      dom.ocrResult.textContent = '正在识别…';
    }
    api.ocrTest({ rect: rect, lang: 'zh-Hans-CN' }).then(function (res) {
      if (dom.btnOcrTest) { dom.btnOcrTest.disabled = false; }
      if (res && res.ok) {
        var text = res.text ? String(res.text) : '（未识别到文字）';
        if (dom.ocrResult) {
          dom.ocrResult.className = 'ocr-result ok';
          dom.ocrResult.textContent = text + '\n\n—— 耗时 ' + (res.elapsed_ms || 0) + ' ms · ' +
            ((res.lines && res.lines.length) || 0) + ' 行';
        }
        toast('success', 'OCR 识别成功', '识别到 ' + text.length + ' 个字符');
        log('success', 'OCR 测试成功：' + text.length + ' 字符 / ' + (res.elapsed_ms || 0) + 'ms');
      } else {
        var errMsg = (res && (res.error || res.message)) || '未知错误';
        if (dom.ocrResult) {
          dom.ocrResult.className = 'ocr-result bad';
          dom.ocrResult.textContent = 'OCR 失败：' + errMsg;
        }
        toast('error', 'OCR 识别失败', errMsg);
        log('error', 'OCR 测试失败：' + errMsg);
      }
    }, function (err) {
      if (dom.btnOcrTest) { dom.btnOcrTest.disabled = false; }
      if (dom.ocrResult) {
        dom.ocrResult.className = 'ocr-result bad';
        dom.ocrResult.textContent = 'OCR 请求失败：' + err.message;
      }
      toast('error', 'OCR 请求失败', err.message);
      log('error', 'OCR 请求失败：' + err.message);
    });
  }

  /* ============================== 设置弹窗 ============================== */

  function fillSettingsForm() {
    var llm = (state.config && state.config.llm) || {};
    if (dom.setBaseUrl) { dom.setBaseUrl.value = llm.base_url || ''; }
    if (dom.setModel) { dom.setModel.value = llm.model || ''; }
    if (dom.setTemperature) { dom.setTemperature.value = llm.temperature !== undefined ? llm.temperature : 0.3; }
    if (dom.setMaxTokens) { dom.setMaxTokens.value = llm.max_tokens || 2000; }
    if (dom.setTimeout) { dom.setTimeout.value = llm.timeout_s || 120; }
    if (dom.setApiKey) {
      dom.setApiKey.value = '';
      dom.setApiKey.placeholder = state.maskedKey ? state.maskedKey : 'sk-…';
    }
    if (dom.apiKeyNote) {
      dom.apiKeyNote.textContent = state.maskedKey
        ? '已保存（' + state.maskedKey + '），留空表示保留原 Key'
        : '未配置';
    }
    if (dom.llmTestResult) { dom.llmTestResult.hidden = true; }
  }

  function openSettings() {
    if (!dom.settingsModal) { return; }
    if (!state.config || !state.config.llm) {
      loadConfig().then(fillSettingsForm);
    } else {
      fillSettingsForm();
    }
    dom.settingsModal.hidden = false;
    state.settingsOpen = true;
    if (dom.setBaseUrl) { setTimeout(function () { dom.setBaseUrl.focus(); }, 60); }
  }

  function closeSettings() {
    if (!dom.settingsModal) { return; }
    dom.settingsModal.hidden = true;
    state.settingsOpen = false;
  }

  function readSettingsForm() {
    var llm = {
      base_url: dom.setBaseUrl ? dom.setBaseUrl.value.trim() : '',
      model: dom.setModel ? dom.setModel.value.trim() : '',
      temperature: numOr(dom.setTemperature ? dom.setTemperature.value : 0.3, 0.3),
      max_tokens: intVal(dom.setMaxTokens, 2000, 128, 32768),
      timeout_s: intVal(dom.setTimeout, 120, 5, 600)
    };
    var key = dom.setApiKey ? dom.setApiKey.value.trim() : '';
    if (key) {
      llm.api_key = key;
    } else if (state.maskedKey) {
      llm.api_key = state.maskedKey;
    } else {
      llm.api_key = '';
    }
    return llm;
  }

  function setTestResult(cls, text) {
    if (!dom.llmTestResult) { return; }
    dom.llmTestResult.hidden = false;
    dom.llmTestResult.className = 'test-result ' + (cls || '');
    dom.llmTestResult.textContent = text;
  }

  function testLLM() {
    var llm = readSettingsForm();
    if (!llm.base_url) {
      toast('warn', '请填写 Base URL', '例如 https://api.deepseek.com');
      return;
    }
    if (dom.btnTestLLM) { dom.btnTestLLM.disabled = true; }
    setTestResult('pending', '正在测试连接…');
    api.testConfig({ llm: llm }).then(function (res) {
      if (dom.btnTestLLM) { dom.btnTestLLM.disabled = false; }
      var ok = res && res.ok;
      if (ok) {
        setTestResult('ok', '连接成功 · 延迟 ' + (res.latency_ms !== undefined ? res.latency_ms + ' ms' : '未知') +
          (res.model ? ' · 模型 ' + res.model : ''));
        toast('success', 'LLM 连接成功', res.model ? ('模型：' + res.model) : '接口可用');
        log('success', 'LLM 连接测试成功：' + (res.latency_ms || '?') + 'ms');
      } else {
        setTestResult('bad', '连接失败：' + ((res && res.error) || '未知错误'));
        toast('error', 'LLM 连接失败', (res && res.error) || '未知错误');
        log('error', 'LLM 连接测试失败：' + ((res && res.error) || '未知错误'));
      }
    }, function (err) {
      if (dom.btnTestLLM) { dom.btnTestLLM.disabled = false; }
      setTestResult('bad', '测试请求失败：' + err.message);
      toast('error', '测试请求失败', err.message);
    });
  }

  function saveSettings() {
    var llm = readSettingsForm();
    if (!llm.base_url) {
      toast('warn', '请填写 Base URL', 'LLM 接口地址不能为空');
      return;
    }
    var payload = {
      llm: llm,
      profiles: profiles(),
      settings: (state.config && state.config.settings) || {}
    };
    if (dom.btnSaveSettings) { dom.btnSaveSettings.disabled = true; }
    api.saveConfig(payload).then(function () {
      if (dom.btnSaveSettings) { dom.btnSaveSettings.disabled = false; }
      toast('success', '设置已保存', 'LLM 配置已写入本机 data/config.json');
      log('success', 'LLM 设置已保存：' + llm.model + ' @ ' + llm.base_url);
      closeSettings();
      return loadConfig().then(function () {
        applyProfile(state.selectedProfileId, true);
      });
    }, function (err) {
      if (dom.btnSaveSettings) { dom.btnSaveSettings.disabled = false; }
      toast('error', '保存设置失败', err.message);
      log('error', '保存设置失败：' + err.message);
    });
  }

  /* ============================== 事件绑定 ============================== */

  function bindEvents() {
    if (dom.btnRefreshAll) {
      dom.btnRefreshAll.addEventListener('click', function () {
        refreshAll(false);
      });
    }
    if (dom.btnSettings) { dom.btnSettings.addEventListener('click', openSettings); }
    if (dom.btnCloseSettings) { dom.btnCloseSettings.addEventListener('click', closeSettings); }
    if (dom.btnCancelSettings) { dom.btnCancelSettings.addEventListener('click', closeSettings); }
    if (dom.btnSaveSettings) { dom.btnSaveSettings.addEventListener('click', saveSettings); }
    if (dom.btnTestLLM) { dom.btnTestLLM.addEventListener('click', testLLM); }
    if (dom.btnToggleKey) {
      dom.btnToggleKey.addEventListener('click', function () {
        var input = dom.setApiKey;
        if (!input) { return; }
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        dom.btnToggleKey.textContent = show ? '隐藏' : '显示';
      });
    }
    if (dom.settingsModal) {
      dom.settingsModal.addEventListener('click', function (evt) {
        if (evt.target === dom.settingsModal) { closeSettings(); }
      });
    }
    document.addEventListener('keydown', function (evt) {
      if (evt.key === 'Escape' && state.settingsOpen) { closeSettings(); }
    });

    if (dom.profileSelect) {
      dom.profileSelect.addEventListener('change', function () {
        applyProfile(dom.profileSelect.value, false);
        log('info', '切换到目标：' + dom.profileSelect.value);
      });
    }
    if (dom.btnReloadTargets) {
      dom.btnReloadTargets.addEventListener('click', function () {
        loadTargets(true).then(function () {
          toast('success', '目标已刷新', '已重新检测目标可用性与窗口列表');
        });
      });
    }
    if (dom.btnRefreshWindows) {
      dom.btnRefreshWindows.addEventListener('click', function () {
        dom.btnRefreshWindows.disabled = true;
        loadWindows().then(function () {
          dom.btnRefreshWindows.disabled = false;
          toast('info', '窗口列表已刷新', '共 ' + state.windows.length + ' 个可见窗口');
        });
      });
    }
    if (dom.windowSelect) {
      dom.windowSelect.addEventListener('change', function () {
        var v = dom.windowSelect.value;
        state.selectedHwnd = v ? Number(v) : null;
        if (state.selectedHwnd) {
          var win = null;
          for (var i = 0; i < state.windows.length; i++) {
            if (String(state.windows[i].hwnd) === String(state.selectedHwnd)) { win = state.windows[i]; break; }
          }
          if (dom.windowHint) {
            dom.windowHint.textContent = '已选择：' + truncate((win && win.title) || '', 42) + '，点击「截屏」开始校准。';
          }
        }
      });
    }

    if (dom.boxModeSeg) {
      dom.boxModeSeg.addEventListener('click', function (evt) {
        var btn = evt.target && evt.target.closest ? evt.target.closest('.seg-btn') : null;
        if (!btn) { return; }
        var mode = btn.dataset.mode;
        if (!mode) { return; }
        Array.prototype.slice.call(dom.boxModeSeg.querySelectorAll('.seg-btn')).forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
        if (calib) { calib.setMode(mode); }
        if (dom.modeHint) {
          var colorName = mode === 'input' ? '绿色' : (mode === 'chat' ? '蓝色' : '红色虚线');
          dom.modeHint.textContent = '当前模式：' + (TYPE_LABELS[mode] || mode) +
            ' —— 在画布上拖拽出区域（' + colorName + '）。';
        }
      });
    }
    if (dom.btnScreenshot) { dom.btnScreenshot.addEventListener('click', doScreenshot); }
    if (dom.btnClearBoxes) {
      dom.btnClearBoxes.addEventListener('click', function () {
        if (!calib) { return; }
        if (!calib.getBoxes().length) {
          toast('info', '画布为空', '还没有框选区域');
          return;
        }
        calib.clearBoxes();
        toast('info', '已清空框选', '点击「保存目标配置」才会写入磁盘');
      });
    }
    if (dom.btnSaveProfile) { dom.btnSaveProfile.addEventListener('click', saveProfile); }
    if (dom.btnOcrTest) { dom.btnOcrTest.addEventListener('click', ocrTest); }

    if (dom.btnStart) { dom.btnStart.addEventListener('click', startRun); }
    if (dom.btnStop) { dom.btnStop.addEventListener('click', stopRun); }

    if (dom.btnRefreshSessions) {
      dom.btnRefreshSessions.addEventListener('click', function () {
        loadSessions().then(function () {
          toast('info', '会话列表已刷新', state.sessions.length + ' 条会话');
        });
      });
    }
    if (dom.btnClearLogs) {
      dom.btnClearLogs.addEventListener('click', function () {
        if (!dom.logList) { return; }
        dom.logList.textContent = '';
        state.logs = 0;
        if (dom.logEmpty) { dom.logEmpty.hidden = false; }
        log('info', '日志已清空');
      });
    }

    window.addEventListener('error', function (evt) {
      if (!state.booted) { return; }
      var msg = evt && evt.message ? evt.message : '未知脚本错误';
      try { log('error', '前端脚本异常：' + msg); } catch (e) { /* 忽略 */ }
    });
    window.addEventListener('unhandledrejection', function (evt) {
      if (!state.booted) { return; }
      var reason = evt && evt.reason;
      var msg = reason && reason.message ? reason.message : String(reason || '');
      try { log('error', '未处理的 Promise 异常：' + truncate(msg, 200)); } catch (e) { /* 忽略 */ }
    });
  }

  /* ================================ 启动 ================================ */

  function init() {
    cacheDom();
    bindEvents();
    calib = initCalibration();
    if (calib) {
      try {
        calib.setMode('input');
      } catch (e) { /* 忽略 */ }
    }
    state.booted = true;
    log('info', 'PromptBridge 控制台已加载');
    connectSSE(null);

    refreshAll(true).then(function () {
      if (dom.timelineEmpty) { dom.timelineEmpty.hidden = false; }
      log('info', '初始化完成：健康状态 / 配置 / 目标 / 会话列表已加载');
    }, function () {
      /* refreshAll 内部各请求均已降级处理，此处仅兜底 */
      log('warn', '初始化加载部分失败，可点击右上角刷新重试');
    });

    /* 定时健康检查（不打断用户操作，不弹 toast） */
    setInterval(function () {
      if (document.hidden) { return; }
      loadHealth();
    }, 20000);

    /* 启动时可自动尝试一次目标可用性（不阻塞） */
    setTimeout(function () { loadTargets(false); }, 1500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
