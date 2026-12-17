"""PromptBridge —— 演示目标（无窗口、内存模拟一个「桌面 AI 客户端」）。

负责 A。用途：在 DeepSeek 桌面版 / 微信 AI 不可用时，供 Lead 做端到端联调，
验证「发送 → 等待 → 读取 → 判断 → 多轮优化」整条链路。

行为
====
- :meth:`DemoTarget.send` 把用户提示词放入内存对话历史，并启动一个后台线程在
  **200~900ms**（可用 ``demo_config["delay_ms"]`` 固定）后生成回复；
- **默认只用 ``demo_config`` 的 ``replies`` / ``reply_template`` 生成回复**（内置 3 条
  逐步递进的默认回复），即"模拟一个目标 AI"；**绝不**默认使用 Engine 传进来的
  ``llm_client``——那是提示词优化器的大脑，用它回话会导致目标回复变成 optimizer 的 JSON；
- 只有 ``demo_config["use_real_llm"] is True`` 时，才调用注入的 ``llm_client`` 生成回复，
  失败时自动回退到演示回复；
- :meth:`DemoTarget.wait_reply` 阻塞到回复就绪或超时；
- 线程安全：内部 ``threading.Condition`` 保护状态。

``demo_config`` 支持的键
========================
    delay_ms: int             固定回复延迟（毫秒）；不在配置里则每轮随机 200~900
    replies: list[str]        轮换使用的固定回复（支持 {round}/{prompt}/{excerpt} 占位）
    reply_template: str       自定义模板（同上占位符）
    use_real_llm: bool        仅当 **严格为 True** 时才用注入的 llm_client 生成回复
    system_prompt: str        仅在 use_real_llm=True 时传给 LLM 的 system 内容
    fail_llm: bool            模拟 LLM 故障（验证兜底文案用；仅 use_real_llm=True 时生效）
"""
from __future__ import annotations

import logging
import random
import threading
import time

from .target import BaseTarget, TargetError

log = logging.getLogger("pb.demo_target")

#: 默认演示回复：3 轮递进，刻意体现「缺口 → 补充 → 完整方案」，供多轮优化器练手。
#: 注意：这是「目标 AI」口径的文本，不是提示词工程师口径。
DEFAULT_REPLIES = [
    "收到。先给出步骤清单：1) 收集数据 2) 汇总 3) 输出周报。缺少预算与时间线。",
    "补充：预算约 2 万，时间线 4 周（第1周调研、第2-3周开发、第4周试运行）。仍缺风险清单。",
    "完整方案：步骤+预算+时间线+风险清单（飞书权限风险/数据口径风险/人员培训风险）及缓解措施。",
]

#: 默认回复模板：当 demo_config 既没给 replies 也没给 reply_template 时兜底（正常不会用到）。
DEFAULT_REPLY_TEMPLATE = (
    "【演示目标·第 {round} 轮】\n"
    "收到指令：{excerpt}\n"
    "本轮回复（基于上一轮结论继续收敛）：\n"
    "1. 目标理解：{goal_hint}\n"
    "2. 已继承上一轮：{prev_hint}\n"
    "3. 本轮新增：按「列表 + 验收标准」给出结构化要点，可直接复制使用\n"
    "第 {round} 轮完成标准：约束已满足、产出格式明确、无歧义。"
)


