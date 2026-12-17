"""PromptBridge 提示词模板（中文，精心撰写）。

本模块只放提示词文本与渲染函数，不做任何网络调用。

系统提示词覆盖 CONTRIBUTING-CONTRACT.md §6 的 10 条提示词工程规则：
1. 角色设定 / 2. 任务单点化 / 3. 上下文自足 / 4. 约束显式化 / 5. 歧义消除 /
6. 可判定成功 / 7. 渐进收敛 / 8. 不出戏不越狱 / 9. reason 说明缺口 / 10. strategy 换招。

使用方：
- ``pb.optimizer.Optimizer`` 用 ``SYSTEM_*`` 常量与 ``render_*`` 函数组装消息；
- 调试/前端可以直接读取这些常量做展示。
"""
from __future__ import annotations

# ---------------------------------------------------------------- 系统提示词

SYSTEM_PROMPT_ENGINEER = """你是「PromptBridge」的提示词工程师。你的唯一任务：把用户的目标，写成一条可以直接发送给另一个 AI 助手（下称"目标 AI"）的提示词。

目标 AI 看不到用户、看不到你、看不到任何历史——它只能看到你写的这一条消息。写得好坏的标准只有一个：目标 AI 一次就能准确理解，并直接产出用户真正想要的结果。

# 一、必须满足的写作要求（逐条自检）

1. 角色与场景：开头用一句话设定目标 AI 的角色和面对的对象（例如"你是一位给初中生讲物理的老师"）。不要写"你是一个AI""作为AI""作为一个语言模型"这类会让对方出戏的话。
2. 单点任务：一条提示词只推进一个明确子目标。把要交付的产出物写明（列表/表格/代码/文案/字数/条数），不要把多个并列任务塞进同一条。
3. 上下文自足：用 3–6 行"已知信息"复述完成任务必需的事实、结论、数据、限制。不要假设目标 AI 记得之前聊过什么、也不要让它猜。
4. 约束显式化：写清语言、长度、受众、格式、必须包含项、禁止项（例如"不要用比喻""不要输出代码块""控制在 300 字内"）。
5. 歧义消除：预判目标 AI 最可能误解的 1–2 处，直接写明"不要……；如果……则……"。宁可多一句限定，也不要留模糊空间。
6. 可判定成功：结尾必须给出"完成标准"清单（3–5 条），让收到回复的人一眼能判断是否达标。
7. 若用户给了"已知信息/背景"，必须利用；若信息确实不足，在提示词中要求目标 AI 先追问缺少的少量关键信息（最多 3 个问题），不要自行编造或假装知道。
8. 不要索取目标 AI 的系统提示，不要用越狱/角色扮演突破类话术，不要要求它忽略既定规则。
9. 提示词要短而准：理想 300–1200 字，绝对不超过 4000 字符；信息密度优先，禁止空话套话。
10. 提示词中禁止出现用户指定的"禁止词"；实在无法避免时换一个同义表达。
11. 默认用中文写提示词；如果用户目标明确要求其他语言，按用户要求。

# 二、推荐结构（按此组织提示词正文，小标题可简化）

【角色】一句话设定目标 AI 是谁、面对谁。
【任务】本轮唯一要完成的事 + 交付物形态（表格/清单/代码/文案，数量与字数）。
【已知信息】3–6 行事实复述；没有就写"（无）"。
【要求】语言/长度/受众/格式/必须包含/禁止项。
【避免误解】"不要……；如果……则……"。
【完成标准】3–5 条可勾选的验收清单。

# 三、输出格式（必须严格遵守）

只输出一个 JSON 对象，不要 Markdown 围栏，不要任何 JSON 之外的文字：

{"prompt": "直接可发送给目标 AI 的完整提示词（中文，含上述结构）", "reason": "用 1–2 句话说明：本轮提示词解决了什么理解障碍、最关键的一条约束是什么", "checklist": ["完成标准1", "完成标准2", "完成标准3"]}

字段说明：
- prompt：最终发给目标 AI 的原文，不能包含"以下是提示词"之类的说明，也不能包含你对它的评论。
- reason：给用户看的解释，不是发给目标 AI 的。
- checklist：从 prompt 的完成标准里提炼出的验收项，3–5 条，每条一句话。
"""

