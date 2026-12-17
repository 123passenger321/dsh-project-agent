"""PromptBridge —— 桌面目标桥（截图 → OCR 读取 / 激活 → 粘贴发送 / 轮询等待完成）。

负责 A。本模块是纯 Python 逻辑层，把 :mod:`pb.win32auto` 和 :mod:`pb.ocr` 组合成
契约 §4.3 里 ``DesktopTarget`` 所需的「读取 + 发送 + 等待完成」能力：

- :meth:`Bridge.read_chat`   截取聊天区域 → OCR → 合并行 → 剔除自己气泡 → 文本；
- :meth:`Bridge.send_text`   激活目标窗口 → 点击输入框 → 剪贴板粘贴 → 按发送键；
- :meth:`Bridge.wait_reply`  轮询截图，画面变化后静置 ``settle_ms`` 视为回复完成。

坐标与单位
==========
所有对外坐标（``chat_region`` / ``input_box`` / ``exclude_regions`` / ``send_button``）
都是**物理像素屏幕坐标**（与 :mod:`pb.win32auto` 一致）。OCR 返回的行/词坐标是
「聊天区域截图内」的相对像素坐标，本模块内部统一换算回截图坐标系后再过滤。

异常
====
- :class:`BridgeError`：窗口找不到、窗口最小化、剪贴板写入失败、发送方式不支持、
  OCR 连续失败等「无法继续」的情况，message 为可读中文；
- ``TargetError``（由 :mod:`pb.target` 定义）：不在这里抛，由 target 层包装。
"""
from __future__ import annotations

import logging
import os
import re
import time
import unicodedata

from . import win32auto
from .guard import GUARD, guard_ms_from_env
from .ocr import OcrError, get_ocr

log = logging.getLogger("pb.bridge")

# 切换窗口/页面后吞掉真人输入多久（毫秒）；PB_GUARD_MS=0 可关闭。
_GUARD_MS = guard_ms_from_env(2000)

# 输入框占位文案：用来在截图里锚定「输入框在哪」，比写死坐标稳。
_DEFAULT_PLACEHOLDERS = ("描述你的问题", "生成深度研究报告", "发送消息", "输入消息")


class BridgeError(Exception):
    """桌面桥操作失败（窗口/剪贴板/OCR/发送方式）。message 为可读中文。"""


# ---------------------------------------------------------------------------
# 文本处理（纯函数，便于单测）
# ---------------------------------------------------------------------------
_WS_RE = re.compile(r"\s+")


def normalize_text(text: str) -> str:
    """文本归一化，用于「内容是否变化」比较。

    规则：NFKC（全角→半角）→ 去所有空白 → 小写。
    返回空串表示无有效内容。
    """
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", str(text))
    s = _WS_RE.sub("", s)
    return s.lower()


def _join_piece(left: str, right: str) -> str:
    """拼接同一视觉行内的两段文本：两侧都是 ASCII 字母数字时补空格，否则直接连。"""
    if not left:
        return right
    if not right:
        return left
    a, b = left[-1], right[0]
    if a.isascii() and b.isascii() and (a.isalnum() or a in ".,;:%)]") and b.isalnum():
        return left + " " + right
    return left + right


