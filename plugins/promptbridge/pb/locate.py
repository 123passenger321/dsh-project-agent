"""pb/locate.py — 桌面目标控件的动态定位（按当下截图找控件，不依赖固定坐标）。

为什么需要：
    桌面 AI 客户端多是 Electron/Chromium，输入框和发送按钮是页面里的 DOM 元素，
    没有独立的 Win32 子窗口句柄，`FindWindowEx` / `SendMessage` 都够不到它们；
    同一份应用在「欢迎页 / 会话页 / 不同缩放」下控件位置又会变。
    而读它的前端代码（app.asar）只能知道 DOM 结构，没有 CDP/UIA 执行通道也点不到。

做法：
    每次发送前对目标窗口截一张图，在「底部工具条」区域里找**高饱和度的圆形色块**
    （发送箭头 / 停止按钮都是前景色圆形按钮），取最靠右且形状接近正圆的那个，
    得到当次真实的屏幕坐标；找不到再退回 OCR 文本里的「发送」按钮，最后才用配置坐标。

依赖：Pillow（本机已随 DSH 运行时装好）。
"""
from __future__ import annotations

from typing import Iterable, Optional


def _downscale(img, target_width: int = 900):
    """等比缩放到目标宽度（窄图不放大），返回 (image, scale)。"""
    if img.width <= target_width:
        return img, 1.0
    scale = img.width / float(target_width)
    return img.resize((target_width, max(1, int(img.height / scale)))), scale


def _components(mask, w: int, h: int, *, limit: int = 4000) -> list[dict]:
    """对二值 mask 做连通域标记（4 邻域 BFS），返回 [{x0,y0,x1,y1,area}]。"""
    seen = bytearray(w * h)
    out: list[dict] = []
    src = mask
    for start in range(w * h):
        if src[start] == 0 or seen[start]:
            continue
        stack = [start]
        seen[start] = 1
        x0 = x1 = start % w
        y0 = y1 = start // w
        area = 0
        while stack:
            idx = stack.pop()
            area += 1
            x = idx % w
            y = idx // w
            if x < x0:
                x0 = x
            elif x > x1:
                x1 = x
            if y < y0:
                y0 = y
            elif y > y1:
                y1 = y
            if x > 0 and src[idx - 1] and not seen[idx - 1]:
                seen[idx - 1] = 1
                stack.append(idx - 1)
            if x + 1 < w and src[idx + 1] and not seen[idx + 1]:
                seen[idx + 1] = 1
                stack.append(idx + 1)
            if y > 0 and src[idx - w] and not seen[idx - w]:
                seen[idx - w] = 1
                stack.append(idx - w)
            if y + 1 < h and src[idx + w] and not seen[idx + w]:
                seen[idx + w] = 1
                stack.append(idx + w)
        if 40 <= area <= limit:
            out.append({"x0": x0, "y0": y0, "x1": x1, "y1": y1, "area": area})
    return out


