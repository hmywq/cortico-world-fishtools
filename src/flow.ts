/**
 * flow.ts —— 心流「入口拓宽」纯函数模块（主循环八格第⑤格 · 心流）
 *
 * 背景：world.ts 里的 fish_note(action="flow") 只有一个窄入口——「from 一个 #句柄/id」。
 *       桌宠要的是：心流能从多个入口自己挑一个最该想的起点，而不是等模型先想好 from。
 *       本模块就是那个「挑入口 + 生成给模型的心流提示」的纯函数层。
 *
 * 边界：本文件不碰 world.ts、不注册工具、不读文件、不碰定时器/网络/事件循环。
 *       数据全部由调用方（主循环接线处）先 load 好，塞进 ctx 传进来。
 *
 * 四个候选入口（按优先级从高到低，理由见下）：
 *   ① 目标 gaps（ctx.goals）      ：目标簿里「我缺什么」，缺什么就顺什么想，牵引力最强；
 *   ② 学习缺口（ctx.notes）       ：学完却一次没用上的笔记（hits 为 0），缺口没闭环；
 *   ③ 召回命中（ctx.recallHits）  ：刚召回的关联记忆，顺着它往旁边牵；
 *   ④ 主动搭话素材（ctx.perceiveSummary）：最近的感知摘要，兜底的搭话料。
 *
 * 为什么这么排优先级：
 *   目标 gap 是「显式的、复盘反推出的、还没补上的缺口」，最该动脑、最不容易跑偏，所以最高；
 *   学习缺口也是缺口，但它可能只是「兴起」学的、不是当前刚需，所以次之；
 *   召回命中是「过去的事」，只有相关性、没有向前牵引力，排在缺口后面；
 *   感知摘要是「最近发生了什么」的压缩，最散、最像闲聊，价值最稀，所以垫底。
 */

/** 召回命中（fish_memory(action="recall") / fish_memory 的一条结果，已由调用方归一化）。 */
export interface RecallHit {
  /** 命中的识海/记忆指针（#句柄 或 fish:e_xxx），没有则空 */
  ref?: string;
  /** 一句话摘要 / 原话 */
  text: string;
  /** 相关度，缺省按 1 */
  score?: number;
}

/** 目标缺口（目标簿 Goal.gaps 里的一条）。 */
export interface FlowGoalGap {
  /** 种类：skill/info/tool/people/other */
  kind?: string;
  /** 缺什么（一句话） */
  text: string;
  /** 反推出来的时间（ISO），可选 */
  seenAt?: string;
}

/** 目标（目标簿 Goal 的窄化视图，本模块只用这几格）。 */
export interface FlowGoal {
  id: string;
  text: string;
  /** 状态：open/doing/done/dropped */
  status?: string;
  gaps?: FlowGoalGap[];
}

/** 学习笔记（笔记库 LearnNote 的窄化视图）。 */
export interface FlowNote {
  id: string;
  /** 类型：term/person/game/howto */
  kind?: string;
  /** 主题词（检索键） */
  term: string;
  /** 笔记内容 */
  text: string;
  /** 命中次数 */
  hits?: number;
  /** 从哪学的（缺口 gap 或「兴起」） */
  from?: string;
}

/** 感知摘要（fish_check(action="perceive") 存的一条）。 */
export interface FlowPerceiveSummary {
  id?: string;
  /** 1~2 句话摘要 */
  text: string;
  /** 回指指针 */
  refs?: string[];
  /** ISO 时间，可选 */
  createdAt?: string;
}

/** 心流入口上下文：各数据源已加载好的内容，本模块不读文件。 */
export interface FlowEntryContext {
  recallHits?: RecallHit[];
  goals?: FlowGoal[];
  notes?: FlowNote[];
  /** 感知摘要：可传数组、单条、或一句纯文本（调用方自己挑）。 */
  perceiveSummary?: FlowPerceiveSummary[] | FlowPerceiveSummary | string;
}

/** 入口种类，调试 / 测试用。 */
export type FlowEntryKind = 'goal-gap' | 'learn-gap' | 'recall' | 'perceive';

