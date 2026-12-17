"""PromptBridge —— 目标抽象层与适配器。

负责 A。实现契约 §4.3：

    class TargetError(Exception)
    class BaseTarget:  available / send / read / wait_reply / window_rect / focus / cleanup
    class DemoTarget(BaseTarget)     # 实际实现见 pb/demo_target.py（避免本文件过长）
    class DesktopTarget(BaseTarget)  # win32auto + ocr 组合，逻辑在 pb/bridge.py
    def get_target(profile, llm_client=None) -> BaseTarget

说明
====
- ``DemoTarget`` 物理上放在 :mod:`pb.demo_target`，但为满足契约「target.py 里能 import 到
  DemoTarget」，本模块用 PEP 562 ``__getattr__`` 延迟导出（避免循环导入）。
- 桌面目标的坐标全部是**物理像素**；所有失败都包装成 :class:`TargetError`（中文 message），
  引擎层只需 ``try/except TargetError``。
"""
from __future__ import annotations

import logging

from .bridge import Bridge, BridgeError

log = logging.getLogger("pb.target")


class TargetError(Exception):
    """目标操作失败（窗口找不到/最小化/输入失败/等待超时等）。message 为可读中文。"""


class BaseTarget:
    """所有目标的抽象基类。

    子类必须实现 :meth:`available` / :meth:`send` / :meth:`read` / :meth:`wait_reply`；
    :meth:`window_rect` / :meth:`focus` / :meth:`cleanup` 有默认实现。

    属性：
        profile: :class:`pb.models.TargetProfile`。
        log: logger（默认 ``pb.target``，可注入）。
    """

    profile = None

    def __init__(self, profile, *, logger=None) -> None:
        self.profile = profile
        self.log = logger or log

    # -- 必须实现 ---------------------------------------------------------
    def available(self) -> dict:
        """返回 ``{"ok": bool, "message": str, "hwnd": int|None}``。子类必须实现。"""
        raise NotImplementedError("BaseTarget.available 必须由子类实现")

    def send(self, text: str) -> None:
        """把提示词发送给目标。子类必须实现；失败抛 :class:`TargetError`。"""
        raise NotImplementedError("BaseTarget.send 必须由子类实现")

    def read(self) -> str:
        """读取当前最后一条回复文本（可能为空）。子类必须实现；失败抛 :class:`TargetError`。"""
        raise NotImplementedError("BaseTarget.read 必须由子类实现")

    def wait_reply(
        self,
        prev_text: str,
        *,
        timeout_ms: int | None = None,
        settle_ms: int | None = None,
        on_tick=None,
    ) -> dict:
        """等待回复完成，返回 ``{"text","elapsed_ms","reason"}``。子类必须实现。"""
        raise NotImplementedError("BaseTarget.wait_reply 必须由子类实现")

    # -- 默认实现 ---------------------------------------------------------
    def window_rect(self) -> dict | None:
        """返回目标窗口物理像素矩形；无窗口目标返回 ``None``。"""
        return None

    def focus(self) -> None:
        """把目标置为活动状态；无窗口目标为空操作。"""
        return None

    def cleanup(self) -> None:
        """释放资源（不关闭共享 OCR 单例）。"""
        return None

    # -- 便于日志 ---------------------------------------------------------
    def display(self) -> str:
        """返回目标展示名（如「DeepSeek 桌面版（deepseek-desktop）」）。"""
        name = getattr(self.profile, "name", "") or "目标"
        pid = getattr(self.profile, "id", "") or "?"
        return f"{name}（{pid}）"


