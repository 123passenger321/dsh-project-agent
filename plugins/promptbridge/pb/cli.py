"""PromptBridge 无头工具 CLI —— 供 DSH 插件（Node 侧）调用。

用法：
    python -m pb.cli '<json 请求>'
    echo '<json>' | python -m pb.cli          # 也可从 stdin 读

请求格式：{"op": "<操作名>", ...参数}
输出：stdout 输出**一行** JSON：
    成功 {"ok": true,  "data": {...}}
    失败 {"ok": false, "error": "中文错误信息", "code": "..."}

约定：
    * 该 CLI 不启动 Web 服务，不打印其它内容到 stdout；日志一律走 stderr/文件。
    * 长任务（run_start）通过派生子进程执行，父进程立即返回 session_id。
    * 环境变量覆盖（插件注入）：
        PROMPTBRIDGE_API_KEY / PROMPTBRIDGE_BASE_URL / PROMPTBRIDGE_MODEL
        PROMPTBRIDGE_DATA_DIR   （覆盖 data 目录，便于隔离）
"""
from __future__ import annotations

import json
import logging
import os
import secrets
import subprocess
import sys
import threading
import time
import traceback
from typing import Any, Optional

# ------------------------------------------------------------------ 路径/环境（必须先于其它 pb 模块）
from . import paths as _paths


def _apply_env_data_dir() -> None:
    data_dir = os.environ.get("PROMPTBRIDGE_DATA_DIR")
    if not data_dir:
        return
    _paths.DATA_DIR = os.path.abspath(data_dir)
    _paths.SESSIONS_DIR = os.path.join(_paths.DATA_DIR, "sessions")
    _paths.SHOTS_DIR = os.path.join(_paths.DATA_DIR, "shots")
    _paths.CONFIG_FILE = os.path.join(_paths.DATA_DIR, "config.json")
    _paths.ensure_dirs()


_apply_env_data_dir()

from . import models, storage  # noqa: E402
from .config import load_config_plain, save_config  # noqa: E402
from .models import LLMConfig, RunConfig, TargetProfile, event, new_id  # noqa: E402

log = logging.getLogger("promptbridge.cli")

MAX_TEXT = 4000

# 强制 UTF-8 输出：Windows 默认 cp936 会让 Node 侧读到的中文变乱码
try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:  # pragma: no cover - 老解释器
    pass


class CliError(Exception):
    """可预期的操作错误（返回给调用方，不打印堆栈）。"""

    def __init__(self, message: str, code: str = "error") -> None:
        super().__init__(message)
        self.code = code


# ------------------------------------------------------------------ 通用工具
def _llm_from_cfg(cfg: dict) -> LLMConfig:
    llm = cfg.get("llm")
    llm_cfg = LLMConfig.from_dict(llm.to_dict() if hasattr(llm, "to_dict") else (llm or {}))
    # 环境变量优先（插件把密钥放在 DSH 凭据里，不落盘）
    env_key = os.environ.get("PROMPTBRIDGE_API_KEY")
    env_base = os.environ.get("PROMPTBRIDGE_BASE_URL")
    env_model = os.environ.get("PROMPTBRIDGE_MODEL")
    if env_key:
        llm_cfg.api_key = env_key
    if env_base:
        llm_cfg.base_url = env_base
    if env_model:
        llm_cfg.model = env_model
    return llm_cfg


def _mask_key(key: str) -> str:
    if not key:
        return ""
    return (key[:4] + "****" + key[-4:]) if len(key) > 12 else "****"


def _profiles(cfg: dict) -> list[TargetProfile]:
    out = []
    for item in cfg.get("profiles") or []:
        if isinstance(item, TargetProfile):
            out.append(item)
        else:
            out.append(TargetProfile.from_dict(item))
    return out


def _find_profile(cfg: dict, target_id: Optional[str]) -> TargetProfile:
    profs = _profiles(cfg)
    if not profs:
        raise CliError("配置里没有任何目标（profile）", "no_target")
    if target_id:
        for p in profs:
            if p.id == target_id:
                return p
        raise CliError(f"找不到目标：{target_id}", "target_not_found")
    default_id = (cfg.get("settings") or {}).get("default_target_id")
    if default_id:
        for p in profs:
            if p.id == default_id:
                return p
    for p in profs:
        if p.kind == "desktop":
            return p
    return profs[0]


