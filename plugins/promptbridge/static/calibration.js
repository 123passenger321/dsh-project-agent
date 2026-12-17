/* ==========================================================================
 * PromptBridge · 区域校准画布（calibration.js）
 * 零依赖，挂载到 window.Calibration。
 *
 * 坐标模型（与后端契约对齐）：
 *   - /api/screenshot 返回：image(图片像素 w×h)、scale=[物理/逻辑]、rect=截图覆盖区域【屏幕逻辑坐标】
 *   - 画像框（TargetProfile.input_box / chat_region / exclude_regions）保存【屏幕物理像素】
 *   - 因此：图内像素 → 逻辑坐标 → 乘 scale → 物理坐标
 *       logical_x = rect.left + image_x * rect.width  / image_w
 *       physical_x = logical_x * scale[0]
 *   画布显示再按 CSS 缩放比例把图片像素映射到显示像素。
 *   （比例法，与 max_width 下采样无关。）
 * ========================================================================== */
(function (global) {
  'use strict';

  var TYPE_META = {
    input: { label: '输入框', color: '#34d399', dashed: false },
    chat: { label: '聊天区', color: '#60a5fa', dashed: false },
    exclude: { label: '排除区', color: '#f87171', dashed: true }
  };
  var MIN_DRAW_PX = 6;      // 显示像素：小于该尺寸的拖拽视为误触
  var HIT_TOL = 5;          // 命中容差（显示像素）
  var HANDLE_SIZE = 7;      // 选中框四角手柄尺寸（显示像素）
  var DEFAULT_SCALE = [1, 1];

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function num(v, d) { var n = Number(v); return isFinite(n) ? n : d; }
  function rectOf(b) {
    return { left: b.left, top: b.top, width: b.width, height: b.height };
  }
  function normalizeRect(a, b) {
    return {
      left: Math.min(a.x, b.x),
      top: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y)
    };
  }
  function roundRect(ctx, x, y, w, h, r) {
    var rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function Calibration(opts) {
    opts = opts || {};
    this.canvas = opts.canvas;
    this.wrap = opts.wrap;
    this.emptyEl = opts.emptyEl || null;
    this.onChange = opts.onChange || function () {};
    this.onSelect = opts.onSelect || function () {};
    this.onMapping = opts.onMapping || function () {};
    this.coordMode = opts.coordMode === 'logical' ? 'logical' : 'physical';

    this.ctx = this.canvas.getContext('2d');
    this.canvas.tabIndex = 0;
    this.image = null;
    this.imgW = 0;
    this.imgH = 0;
    /* mapping = {rect:{left,top,width,height} 逻辑坐标, scale:[sx,sy], logicalRect:bool} */
    this.mapping = null;
    this.boxes = [];          // 屏幕物理坐标（coordMode=logical 时则是逻辑坐标）
    this.mode = 'input';
    this.selectedId = null;
    this.drag = null;
    this.display = { scale: 1, dpr: 1, w: 0, h: 0 };
    this._seq = 1;
    this._raf = 0;
    this._bound = false;
    this._imageToken = 0;

    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onResize = this.resize.bind(this);

    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('pointercancel', this._onPointerUp);
    this.canvas.addEventListener('keydown', this._onKeyDown);
    this.canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    if (global.ResizeObserver && this.wrap) {
      this._ro = new global.ResizeObserver(function () { this.resize(); }.bind(this));
      this._ro.observe(this.wrap);
    }
    global.addEventListener('resize', this._onResize);
  }

  Calibration.TYPES = TYPE_META;

  /* ------------------------------------------------------------ 基础状态 */

  Calibration.prototype.hasImage = function () { return !!(this.image && this.imgW && this.imgH); };

  Calibration.prototype.setMode = function (mode) {
    if (!TYPE_META[mode]) { return; }
    this.mode = mode;
    this.render();
  };

  Calibration.prototype.isEmpty = function () { return this.boxes.length === 0; };

  Calibration.prototype.getBoxes = function () {
    var out = [];
    for (var i = 0; i < this.boxes.length; i++) {
      var b = this.boxes[i];
      out.push({
        id: b.id, type: b.type,
        left: Math.round(b.left), top: Math.round(b.top),
        width: Math.round(b.width), height: Math.round(b.height)
      });
    }
    return out;
  };

  Calibration.prototype.getSelected = function () {
    return this._find(this.selectedId);
  };

  Calibration.prototype._find = function (id) {
    for (var i = 0; i < this.boxes.length; i++) {
      if (this.boxes[i].id === id) { return this.boxes[i]; }
    }
    return null;
  };

  Calibration.prototype._emitChange = function () {
    this.onChange(this.getBoxes());
    this.render();
  };

  Calibration.prototype._emitSelect = function () {
    this.onSelect(this.getSelected());
    this.render();
  };

  /* ---------------------------------------------------------- 截图/映射 */

  /**
   * 加载截图并建立坐标映射。
   * @param {Object} shot {image:dataURL, w:int, h:int, scale:[sx,sy], rect:{left,top,width,height}, rectLogical:bool}
   * @returns {Promise<void>}
   */
  Calibration.prototype.setScreenshot = function (shot) {
    var self = this;
    shot = shot || {};
    if (!shot.image) {
      return Promise.reject(new Error('截图数据为空'));
    }
    var token = ++this._imageToken;
    var img = new global.Image();
    return new Promise(function (resolve, reject) {
      img.onload = function () {
        if (token !== self._imageToken) { resolve(); return; }
        var w = num(shot.w, img.naturalWidth) || img.naturalWidth;
        var h = num(shot.h, img.naturalHeight) || img.naturalHeight;
        self.image = img;
        self.imgW = w;
        self.imgH = h;

        var scale = (shot.scale && shot.scale.length >= 2)
          ? [num(shot.scale[0], 1) || 1, num(shot.scale[1], 1) || 1]
          : DEFAULT_SCALE.slice();
        var rect = shot.rect || null;
        if (rect && !(num(rect.width, 0) > 0 && num(rect.height, 0) > 0)) { rect = null; }
        if (!rect) {
          /* 缺少截图区域信息时的兜底：用图片像素直当逻辑坐标（不推荐，会提示） */
          rect = { left: 0, top: 0, width: w, height: h };
        }
        var rectLogical = shot.rectLogical !== false; // 默认按契约：rect 为屏幕逻辑坐标
        self.mapping = {
          rect: { left: num(rect.left, 0), top: num(rect.top, 0), width: num(rect.width, w), height: num(rect.height, h) },
          scale: scale,
          rectLogical: rectLogical,
          source: shot.source || 'screenshot'
        };
        self.canvas.hidden = false;
        if (self.emptyEl) { self.emptyEl.hidden = true; }
        if (self.wrap) { self.wrap.classList.add('has-image'); }
        self.resize();
        self._emitMapping();
        resolve();
      };
      img.onerror = function () {
        reject(new Error('截图图片解码失败'));
      };
      img.src = shot.image;
    });
  };

  Calibration.prototype.clearScreenshot = function () {
    this._imageToken++;
    this.image = null;
    this.imgW = 0;
    this.imgH = 0;
    this.mapping = null;
    this.canvas.hidden = true;
    if (this.emptyEl) { this.emptyEl.hidden = false; }
    if (this.wrap) { this.wrap.classList.remove('has-image'); }
    this._emitMapping();
    this.render();
  };

  Calibration.prototype._emitMapping = function () {
    var m = this.mapping;
    if (!m) { this.onMapping(null); return; }
    this.onMapping({
      imgW: this.imgW,
      imgH: this.imgH,
      rect: rectOf(m.rect),
      scale: m.scale.slice(),
      displayScale: this.display.scale
    });
  };

  Calibration.prototype.resize = function () {
    if (!this.hasImage() || !this.wrap) { return; }
    var availW = Math.max(80, this.wrap.clientWidth - 2);
    var availH = Math.min(Math.max(140, global.innerHeight * 0.5), 620);
    var sc = Math.min(availW / this.imgW, availH / this.imgH);
    if (!isFinite(sc) || sc <= 0) { sc = 1; }
    sc = Math.min(sc, 4); // 极小截图不放到离谱
    var dw = Math.max(24, Math.round(this.imgW * sc));
    var dh = Math.max(16, Math.round(this.imgH * sc));
    var dpr = Math.min(global.devicePixelRatio || 1, 2.5);

    this.display = { scale: dw / this.imgW, dpr: dpr, w: dw, h: dh };
    this.canvas.style.width = dw + 'px';
    this.canvas.style.height = dh + 'px';
    this.canvas.width = Math.round(dw * dpr);
    this.canvas.height = Math.round(dh * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._emitMapping();
    this.render();
  };

  /* ------------------------------------------------------------ 坐标换算 */

  /* axis: 0 = x, 1 = y */
  Calibration.prototype._logicalToProfile = function (v, axis) {
    if (this.coordMode === 'logical') { return v; }
    var s = this.mapping ? this.mapping.scale : DEFAULT_SCALE;
    var k = (axis === 1 ? s[1] : s[0]) || 1;
    return v * k;
  };

  Calibration.prototype._profileToLogical = function (v, axis) {
    if (this.coordMode === 'logical') { return v; }
    var s = this.mapping ? this.mapping.scale : DEFAULT_SCALE;
    var k = (axis === 1 ? s[1] : s[0]) || 1;
    return v / k;
  };

  /** 屏幕（画像坐标）→ 画布显示像素 */
  Calibration.prototype.screenToCanvas = function (pt) {
    var m = this.mapping;
    var d = this.display;
    if (!m) { return { x: 0, y: 0 }; }
    var lx = this._profileToLogical(pt.x, 0);
    var ly = this._profileToLogical(pt.y, 1);
    var ix = (lx - m.rect.left) * this.imgW / m.rect.width;
    var iy = (ly - m.rect.top) * this.imgH / m.rect.height;
    return { x: ix * d.scale, y: iy * d.scale };
  };

  /** 画布显示像素 → 屏幕（画像坐标） */
  Calibration.prototype.canvasToScreen = function (pt) {
    var m = this.mapping;
    var d = this.display;
    if (!m) { return { x: 0, y: 0 }; }
    var ix = pt.x / (d.scale || 1);
    var iy = pt.y / (d.scale || 1);
    var lx = m.rect.left + ix * m.rect.width / this.imgW;
    var ly = m.rect.top + iy * m.rect.height / this.imgH;
    return { x: this._logicalToProfile(lx, 0), y: this._logicalToProfile(ly, 1) };
  };

  /** 屏幕坐标边界（用于把框限制在截图范围内） */
  Calibration.prototype._screenBounds = function () {
    if (!this.mapping) { return null; }
    var a = this.canvasToScreen({ x: 0, y: 0 });
    var b = this.canvasToScreen({ x: this.display.w, y: this.display.h });
    return {
      left: Math.min(a.x, b.x), top: Math.min(a.y, b.y),
      right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y)
    };
  };

  /* --------------------------------------------------------------- 渲染 */

  Calibration.prototype.render = function () {
    var self = this;
    if (this._raf) { return; }
    this._raf = global.requestAnimationFrame(function () {
      self._raf = 0;
      self._draw();
    });
  };

  Calibration.prototype._draw = function () {
    var ctx = this.ctx;
    var d = this.display;
    if (!this.hasImage() || !this.mapping) {
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }
    ctx.save();
    ctx.clearRect(0, 0, d.w, d.h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.image, 0, 0, d.w, d.h);

    /* 截图边框 */
    ctx.strokeStyle = 'rgba(96,165,250,.28)';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, d.w - 1, d.h - 1);

    for (var i = 0; i < this.boxes.length; i++) {
      this._drawBox(this.boxes[i], this.boxes[i].id === this.selectedId);
    }

    /* 正在拖拽的新框 */
    if (this.drag && this.drag.kind === 'new') {
      var r = normalizeRect(this.drag.startCanvas, this.drag.curCanvas);
      this._drawPending(r);
    }
    ctx.restore();
  };

  Calibration.prototype._boxToCanvas = function (box) {
    var a = this.screenToCanvas({ x: box.left, y: box.top });
    var b = this.screenToCanvas({ x: box.left + box.width, y: box.top + box.height });
    return {
      x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
      w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y)
    };
  };

  Calibration.prototype._drawBox = function (box, selected) {
    var meta = TYPE_META[box.type] || TYPE_META.input;
    var ctx = this.ctx;
    var r = this._boxToCanvas(box);
    if (r.w < 0.5 || r.h < 0.5) { return; }

    ctx.save();
    ctx.fillStyle = hexA(meta.color, 0.10);
    ctx.strokeStyle = hexA(meta.color, selected ? 1 : 0.92);
    ctx.lineWidth = selected ? 2.2 : 1.6;
    if (meta.dashed) { ctx.setLineDash([6, 4]); }
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(0, r.w - 1), Math.max(0, r.h - 1));
    ctx.setLineDash([]);

    if (selected) {
      ctx.fillStyle = meta.color;
      var hs = HANDLE_SIZE;
      var pts = [
        [r.x, r.y], [r.x + r.w, r.y],
        [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]
      ];
      for (var k = 0; k < pts.length; k++) {
        ctx.fillRect(pts[k][0] - hs / 2, pts[k][1] - hs / 2, hs, hs);
      }
    }

    this._drawLabel(r, meta.label + '  ' + Math.round(box.width) + '×' + Math.round(box.height), meta.color);
    ctx.restore();
  };

  Calibration.prototype._drawLabel = function (r, text, color) {
    var ctx = this.ctx;
    var rx = r.x !== undefined ? r.x : r.left;
    var ry = r.y !== undefined ? r.y : r.top;
    ctx.save();
    ctx.font = '600 10.5px "Segoe UI","Microsoft YaHei",sans-serif';
    var tw = ctx.measureText(text).width;
    var padX = 5, bw = tw + padX * 2, bh = 17;
    var bx = clamp(rx, 2, Math.max(2, this.display.w - bw - 2));
    var by = ry - bh - 3;
    if (by < 2) { by = Math.min(ry + 3, this.display.h - bh - 2); }
    ctx.fillStyle = 'rgba(7,11,18,.86)';
    roundRect(ctx, bx, by, bw, bh, 5);
    ctx.fill();
    ctx.strokeStyle = hexA(color, 0.5);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + padX, by + bh / 2 + 0.5);
    ctx.restore();
  };

  Calibration.prototype._drawPending = function (r) {
    var meta = TYPE_META[this.mode] || TYPE_META.input;
    var ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = hexA(meta.color, 0.12);
    ctx.strokeStyle = meta.color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.fillRect(r.left, r.top, r.width, r.height);
    ctx.strokeRect(r.left + 0.5, r.top + 0.5, r.width, r.height);
    ctx.setLineDash([]);
    var end = this.canvasToScreen({ x: r.left + r.width, y: r.top + r.height });
    var start = this.canvasToScreen({ x: r.left, y: r.top });
    var txt = Math.round(Math.abs(end.x - start.x)) + ' × ' + Math.round(Math.abs(end.y - start.y));
    this._drawLabel(r, meta.label + '  ' + txt, meta.color);
    ctx.restore();
  };

  /* ----------------------------------------------------------- 交互事件 */

  Calibration.prototype._canvasPoint = function (ev) {
    var rect = this.canvas.getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left) * (this.display.w / (rect.width || 1)),
      y: (ev.clientY - rect.top) * (this.display.h / (rect.height || 1))
    };
  };

  Calibration.prototype._handleAt = function (box, pt) {
    if (!box) { return null; }
    var r = this._boxToCanvas(box);
    var hs = HANDLE_SIZE + 3;
    var corners = {
      nw: [r.x, r.y], ne: [r.x + r.w, r.y],
      sw: [r.x, r.y + r.h], se: [r.x + r.w, r.y + r.h]
    };
    for (var k in corners) {
      if (!Object.prototype.hasOwnProperty.call(corners, k)) { continue; }
      if (Math.abs(pt.x - corners[k][0]) <= hs && Math.abs(pt.y - corners[k][1]) <= hs) { return k; }
    }
    return null;
  };

  Calibration.prototype._hitTest = function (pt) {
    for (var i = this.boxes.length - 1; i >= 0; i--) {
      var r = this._boxToCanvas(this.boxes[i]);
      if (pt.x >= r.x - HIT_TOL && pt.x <= r.x + r.w + HIT_TOL &&
          pt.y >= r.y - HIT_TOL && pt.y <= r.y + r.h + HIT_TOL) {
        return this.boxes[i];
      }
    }
    return null;
  };

  Calibration.prototype._onPointerDown = function (ev) {
    if (!this.hasImage() || !this.mapping) { return; }
    if (ev.button !== undefined && ev.button !== 0) { return; }
    ev.preventDefault();
    this.canvas.focus();
    var pt = this._canvasPoint(ev);

    /* 已选中框的角手柄 → 缩放 */
    var sel = this.getSelected();
    var handle = this._handleAt(sel, pt);
    if (handle) {
      this.drag = {
        kind: 'resize', id: sel.id, handle: handle,
        startCanvas: pt, curCanvas: pt,
        orig: { left: sel.left, top: sel.top, width: sel.width, height: sel.height }
      };
      this._capture(ev);
      return;
    }

    var hit = this._hitTest(pt);
    if (hit) {
      if (hit.id !== this.selectedId) {
        this.selectedId = hit.id;
        this._emitSelect();
      }
      var startScreen = this.canvasToScreen(pt);
      this.drag = {
        kind: 'move', id: hit.id,
        startCanvas: pt, curCanvas: pt,
        startScreen: startScreen,
        orig: { left: hit.left, top: hit.top, width: hit.width, height: hit.height }
      };
      this._capture(ev);
      return;
    }

    /* 空白处 → 新建框 */
    this.selectedId = null;
    this._emitSelect();
    this.drag = {
      kind: 'new', type: this.mode,
      startCanvas: pt, curCanvas: pt,
      startScreen: this.canvasToScreen(pt)
    };
    this._capture(ev);
    this.render();
  };

  Calibration.prototype._capture = function (ev) {
    try { this.canvas.setPointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
  };

  Calibration.prototype._onPointerMove = function (ev) {
    if (!this.drag) { return; }
    var pt = this._canvasPoint(ev);
    this.drag.curCanvas = pt;

    if (this.drag.kind === 'new') {
      this.render();
      return;
    }
    if (this.drag.kind === 'move') {
      var box = this._find(this.drag.id);
      if (!box) { return; }
      var cur = this.canvasToScreen(pt);
      var dx = cur.x - this.drag.startScreen.x;
      var dy = cur.y - this.drag.startScreen.y;
      var bounds = this._screenBounds();
      var nl = this.drag.orig.left + dx;
      var nt = this.drag.orig.top + dy;
      if (bounds) {
        nl = clamp(nl, bounds.left, bounds.right - box.width);
        nt = clamp(nt, bounds.top, bounds.bottom - box.height);
      }
      box.left = nl;
      box.top = nt;
      this._emitChange();
      return;
    }
    if (this.drag.kind === 'resize') {
      var b = this._find(this.drag.id);
      if (!b) { return; }
      var o = this.drag.orig;
      var curS = this.canvasToScreen(pt);
      var startS = this.canvasToScreen(this.drag.startCanvas);
      var ddx = curS.x - startS.x;
      var ddy = curS.y - startS.y;
      var left = o.left, top = o.top, right = o.left + o.width, bottom = o.top + o.height;
      var h = this.drag.handle;
      if (h.indexOf('w') >= 0) { left = o.left + ddx; }
      if (h.indexOf('e') >= 0) { right = o.left + o.width + ddx; }
      if (h.indexOf('n') >= 0) { top = o.top + ddy; }
      if (h.indexOf('s') >= 0) { bottom = o.top + o.height + ddy; }
      var bounds2 = this._screenBounds();
      if (bounds2) {
        left = clamp(left, bounds2.left, right - 1);
        top = clamp(top, bounds2.top, bottom - 1);
        right = clamp(right, left + 1, bounds2.right);
        bottom = clamp(bottom, top + 1, bounds2.bottom);
      }
      b.left = Math.min(left, right);
      b.top = Math.min(top, bottom);
      b.width = Math.abs(right - left);
      b.height = Math.abs(bottom - top);
      this._emitChange();
      return;
    }
  };

  Calibration.prototype._onPointerUp = function (ev) {
    if (!this.drag) { return; }
    var drag = this.drag;
    this.drag = null;
    try { this.canvas.releasePointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }

    if (drag.kind === 'new') {
      var endPt = drag.curCanvas || drag.startCanvas;
      var r = normalizeRect(drag.startCanvas, endPt);
      if (r.width >= MIN_DRAW_PX && r.height >= MIN_DRAW_PX) {
        var a = this.canvasToScreen({ x: r.left, y: r.top });
        var b = this.canvasToScreen({ x: r.left + r.width, y: r.top + r.height });
        var box = {
          id: 'b' + (this._seq++),
          type: drag.type,
          left: Math.min(a.x, b.x),
          top: Math.min(a.y, b.y),
          width: Math.abs(b.x - a.x),
          height: Math.abs(b.y - a.y)
        };
        this.boxes.push(box);
        this.selectedId = box.id;
        this.onChange(this.getBoxes());
        this.onSelect(this.getSelected());
      }
    } else {
      this._emitChange();
    }
    this.render();
  };

  Calibration.prototype._onPointerLeave = function () {
    if (this.drag && this.drag.kind === 'new') {
      this.drag = null;
      this.render();
    }
  };

  Calibration.prototype._onKeyDown = function (ev) {
    var sel = this.getSelected();
    if (!sel) { return; }
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      this.removeBox(sel.id);
      return;
    }
    var step = ev.shiftKey ? 10 : 1;
    var dx = 0, dy = 0;
    if (ev.key === 'ArrowLeft') { dx = -step; }
    else if (ev.key === 'ArrowRight') { dx = step; }
    else if (ev.key === 'ArrowUp') { dy = -step; }
    else if (ev.key === 'ArrowDown') { dy = step; }
    else { return; }
    ev.preventDefault();
    sel.left += dx;
    sel.top += dy;
    this._emitChange();
  };

  /* --------------------------------------------------------- 框的增删改 */

  Calibration.prototype.addBox = function (type, rect) {
    if (!TYPE_META[type] || !rect) { return null; }
    var box = {
      id: 'b' + (this._seq++),
      type: type,
      left: num(rect.left, 0),
      top: num(rect.top, 0),
      width: Math.max(1, num(rect.width, 1)),
      height: Math.max(1, num(rect.height, 1))
    };
    this.boxes.push(box);
    this.selectedId = box.id;
    this._emitChange();
    this._emitSelect();
    return box;
  };

  Calibration.prototype.updateBox = function (id, patch) {
    var box = this._find(id);
    if (!box) { return; }
    if (patch.type && TYPE_META[patch.type]) { box.type = patch.type; }
    ['left', 'top', 'width', 'height'].forEach(function (k) {
      if (patch[k] !== undefined && patch[k] !== null && patch[k] !== '') {
        box[k] = num(patch[k], box[k]);
      }
    });
    box.width = Math.max(1, box.width);
    box.height = Math.max(1, box.height);
    this._emitChange();
  };

  Calibration.prototype.removeBox = function (id) {
    var idx = -1;
    for (var i = 0; i < this.boxes.length; i++) {
      if (this.boxes[i].id === id) { idx = i; break; }
    }
    if (idx < 0) { return; }
    this.boxes.splice(idx, 1);
    if (this.selectedId === id) {
      this.selectedId = null;
      this._emitSelect();
    }
    this._emitChange();
  };

  Calibration.prototype.selectBox = function (id) {
    this.selectedId = this._find(id) ? id : null;
    this._emitSelect();
  };

  Calibration.prototype.clearBoxes = function () {
    this.boxes = [];
    this.selectedId = null;
    this._emitChange();
    this._emitSelect();
  };

  Calibration.prototype.setBoxes = function (list) {
    this.boxes = [];
    var self = this;
    (list || []).forEach(function (b) {
      if (!b || !TYPE_META[b.type]) { return; }
      self.boxes.push({
        id: 'b' + (self._seq++),
        type: b.type,
        left: num(b.left, 0), top: num(b.top, 0),
        width: Math.max(1, num(b.width, 1)),
        height: Math.max(1, num(b.height, 1))
      });
    });
    this.selectedId = null;
    this._emitChange();
    this._emitSelect();
  };

  /** 从 TargetProfile 加载框（profile 坐标为屏幕物理像素） */
  Calibration.prototype.setProfileBoxes = function (profile) {
    profile = profile || {};
    var list = [];
    if (profile.input_box) { list.push(Object.assign({ type: 'input' }, profile.input_box)); }
    if (profile.chat_region) { list.push(Object.assign({ type: 'chat' }, profile.chat_region)); }
    (profile.exclude_regions || []).forEach(function (r) {
      if (r) { list.push(Object.assign({ type: 'exclude' }, r)); }
    });
    this.setBoxes(list);
  };

  /** 导出为 profile 的三个字段（屏幕物理像素，整数） */
  Calibration.prototype.toProfileRegions = function () {
    var out = { input_box: null, chat_region: null, exclude_regions: [] };
    for (var i = 0; i < this.boxes.length; i++) {
      var b = this.boxes[i];
      var r = {
        left: Math.round(b.left), top: Math.round(b.top),
        width: Math.round(b.width), height: Math.round(b.height)
      };
      if (b.type === 'input') { out.input_box = out.input_box || r; }
      else if (b.type === 'chat') { out.chat_region = out.chat_region || r; }
      else if (b.type === 'exclude') { out.exclude_regions.push(r); }
    }
    return out;
  };

  Calibration.prototype.destroy = function () {
    if (this._ro) { this._ro.disconnect(); }
    global.removeEventListener('resize', this._onResize);
    if (this._raf) { global.cancelAnimationFrame(this._raf); }
    this.image = null;
  };

  /* ------------------------------------------------------------ 工具函数 */

  function hexA(hex, alpha) {
    var h = hex.replace('#', '');
    if (h.length === 3) { h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]; }
    var r = parseInt(h.slice(0, 2), 16);
    var g = parseInt(h.slice(2, 4), 16);
    var b = parseInt(h.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  global.Calibration = Calibration;
})(window);