class DesktopTarget(BaseTarget):
    """真实桌面软件目标：截图 → OCR 读取；剪贴板粘贴 → 按键发送。

    所有工作委托给 :class:`pb.bridge.Bridge`；本类只做异常翻译（BridgeError → TargetError）
    和「最后一条回复」的启发式提取。

    参数：
        profile: :class:`pb.models.TargetProfile`（``kind="desktop"``）。
        ocr_client: 可注入 OCR 实例（测试用）。
        logger: 可注入 logger。
    """

    def __init__(self, profile, *, ocr_client=None, logger=None) -> None:
        super().__init__(profile, logger=logger)
        self._bridge = Bridge(profile, ocr_client=ocr_client, logger=self.log)
        self._sent_prompts: list[str] = []

    @property
    def bridge(self) -> Bridge:
        """底层桌面桥实例（测试/调试可直接访问）。"""
        return self._bridge

    def available(self) -> dict:
        """检查窗口是否可用，返回 ``{"ok","message","hwnd"}``；不启动 OCR（省资源）。"""
        try:
            res = self._bridge.available()
        except Exception as exc:  # noqa: BLE001 - 任何异常都转成可读状态
            return {"ok": False, "message": f"目标检查异常：{exc}", "hwnd": None}
        read_mode = (getattr(self.profile, "read_mode", "") or "ocr").lower()
        if res.get("ok") and read_mode not in ("ocr",):
            res = dict(res)
            res["message"] = res.get("message", "") + f"（read_mode={read_mode}，当前版本统一用 OCR）"
        return res

    def send(self, text: str) -> None:
        """发送提示词到目标窗口。异常：:class:`TargetError`。"""
        try:
            self._bridge.send_text(text)
            self._sent_prompts.append(text)
            # 只保留最近 20 条，避免长期运行内存增长
            if len(self._sent_prompts) > 20:
                del self._sent_prompts[:-20]
        except BridgeError as exc:
            raise TargetError(str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise TargetError(f"发送失败：{exc}") from exc

    def read(self) -> str:
        """读取当前聊天区域文本，并尽量提取「最后一条回复」。

        实现：整段 OCR 文本中，若某条已发送提示词出现过，取最后一次出现之后的内容；
        否则返回整段文本。返回可能为空串。异常：:class:`TargetError`。
        """
        try:
            info = self._bridge.read_chat()
        except BridgeError as exc:
            raise TargetError(str(exc)) from exc
        full = info.get("text") or ""
        return self._extract_last_reply(full)

    def wait_answer(self, nonce: str, sent_text: str, **kwargs) -> dict:
        """按锚点等答案（v0.2.1，滚动/OCR 容错）。异常：:class:`TargetError`。"""
        try:
            return self._bridge.wait_answer(nonce, sent_text, **kwargs)
        except BridgeError as exc:
            raise TargetError(str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise TargetError(f"等待答案失败：{exc}") from exc

    def new_conversation(self) -> bool:
        """（可选）发送前开新对话/新任务。异常：:class:`TargetError`。"""
        try:
            return self._bridge.new_conversation()
        except BridgeError as exc:
            raise TargetError(str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise TargetError(f"新建对话失败：{exc}") from exc

    def _extract_last_reply(self, full_text: str) -> str:
        """从整段聊天文本里截取最后一条回复（找不到提示词锚点则返回全文）。

        锚点候选 = 完整提示词 + 提示词里的 ASCII 单行（如 ``[[KIMI-TASK-1]]``）。
        中文提示词经 OCR 后常被识别错（"不要做任何事"→"不要做亻可事"），整段匹配会失效；
        ASCII 标记几乎不会被 OCR 破坏，因此额外作为锚点，保证回复切片干净。
        """
        body = full_text or ""
        if not body:
            return ""
        normalized = _norm_for_match(body)
        best_pos = -1
        best_len = 0
        for prompt in self._sent_prompts:
            candidates = [prompt]
            for line in str(prompt or "").splitlines():
                token = line.strip()
                if 0 < len(token) <= 80 and token.isascii():
                    candidates.append(token)
            for candidate in candidates:
                needle = _norm_for_match(candidate)
                if not needle:
                    continue
                pos = normalized.rfind(needle)
                if pos > best_pos:
                    best_pos = pos
                    best_len = len(needle)
        if best_pos < 0:
            return body.strip()
        # 在原文中按归一化长度定位切点
        acc = 0
        i = 0
        while i < len(body) and acc < best_pos + best_len:
            if body[i] != "\r":
                acc += len(_norm_for_match(body[i]))
            i += 1
        return body[i:].strip()

    def wait_reply(
        self,
        prev_text: str,
        *,
        timeout_ms: int | None = None,
        settle_ms: int | None = None,
        poll_ms: int | None = None,
        on_tick=None,
    ) -> dict:
        """等待回复完成，返回 ``{"text","full_text","elapsed_ms","reason"}``。

        异常：窗口消失/连续读取失败抛 :class:`TargetError`。
        """
        try:
            return self._bridge.wait_reply(
                prev_text, timeout_ms=timeout_ms, settle_ms=settle_ms, poll_ms=poll_ms, on_tick=on_tick
            )
        except BridgeError as exc:
            raise TargetError(str(exc)) from exc

    def window_rect(self) -> dict | None:
        """返回目标窗口物理像素矩形；窗口不存在返回 ``None``。"""
        return self._bridge.window_rect()

    def focus(self) -> None:
        """激活目标窗口；失败抛 :class:`TargetError`。"""
        try:
            self._bridge.focus()
        except BridgeError as exc:
            raise TargetError(str(exc)) from exc

    def cleanup(self) -> None:
        """清理窗口缓存与发送记录。"""
        self._bridge.cleanup()
        self._sent_prompts.clear()


def _norm_for_match(text: str) -> str:
    """用于回复锚点匹配的轻量归一化（去空白 + 小写，不做 NFKC 以保留长度关系）。"""
    if not text:
        return ""
    out = []
    for ch in text:
        if ch.isspace():
            continue
        out.append(ch.lower())
    return "".join(out)


def get_target(profile, llm_client=None) -> BaseTarget:
    """按 profile.kind 构造目标适配器。

    参数：
        profile: :class:`pb.models.TargetProfile` 或其 dict 表示。
        llm_client: 仅 ``kind="demo"`` 使用；可为 ``None``（演示目标内置假回复生成器）。
    返回：:class:`DemoTarget` 或 :class:`DesktopTarget`。
    异常：profile 为空 / kind 未知抛 :class:`TargetError`。
    """
    if profile is None:
        raise TargetError("目标配置为空（profile=None）")
    if isinstance(profile, dict):
        from .models import TargetProfile

        profile = TargetProfile.from_dict(profile)
    kind = (getattr(profile, "kind", "") or "desktop").strip().lower()
    if kind == "demo":
        from .demo_target import DemoTarget

        return DemoTarget(profile, llm_client=llm_client)
    if kind == "desktop":
        return DesktopTarget(profile)
    raise TargetError(f"未知目标类型：{kind!r}（仅支持 desktop / demo）")


def __getattr__(name: str):
    """PEP 562：延迟导出 DemoTarget，避免 target ↔ demo_target 循环导入。"""
    if name == "DemoTarget":
        from .demo_target import DemoTarget

        return DemoTarget
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