def _make_target(profile: TargetProfile, llm=None):
    from .target import get_target
    return get_target(profile, llm)


def _llm_client(llm_cfg: LLMConfig):
    from .llmclient import LLMClient
    return LLMClient(llm_cfg)


def _pid_alive(pid: int) -> bool:
    """Windows 下判断 pid 是否存活（不依赖 psutil）。"""
    try:
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        h = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        try:
            code = wintypes.DWORD()
            if not k32.GetExitCodeProcess(h, ctypes.byref(code)):
                return False
            return code.value == 259  # STILL_ACTIVE
        finally:
            k32.CloseHandle(h)
    except Exception:
        return False


def _session_paths(sid: str) -> dict:
    return {
        "pid": os.path.join(_paths.SESSIONS_DIR, f"{sid}.pid"),
        "stop": os.path.join(_paths.SESSIONS_DIR, f"{sid}.stop"),
        "log": os.path.join(_paths.SESSIONS_DIR, f"{sid}.log"),
        "meta": os.path.join(_paths.SESSIONS_DIR, f"{sid}.meta.json"),
    }


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def _clip(text: Any, limit: int = MAX_TEXT) -> str:
    s = "" if text is None else str(text)
    return s if len(s) <= limit else s[:limit] + f"…（已截断，共 {len(s)} 字）"


# ------------------------------------------------------------------ 各操作
def op_probe(req: dict) -> dict:
    cfg = load_config_plain()
    llm_cfg = _llm_from_cfg(cfg)
    ocr_info: dict[str, Any]
    try:
        from .ocr import available
        ocr_info = available()
    except Exception as exc:  # noqa: BLE001
        ocr_info = {"ok": False, "message": f"{type(exc).__name__}: {exc}"}

    windows = []
    try:
        from .win32auto import list_windows
        windows = list_windows()
    except Exception as exc:  # noqa: BLE001
        windows = []
        ocr_info.setdefault("win_error", str(exc))

    targets = []
    for p in _profiles(cfg):
        item = {"id": p.id, "name": p.name, "kind": p.kind}
        try:
            item["available"] = _make_target(p, None).available()
        except Exception as exc:  # noqa: BLE001
            item["available"] = {"ok": False, "message": f"{type(exc).__name__}: {exc}"}
        targets.append(item)

    sessions = []
    try:
        sessions = storage.SessionStore().list_sessions()
    except Exception:  # noqa: BLE001
        sessions = []

    return {
        "bridgeDir": _paths.ROOT,
        "dataDir": _paths.DATA_DIR,
        "python": {"version": sys.version.split()[0], "executable": sys.executable},
        "ocr": ocr_info,
        "llm": {
            "base_url": llm_cfg.base_url,
            "model": llm_cfg.model,
            "has_key": bool(llm_cfg.api_key),
            "key": _mask_key(llm_cfg.api_key),
            "key_source": "env" if os.environ.get("PROMPTBRIDGE_API_KEY") else "config",
        },
        "targets": targets,
        "default_target_id": (cfg.get("settings") or {}).get("default_target_id") or "",
        "windows_count": len(windows),
        "session_count": len(sessions),
        "max_rounds_default": int((cfg.get("settings") or {}).get("default_max_rounds") or 6),
    }


def op_windows(req: dict) -> dict:
    from .win32auto import list_windows

    include_hidden = bool(req.get("include_hidden"))
    wins = list_windows()
    if not include_hidden:
        wins = [w for w in wins if not w.get("minimized")]
    slim = []
    for w in wins:
        slim.append({
            "hwnd": w.get("hwnd"),
            "title": w.get("title"),
            "class": w.get("class"),
            "process": w.get("process"),
            "rect": w.get("rect"),
            "minimized": bool(w.get("minimized")),
        })
    return {"windows": slim, "count": len(slim)}


