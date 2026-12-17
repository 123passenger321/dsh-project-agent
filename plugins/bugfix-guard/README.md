# dsh-bugfix-guard · 缺陷修复自查 + 反问闸门

给 DSH 加两条默认机制：
1. 用户说「修复bug / 修一下 / 报错 / 不生效」这类缺陷修复指令时，默认先自查再动手；
2. 自查后发现信息不足时，先反问（最多 3 问、每题带推荐默认），不猜着改。

## 做什么

1. 常驻系统提示段（order 42）：触发条件 + 五步流程（定位→复现→修复→自验→报告）+ 反问闸门。
2. 观察真实用户消息并分类，命中时记账到 ~/.dsh/bugfix-guard/events.jsonl（不打断会话）。
3. 斜杠命令 /selfcheck：任何时候立即做一次缺陷自查。
4. 斜杠命令 /clarify：信息不足时发起一轮反问（ask_user_question）。
5. 工具 bugfix_guard_status：查看插件状态、是否命中、是否需要反问。
6. 工具 bugfix_clarify_check：判断当前缺陷描述缺哪些要素，并给出反问清单。

## 判断规则

四要素：对象、现象、复现、期望。命中缺陷意图且（描述 <= 10 字 或 缺 >= 3 项）时 needsClarify=true。

## 安装

bundle 目录即本目录，用 DSH 插件管理或 github_install(target=<本目录>) 安装。

## 配置

enabled / includeInPrompt / language / logEvents，见 cordis.patch.yml。