/** 挑出来的入口（内部结构，suggestFlowEntry 会把它压成一句话）。 */
interface PickedEntry {
  kind: FlowEntryKind;
  /** 一句话理由：为什么现在该进心流（不含收尾标点） */
  reason: string;
  /** 起点种子：一句话 / 一个词，给模型定位识海点用 */
  seed: string;
  /** 可选：已是 #句柄 或 id，可直接当 fish_note(action="flow") 的 from */
  fromRef?: string;
}

/** 去掉首尾空白，空值统一成 ''。 */
function norm(s: unknown): string {
  return String(s ?? '').trim();
}

/** 裁到 max 个字符，避免一句话里塞进整段正文。 */
function clip(s: string, max: number): string {
  const t = norm(s);
  if (t.length <= max) return t;
  return t.slice(0, max) + '…';
}

/** 数字安全取值（缺省 / 非数字 → 默认值）。 */
function numOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 数字升序（hits 少的排前面）；缺省/非数字按 fallback。 */
function numAsc(a: unknown, b: unknown, fallback: number): number {
  return numOr(a, fallback) - numOr(b, fallback);
}

/** 数字降序（score 高的排前面）；缺省/非数字按 fallback。 */
function numDesc(a: unknown, b: unknown, fallback: number): number {
  return numAsc(b, a, fallback);
}

/** 字符串降序比较（ISO 时间戳同格式下可直接比大小）。 */
function cmpDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

/** 目标状态的活动序：doing 最该想，open 次之，done/dropped 不参与。 */
function goalRank(status: unknown): number {
  const s = norm(status);
  if (s === 'doing') return 0;
  if (s === 'open') return 1;
  return 2;
}

/** 缺口种类 → 中文标签；不认识返回 ''。 */
function gapKindLabel(kind: unknown): string {
  const k = norm(kind);
  const label: Record<string, string> = {
    skill: '技能',
    info: '信息',
    tool: '工具',
    people: '人',
    other: '其它',
  };
  return label[k] ?? '';
}

/** 一条笔记的 from 是否指向「缺口」（为补缺口而学），而不是兴起。 */
function fromIsGap(from: unknown): boolean {
  const f = norm(from);
  if (!f) return false;
  return /缺口|gap|^g_/.test(f);
}

/** 把 perceiveSummary 归一化成数组（兼容 数组 / 单条 / 纯文本 三种传法）。 */
function toSummaries(v: FlowEntryContext['perceiveSummary']): FlowPerceiveSummary[] {
  if (!v) return [];
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? [{ text: t }] : [];
  }
  if (Array.isArray(v)) {
    return v.filter((s) => !!s && typeof s.text === 'string' && s.text.trim().length > 0);
  }
  const one = v;
  const t = norm(one.text);
  return t ? [one] : [];
}

/** 挑「目标 gaps」入口：只在 doing/open 的目标里找缺口，doing 优先、缺口取最新一条。 */
function pickGoalGap(goals: FlowGoal[] | undefined): PickedEntry | null {
  const list = (goals ?? []).filter((g) => !!g && typeof g.text === 'string' && g.text.trim().length > 0);
  const active = list.filter((g) => {
    const s = norm(g.status);
    return s !== 'done' && s !== 'dropped';
  });
  if (!active.length) return null;
  const sorted = active.slice().sort((a, b) => goalRank(a.status) - goalRank(b.status));
  for (const g of sorted) {
    const gaps = (g.gaps ?? []).filter((x) => !!x && typeof x.text === 'string' && x.text.trim().length > 0);
    if (!gaps.length) continue;
    // 取最新反推出的缺口（seenAt 降序）；没时间就保序取第一条。
    const gap = gaps.slice().sort((a, b) => cmpDesc(norm(a.seenAt), norm(b.seenAt)))[0];
    const kindTag = gapKindLabel(gap.kind);
    const gapText = clip(gap.text, 60);
    const reason = `目标「${clip(g.text, 40)}」还缺${kindTag ? kindTag + '·' : ''}「${gapText}」，这是最该顺着想的缺口`;
    return { kind: 'goal-gap', reason, seed: gap.text.trim() };
  }
  return null;
}