def op_capture(req: dict) -> dict:
    from . import win32auto

    hwnd = int(req["hwnd"]) if req.get("hwnd") else 0
    rect = req.get("rect")
    if rect:
        rect = {k: int(rect[k]) for k in ("left", "top", "width", "height")}
        if rect["width"] <= 0 or rect["height"] <= 0:
            raise CliError("rect 的 width/height 必须为正", "bad_rect")
        img = win32auto.capture(rect)
    elif hwnd:
        img = win32auto.capture_hwnd(hwnd)
        rect = win32auto.window_rect(hwnd)
    else:
        img = win32auto.capture()
        sz = win32auto.screen_size()
        rect = {"left": 0, "top": 0, "width": int(sz["width"]), "height": int(sz["height"])}

    # 先按原始分辨率存图与识别（缩小后 OCR 会明显掉字），预览图另存
    _paths.ensure_dirs()
    full_path = os.path.join(_paths.SHOTS_DIR, f"cap-{int(time.time() * 1000)}.png")
    win32auto.save_png(img, full_path)
    preview_path = None
    max_width = int(req.get("max_width") or 1600)
    if max_width and img.size[0] > max_width:
        ratio = max_width / float(img.size[0])
        preview = img.resize((max_width, max(1, int(round(img.size[1] * ratio)))))
        preview_path = os.path.join(_paths.SHOTS_DIR, f"cap-{int(time.time() * 1000)}-preview.png")
        win32auto.save_png(preview, preview_path)

    data = {
        "path": full_path,
        "width": img.size[0],
        "height": img.size[1],
        "preview": preview_path,
        "rect": rect,
        "scale": list(win32auto.screen_scale()),
    }
    if req.get("ocr"):
        from .ocr import get_ocr
        res = get_ocr(req.get("lang") or "zh-Hans-CN").read(full_path)
        data["text"] = res.get("text") or ""
        data["lines"] = len(res.get("lines") or [])
    return data


def op_ocr(req: dict) -> dict:
    from . import win32auto
    from .ocr import get_ocr

    rect = req.get("rect")
    if not rect:
        raise CliError("ocr 需要 rect", "bad_request")
    rect = {k: int(rect[k]) for k in ("left", "top", "width", "height")}
    img = win32auto.capture(rect)
    _paths.ensure_dirs()
    shot = os.path.join(_paths.SHOTS_DIR, f"ocr-{int(time.time() * 1000)}.png")
    win32auto.save_png(img, shot)
    t0 = time.time()
    res = get_ocr(req.get("lang") or "zh-Hans-CN").read(shot)
    return {
        "text": res.get("text") or "",
        "lines": res.get("lines") or [],
        "elapsed_ms": int((time.time() - t0) * 1000),
        "shot": shot,
    }


def op_save_target(req: dict) -> dict:
    prof = req.get("profile") or {}
    if not prof.get("id"):
        raise CliError("profile 缺少 id", "bad_request")
    p = TargetProfile.from_dict(prof)
    cfg = load_config_plain()
    profs = _profiles(cfg)
    old_id = req.get("old_id") or p.id
    replaced = False
    for i, x in enumerate(profs):
        if x.id in (old_id, p.id):
            profs[i] = p
            replaced = True
            break
    if not replaced:
        profs.append(p)
    cfg["profiles"] = [x.to_dict() for x in profs]
    save_config(cfg)
    return {"ok": True, "profile": p.to_dict()}


def op_set_default_target(req: dict) -> dict:
    target_id = req.get("target_id") or ""
    cfg = load_config_plain()
    if target_id:
        ids = {p.id for p in _profiles(cfg)}
        if target_id not in ids:
            raise CliError(f"找不到目标：{target_id}", "target_not_found")
    settings = dict(cfg.get("settings") or {})
    settings["default_target_id"] = target_id
    cfg["settings"] = settings
    save_config(cfg)
    return {"ok": True, "default_target_id": target_id}


def op_set_settings(req: dict) -> dict:
    """写入 settings（默认目标、默认轮数等）。"""
    cfg = load_config_plain()
    settings = dict(cfg.get("settings") or {})
    if req.get("default_target_id") is not None:
        target_id = str(req.get("default_target_id") or "")
        if target_id:
            ids = {p.id for p in _profiles(cfg)}
            if target_id not in ids:
                raise CliError(f"找不到目标：{target_id}", "target_not_found")
        settings["default_target_id"] = target_id
    if req.get("default_max_rounds") is not None:
        settings["default_max_rounds"] = max(1, min(30, int(req["default_max_rounds"])))
    cfg["settings"] = settings
    save_config(cfg)
    return {"ok": True, "settings": settings}


