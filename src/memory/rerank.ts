/**
 * rerank.ts —— 回想召回的重排层
 *
 * 为什么要有这一层（2026-10-28 实测依据，见 `团队产出/18-回想质量实测报告_20261028.md`）：
 *  1. `search.ts` 的种子分是 `0.35 * lex + bonus`，配上 `minScore=0.30` 等价于
 *     「只放行近乎原句的条目」→ 30 条真实消息里该想起的 10 条只抓到 5 条。
 *  2. 漏掉的那 5 条，正确条目 **10/10 都在候选池里**，只是被「这条消息自己」
 *     （cov=1.00，随后被回声闸丢掉）挤到第 2~5 名。
 *  所以正确做法不是调绝对阈值，而是换顺序：
 *    多路召回 → 剔掉回声 → 按「覆盖了消息里多少信息量」重排 → 再交给四道闸。
 *
 * 覆盖度定义：cov = Σ idf(共享 bigram) / Σ idf(消息的全部 bigram)，idf = log(1 + N/df)。
 * 网格实测（30 条真实消息、A∩B 人工共识）：covMin=0.25、cap=2 时
 *   抓到 9/10（原 5/10）· 注入 15/30（原 11/30）· pick 精度 48%（原 55%）。
 */

import type { Entry } from './store.ts';
import { inWindow, type TimeWindow } from './timequery.ts';
import { buildSearchIndex, currentSearchIndex, lexicalRevision, isNoteEntry, notesWanted, search, stableKey, type Hit, type SearchIndex } from './search.ts';
import { bigrams, normForEcho, sharedBigrams } from './gate.ts';
import { isMetaTalk } from './metatalk.ts';

const dfCache = new WeakMap<Entry[], {revision:string;value:Map<string, number>}>();

/** bigram → 文档频次（按 entries 数组缓存，数组同一实例只算一次） */
export function dfTable(entries: Entry[]): Map<string, number> {
  const hit = dfCache.get(entries);
  const available=entries.filter(e=>!e.invalid&&!e.hidden),revision=lexicalRevision(available);
  if (hit?.revision===revision) return hit.value;
  const df = new Map<string, number>();
  for (const e of available) for (const g of bigrams(String(e.text || '').slice(0, 200))) df.set(g, (df.get(g) || 0) + 1);
  dfCache.set(entries, {revision,value:df});
  return df;
}

/**
 * 🚀 2026-10-30（B-2 性能残余）：bigram → **倒排表**（postings），按 entries 数组缓存。
 *
 * 为什么要有它：字面召回通道原来是「每个探测词整库 `for (const e of entries) if (t.includes(p))`」，
 * 单趟 rerank 就是 O(n × 探针数)，5844 条时长句 p95 顶到 315ms、撞 300ms 预算。
 * 现在改成**倒排求交**：任何含探测词 p 的条目**必然**含 p 的某一个 bigram，
 * 取 p 里 postings 最短的那个 bigram 当候选集，再对候选集做 `includes(p)` 精确校验
 * —— 结果与整库扫**逐条等价**（不会漏），但候选集通常只有几十条。
 *
 * 成本：建表 O(n × 大字数)，只在 entries 数组实例第一次用时建（和 dfTable 同一条缓存策略）。
 */
const literalIdxCache = new WeakMap<Entry[], {revision:string;refs:Entry[];value:Map<string, Entry[]>}>();

export function literalPostings(entries: Entry[]): Map<string, Entry[]> {
  const hit = literalIdxCache.get(entries);
  const revision=lexicalRevision(entries.filter(e=>!e.invalid&&!e.hidden));
  if (hit?.revision===revision && hit.refs.length===entries.length && hit.refs.every((e,i)=>e===entries[i])) return hit.value;
  const idx = new Map<string, Entry[]>();
  for (const e of entries) {
    if (!e || e.invalid || e.hidden) continue;
    const t = String(e.text || '');
    if (!t) continue;
    const seen = new Set<string>();
    for (const g of bigrams(t.slice(0, 200))) {
      if (seen.has(g)) continue;
      seen.add(g);
      const arr = idx.get(g);
      if (arr) arr.push(e);
      else idx.set(g, [e]);
    }
  }
  literalIdxCache.set(entries, {revision,refs:entries.slice(),value:idx});
  return idx;
}

export type PoolOpts = {
  /** 主查询召回条数（默认 12） */
  poolTopK?: number;
  /** 每个稀有词再召几条（默认 5） */
  rareTopK?: number;
  /** 稀有词上限 df（默认 8） */
  rareMaxDf?: number;
  /** 是否剔除「消息自己」（默认 true） */
  stripEcho?: boolean;
  /** 覆盖度门槛（默认 0.25） */
  covMin?: number;
  /**
   * 覆盖度的用法：
   *  · 'filter'（默认，旧行为）—— cov < covMin 直接丢；
   *  · 'rank' —— 只当排序信号，不丢人（下游闸门自己决定要不要）。
   * 为什么要有 'rank'：实测（68 题 fixture）covMin 0.25 时召回出池只剩 2.5 条，
   * 覆盖度不高的真命中（B 报告里的 P@2 22.2% 那批）在进闸门之前就被筛掉了。
   */
  covMode?: 'filter' | 'rank';
  /**
   * 把 cov 融回 `final` 的权重（0 = 不融，默认；1 = final 完全等于 cov）。
   * 为什么：coverageRank 只重排不重写 final，候选的 final 仍是 `0.35*lex*…` 的原始分
   * （实测真命中 0.03~0.11），下游 autoMinScore 0.25 的地板会把它们全部压掉。
   * cov 是「覆盖了这句消息多少信息量」的归一化分，比原始 BM25 分更适合当注入置信度。
   */
  covScore?: number;
  /** 召回池深池下限：cap 至少放到这么多条，好让下游闸门有东西可挑（默认不启用） */
  gatePool?: number;
  /**
   * 原话直查（整句包含查询 → 置顶 final 0.99）是否生效，默认是。
   * 自动注入那条路上它没意义：她刚说的话必然整句命中自己，置顶之后又被回声闸丢掉，
   * 白占 cap 名额。手动检索（fish_memory）必须留着，否则「她查不到自己说过的话」的老毛病回来了。
   */
  exactLookup?: boolean;
  /**
   * 近重复折叠阈值（bigram Jaccard，0=关，默认关；建议 0.8）。
   * 实测：私聊里同一件事常连着说好几遍（「我闺女…」系列 8 条），它们互相挤占 cap，
   * 真命中被压到 #5~#6。折叠后同一段废话只占一个名额。
   */
  dedupe?: number;
  /** 最终留几条（默认 2） */
  cap?: number;
  /** 现成索引，省一次建索引 */
  index?: SearchIndex;
  /** 额外查询（例如剥掉时间/疑问虚词后的「核心查询」），一起召回后合并 */
  queries?: string[];
  /** 时间窗（问「昨天」就只给昨天的）；窗里一条都没有时自动退回不筛 */
  within?: TimeWindow | null;
  /** 展示前纠正（notes 惩罚 / 时间锚 / 元对话 / 平局稳定键）；默认开 */
  correct?: CorrectionOpts;
  /**
   * 别名直达（2026-10-30 Lead）：`记忆钩子目录.md` 里她亲手写的别名命中的条目 id。
   * 传了就把这些条目**排在最前面**（她承认的指代关系 > 任何统计信号）；不传则完全无影响。
   */
  pinIds?: string[];
  /** 是否让 notes 进候选池（默认按 query 判：问笔记才放，其余排除） */
  includeNotes?: boolean;
  /**
   * 传了就 `final = (1-wVec)·norm(bm25) + wVec·cosine`；**不传就完全等价于纯 BM25**
   */
  queryVec?: Float32Array | null;
  /**
   * 🔧 2026-10-30（Lead 批准）：自适应 covMin。
   *  · 长句分档：query >32 字 → 0.08，>16 字 → 0.12（只降不升，且不低于 base）
   *  · 第一次 0 命中 → 用 covMin/2 重试一次，再 0 才算"没对上"
   * 关掉：`adaptiveCov: false`（回到"一个门槛到底"的老行为）。
   */
  adaptiveCov?: boolean;
  /** 调试/复盘日志出口（世界侧建议传 `(m) => host.log.debug(m)`）；不传则静默 */
  log?: (msg: string) => void;
};

