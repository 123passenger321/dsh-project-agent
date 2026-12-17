"""PromptBridge —— Windows 桌面自动化底层（纯 ctypes + PIL，零第三方依赖）。

负责 A。核心约定
================
坐标系
    除特别说明外，**所有参数与返回值都是「物理像素」屏幕坐标**（原点 = 虚拟桌面左上角，
    多显示器时可能为负数）。Win32 的 GetWindowRect / SetCursorPos / SendInput 在
    DPI 感知进程里就是物理像素。

DPI
    模块导入时自动调用 :func:`dpi_aware`，让本进程成为 Per-Monitor V2 DPI 感知进程。
    成功后 Win32 与 ``PIL.ImageGrab`` 都直接使用物理像素，:func:`screen_scale` 返回
    ``(1.0, 1.0)``。若外部清单把进程强制成 DPI 虚拟化（调用失败），:func:`screen_scale`
    会实测「截图实际尺寸 / GetSystemMetrics」比例（150% 缩放时约 ``(1.5, 1.5)``），
    :func:`capture` 会自动做坐标换算，保证调用方永远只处理物理像素。

单位
    长度 = 像素（int）；时间 = 毫秒（函数名带 ``_ms``/``_s`` 的除外）；坐标可为负。

异常
    参数非法 / Win32 调用失败统一抛 :class:`Win32Error`（含中文说明）。
    截图时窗口最小化 / 不可见等「目标状态」问题抛 :class:`~pb.target.TargetError`
    （由 target 模块定义，这里延迟导入避免循环依赖）。

不支持
    UIA / COM：本模块不实现 UIA，读取回复走 OCR（见 ``pb.bridge``）。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import logging
import os
import time

from PIL import Image, ImageGrab

log = logging.getLogger("pb.win32auto")

# ---------------------------------------------------------------------------
# Win32 常量
# ---------------------------------------------------------------------------
SM_CXSCREEN, SM_CYSCREEN = 0, 1
SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN = 76, 77
SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN = 78, 79

SW_RESTORE = 9
SW_SHOW = 5
SW_MINIMIZE = 6
GA_ROOT = 2

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

INPUT_MOUSE, INPUT_KEYBOARD = 0, 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP = 0x0002, 0x0004
MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP = 0x0008, 0x0010
MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP = 0x0020, 0x0040

GMEM_MOVEABLE = 0x0002
GMEM_ZEROINIT = 0x0040
CF_UNICODETEXT = 13

PW_CLIENTONLY = 0x1
PW_RENDERFULLCONTENT = 0x2

DWMWA_CLOAKED = 14
DIB_RGB_COLORS = 0

# ImageGrab.grab(wall=?) 的可用性
_GRAB_KWARGS = {"all_screens": True}


class Win32Error(Exception):
    """Win32 调用失败 / 参数非法。message 为可读中文。"""


# ---------------------------------------------------------------------------
# ctypes 基础声明（64 位安全：必须显式声明 argtypes/restype）
# ---------------------------------------------------------------------------
class RECT(ctypes.Structure):
    _fields_ = [("left", wt.LONG), ("top", wt.LONG), ("right", wt.LONG), ("bottom", wt.LONG)]


class POINT(ctypes.Structure):
    _fields_ = [("x", wt.LONG), ("y", wt.LONG)]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wt.DWORD),
        ("biWidth", wt.LONG),
        ("biHeight", wt.LONG),
        ("biPlanes", wt.WORD),
        ("biBitCount", wt.WORD),
        ("biCompression", wt.DWORD),
        ("biSizeImage", wt.DWORD),
        ("biXPelsPerMeter", wt.LONG),
        ("biYPelsPerMeter", wt.LONG),
        ("biClrUsed", wt.DWORD),
        ("biClrImportant", wt.DWORD),
    ]


ULONG_PTR = ctypes.c_size_t


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wt.WORD),
        ("wScan", wt.WORD),
        ("dwFlags", wt.DWORD),
        ("time", wt.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wt.LONG),
        ("dy", wt.LONG),
        ("mouseData", wt.DWORD),
        ("dwFlags", wt.DWORD),
        ("time", wt.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wt.DWORD), ("wParamL", wt.WORD), ("wParamH", wt.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wt.DWORD), ("u", _INPUTUNION)]


# EnumWindows 回调类型（保持引用，避免被 GC 后崩溃）
WNDENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
try:
    dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
except OSError:  # pragma: no cover - 极老系统
    dwmapi = None

user32.EnumWindows.argtypes = [WNDENUMPROC, wt.LPARAM]
user32.EnumWindows.restype = wt.BOOL
user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
user32.SetProcessDpiAwarenessContext.restype = wt.BOOL
user32.SetProcessDPIAware.argtypes = []
user32.SetProcessDPIAware.restype = wt.BOOL
user32.IsWindow.argtypes = [wt.HWND]
user32.IsWindow.restype = wt.BOOL
user32.IsWindowVisible.argtypes = [wt.HWND]
user32.IsWindowVisible.restype = wt.BOOL
user32.IsIconic.argtypes = [wt.HWND]
user32.IsIconic.restype = wt.BOOL
user32.IsZoomed.argtypes = [wt.HWND]
user32.IsZoomed.restype = wt.BOOL
user32.GetWindowTextLengthW.argtypes = [wt.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(RECT)]
user32.GetWindowRect.restype = wt.BOOL
user32.GetForegroundWindow.restype = wt.HWND
user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
user32.GetWindowThreadProcessId.restype = wt.DWORD
user32.SetForegroundWindow.argtypes = [wt.HWND]
user32.SetForegroundWindow.restype = wt.BOOL
user32.BringWindowToTop.argtypes = [wt.HWND]
user32.BringWindowToTop.restype = wt.BOOL
user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
user32.ShowWindow.restype = wt.BOOL
user32.SetFocus.argtypes = [wt.HWND]
user32.SetFocus.restype = wt.HWND
user32.SetActiveWindow.argtypes = [wt.HWND]
user32.SetActiveWindow.restype = wt.HWND
user32.AttachThreadInput.argtypes = [wt.DWORD, wt.DWORD, wt.BOOL]
user32.AttachThreadInput.restype = wt.BOOL
user32.GetAncestor.argtypes = [wt.HWND, wt.UINT]
user32.GetAncestor.restype = wt.HWND
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.GetDpiForSystem.argtypes = []
user32.GetDpiForSystem.restype = wt.UINT
user32.WindowFromPoint.argtypes = [POINT]
user32.WindowFromPoint.restype = wt.HWND
user32.GetWindowLongPtrW.argtypes = [wt.HWND, ctypes.c_int]
user32.GetWindowLongPtrW.restype = ctypes.c_ssize_t
user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_ssize_t
user32.SwitchToThisWindow.argtypes = [wt.HWND, wt.BOOL]
user32.SwitchToThisWindow.restype = None
user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
user32.SetCursorPos.restype = wt.BOOL
user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
user32.GetCursorPos.restype = wt.BOOL
user32.SendInput.argtypes = [wt.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wt.UINT
user32.GetDC.argtypes = [wt.HWND]
user32.GetDC.restype = wt.HDC
user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
user32.ReleaseDC.restype = ctypes.c_int
user32.GetWindowDC.argtypes = [wt.HWND]
user32.GetWindowDC.restype = wt.HDC
user32.PrintWindow.argtypes = [wt.HWND, wt.HDC, wt.UINT]
user32.PrintWindow.restype = wt.BOOL
user32.OpenClipboard.argtypes = [wt.HWND]
user32.OpenClipboard.restype = wt.BOOL
user32.EmptyClipboard.restype = wt.BOOL
user32.CloseClipboard.restype = wt.BOOL
user32.SetClipboardData.argtypes = [wt.UINT, wt.HANDLE]
user32.SetClipboardData.restype = wt.HANDLE
user32.GetClipboardData.argtypes = [wt.UINT]
user32.GetClipboardData.restype = wt.HANDLE
user32.GetKeyboardLayout.argtypes = [wt.DWORD]
user32.GetKeyboardLayout.restype = wt.HANDLE
user32.VkKeyScanW.argtypes = [ctypes.c_wchar]
user32.VkKeyScanW.restype = ctypes.c_short

kernel32.GetCurrentThreadId.restype = wt.DWORD
kernel32.GlobalAlloc.argtypes = [wt.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = wt.HGLOBAL
kernel32.GlobalLock.argtypes = [wt.HGLOBAL]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wt.HGLOBAL]
kernel32.GlobalUnlock.restype = wt.BOOL
kernel32.GlobalFree.argtypes = [wt.HGLOBAL]
kernel32.GlobalFree.restype = wt.HGLOBAL
kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wt.BOOL
kernel32.CloseHandle.argtypes = [wt.HANDLE]
kernel32.CloseHandle.restype = wt.BOOL

gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
gdi32.CreateCompatibleBitmap.restype = wt.HBITMAP
gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi32.SelectObject.restype = wt.HGDIOBJ
gdi32.GetDIBits.argtypes = [
    wt.HDC,
    wt.HBITMAP,
    wt.UINT,
    wt.UINT,
    ctypes.c_void_p,
    ctypes.POINTER(BITMAPINFOHEADER),
    wt.UINT,
]
gdi32.GetDIBits.restype = ctypes.c_int
gdi32.DeleteDC.argtypes = [wt.HDC]
gdi32.DeleteDC.restype = wt.BOOL
gdi32.DeleteObject.argtypes = [wt.HGDIOBJ]
gdi32.DeleteObject.restype = wt.BOOL

# advapi32：进程完整性级别诊断（用于解释 UIPI 导致的激活/输入失败）
try:
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    advapi32.OpenProcessToken.argtypes = [wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE)]
    advapi32.OpenProcessToken.restype = wt.BOOL
    advapi32.GetTokenInformation.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD)]
    advapi32.GetTokenInformation.restype = wt.BOOL
    advapi32.GetSidSubAuthorityCount.argtypes = [ctypes.c_void_p]
    advapi32.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
    advapi32.GetSidSubAuthority.argtypes = [ctypes.c_void_p, wt.DWORD]
    advapi32.GetSidSubAuthority.restype = ctypes.POINTER(wt.DWORD)
except OSError:  # pragma: no cover
    advapi32 = None

if dwmapi is not None:
    dwmapi.DwmGetWindowAttribute.argtypes = [wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD]
    dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long


# ---------------------------------------------------------------------------
# DPI 感知
# ---------------------------------------------------------------------------
_DPI_MODE: str | None = None  # "pmv2" | "system" | None(虚拟化)
_scale_cache: tuple[float, float] | None = None
_api_scale_cache: tuple[float, float] | None = None


def dpi_aware() -> None:
    """声明本进程 DPI 感知（幂等，模块导入时自动调用一次）。

    依次尝试 Per-Monitor V2 (-4) → Per-Monitor V1 (-3) → 系统级 SetProcessDPIAware。
    全部失败说明进程已被外部清单固定为 DPI 虚拟化，此时 :func:`api_scale`
    会实测缩放系数并在 :func:`capture` / :func:`window_rect` 里换算，功能仍可用。

    异常：不抛异常；失败仅记录 warning。
    """
    global _DPI_MODE
    if _DPI_MODE is not None:
        return
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            _DPI_MODE = "pmv2"
            log.debug("DPI 感知：Per-Monitor V2 已启用")
            return
    except (AttributeError, OSError):
        pass
    try:
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-3)):
            _DPI_MODE = "pmv1"
            log.debug("DPI 感知：Per-Monitor V1 已启用")
            return
    except (AttributeError, OSError):
        pass
    try:
        if user32.SetProcessDPIAware():
            _DPI_MODE = "system"
            log.debug("DPI 感知：系统级 DPI 感知已启用")
            return
    except (AttributeError, OSError):
        pass
    log.warning("DPI 感知设置失败，将按实测缩放系数换算坐标（截图仍为物理像素）")


def dpi_mode() -> str | None:
    """返回 DPI 感知模式：``"pmv2"``/``"pmv1"``/``"system"``/``None``（虚拟化）。"""
    return _DPI_MODE


def system_dpi() -> int:
    """返回系统 DPI（96 = 100%，144 = 150%）；取不到时返回 96。"""
    try:
        dpi = int(user32.GetDpiForSystem())
        return dpi if dpi > 0 else 96
    except (AttributeError, OSError):
        return 96


def screen_scale() -> tuple[float, float]:
    """返回 ``(sx, sy)``：**逻辑像素 → 物理像素** 的缩放系数。

    本机 150% 缩放时返回 ``(1.5, 1.5)``，即 ``物理像素 = 逻辑像素 × 1.5``，
    与浏览器 CSS 像素、``/api/probe`` 的 ``screen`` 语义一致；
    ``SCREEN_W/SCREEN_H`` 是逻辑像素，``screen_size()`` 是物理像素。
    结果缓存。

    异常：不抛异常（取不到系统 DPI 时退化为实测截图比例，再退化 1.0）。
    """
    global _scale_cache
    if _scale_cache is not None:
        return _scale_cache
    dpi = system_dpi()
    scale = max(0.5, float(dpi) / 96.0)
    _scale_cache = (scale, scale)
    return _scale_cache


def api_scale() -> tuple[float, float]:
    """返回 ``(sx, sy)``：**物理像素 / 当前进程 Win32 API 坐标** 的比例（内部换算用）。

    - DPI 感知成功（正常情况）→ ``(1.0, 1.0)``：GetWindowRect / SetCursorPos 都是物理像素；
    - 进程被强制 DPI 虚拟化 → 实测 ``截图尺寸 / GetSystemMetrics``（通常 1.5）。
    结果缓存。
    """
    global _api_scale_cache
    if _api_scale_cache is not None:
        return _api_scale_cache
    if _DPI_MODE is not None:
        _api_scale_cache = (1.0, 1.0)
        return _api_scale_cache
    try:
        img = ImageGrab.grab(**_GRAB_KWARGS)
        vw = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN) or img.width
        vh = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN) or img.height
        sx = img.width / float(vw) if vw else 1.0
        sy = img.height / float(vh) if vh else 1.0
        _api_scale_cache = (max(0.1, sx), max(0.1, sy))
        log.debug("DPI 虚拟化实测 API 缩放系数：%s", _api_scale_cache)
    except Exception as exc:  # noqa: BLE001 - 兜底，不允许因 DPI 检测挂掉
        log.warning("实测屏幕缩放失败，按 1.0 处理：%s", exc)
        _api_scale_cache = (1.0, 1.0)
    return _api_scale_cache


# ---------------------------------------------------------------------------
# 屏幕 / 窗口基础
# ---------------------------------------------------------------------------
def _screen_metrics() -> tuple[int, int, int, int, int, int]:
    """返回 (屏宽, 屏高, 虚拟屏 left, top, width, height)，均为**当前进程 API 坐标**。"""
    return (
        user32.GetSystemMetrics(SM_CXSCREEN),
        user32.GetSystemMetrics(SM_CYSCREEN),
        user32.GetSystemMetrics(SM_XVIRTUALSCREEN),
        user32.GetSystemMetrics(SM_YVIRTUALSCREEN),
        user32.GetSystemMetrics(SM_CXVIRTUALSCREEN),
        user32.GetSystemMetrics(SM_CYVIRTUALSCREEN),
    )


def virtual_screen() -> dict:
    """返回整个虚拟桌面的物理像素矩形：``{"left","top","width","height"}``。"""
    sx, sy = api_scale()
    _, _, vx, vy, vw, vh = _screen_metrics()
    if vw <= 0 or vh <= 0:
        img = ImageGrab.grab(**_GRAB_KWARGS)
        vx, vy, vw, vh = 0, 0, img.width, img.height
    return {
        "left": int(round(vx * sx)),
        "top": int(round(vy * sy)),
        "width": int(round(vw * sx)),
        "height": int(round(vh * sy)),
    }


def screen_size() -> dict:
    """返回主屏尺寸（物理像素）：``{"width","height"}``。"""
    sx, sy = api_scale()
    w, h, *_ = _screen_metrics()
    return {"width": int(round(w * sx)), "height": int(round(h * sy))}


# 模块级常量（DPI 感知启用后再计算，赋值见文件末尾）：
#   SCREEN_W/SCREEN_H       —— 逻辑像素（150% 缩放时 1707x1067），供 /api/probe 等使用
#   SCREEN_PHYS_W/PHYS_H    —— 物理像素（2560x1600），截图与窗口坐标的空间
SCREEN_W: int = 0
SCREEN_H: int = 0
SCREEN_PHYS_W: int = 0
SCREEN_PHYS_H: int = 0


def _hwnd(hwnd) -> int:
    try:
        return int(hwnd)
    except (TypeError, ValueError) as exc:
        raise Win32Error(f"非法窗口句柄：{hwnd!r}") from exc


def is_window(hwnd) -> bool:
    """判断句柄是否是仍然存在的窗口。"""
    try:
        return bool(user32.IsWindow(wt.HWND(_hwnd(hwnd))))
    except Win32Error:
        return False


def is_minimized(hwnd) -> bool:
    """判断窗口是否最小化（IsIconic）。句柄无效返回 False。"""
    try:
        return bool(user32.IsIconic(wt.HWND(_hwnd(hwnd))))
    except Win32Error:
        return False


def is_visible(hwnd) -> bool:
    """判断窗口是否可见（IsWindowVisible）。句柄无效返回 False。"""
    try:
        return bool(user32.IsWindowVisible(wt.HWND(_hwnd(hwnd))))
    except Win32Error:
        return False


def window_title(hwnd) -> str:
    """读取窗口标题文本（失败返回空串）。"""
    h = wt.HWND(_hwnd(hwnd))
    n = user32.GetWindowTextLengthW(h)
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(h, buf, n + 1)
    return buf.value


def window_class(hwnd) -> str:
    """读取窗口类名（失败返回空串）。"""
    h = wt.HWND(_hwnd(hwnd))
    buf = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(h, buf, 256)
    return buf.value


def _process_name(pid: int) -> str:
    """按 pid 取进程可执行文件名，失败返回空串。"""
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value)
        return ""
    finally:
        kernel32.CloseHandle(h)


def window_process(hwnd) -> dict:
    """返回窗口所属进程：``{"pid": int, "process": "foo.exe"}``。"""
    pid = wt.DWORD(0)
    user32.GetWindowThreadProcessId(wt.HWND(_hwnd(hwnd)), ctypes.byref(pid))
    return {"pid": int(pid.value), "process": _process_name(pid.value)}


def _is_cloaked(hwnd) -> bool:
    if dwmapi is None:
        return False
    val = wt.DWORD(0)
    try:
        hr = dwmapi.DwmGetWindowAttribute(
            wt.HWND(hwnd), DWMWA_CLOAKED, ctypes.byref(val), ctypes.sizeof(val)
        )
        return hr == 0 and bool(val.value)
    except OSError:
        return False


def _is_tool_window(hwnd) -> bool:
    GWL_EXSTYLE = -20
    WS_EX_TOOLWINDOW = 0x00000080
    try:
        get_long = getattr(user32, "GetWindowLongPtrW", None) or user32.GetWindowLongW
        get_long.argtypes = [wt.HWND, ctypes.c_int]
        get_long.restype = ctypes.c_ssize_t
        ex = get_long(wt.HWND(hwnd), GWL_EXSTYLE)
        return bool(int(ex) & WS_EX_TOOLWINDOW)
    except Exception:  # noqa: BLE001 - 拿不到就当不是工具窗
        return False


def _rect_dict(r: RECT) -> dict:
    """GetWindowRect 结果转物理像素 dict（含 DPI 虚拟化换算）。"""
    sx, sy = api_scale()
    left = int(round(r.left * sx))
    top = int(round(r.top * sy))
    width = int(round((r.right - r.left) * sx))
    height = int(round((r.bottom - r.top) * sy))
    return {"left": left, "top": top, "width": width, "height": height}


def window_rect(hwnd) -> dict:
    """返回窗口外框的物理像素矩形 ``{"left","top","width","height"}``。

    窗口不存在或调用失败时返回全 0 矩形（``width==0`` 可用于判断失败）；
    最小化窗口 Win32 会返回 ``(-32000,-32000)``，本函数原样返回并置
    ``"minimized": True``，调用方需自行处理。
    """
    h = wt.HWND(_hwnd(hwnd))
    r = RECT()
    if not user32.GetWindowRect(h, ctypes.byref(r)):
        return {"left": 0, "top": 0, "width": 0, "height": 0, "minimized": False}
    d = _rect_dict(r)
    d["minimized"] = bool(user32.IsIconic(h))
    return d


def list_windows() -> list[dict]:
    """枚举当前可见的顶层窗口。

    返回 ``[{"hwnd","title","class","process","pid","rect"}]``：
      - 只保留 ``IsWindowVisible``、标题非空、未被 DWM 隐藏（cloaked）、非工具窗的窗口；
      - ``rect`` 为物理像素，最小化窗口为 ``-32000`` 附近并把 ``rect["minimized"]`` 置 True。

    异常：ctypes 调用失败抛 :class:`Win32Error`。
    """
    rows: list[dict] = []

    def _cb(hwnd, _lparam):
        try:
            if not user32.IsWindowVisible(hwnd):
                return True
            title = window_title(hwnd)
            if not title:
                return True
            if _is_cloaked(hwnd) or _is_tool_window(hwnd):
                return True
            pid = wt.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            rows.append(
                {
                    "hwnd": int(hwnd),
                    "title": title,
                    "class": window_class(hwnd),
                    "process": _process_name(pid.value),
                    "pid": int(pid.value),
                    "rect": window_rect(hwnd),
                }
            )
        except Exception as exc:  # noqa: BLE001 - 单个窗口失败不影响枚举
            log.debug("枚举窗口 %s 失败：%s", hwnd, exc)
        return True

    if not user32.EnumWindows(WNDENUMPROC(_cb), 0):
        err = ctypes.get_last_error()
        if err:
            raise Win32Error(f"EnumWindows 失败（错误码 {err}）")
    return rows


def find_window(title_sub: str, process: str = "") -> dict | None:
    """按标题子串 + 可选进程名查找窗口。

    参数：
        title_sub: 标题子串（大小写不敏感）；空串表示不限制标题。
        process: 进程名子串（如 ``"DeepSeek.exe"``，大小写不敏感）；空串不限制。
    返回：命中的窗口 dict（结构同 :func:`list_windows`），找不到返回 ``None``。
          匹配优先级：标题完全相等 > 当前前台 > 窗口面积大。
    异常：无（枚举失败返回 None）。
    """
    title_sub = (title_sub or "").strip().lower()
    process = (process or "").strip().lower()
    if not title_sub and not process:
        log.debug("find_window 未提供标题或进程条件，返回 None")
        return None
    try:
        wins = list_windows()
    except Win32Error as exc:
        log.warning("枚举窗口失败：%s", exc)
        return None
    fg = user32.GetForegroundWindow()
    hits = []
    for w in wins:
        title = (w.get("title") or "").lower()
        proc = (w.get("process") or "").lower()
        if title_sub and title_sub not in title:
            continue
        if process and process not in proc:
            continue
        exact = bool(title_sub) and title == title_sub
        try:
            fg_match = int(fg) == int(w["hwnd"])
        except (TypeError, ValueError):
            fg_match = False
        area = max(1, int(w["rect"].get("width", 0))) * max(1, int(w["rect"].get("height", 0)))
        hits.append((0 if exact else 1, 0 if fg_match else 1, -area, w))
    if not hits:
        return None
    hits.sort(key=lambda x: (x[0], x[1], x[2]))
    return hits[0][3]


def is_foreground(hwnd) -> bool:
    """判断窗口（或其顶层祖先）是否当前前台窗口。"""
    try:
        h = _hwnd(hwnd)
        fg = user32.GetForegroundWindow()
        if not fg:
            return False
        root = user32.GetAncestor(wt.HWND(fg), GA_ROOT) or fg
        return int(root) == h or int(fg) == h
    except Win32Error:
        return False


def process_integrity_level(pid: int | None = None) -> int | None:
    """返回进程的完整性级别 RID（0x1000=Low, 0x2000=Medium, 0x3000=High）。

    用于诊断 UIPI 限制：低完整性进程无法向更高完整性窗口注入输入 / 抢前台。
    ``pid=None`` 表示当前进程。取不到返回 ``None``。
    """
    if advapi32 is None:
        return None
    try:
        target_pid = os.getpid() if pid is None else int(pid)
        hproc = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, target_pid)
        if not hproc:
            return None
        try:
            htok = wt.HANDLE()
            if not advapi32.OpenProcessToken(hproc, 0x0008, ctypes.byref(htok)):
                return None
            try:
                # TokenIntegrityLevel = 25
                size = wt.DWORD(0)
                advapi32.GetTokenInformation(htok, 25, None, 0, ctypes.byref(size))
                buf = ctypes.create_string_buffer(max(16, size.value))
                if not advapi32.GetTokenInformation(htok, 25, buf, size, ctypes.byref(size)):
                    return None
                # TOKEN_MANDATORY_LABEL { SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; } }
                label = ctypes.cast(buf, ctypes.POINTER(ctypes.c_void_p))
                sid = ctypes.c_void_p(label.contents.value)
                count = advapi32.GetSidSubAuthorityCount(sid).contents.value
                return int(advapi32.GetSidSubAuthority(sid, count - 1).contents.value)
            finally:
                kernel32.CloseHandle(htok)
        finally:
            kernel32.CloseHandle(hproc)
    except (OSError, AttributeError, ValueError):
        return None


def integrity_level_name(rid: int | None) -> str:
    """把完整性 RID 转成可读名称：Low / Medium / High / System / 未知。"""
    if rid is None:
        return "未知"
    if rid <= 0x1000:
        return "Low"
    if rid <= 0x2000:
        return "Medium"
    if rid <= 0x3000:
        return "High"
    return "System"


def _uipi_hint() -> str:
    """生成「为什么激活/输入可能失败」的中文诊断提示。"""
    own = process_integrity_level()
    fg = user32.GetForegroundWindow()
    fg_pid = 0
    if fg:
        d = wt.DWORD(0)
        user32.GetWindowThreadProcessId(fg, ctypes.byref(d))
        fg_pid = int(d.value)
    fg_level = process_integrity_level(fg_pid) if fg_pid else None
    if own is not None and fg_level is not None and own < fg_level:
        return (
            f"当前进程完整性为 {integrity_level_name(own)}，前台进程为 {integrity_level_name(fg_level)}，"
            "Windows UIPI 禁止低完整性进程抢占前台/注入输入；请以普通用户身份直接运行 run.py"
            "（例如在资源管理器里双击或用普通终端启动），不要通过受限沙箱启动"
        )
    return "前台被其他程序锁定（如全屏游戏/独占输入程序）；请先切回桌面或关闭该程序"


def _get_window_style(hwnd: int) -> int:
    """读取窗口样式（GWL_STYLE），失败返回 0。"""
    try:
        get_long = getattr(user32, "GetWindowLongPtrW", None) or user32.GetWindowLongW
        return int(get_long(wt.HWND(hwnd), -16))
    except OSError:
        return 0


def _point_root_hwnd(x: int, y: int) -> int:
    """返回屏幕坐标点所在窗口的顶层句柄；取不到返回 0。"""
    try:
        hit = user32.WindowFromPoint(POINT(int(x), int(y)))
        if not hit:
            return 0
        root = user32.GetAncestor(wt.HWND(hit), GA_ROOT)
        return int(root or hit)
    except OSError:
        return 0


def _attach_foreground(hwnd: int, timeout_s: float = 0.35) -> bool:
    """用 AttachThreadInput 绕过前台锁定，把 hwnd 置前。返回是否成功。"""
    fg = user32.GetForegroundWindow()
    tid_fg = user32.GetWindowThreadProcessId(fg, None) if fg else 0
    tid_me = kernel32.GetCurrentThreadId()
    attached = False
    try:
        if tid_fg and tid_fg != tid_me:
            attached = bool(user32.AttachThreadInput(tid_fg, tid_me, True))
        user32.BringWindowToTop(wt.HWND(hwnd))
        user32.SetForegroundWindow(wt.HWND(hwnd))
        user32.SetActiveWindow(wt.HWND(hwnd))
        user32.SetFocus(wt.HWND(hwnd))
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if is_foreground(hwnd):
                return True
            time.sleep(0.02)
        return is_foreground(hwnd)
    finally:
        if attached:
            user32.AttachThreadInput(tid_fg, tid_me, False)


def activate_by_click(hwnd, timeout_s: float = 0.5) -> bool:
    """用「真实鼠标点击窗口标题栏」的方式尝试激活窗口（SetForegroundWindow 被拒时的兜底）。

    安全约束：
      - 窗口必须有标题栏（WS_CAPTION），无标题栏窗口不点，避免误触业务区域；
      - 点击前用 WindowFromPoint 确认该坐标点确实属于目标窗口（防止点到遮挡它的窗口）；
      - 只点标题栏中央（y = top + ~8px），不点内容区。
    返回：是否成功置前。异常：不抛异常（失败返回 False）。
    """
    try:
        h = _hwnd(hwnd)
        if not is_window(h) or is_minimized(h):
            return False
        r = window_rect(h)
        if r.get("width", 0) <= 0 or r.get("height", 0) <= 0:
            return False
        WS_CAPTION = 0x00C00000
        if not (_get_window_style(h) & WS_CAPTION):
            log.debug("窗口无标题栏，跳过点击激活：hwnd=%s", h)
            return False
        px = int(r["left"] + r["width"] // 2)
        py = int(r["top"] + max(4, min(12, r["height"] // 8)))
        if _point_root_hwnd(px, py) != h:
            log.debug("标题栏坐标不属于目标窗口，跳过点击激活：hwnd=%s pt=(%d,%d)", h, px, py)
            return False
        try:
            click(px, py)
        except Win32Error as exc:
            log.debug("点击激活失败：%s", exc)
            return False
        deadline = time.monotonic() + max(0.1, timeout_s)
        while time.monotonic() < deadline:
            if is_foreground(h):
                return True
            time.sleep(0.02)
        return is_foreground(h)
    except (OSError, Win32Error) as exc:
        log.debug("点击激活异常：%s", exc)
        return False


def _alt_unlock_foreground(hwnd: int) -> None:
    """模拟一次 ALT 按下/抬起以解除 Windows 前台锁定，然后尝试置前。"""
    try:
        _key_event(0x12, False)  # VK_MENU
        time.sleep(0.02)
        _key_event(0x12, True)
    except (OSError, Win32Error):
        pass
    user32.SetForegroundWindow(wt.HWND(hwnd))


def focus_window(hwnd, timeout_s: float = 1.2) -> bool:
    """还原（若最小化）并把窗口置为前台。

    依次尝试（每次都校验 :func:`is_foreground`）：
      1. ``SetForegroundWindow``；
      2. ``AttachThreadInput`` 跨线程授权后 ``BringWindowToTop`` + ``SetForegroundWindow``；
      3. 模拟 ALT 键解除前台锁定后置前；
      4. ``SwitchToThisWindow``；
      5. 点击标题栏真实鼠标激活（:func:`activate_by_click`，仅在坐标安全时）。

    返回是否成功。失败时记录 warning，并附带 UIPI / 前台锁定的中文诊断提示。
    异常：句柄非法抛 :class:`Win32Error`（窗口已关闭也算）。
    """
    h = _hwnd(hwnd)
    if not is_window(h):
        raise Win32Error("窗口已关闭，无法激活")
    if is_foreground(h):
        return True
    if is_minimized(h):
        user32.ShowWindow(wt.HWND(h), SW_RESTORE)
        time.sleep(0.08)

    deadline = time.monotonic() + max(0.2, timeout_s)
    strategies = (
        ("SetForegroundWindow", lambda: user32.SetForegroundWindow(wt.HWND(h))),
        ("AttachThreadInput", lambda: _attach_foreground(h, 0.2)),
        ("AltKey", lambda: _alt_unlock_foreground(h)),
        ("SwitchToThisWindow", lambda: user32.SwitchToThisWindow(wt.HWND(h), True)),
        ("ClickTitleBar", lambda: activate_by_click(h, 0.3)),
    )
    while time.monotonic() < deadline:
        for _name, action in strategies:
            if is_foreground(h):
                return True
            try:
                action()
            except (OSError, Win32Error) as exc:
                log.debug("激活策略 %s 失败：%s", _name, exc)
            if is_foreground(h):
                return True
        time.sleep(0.05)
    ok = is_foreground(h)
    if not ok:
        log.warning("激活窗口失败：hwnd=%s title=%r；%s", h, window_title(h), _uipi_hint())
    return ok


# ---------------------------------------------------------------------------
# 截图
# ---------------------------------------------------------------------------
def _norm_rect(rect: dict) -> dict:
    """规范化矩形 dict，兼容 ``{"left","top","width","height"}`` / ``x,y,w,h`` / 4 元组。"""
    if rect is None:
        raise Win32Error("rect 不能为空")
    try:
        if isinstance(rect, (tuple, list)) and len(rect) == 4:
            left, top, width, height = (int(v) for v in rect)
        else:
            left = int(rect.get("left", rect.get("x", 0)))
            top = int(rect.get("top", rect.get("y", 0)))
            width = int(rect.get("width", rect.get("w", 0)))
            height = int(rect.get("height", rect.get("h", 0)))
    except (TypeError, ValueError) as exc:
        raise Win32Error(f"非法矩形：{rect!r}") from exc
    return {"left": left, "top": top, "width": width, "height": height}


def capture(rect: dict | None = None) -> Image.Image:
    """截屏，返回 PIL RGB 图像（**物理像素**）。

    参数：
        rect: ``{"left","top","width","height"}`` 物理像素；``None`` 表示整个虚拟桌面。
    返回：PIL.Image.Image（RGB）。
    异常：
        - rect 宽或高 <= 0 → :class:`Win32Error`；
        - 截图失败 → :class:`Win32Error`。

    说明：本机若 DPI 虚拟化，内部按 :func:`api_scale` 把物理坐标换算成
    ImageGrab 的 API 坐标，再用返回图尺寸校正，保证输出尺寸 == rect 尺寸。
    """
    sx, sy = api_scale()
    if rect is None:
        try:
            img = ImageGrab.grab(**_GRAB_KWARGS)
        except Exception as exc:  # noqa: BLE001
            raise Win32Error(f"全屏截图失败：{exc}") from exc
        return img.convert("RGB") if img.mode != "RGB" else img

    r = _norm_rect(rect)
    w, h = r["width"], r["height"]
    if w <= 0 or h <= 0:
        raise Win32Error(f"截图区域无效：width={w}, height={h}（窗口可能已最小化或坐标为 0）")
    # 物理像素 → ImageGrab 的 API 坐标
    bx1 = int(round(r["left"] / sx))
    by1 = int(round(r["top"] / sy))
    bx2 = bx1 + int(round(w / sx))
    by2 = by1 + int(round(h / sy))
    try:
        img = ImageGrab.grab(bbox=(bx1, by1, bx2, by2), **_GRAB_KWARGS)
    except Exception as exc:  # noqa: BLE001
        raise Win32Error(f"区域截图失败 rect={r!r}：{exc}") from exc
    if img.size != (w, h):
        # DPI 虚拟化下截图尺寸可能差 1px 或整体缩放，统一校正到目标物理尺寸
        img = img.resize((w, h), Image.BILINEAR)
    return img.convert("RGB") if img.mode != "RGB" else img


def _is_blank_image(img: Image.Image) -> bool:
    """判断截图是否整张同色（PrintWindow 常见失败表现）。"""
    try:
        lo, hi = img.convert("L").getextrema()
        return lo == hi
    except Exception:  # noqa: BLE001
        return False


def _print_window(hwnd: int, width: int, height: int) -> Image.Image | None:
    """用 PrintWindow(PW_RENDERFULLCONTENT) 抓窗口内容；失败返回 None。

    对 Electron/硬件渲染窗口经常返回全黑，由调用方用屏幕区域截图兜底。
    """
    if width <= 0 or height <= 0:
        return None
    hdc_screen = user32.GetDC(None)
    if not hdc_screen:
        return None
    hdc_mem = None
    hbmp = None
    old = None
    try:
        hdc_mem = gdi32.CreateCompatibleDC(hdc_screen)
        if not hdc_mem:
            return None
        hbmp = gdi32.CreateCompatibleBitmap(hdc_screen, width, height)
        if not hbmp:
            return None
        old = gdi32.SelectObject(hdc_mem, hbmp)
        if not user32.PrintWindow(wt.HWND(hwnd), hdc_mem, PW_RENDERFULLCONTENT):
            return None
        bmi = BITMAPINFOHEADER()
        bmi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.biWidth = width
        # 负高度 = top-down DIB（实测：正高度 + frombuffer 会上下翻转）
        bmi.biHeight = -height
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bmi.biCompression = 0  # BI_RGB
        buf = ctypes.create_string_buffer(width * height * 4)
        got = gdi32.GetDIBits(hdc_mem, hbmp, 0, height, buf, ctypes.byref(bmi), DIB_RGB_COLORS)
        if got == 0:
            return None
        # top-down 缓冲：orientation=0 不做垂直翻转
        return Image.frombuffer("RGB", (width, height), buf, "raw", "BGRX", 0, 0).copy()
    except OSError as exc:
        log.debug("PrintWindow 失败：%s", exc)
        return None
    finally:
        try:
            if hdc_mem and old:
                gdi32.SelectObject(hdc_mem, old)
        except OSError:
            pass
        if hbmp:
            gdi32.DeleteObject(hbmp)
        if hdc_mem:
            gdi32.DeleteDC(hdc_mem)
        if hdc_screen:
            user32.ReleaseDC(None, hdc_screen)


def _target_error(message: str):
    """延迟构造 pb.target.TargetError（避免 win32auto ↔ target 循环导入）。"""
    try:
        from .target import TargetError
    except Exception:  # noqa: BLE001 - 单独引用本模块时退化为 Win32Error
        return Win32Error(message)
    return TargetError(message)


def capture_hwnd(hwnd) -> Image.Image:
    """截取指定窗口，返回 PIL RGB 图像（窗口外框尺寸，物理像素）。

    策略：PrintWindow(PW_RENDERFULLCONTENT) 优先（可截后台窗口），
    全黑/失败则回退为屏幕区域截图（需要窗口在前台可见）。

    参数：hwnd 窗口句柄。
    返回：PIL.Image.Image（RGB）。
    异常：
        - 句柄非法/窗口已关闭 → :class:`Win32Error`；
        - 窗口最小化 → ``TargetError("窗口已最小化")``（延迟导入，避免循环依赖）；
        - 窗口不可见 / 截图全黑且无法回退 → ``TargetError``。
    """
    h = _hwnd(hwnd)
    if not is_window(h):
        raise Win32Error("窗口已关闭或句柄无效")
    if user32.IsIconic(wt.HWND(h)):
        raise _target_error("窗口已最小化")
    if not user32.IsWindowVisible(wt.HWND(h)):
        raise _target_error("窗口不可见（可能被隐藏或关闭）")
    r = window_rect(h)
    w, hh = int(r["width"]), int(r["height"])
    if w <= 0 or hh <= 0:
        raise _target_error("窗口尺寸为 0，无法截图")

    img = _print_window(h, w, hh)
    if img is not None and not _is_blank_image(img):
        return img

    log.debug("PrintWindow 不可用或全黑，回退屏幕区域截图：hwnd=%s", h)
    try:
        img2 = capture(r)
    except Win32Error as exc:
        raise _target_error(f"截图失败：{exc}") from exc
    if _is_blank_image(img2):
        raise _target_error("窗口截图为空（窗口可能被完全遮挡或使用独占全屏渲染）")
    return img2


def save_png(img: Image.Image, path: str) -> str:
    """把图像保存为 PNG（自动创建父目录）。

    返回保存后的绝对路径。异常：PIL 保存失败时抛 :class:`Win32Error`。
    """
    try:
        parent = os.path.dirname(os.path.abspath(path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        img.save(path, "PNG")
        return os.path.abspath(path)
    except Exception as exc:  # noqa: BLE001
        raise Win32Error(f"保存 PNG 失败 {path}: {exc}") from exc


# ---------------------------------------------------------------------------
# 鼠标 / 键盘 / 剪贴板
# ---------------------------------------------------------------------------
def _send_inputs(inputs: list[INPUT]) -> None:
    """发送一批 SendInput 事件；失败抛 :class:`Win32Error`。"""
    if not inputs:
        return
    arr = (INPUT * len(inputs))(*inputs)
    n = user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))
    if n != len(inputs):
        err = ctypes.get_last_error()
        raise Win32Error(f"SendInput 失败（已发送 {n}/{len(inputs)}，错误码 {err}）")


def _key_event(vk: int, up: bool) -> None:
    inp = INPUT()
    inp.type = INPUT_KEYBOARD
    inp.ki.wVk = int(vk)
    inp.ki.wScan = 0
    inp.ki.dwFlags = KEYEVENTF_KEYUP if up else 0
    _send_inputs([inp])


def _unicode_events(text: str) -> list[INPUT]:
    """把文本拆成 KEYEVENTF_UNICODE 按键事件（UTF-16 码元逐个发送）。"""
    events: list[INPUT] = []
    raw = text.encode("utf-16-le")
    for i in range(0, len(raw), 2):
        code = int.from_bytes(raw[i : i + 2], "little")
        for up in (False, True):
            inp = INPUT()
            inp.type = INPUT_KEYBOARD
            inp.ki.wVk = 0
            inp.ki.wScan = code
            inp.ki.dwFlags = KEYEVENTF_UNICODE | (KEYEVENTF_KEYUP if up else 0)
            events.append(inp)
    return events


_VK_NAMES = {
    "ctrl": 0x11, "control": 0x11, "shift": 0x10, "alt": 0x12, "menu": 0x12,
    "win": 0x5B, "lwin": 0x5B, "rwin": 0x5C,
    "enter": 0x0D, "return": 0x0D, "tab": 0x09, "esc": 0x1B, "escape": 0x1B,
    "space": 0x20, "backspace": 0x08, "back": 0x08,
    "delete": 0x2E, "del": 0x2E, "insert": 0x2D, "ins": 0x2D,
    "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
    "home": 0x24, "end": 0x23, "pageup": 0x21, "pagedown": 0x22,
    "capslock": 0x14, "numlock": 0x90, "scrolllock": 0x91,
    "printscreen": 0x2C, "pause": 0x13,
    "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73, "f5": 0x74, "f6": 0x75,
    "f7": 0x76, "f8": 0x77, "f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
    "+": 0xBB, "=": 0xBB, "-": 0xBD, ",": 0xBC, ".": 0xBE, "/": 0xBF,
    ";": 0xBA, "'": 0xDE, "[": 0xDB, "]": 0xDD, "\\": 0xDC, "`": 0xC0,
}


def _vk_token(token: str) -> int:
    """把按键名解析成虚拟键码。无法识别抛 :class:`Win32Error`。"""
    t = (token or "").strip().lower()
    if not t:
        raise Win32Error("按键名为空")
    if t in _VK_NAMES:
        return _VK_NAMES[t]
    if len(t) == 1:
        ch = t.upper()
        if "A" <= ch <= "Z" or "0" <= ch <= "9":
            return ord(ch)
        code = user32.VkKeyScanW(ord(ch))
        if code != -1:
            return code & 0xFF
    raise Win32Error(f"无法识别的按键名：{token!r}")


def key_combo(*keys: str) -> None:
    """按顺序按下按键再逆序释放，例如 ``key_combo("ctrl","a")``、``key_combo("enter")``。

    参数：keys 可一次传多个，也可传 ``"ctrl+enter"`` 这种带 ``+`` 的组合。
    异常：按键名无法识别 / SendInput 失败抛 :class:`Win32Error`。
    """
    tokens: list[str] = []
    for k in keys:
        if not isinstance(k, str):
            raise Win32Error(f"按键必须是字符串：{k!r}")
        if "+" in k and k.lower() not in _VK_NAMES:
            tokens.extend(x for x in k.split("+") if x)
        elif k:
            tokens.append(k)
    if not tokens:
        raise Win32Error("key_combo 至少需要一个按键")
    vks = [_vk_token(t) for t in tokens]
    down = []
    for vk in vks:
        inp = INPUT()
        inp.type = INPUT_KEYBOARD
        inp.ki.wVk = vk
        down.append(inp)
    up = []
    for vk in reversed(vks):
        inp = INPUT()
        inp.type = INPUT_KEYBOARD
        inp.ki.wVk = vk
        inp.ki.dwFlags = KEYEVENTF_KEYUP
        up.append(inp)
    _send_inputs(down + up)


def _send_mouse(flags: int) -> None:
    inp = INPUT()
    inp.type = INPUT_MOUSE
    inp.mi.dx = 0
    inp.mi.dy = 0
    inp.mi.mouseData = 0
    inp.mi.dwFlags = flags
    _send_inputs([inp])


_BUTTON_FLAGS = {
    "left": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    "right": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
    "middle": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
}


def _abs_mouse_input(x: int, y: int) -> INPUT:
    """构造「绝对坐标移动」鼠标事件（坐标归一化到虚拟桌面 0~65535）。"""
    vr = virtual_screen()
    nx = int(round((int(x) - vr["left"]) * 65535.0 / max(1, vr["width"] - 1)))
    ny = int(round((int(y) - vr["top"]) * 65535.0 / max(1, vr["height"] - 1)))
    inp = INPUT()
    inp.type = INPUT_MOUSE
    inp.mi.dx = max(0, min(65535, nx))
    inp.mi.dy = max(0, min(65535, ny))
    inp.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE
    return inp


def _button_input(flag: int) -> INPUT:
    """构造「按下/抬起」鼠标事件。"""
    inp = INPUT()
    inp.type = INPUT_MOUSE
    inp.mi.dwFlags = flag
    return inp


def click(x: int, y: int, button: str = "left") -> None:
    """在物理像素坐标 (x, y) 点击一次鼠标。

    默认用 ``SendInput``（绝对坐标移动 + 按下 + 抬起，一次性提交），比 SetCursorPos
    在受限进程/全屏程序下更可靠；SendInput 失败时回退 SetCursorPos + 相对按钮事件。

    参数：
        x, y: 物理像素屏幕坐标（可为负，多显示器）。
        button: ``"left"`` / ``"right"`` / ``"middle"``。
    异常：坐标非整数 / 按钮名非法 / 两种方式都失败抛 :class:`Win32Error`。
    """
    flags = _BUTTON_FLAGS.get((button or "").lower())
    if not flags:
        raise Win32Error(f"不支持的鼠标按键：{button!r}")
    try:
        px, py = int(x), int(y)
    except (TypeError, ValueError) as exc:
        raise Win32Error(f"鼠标坐标必须是整数：{x!r}, {y!r}") from exc
    try:
        _send_inputs([_abs_mouse_input(px, py), _button_input(flags[0]), _button_input(flags[1])])
        return
    except Win32Error as exc:
        log.debug("SendInput 绝对坐标点击失败，回退 SetCursorPos：%s", exc)
    if not user32.SetCursorPos(px, py):
        raise Win32Error(f"SetCursorPos 失败：({px}, {py})")
    time.sleep(0.01)
    _send_mouse(flags[0])
    time.sleep(0.02)
    _send_mouse(flags[1])


def click_center(rect: dict, button: str = "left") -> None:
    """点击矩形中心（物理像素坐标）。"""
    r = _norm_rect(rect)
    if r["width"] <= 0 or r["height"] <= 0:
        raise Win32Error(f"点击区域无效：{r!r}")
    click(r["left"] + r["width"] // 2, r["top"] + r["height"] // 2, button)


# ---------------------------------------------------------------------------
# 剪贴板（CF_UNICODETEXT，64 位安全）
# ---------------------------------------------------------------------------
def set_clipboard_text(text: str) -> bool:
    """把文本写入系统剪贴板（CF_UNICODETEXT）。

    剪贴板被其他程序占用时重试 5 次、每次间隔 50ms（约定 §4.4）。
    返回是否成功；失败返回 False 并记录 warning，不抛异常。
    """
    text = "" if text is None else str(text)
    raw = (text + "\x00").encode("utf-16-le")
    for attempt in range(5):
        if user32.OpenClipboard(None):
            try:
                if not user32.EmptyClipboard():
                    log.warning("EmptyClipboard 失败")
                    return False
                h = kernel32.GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, len(raw))
                if not h:
                    raise Win32Error("GlobalAlloc 分配剪贴板内存失败")
                ptr = kernel32.GlobalLock(h)
                if not ptr:
                    kernel32.GlobalFree(h)
                    raise Win32Error("GlobalLock 失败")
                try:
                    ctypes.memmove(ptr, raw, len(raw))
                finally:
                    kernel32.GlobalUnlock(h)
                if user32.SetClipboardData(CF_UNICODETEXT, h):
                    return True
                # SetClipboardData 失败时所有权仍在我们手里，需要释放
                kernel32.GlobalFree(h)
                log.warning("SetClipboardData 失败（第 %d 次）", attempt + 1)
                return False
            finally:
                user32.CloseClipboard()
        time.sleep(0.05)
    log.warning("剪贴板被占用，写入失败（已重试 5 次）")
    return False


def get_clipboard_text() -> str | None:
    """读取剪贴板文本（CF_UNICODETEXT）。无文本或被占用时返回 None。"""
    for _ in range(5):
        if user32.OpenClipboard(None):
            try:
                h = user32.GetClipboardData(CF_UNICODETEXT)
                if not h:
                    return None
                ptr = kernel32.GlobalLock(h)
                if not ptr:
                    return None
                try:
                    return ctypes.wstring_at(ptr)
                finally:
                    kernel32.GlobalUnlock(h)
            finally:
                user32.CloseClipboard()
        time.sleep(0.05)
    return None


def type_text(text: str) -> None:
    """输入文本（中文安全）：优先「剪贴板 + Ctrl+V」，失败回退 SendInput 逐字符。

    参数：text 要输入的文本（空串直接返回）。
    异常：两种方式都失败时抛 :class:`Win32Error`。
    """
    text = "" if text is None else str(text)
    if not text:
        return
    if set_clipboard_text(text):
        key_combo("ctrl", "v")
        time.sleep(0.05)
        return
    # 回退：SendInput 逐字符 Unicode（不会经过剪贴板，某些应用/输入法下可能失效）
    log.warning("剪贴板不可用，回退 SendInput 逐字符输入")
    events = _unicode_events(text)
    if not events:
        return
    _send_inputs(events)
    time.sleep(0.05)


# ---------------------------------------------------------------------------
# 图像差异
# ---------------------------------------------------------------------------
def region_changed(
    img1: Image.Image,
    img2: Image.Image,
    region: dict | None = None,
    *,
    pixel_delta: int = 12,
    ratio: float = 0.002,
) -> bool:
    """用 numpy 比较两张截图在指定区域内是否「明显变化」。

    参数：
        img1, img2: 同尺寸 PIL 图像（一般来自 :func:`capture`）。
        region: 可选的**图像内相对坐标**矩形，只比较该区域；``None`` 表示整图。
        pixel_delta: 单像素灰度差超过该值才算「变了」（默认 12，可忽略抗锯齿抖动）。
        ratio: 变化像素占比阈值（默认 0.002 = 0.2%，可忽略闪烁光标）。
    返回：``True`` 表示变化。尺寸不一致直接返回 True。
    异常：PIL/numpy 转换失败时记录 warning 并返回 True（宁可多等一轮）。
    """
    if img1 is None or img2 is None:
        return True
    try:
        import numpy as np
    except ImportError:  # pragma: no cover - 环境已确认有 numpy
        log.warning("numpy 不可用，退化为逐像素比较")
        return img1.tobytes() != img2.tobytes()
    try:
        a = np.asarray(img1.convert("L"), dtype=np.int16)
        b = np.asarray(img2.convert("L"), dtype=np.int16)
    except Exception as exc:  # noqa: BLE001
        log.warning("图像转数组失败：%s", exc)
        return True
    if a.shape != b.shape:
        return True
    if region:
        r = _norm_rect(region)
        x0 = max(0, r["left"])
        y0 = max(0, r["top"])
        x1 = min(a.shape[1], r["left"] + r["width"])
        y1 = min(a.shape[0], r["top"] + r["height"])
        if x1 <= x0 or y1 <= y0:
            return False
        a = a[y0:y1, x0:x1]
        b = b[y0:y1, x0:x1]
    diff = np.abs(a - b)
    total = diff.size
    if total == 0:
        return False
    changed_px = int((diff > pixel_delta).sum())
    return (changed_px / float(total)) > ratio or float(diff.mean()) > (pixel_delta / 2.0)


def force_foreground(hwnd, timeout_s: float = 1.5) -> bool:
    """确保窗口在前台：已在则立即 True，否则调用 :func:`focus_window`。"""
    if is_foreground(hwnd):
        return True
    return focus_window(hwnd, timeout_s=timeout_s)


# 模块导入即启用 DPI 感知（契约 §4.4 要求）
dpi_aware()
_SCREEN_PHYS = screen_size()
SCREEN_PHYS_W = _SCREEN_PHYS["width"]
SCREEN_PHYS_H = _SCREEN_PHYS["height"]
_SX, _SY = screen_scale()
SCREEN_W = max(1, int(round(SCREEN_PHYS_W / _SX)))
SCREEN_H = max(1, int(round(SCREEN_PHYS_H / _SY)))