class DemoTarget(BaseTarget):
    """内存模拟的演示目标（无真实窗口）。

    参数：
        profile: :class:`pb.models.TargetProfile`（``kind="demo"``）。
        llm_client: 可选，需实现 ``chat(messages=[...]) -> str``；**默认不用**，
            仅当 ``demo_config["use_real_llm"] is True`` 时才作为"目标 AI 的人设大脑"。
            注意：Engine 传入的通常是提示词优化器的 LLMClient，默认忽略它是刻意设计。
        logger: 可注入 logger。
    异常：构造不抛异常；:meth:`send` / :meth:`wait_reply` 在清理后调用抛 :class:`TargetError`。
    """

    def __init__(self, profile, llm_client=None, *, logger=None) -> None:
        super().__init__(profile, logger=logger)
        cfg = dict(getattr(profile, "demo_config", None) or {})
        self._cfg = cfg
        self._llm = llm_client
        # 关键：只有显式 use_real_llm is True 才使用注入的 LLM；
        # 默认用演示回复，避免把"优化器大脑"当成"目标 AI"导致回复内容错位。
        self._use_real_llm = cfg.get("use_real_llm") is True
        self._fixed_delay_ms = cfg.get("delay_ms")
        self._replies = [str(x) for x in (cfg.get("replies") or DEFAULT_REPLIES)]
        self._template = cfg.get("reply_template") or DEFAULT_REPLY_TEMPLATE
        self._system_prompt = cfg.get("system_prompt") or ""
        self._fail_llm = bool(cfg.get("fail_llm"))

        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._messages: list[dict] = []
        self._reply = ""
        self._pending = False
        self._error: str | None = None
        self._closed = False
        self._rounds = 0
        self._threads: list[threading.Thread] = []

    # -- 状态查询 ---------------------------------------------------------
    @property
    def history(self) -> list[dict]:
        """返回完整对话历史副本（``[{"role","content"}]``）。"""
        with self._lock:
            return [dict(m) for m in self._messages]

    @property
    def pending(self) -> bool:
        """是否有正在生成的回复。"""
        with self._lock:
            return bool(self._pending)

    @property
    def last_error(self) -> str | None:
        """最近一次 LLM 生成失败的信息（成功则 None）。"""
        with self._lock:
            return self._error

    # -- BaseTarget 接口 --------------------------------------------------
    def available(self) -> dict:
        """演示目标永远可用：``{"ok": True, "message": "...", "hwnd": None}``。"""
        with self._lock:
            rounds = self._rounds
            closed = self._closed
        if closed:
            return {"ok": False, "message": "演示目标已清理", "hwnd": None}
        return {
            "ok": True,
            "message": f"演示目标就绪（内存模拟，已进行 {rounds} 轮，无需窗口）",
            "hwnd": None,
        }

    def send(self, text: str) -> None:
        """模拟「把提示词发送给目标 AI」，后台线程延迟生成回复。

        异常：目标已清理抛 :class:`TargetError`。
        """
        text = "" if text is None else str(text)
        if not text.strip():
            raise TargetError("发送文本为空")
        with self._lock:
            if self._closed:
                raise TargetError("演示目标已清理，无法发送")
            self._rounds += 1
            round_no = self._rounds
            self._messages.append({"role": "user", "content": text})
            self._pending = True
            self._reply = ""
            self._error = None
            delay_ms = self._pick_delay_ms()
            snapshot = [dict(m) for m in self._messages]
        worker = threading.Thread(
            target=self._generate,
            args=(text, round_no, snapshot, delay_ms),
            name=f"pb-demo-{round_no}",
            daemon=True,
        )
        with self._lock:
            self._threads = [t for t in self._threads if t.is_alive()]
            self._threads.append(worker)
        worker.start()
        self.log.debug("演示目标收到第 %d 轮（延迟 %dms）：%s", round_no, delay_ms, text[:60])

    def read(self) -> str:
        """返回当前最后一条模拟回复（生成中返回空串）。"""
        with self._lock:
            return self._reply

    def wait_reply(
        self,
        prev_text: str,
        *,
        timeout_ms: int | None = None,
        settle_ms: int | None = None,
        poll_ms: int | None = None,
        on_tick=None,
    ) -> dict:
        """阻塞等待模拟回复就绪。

        参数：
            prev_text: 上一轮回复（本实现只用于返回值对比，不做差分）。
            timeout_ms: 超时；默认 ``profile.reply_timeout_ms``。
            settle_ms/poll_ms: 兼容签名（演示目标用固定 50ms 轮询）。
            on_tick: 可选回调，约每 100ms 一次 ``{"elapsed_ms","changed","text_len","remaining_ms"}``。
        返回：``{"text","full_text","elapsed_ms","reason"}``，reason 为 ``"settled"``/``"timeout"``。
        异常：目标已清理抛 :class:`TargetError`。
        """
        timeout_ms = int(
            timeout_ms if timeout_ms is not None else (getattr(self.profile, "reply_timeout_ms", 60000) or 60000)
        )
        timeout_ms = max(50, timeout_ms)
        started = time.monotonic()
        deadline = started + timeout_ms / 1000.0
        last_tick = 0.0
        reason = "timeout"
        text = ""
        while True:
            with self._cond:
                if self._closed:
                    raise TargetError("演示目标已清理，等待中止")
                if not self._pending and self._reply:
                    text = self._reply
                    reason = "settled"
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    text = self._reply
                    reason = "timeout"
                    break
                self._cond.wait(min(0.05, remaining))
            now = time.monotonic()
            if on_tick and (now - last_tick) >= 0.1:
                last_tick = now
                try:
                    on_tick(
                        {
                            "elapsed_ms": int((now - started) * 1000),
                            "changed": bool(text),
                            "text_len": len(text),
                            "remaining_ms": max(0, int((deadline - now) * 1000)),
                        }
                    )
                except Exception as exc:  # noqa: BLE001 - 回调异常不影响等待
                    self.log.debug("on_tick 回调异常：%s", exc)
        elapsed = int((time.monotonic() - started) * 1000)
        with self._lock:
            if not text and self._reply:
                text = self._reply
        self.log.debug("演示目标回复完成：reason=%s elapsed=%dms", reason, elapsed)
        return {"text": text, "full_text": text, "elapsed_ms": elapsed, "reason": reason}

    def window_rect(self) -> dict | None:
        """演示目标无窗口，返回 ``None``。"""
        return None

    def focus(self) -> None:
        """演示目标无窗口，空操作。"""
        return None

    def cleanup(self) -> None:
        """标记清理并通知所有等待者；等待后台线程结束（最多 3s）。"""
        with self._cond:
            self._closed = True
            self._pending = False
            self._cond.notify_all()
            threads = list(self._threads)
        for t in threads:
            if t.is_alive():
                t.join(timeout=3)
        with self._lock:
            self._threads.clear()
        self.log.debug("演示目标已清理")

    # -- 内部实现 ---------------------------------------------------------
    def _pick_delay_ms(self) -> int:
        """返回本轮模拟延迟（200~900ms；显式配置则用配置值）。"""
        if self._fixed_delay_ms is not None:
            try:
                return max(0, int(self._fixed_delay_ms))
            except (TypeError, ValueError):
                pass
        return random.randint(200, 900)

    def _generate(self, prompt: str, round_no: int, snapshot: list[dict], delay_ms: int) -> None:
        """后台线程：延迟 → 生成回复 → 写回状态并唤醒等待者。"""
        try:
            # 先模拟「思考/打字」延迟，保证 send 之后至少 0.2s 才返回回复
            if delay_ms > 0:
                time.sleep(delay_ms / 1000.0)
            if self._closed:
                return
            reply = self._generate_content(prompt, round_no, snapshot)
        except Exception as exc:  # noqa: BLE001 - 绝不让后台线程崩溃丢状态
            self.log.warning("演示目标生成回复异常：%s", exc)
            reply = self._template_reply(prompt, round_no, snapshot)
            with self._lock:
                self._error = f"回复生成异常：{exc}"
        with self._cond:
            if self._closed:
                return
            self._reply = reply
            self._messages.append({"role": "assistant", "content": reply})
            self._pending = False
            self._cond.notify_all()

    def _generate_content(self, prompt: str, round_no: int, snapshot: list[dict]) -> str:
        """生成回复：默认用演示回复；只有 use_real_llm=True 才调用注入的 LLM。"""
        if self._use_real_llm and self._llm is not None:
            try:
                if self._fail_llm:
                    raise RuntimeError("demo_config.fail_llm=True，模拟 LLM 故障")
                messages = list(snapshot)
                if self._system_prompt:
                    messages = [{"role": "system", "content": self._system_prompt}] + messages
                text = self._call_llm(messages)
                if text and str(text).strip():
                    return str(text).strip()
                raise RuntimeError("LLM 返回空文本")
            except Exception as exc:  # noqa: BLE001 - LLM 失败必须有兜底
                with self._lock:
                    self._error = f"LLM 调用失败，已使用内置回复：{exc}"
                self.log.warning("演示目标 use_real_llm 调用失败，使用内置回复：%s", exc)
        elif self._use_real_llm and self._llm is None:
            self.log.warning("demo_config.use_real_llm=True 但未注入 llm_client，使用内置回复")
        if self._replies:
            if round_no <= len(self._replies):
                return self._format_reply(self._replies[round_no - 1], prompt, round_no, snapshot)
            # 固定回复用尽后轮换最后一条（通常最后一条是"完整方案"），保持多轮可继续
            return self._format_reply(self._replies[-1], prompt, round_no, snapshot)
        return self._template_reply(prompt, round_no, snapshot)

    def _call_llm(self, messages: list[dict]) -> str:
        """调用注入的 LLM 客户端（兼容位置参数/关键字参数两种风格）。"""
        try:
            return self._llm.chat(messages=messages)
        except TypeError:
            return self._llm.chat(messages)

    def _template_reply(self, prompt: str, round_no: int, snapshot: list[dict]) -> str:
        """用内置模板生成体现多轮递进的回复。"""
        return self._format_reply(self._template, prompt, round_no, snapshot)

    def _format_reply(self, template: str, prompt: str, round_no: int, snapshot: list[dict]) -> str:
        """填充模板占位符（{round}/{prompt}/{excerpt}/{goal_hint}/{prev_hint}）。"""
        excerpt = _shorten(prompt, 80)
        user_msgs = [m["content"] for m in snapshot if m.get("role") == "user"]
        assistant_msgs = [m["content"] for m in snapshot if m.get("role") == "assistant"]
        goal_hint = _shorten(user_msgs[0], 60) if user_msgs else "（无）"
        prev_hint = _shorten(assistant_msgs[-1], 60) if assistant_msgs else "（本轮为第一轮，无历史结论）"
        try:
            return template.format(
                round=round_no,
                prompt=prompt,
                excerpt=excerpt,
                goal_hint=goal_hint,
                prev_hint=prev_hint,
            )
        except (KeyError, IndexError, ValueError):
            # 模板里含未知占位符：退回默认模板，保证总有回复
            return DEFAULT_REPLY_TEMPLATE.format(
                round=round_no,
                prompt=prompt,
                excerpt=excerpt,
                goal_hint=goal_hint,
                prev_hint=prev_hint,
            )


def _shorten(text: str, limit: int) -> str:
    """截断文本用于摘要（超长加省略号）。"""
    s = "" if text is None else str(text).replace("\n", " ").strip()
    if len(s) <= limit:
        return s
    return s[: max(0, limit - 1)] + "…"
