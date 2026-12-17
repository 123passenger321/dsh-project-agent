"""切换窗口/页面后的防误触：2 秒内吞掉真人输入，放行本程序合成的事件。

为什么需要
----------
桌面 AI 车道要先把目标窗口抢到前台再打字。用户此时手可能还在鼠标/键盘上：
一次残留点击或按键就会落到刚被激活的窗口里，把正在输入的内容搞乱，或者
把焦点从输入框抢走，表现为「提示词没进去 / 发不出去 / 读到旧内容」。

语义
----
- ``arm(ms)`` 后在 ``ms`` 毫秒内（默认 2000）吞掉**真人**的鼠标按键、滚轮与
  键盘按下，放行：鼠标移动（指针不冻结）、鼠标按键抬起（避免卡键）、
  以及本程序自己 ``SendInput`` 合成的事件（``dwExtraInfo`` 带 LISU 标记，
  或系统标记为 injected）。
- 只装低级钩子，不改注册表、不做 ``BlockInput``：钩子装不上就明确报
  ``available=False``，绝不为了「挡住用户」冒把机器输入锁死的风险。
- 钩子跑在独立线程里，自带 Win32 消息泵；不依赖主线程是否在跑事件循环。

线程模型
--------
``{PROG} begin`` 启动一个 daemon 线程：``SetWindowsHookExW`` 装 WH_MOUSE_LL /
WH_KEYBOARD_LL，然后 ``GetMessageW`` 循环。回调里只做位运算与 ``CallNextHookEx``，
不抛异常、不记录日志（钩子有超时预算，绝不能在回调里做重活）。
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import logging
import os
import threading
import time
from typing import Optional

__all__ = ["InputGuard", "GUARD", "guard_ms_from_env"]

LOG = logging.getLogger("pb.guard")

# ---------------------------------------------------------------------------
# Win32 常量与签名
# ---------------------------------------------------------------------------
WH_KEYBOARD_LL = 13
WH_MOUSE_LL = 14

WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_RBUTTONDOWN = 0x0204
WM_RBUTTONUP = 0x0205
WM_MBUTTONDOWN = 0x0207
WM_MBUTTONUP = 0x0208
WM_MOUSEWHEEL = 0x020A
WM_MOUSEHWHEEL = 0x020E
MOUSE_EVENTS = {
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONUP,
    WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MOUSEWHEEL, WM_MOUSEHWHEEL,
}
MOUSE_BUTTON_UPS = {WM_LBUTTONUP, WM_RBUTTONUP, WM_MBUTTONUP}

LLMHF_INJECTED = 0x00000001
LLKHF_INJECTED = 0x00000010

# 本仓库合成事件统一带这个 dwExtraInfo 标记（'LISU'），便于与真人输入区分。
SYNTHETIC_EXTRA_INFO = 0x4C495355

user32 = ctypes.WinDLL("user32", use_last_error=True)


class MSLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [
        ("pt", wt.POINT),
        ("mouseData", ctypes.c_ulong),
        ("flags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ctypes.c_void_p),
    ]


class KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [
        ("vkCode", ctypes.c_ulong),
        ("scanCode", ctypes.c_ulong),
        ("flags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ctypes.c_void_p),
    ]


HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, ctypes.c_size_t, ctypes.c_ssize_t)

user32.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, ctypes.c_void_p, ctypes.c_ulong]
user32.SetWindowsHookExW.restype = ctypes.c_void_p
user32.CallNextHookEx.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_size_t, ctypes.c_ssize_t]
user32.CallNextHookEx.restype = ctypes.c_ssize_t
user32.UnhookWindowsHookEx.argtypes = [ctypes.c_void_p]
user32.UnhookWindowsHookEx.restype = wt.BOOL
user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), ctypes.c_void_p, wt.UINT, wt.UINT]
user32.GetMessageW.restype = wt.BOOL


def guard_ms_from_env(default: int = 2000) -> int:
    """环境变量 ``PB_GUARD_MS`` 覆盖默认防误触窗口；0 表示关闭。"""
    raw = (os.environ.get("PB_GUARD_MS") or "").strip()
    if not raw:
        return max(0, int(default))
    try:
        return max(0, int(float(raw)))
    except ValueError:
        return max(0, int(default))


class InputGuard:
    """低级钩子实现的输入防误触窗口。

    参数：
        default_ms: 默认防误触时长（毫秒），0 表示 ``arm()`` 直接不生效。
        log: 可选 logger；省略时用模块 logger。
    """

    def __init__(self, default_ms: int = 2000, log: Optional[logging.Logger] = None) -> None:
        self.default_ms = max(0, int(default_ms))
        self.log = log or LOG
        self._lock = threading.Lock()
        self._deadline = 0.0
        self._thread: Optional[threading.Thread] = None
        self._mouse_hook: Optional[int] = None
        self._key_hook: Optional[int] = None
        self._thread_id = 0
        self._ready = threading.Event()
        self._stopping = False
        self._available = False
        self._error: Optional[str] = None
        self._swallowed = 0
        self._last_swallow_at = 0.0
        self._mouse_proc = HOOKPROC(self._on_mouse)
        self._key_proc = HOOKPROC(self._on_key)

    # -- 对外 API ---------------------------------------------------------
    @property
    def available(self) -> bool:
        """钩子是否已成功安装（首次 ``arm()`` 后才可知）。"""
        return self._available

    def arm(self, ms: Optional[int] = None) -> bool:
        """开启（或延长）防误触窗口；返回钩子是否可用。"""
        duration = self.default_ms if ms is None else max(0, int(ms))
        if duration <= 0:
            return self._available
        if not self._ensure_thread():
            return False
        with self._lock:
            self._deadline = time.monotonic() + duration / 1000.0
        try:
            from .cursor import CURSOR
            CURSOR.show_for(duration)
        except Exception:  # noqa: BLE001 - 光标装饰失败不影响防误触
            pass
        return self._available

    def disarm(self) -> None:
        """立刻结束防误触窗口（钩子保留，等待下次 arm）。"""
        with self._lock:
            self._deadline = 0.0
        try:
            from .cursor import CURSOR
            CURSOR.restore()
        except Exception:  # noqa: BLE001
            pass

    def remaining_ms(self) -> int:
        with self._lock:
            left = self._deadline - time.monotonic()
        return max(0, int(left * 1000))

    def status(self) -> dict:
        """给诊断/测试用的状态快照。"""
        return {
            "available": self._available,
            "armed": self.remaining_ms() > 0,
            "remaining_ms": self.remaining_ms(),
            "swallowed": self._swallowed,
            "last_swallow_at": self._last_swallow_at,
            "error": self._error,
        }

    def close(self) -> None:
        """卸钩并退出泵线程（进程退出时可选调用）。"""
        self._stopping = True
        self.disarm()
        try:
            from .cursor import CURSOR
            CURSOR.restore()
        except Exception:  # noqa: BLE001
            pass
        self._post_quit()
        thread = self._thread
        if thread and thread.is_alive():
            thread.join(timeout=1.0)
        self._thread = None

    # -- 线程与钩子 -------------------------------------------------------
    def _ensure_thread(self) -> bool:
        with self._lock:
            if self._available:
                return True
            if self._thread and self._thread.is_alive():
                started = True
            else:
                started = False
                self._ready.clear()
                self._thread = threading.Thread(target=self._pump, name="pb-input-guard", daemon=True)
                self._thread.start()
        if not started:
            # 首次安装要等线程把钩子挂上，最多 1 秒。
            self._ready.wait(timeout=1.0)
        return self._available

    def _pump(self) -> None:
        self._thread_id = _get_current_thread_id()
        try:
            self._mouse_hook = user32.SetWindowsHookExW(WH_MOUSE_LL, self._mouse_proc, None, 0)
            self._key_hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._key_proc, None, 0)
            self._available = bool(self._mouse_hook and self._key_hook)
            if not self._available:
                self._error = f"SetWindowsHookEx 失败，GetLastError={ctypes.get_last_error()}"
                self.log.warning("防误触钩子安装失败：%s", self._error)
        except Exception as exc:  # noqa: BLE001 - 钩子失败只降级，不让车道崩
            self._error = str(exc)
            self.log.warning("防误触钩子安装异常：%s", exc)
        finally:
            self._ready.set()
        if not self._available:
            return
        self.log.info("防误触钩子已安装（默认 %d ms）", self.default_ms)
        msg = wt.MSG()
        while not self._stopping:
            got = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if got in (0, -1):
                break
        self._unhook()

    def _unhook(self) -> None:
        for hook in (self._mouse_hook, self._key_hook):
            if hook:
                try:
                    user32.UnhookWindowsHookEx(hook)
                except Exception:  # noqa: BLE001 - 卸载失败不影响退出
                    pass
        self._mouse_hook = self._key_hook = None
        self._available = False

    def _post_quit(self) -> None:
        if self._thread_id:
            user32.PostThreadMessageW(self._thread_id, 0x0012, 0, 0)  # WM_QUIT

    def _active(self) -> bool:
        # 注意：这里不加锁，钩子回调要尽可能快。
        return self._deadline > time.monotonic()

    def _mark_swallowed(self) -> None:
        self._swallowed += 1
        self._last_swallow_at = time.time()

    # -- 回调 -------------------------------------------------------------
    def _on_mouse(self, n_code, w_param, l_param):
        try:
            if n_code >= 0 and w_param in MOUSE_EVENTS and self._active():
                info = ctypes.cast(l_param, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                injected = bool(info.flags & LLMHF_INJECTED) or info.dwExtraInfo == SYNTHETIC_EXTRA_INFO
                if not injected and w_param not in MOUSE_BUTTON_UPS:
                    self._mark_swallowed()
                    return 1  # 吞掉：不再往后传
        except Exception:  # noqa: BLE001 - 回调绝不能抛
            pass
        return user32.CallNextHookEx(None, n_code, w_param, l_param)

    def _on_key(self, n_code, w_param, l_param):
        try:
            if n_code >= 0 and self._active():
                info = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                injected = bool(info.flags & LLKHF_INJECTED) or info.dwExtraInfo == SYNTHETIC_EXTRA_INFO
                # 只吞按下；抬起放行，避免用户长按的键卡在按下状态。
                if not injected and w_param == 0x0100:  # WM_KEYDOWN
                    self._mark_swallowed()
                    return 1
        except Exception:  # noqa: BLE001
            pass
        return user32.CallNextHookEx(None, n_code, w_param, l_param)


def _get_current_thread_id() -> int:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    return int(kernel32.GetCurrentThreadId())


user32.PostThreadMessageW.argtypes = [ctypes.c_ulong, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.PostThreadMessageW.restype = wt.BOOL

# 进程级单例：桥的任何一处都能直接 arm/disarm。
GUARD = InputGuard()
