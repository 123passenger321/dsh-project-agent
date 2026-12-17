"""HTTP 路由与应用粘合层（Lead 维护）。

server.py（C 负责）只做传输，把请求交给 `APP.dispatch(...)`；
本文件负责所有业务路由、SSE 订阅管理和引擎实例化。
"""
from __future__ import annotations

import base64
import io
import json
import logging
import os
import threading
import time
import traceback
from urllib.parse import parse_qs, urlparse

from . import models, paths
from .models import LLMConfig, RunConfig, TargetProfile, event

log = logging.getLogger("promptbridge.api")


def _json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _as_llm_config(x) -> "LLMConfig":
    """config.load_config() 可能返回 LLMConfig 或 dict，统一转 LLMConfig。"""
    if isinstance(x, LLMConfig):
        return x
    return LLMConfig.from_dict(x or {})


def _as_profiles(items) -> list:
    """profile 列表可能混有 TargetProfile / dict，统一转 TargetProfile。"""
    out = []
    for it in items or []:
        if isinstance(it, TargetProfile):
            out.append(it)
        else:
            try:
                out.append(TargetProfile.from_dict(it))
            except Exception:
                log.exception("bad profile skipped: %r", it)
    return out


def _to_plain(v):
    """把可能是 dataclass 的值转成 JSON 可序列化的 dict/list。"""
    if hasattr(v, "to_dict"):
        return v.to_dict()
    if isinstance(v, list):
        return [_to_plain(x) for x in v]
    if isinstance(v, dict):
        return {k: _to_plain(x) for k, x in v.items()}
    return v


