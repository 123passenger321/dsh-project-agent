"""DSH 电脑操控期间的 DeepSeek 鲸鱼光标（官方标优先，内置形状兜底）。

优先级
------
1. `promptbridge/assets/deepseek-whale.svg|png|ico` —— 官方鲸鱼标，**形状不做任何改动**：
   裁掉透明边、等比缩放居中（不拉伸）、多尺寸 32/48/64 写成同一个 .cur。
2. 找不到官方标时退回内置手绘鲸鱼（扁平剪影 + V 形尾鳍），只作占位。

SVG 栅格化
----------
本机没有 SVG 库，但 DSH 自带的 Electron 运行时里有 sharp，所以用
`ELECTRON_RUN_AS_NODE=1 <DSH_NODE_EXECUTABLE>` 跑一段极小的 mjs 完成 SVG→PNG。
PNG/ICO 直接用 PIL 打开，无需外部依赖。

还原
----
只在 show_for(ms) 窗口期内 `SetSystemCursor(OCR_NORMAL)`；到点、进程退出、异常都走
`SystemParametersInfoW(SPI_SETCURSORS)`。进程被强杀时可能停在鲸鱼态，跑一次 restore()
或重启 explorer 即可。
"""

from __future__ import annotations

import atexit
import ctypes
import ctypes.wintypes as wt
import logging
import os
import struct
import subprocess
import tempfile
import threading
import time
from typing import Optional

__all__ = ["WhaleCursor", "CURSOR", "draw_whale", "official_asset_path"]

LOG = logging.getLogger("pb.cursor")

SPI_SETCURSORS = 0x0057
IMAGE_CURSOR = 2
LR_LOADFROMFILE = 0x0010
OCR_NORMAL = 32512

BACK_BLUE = (64, 96, 240, 255)
BELLY_BLUE = (176, 202, 255, 255)
TAIL_BLUE = (56, 84, 226, 255)
EYE_WHITE = (255, 255, 255, 255)
EYE_DARK = (10, 22, 56, 255)
LINE = (30, 52, 150, 255)

ASSET_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets")
ASSET_NAMES = ("deepseek-whale.svg", "deepseek-whale.png", "deepseek-whale.ico",
               "deepseek.svg", "deepseek.png")

RASTERIZER_JS = """
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
const req = createRequire(import.meta.url)
const [, , svgPath, outPath, sizeArg] = process.argv
const size = Math.max(8, Number(sizeArg) || 64)
const sharp = req(process.env.PROMPTBRIDGE_SHARP_MODULE || 'sharp')
const png = await sharp(svgPath, { density: 384 })
  .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
  .png()
  .toBuffer()
writeFileSync(outPath, png)
"""

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.SetSystemCursor.argtypes = [ctypes.c_void_p, wt.DWORD]
user32.SetSystemCursor.restype = wt.BOOL
user32.LoadImageW.argtypes = [ctypes.c_void_p, wt.LPCWSTR, wt.UINT, ctypes.c_int, ctypes.c_int, wt.UINT]
user32.LoadImageW.restype = ctypes.c_void_p
user32.CopyIcon.argtypes = [ctypes.c_void_p]
user32.CopyIcon.restype = ctypes.c_void_p
user32.DestroyCursor.argtypes = [ctypes.c_void_p]
user32.SystemParametersInfoW.argtypes = [wt.UINT, wt.UINT, ctypes.c_void_p, wt.UINT]
user32.SystemParametersInfoW.restype = wt.BOOL


def official_asset_path() -> Optional[str]:
    """返回官方鲸鱼标文件路径；没有则 None。"""
    for name in ASSET_NAMES:
        candidate = os.path.join(ASSET_DIR, name)
        if os.path.isfile(candidate):
            return candidate
    return None


