"""PromptBridge —— Windows OCR 客户端（常驻 PowerShell 宿主）。

负责 A。实现契约 §4.5：

    class OcrError(Exception)
    def available() -> dict
    class OCR:
        def __init__(self, lang="zh-Hans-CN", host_script=None)
        def read(self, image_or_path) -> dict
        def close(self) -> None
    def get_ocr(lang) -> OCR      # 单例

工作原理
========
启动一次 ``powershell.exe -NoProfile -ExecutionPolicy Bypass -File pb/ocr_host.ps1``，
通过 stdin/stdout 的 JSON-lines 协议通信（每行一个 JSON，UTF-8）。
宿主内部用 WinRT ``Windows.Media.Ocr`` 识别，模型常驻，单张 2560x1600 截图约 250ms。

防御策略
========
- 请求超时（默认 20s）→ 杀掉宿主进程并抛 :class:`OcrError`，下次调用自动重启；
- 宿主进程意外退出 → 抛 :class:`OcrError` 并附带 stderr 末尾；
- 所有异常都带中文说明，绝不 ``print`` 到 stdout（只用 logging）；
- 临时 PNG 只写项目内 ``data/shots/ocr_tmp/``（若不可用则退回包内 ``data`` 目录），用完即删；
- 进程退出时通过 ``atexit`` 清理，避免残留 powershell.exe。

坐标与单位
==========
:meth:`OCR.read` 返回的 ``lines``/``words`` 坐标是**所传图片自身的像素坐标**（左上原点）；
若图片被缩放（超过 ``max_dim``），返回值里 ``scale`` 给出「处理图 / 原图」比例，
调用方可用 ``原坐标 = 返回坐标 / scale`` 换算回原图坐标。
"""
from __future__ import annotations

import atexit
import json
import logging
import os
import queue
import shutil
import subprocess
import threading
import time
import uuid
from collections import deque

from PIL import Image

log = logging.getLogger("pb.ocr")

#: Windows OCR 引擎单边最大像素（OcrEngine.MaxImageDimension 实测 10000）
MAX_IMAGE_DIM = 10000
#: 单次请求默认超时（毫秒），超时杀宿主重启（契约 §4.5）
REQUEST_TIMEOUT_MS = 20000
#: 首次启动握手超时（毫秒），包含 PowerShell 冷启动 + WinRT 初始化
STARTUP_TIMEOUT_MS = 30000

_CREATE_NO_WINDOW = 0x08000000

_PS_CANDIDATES = (
    r"C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe",
    r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
)


class OcrError(Exception):
    """OCR 失败（宿主不存在 / 超时 / 引擎报错 / 图片无法读取）。message 为中文。"""


# ---------------------------------------------------------------------------
# 环境探测
# ---------------------------------------------------------------------------
def host_script_path() -> str:
    """返回 ``pb/ocr_host.ps1`` 的绝对路径（不校验是否存在）。"""
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "ocr_host.ps1")


def find_powershell() -> str | None:
    """查找可用的 Windows PowerShell 可执行文件。

    优先 ``PROMPTBRIDGE_POWERSHELL`` 环境变量，其次 PATH，再次系统固定路径，
    最后尝试 PowerShell 7 (``pwsh``，作为兜底——本项目以 5.1 实测为准）。
    找不到返回 ``None``。
    """
    env = os.environ.get("PROMPTBRIDGE_POWERSHELL")
    if env and os.path.isfile(env):
        return env
    found = shutil.which("powershell.exe") or shutil.which("powershell")
    if found:
        return found
    for cand in _PS_CANDIDATES:
        if os.path.isfile(cand):
            return cand
    return shutil.which("pwsh")


_TMP_DIR_CACHE: str | None = None


def _tmp_dir() -> str:
    """OCR 临时 PNG 目录（项目内，保证可写；不依赖系统 tempfile）。"""
    global _TMP_DIR_CACHE
    if _TMP_DIR_CACHE:
        return _TMP_DIR_CACHE
    candidates = []
    try:
        from .paths import SHOTS_DIR  # 延迟导入，便于单独调试本模块

        candidates.append(os.path.join(SHOTS_DIR, "ocr_tmp"))
    except Exception:  # noqa: BLE001 - paths 不可用时退化为包内 data 目录
        pass
    candidates.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "shots", "ocr_tmp"))
    for cand in candidates:
        try:
            cand = os.path.abspath(cand)
            os.makedirs(cand, exist_ok=True)
            probe = os.path.join(cand, ".write_test")
            with open(probe, "wb") as fh:
                fh.write(b"ok")
            os.remove(probe)
            _TMP_DIR_CACHE = cand
            return cand
        except OSError as exc:
            log.debug("OCR 临时目录不可用 %s: %s", cand, exc)
    raise OcrError("找不到可写入的 OCR 临时目录（data/shots 不可写，请检查项目权限）")