/** covMin 降档/重试的一次记录（给日志和复盘用，也放进结果里） */
export type CovTrace = { from: number; to: number; reason: 'long-query' | 'retry-half'; queryLen: number };

export type RerankResult = {
  hits: Hit[];
  poolSize: number;
  echoStripped: number;
  covDropped: number;
  /** 本次实际用的起始门槛（降档后） */
  covMin: number;
  /** 降档/重试轨迹（没有就是空数组） */
  covTrace: CovTrace[];
};

/**
 * 长句分档：长句 bigram 多、分母大，cov 系统性偏低 —— 用同一个 0.25 会整批挡掉。
 * 只降不升：`base` 比档位更松时以 base 为准（调用方显式设小值时不被抬高）。
 */
export function tieredCovMin(query: string, base = 0.25): { covMin: number; trace?: CovTrace } {
  const len = [...String(query ?? '')].length;
  const tier = len > 32 ? 0.08 : len > 16 ? 0.12 : 0;
  if (!tier || tier >= base) return { covMin: base };
  return { covMin: tier, trace: { from: base, to: tier, reason: 'long-query', queryLen: len } };
}

// ─────────────────────────────────────────────────────────────────────────────
// 展示前纠正下沉到检索层（2026-10-30）
//
// 原来这四条只在 `world.ts` 的展示前纠正里做 → 只有 recall() 之后的展示层吃得到。
// 工具路（fish_memory）/ 自动回想 / 注入 / 任何直接调 `search()` 的通道全都绕过它。
// 现在放在这里，`recallReranked()` 默认就走一遍；world.ts 那份可以留着当双保险
// （有 `corr` 标记，重复调用不会二次惩罚）。
//
// 四条：
//   ① notes 惩罚：`region==='note'`（或 id 以 note_ 开头）×0.8；与 query 实词重叠 <3 字 → ×0.35 并滤掉
//   ② 时间锚：「X 月 X 号/日」「昨天/今天/前天」→ 目标日期 ±1 天内 ×1.25
//   ③ 元对话：`isMetaTalk()`（metatalk.ts 纯函数）×0.35，低于地板直接滤掉
//   ④ **平局稳定键**：分数相同时用 `t + id` 的稳定 hash 排序，**`lastHitAt` 一律不参与**
//      —— 这是 R1「同一 query 连问答案会变」的根因（每次召回都写 hits 台账 → 自己改自己）
// ─────────────────────────────────────────────────────────────────────────────

/** 纠正系数（与 world.ts 现有口径一致；要改先两边一起改）。 */
export const CORRECTION = {
  note: 0.8,
  noteNoShow: 0.35,
  meta: 0.35,
  anchor: 1.25,
  metaFloor: 0.35,
} as const;

export type CorrectionOpts = {
  /** 总开关（默认开） */
  enabled?: boolean;
  notePenalty?: number;
  noteNoShowPenalty?: number;
  metaPenalty?: number;
  anchorBoost?: number;
  /** 元对话分数地板：低于它整条滤掉 */
  metaFloor?: number;
  /** 判时间锚用的「现在」（测试注入） */
  now?: number;
};

/** 虚词表（算"实词重叠"时要先剔掉，否则「的/了/吗」也能凑够 3 字）。 */
const STOPWORD_RE = /^[的了过吗呢啊吧嘛哦嗯是我你他她它这那和就都也与及或但而而且很太更还又再在有一不没要会能可就着把被让给对从向于为了]+$/;

/**
 * 长问句「实词骨架」（2026-10-30 Lead 批的方案②）。
 *
 * 口径与 world.ts 的 `keywordQuery()` 一致（同一张停用词表、同样的"先长停用词再切"），
 * 只是放在 memory/ 里当纯函数用 —— 长问句的 bigram 分母里塞满「上次/那个/我们/来着」，
 * 用整句算 cov 会把"碰巧凑上这些常见 bigram 的长条目"顶上去，真答案（短句）反而吃亏。
 * 用骨架算分母，cov 才反映"命中了多少**实词**"。
 *
 * 短句（<8 字）不剥：本来就没什么可稀释的。
 */
const KEYWORD_STOP = new Set([
  '我', '你', '他', '她', '它', '我们', '他们', '你们', '自己', '咱们',
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '呗', '啦', '嘛',
  '是', '在', '有', '和', '跟', '给', '对', '就', '都', '也', '还', '要', '会', '能', '把', '被', '让',
  '说', '做', '想', '问', '告诉', '帮我', '请问', '一下', '一会', '这个', '那个', '这些', '那些', '这样', '那样',
  '什么', '怎么', '为什么', '哪', '哪个', '哪里', '哪次', '谁', '是不是', '有没有', '多少', '几号', '多久', '是否',
  '上次', '上回', '之前', '以前', '那次', '那天', '当时', '后来', '记得', '还记得', '说过', '问过', '提过', '答应',
  '时候', '现在', '今天', '昨天', '刚才', '事情', '东西', '问题', '感觉', '觉得', '应该', '可能', '真的', '有点',
  '简单', '直接', '具体', '主人',
]);
const LONG_STOP_WORDS = [...KEYWORD_STOP].filter((w) => w.length >= 2).sort((a, b) => b.length - a.length);