def _rasterize_svg(svg_path: str, size: int) -> str:
    """用 DSH 运行时里的 sharp 把 SVG 转成指定边长的 PNG，返回临时 PNG 路径。"""
    node_exe = os.environ.get("DSH_NODE_EXECUTABLE") or ""
    if not node_exe or not os.path.isfile(node_exe):
        raise OSError("找不到 DSH_NODE_EXECUTABLE，无法栅格化 SVG（请改用 PNG 放进去）")
    folder = os.path.join(tempfile.gettempdir(), "dsh-whale-cursor")
    os.makedirs(folder, exist_ok=True)
    script = os.path.join(folder, "rasterize.mjs")
    with open(script, "w", encoding="utf-8") as fh:
        fh.write(RASTERIZER_JS)
    out_png = os.path.join(folder, f"official-{size}.png")
    env = dict(os.environ, ELECTRON_RUN_AS_NODE="1")
    if not env.get("PROMPTBRIDGE_SHARP_MODULE"):
        install_dir = env.get("DSH_INSTALL_DIR") or ""
        if install_dir:
            env["PROMPTBRIDGE_SHARP_MODULE"] = os.path.normpath(os.path.join(install_dir, "..", "..", "sharp"))
        else:
            env["PROMPTBRIDGE_SHARP_MODULE"] = os.path.join(
                os.path.dirname(node_exe), "resources", "app.asar", "dsh", "node_modules", "sharp")
    proc = subprocess.run([node_exe, script, svg_path, out_png, str(size)],
                          capture_output=True, text=True, timeout=90, env=env)
    if proc.returncode != 0 or not os.path.isfile(out_png):
        raise OSError((proc.stderr or "SVG 栅格化失败").strip()[:300])
    return out_png


