"""提示词大脑：首轮生成 / 多轮增量优化 / 目标达成评判 / 长对话压缩。

严格遵循 CONTRIBUTING-CONTRACT.md §4.2 与 §6：

- 所有 LLM 返回都走鲁棒 JSON 解析（去 ```json 围栏、截取首个 ``{`` 到最后一个 ``}``、
  修复尾逗号/中文引号）；解析或校验失败**重试一次**，仍失败抛 :class:`LLMError`。
- prompt 非空、长度 <= ``MAX_PROMPT_CHARS``（4000）。
- 提示词命中 ``forbid_phrases`` 时重试一次；仍命中则从提示词中过滤并记录警告。
- 不直接 print，全部走注入的 logger。
"""
from __future__ import annotations

import json
import re
from typing import Any, Optional

from .llmclient import LLMError
from .prompts import (
    SYSTEM_JUDGE,
    SYSTEM_PROMPT_ENGINEER,
    SYSTEM_STRATEGIST,
    SYSTEM_SUMMARIZER,
    format_rounds,
    render_first_prompt,
    render_judge_prompt,
    render_next_prompt,
    render_summarize_prompt,
)

# 单条提示词硬上限（字符），契约 §4.2 要求校验
MAX_PROMPT_CHARS = 4000
# 历史上下文默认保留最近几轮完整
DEFAULT_KEEP_RECENT = 3
# 优化时历史上下文默认字符预算
HISTORY_MAX_CHARS = 6000
# 压缩摘要的最大长度（字符）
SUMMARY_MAX_CHARS = 3000

_CRAFT_FIELDS = "prompt（非空字符串，≤4000 字符）、reason（字符串）、checklist（字符串数组）"
_OPTIMIZE_FIELDS = (
    "prompt（非空字符串，≤4000 字符）、reason（字符串）、"
    "strategy（字符串）、checklist（字符串数组）"
)
_JUDGE_FIELDS = (
    "achieved（布尔）、confidence（0–1 数字）、missing（字符串）、"
    "sufficient_info（布尔）、next_hint（字符串）"
)


# ================================================================ JSON 解析

def _preview(text: str, limit: int = 200) -> str:
    return " ".join(str(text or "").split())[:limit]


def _repair_json(text: str) -> str:
    """JSON 解析失败后的常见修复：尾逗号、中文引号。"""
    fixed = text.strip()
    fixed = re.sub(r",\s*([}\]])", r"\1", fixed)
    fixed = fixed.replace("“", '"').replace("”", '"')
    return fixed


def parse_json_object(text: str) -> dict:
    """从 LLM 返回文本里鲁棒地解析出一个 JSON 对象。

    支持：纯 JSON、```json 围栏、前后带解释文字、尾逗号、中文引号、
    顶层是数组时取第一个对象。失败抛 :class:`LLMError`。
    """
    if not isinstance(text, str) or not text.strip():
        raise LLMError("模型返回为空，无法解析 JSON")

    raw = text.strip()
    cleaned = raw
    if "```" in cleaned:  # 去掉 Markdown 围栏
        cleaned = re.sub(r"```[ \t]*(?:json|JSON)?[ \t]*", "", cleaned)
        cleaned = cleaned.replace("```", "").strip()

    candidates: list[str] = []
    for base in (cleaned, raw):
        if not base:
            continue
        if base not in candidates:
            candidates.append(base)
        start, end = base.find("{"), base.rfind("}")
        if start != -1 and end > start:
            sliced = base[start: end + 1]
            if sliced not in candidates:
                candidates.append(sliced)

    last_error: Exception | None = None
    for candidate in candidates:
        for attempt_text in (candidate, _repair_json(candidate)):
            if not attempt_text:
                continue
            try:
                obj = json.loads(attempt_text)
            except (json.JSONDecodeError, ValueError) as exc:
                last_error = exc
                continue
            if isinstance(obj, dict):
                return obj
            if isinstance(obj, list):
                for item in obj:
                    if isinstance(item, dict):
                        return item
            last_error = ValueError(
                f"JSON 顶层是 {type(obj).__name__}，不是对象"
            )
    raise LLMError(
        f"模型返回内容不是合法 JSON 对象：{_preview(text)}（解析错误：{last_error}）"
    )


# ================================================================ 字段强制转换