def op_delete_target(req: dict) -> dict:
    target_id = str(req.get("id") or "")
    if not target_id:
        raise CliError("id 不能为空", "bad_request")
    cfg = load_config_plain()
    before = _profiles(cfg)
    keep = [p for p in before if p.id != target_id]
    if len(keep) == len(before):
        raise CliError(f"找不到目标：{target_id}", "target_not_found")
    cfg["profiles"] = [x.to_dict() for x in keep]
    settings = dict(cfg.get("settings") or {})
    if settings.get("default_target_id") == target_id:
        settings["default_target_id"] = ""
        cfg["settings"] = settings
    save_config(cfg)
    return {"ok": True, "deleted": target_id, "remaining": [p.id for p in keep]}


def op_set_llm(req: dict) -> dict:
    cfg = load_config_plain()
    llm = cfg.get("llm")
    llm = dict(llm.to_dict() if hasattr(llm, "to_dict") else (llm or {}))
    for key in ("base_url", "model", "temperature", "max_tokens", "timeout_s"):
        if req.get(key) is not None:
            llm[key] = req[key]
    # 只有显式 persist_key 才把密钥落盘（插件正常路径用 DSH 凭据，不落盘）
    if req.get("api_key") and req.get("persist_key"):
        llm["api_key"] = str(req["api_key"])
    cfg["llm"] = llm
    save_config(cfg)
    mask = _mask_key(str(llm.get("api_key") or ""))
    return {
        "ok": True,
        "llm": {
            "base_url": llm.get("base_url"),
            "model": llm.get("model"),
            "has_key_on_disk": bool(llm.get("api_key")),
            "key_on_disk": mask,
        },
    }


def op_ask(req: dict) -> dict:
    text = (req.get("text") or "").strip()
    if not text:
        raise CliError("text 不能为空", "bad_request")
    cfg = load_config_plain()
    profile = _find_profile(cfg, req.get("target_id"))
    llm_cfg = _llm_from_cfg(cfg)
    llm = _llm_client(llm_cfg) if profile.kind == "demo" else None
    target = _make_target(profile, llm)
    try:
        avail = target.available() or {}
        if not avail.get("ok"):
            raise CliError(f"目标不可用：{avail.get('message')}", "target_unavailable")
        timeout_ms = int(req.get("timeout_ms") or 180000)
        started = time.time()
        if profile.kind == "desktop":
            # v0.2.1：桌面 OCR 通道用「编号锚点 + 锚点之后切分」取答案。
            # 不再依赖「发送前后文本 diff」——聊天区一滚动，diff 就会把旧对话当新回复；
            # 也不再依赖完整标记：OCR 会吃掉 <<<...>>> 的右尖括号（实测 <<<COWORK>>> → <<<COWORK>）。
            nonce = "PB" + secrets.token_hex(3).upper()
            # 锚点必须放在**首行**：长消息在 Kimi 里会被「显示更多」折叠，放末尾根本读不到。
            sent = "【本轮锚点 " + nonce + "】\n" + text
            log.info("桌面车道锚点：%s", nonce)
            if getattr(profile, "new_conversation_each_ask", False):
                # 每个任务一个新对话：省上下文、避免上一条卡在「思考中」导致排队。
                try:
                    target.new_conversation()
                except Exception as exc:  # noqa: BLE001
                    log.warning("新建对话失败（继续用当前对话）：%s", exc)
            target.send(sent)
            res = target.wait_answer(
                nonce,
                sent,
                timeout_ms=timeout_ms,
                settle_ms=int(req.get("settle_ms") or 0) or None,
            ) or {}
            reply = (res.get("text") or "").strip()
            reason = res.get("reason")
        else:
            prev = ""
            prev_ok = False
            try:
                prev = target.read() or ""
                prev_ok = True
            except Exception as exc:  # noqa: BLE001
                prev = ""
                log.warning("发送前读取聊天区基线失败：%s", exc)
            if not prev_ok:
                raise CliError(
                    "无法读取聊天区基线（窗口可能被最小化/遮挡或 OCR 失败）：已中止，避免把历史对话当成本轮回复",
                    "read_failed",
                )
            target.send(text)
            res = target.wait_reply(
                prev,
                timeout_ms=timeout_ms,
                settle_ms=int(req.get("settle_ms") or 0) or None,
            ) or {}
            reply = (res.get("text") or "").strip()
            reason = res.get("reason")
        if not reply:
            raise CliError(
                "没有读到新回复（reason=" + str(reason or "unknown") +
                "）：模型可能仍在生成，或窗口被切走/被遮挡；请保持目标窗口前台后重试",
                "no_reply",
            )
        return {
            "target_id": profile.id,
            "target_name": profile.name,
            "reply": reply,
            "reason": reason,
            "partial": bool(res.get("partial")),
            "elapsed_ms": int((time.time() - started) * 1000),
        }
    finally:
        try:
            target.cleanup()
        except Exception:  # noqa: BLE001
            pass


