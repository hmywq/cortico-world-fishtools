/**
 * search.ts —— 两级检索 + 图扩散 + 多样性（08 v1.1 §5）
 *
 * 流程（严格按设计稿）：
 *   query
 *    ├ ① region 判定（规则；命中不足 3 条回退全库）
 *    ├ ② 收窄：同卦桶优先 ∪ 舱（用会话团近似：同 chat 为一团）
 *    ├ ③ 种子分 seed = 0.65·cos + 0.35·lex（无向量 → cos=0）
 *    ├ ④ 偏置链 final = seed × nodeW × 卦递减 × 反向抑制 × jitter × regionBoost × groundingBias
 *    ├ ⑤ 门限 0.25（绝对下限）
 *    ├ ⑥ 图扩散：top-8 种子跑个性化 PageRank，norm × 0.30 并入
 *    └ ⑦ 多样性：同 region 最多 2 条（硬约束）
 *
 * 纯 ESM TypeScript、零依赖。延迟目标：5k 条 < 10ms。
 */
import { buildIndex, searchBm25, exactBonus } from './bm25.ts';
import type { Bm25Index } from './bm25.ts';
import { sameGuaPenalty } from './gua.ts';
import { buildAdjacency, personalizedPageRank, spreadBonus } from './graph.ts';
import type { Edge } from './graph.ts';
import type { Entry } from './store.ts';
import { normalizeLevel } from './store.ts';
import { createHash } from 'node:crypto';

const W_LEVEL: Record<string, number> = { core: 10, important: 3, normal: 1 };
const TAU_DAYS: Record<string, number> = { core: 365, important: 30, normal: 7 };
const DAY = 24 * 60 * 60 * 1000;

export type SearchIndex = {
  bm25: Bm25Index;
  adj: Map<string, { to: string; w: number }[]>;
  byId: Map<string, Entry>;
  names: string[];
  /** Captured at build time, independent of later mutations of byId objects. */
  sourceRevision: string;
};

export function lexicalRevision(entries: Entry[]): string {
  return createHash('sha256').update(JSON.stringify(entries.map((e) => [e.id, e.text, e.tags ?? [], e.src?.chat ?? '']))).digest('hex');
}

export function currentSearchIndex(entries: Entry[], cached?: SearchIndex): SearchIndex {
  const available=entries.filter(e=>!e.invalid&&!e.hidden);
  return cached && cached.byId.size===available.length && cached.sourceRevision===lexicalRevision(available)
    ? cached : buildSearchIndex(available);
}

export type Hit = {
  id: string;
  text: string;
  region: string;
  level: string;
  weight: number;
  hits: number;
  t: string;
  gua: number;
  src: Entry['src'];
  lex: number;
  seed: number;
  nodeW: number;
  guaPenalty: number;
  suppress: number;
  regionBoost: number;
  grounding: number;
  spread: number;
  final: number;
  /** 覆盖度（rerank 路算出来的，给调参/诊断用） */
  cov?: number;
  /**
   * 保真度（2026-10-29 接 decay.ts）：
   *   fresh = 记得清楚 / fuzzy = 大概记得 / trace = 只剩模糊影子
   * **只影响措辞，不影响排序**（decay.ts 注释里 Lead 拍板的第三条约束）。
   */
  fidelity?: 'fresh' | 'fuzzy' | 'trace';
  /** 是否跨会话命中（跨会话只许转述大意，不许搬原句） */
  crossChat?: boolean;
  /**
   * 2026-10-30（R1 展示前纠正下沉）：rerank 里 `applyRecallCorrections()` 打的标记。
   * `corr=true` 表示这条已经做过纠正，重复调用不会二次惩罚。
   */
  corr?: boolean;
  noteHit?: boolean;
  noteNoShow?: boolean;
  metaTalk?: boolean;
  anchorHit?: boolean;
};

/**
 * 这条是不是 notes 层（她手写的本子 / handoffs 这类"总结"）。
 *
 * 2026-10-30（Lead 定方案①）：**notes 不进候选池** —— 它们的内容已经通过
 * `{{fishtools.memory}}` / `{{fishtools.cards}}` / handoffs 注入进系统前缀了，
 * 不需要再跟"当时真的说了什么"抢检索位；而且排除后候选池从 7293 → 6196，顺带帮上性能。
 * 例外：**明确问笔记内容时**（`notesWanted(query)` 为真）照样放进来。
 */
export function isNoteEntry(e: { region?: string; id?: string }): boolean {
  return String(e?.region || '') === 'note' || /^note_/.test(String(e?.id || ''));
}