_TRUE_WORDS = {"true", "1", "yes", "y", "是", "对", "已达成", "达成", "achieved", "ok", "完成"}
_FALSE_WORDS = {
    "false", "0", "no", "n", "否", "不是", "未达成", "没达成", "未完成", "failed", "no",
}


def _as_bool(value: Any, default: Optional[bool] = False) -> Optional[bool]:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        word = value.strip().lower()
        if word in _TRUE_WORDS:
            return True
        if word in _FALSE_WORDS:
            return False
    return default


def _as_float(value: Any, default: float = 0.0) -> float:
    """转成 0–1 的置信度；兼容 80 表示 80% 的写法。"""
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if number > 1.0:
        number = 1.0 if number <= 1.5 else number / 100.0
    return max(0.0, min(1.0, number))


def _as_str(value: Any, default: str = "") -> str:
    if value is None:
        return default
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (list, tuple)):
        parts = [_as_str(item) for item in value]
        return "；".join(p for p in parts if p)
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False)
    return str(value).strip()


def _as_str_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        out = []
        for item in value:
            text = _as_str(item)
            if text:
                out.append(text)
        return out
    if isinstance(value, str):
        parts = re.split(r"[\n；;]+", value)
        out = []
        for part in parts:
            text = part.strip().strip("-•*\t ").strip()
            if text:
                out.append(text)
        return out
    text = _as_str(value)
    return [text] if text else []


def _first_present(data: dict, *keys: str) -> Any:
    for key in keys:
        if key in data and data[key] not in (None, ""):
            return data[key]
    return None


def _normalize_phrases(phrases) -> list[str]:
    if not phrases:
        return []
    if isinstance(phrases, str):
        phrases = re.split(r"[,，;；\n]+", phrases)
    out: list[str] = []
    seen: set[str] = set()
    for phrase in phrases:
        text = str(phrase).strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _find_forbidden(text: str, phrases: list[str]) -> list[str]:
    if not text or not phrases:
        return []
    low = text.lower()
    return [p for p in phrases if p and p.lower() in low]