def merge_lines(lines: list[dict]) -> str:
    """把 OCR 行按「同一 y 带合并」还原成可读文本。

    参数：lines 为 ``[{"text","x","y","w","h"}]``（坐标同图，任意坐标系皆可，只要一致）。
    返回：按从上到下、同行从左到右拼接的文本（行间 ``\\n``）。
    异常：无（坏数据行被忽略）。
    """
    valid = []
    for ln in lines or []:
        try:
            txt = str(ln.get("text") or "").strip()
            if not txt:
                continue
            x = int(ln.get("x") or 0)
            y = int(ln.get("y") or 0)
            w = int(ln.get("w") or 0)
            h = int(ln.get("h") or 0)
            valid.append({"text": txt, "x": x, "y": y, "w": w, "h": h})
        except (AttributeError, TypeError, ValueError):
            continue
    if not valid:
        return ""
    heights = [v["h"] for v in valid if v["h"] > 0]
    median_h = sorted(heights)[len(heights) // 2] if heights else 16
    row_tol = max(4, int(median_h * 0.6))
    valid.sort(key=lambda d: (d["y"] + d["h"] // 2, d["x"]))
    rows: list[list[dict]] = []
    for item in valid:
        center = item["y"] + item["h"] / 2.0
        placed = False
        for row in rows:
            row_center = row[0]["y"] + row[0]["h"] / 2.0
            if abs(center - row_center) <= row_tol:
                row.append(item)
                placed = True
                break
        if not placed:
            rows.append([item])
    out_lines: list[str] = []
    for row in rows:
        row.sort(key=lambda d: d["x"])
        text = ""
        for item in row:
            text = _join_piece(text, item["text"])
        if text:
            out_lines.append(text)
    return "\n".join(out_lines)


def line_center_in_rect(line: dict, rect: dict) -> bool:
    """判断 OCR 行的中心点是否落在矩形内（用于剔除用户气泡/输入框）。"""
    try:
        cx = int(line.get("x") or 0) + int(line.get("w") or 0) / 2.0
        cy = int(line.get("y") or 0) + int(line.get("h") or 0) / 2.0
        left = int(rect.get("left", rect.get("x", 0)))
        top = int(rect.get("top", rect.get("y", 0)))
        width = int(rect.get("width", rect.get("w", 0)))
        height = int(rect.get("height", rect.get("h", 0)))
    except (AttributeError, TypeError, ValueError):
        return False
    return left <= cx <= left + width and top <= cy <= top + height


def filter_lines(lines: list[dict], exclude_rects: list[dict] | None = None) -> list[dict]:
    """剔除中心点落在任一排除矩形内的行。

    参数：lines OCR 行列表；exclude_rects 与 lines 同坐标系的矩形列表。
    返回：过滤后的行列表（保持原顺序）。
    异常：无。
    """
    if not exclude_rects:
        return list(lines or [])
    kept = []
    for ln in lines or []:
        if any(line_center_in_rect(ln, r) for r in exclude_rects if r):
            continue
        kept.append(ln)
    return kept


def lines_to_text(lines: list[dict], exclude_rects: list[dict] | None = None) -> str:
    """过滤排除区域后合并成文本（== ``merge_lines(filter_lines(...))``）。"""
    return merge_lines(filter_lines(lines, exclude_rects))


def _cut_raw_by_norm(raw: str, norm_chars: int) -> int:
    """在原文 raw 中定位「归一化后恰好消耗 norm_chars 个字符」的切点索引。"""
    if norm_chars <= 0:
        return 0
    acc = 0
    i = 0
    while i < len(raw) and acc < norm_chars:
        ch = raw[i]
        if ch == "\r":
            i += 1
            continue
        acc += len(normalize_text(ch))
        i += 1
    return i


def extract_new_text(prev_text: str, current_text: str) -> str:
    """从当前全文里提取「相对上一次新增」的部分。

    用于 ``wait_reply``：聊天区 OCR 到的是整段可见历史，需要扣掉旧内容。
    规则：
      1. prev 为空 → 直接返回 current；
      2. 归一化后相同 → 返回空串；
      3. current 以 prev 为前缀 → 返回去掉前缀后的尾部；
      4. 否则返回两者「最长公共前缀」之后的差异部分（应对滚动/重排导致的错位）。
    异常：无。
    """
    cur = current_text or ""
    prev = prev_text or ""
    if not prev:
        return cur.strip()
    np_, nc = normalize_text(prev), normalize_text(cur)
    if not nc or nc == np_:
        return ""
    if nc.startswith(np_):
        cut = _cut_raw_by_norm(cur, len(np_))
        return cur[cut:].strip()
    # 最长公共前缀（按归一化字符逐字比较）
    limit = min(len(np_), len(nc))
    k = 0
    while k < limit and np_[k] == nc[k]:
        k += 1
    cut = _cut_raw_by_norm(cur, k)
    return cur[cut:].strip()


def _norm_and_index(body: str) -> tuple[str, list[int]]:
    """归一化文本，同时保留「归一化字符 → 原文下标」映射（跳过空白、逐字 NFKC+小写）。"""
    chars: list[str] = []
    index: list[int] = []
    for i, ch in enumerate(body):
        if _WS_RE.match(ch):
            continue
        piece = normalize_text(ch)
        if not piece:
            continue
        chars.append(piece)
        index.append(i)
    return "".join(chars), index


def strip_sent_echo(text: str, sent_text: str) -> str:
    """如果读取内容里嵌着「自己刚发送的提示词」，把它连同它前面的旧内容一起去掉。

    参数：text 读取到的全文；sent_text 最近一次发送的文本。
    返回：去掉回显后的文本（无回显则原样返回）。

    为什么是「连同前面的旧内容」：聊天区会随新消息自动滚动，OCR 拿到的是整段可见历史。
    只做前缀 diff 时，一滚动就失效，于是旧对话被当成新回复返回（v0.1 的真实故障）。
    这里改为找最后一次出现的自身提示词：它后面才是这一轮的答案。
    """
    body = text or ""
    sent = sent_text or ""
    if not sent:
        return body
    ns = normalize_text(sent)
    if not ns:
        return body
    nb, index = _norm_and_index(body)
    if not nb:
        return body
    hit = nb.rfind(ns)
    if hit < 0:
        return body
    end = hit + len(ns)
    if end >= len(index):
        return ""
    return body[index[end]:].lstrip("\r\n ").strip()


# ---------------------------------------------------------------------------
# 按「锚点行」切答案（v0.2.1）：桌面 OCR 的两个硬伤——
#   1) 聊天区自动滚动后，前缀 diff 失效，旧对话会混进新回复；
#   2) Markdown 渲染 / OCR 会把 ``<<<COWORK>>>`` 的 ``>>>`` 吃掉。
# 解决办法：发送时在提示词里放一个编号锚点（PB-XXXXXX），读回时按行定位锚点，
# 只取锚点之后、且不像提示词回显的行作为答案；标记行再做 OCR 归一。
# ---------------------------------------------------------------------------
_MARKER_RE = re.compile(r"<<<\s*([A-Za-z0-9_\-]{2,40})\s*>>>")
_CHROME_RE = re.compile(r"^(显示更多|显示更少|收起|展开|复制|重新生成|参考|停止生成|\d+\s*[%％]?$)")
_WORKED_RE = re.compile(r"(工作|思考|生成|已思考)了?\s*\d+(\.\d+)?\s*秒")


def _echo_ratio(line_norm: str, sent_norm: str) -> float:
    """判断一行文本有多大比例是「自己发出去的提示词」，用来丢弃回显行。"""
    if not line_norm or not sent_norm:
        return 0.0
    if line_norm in sent_norm:
        return 1.0
    size = 4
    total = 0
    hit = 0
    for i in range(0, max(1, len(line_norm) - size + 1), size):
        gram = line_norm[i:i + size]
        if len(gram) < size:
            break
        total += 1
        if gram in sent_norm:
            hit += 1
    return (hit / total) if total else 0.0


def canonicalize_marker(text: str, sent_text: str) -> str:
    """把 OCR 读残的约定标记补回标准形式（``<<<COWORK>`` → ``<<<COWORK>>>``）。

    只在「本次提示词确实要求了这个标记」时才修，避免凭空造标记。
    标记与正文挤在同一行时（``<<<COWORK> 1．xxx``）也会拆成两行。
    """
    words = [w.lower() for w in _MARKER_RE.findall(sent_text or "")]
    if not words or not text:
        return text
    out = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped:
            compact = re.sub(r"[^0-9a-z]", "", stripped.lower())
            matched = next((w for w in words if compact == w), "")
            if matched:
                stripped = "<<<" + matched.upper() + ">>>"
            else:
                head = re.match(r"^[<《〈「(]*\s*([0-9a-z_\-]{2,40})\s*[>》〉」)]*\s*[：:、.．]?\s*(.*)$", stripped, re.I)
                if head and head.group(1).lower() in words and head.group(2):
                    stripped = "<<<" + head.group(1).upper() + ">>>\n" + head.group(2).strip()
        out.append(stripped)
    return "\n".join(out).strip()


def _scale_lines(lines: list[dict], factor: float) -> list[dict]:
    """把 OCR 行坐标乘以 factor（OCR 内部缩放时还原到原图坐标系）。"""
    if not lines or factor == 1.0:
        return list(lines or [])
    out = []
    for ln in lines:
        try:
            out.append(
                {
                    "text": ln.get("text") or "",
                    "x": int(round(int(ln.get("x") or 0) * factor)),
                    "y": int(round(int(ln.get("y") or 0) * factor)),
                    "w": int(round(int(ln.get("w") or 0) * factor)),
                    "h": int(round(int(ln.get("h") or 0) * factor)),
                }
            )
        except (AttributeError, TypeError, ValueError):
            continue
    return out


# ---------------------------------------------------------------------------
# 目标窗口解析
# ---------------------------------------------------------------------------
def _norm_rect(rect) -> dict | None:
    """宽松规范化 rect dict（物理像素）；无效返回 None。"""
    if not rect:
        return None
    try:
        left = int(rect.get("left", rect.get("x", 0)))
        top = int(rect.get("top", rect.get("y", 0)))
        width = int(rect.get("width", rect.get("w", 0)))
        height = int(rect.get("height", rect.get("h", 0)))
    except (AttributeError, TypeError, ValueError):
        return None
    if width <= 0 or height <= 0:
        return None
    return {"left": left, "top": top, "width": width, "height": height}


class Bridge:
    """一个桌面目标窗口的操作句柄（读取 / 发送 / 等待）。

    参数：
        profile: :class:`pb.models.TargetProfile`（桌面目标）。
        ocr_client: 可注入的 OCR 实例（默认用 :func:`pb.ocr.get_ocr` 单例），便于测试。
        logger: 可注入 logger，默认 ``logging.getLogger("pb.bridge")``。
    线程安全：方法内部无共享可变状态竞争（window 缓存有锁需求的场景由调用方串行化）。
    """

    def __init__(self, profile, *, ocr_client=None, logger=None) -> None:
        self.profile = profile
        self.log = logger or log
        self._ocr = ocr_client
        self._hwnd: int | None = None
        self._last_sent_text = ""
        self._warned_fallback_region = False
        self._warned_stale_region = False
        self._last_focus_attempt = 0.0
        self._closed = False

    # -- 基础 -------------------------------------------------------------
    def _get_ocr(self):
        if self._ocr is None:
            self._ocr = get_ocr(getattr(self.profile, "ocr_lang", "") or "zh-Hans-CN")
        return self._ocr

    def resolve_window(self) -> int | None:
        """查找目标窗口并缓存句柄。

        返回 hwnd；找不到返回 ``None``（不会抛异常，便于 ``available()`` 使用）。
        """
        cached = self._hwnd
        if cached and win32auto.is_window(cached):
            return cached
        title = getattr(self.profile, "window_title", "") or ""
        proc = getattr(self.profile, "process_name", "") or ""
        found = win32auto.find_window(title, proc)
        if not found:
            self._hwnd = None
            return None
        self._hwnd = int(found["hwnd"])
        return self._hwnd

    def available(self) -> dict:
        """检查目标窗口是否可用。

        返回：``{"ok": bool, "message": str, "hwnd": int|None}``：
          - 找不到窗口 → ok=False，message 说明匹配条件；
          - 窗口最小化 → 自动尝试还原并激活；成功则 ok=True，失败才 ok=False；
          - 正常 → ok=True，message 含窗口标题。
        异常：无（内部捕获所有异常并转为 ok=False）。
        """
        try:
            hwnd = self.resolve_window()
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "message": f"窗口查找失败：{exc}", "hwnd": None}
        if not hwnd:
            title = getattr(self.profile, "window_title", "") or "(未配置窗口标题)"
            return {
                "ok": False,
                "message": f"未找到窗口：标题包含「{title}」，请先启动目标软件或在控制台校准",
                "hwnd": None,
            }
        try:
            if win32auto.is_minimized(hwnd):
                # 最小化不应阻断车道：先自动还原，失败才报错（原先直接返回 ok=False）
                if win32auto.focus_window(hwnd, timeout_s=1.5):
                    title = win32auto.window_title(hwnd)
                    return {"ok": True, "message": f"已自动恢复最小化窗口：{title}", "hwnd": hwnd}
                return {
                    "ok": False,
                    "message": "目标窗口已找到但处于最小化状态，且自动恢复失败，请手动恢复窗口",
                    "hwnd": hwnd,
                }
            title = win32auto.window_title(hwnd)
            return {"ok": True, "message": f"窗口就绪：{title}", "hwnd": hwnd}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "message": f"窗口状态检查失败：{exc}", "hwnd": hwnd}

    def window_rect(self) -> dict | None:
        """返回目标窗口外框物理像素矩形；窗口不存在返回 ``None``。"""
        hwnd = self.resolve_window()
        if not hwnd:
            return None
        try:
            rect = win32auto.window_rect(hwnd)
        except win32auto.Win32Error:
            return None
        if rect.get("width", 0) <= 0 or rect.get("height", 0) <= 0:
            return None
        return rect

    def focus(self) -> None:
        """把目标窗口激活到前台。

        切前台会让用户手里残留的点击/按键落到新窗口里，所以成功激活后立刻开一个
        防误触窗口（默认 2 秒，见 :mod:`pb.guard`）。

        异常：窗口不存在/激活失败抛 :class:`BridgeError`。
        """
        hwnd = self.resolve_window()
        if not hwnd:
            raise BridgeError("未找到目标窗口，无法激活")
        if not win32auto.focus_window(hwnd, timeout_s=1.5):
            raise BridgeError(
                f"无法把目标窗口置为前台（可能被其他全屏程序占用）：{win32auto.window_title(hwnd)!r}"
            )
        if _GUARD_MS > 0:
            first_time = not GUARD.available
            if GUARD.arm(_GUARD_MS) and first_time:
                log.info("已开启 %d ms 输入防误触（切前台后吞掉真人输入）", _GUARD_MS)
            elif not GUARD.available:
                log.debug("防误触钩子不可用：%s", GUARD.status().get("error"))

    # -- 区域 -------------------------------------------------------------
    def chat_rect(self) -> dict:
        """返回聊天区域物理像素矩形。

        优先用 ``profile.chat_region``；未校准时按窗口矩形推算一个保守区域并记录 warning
        （建议在控制台画布上校准，OCR 准确率与区域正确性直接相关）。
        若配置的 chat_region 与当前窗口矩形完全不相交（窗口被移动过/校准失效），
        记录一次 warning 提示重新校准。
        异常：窗口不存在/窗口尺寸为 0 抛 :class:`BridgeError`。
        """
        configured = _norm_rect(getattr(self.profile, "chat_region", None))
        if configured:
            win = self.window_rect()
            if win and not self._warned_stale_region:
                overlap_x = min(configured["left"] + configured["width"], win["left"] + win["width"]) - max(
                    configured["left"], win["left"]
                )
                overlap_y = min(configured["top"] + configured["height"], win["top"] + win["height"]) - max(
                    configured["top"], win["top"]
                )
                if overlap_x <= 0 or overlap_y <= 0:
                    self._warned_stale_region = True
                    self.log.warning(
                        "校准的 chat_region %s 与当前窗口 %s 不重叠，请重新校准坐标",
                        configured,
                        win,
                    )
            return configured
        win = self.window_rect()
        if not win:
            raise BridgeError("目标窗口不存在或尺寸为 0，无法确定聊天区域")
        margin_x = max(4, int(win["width"] * 0.01))
        top = win["top"] + max(48, int(win["height"] * 0.10))
        bottom_reserved = max(80, int(win["height"] * 0.18))
        rect = {
            "left": win["left"] + margin_x,
            "top": top,
            "width": max(1, win["width"] - margin_x * 2),
            "height": max(1, win["height"] - (top - win["top"]) - bottom_reserved),
        }
        if not self._warned_fallback_region:
            self._warned_fallback_region = True
            self.log.warning(
                "目标 %s 未校准 chat_region，暂用推算区域 %s（建议在控制台校准以提高 OCR 准确率）",
                getattr(self.profile, "id", "?"),
                rect,
            )
        return rect

    def input_rect(self) -> dict | None:
        """返回输入框物理像素矩形；未配置返回 ``None``。"""
        return _norm_rect(getattr(self.profile, "input_box", None))

    def send_button_rect(self) -> dict | None:
        """返回发送按钮物理像素矩形；未配置/非 button 模式返回 ``None``。"""
        return _norm_rect(getattr(self.profile, "send_button", None))

    # -- 输入框定位（v0.3）------------------------------------------------
    def _check_integrity(self, hwnd) -> None:
        """目标比我们权限高时直接报错：Windows UIPI 会静默丢弃合成键鼠。

        低完整性（Low IL，例如在受限沙箱里跑）进程往普通 Medium 应用发 SendInput，
        系统不报错也不投递——表现就是「日志说发了、输入框却始终是空的」。这条检查把
        它变成一句能照着做的报错。读不到完整性（或目标不可查询）时不阻断。
        """
        try:
            target_pid = (win32auto.window_process(hwnd) or {}).get("pid")
            mine = win32auto.process_integrity_level()
            target = win32auto.process_integrity_level(target_pid) if target_pid else None
        except Exception:  # noqa: BLE001 - 查询失败不阻断发送
            return
        if mine is not None and target is not None and mine < target:
            raise BridgeError(
                "当前进程权限低于目标应用（%s < %s），Windows 会静默丢弃合成键鼠："
                "请从 DSH 宿主进程或普通终端启动车道，不要在受限沙箱里跑桌面操控"
                % (win32auto.integrity_level_name(mine), win32auto.integrity_level_name(target))
            )

    def _placeholders(self) -> tuple[str, ...]:
        """输入框占位文案；profile.input_placeholders 可覆盖。"""
        raw = getattr(self.profile, "input_placeholders", None) or ()
        items = tuple(str(item).strip() for item in raw if str(item).strip())
        return items or _DEFAULT_PLACEHOLDERS

    def _locate_composer(self, send_point: dict | None = None) -> dict | None:
        """按当前截图锚定输入框，返回屏幕坐标矩形或 ``None``。

        为什么不能写死坐标：Electron 客户端的输入框会随「欢迎页 / 会话页 / 窗口缩放 /
        侧栏折叠」改变位置，写死一次就会长期点歪——点歪后 Ctrl+A 会选中整页文字，
        粘贴进不去，回车也没人接，表现成「提示词发不出去、读到旧回答」。所以每次
        发送前用 OCR 找占位文案，以它为准反推输入框矩形；找不到再退回发送按钮几何，
        最后才用 profile.input_box 兜底。
        """
        hwnd = self.resolve_window()
        win = self.window_rect()
        if not hwnd or not win:
            return None
        win_right = win["left"] + win["width"]
        win_bottom = win["top"] + win["height"]
        found: dict | None = None
        ocr_ok = False
        try:
            img = win32auto.capture_hwnd(hwnd)
            result = self._get_ocr().read(img)
            ocr_ok = True
            lines = _scale_lines(result.get("lines") or [], float(result.get("scale") or 1.0))
            bottom_gate = img.size[1] * 0.55
            words = self._placeholders()
            for line in lines:
                text = str(line.get("text") or "").strip()
                if not text or not any(word in text for word in words):
                    continue
                if float(line.get("y") or 0) < bottom_gate:
                    continue
                # 占位文案左端通常贴着输入框内边距，往上留出工具条、往下留出按钮行。
                right = win_right - 96
                if send_point:
                    right = min(right, int(send_point["x"]) - 36)
                left = max(win["left"], int(line["x"]) - 28)
                top = max(win["top"], int(line["y"]) - 40)
                found = {
                    "left": left,
                    "top": top,
                    "width": max(80, right - left),
                    "height": max(60, int(line.get("h") or 20) + 108),
                }
                break
        except (BridgeError, OcrError, win32auto.Win32Error) as exc:  # noqa: BLE001 - 定位失败只降级
            log.debug("按占位文案定位输入框失败：%s", exc)
        except Exception as exc:  # noqa: BLE001 - 截图/OCR 任何意外都只降级
            log.debug("定位输入框异常，改用几何推算：%s", exc)
        if found is None and send_point and ocr_ok:
            # 没有占位文案（例如正在生成、或占位文案被截断）时，用发送键几何反推：
            # 发送键永远在输入框右下角内侧。
            right = max(win["left"] + 160, int(send_point["x"]) - 36)
            left = max(win["left"] + 40, right - 900)
            top = max(win["top"], int(send_point["y"]) - 130)
            found = {"left": left, "top": top, "width": right - left, "height": 150}
        if found is None:
            found = self.input_rect()
        if not found:
            return None
        # 夹到窗口内，避免点到窗口外。
        left = max(win["left"], found["left"])
        top = max(win["top"], found["top"])
        width = min(found["width"], win_right - left)
        height = min(found["height"], win_bottom - top)
        if width < 40 or height < 24:
            return None
        return {"left": left, "top": top, "width": width, "height": height}

    def _window_lines(self) -> list[dict]:
        """整窗 OCR（行坐标换算到截图原点）。"""
        hwnd = self.resolve_window()
        if not hwnd:
            return []
        img = win32auto.capture_hwnd(hwnd)
        result = self._get_ocr().read(img)
        return _scale_lines(result.get("lines") or [], float(result.get("scale") or 1.0))

    def _window_has_text(self, fragment: str) -> bool | None:
        """整窗 OCR 里是否出现这段文字：True/False/None=读不准。

        不依赖输入框矩形——会话页、欢迎页、新建任务页的输入框位置都不一样，而「这段
        文字有没有出现在窗口里」对所有布局都成立。用它做粘贴复核，才能真正挡住
        「没发出去却继续回车、然后读到旧回答」这条老路。
        """
        body = normalize_text(fragment)
        if not body:
            return None
        try:
            text = normalize_text(lines_to_text(self._window_lines(), []))
        except (BridgeError, OcrError, win32auto.Win32Error) as exc:
            log.debug("整窗 OCR 失败：%s", exc)
            return None
        if not text:
            return None
        head = body[:20]
        return bool(head and head in text)

    def _welcome_composer(self) -> dict | None:
        """欢迎页/新建任务页里居中的输入框。

        这个页面的输入框不在底部，占位文案也常常 OCR 不出来，但「专业研究 / 构建应用 /
        看板 / 推荐」这排快捷卡片一定在输入框内。用它们当锚点，取上方一块作为输入区；
        读不到卡片时才退回窗口比例推算。
        """
        win = self.window_rect()
        if not win:
            return None
        chips = ("专业研究", "构建应用", "看板", "推荐", "智能体", "PPT")
        try:
            for line in self._window_lines():
                text = str(line.get("text") or "").strip()
                if not text or not any(chip in text for chip in chips):
                    continue
                top = max(win["top"] + 40, int(line.get("y") or 0) + win["top"] - 150)
                return {
                    "left": win["left"] + int(win["width"] * 0.22),
                    "top": top,
                    "width": int(win["width"] * 0.56),
                    "height": 120,
                }
        except (BridgeError, OcrError, win32auto.Win32Error) as exc:
            log.debug("按快捷卡片定位居中输入框失败：%s", exc)
        return {
            "left": win["left"] + int(win["width"] * 0.22),
            "top": win["top"] + int(win["height"] * 0.44),
            "width": int(win["width"] * 0.56),
            "height": int(win["height"] * 0.18),
        }

    def _paste_into_composer(self, text: str, preferred: dict | None = None) -> None:
        """把提示词送进输入框并逐级确认；读得到「没进去」就抛错。

        顺序：① 已知输入框矩形（profile 校准或调用方定位结果）→ ② 直接用当前焦点粘贴
        （窗口刚激活时输入框通常已有焦点，最省事也最不容易点歪）→ ③ 按占位文案锚定
        → ④ 按欢迎页居中布局推算。读回为 None（截图/OCR 不可用）时只粘一次就收手，
        避免在无法判定的环境里反复粘贴。
        """
        anchors: list[dict | None] = []
        if preferred:
            anchors.append(preferred)
        anchors.append(None)
        try:
            anchors.append(self._locate_composer(self._locate_send_button()))
        except (BridgeError, win32auto.Win32Error) as exc:
            log.debug("占位文案锚点定位失败：%s", exc)
        anchors.append(self._welcome_composer())
        seen: set = set()
        observed: list = []
        focus_wait = max(0, int(getattr(self.profile, "focus_wait_ms", 400) or 0))
        for index, anchor in enumerate(anchors, start=1):
            if anchor is None and index > 1:
                continue
            key = None if anchor is None else (anchor["left"], anchor["top"], anchor["width"], anchor["height"])
            if key is not None:
                if key in seen:
                    continue
                seen.add(key)
                try:
                    win32auto.click_center(anchor)
                except win32auto.Win32Error as exc:
                    raise BridgeError(f"点击输入框失败：{exc}") from exc
                time.sleep(focus_wait / 1000.0)
            if not win32auto.set_clipboard_text(text):
                raise BridgeError("写入剪贴板失败（可能被其他程序占用），已重试 5 次")
            try:
                # 只有确认点进了输入框才 Ctrl+A：焦点在页面上时 Ctrl+A 会选中整页文字，
                # 后续粘贴就不会落进输入框（这正是「发不出去却以为发了」的老毛病）。
                if anchor is not None:
                    win32auto.key_combo("ctrl", "a")
                    time.sleep(0.05)
                win32auto.key_combo("ctrl", "v")
            except win32auto.Win32Error as exc:
                raise BridgeError(f"粘贴输入失败：{exc}") from exc
            time.sleep(0.22)
            state = self._window_has_text(text)
            observed.append(state)
            if state is True:
                if index > 1:
                    log.info("第 %d 种定位方式把提示词送进了输入框", index)
                return
            if state is None:
                # 读不回来（截图/OCR 不可用）：不重复粘贴，交给后续读答复兜底。
                log.warning("无法读回确认提示词是否进入输入框（截图/OCR 不可用），按已粘贴继续")
                return
            log.info("第 %d 种定位方式未确认进入输入框（结果=%s），继续降级", index, state)
        raise BridgeError(
            "提示词没有进入目标输入框（消息未发送）：直接粘贴、按占位文案定位、居中布局"
            "三种方式都试过，整窗读回都没看到这段文字。请确认目标窗口在前台且输入框可编辑后重试"
        )

    def _composer_empty(self, composer: dict) -> bool | None:
        """输入框是否空着（占位文案回来了）：True/False/None=读不准。"""
        try:
            got = normalize_text(self._read_rect_text(composer))
        except BridgeError:
            return None
        if not got:
            return None
        if any(word in got for word in self._placeholders()):
            return True
        return False

    # -- 读取 -------------------------------------------------------------
    def _capture_chat(self):
        """截取聊天区域，返回 PIL 图像；异常转 :class:`BridgeError`。

        策略（避免等待期间频繁抢前台）：
          1. 目标在前台 → 直接屏幕区域截图；
          2. 目标在后台 → 先尝试 ``capture_hwnd``（PrintWindow，可截后台窗口）再按
             聊天区相对窗口的位置裁剪；
          3. PrintWindow 不可用/全黑 → 低频（3s 一次）尝试激活窗口后屏幕区域截图。
        """
        rect = self.chat_rect()
        hwnd = self.resolve_window()
        if hwnd and win32auto.is_minimized(hwnd):
            # 最小化不应直接失败：先尝试还原一次，仍失败再报错
            if not win32auto.focus_window(hwnd, timeout_s=1.5):
                raise BridgeError("目标窗口已最小化且自动恢复失败，无法截图读取（请先恢复窗口）")
            rect = self.chat_rect()
        if hwnd and not win32auto.is_foreground(hwnd):
            try:
                window_img = win32auto.capture_hwnd(hwnd)
                win_rect = win32auto.window_rect(hwnd)
                rel = {
                    "left": rect["left"] - win_rect["left"],
                    "top": rect["top"] - win_rect["top"],
                    "width": rect["width"],
                    "height": rect["height"],
                }
                if (
                    rel["left"] >= 0
                    and rel["top"] >= 0
                    and rel["left"] + rel["width"] <= window_img.width
                    and rel["top"] + rel["height"] <= window_img.height
                ):
                    return window_img.crop(
                        (
                            rel["left"],
                            rel["top"],
                            rel["left"] + rel["width"],
                            rel["top"] + rel["height"],
                        )
                    )
                self.log.debug("聊天区超出窗口截图范围，改走屏幕截图：%s", rel)
            except Exception as exc:  # noqa: BLE001 - PrintWindow 失败很常见，继续走兜底
                self.log.debug("后台窗口截图失败，尝试激活后屏幕截图：%s", exc)
            # 低频尝试激活（避免每次 poll 都花 1s 抢前台）
            now = time.monotonic()
            if now - self._last_focus_attempt >= 3.0:
                self._last_focus_attempt = now
                try:
                    win32auto.focus_window(hwnd, timeout_s=0.4)
                except win32auto.Win32Error as exc:
                    self.log.debug("激活失败（继续尝试截图）：%s", exc)
        try:
            return win32auto.capture(rect)
        except win32auto.Win32Error as exc:
            raise BridgeError(f"聊天区域截图失败：{exc}（窗口可能已最小化或坐标失效）") from exc

    def read_chat(self, *, save_shot: bool = False, timeout_ms: int | None = None, text_only: bool = False) -> dict:
        """截取聊天区域 → OCR → 剔除排除区 → 合并成文本。

        参数：
            save_shot: True 时把本次截图存到 ``data/shots/``（排查用）。
            timeout_ms: OCR 超时覆盖（默认 20s）。
            text_only: True 时只返回 ``{"text": str}`` 极简结构（内部快速读取用）。
        返回：``{"text","lines","elapsed_ms","ocr_elapsed_ms","rect",
                   "image_size":{"width","height"},"shot_path":str|None}``
              ``lines`` 坐标为「聊天区域截图内」的相对像素。
        异常：
            - 窗口不存在/最小化 → :class:`BridgeError`；
            - OCR 失败 → :class:`BridgeError`（含 OCR 的原始中文错误）。
        """
        hwnd = self.resolve_window()
        if not hwnd:
            raise BridgeError("未找到目标窗口，无法读取回复")
        rect = self.chat_rect()
        started = time.monotonic()
        img = self._capture_chat()

        shot_path = None
        if save_shot:
            try:
                from .paths import SHOTS_DIR

                target = os.path.join(SHOTS_DIR, f"read_{int(time.time() * 1000)}.png")
                shot_path = win32auto.save_png(img, target)
            except Exception as exc:  # noqa: BLE001 - 存图失败不影响读取
                self.log.debug("保存读取截图失败：%s", exc)

        try:
            result = self._get_ocr().read(img, timeout_ms=timeout_ms)
        except OcrError as exc:
            raise BridgeError(f"OCR 识别失败：{exc}") from exc

        # OCR 内部若缩放过图片，行坐标需还原到截图坐标系
        lines = _scale_lines(result.get("lines") or [], float(result.get("scale") or 1.0))

        # 排除区：屏幕物理坐标 → 聊天区域截图内相对坐标
        excludes = self._local_excludes(rect)
        text = lines_to_text(lines, excludes)
        elapsed = int((time.monotonic() - started) * 1000)
        if text_only:
            return {"text": text}
        return {
            "text": text,
            "lines": lines,
            "elapsed_ms": elapsed,
            "ocr_elapsed_ms": int(result.get("elapsed_ms") or 0),
            "rect": rect,
            "image_size": {"width": img.width, "height": img.height},
            "shot_path": shot_path,
        }

    def _local_excludes(self, chat_rect: dict) -> list[dict]:
        """把 exclude_regions + input_box（屏幕坐标）换算成聊天截图内相对坐标。"""
        out: list[dict] = []
        raw = list(getattr(self.profile, "exclude_regions", None) or [])
        input_box = getattr(self.profile, "input_box", None)
        if input_box:
            raw.append(input_box)
        for item in raw:
            r = _norm_rect(item)
            if not r:
                continue
            out.append(
                {
                    "left": r["left"] - chat_rect["left"],
                    "top": r["top"] - chat_rect["top"],
                    "width": r["width"],
                    "height": r["height"],
                }
            )
        return out

    # -- 发送前置：等待目标空闲 -------------------------------------------

    _BUSY_MARKERS = ("排队", "条消息排队中", "正在处理", "工作中", "思考中")

    def _wait_until_idle(self, hwnd) -> None:
        """桌面 AI 仍在处理上一条消息时，新消息只会进入队列；此时发送读到的是排队提示。

        发送前按 ``profile.wait_idle_ms`` 轮询聊天区，直到不再出现排队/处理中提示；
        超时后仍继续发送（不让车道彻底卡死），只记一条 warning。
        """
        max_wait_ms = int(getattr(self.profile, "wait_idle_ms", 0) or 0)
        if max_wait_ms <= 0:
            return
        started = time.monotonic()
        deadline = started + max_wait_ms / 1000.0
        while True:
            try:
                info = self.read_chat(text_only=True)
            except BridgeError as exc:
                self.log.debug("空闲探测读取失败（继续发送）：%s", exc)
                return
            text = info.get("text") or ""
            if not any(marker in text for marker in self._BUSY_MARKERS):
                waited = time.monotonic() - started
                if waited >= 2.0:
                    self.log.info("目标空闲（等待 %.1fs）后发送", waited)
                return
            if time.monotonic() >= deadline:
                self.log.warning(
                    "目标仍在忙碌（排队/处理中），已等待 %.0f ms 仍未空闲，继续发送",
                    max_wait_ms,
                )
                return
            time.sleep(2.0)

    # -- 动态定位（v0.2.2）------------------------------------------------
    def _locate_send_button(self):
        """按当前截图定位发送/停止按钮，返回 {x,y,radius,is_stop} 或 None（屏幕坐标）。

        纯尽力而为：截图/识别失败一律返回 None，由静态坐标兜底，绝不影响发送主流程。
        """
        try:
            hwnd = self.resolve_window()
            if not hwnd:
                return None
            from . import locate

            rect = win32auto.window_rect(hwnd)
            img = win32auto.capture_hwnd(hwnd)
            point = locate.find_send_point(img, offset=(rect["left"], rect["top"]))
            if not point:
                return None
            # 发送键只可能在窗口右下角：左侧的头像/按钮同样是圆形，不设限就会误判成发送键，
            # 进而把「输入框」推算到侧栏上去（点歪 → Ctrl+A 选中整页 → 粘贴进不去）。
            local_x = point["x"] - rect["left"]
            local_y = point["y"] - rect["top"]
            if local_x < rect["width"] * 0.55 or local_y < rect["height"] * 0.55:
                self.log.debug("动态定位到非发送区圆形控件（%s,%s），忽略", local_x, local_y)
                return None
            local = {
                "x": local_x,
                "y": local_y,
                "radius": point["radius"],
            }
            point["is_stop"] = locate.looks_like_stop(img, local)
            self.log.debug("动态定位发送按钮：%s is_stop=%s", (point["x"], point["y"]), point["is_stop"])
            return point
        except Exception as exc:  # noqa: BLE001 - 定位失败只降级，不阻断发送
            self.log.debug("动态定位失败，改用配置坐标：%s", exc)
            return None

    def _detach_generation(self, hwnd) -> dict | None:
        """如果目标正在生成，先点「停止」；等它回到可发送状态后返回按钮坐标。"""
        point = self._locate_send_button()
        if not point:
            return None
        if not point.get("is_stop"):
            return point
        self.log.info("目标正在生成，先停止再发送：%s", (point["x"], point["y"]))
        try:
            win32auto.click_center(
                {"left": point["x"] - 18, "top": point["y"] - 18, "width": 36, "height": 36}
            )
        except win32auto.Win32Error as exc:
            self.log.warning("点击停止失败：%s", exc)
            return point
        deadline = time.monotonic() + 12.0
        while time.monotonic() < deadline:
            time.sleep(0.4)
            try:
                again = self._locate_send_button()
            except (BridgeError, win32auto.Win32Error):
                continue
            if again and not again.get("is_stop"):
                self.log.info("已停止生成，按钮回到可发送状态")
                return again
        self.log.warning("停止生成后按钮仍是停止态，继续按配置发送")
        return point

    # -- 发送 -------------------------------------------------------------
    def send_text(self, text: str) -> None:
        """把文本发送到目标窗口。

        流程：激活窗口 →（可选）点击输入框 → Ctrl+A 清空 → 剪贴板粘贴 → 按发送键。
        中文一律走剪贴板粘贴（``profile.send_key`` 支持 ``enter`` / ``ctrl+enter`` / ``button``）。

        参数：text 要发送的提示词。
        异常：窗口/焦点/剪贴板/发送方式异常抛 :class:`BridgeError`。
        """
        text = "" if text is None else str(text)
        if not text.strip():
            raise BridgeError("发送文本为空")
        hwnd = self.resolve_window()
        if not hwnd:
            raise BridgeError("未找到目标窗口，无法发送")
        self._check_integrity(hwnd)
        if not hwnd:
            raise BridgeError("未找到目标窗口，无法发送")
        self.focus()
        if not win32auto.is_foreground(hwnd):
            raise BridgeError("目标窗口未处于前台，已中止发送以避免输入到错误窗口")
        # 有些目标要先按快捷键把焦点放进输入框（例如 VS Code 的 Kimi Code：Ctrl+Shift+K）
        for combo in getattr(self.profile, "pre_keys", None) or []:
            try:
                win32auto.key_combo(*str(combo).split("+"))
            except win32auto.Win32Error as exc:
                raise BridgeError(f"发送前快捷键 {combo} 失败：{exc}") from exc
            time.sleep(0.25)
        self._wait_until_idle(hwnd)

        # 动态定位（v0.3）：先按截图找发送键（顺便识别「停止生成」），再按占位文案锚定
        # 输入框；输入框坐标不再依赖写死的校准值。
        send_point = None
        composer = None
        if bool(getattr(self.profile, "dynamic_layout", True)):
            send_point = self._detach_generation(hwnd)
            if send_point and send_point.get("is_stop"):
                raise BridgeError(
                    "目标仍在生成内容，无法发送新提示词：请等它结束，或在窗口里手动停止后重试"
                )
            composer = self._locate_composer(send_point)
        if composer is None:
            composer = self.input_rect()
        if composer is None:
            log.warning(
                "目标 %s 既没有可用输入框坐标、截图里也找不到占位文案：直接向当前焦点粘贴，"
                "并以整窗读回确认结果",
                getattr(self.profile, "id", "?"),
            )

        # 粘贴并确认（见 _paste_into_composer）：多级定位 + 整窗读回。确认不了就抛错，
        # 绝不带着「可能没发出去」继续按回车——那正是「读回旧回答」的源头。
        self._paste_into_composer(text, composer)

        send_key = (getattr(self.profile, "send_key", "") or "enter").strip().lower()
        try:
            if send_key in ("enter", "return"):
                win32auto.key_combo("enter")
            elif send_key in ("ctrl+enter", "ctrl-enter", "ctrl_enter"):
                win32auto.key_combo("ctrl", "enter")
            elif send_key == "button":
                btn = self.send_button_rect()
                if not btn:
                    raise BridgeError("send_key=button 但未配置 send_button 坐标")
                win32auto.click_center(btn)
            else:
                raise BridgeError(f"不支持的发送方式：{send_key!r}（可选 enter / ctrl+enter / button）")
        except win32auto.Win32Error as exc:
            raise BridgeError(f"发送按键失败：{exc}") from exc
        # 发送复核：按钮会随状态变化（生成中变「停止」），点错就只是把消息留在输入框里。
        self._verify_sent(text, composer, send_point=send_point)
        self._last_sent_text = text
        self.log.info("已发送 %d 字到窗口 %s", len(text), hwnd)

    def _input_state(self, text: str, input_rect: dict):
        """输入框里是否还有这段文本：True=还在 / False=不在了 / None=无法判定。

        复核只是为了把「没发出去」变成明确错误；OCR 不可用或读到空时返回 None
        （空既可能是输入框真的空了，也可能是提取失败，不拿它做判断）。
        长提示词在输入框里会滚动，所以头、尾任一命中都算「还在」。
        """
        body = normalize_text(text)
        head = body[:20]
        tail = body[-20:] if len(body) > 20 else ""
        if not head:
            return None
        try:
            got = normalize_text(self._read_rect_text(input_rect))
        except Exception as exc:  # noqa: BLE001 - 复核失败不阻断主流程
            self.log.debug("复核输入框失败：%s", exc)
            return None
        if not got:
            return None
        return bool((head and head in got) or (tail and tail in got))

    def _verify_sent(self, text: str, input_rect: dict | None, *, send_point: dict | None = None) -> None:
        """确认消息真的发出去了：发送后输入框应当清空。

        为什么需要：桌面 AI 客户端的发送按钮会随状态变化（生成中变成「停止」），
        点错状态只会把消息留在输入框，随后 wait_reply 只能读到旧内容——表现成
        「读错窗口 / 缺少标记 / 把历史对话当答案」。这里用 OCR 复核输入框，
        必要时用回车补发，仍然发不出去就明确报错。
        """
        if not input_rect:
            return
        time.sleep(0.35)
        state = self._input_state(text, input_rect)
        if state is False:
            return
        if state is None:
            # 读不准时用「占位文案是否回来」兜底：占位回来说明输入框空了，消息已离开。
            if self._composer_empty(input_rect) is True:
                return
            self.log.debug("发送复核无法判定（OCR 不可用），继续尝试补发")
        try:
            win32auto.key_combo("enter")
        except win32auto.Win32Error as exc:
            self.log.debug("回车补发失败：%s", exc)
        time.sleep(0.35)
        state = self._input_state(text, input_rect)
        if state is not True:
            self.log.info("首次发送未生效，已用回车补发")
            return
        # 有些客户端把回车当换行，必须 Ctrl+Enter 或点发送箭头；两者都试。
        try:
            win32auto.key_combo("ctrl", "enter")
        except win32auto.Win32Error as exc:
            self.log.debug("Ctrl+Enter 补发失败：%s", exc)
        time.sleep(0.35)
        if self._input_state(text, input_rect) is not True:
            self.log.info("回车无效，已用 Ctrl+Enter 补发")
            return
        btn = None
        if send_point and not send_point.get("is_stop"):
            btn = {
                "left": send_point["x"] - 18,
                "top": send_point["y"] - 18,
                "width": 36,
                "height": 36,
            }
        if btn is None:
            btn = self.send_button_rect()
        if btn:
            try:
                win32auto.click_center(btn)
            except win32auto.Win32Error as exc:
                self.log.debug("重试点击发送失败：%s", exc)
            time.sleep(0.35)
            if self._input_state(text, input_rect) is not True:
                self.log.info("回车未生效，已用发送按钮补发")
                return
        raise BridgeError(
            "发送失败：输入框里仍有本次提示词（消息没发出去）。"
            "请把目标窗口切到前台、确认发送按钮可用后重试"
        )

    def _read_rect_text(self, rect: dict, timeout_ms: int | None = None) -> str:
        """对任意屏幕矩形做一次截图 + OCR，返回纯文本（用于发送复核）。"""
        img = win32auto.capture(rect)
        try:
            result = self._get_ocr().read(img, timeout_ms=timeout_ms)
        except OcrError as exc:
            raise BridgeError(f"OCR 识别失败：{exc}") from exc
        lines = _scale_lines(result.get("lines") or [], float(result.get("scale") or 1.0))
        return lines_to_text(lines, [])

    # -- 等待完成 ---------------------------------------------------------
    def wait_reply(
        self,
        prev_text: str,
        *,
        timeout_ms: int | None = None,
        settle_ms: int | None = None,
        poll_ms: int | None = None,
        on_tick=None,
    ) -> dict:
        """轮询聊天区域，直到「连续 N 次 poll 画面不变 + 内容校验通过」或超时。

        判定逻辑（契约 §4.3 ``wait_reply``，含稳定性加固）：
            1. 先截一张基线图；
            2. 每 ``poll_ms`` 再截一张，用 :func:`pb.win32auto.region_changed` 判断画面是否变化；
            3. 有变化就 OCR 一次更新文本，并把「连续静置计数」清零；
            4. 连续 ``N`` 次（``N = clamp(round(settle_ms/poll_ms), 2, 3)``）poll 画面都没变化，
               才进入候选 settled —— 避免流式输出中途的短暂停顿被误判为完成；
            5. 候选 settled 时再重新 OCR 一次做**内容校验**：若新增文本归一化后 < 10 字、
               或以「…」结尾，则再等一轮静置重新确认（最多 2 次）；仍很短则返回
               ``partial=True`` 让引擎记录风险；
            6. 超过 ``timeout_ms`` 仍未静置 → 返回当前文本（reason="timeout"）。

        参数：
            prev_text: 发送前读取到的文本（用于抠出新增部分）。
            timeout_ms: 总超时；默认 ``profile.reply_timeout_ms``。
            settle_ms: 静置阈值；默认 ``profile.settle_ms``。
            poll_ms:  轮询间隔；默认 ``profile.poll_ms``。
            on_tick:  可选回调 ``on_tick({"elapsed_ms","changed","text_len","quiet_polls","remaining_ms"})``。
        返回：``{"text": 新增回复文本,
                   "full_text": 聊天区域完整文本,
                   "elapsed_ms": int,
                   "reason": "settled"|"timeout"|"changed",
                   "partial": bool,          # True 表示文本可能不完整（流式被截断风险）
                   "ocr_errors": int,        # 等待期间 OCR/读取失败次数
                   "changed": bool}``
        异常：窗口消失/连续 3 次截图或读取失败抛 :class:`BridgeError`。
        """
        timeout_ms = int(
            timeout_ms if timeout_ms is not None else getattr(self.profile, "reply_timeout_ms", 120000) or 120000
        )
        settle_ms = int(settle_ms if settle_ms is not None else getattr(self.profile, "settle_ms", 1500) or 0)
        poll_ms = max(80, int(poll_ms if poll_ms is not None else getattr(self.profile, "poll_ms", 700) or 700))
        timeout_ms = max(1000, timeout_ms)
        # 连续静置次数：settle 窗口 = settle_ms，最多 20 次 poll（老版本把上限压到 3 次，
        # 9000ms 的 settle 实际只等了 2.1s，思考型模型还在想就被判「已结束」，读到的是旧内容）
        if settle_ms <= 0:
            required_quiet = 1
        else:
            required_quiet = max(2, min(20, int(round(float(settle_ms) / float(poll_ms)))))

        if not self.resolve_window():
            raise BridgeError("未找到目标窗口，无法等待回复")

        started = time.monotonic()
        deadline = started + timeout_ms / 1000.0
        baseline = self._capture_chat()
        changed_once = False
        quiet_polls = 0
        confirm_retries = 0
        best_text = prev_text or ""
        consecutive_errors = 0
        ocr_errors = 0
        partial = False
        reason = "timeout"

        while True:
            now = time.monotonic()
            elapsed_ms = int((now - started) * 1000)
            remaining_ms = int((deadline - now) * 1000)
            if remaining_ms <= 0:
                reason = "timeout"
                break

            if on_tick:
                try:
                    on_tick(
                        {
                            "elapsed_ms": elapsed_ms,
                            "changed": changed_once,
                            "text_len": len(best_text or ""),
                            "quiet_polls": quiet_polls,
                            "remaining_ms": remaining_ms,
                        }
                    )
                except Exception as exc:  # noqa: BLE001 - 回调异常不能中断等待
                    self.log.debug("wait_reply on_tick 回调异常：%s", exc)

            time.sleep(min(poll_ms, max(50, remaining_ms)) / 1000.0)
            now = time.monotonic()
            try:
                current = self._capture_chat()
            except BridgeError as exc:
                # 窗口可能被暂时遮挡/最小化：容忍若干次，连续失败才放弃
                consecutive_errors += 1
                self.log.warning("等待中截图失败（第 %d 次）：%s", consecutive_errors, exc)
                if consecutive_errors >= 3:
                    raise BridgeError(f"等待回复时连续 3 次截图失败：{exc}") from exc
                continue
            changed = win32auto.region_changed(baseline, current)
            baseline = current
            if changed:
                changed_once = True
                quiet_polls = 0
                consecutive_errors = 0
                if settle_ms <= 0:
                    try:
                        best_text = self._read_chat_text()
                    except BridgeError as exc:
                        ocr_errors += 1
                        self.log.warning("等待中读取失败：%s", exc)
                    reason = "changed"
                    break
                try:
                    best_text = self._read_chat_text()
                except BridgeError as exc:
                    ocr_errors += 1
                    consecutive_errors += 1
                    self.log.warning("等待中 OCR 失败（第 %d 次）：%s", consecutive_errors, exc)
                    if consecutive_errors >= 3:
                        raise BridgeError(f"等待回复时连续 3 次读取失败：{exc}") from exc
                continue

            # 画面未变化：累计连续静置次数
            quiet_polls += 1
            if not changed_once or quiet_polls < required_quiet:
                continue

            # 候选 settled：先重新 OCR 一次，拿到最新内容再校验
            try:
                latest = self._read_chat_text()
                if latest:
                    best_text = latest
                consecutive_errors = 0
            except BridgeError as exc:
                ocr_errors += 1
                self.log.warning("settled 前复核读取失败：%s", exc)

            candidate = strip_sent_echo(extract_new_text(prev_text, best_text or ""), self._last_sent_text)
            if not normalize_text(candidate):
                # 「画面变了但没有新增可读文本」：多半是模型还在思考/回答没渲染出来。
                # 此时绝不能 settle（settle 会把全文当答案返回），继续等；重试有上限，避免死等。
                confirm_retries += 1
                quiet_polls = 0
                if confirm_retries > 8:
                    reason = "no-new-text"
                    self.log.warning("连续 %d 次读不到新增文本，按 no-new-text 结束等待", confirm_retries)
                    break
                self.log.info("画面已变化但尚无新增文本，继续等待（第 %d 次）", confirm_retries)
                continue
            if self._needs_reconfirm(candidate) and confirm_retries < 2:
                confirm_retries += 1
                quiet_polls = 0
                self.log.info(
                    "候选回复过短或疑似截断（len=%d, 复核第 %d 次），继续等待静置",
                    len(normalize_text(candidate)),
                    confirm_retries,
                )
                continue
            if self._needs_reconfirm(candidate):
                partial = True
                self.log.warning("回复文本仍可能不完整（len=%d），标记 partial", len(normalize_text(candidate)))
            reason = "settled"
            break

        elapsed_total = int((time.monotonic() - started) * 1000)
        full_text = best_text or ""
        if not full_text:
            try:
                full_text = self._read_chat_text()
            except BridgeError as exc:
                ocr_errors += 1
                self.log.warning("最终读取失败，返回空文本：%s", exc)
        new_text = extract_new_text(prev_text, full_text)
        new_text = strip_sent_echo(new_text, self._last_sent_text)
        partial = partial or self._needs_reconfirm(new_text)
        # 只返回「相对基线新增」的部分。抠不出新增就返回空——
        # 绝不退化成全文：全文是历史对话，会被上层当成这一轮的答案（老版本就是这么把旧回复
        # 写进终稿的）。
        returned = new_text if new_text else ""
        if not returned and reason == "settled":
            reason = "no-new-text"
        self.log.info(
            "等待结束：reason=%s elapsed=%dms 新增 %d 字（全量 %d 字, partial=%s, ocr_errors=%d, quiet=%d/%d）",
            reason,
            elapsed_total,
            len(returned),
            len(full_text or ""),
            partial,
            ocr_errors,
            quiet_polls,
            required_quiet,
        )
        return {
            "text": returned,
            "full_text": full_text,
            "elapsed_ms": elapsed_total,
            "reason": reason,
            "partial": bool(partial),
            "ocr_errors": int(ocr_errors),
            "changed": changed_once,
        }

    def new_conversation(self) -> bool:
        """（可选）在发送前开一个新对话/新任务。

        为什么需要：桌面 AI 的长对话会越跑越慢，任务之间还容易串上下文；更糟的是上一条
        消息卡在「思考中」时，新消息只会排队。开新对话能同时解决上下文污染和排队卡死。
        只有配置了 ``profile.new_chat_button`` 才执行；失败只记 warning，不阻断发送。
        """
        button = _norm_rect(getattr(self.profile, "new_chat_button", None))
        if not button:
            return False
        try:
            self.focus()
        except BridgeError as exc:
            self.log.warning("新建对话前聚焦失败：%s", exc)
            return False
        try:
            win32auto.click_center(button)
        except win32auto.Win32Error as exc:
            self.log.warning("点击「新建对话」失败：%s", exc)
            return False
        time.sleep(max(0.6, float(getattr(self.profile, "new_chat_wait_ms", 1500) or 1500) / 1000.0))
        self._last_sent_text = ""
        self.log.info("已尝试新建对话（点击 %s）", button)
        return True

    def read_answer_after(self, nonce: str, sent_text: str) -> str:
        """读取「锚点之后」的答案文本（不做等待）。

        锚点 = 本次发送文本里的编号（如 ``PB-7F3A9``）。聊天区里它会出现在
        用户气泡的第一行（一定可见），也可能出现在气泡最后一行。
        取最后一次出现的锚点之后的行，并丢掉：空白行、界面噪声行（显示更多/工作了几秒）、
        以及和本次提示词高度相似的回显行。
        """
        data = self.read_chat()
        lines = data.get("lines") or []
        key = normalize_text(nonce)
        if not key:
            return ""
        sent_norm = normalize_text(sent_text)
        marker_words = [w.lower() for w in _MARKER_RE.findall(sent_text or "")]

        def compact_of(raw: str) -> str:
            return re.sub(r"[^0-9a-z]", "", (raw or "").lower())

        anchors = []
        for i, ln in enumerate(lines):
            raw = ln.get("text") or ""
            norm = normalize_text(raw)
            compact = compact_of(raw)
            if key and key in norm:
                anchors.append(i)
            elif compact and any(compact.startswith(word) for word in marker_words):
                anchors.append(i)
        if not anchors:
            return ""
        # 从最靠下的锚点往回找第一个「下面还有正文」的位置：
        # 长消息在 Kimi 里会被折叠，首行锚点可能已经滚出可视区；模型输出的标记行通常仍在。
        for start in sorted(set(anchors), reverse=True):
            collected = []
            for ln in lines[start + 1:]:
                raw = (ln.get("text") or "").strip()
                if not raw:
                    continue
                norm = normalize_text(raw)
                if not norm or key in norm:
                    continue
                if _CHROME_RE.match(raw) or _WORKED_RE.search(raw):
                    continue
                compact = compact_of(raw)
                if compact and any(compact.startswith(word) for word in marker_words):
                    collected.append(raw)
                    continue
                if len(norm) >= 12 and _echo_ratio(norm, sent_norm) >= 0.6:
                    continue
                collected.append(raw)
            text = canonicalize_marker("\n".join(collected).strip(), sent_text)
            if normalize_text(text):
                return text
        return ""

    def wait_answer(
        self,
        nonce: str,
        sent_text: str,
        *,
        timeout_ms: int | None = None,
        settle_ms: int | None = None,
        poll_ms: int | None = None,
    ) -> dict:
        """等「锚点之后的答案」稳定下来。

        稳定性判定：连续 ``required_quiet`` 次读到相同文本（默认按 settle_ms 折算，最多 20 次）。
        返回 ``{"text","reason","elapsed_ms","full_text"}``；读不到答案时 ``text`` 为空、
        ``reason`` 为 ``no-new-text`` / ``timeout``（绝不退回全文）。
        """
        timeout_ms = int(timeout_ms if timeout_ms is not None else getattr(self.profile, "reply_timeout_ms", 120000) or 120000)
        settle_ms = int(settle_ms if settle_ms is not None else getattr(self.profile, "settle_ms", 1500) or 0)
        poll_ms = max(80, int(poll_ms if poll_ms is not None else getattr(self.profile, "poll_ms", 700) or 700))
        timeout_ms = max(1000, timeout_ms)
        required_quiet = max(2, min(20, int(round(float(settle_ms) / float(poll_ms))))) if settle_ms > 0 else 1
        if not self.resolve_window():
            raise BridgeError("未找到目标窗口，无法等待回复")
        started = time.monotonic()
        deadline = started + timeout_ms / 1000.0
        best = ""
        quiet = 0
        errors = 0
        while True:
            remaining = int((deadline - time.monotonic()) * 1000)
            if remaining <= 0:
                return {
                    "text": best,
                    "full_text": best,
                    "reason": "settled" if best else "timeout",
                    "elapsed_ms": int((time.monotonic() - started) * 1000),
                    "ocr_errors": errors,
                }
            time.sleep(min(poll_ms, max(50, remaining)) / 1000.0)
            try:
                current = self.read_answer_after(nonce, sent_text)
                errors = 0
            except BridgeError as exc:
                errors += 1
                self.log.warning("等待答案时读取失败（第 %d 次）：%s", errors, exc)
                if errors >= 3:
                    raise BridgeError(f"等待答案时连续 3 次读取失败：{exc}") from exc
                continue
            if current and normalize_text(current) == normalize_text(best):
                quiet += 1
                if quiet >= required_quiet:
                    return {
                        "text": best,
                        "full_text": best,
                        "reason": "settled" if best else "no-new-text",
                        "elapsed_ms": int((time.monotonic() - started) * 1000),
                        "ocr_errors": errors,
                    }
                continue
            if current != best:
                best = current
                quiet = 0

    @staticmethod
    def _needs_reconfirm(text: str) -> bool:
        """判断文本是否「过短或疑似被截断」，需要再等一轮确认。

        规则（Lead 建议）：归一化后 < 10 字符，或以省略号结尾（``…``/``...``）。
        """
        body = (text or "").strip()
        if not body:
            return True
        if len(normalize_text(body)) < 10:
            return True
        tail = body.rstrip()
        return tail.endswith("…") or tail.endswith("...") or tail.endswith("..")

    def _read_chat_text(self) -> str:
        """内部快速读取聊天区文本（异常转 BridgeError）。"""
        hwnd = self.resolve_window()
        if not hwnd:
            raise BridgeError("目标窗口已关闭")
        return self.read_chat()["text"]

    # -- 清理 -------------------------------------------------------------
    def cleanup(self) -> None:
        """清理会话状态（不关闭共享 OCR 单例，不动目标软件）。可重复调用。"""
        self._closed = True
        self._hwnd = None
        self._last_sent_text = ""
        self.log.debug("Bridge 已清理")