/** query 是否在明确问"笔记/本子"（问笔记就允许 notes 进候选池）。 */
const NOTES_WANT_RE = /(PARTNER|CONSTITUTION|铁律|交接|handoff|钩子目录|记忆钩子|知识本|笔记|本子)/i;
export function notesWanted(query: string): boolean {
  return NOTES_WANT_RE.test(String(query ?? ''));
}

function regionGroup(e: Entry): string {
  return e.src?.chat || 'unknown';
}

/**
 * 建检索索引：
 * - bm25：只用有效条目（invalid 不进检索）
 * - 邻接表：tag 边（同标签，最多连 8 条）+ ground 边（同 chat，最多连 8 条）
 * - 人名表：从 tags 里挑 2~4 字的当潜在人名，供 exactBonus 用
 */
export function buildSearchIndex(entries: Entry[]): SearchIndex {
  const valid = entries.filter((e) => !e.invalid && !e.hidden);
  const bm25 = buildIndex(valid.map((e) => ({ id: e.id, text: e.text + ' ' + (e.tags || []).join(' ') })));
  const byId = new Map(valid.map((e) => [e.id, e]));

  // 按标签 / 会话分桶，桶内两两连边（每桶最多 8 条，控制边数 ≤ 400 的热子图口径）
  const byTag = new Map<string, string[]>();
  const byChat = new Map<string, string[]>();
  for (const e of valid) {
    for (const tag of e.tags || []) {
      if (!byTag.has(tag)) byTag.set(tag, []);
      const arr = byTag.get(tag)!;
      if (arr.length < 8) arr.push(e.id);
    }
    const chat = regionGroup(e);
    if (!byChat.has(chat)) byChat.set(chat, []);
    const ca = byChat.get(chat)!;
    if (ca.length < 8) ca.push(e.id);
  }

  const edges: Edge[] = [];
  for (const ids of byTag.values()) {
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) edges.push({ a: ids[i], b: ids[j], type: 'tag' });
  }
  for (const ids of byChat.values()) {
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) edges.push({ a: ids[i], b: ids[j], type: 'ground' });
  }

  const names: string[] = [];
  for (const tag of byTag.keys()) {
    if (tag.length >= 2 && tag.length <= 4 && !/^\d+$/.test(tag)) names.push(tag);
  }

  return { bm25, adj: buildAdjacency(edges), byId, names, sourceRevision: lexicalRevision(valid) };
}

/**
 * 时间衰减：exp(-Δt/τ)，τ 按 level 三档（08 §5）。
 *
 * 🔴 2026-10-30（R1）：默认**不再把 `lastHitAt` 算进衰减**（`opts.ignoreHistory` 默认 true）。
 * 为什么：`lastHitAt` 会被**每次召回自己改写**（recall 命中后写 `entries.hits.jsonl`，下次载入折叠回
 * `hits/lastHitAt`）。用它当排序输入 = 同一 query 连问两次，第二次的输入已经被第一次改掉了
 * → 名次翻转（Lead 复现：「记忆」那个 query 0340 → 0361）。改成只看内容自己的 `t`：
 * 排序变成「内容 + 时间」的纯函数，同一 query 连跑结果一致。
 * 想回到旧行为传 `deterministic:false`（`ignoreHistory:false`）。
 */
export function nodeWeight(e: Entry, now: number, ownerId?: string, opts?: { ignoreHistory?: boolean }): number {
  const lv = normalizeLevel(e.level);
  const tau = TAU_DAYS[lv] ?? 7;
  const anchor = opts?.ignoreHistory === false ? e.lastHitAt || e.t : e.t;
  const ts = Date.parse(anchor) || now;
  const deltaDays = Math.max(0, (now - ts) / DAY);
  // 🟢 2026-10-31（检索地基修复②）：衰减加下限。原来 exp(-Δt/τ) 对 normal(τ=7) 条目
  // 3 天掉到 0.65、30 天只剩 0.01 —— 叠加 seed 上限 0.35 后普通条目 2~3 天就数学性沉死
  // （实测：0.35×0.8×exp(-3/7)≈0.22 < 旧阈值 0.25，完美词面匹配也捞不出来）。
  // 下限 0.35 = 最沉也保三成半；事实/关系类（fact/relation）更耐沉，下限 0.55。
  const durable = e.region === 'fact' || e.region === 'relation';
  const decay = Math.max(durable ? 0.55 : 0.35, Math.exp(-deltaDays / tau));
  const ownerBonus = ownerId && e.src?.speaker && String(e.src.speaker) === String(ownerId) ? 1.8 : 1;
  return (W_LEVEL[lv] ?? 1) * ownerBonus * decay;
}