def _filter_forbidden(text: str, phrases: list[str]) -> str:
    cleaned = text
    for phrase in phrases:
        if phrase:
            cleaned = re.sub(re.escape(phrase), "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    cleaned = re.sub(r"[，,]{2,}", "，", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


# ================================================================ 结果规范化

def _validate_prompt(value: Any) -> str:
    if value is None:
        raise LLMError("模型输出缺少 prompt 字段")
    if isinstance(value, list):
        value = "\n".join(str(item) for item in value)
    if not isinstance(value, str):
        raise LLMError(f"prompt 字段类型错误：{type(value).__name__}（应为字符串）")
    prompt = value.strip()
    if not prompt:
        raise LLMError("模型输出的 prompt 为空")
    if len(prompt) > MAX_PROMPT_CHARS:
        raise LLMError(
            f"模型输出的 prompt 过长（{len(prompt)} 字符 > {MAX_PROMPT_CHARS} 字符上限）"
        )
    return prompt


def _normalize_craft(obj: dict) -> dict:
    if not isinstance(obj, dict):
        raise LLMError("模型输出不是 JSON 对象")
    prompt = _validate_prompt(obj.get("prompt"))
    return {
        "prompt": prompt,
        "reason": _as_str(_first_present(obj, "reason", "why", "explain"))
        or "（模型未给出说明）",
        "checklist": _as_str_list(_first_present(obj, "checklist", "checks", "criteria")),
    }


def _normalize_optimize(obj: dict) -> dict:
    base = _normalize_craft(obj)
    base["strategy"] = _as_str(_first_present(obj, "strategy", "approach", "tactic"))
    return base


def _normalize_judgement(obj: dict) -> dict:
    if not isinstance(obj, dict):
        raise LLMError("评判结果不是 JSON 对象")
    if "achieved" not in obj:
        raise LLMError("评判结果缺少 achieved 字段")
    achieved = _as_bool(obj.get("achieved"), None)
    if achieved is None:
        raise LLMError(f"achieved 无法解析为布尔值：{obj.get('achieved')!r}")

    confidence = _as_float(_first_present(obj, "confidence", "score"), 0.0)
    missing = _as_str(
        _first_present(obj, "missing", "missing_info", "gap", "lack")
    )
    if not missing:
        missing = "无" if achieved else "（模型未说明缺口）"

    sufficient_info = True
    if "sufficient_info" in obj:
        sufficient_info = bool(_as_bool(obj.get("sufficient_info"), True))
    elif achieved:
        sufficient_info = True

    next_hint = _as_str(_first_present(obj, "next_hint", "next", "hint", "suggestion"))
    if not next_hint:
        next_hint = "无需下一轮" if achieved else "（模型未给出建议）"
    return {
        "achieved": bool(achieved),
        "confidence": confidence,
        "missing": missing,
        "sufficient_info": sufficient_info,
        "next_hint": next_hint,
    }


def _clean_text_block(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    result = text.strip()
    if "```" in result:  # 模型偶尔仍会包围栏
        match = re.search(
            r"```[ \t]*(?:text|markdown|md)?[ \t]*\r?\n?(.*?)```", result, re.S
        )
        if match and match.group(1).strip():
            result = match.group(1).strip()
        else:
            result = result.replace("```", "").strip()
    return result


def _retry_note(error: str, fields: str, forbid: list[str]) -> str:
    forbid_text = (
        f"；提示词中禁止出现这些词：{'、'.join(forbid)}" if forbid else ""
    )
    return (
        "\n\n【上一次输出未通过校验，请修正后重新输出】\n"
        f"问题：{error}\n"
        "请只输出 1 个合法 JSON 对象（不要 ```json 围栏、不要任何 JSON 之外的文字），"
        f"必须包含字段：{fields}{forbid_text}。"
    )


def _require_goal(goal: str) -> str:
    text = (goal or "").strip()
    if not text:
        raise LLMError("用户目标（goal）为空：请先填写要达成的目标")
    return text


# ================================================================ Optimizer

class Optimizer:
    """提示词大脑：生成 / 增量优化 / 评判 / 压缩。

    ``client`` 只要求提供 ``chat(messages, *, json_mode=False, temperature=None,
    max_tokens=None) -> str``（即 :class:`pb.llmclient.LLMClient` 的接口，测试可注入假实现）。
    """

    def __init__(self, client, logger=None):
        self.client = client
        self.logger = logger

    # ------------------------------------------------------------ 公共 API
    def craft_first_prompt(
        self,
        goal: str,
        context: str = "",
        extra_instructions: str = "",
        forbid_phrases: list[str] | None = None,
    ) -> dict:
        """生成首轮提示词。

        返回 ``{"prompt": str, "reason": str, "checklist": list[str]}``。
        """
        goal = _require_goal(goal)
        forbid = _normalize_phrases(forbid_phrases)
        user = render_first_prompt(
            goal,
            context,
            extra_instructions=extra_instructions,
            forbid_phrases=forbid,
        )
        return self._call_json(
            SYSTEM_PROMPT_ENGINEER,
            user,
            stage="生成首轮提示词",
            normalize=_normalize_craft,
            fields=_CRAFT_FIELDS,
            forbid=forbid,
        )

    def optimize_next_prompt(
        self,
        goal: str,
        rounds: list[dict],
        last_judgement: dict,
        context: str = "",
        extra_instructions: str = "",
        forbid_phrases: list[str] | None = None,
    ) -> dict:
        """依据之前的多轮对话做**增量**优化。

        返回 ``{"prompt", "reason", "strategy", "checklist"}``。
        """
        goal = _require_goal(goal)
        rounds = list(rounds or [])
        if not rounds:
            raise LLMError("optimize_next_prompt 需要至少一轮历史对话（rounds 为空）")
        forbid = _normalize_phrases(forbid_phrases)
        user = render_next_prompt(
            goal,
            rounds,
            last_judgement,
            context,
            extra_instructions=extra_instructions,
            forbid_phrases=forbid,
            keep_recent=DEFAULT_KEEP_RECENT,
            max_chars=HISTORY_MAX_CHARS,
        )
        return self._call_json(
            SYSTEM_STRATEGIST,
            user,
            stage="增量优化提示词",
            normalize=_normalize_optimize,
            fields=_OPTIMIZE_FIELDS,
            forbid=forbid,
        )

    def judge(self, goal: str, rounds: list[dict]) -> dict:
        """判断目标是否真正达成。

        返回 ``{"achieved", "confidence", "missing", "sufficient_info", "next_hint"}``。
        """
        goal = _require_goal(goal)
        rounds = list(rounds or [])
        if not rounds:
            raise LLMError("judge 需要至少一轮对话历史（rounds 为空）")
        history = format_rounds(
            rounds, keep_recent=max(DEFAULT_KEEP_RECENT, 4), max_chars=5000
        )
        user = render_judge_prompt(goal, history)
        return self._call_json(
            SYSTEM_JUDGE,
            user,
            stage="目标达成评判",
            normalize=_normalize_judgement,
            fields=_JUDGE_FIELDS,
        )

    def summarize(self, goal: str, rounds: list[dict]) -> str:
        """把多轮对话压成一段纯文本摘要（长对话压缩）。"""
        goal = _require_goal(goal)
        rounds = list(rounds or [])
        if not rounds:
            raise LLMError("summarize 需要至少一轮对话历史（rounds 为空）")
        history = format_rounds(rounds, keep_recent=6, max_chars=8000)
        user = render_summarize_prompt(goal, history)

        last_error: Exception | None = None
        note = ""
        for attempt in (1, 2):
            messages = [
                {"role": "system", "content": SYSTEM_SUMMARIZER},
                {"role": "user", "content": user + note},
            ]
            text = self.client.chat(messages, json_mode=False)
            try:
                summary = _clean_text_block(text)
                if not summary:
                    raise LLMError("模型返回的摘要为空")
                if len(summary) > SUMMARY_MAX_CHARS:
                    self._log(
                        "warning",
                        f"摘要过长（{len(summary)} 字符），已截断到 "
                        f"{SUMMARY_MAX_CHARS} 字符",
                    )
                    summary = summary[: SUMMARY_MAX_CHARS - 1] + "…"
                self._log("debug", f"压缩摘要 {len(summary)} 字符")
                return summary
            except LLMError as exc:
                last_error = exc
                note = "\n\n【上一次输出不合格】" + str(exc) + " 请重新输出纯文本摘要。"
                self._log(
                    "warning",
                    f"压缩对话：第 {attempt} 次输出不合格（{exc}），重试一次",
                )
        raise LLMError(f"压缩对话失败（已重试 1 次）：{last_error}")

    # ------------------------------------------------------------ 内部实现
    def _call_json(
        self,
        system: str,
        user: str,
        *,
        stage: str,
        normalize,
        fields: str,
        forbid: list[str] | None = None,
    ) -> dict:
        """调用 LLM 并解析 JSON；解析/校验失败重试一次，仍失败抛 LLMError。

        禁止词处理：命中先重试一次；仍命中则从 prompt 中过滤并记录警告。
        """
        forbid = list(forbid or [])
        last_error: Exception | None = None
        note = ""
        for attempt in (1, 2):
            messages = [
                {"role": "system", "content": system},
                {"role": "user", "content": user + note},
            ]
            # 注意：client.chat 的网络/鉴权错误直接向上抛（LLMError），不做重试
            text = self.client.chat(messages, json_mode=True)
            try:
                obj = parse_json_object(text)
                obj = normalize(obj)
                if not isinstance(obj, dict):
                    raise LLMError("规范化后结果不是 JSON 对象")
            except LLMError as exc:
                last_error = exc
                self._log(
                    "warning",
                    f"{stage}：第 {attempt} 次输出不合格（{exc}），重试一次",
                )
                note = _retry_note(str(exc), fields, forbid)
                continue

            hits = _find_forbidden(obj.get("prompt") or "", forbid) if forbid else []
            if hits:
                if attempt == 1:
                    last_error = LLMError(
                        f"提示词中出现了禁止词：{'、'.join(hits)}"
                    )
                    self._log(
                        "warning",
                        f"{stage}：提示词命中禁止词 {'、'.join(hits)}，重试一次",
                    )
                    note = _retry_note(str(last_error), fields, forbid)
                    continue
                obj["prompt"] = _filter_forbidden(obj["prompt"], hits)
                if not obj["prompt"]:
                    raise LLMError(
                        f"{stage}失败：过滤禁止词后提示词为空"
                        f"（禁止词：{'、'.join(hits)}）"
                    )
                self._log(
                    "warning",
                    f"{stage}：重试后仍命中禁止词 {'、'.join(hits)}，"
                    "已从提示词中过滤",
                )
            self._log("debug", f"{stage}：成功，prompt {len(obj.get('prompt') or '')} 字符")
            return obj
        raise LLMError(f"{stage}失败（已重试 1 次）：{last_error}")

    def _log(self, level: str, message: str) -> None:
        logger = self.logger
        if not logger:
            return
        try:
            fn = getattr(logger, level, None)
            if callable(fn):
                fn(message)
                return
        except Exception:
            return
        if callable(logger):
            try:
                logger(message)
            except Exception:
                pass
