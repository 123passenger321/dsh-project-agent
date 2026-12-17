# Cowork 内部契约（实现前必读）

平台目标：用户给一个任务 → 自动拆成带权重的子任务 → DSH 侧与 Kimi 侧同时开工 →
按「子任务权重 × 模型能力权重」仲裁 → 把胜出内容与落选方独有内容融合成一份最大化结果。

## 目录职责（禁止越界写文件）

| 文件 | 负责人 | 内容 |
|---|---|---|
| lib/types.mjs | Lead | 共享类型、常量、小工具（只读，勿改） |
| lib/config.mjs | Lead | 配置加载、默认值合并、校验 |
| lib/engine.mjs | Lead | 编排流程 runCoWork()、事件流 |
| lib/weights.mjs | engine-core | 能力权重解析、归一化、解释 |
| lib/plan.mjs | engine-core | 任务拆分（启发式 + LLM）、校验、渲染 |
| lib/judge.mjs | engine-core | 两侧产出打分（LLM 评分 + 启发式兜底） |
| lib/fuse.mjs | engine-core | 子任务仲裁、补充嫁接、总稿融合 |
| lib/report.mjs | engine-core | 运行报告 Markdown |
| lib/http.mjs | lanes | 零依赖 fetch + 超时 + 重试 + SSE |
| lib/lanes/openai.mjs | lanes | OpenAI 兼容接口（DeepSeek / Moonshot 通用） |
| lib/lanes/mock.mjs | lanes | 离线演示/测试用假模型 |
| lib/lanes/command.mjs | lanes | 任意命令行作为一侧（接 DSH CLI / promptbridge） |
| lib/lanes/kimi-control.mjs | lanes | Kimi Work 本机控制：独立会话、turnId 匹配、正文提取 |
| lib/lanes/kimi-control-transport.mjs | lanes | 零依赖 loopback WebSocket / JSON-RPC；令牌不写日志 |
| lib/lanes/index.mjs | lanes | 车道注册、可用性探测、并发池 |
| cli.mjs / server.mjs / ui/ | surface | 命令行、本地网页、SSE |
| index.js | surface | DSH 插件入口（6 个 cowork_* 工具，会话 cwd 解析） |
| cordis.patch.yml | Lead | **两个专属模式的唯一真源**：preset-cowork（协同，基于 PTC）与 preset-cowork-create（创造，基于 cordis 预设），子插件都含 @local/cowork |
| install.mjs | mode-install | 安装 / 卸载 / 体检 profile（改 package.json + node_modules 链接，支持 dry-run） |
| scripts/check-preset.mjs | mode-install | 预设结构校验（迷你 YAML 解析 + 断言） |
| locale/* | surface | 插件元数据 |
| test/ | verify | node:test 测试与验收脚本 |

## 必须实现的签名

~~~js
// lib/weights.mjs
export function resolveCapability(config, side, kind)      // -> number 0..1
export function sideWeights(config, subtask)              // -> {dsh:number, kimi:number} 已归一化，和=1
export function explainWeights(config, subtask)           // -> {dsh:{cap,zh,weight,final}, kimi:{...}}

// lib/plan.mjs
export function planHeuristic(task, opts)                 // -> Plan（离线可用，稳定可测）
export async function planWithLLM(task, llm, opts)        // -> Plan（llm 为 null 时退回启发式）
export function parsePlanJSON(text, task)                // -> Plan|null（容错解析 ```json 包裹）
export function validatePlan(plan, opts)                 // -> Plan（补 id、夹取 weight、裁到 maxSubtasks）
export function renderPlanMarkdown(plan)                 // -> string

// lib/judge.mjs
export function scoreHeuristic(content, subtask)         // -> {score:number, reasons:string[]}
export function buildJudgePrompt(ctx)                    // -> {system, prompt}
export async function judgePair(ctx)                     // ctx={subtask,results,config,judgeLane} -> Judgment[]

// lib/fuse.mjs
export function splitChunks(text)                        // -> string[]（段落/列表项）
export function similarity(a, b)                         // -> 0..1（字符二元组 Jaccard）
export function mergeSubtask(ctx)                        // ctx={subtask,results,judgments,config} -> MergeResult
export async function assembleFinal(ctx)                 // ctx={task,plan,results,merges,config,synthLane}
                                                         // -> {finalMarkdown:string, provenance:object[]}

// lib/report.mjs
export function renderReport(run)                        // -> string（Markdown，含权重表/胜出方/耗时/token）

// lib/http.mjs
export function postJSON(url, body, opts)                // -> {status, headers, json, text}
export function withRetry(fn, opts)                      // -> 任意结果
export async function* parseSSE(stream)                 // 流式解析（可只做基础实现）

// lib/lanes/index.mjs
export function createLane(def, opts)                    // -> Lane
export function createLaneRegistry(config, opts)         // -> {get(side):Lane, lanes:Map, availability():Promise}
export async function runPool(items, limit, worker)      // 并发池，结果按输入顺序返回
~~~

## 关键约定

1. 零第三方依赖：只用 Node 内置（node:fs、node:path、node:crypto、全局 fetch）。不得新增 npm 包。
2. 离线优先：没有 API Key 时，--demo / --mock 必须跑通全流程并产出可读最终结果。
3. 中文优先：所有面向用户的文案用简体中文；代码注释用中文；变量名英文。
4. 纯函数优先：weights / plan / fuse / report 不读文件、不发请求，方便单测。
5. 错误不抛穿：单侧失败记为 SideResult{ok:false,error}，另一侧单独完成，结果标注「单侧产出」。
6. 事件回调：engine 通过 onEvent(event) 推送进度；模块内部不要 console.log。
7. 确定性：mock 车道与启发式路径必须可复现（uid 允许随机）。
8. 不要修改别人的文件；不要删除 lib/types.mjs 的已有导出。