/** 反向抑制：负面情绪且命中 ≥6，事实/关系类豁免（08 §7）。 */
export function suppressFactor(e: Entry): number {
  if (e.region === 'fact' || e.region === 'relation') return 1;
  return e.valence < 0 && e.hits >= 6 ? 0.6 : 1;
}

/** 确定性抖动：hash(query + 分钟桶) → 0.97~1.03，可复现。 */
export function jitterOf(query: string, bucket: number): number {
  let h = 2166136261;
  const s = query + '|' + bucket;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const u = ((h >>> 0) % 1000) / 1000;
  return 0.97 + 0.06 * u;
}

/**
 * 稳定平局键（🔴 R1）：只看内容本身（`t` + `id`）的 FNV-1a hash，与命中历史、与时钟都无关。
 * 排序里它排在分数之后、只用来打破平局 —— 保证同一 query 连跑结果逐字节一致。
 * 放在 search.ts 是因为 `search()` 和 `rerank.ts` 都要用（rerank 从这儿 import，别各写一份）。
 */
export function stableKey(h: { t?: string; id?: string }): string {
  const s = `${String(h?.t ?? '')}|${String(h?.id ?? '')}`;
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) {
    x ^= s.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return (x >>> 0).toString(16).padStart(8, '0');
}

/** 排序：分数降序 → **稳定键升序**（2026-10-30 R1：同分不许靠输入顺序/命中历史决定名次）。 */
export function sortByFinal(hits: Hit[]): void {
  hits.sort((a, b) => {
    const d = (Number(b.final) || 0) - (Number(a.final) || 0);
    if (d !== 0) return d;
    const ka = stableKey(a);
    const kb = stableKey(b);
    return ka === kb ? 0 : ka < kb ? -1 : 1;
  });
}

/**
 * 检索主函数。
 * @param entries 全量命题
 * @param query 用户问题
 * @param opts { now, ownerId, minScore=0.25, topK=4, region? }
 */