/** 实词骨架：长句才剥（<8 字原样返回），剥空了就退回原句。 */
export function skeletonOf(q: string): string {
  const s = String(q ?? '').trim();
  if (!s || [...s].length < 8) return s;
  const chunks = s.replace(/[\p{P}\p{S}]+/gu, ' ').split(/\s+/).filter(Boolean);
  const words: string[] = [];
  for (const c of chunks) {
    let rest = c;
    for (const w of LONG_STOP_WORDS) if (rest.includes(w)) rest = rest.split(w).join(' ');
    for (const piece of rest.split(/\s+/)) {
      const p = piece.trim();
      if (p.length < 2 || KEYWORD_STOP.has(p)) continue;
      words.push(p);
    }
  }
  const uniq = [...new Set(words)];
  return uniq.length ? uniq.join(' ') : s;
}

/** query 的实词集合：按标点/空白切 2 字以上的块 + 3 字汉字片段；剔纯虚词。 */
export function queryTerms(q: string): string[] {
  const s = String(q ?? '').trim();
  if (!s) return [];
  const parts = s
    .split(/[\s\p{P}\p{S}]+/u)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOPWORD_RE.test(w));
  const spans = [...s.matchAll(/[\p{Script=Han}]{3}/gu)].map((m) => m[0]).filter((w) => !STOPWORD_RE.test(w));
  return [...new Set([...parts, ...spans])].slice(0, 6);
}

/** 命中是不是 notes 层（她手写的本子 / handoffs 这类"总结"）。 */
export function isNoteHit(h: Hit): boolean {
  return String((h as Hit & { region?: string }).region || '') === 'note' || /^note_/.test(String((h as Hit & { id?: string }).id || ''));
}

/** notes 要跟 query **实词重叠 ≥3 字**才配留（1 个字就命中的时代过去了）。 */
export function noteOverlapOk(h: Hit, query: string): boolean {
  const t = String(h.text || '');
  const chars = queryTerms(query)
    .filter((w) => t.includes(w))
    .reduce((n, w) => n + w.length, 0);
  return chars >= 3;
}

/**
 * query 里的时间锚：「X 月 X 号/日」「昨天/今天/前天」→ 目标日期时间戳（调用方按 ±1 天用）。
 * 口径与 world.ts 的 `timeAnchorStamps()` 一致：写的日期在未来 → 按去年算。
 */
export function timeAnchorStamps(q: string, nowMs = Date.now()): number[] {
  const s = String(q ?? '');
  if (!s) return [];
  const out: number[] = [];
  const now = new Date(nowMs);
  const mk = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();
  for (const m of s.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*[号日]/g)) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    let ts = mk(now.getFullYear(), mo, d);
    if (ts > nowMs + 86400000) ts = mk(now.getFullYear() - 1, mo, d);
    out.push(ts);
  }
  if (/(昨天|昨儿|昨晚)/.test(s)) out.push(mk(now.getFullYear(), now.getMonth() + 1, now.getDate() - 1));
  if (/前天/.test(s)) out.push(mk(now.getFullYear(), now.getMonth() + 1, now.getDate() - 2));
  if (/(今天|今儿)/.test(s)) out.push(mk(now.getFullYear(), now.getMonth() + 1, now.getDate()));
  return out;
}

/**
 * 稳定平局键（🔴 R1 的核心）：只看**内容本身**（`t` + `id`），与命中历史无关。
 * 为什么不能用 `lastHitAt`：每次召回都会往 `entries.hits.jsonl` 追加一行、回写 `lastHitAt`，
 * 于是"下一次召回"的排序输入被上一次召回改掉了 —— 自己改自己，同一 query 连问答案就会变。
 * 实现放在 `search.ts`（search 自己的排序也要用），这里只是转出，**别再写第二份**。
 */
export { stableKey };

/** 排序：分数高在前；**同分用稳定键**（与命中历史无关，保证同一 query 连跑结果一致）。 */
export function sortHitsDeterministic(hits: Hit[]): Hit[] {
  return hits
    .map((h, i) => ({ h, i }))
    .sort((a, b) => {
      const d = (Number((b.h as Hit).final) || 0) - (Number((a.h as Hit).final) || 0);
      if (d !== 0) return d;
      const ka = stableKey(a.h);
      const kb = stableKey(b.h);
      if (ka !== kb) return ka < kb ? -1 : 1;
      return a.i - b.i; // 连键都一样（同 id 不可能）→ 退回输入顺序，仍然确定
    })
    .map((x) => x.h);
}

/**
 * 展示前纠正（可反复调用：命中过 `corr` 标记的直接原样返回，不会二次惩罚）。
 * @returns 过滤 + 重排后的新数组（**不改入参对象**）
 */
export function applyRecallCorrections(hits: Hit[], query: string, opts: CorrectionOpts = {}): Hit[] {
  if (opts.enabled === false || !hits.length) return hits;
  const noteP = opts.notePenalty ?? CORRECTION.note;
  const noteNoShowP = opts.noteNoShowPenalty ?? CORRECTION.noteNoShow;
  const metaP = opts.metaPenalty ?? CORRECTION.meta;
  const anchorP = opts.anchorBoost ?? CORRECTION.anchor;
  const metaFloor = opts.metaFloor ?? CORRECTION.metaFloor;
  const anchors = timeAnchorStamps(query, opts.now ?? Date.now());
  // 实词只算一次（原来是每个 note 命中都重算一遍 queryTerms）
  const terms = queryTerms(query);

  const out: Hit[] = [];
  for (const raw of hits) {
    const h = raw as Hit & { corr?: boolean; noteHit?: boolean; noteNoShow?: boolean; metaTalk?: boolean; anchorHit?: boolean };
    if (h.corr === true) {
      out.push(h);
      continue;
    }
    const copy = { ...h } as typeof h;
    let f = Number(copy.final) || 0;

    // ① notes
    if (isNoteHit(copy)) {
      copy.noteHit = true;
      const t = String(copy.text || '');
      const chars = terms.filter((w) => t.includes(w)).reduce((n, w) => n + w.length, 0);
      if (chars < 3) {
        copy.noteNoShow = true;
        f *= noteNoShowP;
      } else {
        f *= noteP;
      }
    }
    // ③ 元对话
    if (isMetaTalk(String(copy.text ?? ''), query)) {
      copy.metaTalk = true;
      f *= metaP;
    }
    // ② 时间锚
    if (anchors.length) {
      const t = Date.parse(String((copy as Hit & { t?: string }).t ?? ''));
      if (Number.isFinite(t) && anchors.some((d) => Math.abs(t - d) <= 86400000)) {
        copy.anchorHit = true;
        f *= anchorP;
      }
    }
    copy.final = f;
    copy.corr = true;
    // 滤掉：notes 实词不够 / 元对话掉到地板以下
    if (copy.noteNoShow) continue;
    if (copy.metaTalk && f < metaFloor) continue;
    out.push(copy);
  }
  return sortHitsDeterministic(out);
}