def op_run_start(req: dict) -> dict:
    cfg = load_config_plain()
    profile = _find_profile(cfg, req.get("target_id"))
    goal = (req.get("goal") or "").strip()
    if not goal:
        raise CliError("goal 不能为空", "bad_request")
    llm_cfg = _llm_from_cfg(cfg)
    if not llm_cfg.api_key:
        raise CliError(
            "尚未配置 LLM API Key：先用 promptbridge_configure 填 base_url/model/api_key，"
            "或在 Web 控制台「设置」里填写",
            "no_api_key",
        )
    if profile.kind == "desktop" and not req.get("dry_run"):
        avail = _make_target(profile, None).available()
        if not avail.get("ok"):
            raise CliError(f"目标不可用：{avail.get('message')}", "target_unavailable")

    settings = cfg.get("settings") or {}
    default_rounds = int(settings.get("default_max_rounds") or 6)
    run_cfg = RunConfig.from_dict({
        "goal": goal,
        "context": req.get("context") or "",
        "target_id": profile.id,
        "max_rounds": int(req.get("max_rounds") or default_rounds),
        "dry_run": bool(req.get("dry_run")),
        "forbid_phrases": req.get("forbid_phrases") or [],
        "extra_instructions": req.get("extra_instructions") or "",
        "auto_summarize_every": int(req.get("auto_summarize_every") or 2),
        "read_mode_override": req.get("read_mode") or "",
    })
    sid = new_id("s")
    payload = {
        "op": "_run_child",
        "session_id": sid,
        "run_config": run_cfg.to_dict(),
        "llm": {"base_url": llm_cfg.base_url, "api_key": llm_cfg.api_key,
                "model": llm_cfg.model, "temperature": llm_cfg.temperature,
                "max_tokens": llm_cfg.max_tokens, "timeout_s": llm_cfg.timeout_s},
        "profile": profile.to_dict(),
    }

    sp = _session_paths(sid)
    _paths.ensure_dirs()
    # 子进程：脱离父进程，日志写文件
    logf = open(sp["log"], "w", encoding="utf-8")
    kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": logf,
        "stderr": subprocess.STDOUT,
        "cwd": _paths.ROOT,
        "close_fds": True,
        "env": {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"},
    }
    if os.name == "nt":
        kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    else:  # pragma: no cover - 非 Windows 仅供开发
        kwargs["start_new_session"] = True
    proc = subprocess.Popen(
        [sys.executable, "-m", "pb.cli", json.dumps(payload, ensure_ascii=False)],
        **kwargs,
    )
    with open(sp["pid"], "w", encoding="ascii") as fh:
        fh.write(str(proc.pid))
    logf.close()
    return {
        "session_id": sid,
        "status": "running",
        "target_id": profile.id,
        "target_name": profile.name,
        "max_rounds": run_cfg.max_rounds,
        "pid": proc.pid,
        "log": sp["log"],
    }


