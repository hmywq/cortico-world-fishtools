/**
 * 识海的数据形状。只描述磁盘上存的东西，不依赖 Cortico，方便单独跑测试。
 *
 * 对齐《我给我的凌造了一个大脑》给出的五个定义：
 *   识海：每件事都是一个点        → Memory 是点，handle 是它的名字，模型可以互相指认
 *   原意识：每段记忆都连着最深处  → anchors 字段，任何一条都至少连着一颗锚
 *   心光：此刻她在注意什么        → AttentionEntry，一份会衰减的注意登记表
 *   心流：一个念头牵出下一个      → Link 链，由 shihai_flow 显式走
 *   遗忘：细节会淡、重要的沉更深  → gist 与 text 分离，depth 随使用上升
 *
 * 仍然守住的约束：text 写入后不可改；erase 写墓碑；忘掉不等于删掉。
 */

/** 记忆种类：亲历 / 来历 / 认识 / 知识 / 人物。 */
export type MemoryKind = 'qinli' | 'laili' | 'renshi' | 'zhishi' | 'renwu';

export const MEMORY_KINDS: readonly MemoryKind[] = ['qinli', 'laili', 'renshi', 'zhishi', 'renwu'];

export const KIND_LABEL: Readonly<Record<MemoryKind, string>> = {
  qinli: '亲历',
  laili: '来历',
  renshi: '认识',
  zhishi: '知识',
  renwu: '人物',
};

/**
 * 情绪名。视频里图例就是这几类，点按它也着色。
 * 强度（0..1）与名字分开：同一件事可以是「平静」的「强度 3」。
 */
export type Mood = '安心' | '开心' | '心动' | '好奇' | '委屈' | '平静' | '焦虑' | '生气' | '难过' | '累';

export const MOODS: readonly Mood[] = ['安心', '开心', '心动', '好奇', '委屈', '平静', '焦虑', '生气', '难过', '累'];

/** 一条记忆的可信状态。撤回的不参与召回。 */
export type Confidence = 'confirmed' | 'uncertain' | 'withdrawn';

export const CONFIDENCE_LABEL: Readonly<Record<Confidence, string>> = {
  confirmed: '可信',
  uncertain: '未确认',
  withdrawn: '已撤回',
};

/** 连线的依据。前三个是语义关系，后四个是元数据关系；情绪相似只作弱关联。 */
export type LinkBasis =
  | 'cause' | 'clue' | 'similar' | 'theme' | 'plight'
  | 'person' | 'place' | 'event' | 'day' | 'emotion';

export const LINK_BASIS: readonly LinkBasis[] = [
  'cause', 'clue', 'similar', 'theme', 'plight', 'person', 'place', 'event', 'day', 'emotion',
];

export const LINK_BASIS_LABEL: Readonly<Record<LinkBasis, string>> = {
  cause: '因果',
  clue: '线索',
  similar: '相似',
  theme: '主题相通',
  plight: '困境',
  person: '同一个人',
  place: '同一个地方或东西',
  event: '同一件事',
  day: '同一天',
  emotion: '情绪相连',
};

/** 各类连线的初始权重与可信度。语义关系更结实，元数据关系更弱。 */
export const LINK_STRENGTH: Readonly<Record<LinkBasis, { cred: number; weight: number }>> = {
  cause: { cred: 0.9, weight: 0.9 },
  clue: { cred: 0.8, weight: 0.75 },
  similar: { cred: 0.65, weight: 0.6 },
  theme: { cred: 0.7, weight: 0.65 },
  plight: { cred: 0.75, weight: 0.7 },
  person: { cred: 0.8, weight: 0.8 },
  place: { cred: 0.7, weight: 0.7 },
  event: { cred: 0.8, weight: 0.8 },
  day: { cred: 0.6, weight: 0.55 },
  emotion: { cred: 0.35, weight: 0.35 },
};

/** 意义层的一条追加记录：当时的感受不动，后来的理解另记一层。 */
export interface MeaningNote {
  ts: string;
  text: string;
}

/** 一段连线。cred 与 weight 分开保存：久不用只降 weight。 */
export interface Link {
  to: string;
  basis: LinkBasis;
  /** 关系可信度 0..1，不随时间衰减。 */
  cred: number;
  /** 唤起权重 0..1，随使用与时间变化。 */
  weight: number;
  ts: string;
}

/** 一条记忆与某颗锚的连接。「每段记忆都连着最深处的她」在这里落地。 */
export interface AnchorTie {
  /** 锚的名字，取自配置里的原意识那一行。 */
  anchor: string;
  /** 连接强度 0..1。被反复想起、带情绪的会往深处长。 */
  affinity: number;
}