/** 聚合块 / 人物卡伪条目：整段拼接、可读性差，优先让真人原句上位 */
export function isBlobHit(h: Hit): boolean {
  const id = String((h as unknown as { id?: string }).id || '');
  const text = String(h.text || '');
  return /_(hour|card)_/.test(id) || /\d{4}-\d{2}-\d{2} \d{2}:\d{2}；/.test(text) || /^group:[^ ]+ @ /.test(text);
}

/**
 * 🚀 2026-10-30（B-2 性能残余）：检索索引按 entries 数组实例缓存。
 *
 * 为什么：`recallPoolOne()` 里原来是 `opts.index ?? buildSearchIndex(entries)` —— 调用方
 * 不传索引时（工具路、别处直接调 rerank），**每趟都重建一次 BM25 索引**（5.8k 条实测 ≈60ms），
 * 而 `buildSearchIndex` 是 entries 的纯函数，同一份数组实例没必要重算。
 * world.ts 自己按 mtime 缓存索引（会传进来），这里兜住"没传索引"的通道。
 */
/** 索引缓存：按 entries 数组实例（world 会自己按 mtime 缓存并传进来；这里只兜住不传索引的调用方） */
const indexCache = new WeakMap<Entry[], SearchIndex>();

export function defaultIndex(entries: Entry[]): SearchIndex {
  // `FISH_NOIDXCACHE=1` 只给对照实验用（复现"每次调用重建索引"的旧开销）
  if (process.env.FISH_NOIDXCACHE === '1') return buildSearchIndex(entries);
  const hit = indexCache.get(entries);
  const idx = currentSearchIndex(entries,hit);
  indexCache.set(entries, idx);
  return idx;
}

/** 多路召回：主查询 + 正文里最稀有的几个 bigram，不做分数预筛 */
export function recallPool(entries: Entry[], query: string, opts: PoolOpts = {}): Hit[] {
  const poolTopK = opts.poolTopK ?? 12;
  const rareTopK = opts.rareTopK ?? 5;
  const rareMaxDf = opts.rareMaxDf ?? 8;
  const index = opts.index ? currentSearchIndex(entries,opts.index) : defaultIndex(entries);
  const queries = [...new Set([query, ...(opts.queries ?? [])].map((q) => String(q ?? '').trim()).filter(Boolean))];
  if (queries.length === 0 || index.byId.size === 0) return [];
  const merged = new Map<string, Hit>();
  for (const q of queries) {
    for (const h of recallPoolOne(entries, q, index, { poolTopK, rareTopK, rareMaxDf, includeNotes: opts.includeNotes })) {
      const prev = merged.get(h.id);
      if (!prev || (h.lex ?? 0) > (prev.lex ?? 0)) merged.set(h.id, h);
    }
  }
  const all = [...merged.values()];
  if (!opts.within) return all;
  const kept = all.filter((h) => inWindow(h.t, opts.within));
  return kept.length > 0 ? kept : all;
}

/** 单查询召回（主路 + 稀有 bigram 路）。 */
function recallPoolOne(
  entries: Entry[],
  query: string,
  index: SearchIndex,
  opts: { poolTopK: number; rareTopK: number; rareMaxDf: number; includeNotes?: boolean },
): Hit[] {
  const { poolTopK, rareTopK, rareMaxDf } = opts;
  const df = dfTable(entries);
  // 2026-10-30（方案①）：notes 不进候选池（除非 query 明确在问笔记）
  const wantNotes = opts.includeNotes ?? notesWanted(query);
  let raw = search(entries, query, { index, topK: poolTopK, minScore: 0, includeNotes: wantNotes });

  /**
   * ⚠️ 2026-10-29 加（修「0.2.0 查得到、1.0 查不到」这个回归）：
   *
   * 实测根因：BM25 会**把短消息顶到前面**。查「博德之门」时：
   *   · `@2747832217`（纯 @ 号，**没有"博德之门"四个字**）得分 1.000，排第 1
   *   · `@我 博德之门有wiki网站嘛？`（**真含关键词**）得分 0.881，排**第 74 名**
   * 因为 BM25 的长度归一化（b=0.75）让短文本占便宜：同样命中 token，越短分越高。
   * 而 `poolTopK=12` 直接截断 → 真答案根本进不了候选池 → rerank 只能拿到一堆垃圾
   * → 覆盖度 cov 全是 0 → 最终空手。**加 poolTopK 也没用**（实测 12→400 全是 0 条）。
   *
   * 修法：**加一条字面召回通道** —— 直接扫全库，把**正文真的包含查询词**的条目捞进池子。
   * 不依赖 BM25 排名，也就不会被短消息挤掉。这条是"字面命中"，比 BM25 更可靠。
   */
  const literal: Hit[] = [];
  const qTrim = String(query || '').trim();
  if (qTrim.length >= 2) {
    // 太长就不做字面（那种通常是整句，靠 BM25 就够了）
    const probes = qTrim.length <= 12 ? [qTrim] : [];
    // 再补一个"最长的实词片段"：去掉虚词后的核心（比如"第 46 回合卡住" → "46 回合"）
    const core = qTrim.replace(/[\s\p{P}\p{S}]+/gu, '').replace(/^(你|我|他|她|它|是|的|了|过|吗|呢|啊|吧)+/, '');
    if (core && core !== qTrim && core.length >= 2 && core.length <= 12) probes.push(core);
    /**
     * 🚀 2026-10-30（B-2）：默认走倒排表求交；`FISH_LITERAL=scan` 可切回旧的整库扫（A/B 对照用）。
     * 两条路的结果逐条等价 —— 倒排只是先用最稀的 bigram 把候选缩下来。
     */
    const useScan = process.env.FISH_LITERAL === 'scan';
    const postings = useScan ? null : literalPostings(entries);
    for (const p of probes) {
      // 候选集：p 里 postings 最短的那个 bigram（任何命中 p 的条目一定在这个集合里）
      let cands: Entry[] | null = null;
      if (postings) {
        let best: Entry[] | null = null;
        for (const g of bigrams(p)) {
          const arr = postings.get(g);
          if (!arr || arr.length === 0) {
            best = null; // 这个 bigram 全库没有 → p 一定不存在，直接放弃这个探针
            break;
          }
          if (!best || arr.length < best.length) best = arr;
        }
        cands = best;
      }
      if (!useScan && (!cands || cands.length === 0)) continue;
      const source = cands ?? entries;
      for (const e of source) {
        if (!e || e.invalid || e.hidden) continue;
        if (!wantNotes && isNoteEntry(e)) continue; // 方案①：notes 不参与排名竞争
        const t = String(e.text || '');
        if (!t.includes(p)) continue;
        // 借 search 的节点权重/抑制逻辑，构造一个 Hit（分数给个固定中等值，交给 cov 重排去排）
        const cand = index.byId.get(e.id) as Entry | undefined;
        if (!cand) continue;
        literal.push({
          id: e.id,
          text: t,
          region: String(e.region || ''),
          level: String(e.level || 'normal'),
          weight: Number(e.weight ?? 1),
          hits: Number(e.hits ?? 0),
          t: String(e.t || ''),
          gua: 0,
          src: e.src,
          lex: 0.85, // 字面命中给个稳定偏高的 lex，避免被短消息压住
          seed: 0.85,
          nodeW: 1,
          guaPenalty: 1,
          suppress: 1,
          regionBoost: 1,
          grounding: 1,
          spread: 1,
          final: 0.85,
        } as Hit);
      }
    }
  }

  const rare = [...new Set(bigrams(query))]
    .filter((g) => g.length === 2 && (df.get(g) || 0) > 0 && (df.get(g) || 0) <= rareMaxDf)
    .sort((a, b) => (df.get(a) || 0) - (df.get(b) || 0))
    .slice(0, 2);
  /**
   * 🚀 2026-10-30（B-2）：**字面通道已经够时，跳过稀有 bigram 的整库检索**。
   * 为什么能跳：稀有 bigram 通道的目的就是"把只提到那个生僻词的条目捞进来"，
   * 而字面通道（倒排求交）已经把**正文真的含查询词**的条目全捞到了 —— 两者高度重叠。
   * 单趟 `search()` 是 5464 条全候选扫描（≈40ms），每次 rerank 最多跑 3 次（主查询 + 2 个稀有词），
   * 砍掉后 2 次就省下大半。字面候选太少（<3 条）时才退回老路，保住召回。
   */
  const literalEnough = process.env.FISH_LITERAL === 'scan' ? false : literal.length >= 3;
  for (const g of literalEnough ? [] : rare) {
    try {
      raw = raw.concat(search(entries, g, { index, topK: rareTopK, minScore: 0, includeNotes: wantNotes }));
    } catch {
      /* 单词检索失败不影响主路 */
    }
  }
  // 字面通道并进来（去重时保留 lex 高的那个）
  raw = raw.concat(literal);
  const seen = new Set<string>();
  return raw
    .filter((h) => (seen.has(h.id) ? false : (seen.add(h.id), true)))
    .filter((h) => !isBlobHit(h));
}

