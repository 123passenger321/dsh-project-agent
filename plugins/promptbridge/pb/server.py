"""HTTP 传输层（服务与存储模块 C）。

职责边界（契约 §4.7 / §4.8）：
* 静态文件托管：`static/` → `/`（`/` → index.html，`/demo/` → demo.html）。
* JSON API：所有 `/api/*`（除 `/api/events`）交给 `pb.api.APP.dispatch(...)`。
* SSE：`GET /api/events?session=...`，`text/event-stream`，每条 `data: {json}\\n\\n`，
  每 15s 一条注释心跳；订阅者集合线程安全；客户端断开自动清理。
* `broadcast(event)` 供引擎/业务层广播事件（线程安全，自动补 ts/type）。
* 端口占用（Windows WinError 10048）自动 +1 重试，最多 20 次。
* 所有 JSON 响应：UTF-8、ensure_ascii=False、`Cache-Control: no-store`，并带 CORS。
"""
from __future__ import annotations

import errno
import json
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, unquote, urlsplit

from . import paths

# 模块级常量：测试可 monkeypatch pb.server.STATIC_DIR
STATIC_DIR = paths.STATIC_DIR

# 请求体上限（防止误传超大 JSON 撑爆内存）
MAX_BODY_BYTES = 32 * 1024 * 1024

# SSE 心跳间隔（秒）
SSE_HEARTBEAT_S = 15.0

# 每个订阅者的积压事件上限（慢客户端丢最老事件，避免无限涨内存）
SSE_QUEUE_LIMIT = 2000

# HTTP 状态行用 HTTP/1.1（响应一律带 Content-Length 或 Connection: close）
PROTOCOL_VERSION = "HTTP/1.1"

_VERSION = paths.VERSION


# ---------------------------------------------------------------- SSE 工具
def sse_frame(payload: Any) -> str:
    """把任意 payload 编码成一条 SSE 帧。

    * dict / list → `data: {json}\\n\\n`（ensure_ascii=False，单行）
    * str 若已是 SSE 语法（`data:` / `:` / `event:` / `id:` / `retry:` 开头）→ 原样补足空行
    * 其它 → `data: <文本>\\n\\n`（多行会逐行加 data: 前缀）
    """
    if isinstance(payload, (dict, list)):
        return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
    if isinstance(payload, (bytes, bytearray)):
        payload = bytes(payload).decode("utf-8", "replace")
    if isinstance(payload, str):
        text = payload
    else:
        text = json.dumps(payload, ensure_ascii=False)
    if text.startswith(("data:", ": ", ":\n", "event:", "id:", "retry:")):
        return text if text.endswith("\n\n") else text.rstrip("\n") + "\n\n"
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    return "".join(f"data: {line}\n" for line in lines) + "\n"


