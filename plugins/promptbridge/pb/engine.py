"""多轮对话主引擎：目标 → 生成提示词 → 投递 → 读取 → 评判 → 优化 → 再来一轮。

设计要点：
* 引擎不关心 HTTP，只通过 emit 回调向外广播事件（api.py 负责转 SSE 与落盘）。
* 每轮都可中断（stop 事件），中断后保留已完成轮次与日志。
* 任何单步异常都记录到该轮 error，并在可恢复时进入下一轮；连续失败 2 次才判定运行失败。
"""
from __future__ import annotations

import logging
import threading
import time
import traceback
from dataclasses import dataclass, field
from typing import Callable, Optional

from . import models
from .models import LLMConfig, RunConfig, TargetProfile, event, now

log = logging.getLogger("promptbridge.engine")

EmitFn = Callable[[dict], None]


class EngineError(Exception):
    pass


@dataclass
class RunHandle:
    session_id: str
    thread: threading.Thread
    stop_flag: threading.Event = field(default_factory=threading.Event)
    status: str = "running"  # running | stopping | done | error
    round: int = 0
    error: Optional[str] = None


class Engine:
    """负责编排一整次自动多轮对话。

    依赖注入：
        make_optimizer(llm_cfg) -> Optimizer 风格对象（craft_first_prompt/optimize_next_prompt/judge/summarize）
        make_target(profile, llm_client) -> BaseTarget 风格对象（available/send/wait_reply/cleanup/read）
        make_llm(llm_cfg) -> LLMClient（供 demo target 使用）
        store -> SessionStore（create/append_event/update_meta）
    """

    def __init__(self, make_optimizer, make_target, make_llm, store):
        self._make_optimizer = make_optimizer
        self._make_target = make_target
        self._make_llm = make_llm
        self._store = store
        self._runs: dict[str, RunHandle] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------ 对外
    def start(self, run_cfg: RunConfig, llm_cfg: LLMConfig, profile: TargetProfile,
              meta_extra: Optional[dict] = None,
              session_id: Optional[str] = None) -> RunHandle:
        """启动一次运行。

        ``session_id`` 由插件（跨进程）提前指定，便于子进程启动前就把 id 返回给调用方。
        """
        meta = {
            "goal": run_cfg.goal,
            "context": run_cfg.context,
            "target_id": profile.id,
            "target_name": profile.name,
            "max_rounds": run_cfg.max_rounds,
            "dry_run": run_cfg.dry_run,
            "status": "running",
            "started_at": now(),
        }
        if meta_extra:
            meta.update(meta_extra)
        sid = self._store.create(run_cfg, meta, session_id=session_id)
        handle = RunHandle(session_id=sid, thread=None)  # type: ignore[arg-type]

        def _run():
            try:
                self._loop(sid, handle, run_cfg, llm_cfg, profile)
            except Exception as exc:  # 兜住一切，保证前端一定收到终态
                log.exception("run crashed")
                handle.status = "error"
                handle.error = f"{type(exc).__name__}: {exc}"
                self._emit(sid, handle, "error", message=handle.error,
                           trace=traceback.format_exc()[-4000:])
                self._emit(sid, handle, "run_done", status="error", error=handle.error)
                self._safe_update_meta(sid, {"status": "error", "error": handle.error,
                                             "finished_at": now()})

        t = threading.Thread(target=_run, name=f"run-{sid}", daemon=True)
        handle.thread = t
        with self._lock:
            self._runs[sid] = handle
        self._emit(sid, handle, "run_started", goal=run_cfg.goal, target=profile.name,
                   target_id=profile.id, max_rounds=run_cfg.max_rounds,
                   dry_run=run_cfg.dry_run)
        t.start()
        return handle

    def stop(self, session_id: str) -> bool:
        with self._lock:
            h = self._runs.get(session_id)
        if not h or not h.thread.is_alive():
            return False
        h.stop_flag.set()
        h.status = "stopping"
        self._emit(session_id, h, "log", level="warn", message="收到停止指令，将在当前步骤结束后停止…")
        return True

    def status(self, session_id: str) -> dict:
        with self._lock:
            h = self._runs.get(session_id)
        if not h:
            return {"status": "unknown", "round": 0, "session_id": session_id}
        return {"status": h.status, "round": h.round, "session_id": session_id,
                "error": h.error, "alive": bool(h.thread and h.thread.is_alive())}

    def active_runs(self) -> list[dict]:
        with self._lock:
            return [{"session_id": k, "status": v.status, "round": v.round,
                     "alive": bool(v.thread and v.thread.is_alive())}
                    for k, v in self._runs.items() if v.thread and v.thread.is_alive()]

    # ------------------------------------------------------------ 内部
    def _emit(self, sid: str, handle: RunHandle, kind: str, **payload) -> None:
        ev = event(kind, sid, **payload)
        try:
            self._store.append_event(sid, ev)
        except Exception:
            log.exception("append_event failed")
        # 广播交给 api 层注入的 hook
        hook = getattr(self, "broadcast", None)
        if hook:
            try:
                hook(ev)
            except Exception:
                log.exception("broadcast failed")

    def _safe_update_meta(self, sid: str, patch: dict) -> None:
        try:
            self._store.update_meta(sid, patch)
        except Exception:
            log.exception("update_meta failed")

    # ------------------------------------------------------------ 主循环
    def _loop(self, sid: str, handle: RunHandle, run_cfg: RunConfig,
              llm_cfg: LLMConfig, profile: TargetProfile) -> None:
        optimizer = self._make_optimizer(llm_cfg)
        llm = self._make_llm(llm_cfg)
        target = self._make_target(profile, llm)

        rounds: list[dict] = []
        rounds_meta: list[dict] = []
        consecutive_errors = 0
        final_status = "done"
        stop_reason = ""

        # 开场：检查目标可用性
        self._emit(sid, handle, "thinking", stage="检查目标环境")
        try:
            avail = target.available() or {}
        except Exception as exc:
            avail = {"ok": False, "message": f"{type(exc).__name__}: {exc}"}
        self._emit(sid, handle, "log", level="info" if avail.get("ok") else "warn",
                   message=f"目标可用性：{avail.get('message', avail)}")
        if not avail.get("ok") and not run_cfg.dry_run:
            msg = f"目标不可用：{avail.get('message') or avail}"
            self._emit(sid, handle, "error", message=msg)
            self._emit(sid, handle, "run_done", status="error", error=msg)
            self._safe_update_meta(sid, {"status": "error", "error": msg,
                                         "finished_at": now(), "rounds": 0})
            try:
                target.cleanup()
            except Exception:
                pass
            handle.status = "error"
            handle.error = msg
            return

        try:
            for rnd in range(1, run_cfg.max_rounds + 1):
                if handle.stop_flag.is_set():
                    final_status, stop_reason = "stopped", "用户手动停止"
                    break
                handle.round = rnd
                self._safe_update_meta(sid, {"round": rnd, "rounds": rnd})
                self._emit(sid, handle, "round_started", round=rnd)

                # ---- 1) 生成 / 优化提示词
                t0 = time.time()
                try:
                    if rnd == 1:
                        self._emit(sid, handle, "thinking", stage="分析目标并生成首轮提示词", round=rnd)
                        info = optimizer.craft_first_prompt(
                            run_cfg.goal, run_cfg.context,
                            extra_instructions=run_cfg.extra_instructions,
                            forbid_phrases=run_cfg.forbid_phrases,
                        )
                        strategy = "first"
                    else:
                        self._emit(sid, handle, "thinking", stage="依据上一轮对话优化提示词", round=rnd)
                        last_j = (rounds[-1].get("judgement") if rounds else None) or {}
                        info = optimizer.optimize_next_prompt(
                            run_cfg.goal, rounds, last_j, run_cfg.context,
                            extra_instructions=run_cfg.extra_instructions,
                            forbid_phrases=run_cfg.forbid_phrases,
                        )
                        strategy = info.get("strategy", "refine")
                except Exception as exc:
                    log.exception("optimizer failed")
                    err = f"提示词生成失败：{type(exc).__name__}: {exc}"
                    self._emit(sid, handle, "error", message=err, round=rnd)
                    consecutive_errors += 1
                    if consecutive_errors >= 2:
                        final_status, stop_reason = "error", err
                        break
                    continue

                prompt = (info.get("prompt") or "").strip()
                reason = info.get("reason") or ""
                if not prompt:
                    consecutive_errors += 1
                    self._emit(sid, handle, "error", message="优化器返回了空提示词，跳过本轮", round=rnd)
                    if consecutive_errors >= 2:
                        final_status, stop_reason = "error", "优化器连续返回空提示词"
                        break
                    continue

                cur = models.new_round(rnd, prompt, reason)
                cur["meta"]["strategy"] = strategy
                cur["meta"]["gen_ms"] = int((time.time() - t0) * 1000)
                if info.get("checklist"):
                    cur["meta"]["checklist"] = info["checklist"]
                self._emit(sid, handle, "prompt_ready", round=rnd, prompt=prompt,
                           reason=reason, strategy=strategy,
                           checklist=info.get("checklist") or [])

                if run_cfg.dry_run:
                    cur["meta"]["dry_run"] = True
                    rounds.append(cur)
                    rounds_meta.append({"round": rnd, "prompt": prompt})
                    self._emit(sid, handle, "round_done", round=rnd, dry_run=True,
                               judgement=None, error=None)
                    final_status, stop_reason = "done", "dry-run 模式，仅生成提示词"
                    break

                # ---- 2) 投递
                if handle.stop_flag.is_set():
                    final_status, stop_reason = "stopped", "用户手动停止"
                    break
                before = ""
                try:
                    before = target.read() or ""
                except Exception:
                    before = ""
                try:
                    self._emit(sid, handle, "sending", round=rnd)
                    cur["sent_at"] = now()
                    target.send(prompt)
                    self._emit(sid, handle, "sent", round=rnd, sent_at=cur["sent_at"])
                    consecutive_errors = 0
                except Exception as exc:
                    log.exception("send failed")
                    err = f"投递失败：{type(exc).__name__}: {exc}"
                    cur["error"] = err
                    rounds.append(cur)
                    rounds_meta.append({"round": rnd, "prompt": prompt, "error": err})
                    self._emit(sid, handle, "error", message=err, round=rnd)
                    self._emit(sid, handle, "round_done", round=rnd, judgement=None, error=err)
                    consecutive_errors += 1
                    if consecutive_errors >= 2:
                        final_status, stop_reason = "error", err
                        break
                    continue

                # ---- 3) 等待并读取回复
                self._emit(sid, handle, "waiting", round=rnd,
                           timeout_ms=profile.reply_timeout_ms)
                reply_text = ""
                wait_info: dict = {}
                try:
                    wait_info = target.wait_reply(
                        before,
                        timeout_ms=profile.reply_timeout_ms or 180000,
                        settle_ms=profile.settle_ms or 1500,
                        on_tick=self._make_tick(sid, handle, rnd),
                    ) or {}
                    reply_text = (wait_info.get("text") or "").strip()
                except Exception as exc:
                    log.exception("wait_reply failed")
                    err = f"读取回复失败：{type(exc).__name__}: {exc}"
                    cur["error"] = err
                    self._emit(sid, handle, "error", message=err, round=rnd)

                cur["replied_at"] = now()
                cur["raw_reply"] = reply_text
                cur["cleaned_reply"] = reply_text
                cur["meta"]["wait"] = {k: v for k, v in wait_info.items() if k != "text"}

                if not reply_text:
                    cur["error"] = cur["error"] or "未读取到回复内容（可能超时或识别失败）"
                    self._emit(sid, handle, "error", message=cur["error"], round=rnd)

                self._emit(sid, handle, "reply_received", round=rnd, text=reply_text,
                           elapsed_ms=wait_info.get("elapsed_ms"),
                           reason=wait_info.get("reason"))

                # ---- 4) 评判
                self._emit(sid, handle, "thinking", stage="评判目标是否达成", round=rnd)
                judgement: dict = {}
                try:
                    rounds.append(cur)  # judge 需要包含本轮
                    judgement = optimizer.judge(run_cfg.goal, rounds) or {}
                except Exception as exc:
                    log.exception("judge failed")
                    judgement = {"achieved": False, "confidence": 0.0,
                                 "missing": f"评判失败：{exc}", "sufficient_info": False,
                                 "next_hint": ""}
                if not rounds or rounds[-1] is not cur:
                    rounds.append(cur)
                cur["judgement"] = judgement
                rounds_meta.append({"round": rnd, "prompt": prompt, "reply": reply_text[:800],
                                    "judgement": judgement})
                self._emit(sid, handle, "judgement", round=rnd, **judgement)
                self._emit(sid, handle, "round_done", round=rnd, judgement=judgement,
                           error=cur.get("error"))
                self._safe_update_meta(sid, {"rounds": len(rounds)})

                if judgement.get("achieved") and run_cfg.stop_on_goal:
                    final_status, stop_reason = "done", "目标已达成"
                    break
                if handle.stop_flag.is_set():
                    final_status, stop_reason = "stopped", "用户手动停止"
                    break
            else:
                final_status, stop_reason = "done", f"达到最大轮数 {run_cfg.max_rounds}"

            if handle.stop_flag.is_set() and final_status == "done":
                final_status, stop_reason = "stopped", "用户手动停止"
            handle.status = "done" if final_status == "done" else final_status
            self._safe_update_meta(sid, {
                "status": final_status, "stop_reason": stop_reason,
                "finished_at": now(), "rounds": len(rounds),
            })
            self._emit(sid, handle, "run_done", status=final_status, reason=stop_reason,
                       rounds=len(rounds))
        finally:
            try:
                target.cleanup()
            except Exception:
                log.exception("cleanup failed")

    def _make_tick(self, sid: str, handle: RunHandle, rnd: int):
        last = {"t": 0.0}

        def on_tick(info: dict) -> None:
            # 节流：最多每 3 秒推一次进度，避免刷屏
            t = time.time()
            if t - last["t"] < 3.0:
                return
            last["t"] = t
            self._emit(sid, handle, "wait_progress", round=rnd,
                       elapsed_ms=info.get("elapsed_ms"),
                       changed=info.get("changed"),
                       preview=(info.get("preview") or "")[:200])

        return on_tick
