"""LLM 客户端（零第三方依赖）。

只使用标准库 ``urllib.request`` 访问 OpenAI 兼容的 ``/v1/chat/completions`` 接口
（DeepSeek / OpenAI / 本地 llama.cpp、Ollama 等兼容服务均可）。

设计要点
--------
- ``base_url`` 支持带 ``/v1``、不带 ``/v1``、以及直接给完整 ``/chat/completions`` 地址。
- ``transport`` 可注入，便于单元测试完全离线：``fn(url, headers, payload_bytes) -> dict``。
- ``json_mode=True`` 会带 ``response_format={"type": "json_object"}``；接口不支持该参数时
  自动降级为普通模式，并在当前客户端实例上记住（不再重复尝试）。
- 所有失败都抛 :class:`LLMError`，message 是可直接展示给用户的中文说明（绝不包含 api_key）。
"""
from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Optional

from .models import LLMConfig

DEFAULT_BASE_URL = "https://api.deepseek.com"
USER_AGENT = "PromptBridge/1.0 (+local desktop bridge)"

# 只有这些状态码才值得为 response_format 做一次降级重试
_JSON_MODE_FALLBACK_STATUS = (400, 404, 422)


class LLMError(Exception):
    """LLM 调用失败。message 为可读中文说明，可直接展示给用户。"""

    def __init__(self, message: str, *, status: int | None = None,
                 retryable: bool = False):
        super().__init__(message)
        self.status = status
        self.retryable = retryable

    def __str__(self) -> str:  # pragma: no cover - Exception 默认行为一致
        return super().__str__()


def endpoint_url(base_url: str) -> str:
    """把用户填的 base_url 归一化成 chat/completions 完整地址。

    ``https://api.deepseek.com``          -> ``.../v1/chat/completions``
    ``https://api.deepseek.com/v1``       -> ``.../v1/chat/completions``
    ``https://host/v1/chat/completions``  -> 原样使用
    """
    base = (base_url or "").strip() or DEFAULT_BASE_URL
    base = base.rstrip("/")
    if not base.lower().startswith(("http://", "https://")):
        raise LLMError(f"base_url 无效：{base_url!r}，应以 http:// 或 https:// 开头")
    low = base.lower()
    if low.endswith("/chat/completions"):
        return base
    if low.endswith("/v1"):
        return base + "/chat/completions"
    return base + "/v1/chat/completions"


def _clean_detail(detail: str) -> str:
    """从服务端错误响应里提炼一句可读说明。"""
    text = (detail or "").strip()
    if not text:
        return ""
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        data = None
    if isinstance(data, dict):
        err = data.get("error")
        candidates = []
        if isinstance(err, dict):
            candidates = [err.get("message"), err.get("msg"), err.get("type")]
        elif isinstance(err, str):
            candidates = [err]
        candidates += [data.get("message"), data.get("detail"), data.get("msg")]
        for cand in candidates:
            if isinstance(cand, str) and cand.strip():
                text = cand.strip()
                break
    return " ".join(text.split())[:200]