# ---------------------------------------------------------------------------
# OCR 客户端
# ---------------------------------------------------------------------------
class OCR:
    """常驻 PowerShell + WinRT 的 OCR 客户端（线程安全，可被多次 read）。

    参数：
        lang: OCR 语言标签，默认 ``"zh-Hans-CN"``；引擎不可用时宿主自动回退用户语言。
        host_script: 自定义 ocr_host.ps1 路径，默认同目录脚本。
    属性：
        lang: 当前语言标签。
        engine_max_dim: 宿主报告的引擎单边像素上限（未启动为 0）。
        ready: 宿主是否已完成握手。
    异常：构造不启动进程、不抛异常；调用 :meth:`read` 时才可能抛 :class:`OcrError`。
    """

    def __init__(
        self,
        lang: str = "zh-Hans-CN",
        host_script: str | None = None,
        *,
        max_dim: int = MAX_IMAGE_DIM,
        request_timeout_ms: int = REQUEST_TIMEOUT_MS,
        startup_timeout_ms: int = STARTUP_TIMEOUT_MS,
    ) -> None:
        self.lang = lang or "zh-Hans-CN"
        self.host_script = host_script or host_script_path()
        self.max_dim = int(max_dim)
        self.request_timeout_ms = int(request_timeout_ms)
        self.startup_timeout_ms = int(startup_timeout_ms)

        self.engine_max_dim = 0
        self.ready = False

        self._lock = threading.RLock()
        self._proc: subprocess.Popen | None = None
        self._stdout_q: queue.Queue = queue.Queue()
        self._stderr_tail: deque = deque(maxlen=80)
        self._threads: list[threading.Thread] = []
        self._req_id = 0
        self._closed = False
        self._start_error: str | None = None

    # -- 生命周期 ---------------------------------------------------------
    def _start(self) -> None:
        """启动宿主并完成握手（调用方需持有 self._lock）。"""
        ps = find_powershell()
        if not ps:
            raise OcrError("找不到 powershell.exe（Windows OCR 需要 Windows PowerShell 5.1）")
        if not os.path.isfile(self.host_script):
            raise OcrError(f"OCR 宿主脚本不存在：{self.host_script}")
        cmd = [
            ps,
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            self.host_script,
            "-DefaultLang",
            self.lang,
        ]
        log.debug("启动 OCR 宿主：%s", " ".join(cmd))
        try:
            self._proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=_CREATE_NO_WINDOW,
            )
        except OSError as exc:
            raise OcrError(f"启动 OCR 宿主失败：{exc}") from exc
        self._stdout_q = queue.Queue()
        self._stderr_tail.clear()
        self._threads = [
            threading.Thread(target=self._pump_stdout, name="pb-ocr-stdout", daemon=True),
            threading.Thread(target=self._pump_stderr, name="pb-ocr-stderr", daemon=True),
        ]
        for t in self._threads:
            t.start()

        # 握手：宿主初始化完成后写第一行 {"id":0,...,"ready":true}
        started = time.monotonic()
        deadline = started + self.startup_timeout_ms / 1000.0
        while True:
            remaining = max(0.05, deadline - time.monotonic())
            try:
                line = self._stdout_q.get(timeout=remaining)
            except queue.Empty:
                self._kill_locked("启动超时")
                raise OcrError(
                    f"OCR 宿主启动超时（>{self.startup_timeout_ms}ms），已终止。stderr: {self._stderr_text()}"
                )
            if line is None:
                self._kill_locked("宿主提前退出")
                raise OcrError(f"OCR 宿主启动失败（进程退出码 {self._proc.returncode}）：{self._stderr_text()}")
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                log.debug("忽略非 JSON 输出：%r", line[:200])
                continue
            if not msg.get("ready") and not msg.get("fatal"):
                continue
            if not msg.get("ok"):
                err = msg.get("error") or self._stderr_text()
                self._kill_locked("初始化失败")
                raise OcrError(f"OCR 初始化失败：{err}")
            self.engine_max_dim = int(msg.get("max_dim") or 0)
            self.ready = True
            self._start_error = None
            log.info(
                "OCR 宿主就绪（lang=%s, max_dim=%s, 启动 %dms）",
                msg.get("lang", self.lang),
                self.engine_max_dim,
                int((time.monotonic() - started) * 1000),
            )
            return

    def _pump_stdout(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            self._stdout_q.put(None)
            return
        try:
            while True:
                raw = proc.stdout.readline()
                if not raw:
                    break
                text = raw.decode("utf-8", "replace").rstrip("\r\n")
                if text:
                    if text.lstrip().startswith("{") or text.lstrip().startswith("["):
                        self._stdout_q.put(text)
                    else:
                        log.debug("OCR 宿主 stdout 非 JSON：%r", text[:300])
        except (OSError, ValueError) as exc:
            log.debug("OCR stdout 读取结束：%s", exc)
        finally:
            self._stdout_q.put(None)

    def _pump_stderr(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        try:
            for raw in iter(proc.stderr.readline, b""):
                text = raw.decode("utf-8", "replace").rstrip("\r\n")
                if text:
                    self._stderr_tail.append(text)
                    log.debug("ocr_host: %s", text)
        except (OSError, ValueError):
            pass

    def _stderr_text(self) -> str:
        """返回 stderr 末尾若干行（用于错误消息）。"""
        return " | ".join(list(self._stderr_tail)[-8:]) or "(无 stderr 输出)"

    def _kill_locked(self, reason: str, level: int = logging.WARNING) -> None:
        """杀掉宿主进程（调用方持有 self._lock）。"""
        self.ready = False
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        log.log(level, "终止 OCR 宿主：%s", reason)
        try:
            if proc.poll() is None:
                proc.kill()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
        except OSError as exc:
            log.debug("终止 OCR 宿主时出错：%s", exc)
        for t in self._threads:
            if t.is_alive() and t is not threading.current_thread():
                t.join(timeout=0.4)
        self._threads = []
        # 关闭管道文件句柄，避免 ResourceWarning（进程已退出，读线程也已结束）
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            try:
                if stream is not None:
                    stream.close()
            except (OSError, ValueError):
                pass

    def _alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None and self.ready

    def _ensure_started(self) -> None:
        with self._lock:
            if self._closed:
                raise OcrError("OCR 客户端已关闭（close() 之后不可再调用 read）")
            if self._alive():
                return
            if self._proc is not None:
                self._kill_locked("宿主状态异常，重启")
            self._start()

    def close(self) -> None:
        """发送关闭指令并终止宿主；可重复调用，不抛异常。"""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            proc = self._proc
            if proc is not None and proc.poll() is None:
                try:
                    self._write_request_locked({"id": 0, "op": "close"})
                except OcrError:
                    pass
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
            self._kill_locked("close()", level=logging.DEBUG)
            self._closed = True
            log.debug("OCR 客户端已关闭")

    def __enter__(self) -> "OCR":
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()

    def __del__(self):  # pragma: no cover - 兜底清理
        try:
            self.close()
        except Exception:  # noqa: BLE001
            pass

    # -- 请求 -------------------------------------------------------------
    def _write_request_locked(self, payload: dict) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise OcrError("OCR 宿主进程不可用")
        try:
            proc.stdin.write((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
            proc.stdin.flush()
        except (BrokenPipeError, OSError, ValueError) as exc:
            self._kill_locked("写入请求失败")
            raise OcrError(f"与 OCR 宿主通信失败：{exc}") from exc

    def _request(self, payload: dict, timeout_ms: int | None = None) -> dict:
        """发送一条请求并等待同 id 响应；超时杀宿主并抛 :class:`OcrError`。"""
        timeout_ms = int(timeout_ms or self.request_timeout_ms)
        with self._lock:
            self._ensure_started()
            self._req_id += 1
            rid = self._req_id
            req = dict(payload)
            req["id"] = rid
            self._write_request_locked(req)
            deadline = time.monotonic() + timeout_ms / 1000.0
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._kill_locked(f"请求超时（>{timeout_ms}ms, op={payload.get('op')}）")
                    raise OcrError(
                        f"OCR 处理超时（>{timeout_ms}ms），已自动重启宿主。stderr: {self._stderr_text()}"
                    )
                try:
                    line = self._stdout_q.get(timeout=remaining)
                except queue.Empty:
                    continue
                if line is None:
                    self._kill_locked("宿主在请求期间退出")
                    raise OcrError(f"OCR 宿主进程异常退出：{self._stderr_text()}")
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    log.debug("忽略非 JSON 响应：%r", line[:200])
                    continue
                if int(msg.get("id", -1) or -1) != rid:
                    # 启动握手行等残留响应，丢弃
                    continue
                return msg

    def ping(self) -> dict:
        """向宿主发 ping，返回 ``{"ok","pid","lang","elapsed_ms"}``。

        异常：宿主不可用/超时抛 :class:`OcrError`。
        """
        return self._request({"op": "ping"}, timeout_ms=min(self.request_timeout_ms, 8000))

    # -- 识别 -------------------------------------------------------------
    def _materialize(self, image_or_path) -> tuple[str, bool]:
        """把入参转成待识别的 PNG 路径。返回 ``(path, is_temp)``。"""
        max_dim = self.max_dim or MAX_IMAGE_DIM
        if isinstance(image_or_path, (str, os.PathLike)):
            path = os.fspath(image_or_path)
            if not os.path.isfile(path):
                raise OcrError(f"图片不存在或不可读：{path}")
            # 尺寸超上限时缩放后再识别（引擎硬限制）
            try:
                with Image.open(path) as im:
                    width, height = im.size
                    if max(width, height) > max_dim:
                        scale = max_dim / float(max(width, height))
                        out = im.convert("RGB").resize(
                            (max(1, int(width * scale)), max(1, int(height * scale))),
                            Image.LANCZOS,
                        )
            except OcrError:
                raise
            except Exception:  # noqa: BLE001 - 打不开就交给宿主报错
                return path, False
            if max(width, height) <= max_dim:
                return path, False
            tmp_path = self._temp_png_path()
            out.save(tmp_path, "PNG")
            return tmp_path, True

        if isinstance(image_or_path, (bytes, bytearray)):
            try:
                from io import BytesIO

                with Image.open(BytesIO(bytes(image_or_path))) as im:
                    img = im.convert("RGB").copy()
            except Exception as exc:  # noqa: BLE001
                raise OcrError(f"无法解析图片字节：{exc}") from exc
        elif isinstance(image_or_path, Image.Image):
            img = image_or_path.convert("RGB")
        else:
            raise OcrError(f"不支持的图片参数类型：{type(image_or_path).__name__}")

        width, height = img.size
        if width <= 0 or height <= 0:
            raise OcrError(f"图片尺寸无效：{width}x{height}")
        if max(width, height) > max_dim:
            scale = max_dim / float(max(width, height))
            img = img.resize((max(1, int(width * scale)), max(1, int(height * scale))), Image.LANCZOS)
        tmp_path = self._temp_png_path()
        try:
            img.save(tmp_path, "PNG")
        except Exception as exc:  # noqa: BLE001
            raise OcrError(f"保存 OCR 临时图片失败：{exc}") from exc
        return tmp_path, True

    @staticmethod
    def _temp_png_path() -> str:
        return os.path.join(_tmp_dir(), f"ocr_{os.getpid()}_{uuid.uuid4().hex[:12]}.png")

    def read(self, image_or_path, *, timeout_ms: int | None = None) -> dict:
        """识别一张图片。

        参数：
            image_or_path: ``str``/``os.PathLike`` 路径，或 ``PIL.Image.Image``，或 PNG/JPEG 字节。
            timeout_ms: 本次超时（默认 :data:`REQUEST_TIMEOUT_MS`）。
        返回：``{"text": str,
                   "lines": [{"text","x","y","w","h"}],   # 行，坐标为图片像素
                   "words": [{"text","x","y","w","h"}],   # 词，坐标为图片像素
                   "elapsed_ms": int,
                   "size": {"width","height"},            # 实际识别图片尺寸
                   "scale": float,                        # 识别图 / 传入原图 比例
                   "lang": str}``
        异常：
            - 图片不存在/无法解析 → :class:`OcrError`（中文）；
            - 宿主超时/崩溃 → :class:`OcrError`（已自动重启，下一次调用可继续）。
        """
        if image_or_path is None:
            raise OcrError("OCR.read 收到空图片")
        orig_size = None
        if isinstance(image_or_path, Image.Image):
            orig_size = image_or_path.size
        elif isinstance(image_or_path, (bytes, bytearray)):
            try:
                from io import BytesIO

                with Image.open(BytesIO(bytes(image_or_path))) as im:
                    orig_size = im.size
            except Exception:  # noqa: BLE001
                orig_size = None

        path, is_temp = self._materialize(image_or_path)
        try:
            resp = self._request(
                {"op": "read", "path": path, "lang": self.lang, "max_dim": self.max_dim},
                timeout_ms=timeout_ms,
            )
        finally:
            if is_temp:
                try:
                    os.remove(path)
                except OSError:
                    pass
        if not resp.get("ok"):
            raise OcrError(f"OCR 失败：{resp.get('error') or '未知错误'}")
        text = resp.get("text") or ""
        lines = resp.get("lines") or []
        words = resp.get("words") or []
        size = resp.get("size") or {}
        proc_size = (int(size.get("width") or 0), int(size.get("height") or 0))
        scale = 1.0
        if orig_size and proc_size[0] > 0 and orig_size[0] > 0:
            scale = orig_size[0] / float(proc_size[0])
        return {
            "text": text,
            "lines": lines,
            "words": words,
            "elapsed_ms": int(resp.get("elapsed_ms") or 0),
            "size": {"width": proc_size[0], "height": proc_size[1]},
            "scale": scale,
            "lang": resp.get("lang") or self.lang,
        }


# ---------------------------------------------------------------------------
# 单例 / 可用性
# ---------------------------------------------------------------------------
_OCR_CACHE: dict[str, OCR] = {}
_OCR_LOCK = threading.RLock()
_AVAILABLE_CACHE: dict | None = None
_AVAILABLE_AT = 0.0
_AVAILABLE_TTL_S = 30.0


def get_ocr(lang: str = "zh-Hans-CN") -> OCR:
    """取指定语言的 OCR 单例（懒启动，线程安全）。

    参数：lang 语言标签，默认 ``"zh-Hans-CN"``。
    返回：共享的 :class:`OCR` 实例；首次 ``read`` 时才真正启动宿主。
    """
    key = lang or "zh-Hans-CN"
    with _OCR_LOCK:
        inst = _OCR_CACHE.get(key)
        if inst is None or getattr(inst, "_closed", False):
            inst = OCR(key)
            _OCR_CACHE[key] = inst
        return inst


def close_all() -> None:
    """关闭并清理所有 OCR 单例（服务退出时调用）。"""
    with _OCR_LOCK:
        items = list(_OCR_CACHE.values())
        _OCR_CACHE.clear()
    for inst in items:
        try:
            inst.close()
        except Exception as exc:  # noqa: BLE001
            log.debug("关闭 OCR 实例失败：%s", exc)


atexit.register(close_all)


def available(force: bool = False) -> dict:
    """检查 OCR（Windows.Media.Ocr）是否可用。

    参数：force=True 时忽略 30s 缓存重新探测。
    返回：``{"ok": bool, "lang": str, "error": str|None, "elapsed_ms": int}``。
          探测方式：启动/复用默认 OCR 宿主并 ping（首次约 0.5s，之后走缓存）。
    """
    global _AVAILABLE_CACHE, _AVAILABLE_AT
    now = time.monotonic()
    if not force and _AVAILABLE_CACHE is not None and (now - _AVAILABLE_AT) < _AVAILABLE_TTL_S:
        return dict(_AVAILABLE_CACHE)
    started = time.monotonic()
    result = {"ok": False, "lang": "zh-Hans-CN", "error": None, "elapsed_ms": 0}
    try:
        inst = get_ocr("zh-Hans-CN")
        info = inst.ping()
        result["lang"] = info.get("lang") or inst.lang
        result["ok"] = True
        result["engine_max_dim"] = inst.engine_max_dim
    except OcrError as exc:
        result["error"] = str(exc)
    except Exception as exc:  # noqa: BLE001 - 任何意外都转成可读错误
        result["error"] = f"OCR 探测异常：{exc}"
    result["elapsed_ms"] = int((time.monotonic() - started) * 1000)
    _AVAILABLE_CACHE = dict(result)
    _AVAILABLE_AT = time.monotonic()
    return result