export function search(entries: Entry[], query: string, opts?: { now?: number; ownerId?: string; minScore?: number; topK?: number; index?: SearchIndex; deterministic?: boolean; includeNotes?: boolean; perRegionLimit?: number; distinctBy?: (hit: Hit) => string; excludeIds?: ReadonlySet<string> }): Hit[] {
  const now = opts?.now ?? Date.now();
  // 🟢 2026-10-31（检索地基修复①）：门槛自适应。seed = 0.35·lex（无向量 cos 恒 0），
  // 旧固定阈值 0.25 要求 lex≥0.71 才过线（还没算衰减）——实测 88% 检索空手的数学根源。
  // 库里有向量（vec 非空）→ 0.25；纯词面库（现状）→ 0.10。显式传 minScore 仍优先。
  const hasVec = entries.some((e) => Array.isArray(e.vec) && e.vec.length > 0);
  const minScore = opts?.minScore ?? (hasVec ? 0.25 : 0.1);
  const topK = opts?.topK ?? 4;
  const available = entries.filter((e) => !e.invalid && !e.hidden);
  // The caller's current view is authoritative. A cached index may predate a
  // correction or have been built for a wider pool, so it cannot grant membership.
  const index = currentSearchIndex(available,opts?.index);
  if (!query || index.byId.size === 0) return [];
  const eligible = opts?.excludeIds?.size ? available.filter(e=>!opts.excludeIds!.has(e.id)) : available;
  // 🔴 2026-10-30（R1）：默认确定性排序 —— 命中历史与分钟桶都不参与。
  // `FISH_NONDET=1` 是给对照实验/A-B 用的逃生门（复现旧口径："lastHitAt 参与排序"）。
  const deterministic = process.env.FISH_NONDET === '1' ? false : opts?.deterministic !== false;
  const ignoreHistory = deterministic;
  const jitterBucket = deterministic ? 0 : Math.floor(now / 60000);

  // ① region 判定：用 query 里的关键词粗判
  const regionHint = guessQueryRegion(query);
  const pool = regionHint ? eligible.filter((e) => e.region === regionHint) : [];
  const useRegion = pool.length >= 3;

  // ② 收窄：W9 起 region 只做加权（regionBoost），不再做硬预过滤 ——
  //    26 号实测：region 判错会让真答案永远进不了池（bm25 只返 2~12 条，池子只取 12）。
  //    opts.regionUnion 缺省即视为 true（改的是默认行为，靠 cfg 里的 memory.recall.regionUnion 关掉）。
  // 2026-10-30（方案①）：notes 不进候选池（除非 query 明确在问笔记）—— 它们已在前缀里，不再抢检索位。
  const wantNotes = opts?.includeNotes ?? notesWanted(query);
  const candidates = wantNotes ? eligible : eligible.filter((e) => !isNoteEntry(e));
  const candIds = new Set(candidates.map((e) => e.id));

  // ③ 种子分：lex 为主（无向量 → cos=0）
  // Visibility removes candidates before normalization/top-K, while n, df, tf
  // and avgLen retain the full authorized corpus statistics. Never mutate the
  // shared index or rebuild it from this request's visible-record subset.
  const bm25 = opts?.excludeIds?.size ? {...index.bm25,docs:index.bm25.docs.filter(doc=>!opts.excludeIds!.has(doc.id))} : index.bm25;
  const lexHits = searchBm25(bm25, query, Math.max(50, topK * 10));
  const lexMap = new Map(lexHits.map((h) => [h.id, h.score]));

  const scored: Hit[] = [];
  for (const e of candidates) {
    const lex = lexMap.get(e.id) ?? 0;
    const bonus = exactBonus(query, e.text, index.names);
    const seed = 0.35 * lex + bonus;
    if (seed <= 0) continue;

    const nw = nodeWeight(e, now, opts?.ownerId, { ignoreHistory });
    const regionBoost = useRegion ? 1.15 : 1;
    const grounding = e.src?.chat && query.includes(String(e.src.chat)) ? 1.3 : 1;
    const final = seed * nw * regionBoost * grounding * jitterOf(query, jitterBucket) * suppressFactor(e);

    if (final < minScore) continue;
    scored.push({
      id: e.id,
      text: e.text,
      region: e.region,
      level: normalizeLevel(e.level),
      weight: e.weight,
      hits: e.hits,
      t: e.t,
      gua: e.gua ?? 0,
      src: e.src,
      lex,
      seed,
      nodeW: nw,
      guaPenalty: 1,
      suppress: suppressFactor(e),
      regionBoost,
      grounding,
      spread: 0,
      final,
    });
  }

  // ④ 卦递减：按当前排序，同卦第 2/3/4 条依次 0.86/0.72/0.60
  sortByFinal(scored);
  const guaCount = new Map<number, number>();
  for (const h of scored) {
    const n = guaCount.get(h.gua) ?? 0;
    guaCount.set(h.gua, n + 1);
    if (n > 0) {
      h.guaPenalty = sameGuaPenalty(n + 1);
      h.final *= h.guaPenalty;
    }
  }

  // ⑤ 图扩散：top-8 种子跑 PageRank，加成 ×0.30 归一
  const seeds = scored.slice(0, 8).map((h) => h.id);
  if (seeds.length) {
    const pr = personalizedPageRank(index.adj, seeds, { topK: 32 });
    const prMap = new Map(pr.map((p) => [p.id, p.score]));
    for (const h of scored) {
      const p = prMap.get(h.id);
      if (p && p > 0) {
        h.spread = spreadBonus(p, 0.3);
        h.final += h.spread;
      }
    }
  }

  // ⑥ 排序 + 门限 + 多样性（同 region 最多 2 条）
  sortByFinal(scored);
  const out: Hit[] = [];
  const regionCount = new Map<string, number>();
  const perRegionLimit = opts?.perRegionLimit ?? 2;
  if(!Number.isInteger(perRegionLimit)||perRegionLimit<1)throw Error('INVALID_REGION_LIMIT');
  const distinct = new Set<string>();
  for (const h of scored) {
    if (h.final < minScore) continue;
    const rc = regionCount.get(h.region) ?? 0;
    if (rc >= perRegionLimit) continue;
    const key = opts?.distinctBy?.(h) ?? h.id;
    if(distinct.has(key))continue;
    distinct.add(key);
    regionCount.set(h.region, rc + 1);
    out.push(h);
    if (out.length >= topK) break;
  }
  return out;
}

/** 问题粗分区：只做「问什么」的规则判断（08 §5.1 ①）。 */
export function guessQueryRegion(query: string): string | null {
  if (/(谁|哪个人|认识|熟|关系|他|她)/.test(query)) return 'relation';
  if (/(什么时候|哪天|上次|那天|多久|前几天)/.test(query)) return 'episode';
  if (/(能不能|怎么|如何|为什么|是不是|有没有|什么)/.test(query)) return 'fact';
  if (/(喜欢|讨厌|爱吃|爱玩|口味)/.test(query)) return 'preference';
  return null;
}

/** 召回日志：一行一次查询（08 §7.3 G6 的可复现依据）。 */
export function formatRetrieveLog(query: string, hits: Hit[], ms: number): string {
  return JSON.stringify({
    at: new Date().toISOString(),
    query,
    ms,
    hits: hits.map((h) => ({ id: h.id, final: Number(h.final.toFixed(4)), gua: h.gua, region: h.region, src: h.src.file + ':' + h.src.line })),
  });
}