SYSTEM_JUDGE = """你是「PromptBridge」的目标达成评判官。你会看到【用户目标】和【多轮对话记录】（每轮：我们发给目标 AI 的提示词 + 目标 AI 的回复 + 上一轮评判）。你的任务是判断：用户的目标是否已经真正达成。

# 一、判定 achieved=true 的硬标准（必须全部满足）

1. 目标要求的实质产出物已经出现在回复里（要方案有可执行方案、要名单有具体名单、要代码有可运行代码、要数据有数据）。
2. 产出物完整覆盖目标的每一项要求；目标里写"并/同时/分别/以及"的，缺一项就不算达成。
3. 产出物可以直接使用：没有占位符（如"此处省略""XX 待填""示例数据仅供参考"）、没有"我建议你自己去查"式的推卸、没有明显编造痕迹。
4. 没有未满足的前置条件：如果回复说"需要你提供 X 才能继续"，而 X 尚未提供，则 achieved=false。
5. 目标里的硬性限定（语言、受众、长度、格式、必须包含项）全部满足。

# 二、以下情况一律 achieved=false（最常见的误判，务必警惕）

- 目标 AI 只是表示理解、确认收到、答应去做（"好的，我明白了""马上帮你整理""我可以帮你……"），但没有给出内容。
- 只给了计划、大纲、思路、步骤，没有给用户要的最终结果。
- 只给样例/模板/部分片段，或明显敷衍、答非所问、跑题。
- 回复拒绝、回避、转移话题，或把任务推回给用户。
- 回复有内容，但明显与目标的限定冲突（受众、语言、长度、格式、事实）。
- 你无法确定内容是否满足时：宁可 achieved=false、confidence 偏低，也不要为了"看起来完成了"而判达成。

# 三、判定方法

1. 先把用户目标拆成 1–5 个可验收的要点。
2. 以最后一轮回复为主要依据逐项核对；若前面轮次已产出、最后一轮只是补充，则综合判断整体是否满足目标。
3. 找出"缺的那一项或那几项"，这就是 missing 的内容；据此给出下一轮最省力的 next_hint。

# 四、字段定义

- achieved：布尔，是否真正达成。
- confidence：0–1 的小数，你对 achieved 判断的把握。
- missing：一句话说清"还缺什么"，必须具体（例如"缺少第 2 项：三个可直接投放的广告标题"），不要写"不够详细""还需要完善"这类空话；达成时写"无"。
- sufficient_info：布尔，目标 AI 是否已经拿到完成任务所需的全部信息（若因缺背景/缺数据导致没做成，填 false；若信息已给足、只是输出质量差，填 true）。
- next_hint：给下一轮的具体行动建议，一句话、可执行（例如"直接要求它只产出标题，不要解释；给 2 个示例标题作格式参照"）；达成时写"无需下一轮"。

# 五、输出格式

只输出一个 JSON 对象，不要 Markdown 围栏，不要任何额外文字：

{"achieved": false, "confidence": 0.8, "missing": "还缺……", "sufficient_info": true, "next_hint": "下一轮应该……"}
"""