def op_run_status(req: dict) -> dict:
    sid = req.get("session_id") or ""
    if not sid:
        raise CliError("session_id 不能为空", "bad_request")
    sp = _session_paths(sid)
    meta = _read_json(sp["meta"])
    pid = None
    if os.path.exists(sp["pid"]):
        try:
            with open(sp["pid"], "r", encoding="ascii") as fh:
                pid = int((fh.read() or "").strip() or 0) or None
        except (OSError, ValueError):
            pid = None
    alive = bool(pid and _pid_alive(pid))
    stop_pending = os.path.exists(sp["stop"])

    events = []
    try:
        events = storage.SessionStore().read_events(sid)
    except Exception:  # noqa: BLE001
        events = []

    last_judgement = None
    last_prompt = None
    last_reply = None
    error = None
    rounds_done = 0
    for ev in events:
        t = ev.get("type")
        if t == "prompt_ready":
            last_prompt = ev.get("prompt")
        elif t == "reply_received":
            last_reply = ev.get("text")
        elif t == "judgement":
            last_judgement = {k: ev.get(k) for k in
                              ("achieved", "confidence", "missing", "next_hint")}
        elif t == "round_done":
            rounds_done += 1
        elif t == "error":
            error = ev.get("message")
        elif t == "run_done":
            error = error or ev.get("error")

    if meta is None and not events:
        if alive:
            meta = {"status": "starting"}
        else:
            raise CliError(f"找不到会话：{sid}", "session_not_found")

    status = (meta or {}).get("status") or ("running" if alive else "unknown")
    if alive and status not in ("running", "stopping"):
        status = "running"
    if stop_pending and status in ("running", "starting"):
        status = "stopping"
    return {
        "session_id": sid,
        "status": status,
        "alive": alive,
        "stop_requested": stop_pending,
        "round": (meta or {}).get("round") or rounds_done,
        "rounds_done": rounds_done,
        "goal": (meta or {}).get("goal"),
        "target_name": (meta or {}).get("target_name"),
        "max_rounds": (meta or {}).get("max_rounds"),
        "stop_reason": (meta or {}).get("stop_reason"),
        "error": error or (meta or {}).get("error"),
        "last_prompt": _clip(last_prompt, 1200),
        "last_reply": _clip(last_reply, 1200),
        "last_judgement": last_judgement,
    }


def op_run_transcript(req: dict) -> dict:
    sid = req.get("session_id") or ""
    if not sid:
        raise CliError("session_id 不能为空", "bad_request")
    store = storage.SessionStore()
    try:
        meta = store.get_meta(sid) or {}
        events = store.read_events(sid)
    except Exception as exc:  # noqa: BLE001
        raise CliError(f"读取会话失败：{exc}", "session_not_found") from exc
    limit = int(req.get("max_chars") or 2000)
    rounds: list[dict] = []
    cur: Optional[dict] = None
    for ev in events:
        t = ev.get("type")
        if t == "round_started":
            cur = {"round": ev.get("round"), "prompt": "", "prompt_reason": "",
                   "reply": "", "judgement": None, "error": None}
            rounds.append(cur)
        elif cur is None:
            continue
        elif t == "prompt_ready":
            cur["prompt"] = _clip(ev.get("prompt"), limit)
            cur["prompt_reason"] = ev.get("reason") or ""
        elif t == "reply_received":
            cur["reply"] = _clip(ev.get("text"), limit)
        elif t == "judgement":
            cur["judgement"] = {k: ev.get(k) for k in
                                ("achieved", "confidence", "missing", "next_hint")}
        elif t == "error":
            cur["error"] = ev.get("message")
    return {
        "session_id": sid,
        "status": meta.get("status"),
        "goal": meta.get("goal"),
        "context": meta.get("context"),
        "target_id": meta.get("target_id"),
        "target_name": meta.get("target_name"),
        "max_rounds": meta.get("max_rounds"),
        "stop_reason": meta.get("stop_reason"),
        "rounds": rounds,
        "event_count": len(events),
    }


def op_run_stop(req: dict) -> dict:
    sid = req.get("session_id") or ""
    if not sid:
        raise CliError("session_id 不能为空", "bad_request")
    sp = _session_paths(sid)
    if not os.path.exists(sp["meta"]) and not os.path.exists(sp["pid"]):
        raise CliError(f"找不到会话：{sid}", "session_not_found")
    with open(sp["stop"], "w", encoding="utf-8") as fh:
        fh.write(str(time.time()))
    return {"ok": True, "session_id": sid, "stop_requested": True,
            "note": "运行中的子进程会在当前步骤结束后停止"}