/** 挑「学习缺口」入口：hits 为 0（学了没用上）的笔记，优先「为补缺口而学」的。 */
function pickLearnGap(notes: FlowNote[] | undefined): PickedEntry | null {
  const list = (notes ?? []).filter((n) => !!n && typeof n.term === 'string' && n.term.trim().length > 0);
  if (!list.length) return null;
  const unused = list.filter((n) => numOr(n.hits, 0) <= 0);
  if (!unused.length) return null; // 笔记都在用，没有明显的学习缺口
  const sorted = unused.slice().sort((a, b) => {
    const ga = fromIsGap(a.from) ? 0 : 1;
    const gb = fromIsGap(b.from) ? 0 : 1;
    if (ga !== gb) return ga - gb;
    return numAsc(a.hits, b.hits, 0);
  });
  const n = sorted[0];
  const term = clip(n.term, 40);
  const fromTag = fromIsGap(n.from) ? '为补缺口' : '兴起';
  const reason = `笔记「${term}」是${fromTag}学的、还没用上（命中 0 次），这个学习缺口没闭环`;
  return { kind: 'learn-gap', reason, seed: n.term.trim() };
}

/** 挑「召回命中」入口：取分数最高的那一条。 */
function pickRecall(hits: RecallHit[] | undefined): PickedEntry | null {
  const list = (hits ?? []).filter((h) => !!h && typeof h.text === 'string' && h.text.trim().length > 0);
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => numDesc(a.score, b.score, 1));
  const best = sorted[0];
  const text = clip(best.text, 60);
  const ref = norm(best.ref);
  const reason = `刚召回的记忆「${text}」最相关，顺着它能往旁边牵`;
  return { kind: 'recall', reason, seed: best.text.trim(), fromRef: ref || undefined };
}

/** 挑「主动搭话素材」入口：取最新一条感知摘要。 */
function pickPerceive(summaries: FlowPerceiveSummary[]): PickedEntry | null {
  if (!summaries.length) return null;
  const sorted = summaries.slice().sort((a, b) => cmpDesc(norm(a.createdAt), norm(b.createdAt)));
  const best = sorted[0];
  const text = clip(best.text, 60);
  const reason = `最近的感知「${text}」是现成的搭话料，顺着它能接出新话`;
  return { kind: 'perceive', reason, seed: best.text.trim() };
}

/**
 * 从多个入口里挑最有价值的一个，返回一句「现在该进心流的理由 + 起点」。
 * 优先级（高→低）：目标 gaps > 学习缺口 > 召回命中 > 主动搭话素材。
 * 一个都没有 → 返回空串 ''（调用方据此跳过心流这一步）。
 */
export function suggestFlowEntry(ctx: FlowEntryContext = {}): string {
  const c = ctx ?? {};
  const entry =
    pickGoalGap(c.goals) ??
    pickLearnGap(c.notes) ??
    pickRecall(c.recallHits) ??
    pickPerceive(toSummaries(c.perceiveSummary));
  if (!entry) return '';
  const start = entry.fromRef ? entry.fromRef : entry.seed;
  return `现在该进心流：${entry.reason}；起点：${start}`;
}

/**
 * 把入口（suggestFlowEntry 的输出）转成给模型的心流提示语：
 *   现在干什么（定位起点 + 起心流）、接着干什么（顺链走、衰减自然停）、别跑偏（联想 ≠ 事实）。
 * 空入口 → 空串 ''。
 */
export function flowPrompt(entry: string): string {
  const e = norm(entry);
  if (!e) return '';
  return [
    '你现在要进「心流」——从下面这个入口出发，一个念头牵出下一个。',
    '',
    `【入口】${e}`,
    '',
    '现在干什么：',
    '1. 把入口句末「起点：」后面的东西拎出来当种子；它若已是识海的 #句柄 或 id，直接用。',
    '2. 若只是一句话/一个词，先用 fish_memory(action="recall") 或识海的 matchPoints 找到对应点，拿到它的 #句柄 或 id。',
    '3. 拿到起点后，调 fish_note(action="flow")（from = 那个 #句柄 或 id），开始走心流。',
    '',
    '接着干什么：',
    '4. 顺着心流链里牵出的念头往下想/往下说，最多走 4 步；链强度连乘衰减、低于阈值就自然停，别硬续。',
    '',
    '别跑偏：',
    '5. 心流是联想、不是事实：链上的东西可以顺着接，但别把「连在一起」说成「所以如此」。',
    '6. 走不通就停，不要为了凑步数编连线、编事实；没把握就明说「这是顺着想的，不是记下来的」。',
  ].join('\n');
}