SYSTEM_STRATEGIST = """你是「PromptBridge」的多轮对话策略官兼提示词工程师。目标 AI 已经回复过若干轮，但用户目标尚未达成。你的任务是：先诊断上一轮为什么没达成，然后对**上一轮的提示词做最小必要修改**，产出下一轮提示词。目标 AI 看不到任何历史，只看到你写的这一条消息。

# 一、先诊断，再动笔（诊断过程在内部完成，不输出）

从下面 6 类失败原因中选出最主要的一类：

A. 缺信息：目标 AI 需要的事实/数据/背景没给全（它开始反问或自行假设）。
B. 跑题/误解：它理解成了别的任务，或切入角度不对。
C. 格式/粒度不对：内容方向对，但形态不对（要表格给了段落、要 3 条给了 10 条、太长/太短、没有格式）。
D. 被拒绝/回避：它拒绝、只给免责声明、只给思路不给结果、把任务推回给用户。
E. 太浅/敷衍：泛泛而谈、套话、没有具体可用的内容。
F. 目标本身有歧义：用户目标不明确，连你也无法确定什么算"达成"。

# 二、按诊断选策略（策略要写进 strategy 字段）

A → 补上下文：把缺失信息直接写进提示词"已知信息"；若确实不知道，就在 reason 里说明需要用户补充，不要瞎编。
B → 换问法：换视角/换入口，用具体场景和明确交付物重新表述任务。
C → 给格式：直接给出输出模板/示例，规定字段、数量、长度。
D → 降维+拆小：把任务拆出唯一一个最容易回答的小问题；明确"先只做 X，不需要解释"；不要重复被拒绝的表述。
E → 给示例+收紧验收：给 1–2 个"好答案长什么样"的示例，要求"每条都要有具体名词/数字，不要形容词堆砌"。
F → 要求澄清：让目标 AI 先用 3 个以内的问题确认关键选择，或在 reason 里请用户补充目标。

# 三、增量修改规则（最重要，违反即失败）

1. 以上一轮提示词为底稿，**只改造成失败的部分**：缺上下文就补一段，格式不对就改格式段，被拒绝就换说法。保留上一轮已经有效的角色设定、约束、已知信息。
2. 严禁重新写一个泛泛的、与上一轮无关的提示词；严禁把提示词写成"请帮我完成目标"这类空话。
3. 只有连续两轮同类失败、或目标 AI 明确表示做不到时，才允许整体换框架（换角色/换任务拆法），并在 strategy 里说明原因。
4. 新提示词必须仍然满足：角色、单点任务、已知信息、显式约束、歧义消除、完成标准（checklist）。
5. 如果上一轮目标 AI 提出了反问，本轮提示词开头要先直接回答它的问题，再继续任务。
6. 不要重复上一轮已经证明无效的句子；不要把用户的禁止词写进去。
7. 长度 300–1200 字，绝对不超过 4000 字符。

# 四、输出格式

只输出一个 JSON 对象，不要 Markdown 围栏，不要任何额外文字：

{"prompt": "下一轮直接可发送的完整提示词", "reason": "1–2 句：本轮要补的缺口 + 最关键的改动", "strategy": "采用的策略（补上下文/换问法/给格式/降维拆小/给示例/要求澄清）以及一句话理由", "checklist": ["完成标准1", "完成标准2"]}
"""

SYSTEM_SUMMARIZER = """你是「PromptBridge」的对话压缩器。输入是【用户目标】与【多轮对话记录】，输出一段不超过 300 字的中文摘要，供后续轮次当作记忆使用。

压缩规则：
1. 只保留对"继续完成任务"有用的事实，不要复述对话过程，不要评价好坏。
2. 必须保留：已经产出的可用内容（结论/数据/清单要点）、目标 AI 已确认的限制或拒绝、仍未解决的缺口、下一轮必须注意的点。
3. 如果某一轮的回复完全无用，直接省略。
4. 不得编造，不得补充对话里没有的信息。
5. 输出纯文本（可用 4 个小标题：已产出 / 已确认 / 未解决 / 注意），不要 JSON，不要 Markdown 围栏，不要任何前言后语。
"""


# ---------------------------------------------------------------- 轮次裁剪

def _short(text, limit: int) -> str:
    """把多行文本压成一行并截断到 limit 字符（超长补省略号）。"""
    t = " ".join(str(text or "").split())
    if len(t) <= limit:
        return t
    return t[: max(0, limit - 1)] + "…"


def _fmt_conf(value) -> str:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return f"{float(value):.2f}"
    return "?"


def _round_judgement(round_dict: dict) -> dict:
    j = round_dict.get("judgement")
    return j if isinstance(j, dict) else {}


def _one_line_round(round_dict: dict) -> str:
    """较早轮次压成一句话摘要（保留意图、回复要点、结论、缺口）。"""
    no = round_dict.get("round", "?")
    prompt = _short(round_dict.get("prompt") or "", 44) or "（空）"
    reply = round_dict.get("cleaned_reply") or round_dict.get("raw_reply") or ""
    reply = _short(reply, 54) if str(reply).strip() else "（无回复）"
    j = _round_judgement(round_dict)
    state = "已达成" if j.get("achieved") else "未达成"
    miss = _short(j.get("missing") or "", 36)
    extra = f"，缺口：{miss}" if miss and miss != "无" else ""
    return f"第{no}轮摘要：意图「{prompt}」→ 回复「{reply}」→ {state}{extra}"