def find_send_point(img, *, bottom_ratio: float = 0.30, offset=None) -> Optional[dict]:
    """在当前窗口截图里找「发送/停止」圆形按钮，返回屏幕坐标与该次缩放。

    参数：
        img: PIL.Image，目标窗口截图（物理像素）。
        bottom_ratio: 只在窗口底部这一比例内找，避免误命中正文里的圆点/头像。
        offset: 窗口左上角在屏幕上的 (left, top)，用于把图内坐标还原成屏幕坐标。
    返回：{"x","y","radius","scale","source"} 或 None。
    """
    if img is None or img.width < 50 or img.height < 50:
        return None
    small, scale = _downscale(img)
    w, h = small.size
    y_from = int(h * (1.0 - max(0.05, min(bottom_ratio, 0.9))))
    pixels = small.convert("RGB").load()

    mask = bytearray(w * h)
    for y in range(y_from, h):
        row = y * w
        for x in range(w):
            r, g, b = pixels[x, y]
            mx, mn = max(r, g, b), min(r, g, b)
            # 高饱和（彩色按钮）或高亮度（浅色按钮）都算候选；背景是深灰，不会命中
            if (mx - mn) >= 45 or mx >= 205:
                mask[row + x] = 1

    candidates = []
    for comp in _components(mask, w, h):
        cw = comp["x1"] - comp["x0"] + 1
        ch = comp["y1"] - comp["y0"] + 1
        if cw < 12 or ch < 12:
            continue
        ratio = cw / float(ch)
        if not (0.55 <= ratio <= 1.8):
            continue
        fill = comp["area"] / float(cw * ch)
        if fill < 0.35:            # 细长文字/边框会被过滤掉
            continue
        candidates.append({
            "cx": (comp["x0"] + comp["x1"]) / 2.0,
            "cy": (comp["y0"] + comp["y1"]) / 2.0,
            "radius": max(cw, ch) / 2.0,
            "fill": fill,
            "area": comp["area"],
        })
    if not candidates:
        return None
    # 发送按钮在工具条最右侧：取最靠右的候选（同 x 时取更大的圆）
    best = max(candidates, key=lambda c: (c["cx"], c["area"]))
    left, top = (offset or (0, 0))
    return {
        "x": int(round(left + best["cx"] * scale)),
        "y": int(round(top + best["cy"] * scale)),
        "radius": int(round(best["radius"] * scale)),
        "scale": scale,
        "source": "blob",
    }


def looks_like_stop(img, point: dict) -> bool:
    """判断定位到的按钮当前是「停止生成」（方块）还是「发送」（箭头）。

    依据圆形按钮内部浅色图形的填充度：方块几乎填满外接框，箭头/纸飞机则稀疏得多。
    判定失败时返回 False（按「可发送」处理，避免误点停止）。
    """
    try:
        radius = max(6, int(point.get("radius") or 0))
        cx = int(point["x"])
        cy = int(point["y"])
        # point 是屏幕坐标；调用方应传入同源的图内坐标换算后的值（见 _locate_send）
        box = (
            max(0, cx - radius),
            max(0, cy - radius),
            min(img.width, cx + radius),
            min(img.height, cy + radius),
        )
        icon = img.crop(box).convert("RGB")
    except Exception:  # noqa: BLE001 - 定位失败不影响发送
        return False
    pixels = icon.load()
    white = 0
    x0 = y0 = 10 ** 9
    x1 = y1 = -1
    for y in range(icon.height):
        for x in range(icon.width):
            r, g, b = pixels[x, y]
            if r >= 225 and g >= 225 and b >= 225:
                white += 1
                x0 = min(x0, x)
                y0 = min(y0, y)
                x1 = max(x1, x)
                y1 = max(y1, y)
    if white < 20 or x1 < 0:
        return False
    bw = x1 - x0 + 1
    bh = y1 - y0 + 1
    fill = white / float(bw * bh)
    aspect = bw / float(bh) if bh else 0
    return fill >= 0.78 and 0.75 <= aspect <= 1.35


def find_send_by_text(lines: Iterable[dict], *, offset=None) -> Optional[dict]:
    """OCR 兜底：找带「发送」的文本行（有些客户端发送是文字按钮）。"""
    best = None
    for ln in lines or []:
        text = str(ln.get("text") or "")
        if "发送" not in text and "send" not in text.lower():
            continue
        cy = float(ln.get("y") or 0) + float(ln.get("h") or 0) / 2.0
        cx = float(ln.get("x") or 0) + float(ln.get("w") or 0) / 2.0
        if best is None or cy > best["cy"]:
            best = {"cx": cx, "cy": cy}
    if not best:
        return None
    left, top = (offset or (0, 0))
    return {"x": int(round(left + best["cx"])), "y": int(round(top + best["cy"])), "radius": 0, "scale": 1.0, "source": "ocr"}