class SSEHub:
    """线程安全的 SSE 订阅者集合（server 侧广播中心）。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subs: set["_Subscriber"] = set()

    def subscribe(self, session_id: Optional[str]) -> "_Subscriber":
        sub = _Subscriber(session_id)
        with self._lock:
            self._subs.add(sub)
        return sub

    def unsubscribe(self, sub: "_Subscriber") -> None:
        with self._lock:
            self._subs.discard(sub)
        sub.close()

    def publish(self, event: dict) -> None:
        sid = event.get("session_id")
        with self._lock:
            subs = list(self._subs)
        for sub in subs:
            if sub.session_id is None or not sid or sid == sub.session_id:
                sub.put(event)

    def count(self) -> int:
        with self._lock:
            return len(self._subs)

    def wake_all(self) -> None:
        """唤醒所有 wait（用于服务停止时快速释放连接线程）。"""
        with self._lock:
            subs = list(self._subs)
        for sub in subs:
            sub.wake()


class _Subscriber:
    """一个 SSE 连接的待发队列。"""

    def __init__(self, session_id: Optional[str]) -> None:
        self.session_id = session_id or None
        self.queue: list[dict] = []
        self.cond = threading.Condition()
        self.closed = False

    def put(self, event: dict) -> None:
        with self.cond:
            if self.closed:
                return
            if len(self.queue) >= SSE_QUEUE_LIMIT:
                del self.queue[: len(self.queue) - SSE_QUEUE_LIMIT + 1]
            self.queue.append(event)
            self.cond.notify_all()

    def wait(self, timeout: float) -> list[dict]:
        with self.cond:
            if not self.queue and not self.closed:
                self.cond.wait(timeout)
            pending, self.queue = self.queue, []
            return pending

    def wake(self) -> None:
        with self.cond:
            self.cond.notify_all()

    def close(self) -> None:
        with self.cond:
            self.closed = True
            self.cond.notify_all()


HUB = SSEHub()


def broadcast(event: dict) -> None:
    """广播一条事件给所有 SSE 订阅者（引擎/业务层调用入口，线程安全）。"""
    if not isinstance(event, dict):
        event = {"type": "event", "data": event}
    ev = dict(event)
    ev.setdefault("type", "event")
    ev.setdefault("ts", round(time.time(), 3))
    HUB.publish(ev)


# ---------------------------------------------------------------- API 对接
def _get_app() -> Any:
    """返回由 pb/api.py 提供的 APP（可能为 None）。"""
    return APP


def _bind_app(app: Any) -> None:
    """若 api.py 提供了 bind_broadcast，把 server.broadcast 注入给它。"""
    if app is None:
        return
    bind = getattr(app, "bind_broadcast", None)
    if callable(bind):
        try:
            bind(broadcast)
        except Exception:  # pragma: no cover - 防御性
            traceback.print_exc()


# ---------------------------------------------------------------- HTTP 处理
_CT_JSON = "application/json; charset=utf-8"
_CT_HTML = "text/html; charset=utf-8"
_CT_TEXT = "text/plain; charset=utf-8"

_EXTRA_TYPES = {
    ".html": _CT_HTML,
    ".htm": _CT_HTML,
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": _CT_JSON,
    ".map": _CT_JSON,
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".ttc": "font/collection",
    ".otf": "font/otf",
    ".txt": _CT_TEXT,
    ".md": "text/markdown; charset=utf-8",
    ".wasm": "application/wasm",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
}

_CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With, Accept, Origin",
    "Access-Control-Max-Age": "86400",
}


class _BodyTooLarge(Exception):
    pass


def _guess_content_type(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext in _EXTRA_TYPES:
        return _EXTRA_TYPES[ext]
    import mimetypes

    guess, _ = mimetypes.guess_type(path)
    if not guess:
        return "application/octet-stream"
    if guess.startswith("text/") and "charset" not in guess:
        return guess + "; charset=utf-8"
    return guess


class PBRequestHandler(BaseHTTPRequestHandler):
    """PromptBridge 的唯一 HTTP handler。"""

    server_version = f"PromptBridge/{_VERSION}"
    sys_version = ""
    protocol_version = PROTOCOL_VERSION

    # ---- 日志：常规请求静默（SSE 长连接会刷屏），错误写 stderr
    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        return

    def log_error(self, fmt: str, *args: Any) -> None:  # noqa: A003
        try:
            sys.stderr.write("[pb.http] " + (fmt % args) + "\n")
        except Exception:
            pass

    # ---- HTTP 方法
    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle("HEAD")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._handle("PUT")

    def do_PATCH(self) -> None:  # noqa: N802
        self._handle("PATCH")

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle("DELETE")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send_preflight()

    # ---- 总入口
    def _handle(self, method: str) -> None:
        try:
            parsed = urlsplit(self.path)
            path = unquote(parsed.path or "/")
            if not path.startswith("/"):
                path = "/" + path
            query = {
                key: values[-1]
                for key, values in parse_qs(parsed.query, keep_blank_values=True).items()
            }
            if path == "/api/events":
                if method != "GET":
                    self._send_json(405, {"ok": False, "error": "SSE 只支持 GET"})
                    return
                self._handle_sse(query)
                return
            if path == "/api" or path.startswith("/api/"):
                self._handle_api(method, path, query)
                return
            if method in ("GET", "HEAD"):
                self._handle_static(path, head=(method == "HEAD"))
                return
            self._send_json(405, {"ok": False, "error": f"不支持的请求方法：{method}"})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except Exception:
            traceback.print_exc()
            try:
                self._send_json(500, {"ok": False, "error": "服务器内部错误"})
            except Exception:
                self.close_connection = True

    # ---- API
    def _handle_api(self, method: str, path: str, query: dict) -> None:
        try:
            body = self._read_body()
        except _BodyTooLarge:
            self.close_connection = True
            self._send_json(413, {"ok": False, "error": "请求体过大"})
            return
        except OSError:
            self.close_connection = True
            return

        app = _get_app()
        if app is None or not hasattr(app, "dispatch"):
            self._send_json(
                503,
                {"ok": False, "error": "API 未就绪：pb/api.py 未提供（APP=None）"},
            )
            return

        headers = {str(k).lower(): str(v) for k, v in self.headers.items()}
        try:
            result = app.dispatch(method, path, query, body, headers)
        except Exception as exc:  # dispatch 应自行兜底，这里再兜一层
            traceback.print_exc()
            self._send_json(
                500,
                {"ok": False, "error": f"dispatch 异常：{type(exc).__name__}: {exc}"},
            )
            return

        if not isinstance(result, (tuple, list)) or len(result) != 3:
            self._send_json(
                500, {"ok": False, "error": "dispatch 返回值必须是 (status, headers, body)"}
            )
            return
        status, resp_headers, payload = result
        try:
            status = int(status)
        except (TypeError, ValueError):
            status = 500
        try:
            self._send_payload(status, resp_headers, payload)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True

    def _read_body(self) -> bytes:
        transfer_encoding = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in transfer_encoding:
            return self._read_chunked()
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length) if raw_length else 0
        except (TypeError, ValueError):
            length = 0
        if length <= 0:
            return b""
        if length > MAX_BODY_BYTES:
            raise _BodyTooLarge()
        data = self.rfile.read(length)
        return data or b""

    def _read_chunked(self) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            line = self.rfile.readline(1024)
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                size = int(line.split(b";", 1)[0], 16)
            except ValueError:
                break
            if size <= 0:
                # 吃掉 trailer
                while True:
                    trailer = self.rfile.readline(1024)
                    if trailer in (b"\r\n", b"\n", b""):
                        break
                break
            total += size
            if total > MAX_BODY_BYTES:
                raise _BodyTooLarge()
            chunks.append(self.rfile.read(size))
            self.rfile.read(2)  # CRLF
        return b"".join(chunks)

    # ---- SSE
    def _handle_sse(self, query: dict) -> None:
        session_id = (query.get("session") or "").strip() or None
        app = _get_app()
        if app is None:
            self._send_json(
                503,
                {"ok": False, "error": "API 未就绪：pb/api.py 未提供（APP=None）"},
            )
            return

        self.close_connection = True
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

        sub = HUB.subscribe(session_id)
        unsubscribe = None
        try:
            # 可选钩子：api.py 可借此补发历史事件 / 初始 status
            subscribe_fn = getattr(app, "sse_subscribe", None)
            if callable(subscribe_fn):
                try:
                    unsubscribe = subscribe_fn(session_id, self._make_writer())
                    if not callable(unsubscribe):
                        unsubscribe = None
                except Exception:
                    traceback.print_exc()

            if not self._write_raw(": connected\n\n"):
                return

            while not self._server_stopping():
                pending = sub.wait(SSE_HEARTBEAT_S)
                if self._server_stopping():
                    break
                if not pending:
                    if not self._write_raw(": ping\n\n"):
                        break
                    continue
                ok = True
                for ev in pending:
                    if not self._write_frame(ev):
                        ok = False
                        break
                if not ok:
                    break
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except OSError:
            pass
        finally:
            if unsubscribe is not None:
                try:
                    unsubscribe()
                except Exception:
                    pass
            HUB.unsubscribe(sub)
            self.close_connection = True

    def _server_stopping(self) -> bool:
        event = getattr(self.server, "stop_event", None)
        return bool(event is not None and event.is_set())

    def _make_writer(self) -> Callable[[Any], bool]:
        """交给 api.py 的 write 回调：payload 可以是 dict / str / bytes。"""

        def write(payload: Any) -> bool:
            return self._write_frame(payload)

        return write

    def _write_frame(self, payload: Any) -> bool:
        try:
            frame = sse_frame(payload)
        except (TypeError, ValueError):
            frame = sse_frame({"type": "error", "error": "事件无法序列化"})
        return self._write_raw(frame)

    def _write_raw(self, text: str) -> bool:
        try:
            self.wfile.write(text.encode("utf-8"))
            self.wfile.flush()
            return True
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return False

    # ---- 静态文件
    def _handle_static(self, path: str, head: bool = False) -> None:
        root = os.path.realpath(STATIC_DIR)
        if not os.path.isdir(root):
            self._send(
                404,
                "静态前端尚未生成（static/ 目录不存在）".encode("utf-8"),
                {"Content-Type": _CT_TEXT},
                head=head,
            )
            return

        rel = path.replace("\\", "/").lstrip("/")
        if rel in ("", "/"):
            rel = "index.html"
        elif rel in ("demo", "demo/"):
            rel = "demo.html"
        elif rel.endswith("/"):
            rel += "index.html"

        candidate = os.path.realpath(os.path.join(root, *[p for p in rel.split("/") if p]))
        try:
            if os.path.commonpath([candidate, root]) != root:
                self._send(403, "禁止访问".encode("utf-8"), {"Content-Type": _CT_TEXT}, head=head)
                return
        except ValueError:
            self._send(403, "禁止访问".encode("utf-8"), {"Content-Type": _CT_TEXT}, head=head)
            return

        if os.path.isdir(candidate):
            candidate = os.path.join(candidate, "index.html")
        if not os.path.isfile(candidate):
            if path == "/favicon.ico":
                self._send(204, b"", {})
                return
            self._send(
                404,
                f"资源不存在：{path}".encode("utf-8"),
                {"Content-Type": _CT_TEXT},
                head=head,
            )
            return

        try:
            with open(candidate, "rb") as fh:
                data = fh.read()
        except OSError:
            self._send(500, "读取静态资源失败".encode("utf-8"), {"Content-Type": _CT_TEXT}, head=head)
            return

        self._send(
            200,
            data,
            {
                "Content-Type": _guess_content_type(candidate),
                "Cache-Control": "no-cache",
            },
            head=head,
        )

    # ---- 响应原语
    def _send_json(self, status: int, obj: Any, extra_headers: Optional[dict] = None) -> None:
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {"Content-Type": _CT_JSON, "Cache-Control": "no-store"}
        if extra_headers:
            headers.update({str(k): str(v) for k, v in extra_headers.items()})
        self._send(status, body, headers)

    def _send_payload(self, status: int, headers: Any, payload: Any) -> None:
        resp_headers: dict[str, str] = {}
        lower: set[str] = set()
        if isinstance(headers, dict):
            for key, value in headers.items():
                key = str(key)
                resp_headers[key] = str(value)
                lower.add(key.lower())

        if isinstance(payload, (dict, list)):
            body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if "content-type" not in lower:
                resp_headers["Content-Type"] = _CT_JSON
        elif isinstance(payload, bytes):
            body = payload
        elif isinstance(payload, bytearray):
            body = bytes(payload)
        elif payload is None:
            body = b""
        elif isinstance(payload, str):
            body = payload.encode("utf-8")
        else:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            if "content-type" not in lower:
                resp_headers["Content-Type"] = _CT_JSON

        if "cache-control" not in lower:
            resp_headers["Cache-Control"] = "no-store"
        self._send(status, body, resp_headers)

    def _send_preflight(self) -> None:
        headers = dict(_CORS_HEADERS)
        headers["Cache-Control"] = "no-store"
        self._send(204, b"", headers)

    def _send(
        self,
        status: int,
        body: bytes = b"",
        headers: Optional[dict] = None,
        head: bool = False,
    ) -> None:
        try:
            status = int(status)
        except (TypeError, ValueError):
            status = 500
        if not isinstance(body, (bytes, bytearray)):
            body = str(body).encode("utf-8")
        body = bytes(body)

        out: dict[str, str] = {}
        for key, value in (headers or {}).items():
            out[str(key)] = str(value)
        lower = {key.lower() for key in out}

        no_body_status = status in (204, 304)
        if no_body_status:
            body = b""
        elif "content-length" not in lower:
            out["Content-Length"] = str(len(body))
        if "access-control-allow-origin" not in lower:
            out["Access-Control-Allow-Origin"] = "*"
        if status >= 400 and "cache-control" not in lower:
            out["Cache-Control"] = "no-store"

        try:
            self.send_response(status)
            for key, value in out.items():
                self.send_header(key, value)
            self.end_headers()
            if body and not head:
                self.wfile.write(body)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True


# ---------------------------------------------------------------- 服务器
class PromptBridgeServer(ThreadingHTTPServer):
    """带 hub / 停止标记的 ThreadingHTTPServer。"""

    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[PBRequestHandler],
        hub: SSEHub,
    ) -> None:
        self.hub = hub
        self.stop_event = threading.Event()
        super().__init__(server_address, handler_cls)

    def handle_error(self, request: Any, client_address: Any) -> None:
        """客户端异常断开（RST/管道关闭）是常态，不打整段 traceback。"""
        exc = sys.exc_info()[1]
        if isinstance(
            exc,
            (
                ConnectionResetError,
                ConnectionAbortedError,
                BrokenPipeError,
                TimeoutError,
            ),
        ):
            return
        super().handle_error(request, client_address)


def _is_addr_in_use(exc: OSError) -> bool:
    """判断是否端口占用（Windows: WinError 10048 / WSAEADDRINUSE）。"""
    codes = {getattr(exc, "errno", None), getattr(exc, "winerror", None)}
    return bool(codes & {errno.EADDRINUSE, 10048, 10013})


def build_server(
    port: int = 0, host: str = "127.0.0.1"
) -> tuple[ThreadingHTTPServer, int]:
    """构建（但不启动）HTTP 服务器。

    端口被占用时从 port 起自动 +1 重试，最多 20 次。返回 (server, 实际端口)。
    """
    _bind_app(_get_app())
    try:
        start = int(port or 0)
    except (TypeError, ValueError):
        start = 0
    start = max(0, min(65535, start))
    attempts = 1 if start == 0 else 20
    last_error: Optional[OSError] = None

    for offset in range(attempts):
        candidate = start + offset
        if candidate > 65535:
            break
        try:
            httpd = PromptBridgeServer((host, candidate), PBRequestHandler, HUB)
            return httpd, int(httpd.server_address[1])
        except OSError as exc:
            last_error = exc
            if offset >= attempts - 1:
                break
            if not _is_addr_in_use(exc):
                raise

    raise last_error or OSError("无法绑定监听端口")


def serve(port: int = 0) -> None:
    """启动服务并阻塞（Ctrl+C 退出）。"""
    paths.ensure_dirs()
    httpd, actual_port = build_server(port)
    host = httpd.server_address[0]
    display_host = "127.0.0.1" if host in ("0.0.0.0", "", "::") else host
    print(
        f"PromptBridge 服务已启动：http://{display_host}:{actual_port}/   "
        f"(API: /api/health)",
        flush=True,
    )
    try:
        httpd.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("\n收到中断，正在停止服务…", flush=True)
    finally:
        httpd.stop_event.set()
        HUB.wake_all()
        try:
            httpd.server_close()
        except Exception:
            pass


# ---------------------------------------------------------------- API 导入（放最后，避免循环导入问题）
try:  # run.py 以项目根为 sys.path 启动
    from pb.api import APP  # type: ignore  # noqa: E402
except Exception:  # pragma: no cover - 首次开发阶段 api.py 可能不存在
    try:
        from .api import APP  # type: ignore  # noqa: E402
    except Exception:
        APP = None  # type: ignore[assignment]

_bind_app(APP)


if __name__ == "__main__":  # pragma: no cover
    serve(0)