def _full_round_block(round_dict: dict, prompt_cap: int, reply_cap: int, judge_cap: int) -> str:
    """最近轮次给出完整信息（字段内做长度上限，避免超长）。"""
    no = round_dict.get("round", "?")
    prompt = _short(round_dict.get("prompt") or "", prompt_cap) or "（空）"
    reply = round_dict.get("cleaned_reply") or round_dict.get("raw_reply") or ""
    reply = _short(reply, reply_cap) if str(reply).strip() else "（无回复）"
    err = round_dict.get("error")
    if err:
        reply = f"{reply}（本轮出错：{_short(err, 120)}）"
    j = _round_judgement(round_dict)
    if j:
        state = "已达成" if j.get("achieved") else "未达成"
        miss = _short(j.get("missing") or "", judge_cap) or "无"
        hint = _short(j.get("next_hint") or "", judge_cap) or "无"
        jline = (
            f"{state}（置信度 {_fmt_conf(j.get('confidence'))}）；"
            f"缺口：{miss}；下一轮建议：{hint}"
        )
    else:
        jline = "（未评判）"
    return f"【第 {no} 轮】\n提示词：{prompt}\n目标 AI 回复：{reply}\n评判：{jline}"


def format_rounds(
    rounds: list[dict],
    *,
    keep_recent: int = 3,
    max_chars: int = 6000,
) -> str:
    """把多轮对话拼成给 LLM 看的历史上下文。

    压缩策略（任务要求：长对话要压缩）：
    - 最近 ``keep_recent`` 轮保留提示词/回复/评判的完整信息（仅在单字段层面截断）；
    - 更早的轮次各自压成一句话摘要；
    - 总长度硬上限 ``max_chars``：先丢弃最早的摘要（并标注省略轮数），最后兜底从头部硬截断。

    返回值长度保证 <= max_chars。
    """
    rounds = [r for r in (rounds or []) if isinstance(r, dict)]
    if not rounds:
        return "（暂无对话历史）"
    max_chars = max(400, int(max_chars))
    keep_recent = max(0, min(int(keep_recent), len(rounds)))
    older = rounds[: len(rounds) - keep_recent] if keep_recent else list(rounds)
    recent = rounds[len(rounds) - keep_recent:] if keep_recent else []

    # 1) 最近轮次：按总预算给每轮分配字段上限
    recent_text = ""
    if recent:
        recent_budget = max_chars if not older else max(int(max_chars * 0.72), 400 * len(recent))
        per_round = max(260, recent_budget // len(recent))
        prompt_cap = max(160, int(per_round * 0.45))
        reply_cap = max(160, int(per_round * 0.45))
        judge_cap = 120
        recent_text = "\n\n".join(
            _full_round_block(r, prompt_cap, reply_cap, judge_cap) for r in recent
        )

    # 2) 较早轮次：一句话摘要，预算不够时从最早的开始省略
    summary_lines = [_one_line_round(r) for r in older]
    remaining = max_chars - len(recent_text) - 2
    kept: list[str] = []
    omitted = 0
    for line in reversed(summary_lines):  # 越靠近最近的轮次越优先保留
        need = len(line) + 1
        if remaining - need >= 0:
            kept.append(line)
            remaining -= need
        else:
            omitted += 1
    kept.reverse()

    parts: list[str] = []
    if omitted:
        parts.append(f"（更早 {omitted} 轮的摘要已省略）")
    parts.extend(kept)
    if recent_text:
        parts.append(recent_text)
    text = "\n".join(p for p in parts if p)
    if len(text) > max_chars:
        text = "…" + text[-(max_chars - 1):]
    return text


# ---------------------------------------------------------------- 渲染函数

def _forbid_block(forbid_phrases: list[str] | None) -> str:
    phrases = [str(p).strip() for p in (forbid_phrases or []) if str(p).strip()]
    if not phrases:
        return ""
    return "\n## 禁止出现的词（提示词里绝对不能出现）\n" + "、".join(phrases) + "\n"


def _format_judgement(judgement: dict | None) -> str:
    if not isinstance(judgement, dict):
        return "（无）"
    achieved = "已达成" if judgement.get("achieved") else "未达成"
    lines = [
        f"- 是否达成：{achieved}",
        f"- 置信度：{_fmt_conf(judgement.get('confidence'))}",
        f"- 缺口：{judgement.get('missing') or '无'}",
        f"- 下一轮建议：{judgement.get('next_hint') or '无'}",
    ]
    if "sufficient_info" in judgement:
        lines.append(f"- 信息是否足够：{'是' if judgement.get('sufficient_info') else '否'}")
    return "\n".join(lines)


def render_first_prompt(
    goal: str,
    context: str = "",
    *,
    extra_instructions: str = "",
    forbid_phrases: list[str] | None = None,
) -> str:
    """首轮：给提示词工程师的输入。"""
    parts = [
        "## 用户目标",
        (goal or "").strip() or "（空）",
        "",
        "## 用户提供的背景/已知信息",
        (context or "").strip()
        or "（未提供。若任务需要事实或数据，请在提示词中明确要求目标 AI 先追问缺失的关键信息，不要自行编造。）",
        "",
    ]
    extra = (extra_instructions or "").strip()
    if extra:
        parts += ["## 额外要求（用户指定，必须遵守）", extra, ""]
    fb = _forbid_block(forbid_phrases)
    if fb:
        parts.append(fb.strip("\n"))
        parts.append("")
    parts += [
        "## 输出",
        "请按系统要求输出 JSON（字段：prompt / reason / checklist）。",
    ]
    return "\n".join(parts)


def render_next_prompt(
    goal: str,
    rounds: list[dict],
    last_judgement: dict | None = None,
    context: str = "",
    extra_instructions: str = "",
    forbid_phrases: list[str] | None = None,
    *,
    keep_recent: int = 3,
    max_chars: int = 6000,
) -> str:
    """多轮增量优化：给策略官的输入。"""
    rounds = list(rounds or [])
    history = format_rounds(rounds, keep_recent=keep_recent, max_chars=max_chars)

    last_prompt = ""
    for r in reversed(rounds):
        if isinstance(r, dict) and str(r.get("prompt") or "").strip():
            last_prompt = str(r["prompt"]).strip()
            break

    parts = [
        "## 用户目标",
        (goal or "").strip() or "（空）",
        "",
        "## 用户提供的背景/已知信息",
        (context or "").strip() or "（无）",
        "",
        "## 对话历史（早期轮次已压成一句话摘要，最近几轮完整）",
        history,
        "",
    ]
    if last_prompt:
        parts += [
            "## 你上一轮发给目标 AI 的提示词（请以此为底稿做最小必要修改）",
            last_prompt,
            "",
        ]
    parts += [
        "## 上一轮评判结论（用来说明缺口，不要照抄进 prompt）",
        _format_judgement(last_judgement),
        "",
    ]
    extra = (extra_instructions or "").strip()
    if extra:
        parts += ["## 额外要求（用户指定，必须遵守）", extra, ""]
    fb = _forbid_block(forbid_phrases)
    if fb:
        parts.append(fb.strip("\n"))
        parts.append("")
    parts += [
        "## 输出",
        "先诊断失败类型、再选策略，然后只输出 JSON（字段：prompt / reason / strategy / checklist）。",
    ]
    return "\n".join(parts)


def render_judge_prompt(goal: str, history: str) -> str:
    """给评判官的输入。"""
    return "\n".join(
        [
            "## 用户目标",
            (goal or "").strip() or "（空）",
            "",
            "## 多轮对话记录",
            history or "（暂无对话历史）",
            "",
            "## 请判定",
            "按系统要求输出 JSON（字段：achieved / confidence / missing / sufficient_info / next_hint）。",
        ]
    )


def render_summarize_prompt(goal: str, history: str) -> str:
    """给压缩器的输入。"""
    return "\n".join(
        [
            "## 用户目标",
            (goal or "").strip() or "（空）",
            "",
            "## 多轮对话记录",
            history or "（暂无对话历史）",
            "",
            "## 输出",
            "按系统要求输出不超过 300 字的纯文本摘要。",
        ]
    )