class LLMClient:
    """OpenAI 兼容 Chat Completions 客户端。"""

    def __init__(self, cfg: LLMConfig, logger=None, transport: Optional[Callable] = None):
        self.cfg = cfg or LLMConfig()
        self.logger = logger
        self._transport = transport
        # 接口是否支持 response_format（400/404/422 后置 False）
        self._json_mode_ok = True

    # ------------------------------------------------------------ 公共 API
    def chat(
        self,
        messages: list[dict],
        *,
        json_mode: bool = False,
        temperature: float | None = None,
        max_tokens: int | None = None,
    ) -> str:
        """调用 chat/completions，返回 assistant 文本内容。"""
        if not isinstance(messages, list) or not messages:
            raise LLMError("messages 不能为空：至少需要一条 {role, content} 消息")

        payload: dict[str, Any] = {
            "model": self.cfg.model,
            "messages": messages,
            "temperature": float(
                self.cfg.temperature if temperature is None else temperature
            ),
            "max_tokens": int(self.cfg.max_tokens if max_tokens is None else max_tokens),
            "stream": False,
        }

        use_json_mode = bool(json_mode) and self._json_mode_ok
        if use_json_mode:
            payload["response_format"] = {"type": "json_object"}

        try:
            data = self._post(payload)
        except LLMError as exc:
            if use_json_mode and exc.status in _JSON_MODE_FALLBACK_STATUS:
                self._json_mode_ok = False
                payload.pop("response_format", None)
                self._log(
                    "warning",
                    f"当前接口/模型不支持 response_format，已降级为普通模式：{exc}",
                )
                data = self._post(payload)
            else:
                raise
        return self._extract_content(data)

    def ping(self) -> dict:
        """连通性/鉴权自检，不抛异常。

        返回 ``{"ok": bool, "latency_ms": int, "error": str|None, "model": str}``。
        """
        started = time.monotonic()
        error: str | None = None
        ok = False
        try:
            self.chat(
                [{"role": "user", "content": "只回复 ok 两个字符。"}],
                temperature=0.0,
                max_tokens=8,
            )
            ok = True
        except LLMError as exc:
            error = str(exc)
        except Exception as exc:  # 防御：ping 永远不向调用方抛
            error = f"测试连接失败（{type(exc).__name__}）：{exc}"
        latency_ms = int((time.monotonic() - started) * 1000)
        return {
            "ok": ok,
            "latency_ms": latency_ms,
            "error": error,
            "model": self.cfg.model,
        }

    # ------------------------------------------------------------ 内部实现
    def _post(self, payload: dict) -> dict:
        url = endpoint_url(self.cfg.base_url)
        try:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise LLMError(f"请求参数无法序列化为 JSON：{exc}") from exc

        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        api_key = (self.cfg.api_key or "").strip()
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        timeout = float(self.cfg.timeout_s or 120)

        try:
            if self._transport is not None:
                data = self._transport(url, headers, body)
            else:
                data = self._http_post(url, headers, body, timeout)
        except LLMError:
            raise
        except urllib.error.HTTPError as exc:
            raise self._from_http_error(exc) from exc
        except urllib.error.URLError as exc:
            reason = getattr(exc, "reason", exc)
            if isinstance(reason, (socket.timeout, TimeoutError)):
                raise LLMError(
                    f"请求超时（{timeout:.0f} 秒）：{url}。请检查网络，或调大配置里的 timeout_s。"
                ) from exc
            raise LLMError(
                f"网络连接失败：无法访问 {url}（{reason}）。"
                "请检查网络/代理是否可用，以及 base_url 是否填写正确。"
            ) from exc
        except (socket.timeout, TimeoutError) as exc:
            raise LLMError(
                f"请求超时（{timeout:.0f} 秒）：{url}。请检查网络，或调大配置里的 timeout_s。"
            ) from exc
        except ValueError as exc:
            raise LLMError(f"请求地址或参数有误（{url}）：{exc}") from exc
        except Exception as exc:  # 兜底：任何未预期异常都翻译成可读中文
            raise LLMError(f"调用 LLM 失败（{type(exc).__name__}）：{exc}") from exc

        if not isinstance(data, dict):
            raise LLMError(
                f"接口返回结构异常：期望 JSON 对象，实际是 {type(data).__name__}"
            )
        return data

    def _http_post(self, url: str, headers: dict, body: bytes, timeout: float) -> dict:
        """默认 transport：真正发 HTTP 请求。"""
        request = urllib.request.Request(url, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            charset = None
            try:
                charset = response.headers.get_content_charset()
            except Exception:
                charset = None
        text = raw.decode(charset or "utf-8", errors="replace").strip()
        if not text:
            raise LLMError("接口返回空响应（HTTP 200，内容为空）")
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            preview = " ".join(text[:300].split())
            raise LLMError(
                f"接口返回的不是合法 JSON（HTTP 200）：{preview}"
            ) from exc

    def _from_http_error(self, exc: urllib.error.HTTPError) -> LLMError:
        status = int(getattr(exc, "code", 0) or 0)
        url = ""
        try:
            url = exc.geturl() or ""
        except Exception:
            url = ""
        detail = ""
        try:
            raw = exc.read()
            if raw:
                detail = _clean_detail(raw.decode("utf-8", errors="replace"))
        except Exception:
            detail = ""

        messages = {
            400: "请求被拒绝（400）：messages 或参数不合法（可能是模型不支持 response_format，或 max_tokens 过大）",
            401: "鉴权失败（401）：api_key 无效、已过期或未配置",
            402: "账户余额不足（402）：请先充值或更换 api_key",
            403: "无权限（403）：当前 api_key 不能访问该模型或接口",
            404: "接口不存在（404）：请检查 base_url 是否填写正确",
            408: "请求超时（408）：服务端等待超时，请稍后重试",
            413: "请求体过大（413）：请缩短提示词或调小 max_tokens",
            422: "请求参数不被支持（422）：可能是模型不支持 response_format 等参数",
            429: "请求被限流（429）：调用过于频繁或额度不足，请稍后重试",
            500: "服务端内部错误（500）：请稍后重试",
            502: "网关错误（502）：请稍后重试",
            503: "服务暂不可用（503）：请稍后重试",
            504: "网关超时（504）：请稍后重试",
        }
        text = messages.get(status, f"接口返回 HTTP {status} 错误")
        if status == 401 and not (self.cfg.api_key or "").strip():
            text += "（当前未填写 api_key，请先在设置中配置）"
        if url:
            text += f"［{url}］"
        if detail:
            text += f"；服务端说明：{detail}"
        return LLMError(
            text,
            status=status,
            retryable=(status == 429 or status >= 500),
        )

    def _extract_content(self, data: dict) -> str:
        choices = data.get("choices")
        if isinstance(choices, list) and choices:
            first = choices[0] if isinstance(choices[0], dict) else {}
            message = first.get("message")
            content: Any = None
            if isinstance(message, dict):
                content = message.get("content")
            if content is None:
                content = first.get("text")  # 兼容旧 completions 风格
            if isinstance(content, list):  # 少数兼容接口返回分段内容
                parts: list[str] = []
                for item in content:
                    if isinstance(item, dict):
                        piece = item.get("text")
                        if isinstance(piece, str):
                            parts.append(piece)
                    elif isinstance(item, str):
                        parts.append(item)
                content = "".join(parts)
            if isinstance(content, str) and content.strip():
                finish = first.get("finish_reason")
                if finish == "length":
                    self._log(
                        "warning",
                        "模型输出被 max_tokens 截断（finish_reason=length），"
                        "JSON 可能不完整；建议调大 max_tokens。",
                    )
                self._log("debug", f"LLM 返回 {len(content)} 字符")
                return content.strip()

        # 有些兼容接口会把错误包在 HTTP 200 的响应里
        err = data.get("error")
        if err:
            if isinstance(err, dict):
                msg = err.get("message") or err.get("msg") or json.dumps(
                    err, ensure_ascii=False
                )
            else:
                msg = str(err)
            raise LLMError(f"接口返回错误：{msg}")
        raise LLMError("接口返回结构异常：缺少 choices[0].message.content")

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