def _fit_square(img, size: int):
    """裁掉透明边、等比缩放并居中到 size×size（不拉伸形状）。"""
    from PIL import Image

    img = img.convert("RGBA")
    bbox = img.getbbox()
    if bbox:
        img = img.crop(bbox)
    scale = min(size / max(1, img.width), size / max(1, img.height))
    new_size = (max(1, int(round(img.width * scale))), max(1, int(round(img.height * scale))))
    img = img.resize(new_size, Image.LANCZOS)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(img, ((size - new_size[0]) // 2, (size - new_size[1]) // 2), img)
    return canvas


def _load_official_images(sizes):
    """把官方标加载成多尺寸位图；不可用返回 None。"""
    from PIL import Image

    asset = official_asset_path()
    if not asset:
        return None
    try:
        if asset.lower().endswith(".svg"):
            images = []
            for size in sizes:
                png = _rasterize_svg(asset, size * 4)
                with Image.open(png) as im:
                    images.append(_fit_square(im.copy(), size))
            return images
        with Image.open(asset) as im:
            base = im.copy()
        return [_fit_square(base, size) for size in sizes]
    except Exception as exc:  # noqa: BLE001 - 官方标不可用退回内置形状
        LOG.warning("官方标加载失败，退回内置鲸鱼：%s", exc)
        return None


def draw_whale(size: int = 32):
    """内置兜底鲸鱼（扁平剪影），返回 RGBA 图像。"""
    from PIL import Image, ImageDraw

    k = 8
    n = size * k
    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def X(v):
        return v * n

    d.polygon([(X(0.66), X(0.55)), (X(0.99), X(0.16)), (X(0.86), X(0.52)),
               (X(0.97), X(0.80)), (X(0.64), X(0.63))], fill=TAIL_BLUE)
    d.ellipse((X(0.05), X(0.34), X(0.72), X(0.76)), fill=BACK_BLUE)
    d.ellipse((X(0.05), X(0.55), X(0.66), X(0.79)), fill=BELLY_BLUE)
    d.ellipse((X(0.05), X(0.34), X(0.72), X(0.58)), fill=BACK_BLUE)
    ex, ey, er = X(0.205), X(0.455), X(0.055)
    d.ellipse((ex - er, ey - er, ex + er, ey + er), fill=EYE_WHITE)
    pr = er * 0.52
    d.ellipse((ex - pr, ey - pr, ex + pr, ey + pr * 1.05), fill=EYE_DARK)
    d.arc((X(0.14), X(0.50), X(0.42), X(0.68)), start=20, end=78, fill=LINE, width=max(1, k // 2))
    return img.resize((size, size), Image.LANCZOS)


def _write_cur(images, path: str, hotspot=(2, 2)) -> str:
    """多尺寸 .cur（ICO type=2），所有条目写同一热点。"""
    from io import BytesIO

    buf = BytesIO()
    images[0].save(buf, format="ICO", sizes=[im.size for im in images])
    data = bytearray(buf.getvalue())
    struct.pack_into("<H", data, 2, 2)
    count = struct.unpack_from("<H", data, 4)[0]
    for index in range(count):
        struct.pack_into("<HH", data, 6 + index * 16 + 4, hotspot[0], hotspot[1])
    with open(path, "wb") as fh:
        fh.write(bytes(data))
    return path


class WhaleCursor:
    """鲸鱼光标控制器：show_for(ms) 显示，定时/退出自动还原。"""

    def __init__(self, sizes=(32, 48, 64)) -> None:
        self.sizes = tuple(sizes)
        self._lock = threading.Lock()
        self._active = False
        self._timer: Optional[threading.Timer] = None
        self._path: Optional[str] = None
        self._supported: Optional[bool] = None
        self._applied_at = 0.0
        self._source = "drawn"
        atexit.register(self.restore)

    def show_for(self, ms: int = 2000) -> bool:
        duration = max(100, int(ms))
        with self._lock:
            if not self._install_locked():
                return False
            self._active = True
            self._applied_at = time.time()
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(duration / 1000.0, self.restore)
            self._timer.daemon = True
            self._timer.start()
        return True

    def restore(self) -> None:
        with self._lock:
            timer, self._timer = self._timer, None
            was_active = self._active
            self._active = False
        if timer is not None:
            timer.cancel()
        if not was_active:
            return
        try:
            user32.SystemParametersInfoW(SPI_SETCURSORS, 0, None, 0)
        except Exception as exc:  # noqa: BLE001
            LOG.warning("还原光标失败：%s", exc)

    def status(self) -> dict:
        return {"active": self._active, "supported": self._supported, "source": self._source,
                "asset": official_asset_path(), "applied_at": self._applied_at, "file": self._path}

    def preview_png(self, path: str, size: int = 256) -> str:
        images = _load_official_images((size,))
        (images[0] if images else draw_whale(size)).save(path)
        return path

    def preview_sheet(self, path: str) -> str:
        """对比图：左 256px 效果，右 32px 实际点阵放大 8 倍。"""
        from PIL import Image

        images = _load_official_images((256, 32))
        if images:
            smooth, small = images
        else:
            smooth, small = draw_whale(256), draw_whale(32)
        actual = small.resize((256, 256), Image.NEAREST)
        sheet = Image.new("RGBA", (528, 256), (24, 24, 28, 255))
        sheet.paste(smooth, (0, 0), smooth)
        sheet.paste(actual, (272, 0), actual)
        sheet.save(path)
        return path

    def _install_locked(self) -> bool:
        if self._active:
            return True
        if self._supported is False:
            return False
        try:
            if self._path is None:
                folder = os.path.join(tempfile.gettempdir(), "dsh-whale-cursor")
                os.makedirs(folder, exist_ok=True)
                images = _load_official_images(self.sizes)
                self._source = "official" if images else "drawn"
                if not images:
                    images = [draw_whale(size) for size in self.sizes]
                self._path = _write_cur(images, os.path.join(folder, "whale.cur"))
            handle = user32.LoadImageW(None, self._path, IMAGE_CURSOR, 0, 0, LR_LOADFROMFILE)
            if not handle:
                raise OSError(f"LoadImageW 失败，GetLastError={ctypes.get_last_error()}")
            copy = user32.CopyIcon(handle)
            if not copy:
                raise OSError("CopyIcon 失败")
            if not user32.SetSystemCursor(copy, OCR_NORMAL):
                user32.DestroyCursor(copy)
                raise OSError(f"SetSystemCursor 失败，GetLastError={ctypes.get_last_error()}")
            self._supported = True
            return True
        except Exception as exc:  # noqa: BLE001
            self._supported = False
            LOG.warning("鲸鱼光标不可用（不影响操控）：%s", exc)
            return False


CURSOR = WhaleCursor()