/**
 * 剔掉「这条消息自己」：归一后相等/互相包含，或 bigram Jaccard ≥ 0.8
 *
 * `tail:true` 是**收尾**剔除（在三条置顶直查之后跑，见 recallReranked 末尾）用的更严口径：
 * 这时命中可能是"只是一句话里带上了这句 query"的真记忆 —— 最典型的是一条命题
 * `群里讨论“歪日忒仙人，老跟住念啥嘞”的出处…`（query 正好是其中那句引语），
 * 按包含关系剔掉就把 63 题里 Q10 唯一一条注入干掉了（W14 bench 实测：注入题数 2→1、空手率 96.8→98.4）。
 * 所以收尾档要求被包含的那句**占较长一方一半以上**（近似"整条就是这句话"）；
 * 进池档（pool）仍用宽松口径不动。
 */
export function stripEchoHits(hits: Hit[], query: string, opts: { tail?: boolean } = {}): Hit[] {
  const qn = normForEcho(query);
  const qg = bigrams(qn);
  return hits.filter((h) => {
    const tn = normForEcho(String(h.text || ''));
    if (!tn) return true;
    if (tn === qn) return false;
    if (qn.length >= 8 && (tn.includes(qn) || qn.includes(tn))) {
      if (!opts.tail) return false;
      // 收尾档：包含的那一方必须占较长一方的一半以上，才算"这条就是这句话"
      const shorter = Math.min(qn.length, tn.length);
      const longer = Math.max(qn.length, tn.length);
      if (shorter / longer >= 0.5) return false;
    }
    const tg = bigrams(tn);
    const sh = sharedBigrams(qg, tg);
    return sh / (qg.size + tg.size - sh || 1) < 0.8;
  });
}

/**
 * 按覆盖度重排；只留下 cov ≥ covMin 的
 *
 * W9 修的三处（26 号报告实测的「分母三重塌缩」）：
 *  ① 分母不再丢 df=0 的 bigram —— 原来 filter(g => df.get(g) > 0) 会剔掉「库里没出现过的 gram」，
 *     分母因此只剩一小截、cov 虚高；但「这词没人用过」本身就是信号，应该计入分母。
 *  ② idf 截上限 —— log(1 + N/df) 在 df=1 时能到 7.3（占分母 44%），一个生僻词就能撑起整个 coverage。
 *     截到 log(1+N)（df=1 的值）已够区分，再高就是噪声。
 *  ③ core 模式回退 —— coreQuery 会把句子剥成骨架（「诶 那 不 遗憾 自己不」），剥太狠时 cov 反而失真；
 *     当 core 版分母比裸 query 少一半以上，就回退只用裸 query。
 */

/**
 * 实词并集检索（2026-11-04 00:0x 主人定：换说法治不了就别再靠向量）。
 * 思路：把问句拆成实词片段（2 字），**任一**片段在条目里出现就算候选（OR，不是 AND），
 * 按"命中片段数"排，再看时间。字面主路空手时用它兜底，避免"换一张嘴就全空"。
 * 纯本地、零 token、零模型调用。
 */
const STOP = new Set(['什么', '怎么', '为什', '哪个', '哪些', '这个', '那个', '我们', '你们', '他们', '自己', '可以', '就是', '还是', '不是', '一个', '一下', '时候', '现在', '然后', '因为', '所以', '但是', '如果', '真的', '已经', '没有', '知道', '觉得', '应该', '还有', '这些', '那些', '这样', '那样', '东西', '事情', '问题', '你是', '我是', '我是', '有没', '不会', '不能']);

function contentGrams(q: string): string[] {
  const t = String(q || '').replace(/[^0-9A-Za-z一-鿿]/g, ' ');
  const out: string[] = [];
  for (const seg of t.split(/\s+/)) {
    if (!seg) continue;
    if (/^[0-9A-Za-z]+$/.test(seg)) { if (seg.length >= 2) out.push(seg.toLowerCase()); continue; }
    for (let i = 0; i + 2 <= seg.length; i++) {
      const g = seg.slice(i, i + 2);
      if (!STOP.has(g)) out.push(g);
    }
  }
  return [...new Set(out)];
}