export interface Memory {
  id: string;
  /** 三四个字符的短句柄，模型引用记忆时用它，比长 id 省 token。 */
  handle: string;
  kind: MemoryKind;
  /** 原始正文，写入后不可改。细节淡下去之后它仍在。 */
  text: string;
  /** 一句话摘要。遗忘时先淡的是细节，留下的是它。 */
  gist: string;
  /** 别名：用户日后可能怎么称呼这件事。只进检索，不进提示词。 */
  aliases: string[];
  /** 当时的感受，与「后来的想法」分开记。 */
  feeling?: string;
  /** 当时的想法：那会儿的判断、推理。写入即定。 */
  thought?: string;
  /** 我回忆起来：后来回忆时补上的细节，追加式。 */
  recollections: MeaningNote[];
  /** 年龄型时间，例如「24岁」「22--29岁」。有它时卡片显示它，时间戳仍用来算衰减。 */
  age?: string;
  /** 人生阶段，例如「大学」「工作之后」。卡片上作为一枚胶囊显示。 */
  stage?: string;
  /** 情绪名，取自 MOODS；强度另存 emotion。 */
  mood?: string;
  /** 事后补标的记录（`mood` op 落的，只有补过才有）：看得见是谁、什么时候补的。 */
  moodAfter?: { mood: string; by: string; reason?: string; ts: string };
  /** 涉及的人。人物类点是独立的点，这里只记名字。 */
  people: string[];
  /** 事情发生的时刻（ISO 8601），可以早于 created。 */
  ts: string;
  /** 写入来源：chat / search / operator / self。 */
  source: string;
  /** 出处（知识类必填）：链接或「来自摘要」。 */
  provenance?: string;
  confidence: Confidence;
  /** 情绪强度 0..1；带情绪的衰减更慢。 */
  emotion: number;
  /** 沉淀深度 0..1；越深越靠近原意识。会随使用上升。 */
  depth: number;
  /** 被沉淀过多少次（深度每提升一次记一笔）。 */
  consolidations: number;
  /** 连着的锚，至少一颗。 */
  anchors: AnchorTie[];
  /** 标记，例如「测试」；带测试标记的默认不召回。 */
  marks: string[];
  meaning: MeaningNote[];
  links: Link[];
  /** 被想起的次数。 */
  recalls: number;
  lastRecall?: string;
  /** 遗忘乘子 1 = 未遗忘；越小越难被想起，原文仍在。 */
  fade: number;
  /** 已删除的墓碑，重放日志时不再复活。 */
  deleted: boolean;
  created: string;
}

/** 心光：此刻在注意的一条。 */
export interface AttentionEntry {
  /** 被注意的记忆 id。 */
  id: string;
  /** 显著度 0..1，随时衰减、被触碰时抬升。 */
  salience: number;
  /** 进入注意的时刻。 */
  entered: string;
  /** 最后一次被触碰的时刻。 */
  touched: string;
  /** 怎么进来的：召回 / 写入 / 心流 / 追加意义。 */
  via: 'recall' | 'remember' | 'flow' | 'meaning';
}

/** 底色：原意识是一颗可点的节点，不只是提示词里的一行字。 */
export interface AnchorNode {
  /** 名字，取自配置里的原意识那一行。 */
  name: string;
  /** 底色说明，默认「我多<name>的经历留下来的感觉」。 */
  text: string;
}

/** 包内配置：对应 worlds.shihai。 */
export interface ShihaiSection {
  enabled: boolean;
  /** 每次召回最多几条。 */
  recallLimit: number;
  /** 召回正文字符预算。 */
  recallBudget: number;
  /** 半衰期（天）。 */
  halfLifeDays: number;
  /** 情绪对衰减的加权，0..100。 */
  emotionBoost: number;
  /** 原意识：几颗底色种子，一行一颗。 */
  anchors: string;
  /** 每多少轮对话提醒整理一次；0 = 关闭。 */
  consolidateEvery: number;
  /** 是否允许模型自行写入记忆。 */
  allowAutoWrite: boolean;
  /** 心光的容量：同时在注意几条。 */
  attentionCapacity: number;
  /** 心光显著度低于这个值（0..100）就离开注意。 */
  attentionFloor: number;
  /** 细节淡到这个衰减值（0..100）以下就只给摘要。 */
  detailFade: number;
  /** 想起一次是否算一次沉淀（重要的沉得更深）。 */
  consolidateOnRecall: boolean;
  /** 心流默认走几步。 */
  flowSteps: number;
  /** 注意力怎么衰减：time 按小时，turns 按对话轮次。 */
  attentionDecayMode: 'time' | 'turns';
  /** turns 模式下的半衰期（轮）。 */
  attentionHalfLifeTurns: number;
  /** 识海页顶部 tab 里，面板内没实现的几个各自的地址：「名字=地址」，一行一个。 */
  tabLinks: string;
  /** 外部点图页面的端口；0 = 不起。 */
  webPort: number;
  /** 点图网页监听地址。默认只听本机；改成 0.0.0.0 时鉴权会被强制上锁。 */
  webBind: string;
  /** 门口的锁：off 不校验 / local 本机免票（默认）/ always 一律要口令。 */
  webAuth: 'off' | 'local' | 'always';
  /** 一张会话票活多久（小时）。 */
  webSessionHours: number;
  /** 档案：一行一个，一人一档，各自一个目录、一把口令。空 = 只有 default 一档。 */
  profiles: string;
  /** 云端向量：OpenAI 兼容的 base（如 https://api.openai.com/v1）；空 = 不开。 */
  embedBase: string;
  /** 向量模型名，如 text-embedding-3-small。 */
  embedModel: string;
  /** 从部署 .env 读密钥用的变量名。 */
  embedKeyEnv: string;
  /** 余弦下限（0..100），低于它不算命中。 */
  embedThreshold: number;
  /** 单次召回最多补算几条向量，防止一次全量重算。 */
  embedMaxPerCall: number;
}

export const SHIHAI_DEFAULTS: ShihaiSection = {
  enabled: false,
  recallLimit: 3,
  recallBudget: 3000,
  halfLifeDays: 30,
  emotionBoost: 50,
  anchors: '活下去\n安心\n好奇',
  consolidateEvery: 20,
  allowAutoWrite: true,
  attentionCapacity: 5,
  attentionFloor: 15,
  detailFade: 55,
  consolidateOnRecall: true,
  flowSteps: 4,
  attentionDecayMode: 'time',
  attentionHalfLifeTurns: 8,
  tabLinks: '',
  webPort: 17688,
  webBind: '127.0.0.1',
  webAuth: 'local',
  webSessionHours: 24,
  profiles: '',
  embedBase: '',
  embedModel: '',
  embedKeyEnv: 'SHIHAI_EMBED_KEY',
  embedThreshold: 35,
  embedMaxPerCall: 32,
};