def op_run_child(req: dict) -> dict:
    """子进程内部操作：真正执行多轮循环。"""
    sid = req["session_id"]
    sp = _session_paths(sid)
    _paths.ensure_dirs()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        filename=sp["log"],
        filemode="a",
        encoding="utf-8",
    )
    try:
        with open(sp["pid"], "w", encoding="ascii") as fh:
            fh.write(str(os.getpid()))
    except OSError:
        pass

    run_cfg = RunConfig.from_dict(req["run_config"])
    llm_cfg = LLMConfig.from_dict(req["llm"])
    profile = TargetProfile.from_dict(req["profile"])

    from .engine import Engine

    store = storage.SessionStore()

    def make_optimizer(cfg: LLMConfig):
        from .optimizer import Optimizer
        from .llmclient import LLMClient
        return Optimizer(LLMClient(cfg))

    def make_target(profile: TargetProfile, llm):
        return _make_target(profile, llm)

    def make_llm(cfg: LLMConfig):
        return _llm_client(cfg)

    engine = Engine(make_optimizer, make_target, make_llm, store)
    engine.broadcast = None

    handle = engine.start(run_cfg, llm_cfg, profile, session_id=sid)

    stop_flag = {"done": False}

    def watch() -> None:
        """轮询停止文件，实现跨进程停止。"""
        while not stop_flag["done"]:
            if os.path.exists(sp["stop"]):
                engine.stop(sid)
                try:
                    os.remove(sp["stop"])
                except OSError:
                    pass
            time.sleep(0.7)

    watcher = threading.Thread(target=watch, name=f"stop-watch-{sid}", daemon=True)
    watcher.start()
    try:
        handle.thread.join()
    finally:
        stop_flag["done"] = True
        try:
            os.remove(sp["pid"])
        except OSError:
            pass
        for p in (sp["stop"],):
            try:
                os.remove(p)
            except OSError:
                pass
    return {"ok": True, "session_id": sid, "status": engine.status(sid).get("status")}


# ------------------------------------------------------------------ 分发
OPS = {
    "probe": op_probe,
    "windows": op_windows,
    "capture": op_capture,
    "ocr": op_ocr,
    "save_target": op_save_target,
    "delete_target": op_delete_target,
    "set_default_target": op_set_default_target,
    "set_settings": op_set_settings,
    "set_llm": op_set_llm,
    "ask": op_ask,
    "run_start": op_run_start,
    "run_status": op_run_status,
    "run_transcript": op_run_transcript,
    "run_stop": op_run_stop,
    "_run_child": op_run_child,
}


def _read_request() -> dict:
    """读取请求：`@文件` 或直接 JSON 字符串，或 stdin。"""
    if len(sys.argv) > 1:
        raw = sys.argv[1]
        if raw.startswith("@"):
            path = raw[1:]
            try:
                with open(path, "r", encoding="utf-8-sig") as fh:
                    raw = fh.read()
            except OSError as exc:
                raise CliError(f"读取请求文件失败：{path}（{exc}）", "bad_request") from exc
    else:
        raw = sys.stdin.read()
    raw = (raw or "").strip()
    if not raw:
        raise CliError("缺少请求 JSON", "bad_request")
    try:
        req = json.loads(raw)
    except ValueError as exc:
        raise CliError(f"请求不是合法 JSON：{exc}", "bad_request") from exc
    if not isinstance(req, dict):
        raise CliError("请求必须是 JSON 对象", "bad_request")
    return req


def main() -> int:
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr,
                        format="%(levelname)s %(name)s: %(message)s")
    try:
        req = _read_request()
        op = req.get("op")
        fn = OPS.get(op)  # type: ignore[arg-type]
        if fn is None:
            raise CliError(f"未知操作：{op}（可用：{', '.join(sorted(OPS))}）", "unknown_op")
        data = fn(req)
        out = {"ok": True, "data": data}
        code = 0
    except CliError as exc:
        out = {"ok": False, "error": str(exc), "code": exc.code}
        code = 2
    except Exception as exc:  # noqa: BLE001
        out = {"ok": False, "error": f"{type(exc).__name__}: {exc}", "code": "internal",
               "trace": traceback.format_exc()[-3000:]}
        code = 1
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return code


if __name__ == "__main__":
    raise SystemExit(main())