export function wordUnionSearch(
  entries: Entry[],
  query: string,
  opts: { cap?: number; win?: { from?: number; to?: number } | null; minGrams?: number } = {}
): Hit[] {
  const cap = Math.max(1, Number(opts.cap) || 3);
  const grams = contentGrams(query);
  if (!grams.length) return [];
  const win = opts.win && (opts.win.from || opts.win.to) ? opts.win : null;
  const tsOf = (e: Entry): number => {
    const t = Date.parse(String(e.t || ''));
    return Number.isFinite(t) ? t : 0;
  };
  const scan = (list: Entry[]): Hit[] => {
    const scored: Array<{ e: Entry; n: number; last: number }> = [];
    for (const e of list) {
      if ((e as { invalid?: boolean }).invalid || (e as { hidden?: boolean }).hidden) continue;
      const text = String(e.text || '');
      if (!text) continue;
      let n = 0;
      for (const g of grams) if (text.includes(g)) n++;
      if (n === 0) continue;
      scored.push({ e, n, last: tsOf(e) });
    }
    const need = Math.max(1, Number(opts.minGrams) || (grams.length >= 4 ? 2 : 1));
    const kept = scored.filter((x) => x.n >= need);
    const pool = kept.length ? kept : scored;
    pool.sort((a, b) => b.n - a.n || b.last - a.last);
    return pool.slice(0, cap).map((x) => ({
      ...(x.e as unknown as Hit),
      lex: x.n / grams.length,
      seed: 0, nodeW: 1, guaPenalty: 1, suppress: 1, regionBoost: 1, grounding: 1, spread: 0,
      final: Math.min(0.6, 0.25 + 0.08 * x.n),
      wordUnion: true,
    } as Hit));
  };
  if (win) {
    const inWin = entries.filter((e) => {
      const t = tsOf(e);
      if (!t) return false;
      if (win.from && t < win.from) return false;
      if (win.to && t > win.to) return false;
      return true;
    });
    const r = scan(inWin);
    if (r.length) return r;
  }
  return scan(entries);
}

export function coverageRank(
  entries: Entry[],
  hits: Hit[],
  query: string,
  covMin = 0.25,
  extraQueries: string[] = [],
  opts: {
    idfCap?: number;
    coreFallback?: boolean;
    skeleton?: string;
    /** 'filter'（默认）按 covMin 丢人；'rank' 只排序不丢人 */
    covMode?: 'filter' | 'rank';
    /** >0 时把 cov 融回 final（0..1 权重） */
    covScore?: number;
  } = {}
): Hit[] {
  if (hits.length === 0) return [];
  const df = dfTable(entries);
  const N = entries.length;
  // ② idf 截上限
  const idfCap = opts.idfCap ?? Math.log(1 + N);
  const idfRaw = (g: string): number => Math.log(1 + N / Math.max(1, df.get(g) || 0));
  const idf = (g: string): number => Math.min(idfRaw(g), idfCap);
  const queries = [...new Set([query, ...extraQueries].map((q) => String(q ?? '').trim()).filter(Boolean))];
  // ① 不再按 df>0 过滤
  const grams = queries.map((q) => [...new Set(bigrams(q))]);
  if (grams.every((g) => g.length === 0)) return [];
  // ③ 预算每个查询的分母；core 版分母塌得比裸 query 一半还少时回退
  const denoms = grams.map((qg) => (qg.length === 0 ? 0 : qg.reduce((s, g) => s + idf(g), 0) || 1e-6));
  if (opts.coreFallback !== false && grams.length > 1 && denoms[1] > 0 && denoms[1] < denoms[0] * 0.5) {
    grams.length = 1;
    denoms.length = 1;
  }
  // ② 骨架：长问句用实词骨架算分母（Lead 批的方案②）；骨架为空就退回原句
  const skel = opts.skeleton ?? skeletonOf(query);
  const skelGrams = skel && skel !== query ? [...new Set(bigrams(skel))] : [];
  const useSkel = skelGrams.length > 0;
  const skelDen = useSkel ? skelGrams.reduce((s2, g) => s2 + idf(g), 0) || 1e-6 : 1e-6;
  // 实词表（给 termScore 用）：骨架里的词；骨架没剥出东西就用 queryTerms
  const termWords = useSkel ? [...new Set(String(skel).split(/\s+/).filter((w) => w.length >= 2))] : queryTerms(query);

  const scored = hits.map((h) => {
    const text = String(h.text || '');
    const hg = bigrams(text);
    let cov = 0;
    for (let qi = 0; qi < grams.length; qi++) {
      const qg = grams[qi];
      if (qg.length === 0) continue;
      const total = denoms[qi] || 1e-6;
      let c = 0;
      for (const g of qg) if (hg.has(g)) c += idf(g);
      cov = Math.max(cov, c / total);
    }
    // 长问句：cov 也按骨架算一遍，取两者较大（骨架版更能反映"命中实词"）
    if (useSkel) {
      let c = 0;
      for (const g of skelGrams) if (hg.has(g)) c += idf(g);
      cov = Math.max(cov, c / skelDen);
    }
    // 向量候选（recallPool 里 cosine topK 捞回来的）：字面 cov 天然接近 0，但语义命中是真命中
    // → 给 cov 地板，否则会被下面的 covMin 直接剔掉（Lead 2026-10-30，实测 18 条换说法全空就栽在这）。
    const vcos = (h as Hit & { vcos?: number }).vcos;
    if (typeof vcos === 'number') cov = Math.max(cov, 0.25);
    // ① 实词 idf 之和 / √长度：短句命中稀有实词就加分，长句堆虚词不加分
    //    ⚠ 2026-11-02 修：dfTable 只索引 bigram，原来 `df.get(w)` 对多字词恒 undefined → `||1`
    //    → 每个命中词都拿最大 idf，termScore 退化成「命中词数/√长度」。改用词内最稀有 bigram 的 df 近似词 df。
    const dfOfWord = (w: string): number => {
      if (!w || w.length <= 1) return 1;
      let m = Number.POSITIVE_INFINITY;
      for (const g of bigrams(w)) {
        const v = df.get(g);
        if (v !== undefined && v < m) m = v;
      }
      return Number.isFinite(m) ? m : 1;
    };
    let termIdf = 0;
    for (const w of termWords) if (w && text.includes(w)) termIdf += Math.log(1 + N / Math.max(1, dfOfWord(w)));
    const termScore = termIdf / Math.sqrt(Math.max(4, [...text].length));
    return { h, cov, termScore };
  });
  // 🆕 cov 作为**排序信号**（covMode='rank'）或**注入置信度**（covScore>0）时的收尾处理。
  //    · 默认两个都不开 → 逐字节等价旧行为（filter + 不改 final）。
  const covMode = opts.covMode === 'rank' ? 'rank' : 'filter';
  const covScoreW = Math.max(0, Math.min(1, Number(opts.covScore ?? 0)));
  const rawMax = scored.reduce((m, x) => Math.max(m, Number(x.h.final ?? 0)), 0) || 1;
  return scored
    .filter((x) => (covMode === 'rank' ? true : x.cov >= covMin))
    .map((x) => {
      (x.h as Hit & { cov?: number }).cov = Number(x.cov.toFixed(4));
      if (covScoreW > 0) {
        const rawRatio = Number(x.h.final ?? 0) / rawMax;
        (x.h as Hit).final = Number((covScoreW * x.cov + (1 - covScoreW) * rawRatio).toFixed(4));
      }
      return x;
    })
    .sort((a, b) => {
      const d = b.cov - a.cov;
      if (d !== 0) return d;
      // ① 2026-10-30（Lead 批）：cov 平局 → 「命中实词的 idf 之和 / √长度」，
      //    让"命中稀有实词的短句"赢过"命中一串常见虚词的长句"。
      const ts = b.termScore - a.termScore;
      if (ts !== 0) return ts;
      // 原来的绝对分排序只作 tiebreak（不再让"整句 bigram 覆盖度高"占主导）
      const dfv = (b.h.final ?? 0) - (a.h.final ?? 0);
      if (dfv !== 0) return dfv;
      // （R1）同分同 final → 稳定键，别让输入顺序/命中历史决定名次
      const ka = stableKey(a.h);
      const kb = stableKey(b.h);
      return ka === kb ? 0 : ka < kb ? -1 : 1;
    })
    .map((x) => x.h);
}

