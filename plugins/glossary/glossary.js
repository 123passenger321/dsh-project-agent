/**
 * 术语词典（DSH 术语点击解释插件的唯一数据源）。
 *
 * 选词口径（用户 2026-12-13 定）：
 *   - 只收「晦涩、出现次数少」的词：项目专有名词、数据/结构细节、评测口径里的生僻项；
 *   - 已经反复出现、读者一看就懂的通用词（注意力、epoch、帧、softmax、LSTM…）不收；
 *   - 同一个词在页面里最多标注前两次（见 client.js MAX_OCCURRENCES_PER_TERM），之后不再打扰。
 *
 * 字段：
 *   id       稳定标识
 *   term     主写法（界面上可点击的那个词）
 *   aliases  其它写法（大小写、缩写、项目里的别名）
 *   category metric | model | data | tool | code | task
 *   en       英文全称（可选）
 *   zh       一句话解释（词典命中时先显示这句，模型解释随后补充）
 */

export const CATEGORY_LABEL = {
  metric: '指标',
  model: '模型',
  data: '数据',
  tool: '工具',
  code: '代码',
  task: '流程',
}

export const TERMS = [
  // ---- 指标 / 评测口径 ----
  {
    id: 'wer',
    term: 'WER',
    aliases: ['wer', '词错率'],
    category: 'metric',
    en: 'Word Error Rate',
    zh: '词错误率：编辑距离（替换+删除+插入）除以参考词数，越低越好；1.0 表示错误数等于参考长度。',
  },
  {
    id: 'cer',
    term: 'CER',
    aliases: ['cer', '字错率'],
    category: 'metric',
    en: 'Character Error Rate',
    zh: '字符错误率：按字符算编辑距离，中文手语里常比 WER 更稳。',
  },
  {
    id: 'corpus-wer',
    term: 'corpus_wer',
    aliases: ['语料级WER', '语料 WER'],
    category: 'metric',
    zh: '语料级 WER：把所有样本的编辑距离和参考长度分别累加后再相除，而不是逐句算完取平均；返回 0~1 小数。',
  },
  {
    id: 'macro-f1',
    term: 'macro-F1',
    aliases: ['macro', 'macro f1', '宏平均', '宏平均F1'],
    category: 'metric',
    zh: '宏平均 F1：先对每个类别单独算 F1，再取算术平均——每类权重相同，少数类表现差会明显拉低总分。',
  },
  {
    id: 'micro-f1',
    term: 'micro-F1',
    aliases: ['micro', '微平均', '微平均F1'],
    category: 'metric',
    zh: '微平均 F1：把所有类别的 TP/FP/FN 先累加再算 F1，样本多的类占主导（只看总命中率时用）。',
  },
  {
    id: 'balanced-accuracy',
    term: 'balanced accuracy',
    aliases: ['平衡准确率', 'balanced acc'],
    category: 'metric',
    zh: '平衡准确率：每类召回率取平均，不让样本多的类刷高总分。',
  },
  {
    id: 'oracle',
    term: 'oracle',
    aliases: ['上界解码', '参考解码'],
    category: 'metric',
    zh: '用真实标签当解码输入的「上限对照」：只衡量对齐/标签本身的错误，不是模型能力。',
  },
  {
    id: 'fold10',
    term: 'fold10',
    aliases: ['10-fold', '十折', '10 折'],
    category: 'task',
    zh: '十折交叉验证：把数据切 10 份轮流做验证，报 10 次结果看稳定性，避免单次切分的运气。',
  },
  {
    id: 'ablation',
    term: '消融',
    aliases: ['ablation', '消融实验'],
    category: 'task',
    zh: '只去掉/换掉一个变量再跑一次，用来确认这个改动到底有没有贡献。',
  },

  // ---- 模型 / 结构 ----
  {
    id: 'ctc',
    term: 'CTC',
    aliases: ['ctc', '连接时序分类'],
    category: 'model',
    en: 'Connectionist Temporal Classification',
    zh: '不需要帧级标注的序列损失/解码方式：先让网络对每帧输出词，再用 blank 和去重复合并成句子。',
  },
  {
    id: 'blank',
    term: 'blank',
    aliases: ['空白符', '空白类'],
    category: 'model',
    zh: 'CTC 里的「空」输出：表示这一帧没有新词，解码时丢掉；blank 占比过高说明模型不敢输出。',
  },
  {
    id: 'blank-penalty',
    term: 'blank_penalty',
    aliases: ['blank penalty', 'blank惩罚'],
    category: 'model',
    zh: '解码时给 blank 加惩罚，压低「什么都不说」的倾向，用来对付高 blank 塌缩。',
  },
  {
    id: 'greedy',
    term: '贪心解码',
    aliases: ['greedy decode', 'greedy'],
    category: 'model',
    zh: '每帧直接取概率最大的词再合并（argmax），最快但全局不一定最优。',
  },
  {
    id: 'beam',
    term: '束搜索',
    aliases: ['beam search', 'beam width'],
    category: 'model',
    zh: '同时保留 beam 条候选路径再择优，比贪心准但更慢；beam 宽度是保留的路径数。',
  },
  {
    id: 'gatedfusion',
    term: '门控融合',
    aliases: ['gatedfusion', 'gated fusion', 'gate'],
    category: 'model',
    zh: '两路特征按一个可学习的 0~1 权重加权合并：值越接近 1 越信 A 路，越接近 0 越信 B 路。',
  },
  {
    id: 'cnn3d',
    term: '3D CNN',
    aliases: ['3D卷积', '3D 卷积', 'C3D'],
    category: 'model',
    zh: '三维卷积网络：卷积核在「时间×空间」上同时滑动，直接吃视频体积，比逐帧 2D CNN 更能抓动作时序。',
  },
  {
    id: 'gcn',
    term: 'GCN',
    aliases: ['gcn', '图卷积'],
    category: 'model',
    zh: '图卷积网络：按人体骨骼的连接关系聚合关节特征，常用于骨架动作识别。',
  },
  {
    id: 'mano',
    term: 'MANO',
    aliases: ['mano'],
    category: 'model',
    zh: '手部三维参数化模型：用「姿态 + 形状」两组参数表示整只手，WiLoR 这类 3D 手部方法会输出 MANO 参数。',
  },
  {
    id: 'softmax',
    term: 'softmax',
    aliases: [],
    category: 'model',
    zh: '把一排分数变成加起来等于 1 的概率——CTC 输出头后面通常接它。',
  },
  {
    id: 'layernorm',
    term: 'LayerNorm',
    aliases: ['layernorm', '层归一化'],
    category: 'model',
    zh: '层归一化：对每个样本的隐层特征做标准化，稳定训练；论文 1 指出它加在浅层 CNN 上作用有限。',
  },
  {
    id: 'imagenet',
    term: 'ImageNet',
    aliases: ['imagenet'],
    category: 'data',
    zh: '千万级自然图像分类数据集，常被拿来做预训练权重来源；手语视频与它的域差很大，所以论文说要「全量微调」。',
  },

  // ---- 数据 / 特征 ----
  {
    id: 'clip-manifest',
    term: 'clip manifest',
    aliases: ['clip-manifest', '片段清单'],
    category: 'data',
    zh: '片段清单：一份列清所有视频片段（路径、词条、切分、时长/帧数等）的索引文件；训练和评估都按它对数据与标签，两篇论文「clip manifest 不一致」就是两份清单的切分口径不同。',
  },
  {
    id: 'landmark',
    term: 'landmark',
    aliases: ['landmarks', '关键点', 'keypoint', 'keypoints'],
    category: 'data',
    zh: '关键点：手/脸/身体上的固定坐标点，如手部 21 点；「landmark 特征」就是这些点的坐标序列。',
  },
  {
    id: 'kp21',
    term: 'kp21',
    aliases: ['21 关键点', '21个关键点'],
    category: 'data',
    zh: '单手 21 个手部关键点：手腕 1 个 + 每指 4 个，MediaPipe/WiLoR 都按这个拓扑输出。',
  },
  {
    id: 'bbox',
    term: 'bbox',
    aliases: ['bounding box', '边界框', '检测框'],
    category: 'data',
    zh: '边界框：检测器给出的手在画面里的矩形位置（可带置信度），用来裁剪或补位置信息。',
  },
  {
    id: 'npy',
    term: 'npy',
    aliases: ['.npy'],
    category: 'data',
    zh: 'NumPy 的单个数组文件，项目里一般存一条样本的关键点序列。',
  },
  {
    id: 'npz',
    term: 'npz',
    aliases: ['.npz'],
    category: 'data',
    zh: 'NumPy 的压缩归档，一个文件里装多个数组（如 features + 长度 + 标签）。',
  },
  {
    id: 'gloss',
    term: 'gloss',
    aliases: ['手语词条', '词条'],
    category: 'data',
    zh: '手语词条：一个手语动作对应的词（中文/英文），是解码输出的最小单位。',
  },
  {
    id: 'vocab',
    term: 'vocab',
    aliases: ['词表', 'vocabulary'],
    category: 'data',
    zh: '词表：模型输出头的所有候选词，类别数 = 词表大小（+blank 等特殊项）。',
  },
  {
    id: 'labels-json',
    term: 'labels.json',
    aliases: [],
    category: 'data',
    zh: '标签文件：每条视频/缓存对应的词条 id 与切分信息，训练时按它取监督信号。',
  },
  {
    id: 'unk',
    term: 'UNK',
    aliases: ['<unk>'],
    category: 'data',
    zh: '未知词占位符：词表里表示「不认识的词」的类，模型会把它当垃圾桶，通常要排除或单测其影响。',
  },

  // ---- 数据集 / 工具 ----
  {
    id: 'csl',
    term: 'CSL',
    aliases: ['csl'],
    category: 'data',
    en: 'Chinese Sign Language',
    zh: '中国手语数据集（本项目含连续句与孤立词两套来源）。',
  },
  {
    id: 'ce-csl',
    term: 'CE-CSL',
    aliases: [],
    category: 'data',
    zh: '本项目最早的连续句手语数据源，词表 3863 类。',
  },
  {
    id: 'nationalcsl',
    term: 'NationalCSL-DP',
    aliases: ['NationalCSL'],
    category: 'data',
    zh: '另一套中文手语数据集（含孤立词），用来做混合训练与补充类别。',
  },
  {
    id: 'csl-video',
    term: 'csl_video',
    aliases: [],
    category: 'data',
    zh: '训练平台里新增的连续句数据源：csl_video 目录下的 avi 视频，按字符级词表训练。',
  },
  {
    id: 'mediapipe',
    term: 'MediaPipe',
    aliases: ['mediapipe'],
    category: 'tool',
    zh: 'Google 的手/姿态关键点检测框架：从视频里抽 2D 手部关键点，快但在遮挡时会丢点。',
  },
  {
    id: 'wilor',
    term: 'WiLoR',
    aliases: ['wilor'],
    category: 'model',
    zh: '从单张图回归 3D 手部姿态的模型：能补 3D 手型与朝向，比 2D 慢很多。',
  },
  {
    id: 'yolo',
    term: 'YOLO',
    aliases: ['yolo'],
    category: 'tool',
    zh: '实时目标检测模型，项目里用来先把手框出来（detector 的 bbox 就来自它）。',
  },
  {
    id: 'detector',
    term: 'detector',
    aliases: ['检测器'],
    category: 'model',
    zh: '检测器：只负责「手在哪」，不负责「手在说什么」。',
  },
  {
    id: 'resnet18',
    term: 'ResNet-18',
    aliases: ['ResNet18', 'resnet18'],
    category: 'model',
    zh: '18 层残差卷积网络：常当图像/帧级视觉骨干，论文 1 的逐帧分支就是「ResNet-18 + 时序编码」。',
  },

  // ---- 代码 / 文件 ----
  {
    id: 'load-state-dict',
    term: 'load_state_dict',
    aliases: ['strict=False', 'strict=false'],
    category: 'code',
    zh: 'PyTorch 载入权重的接口；strict=False 会跳过不匹配的层而不报错，静默跳过会导致输出退化。',
  },
  {
    id: 'missing-unexpected',
    term: 'missing/unexpected keys',
    aliases: ['missing keys', 'unexpected keys'],
    category: 'code',
    zh: '载入权重时报告的两类不匹配：missing=模型里有但权重里没有（没被加载），unexpected=权重里有但模型不认识。',
  },
  {
    id: 'exclude-unk2',
    term: 'exclude_unk2.py',
    aliases: ['exclude_unk2'],
    category: 'code',
    zh: '项目里「把 UNK 类从输出里排除后重测」的对比脚本，用来验证 UNK 是否在拖低指标。',
  },
  {
    id: 'state-dict',
    term: 'state_dict',
    aliases: ['权重字典'],
    category: 'code',
    zh: 'PyTorch 模型参数的字典（层名 → 张量），保存/加载 checkpoint 时用它。',
  },
  {
    id: 'checkpoint',
    term: 'checkpoint',
    aliases: ['ckpt', '检查点'],
    category: 'code',
    zh: '训练中途保存下来的模型状态（参数 + 优化器 + 轮次），用于续训或选最优。',
  },
  {
    id: 'weighted-sampler',
    term: 'WeightedRandomSampler',
    aliases: ['加权采样'],
    category: 'code',
    zh: 'PyTorch 的按权重有放回采样器：给样本少的类更大抽样概率，用来缓解类别不平衡。',
  },
  {
    id: 'weighted-decode',
    term: '加权解码',
    aliases: ['weighted decode', 'weighted decoding'],
    category: 'model',
    zh: '解码时按类别先验/词频给候选词乘权重（通常压低高频类），减少模型老猜常见词的偏置。',
  },
  {
    id: 'scheduler',
    term: 'ReduceLROnPlateau',
    aliases: ['plateau 调度'],
    category: 'code',
    zh: 'PyTorch 学习率调度器：验证指标连续若干轮不改善就把学习率乘一个系数（如 0.5）继续训。',
  },

  // ---- 流程 ----
  {
    id: 'run',
    term: 'run',
    aliases: ['一次运行', '运行记录'],
    category: 'task',
    zh: '训练平台里的一次训练记录：配置、逐轮指标、日志、权重都挂在同一个 run id 下。',
  },
  {
    id: 'cowork',
    term: 'cowork',
    aliases: ['双模型协作'],
    category: 'tool',
    zh: '本项目让 Kimi 与 DSH 双模型分工、互相审查的协作流程，结论以两侧都参与为准。',
  },
]