class SSEHub:
    """极简发布订阅中心：session_id -> set(callback)，另有一个全局频道（None）。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._subs: dict[object, set] = {None: set()}

    def subscribe(self, session_id, write) -> callable:
        key = session_id or None
        with self._lock:
            # 订阅指定 session 的连接：只收本 session 事件 + 全局广播；
            # 不放进全局 channel，否则会收到其它 session 的事件。
            self._subs.setdefault(key, set()).add(write)

        def unsubscribe():
            with self._lock:
                for s in self._subs.values():
                    s.discard(write)

        return unsubscribe

    def publish(self, ev: dict) -> None:
        sid = ev.get("session_id") or None
        with self._lock:
            targets = set(self._subs.get(sid, ()))
            if sid is not None:
                targets |= set(self._subs.get(None, ()))
        for write in targets:
            try:
                write(ev)
            except Exception:
                log.debug("SSE write failed (client gone?)")


class App:
    """所有业务路由的实现。"""

    def __init__(self):
        self.hub = SSEHub()
        self.engine = None  # 延迟初始化（避免 import 期依赖）
        self._lock = threading.Lock()
        self._ocr = None
        self._ocr_lang = None
        self._external_broadcast = None
        self._started_at = time.time()

    # ------------------------------------------------------------ 懒加载依赖
    def _mods(self):
        """按需导入业务模块。

        注意：各模块由不同负责人并行开发，某些模块可能尚未落盘。
        这里做容错导入：缺失的模块返回 None，并缓存导入失败信息，
        让 /api/health 等基础接口仍可工作，而不是整站 500。
        """
        names = ("config", "storage", "target", "optimizer", "llmclient", "win32auto")
        mods = {}
        errors = {}
        for name in names:
            mod = getattr(self, f"_mod_{name}", "unset")
            if mod == "unset":
                try:
                    mod = __import__(f"pb.{name}", fromlist=[name])
                    self.__dict__[f"_mod_{name}"] = mod
                except Exception as exc:  # 模块缺失/导入失败
                    mod = None
                    errors[name] = f"{type(exc).__name__}: {exc}"
                    self.__dict__[f"_mod_{name}"] = None
            mods[name] = mod
        self._mod_errors = errors
        return (mods["config"], mods["storage"], mods["target"],
                mods["optimizer"], mods["llmclient"], mods["win32auto"])

    def _require(self, *names):
        """确保某些模块可用，否则抛出可读错误。"""
        self._mods()
        missing = [n for n in names if getattr(self, f"_mod_{n}", None) is None]
        if missing:
            detail = ", ".join(f"{n}({self._mod_errors.get(n, '未就绪')})" for n in missing)
            raise RuntimeError(f"后端模块尚未就绪：{detail}")

    # ------------------------------------------------------------ 引擎 / 广播
    def bind_broadcast(self, fn) -> None:
        """server.py（C）启动时注入自己的广播函数；事件优先走 server.broadcast。

        没有注入时回退到内部 Hub，保证 api 单独可测。
        """
        self._external_broadcast = fn
        if self.engine is not None and fn is not None:
            self.engine.broadcast = fn

    def _get_store(self):
        self._require("storage")
        storage = self._mod_storage
        getter = getattr(storage, "get_store", None)
        return getter() if callable(getter) else storage.SessionStore()

    def _ensure_engine(self):
        if self.engine is not None:
            return self.engine
        with self._lock:
            if self.engine is not None:
                return self.engine
            config, storage, target_mod, opt_mod, llmclient, _ = self._mods()
            store = self._get_store()

            def make_optimizer(llm_cfg: LLMConfig):
                client = llmclient.LLMClient(llm_cfg)
                return opt_mod.Optimizer(client)

            def make_target(profile: TargetProfile, llm):
                return target_mod.get_target(profile, llm)

            def make_llm(llm_cfg: LLMConfig):
                return llmclient.LLMClient(llm_cfg)

            from .engine import Engine
            eng = Engine(make_optimizer, make_target, make_llm, store)
            eng.broadcast = getattr(self, "_external_broadcast", None) or self.hub.publish
            self.engine = eng
        return self.engine

    def _get_ocr(self, lang: str = "zh-Hans-CN"):
        from .ocr import get_ocr
        return get_ocr(lang)

    # ------------------------------------------------------------ HTTP 入口
    def dispatch(self, method: str, path: str, query: dict, body: bytes,
                 headers: dict) -> tuple[int, dict, bytes]:
        try:
            return self._dispatch(method, path, query, body, headers)
        except Exception as exc:
            log.exception("dispatch error: %s %s", method, path)
            return 500, {"Content-Type": "application/json; charset=utf-8"}, _json_bytes({
                "ok": False,
                "error": f"{type(exc).__name__}: {exc}",
                "trace": traceback.format_exc()[-3000:],
            })

    def _dispatch(self, method: str, path: str, query: dict, body: bytes,
                  headers: dict) -> tuple[int, dict, bytes]:
        # server.py 已把 query 展平为 {key: str}；这里做一次兜底（兼容直接传 list）
        q = {}
        for _k, _v in (query or {}).items():
            q[_k] = _v[-1] if isinstance(_v, list) and _v else ("" if isinstance(_v, list) else _v)
        payload = {}
        if body:
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception:
                payload = {}

        route = (method.upper(), path)
        H = {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}

        # ---- 健康检查
        if route == ("GET", "/api/health"):
            ocr_ok, ocr_msg = False, "未检测"
            try:
                from .ocr import available
                a = available()
                ocr_ok, ocr_msg = bool(a.get("ok")), a.get("error") or "就绪"
            except Exception as exc:
                ocr_msg = f"OCR 模块不可用：{exc}"
            self._mods()
            modules = {n: getattr(self, f"_mod_{n}", None) is not None
                       for n in ("config", "storage", "target", "optimizer",
                                 "llmclient", "win32auto")}
            return 200, H, _json_bytes({
                "ok": True, "version": paths.VERSION,
                "uptime_s": round(time.time() - self._started_at, 1),
                "ocr": {"ok": ocr_ok, "message": ocr_msg},
                "targets": len(self._profiles()),
                "modules": modules,
                "module_errors": dict(getattr(self, "_mod_errors", {})),
            })

        # ---- 配置
        if route == ("GET", "/api/config"):
            config, *_ = self._mods()
            cfg = config.load_config() or {}
            profs = [_to_plain(p) for p in _as_profiles(cfg.get("profiles"))]
            return 200, H, _json_bytes({
                "llm": _as_llm_config(cfg.get("llm")).masked(),
                "profiles": profs,
                "settings": cfg.get("settings", {}) or {},
            })

        if route == ("POST", "/api/config"):
            config, *_ = self._mods()
            ok = self._save_config_payload(payload)
            return (200 if ok else 400), H, _json_bytes({"ok": ok})

        if route == ("POST", "/api/config/test"):
            _, _, _, opt_mod, llmclient, _ = self._mods()
            config, *_ = self._mods()
            cur = config.load_config() or {}
            merged = _as_llm_config(cur.get("llm")).to_dict()
            inc = payload.get("llm") if isinstance(payload.get("llm"), dict) else payload
            for k, v in (inc or {}).items():
                if k in merged and (v == "" or v == "****" or v is None):
                    continue
                merged[k] = v
            try:
                client = llmclient.LLMClient(_as_llm_config(merged))
                res = client.ping()
                return 200, H, _json_bytes(res)
            except Exception as exc:
                return 200, H, _json_bytes({"ok": False, "latency_ms": None,
                                            "error": f"{type(exc).__name__}: {exc}"})

        # ---- 窗口 / 截图 / OCR
        if route == ("GET", "/api/windows"):
            _, _, _, _, _, win32auto = self._mods()
            wins = win32auto.list_windows()
            return 200, H, _json_bytes({"windows": wins})

        if route == ("POST", "/api/probe"):
            _, _, _, _, _, win32auto = self._mods()
            hwnd = int(payload.get("hwnd") or 0)
            rect = win32auto.window_rect(hwnd) if hwnd else None
            return 200, H, _json_bytes({
                "screen": {"width": getattr(win32auto, "SCREEN_W", 0),
                           "height": getattr(win32auto, "SCREEN_H", 0),
                           "scale": list(win32auto.screen_scale())},
                "rect": rect, "dpi_aware": True,
            })

        if route in (("POST", "/api/screenshot"), ("POST", "/api/screenshot/region")):
            img, meta = self._screenshot(payload)
            if img is None:
                return 400, H, _json_bytes({"ok": False, "error": meta.get("error", "截图失败")})
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            data = base64.b64encode(buf.getvalue()).decode("ascii")
            meta["image"] = "data:image/png;base64," + data
            return 200, H, _json_bytes(meta)

        if route == ("POST", "/api/ocr/test"):
            rect = payload.get("rect") or None
            lang = payload.get("lang") or "zh-Hans-CN"
            try:
                from . import win32auto
                img = win32auto.capture(rect) if rect else win32auto.capture()
                shot = os.path.join(paths.SHOTS_DIR, f"ocrtest-{int(time.time())}.png")
                paths.ensure_dirs()
                img.save(shot, format="PNG")
                t0 = time.time()
                ocr = self._get_ocr(lang)
                res = ocr.read(shot)
                return 200, H, _json_bytes({
                    "ok": True, "text": res.get("text", ""),
                    "lines": res.get("lines", []),
                    "elapsed_ms": int((time.time() - t0) * 1000),
                    "shot": os.path.basename(shot),
                })
            except Exception as exc:
                return 200, H, _json_bytes({"ok": False, "text": "", "error": f"{type(exc).__name__}: {exc}"})

        # ---- 目标 profile
        if route == ("GET", "/api/targets"):
            out = []
            for p in self._profiles():
                item = {"id": p.id, "name": p.name, "kind": p.kind}
                try:
                    if p.kind == "demo":
                        item["available"] = {"ok": True, "message": "内置演示目标可用"}
                    else:
                        from . import target as target_mod
                        tgt = target_mod.get_target(p, None)
                        item["available"] = tgt.available()
                except Exception as exc:
                    item["available"] = {"ok": False, "message": f"{type(exc).__name__}: {exc}"}
                out.append(item)
            return 200, H, _json_bytes({"targets": out})

        if route == ("POST", "/api/targets"):
            prof = payload.get("profile") or {}
            old_id = payload.get("old_id") or prof.get("id")
            p = TargetProfile.from_dict(prof)
            if not p.id:
                return 400, H, _json_bytes({"ok": False, "error": "缺少目标 id"})
            config, *_ = self._mods()
            cfg = config.load_config()
            profs = _as_profiles(cfg.get("profiles"))
            replaced = False
            for i, x in enumerate(profs):
                if x.id == old_id or x.id == p.id:
                    profs[i] = p
                    replaced = True
                    break
            if not replaced:
                profs.append(p)
            cfg["profiles"] = [x.to_dict() for x in profs]
            config.save_config(_to_plain(cfg))
            return 200, H, _json_bytes({"ok": True, "profile": p.to_dict()})

        if route == ("DELETE", "/api/targets"):
            tid = q.get("id") or q.get("target_id")
            if not tid:
                return 400, H, _json_bytes({"ok": False, "error": "缺少 id"})
            config, *_ = self._mods()
            cfg = config.load_config()
            keep = [x for x in _as_profiles(cfg.get("profiles")) if x.id != tid]
            cfg["profiles"] = [x.to_dict() for x in keep]
            config.save_config(_to_plain(cfg))
            return 200, H, _json_bytes({"ok": True})

        # ---- 运行
        if route == ("POST", "/api/run"):
            return self._start_run(payload, H)
        if route == ("POST", "/api/run/stop"):
            sid = payload.get("session_id") or ""
            eng = self._ensure_engine()
            ok = eng.stop(sid)
            return 200, H, _json_bytes({"ok": ok})
        if route == ("GET", "/api/run/status"):
            sid = q.get("session_id") or ""
            eng = self._ensure_engine()
            return 200, H, _json_bytes(eng.status(sid))
        if route == ("GET", "/api/run/active"):
            eng = self._ensure_engine()
            return 200, H, _json_bytes({"runs": eng.active_runs()})

        # ---- 会话
        if route == ("GET", "/api/sessions"):
            store = self._get_store()
            return 200, H, _json_bytes({"sessions": store.list_sessions()})

        if route == ("DELETE", "/api/sessions"):
            sid = q.get("id") or ""
            self._get_store().delete(sid)
            return 200, H, _json_bytes({"ok": True})

        if method.upper() == "GET" and path.startswith("/api/sessions/"):
            sid = path[len("/api/sessions/"):].strip("/")
            store = self._get_store()
            try:
                meta = None
                for name in ("get_meta", "read_meta"):
                    fn = getattr(store, name, None)
                    if callable(fn):
                        meta = fn(sid)
                        break
                if meta is None:
                    meta = {"id": sid}
                return 200, H, _json_bytes({"meta": meta, "events": store.read_events(sid)})
            except Exception as exc:
                return 404, H, _json_bytes({"ok": False, "error": str(exc)})

        return 404, H, _json_bytes({"ok": False, "error": f"未知接口 {method} {path}"})

    # ------------------------------------------------------------ SSE
    def sse_subscribe(self, session_id, write):
        """SSE 连接建立时的可选钩子。

        事件广播由 server.py 负责（pb.server.broadcast），这里默认只返回一个
        unsubscribe（不做二次广播，避免重复/漏发）。如果 server 没有广播能力，
        则回退到内部 Hub。
        """
        if getattr(self, "_external_broadcast", None) is not None:
            def _noop():
                return None
            return _noop
        return self.hub.subscribe(session_id, write)

    # ------------------------------------------------------------ 辅助
    def _profiles(self) -> list[TargetProfile]:
        config, *_ = self._mods()
        if config is None:
            return []
        try:
            cfg = config.load_config() or {}
            return _as_profiles(cfg.get("profiles"))
        except Exception:
            log.exception("load_config failed")
            return []

    def _find_profile(self, target_id: str) -> TargetProfile | None:
        for p in self._profiles():
            if p.id == target_id:
                return p
        return None

    def _save_config_payload(self, payload: dict) -> bool:
        config, *_ = self._mods()
        cur = config.load_config() or {}
        new = dict(cur)
        if isinstance(payload.get("llm"), dict):
            merged = _as_llm_config(cur.get("llm")).to_dict()
            for k, v in payload["llm"].items():
                if v in ("", "****", None) and merged.get(k):
                    continue
                merged[k] = v
            new["llm"] = merged
        for key in ("profiles", "settings"):
            if isinstance(payload.get(key), (list, dict)):
                new[key] = payload[key]
        config.save_config(_to_plain(new))
        return True

    def _screenshot(self, payload: dict):
        """截图并返回前端做坐标映射所需的一切。

        坐标约定（前端按此映射，见 CONTRIBUTING-CONTRACT §5）：
          rect  : 截图所覆盖区域的**屏幕逻辑坐标**（LTRB 转 left/top/width/height）
          scale : [sx, sy] = 物理像素 / 逻辑像素
          image : 实际返回的 PNG（可能被 max_width 缩小），前端用 w/h 做等比缩放即可，
                  因为 "图像像素 → 逻辑坐标" 的映射为：
                      logical_x = rect.left + image_x / (w/rect.width)
        """
        from . import win32auto
        try:
            hwnd = int(payload.get("hwnd") or 0)
            rect = payload.get("rect") or None
            try:
                max_width = int(payload.get("max_width") or 1600)
            except Exception:
                max_width = 1600
            scale = list(win32auto.screen_scale())
            if rect:
                img = win32auto.capture(rect)
                logical = {"left": int(rect.get("left", 0)), "top": int(rect.get("top", 0)),
                           "width": int(rect.get("width", 0)), "height": int(rect.get("height", 0))}
            elif hwnd:
                img = win32auto.capture_hwnd(hwnd)
                logical = win32auto.window_rect(hwnd)
            else:
                img = win32auto.capture()
                # 注意：capture() 返回物理像素图；rect 必须用物理屏幕尺寸，
                # 不能用逻辑 SCREEN_W/H（PMv2 下是 1707x1067，会与 2560x1600 的图不匹配）。
                sz = None
                try:
                    sz = win32auto.screen_size()
                except Exception:
                    sz = None
                if not sz or not sz.get("width"):
                    sz = {"width": getattr(win32auto, "SCREEN_PHYS_W", img.width),
                          "height": getattr(win32auto, "SCREEN_PHYS_H", img.height)}
                logical = {"left": 0, "top": 0,
                           "width": int(sz["width"]), "height": int(sz["height"])}
            # 超宽时等比缩小（前端仍按 w/h 与 rect 做线性映射，比例法不受影响）
            if max_width and img.size[0] > max_width:
                ratio = max_width / float(img.size[0])
                img = img.resize((max_width, max(1, int(round(img.size[1] * ratio)))))
            w, h = img.size
            if not logical or not logical.get("width") or not logical.get("height"):
                # 兜底：拿不到窗口矩形时，用图片尺寸反推逻辑区域
                logical = {"left": 0, "top": 0,
                           "width": int(round(w / (scale[0] or 1))),
                           "height": int(round(h / (scale[1] or 1)))}
            return img, {"ok": True, "w": w, "h": h, "scale": scale,
                         "rect": logical, "hwnd": hwnd or None}
        except Exception as exc:
            log.exception("screenshot failed")
            return None, {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    def _start_run(self, payload: dict, H: dict):
        run_cfg = RunConfig.from_dict(payload)
        if not (run_cfg.goal or "").strip():
            return 400, H, _json_bytes({"ok": False, "error": "请填写目标描述"})
        target_id = run_cfg.target_id or (self._profiles()[0].id if self._profiles() else "")
        profile = self._find_profile(target_id)
        if profile is None:
            return 400, H, _json_bytes({"ok": False, "error": f"找不到目标 {target_id}"})
        if run_cfg.read_mode_override:
            profile.read_mode = run_cfg.read_mode_override

        config, *_ = self._mods()
        cfg = config.load_config()
        llm_cfg = _as_llm_config(cfg.get("llm"))
        if not llm_cfg.api_key:
            return 400, H, _json_bytes({"ok": False,
                                        "error": "尚未配置 LLM API Key，请先在「设置」里填写并测试连接"})
        try:
            eng = self._ensure_engine()
            handle = eng.start(run_cfg, llm_cfg, profile,
                               meta_extra={"model": llm_cfg.model})
        except Exception as exc:
            log.exception("start run failed")
            return 500, H, _json_bytes({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        return 200, H, _json_bytes({"ok": True, "session_id": handle.session_id})


APP = App()