/** 近重复折叠：与前面某条 bigram Jaccard ≥ thr 的候选直接丢掉（同一段话只说一次） */
function dedupeNearDupes(hits: Hit[], thr: number): Hit[] {
  if (!(thr > 0) || thr >= 1) return hits;
  const out: Hit[] = [];
  const bags: Set<string>[] = [];
  for (const h of hits) {
    const b = bigrams(String(h.text || ''));
    if (!b.size) { out.push(h); continue; }
    let dup = false;
    for (const s of bags) {
      if (!s.size) continue;
      let inter = 0;
      for (const x of b) if (s.has(x)) inter += 1;
      const j = inter / (b.size + s.size - inter);
      if (j >= thr) { dup = true; break; }
    }
    if (dup) continue;
    bags.push(b);
    out.push(h);
  }
  return out;
}

/** 完整流程：多路召回 → 剔回声 → 覆盖度重排 → **展示前纠正（下沉后的四条）** → 截断到 cap */
export function recallReranked(entries: Entry[], query: string, opts: PoolOpts = {}): RerankResult {
  const pool = recallPool(entries, query, opts);
  // 2026-11-03（主人：原话查询被当回声整条丢掉 = 她永远查不到自己说过的话）
  // 只在**往上下文注入**那条路显式传 stripEcho:true 时才剔回声；检索本身必须能返回原话条目。
  const stripped = opts.stripEcho === true ? stripEchoHits(pool, query) : pool;
  const correctOpts = opts.correct ?? {};
  // 🆕 深池：注入端只留 cap 条，但**召回**该多给几条让下游闸门挑（gatePool）。
  //    实测：covMin 0.25 时 cap=2 让召回层直接只剩 2.5 条候选，闸门无从挑选。
  const cap = Math.max(Math.max(1, Number(opts.cap ?? 2)), Math.max(0, Number(opts.gatePool ?? 0)));
  const log = opts.log ?? ((m: string) => {
    // 默认静默；`FISH_DEBUG_COV=1` 时打到 console.debug，方便本机复盘（生产建议由 world 传 log）
    if (process.env.FISH_DEBUG_COV === '1') console.debug(m);
  });
  const baseCov = opts.covMin ?? 0.25;

  // ① 长句分档（2026-10-30 Lead 批准）：>32 字 0.08 / >16 字 0.12，只降不升
  const adaptive = opts.adaptiveCov !== false;
  const tiered = adaptive ? tieredCovMin(query, baseCov) : { covMin: baseCov as number, trace: undefined as CovTrace | undefined };
  const covTrace: CovTrace[] = [];
  if (tiered.trace) {
    covTrace.push(tiered.trace);
    log(`[鱼脑·召回] covMin 降档 ${tiered.trace.from}→${tiered.trace.to}（长句 ${tiered.trace.queryLen} 字）`);
  }
  const rankWith = (cm: number) =>
    coverageRank(entries, stripped, query, cm, opts.queries ?? [], {
      idfCap: opts.idfCap,
      coreFallback: opts.coreFallback,
      covMode: opts.covMode,
      covScore: opts.covScore,
    });

  let covMin = tiered.covMin;
  let corrected = applyRecallCorrections(rankWith(covMin), query, correctOpts);

  // ② 第一次 0 命中 → covMin/2 重试一次（再 0 才算没对上）
  //    注意：元对话/笔记被下面的纠正层挡掉的不会因为降门槛冒出来（元对话有独立地板）。
  if (!corrected.length && adaptive && covMin > 0.02) {
    const retryCov = Math.max(0.02, Number((covMin / 2).toFixed(4)));
    covTrace.push({ from: covMin, to: retryCov, reason: 'retry-half', queryLen: [...String(query ?? '')].length });
    log(`[鱼脑·召回] 0 命中，按 covMin/2 重试（${covMin}→${retryCov}）`);
    covMin = retryCov;
    corrected = applyRecallCorrections(rankWith(covMin), query, correctOpts);
  }

  // 最终排序结果（原本这里是「向量混合打分 ③」，2026-11-04 向量整条链路拆除后只保留字面排序）
  let final: Hit[] = opts.dedupe ? dedupeNearDupes(corrected, Number(opts.dedupe)) : corrected;

  // 🎯 2026-10-30 深夜（Lead）：**别名直达置顶**。
  // 她在 `记忆钩子目录.md` 里亲手写了「别人可能怎么问」，那些别名比任何统计信号都硬。
  // 命中就在最前面（排在本轮所有命中之前），因为这是"她自己承认的指代关系"，不是模型猜的。
  const pinIds = Array.isArray((opts as { pinIds?: string[] }).pinIds) ? (opts as { pinIds: string[] }).pinIds : [];
  if (pinIds.length > 0) {
    const byId = new Map(pool.map((h) => [String(h.id), h]));
    const pinned: Hit[] = [];
    for (const id of pinIds) {
      const h = byId.get(String(id)) ?? final.find((x) => String(x.id) === String(id));
      if (h) pinned.push(h as Hit);
      else {
        // 池子里没有（别名挂的条目被 covMin/notes 过滤挡掉了）→ 直接从 entries 里补出来
        const e = entries.find((x) => String(x.id) === String(id));
        if (e && !e.invalid && !e.hidden) {
          pinned.push({
            id: e.id,
            text: e.text,
            region: e.region,
            level: (e.level ?? 'normal') as Hit['level'],
            weight: e.weight,
            hits: e.hits,
            t: e.t,
            gua: (e as Entry & { gua?: number }).gua ?? 0,
            src: e.src,
            lex: 0,
            seed: 0,
            nodeW: 1,
            guaPenalty: 1,
            suppress: 1,
            regionBoost: 1,
            grounding: 1,
            spread: 0,
            final: 1,
          } as Hit);
        }
      }
    }
    if (pinned.length > 0) {
      const pinSet = new Set(pinned.map((h) => String(h.id)));
      final = [...pinned, ...final.filter((h) => !pinSet.has(String(h.id)))];
      log(`[鱼脑·召回] 别名直达 ${pinned.length} 条（钩子目录命中，置顶）`);
    }
  }


  /**
   * 原话直查（2026-11-03 主人定）：她的话一抓就该带出那一串。
   * 只要条目正文里**整句包含**查询（≥6 字），无条件排到最前，不受 cov 地板与排序影响。
   * 代价：一次全库字符串包含扫描（4 千条 ≈ 2ms），只在 query ≥6 字时跑。
   */
  let finalOut = final;
  try {
    const qn0 = normForEcho(query);
    if (qn0.length >= 6 && opts.exactLookup !== false) {
      const exact: Hit[] = [];
      for (const e of entries) {
        const t = normForEcho(String((e as { text?: string }).text || ''));
        if (!t || !t.includes(qn0)) continue;
        exact.push({
          ...(e as unknown as Hit),
          lex: 1, seed: 1, nodeW: 1, guaPenalty: 1, suppress: 1, regionBoost: 1, grounding: 1, spread: 0,
          final: 0.99,
        } as Hit);
        if (exact.length >= 3) break;
      }
      if (exact.length) {
        const ids = new Set(exact.map((h) => String(h.id)));
        finalOut = [...exact, ...final.filter((h) => !ids.has(String(h.id)))];
        log(`[鱼脑·召回] 原话直查命中 ${exact.length} 条（整句包含）→ 置顶`);
      }
    }
  } catch { /* 直查失败不影响主路 */ }

  /**
   * 短词直查（2026-11-04）：两个字/三个字的问法（「当狼」「女巫」「我的身份」）走不了打分路 ——
   * 字面路要求共享三字片段（literalEnough = literal.length >= 3），两字词凑不出就被地板砍掉，
   * 于是「第几次当狼」永远查空。这里补一条：2–3 字查询直接按**子串包含**扫全库，命中排最前。
   * 只在很短时跑（4 千条 ≈ 2ms），长查询仍交给原话直查和打分。
   */
  try {
    const qs = normForEcho(query);
    if (qs.length >= 2 && qs.length <= 3) {
      const shortHits: Hit[] = [];
      for (const e of entries) {
        const t = normForEcho(String((e as { text?: string }).text || ''));
        if (!t || !t.includes(qs)) continue;
        shortHits.push({
          ...(e as unknown as Hit),
          lex: 1, seed: 1, nodeW: 1, guaPenalty: 1, suppress: 1, regionBoost: 1, grounding: 1, spread: 0,
          final: 0.92,
        } as Hit);
        if (shortHits.length >= 5) break;
      }
      if (shortHits.length) {
        const ids2 = new Set(shortHits.map((h) => String(h.id)));
        finalOut = [...shortHits, ...finalOut.filter((h) => !ids2.has(String(h.id)))];
        log(`[鱼脑·召回] 短词直查「${query}」命中 ${shortHits.length} 条 → 置顶`);
      }
    }
  } catch { /* 短词直查失败不影响主路 */ }

  /**
   * 🆕 2026-11-10（W14）：回声剔除必须是**注入路的最后一道**。
   *
   * 上面三条「置顶」都跑在函数开头那次 stripEchoHits（进池剔）**之后**，各自都会把刚剔掉的同一条再塞回
   * finalOut，且不看 stripEcho：
   *   · 原话直查（≥6 字整句包含，final 0.99）—— 她刚说的话 6 字以上，必然整句包含 query 自己；
   *   · 短词直查（2–3 字子串，final 0.92）；
   *   · 别名 pinIds（final 1，`记忆钩子目录.md` 命中的条目）。
   * 于是 `stripEcho:true` 在生产上等于没开：`test/recall-regression.test.mjs` 的
   * 「stripEcho：查询本身就在库里时…」期望 0 条、实得 1 条（fail），根因就是这里。
   *
   * 这里收尾再剔一次。生产侧的实际影响（world.ts:1683-1702 自动回想主路同时传
   * stripEcho:true 与 exactLookup:true）：回声条目不再占掉 cap 的位子，真记忆才有机会进来。
   * 工具路/变体路/锚路传 stripEcho:false → 一个字都不动（能照常查回原话）。
   */
  let echoTail = 0;
  if (opts.stripEcho === true) {
    const before = finalOut.length;
    finalOut = stripEchoHits(finalOut, query, { tail: true });
    echoTail = before - finalOut.length;
    if (echoTail > 0) log(`[鱼脑·召回] 收尾回声剔除 ${echoTail} 条（置顶直查带回来的）`);
  }

  return {
    hits: finalOut.slice(0, cap),
    poolSize: pool.length,
    echoStripped: pool.length - stripped.length + echoTail,
    covDropped: stripped.length - corrected.length,
    covMin,
    covTrace,
  };
}

// ── 混合打分（2026-10-30，本地向量 bge-m3）───────────────────────────────────
/** 向量那一腿的默认权重（Lead 定 0.45）。 */

/**
 * 纯函数：把 BM25 归一值和余弦相似度合成一个分。
 * `cos` 理论范围 [-1,1]，这里截到 [0,1]（负相关当成"不相关"，免得把不沾边的顶上去）。
 */
export function hybridScore(bm25Norm: number, cos: number, wVec = HYBRID_W_VEC): number {
  const w = Math.max(0, Math.min(1, Number(wVec) || 0));
  const bm = Math.max(0, Math.min(1, Number(bm25Norm) || 0));
  const cs = Math.max(0, Math.min(1, Number(cos) || 0));
  return Number(((1 - w) * bm + w * cs).toFixed(6));
}
