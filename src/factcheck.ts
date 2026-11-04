/**
 * factcheck.ts —— 说前事实核对（主循环八格第⑧格）。
 *
 * 给一句「准备说出去的话」，查鱼脑原话库（entries，也就是 workspace/memory/entries.jsonl
 * 的每一行 `{id, text, src{file,line,speaker,chat}, ...}`）里有没有能支撑它的原话。
 * 桌宠开口前调它，就不会把「没记过的事」当成「我记得」说出去。
 *
 * 与 world.ts 里 `fish_check` 的 `mode=fact`（私有 `checkFact()`）是同一件事的**纯函数版**：
 * 那版捆在 world 类里、依赖 indexFor / recallReranked / queryTerms 等一堆私有方法与检索栈，
 * 没法独立测；这版只吃 `(text, entries)` 两个入参，零依赖、零模型、零 IO，谁都能单独调。
 *
 * 判定三档：
 *   supported   —— 有记忆支撑：库里至少一条原话的字面重合达到门槛。
 *   unsupported —— 无支撑：有具体内容可核、也搜了库，但没有一条对得上。
 *   none        —— 查不到：原话库是空的，或这句话里没有具体事实可核（全是泛词）。
 *
 * 匹配口径（对齐 `memory/shihaicheck.ts` 的「3-gram 具体成分门槛」+ `checkFact()` 的「实词 ≥3 字」，
 * 并把单条 3-gram 撞上就判有据的洞补上）：
 *   ① 把 text 拆成「3-gram（连续三字纯中文，纯虚词的 3-gram 不算）」+「关键词（剥掉停用词后 ≥2 字的实词）」；
 *   ② 门槛：≥2 个**不同** 3-gram 真的出现在某条 entry 的 text 里 → support；
 *      句子里只有 1 个 3-gram（就 3 字具体内容）时，命中这 1 个即算；
 *      不足 3 字内容时退回 2 字关键词，命中即算；
 *   ③ 宁可空手：只靠「去开会」这种单个泛词撞上、或「今天/在/了」这类纯虚词，不判有支撑。
 */

/** 说前事实核对的判定。 */
export type FactVerdict = 'supported' | 'unsupported' | 'none';

/**
 * 入参 entries 的最小结构。与 `memory/store.ts` 的 `Entry` 是**结构兼容**的：
 * `Entry[]` 可以直接当 `FactEntry[]` 传进来，不需要类型断言。
 * 字段全设成可选，纯函数只读自己用到的几样，不碰其余字段。
 */
export type FactEntry = {
  id?: string;
  text?: string;
  src?: { file?: string; line?: number; speaker?: string; chat?: string };
  invalid?: boolean;
  hidden?: boolean;
};

export type FactCheckResult = {
  verdict: FactVerdict;
  /** 支撑的原话，格式 `#id entries.jsonl:<line>「<正文摘录>」`；只有 supported 时才给。 */
  support?: string[];
  /** 一句给模型的话：有支撑说「可以这样说，依据是…」，无支撑说「别当事实说」。 */
  message: string;
};

/** 具体成分门槛：≥2 个不同 3-gram 命中才算 support（单条 3-gram 太松，像「去开会」会跟不相干的事撞上）。 */
const SUPPORT_MIN_GRAMS = 2;
/** 最多带回几条支撑原话。 */
const SUPPORT_CAP = 3;

/** 停用字表（与 world.ts `keywordQuery()` / rerank.ts `KEYWORD_STOP` 同一张，口径别漂）。 */
const STOP = new Set([
  '我', '你', '他', '她', '它', '我们', '他们', '你们', '自己', '咱们',
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '呗', '啦', '嘛',
  '是', '在', '有', '和', '跟', '给', '对', '就', '都', '也', '还', '要', '会', '能', '把', '被', '让',
  '说', '做', '想', '问', '告诉', '帮我', '请问', '一下', '一会', '这个', '那个', '这些', '那些', '这样', '那样',
  '什么', '怎么', '为什么', '哪', '哪个', '哪里', '哪次', '谁', '是不是', '有没有', '多少', '几号', '多久', '是否',
  '上次', '上回', '之前', '以前', '那次', '那天', '当时', '后来', '记得', '还记得', '说过', '问过', '提过', '答应',
  '时候', '现在', '今天', '昨天', '刚才', '事情', '东西', '问题', '感觉', '觉得', '应该', '可能', '真的', '有点',
  '简单', '直接', '具体', '主人',
]);

/** 单字停用字（从 STOP 逐字拆出）：用来滤掉「我在了」这种纯虚词 3-gram，不算具体成分。 */
const STOP_CHARS = new Set<string>();
for (const w of STOP) for (const ch of w) STOP_CHARS.add(ch);

/** 小写 + 去空白：中文大小写无关，英文统一小写；去空白后 3-gram 不会被空格打断。 */
const norm = (t: unknown): string => String(t ?? '').toLowerCase().replace(/\s+/g, '');

/** 3-gram：连续三字、**必须纯中文**、且不能三个都是停用字。这就是「具体成分」门槛。 */
function cjk3grams(t: string): string[] {
  const out = new Set<string>();
  const s = norm(t);
  for (let i = 0; i + 3 <= s.length; i += 1) {
    const g = s.slice(i, i + 3);
    if (/^[\u4e00-\u9fff]{3}$/.test(g) && ![...g].every((c) => STOP_CHARS.has(c))) out.add(g);
  }
  return [...out];
}

/** 关键词（实词）：按标点/空白切块，剥掉停用词，留 ≥2 字的 CJK/英文/数字片段（不能全是停用字）。 */
function cjkKeywords(t: string): string[] {
  const s = String(t ?? '').replace(/[\p{P}\p{S}\s]+/gu, ' ');
  const chunks = s.split(/\s+/).filter(Boolean);
  // 长停用词先切（避免「是不是」被「是」切碎后漏网），同 keywordQuery 的顺序。
  const longStops = [...STOP].filter((w) => w.length >= 2).sort((a, b) => b.length - a.length);
  const words = new Set<string>();
  for (const c of chunks) {
    let rest = c;
    for (const w of longStops) if (rest.includes(w)) rest = rest.split(w).join(' ');
    for (const piece of rest.split(/\s+/)) {
      const p = piece.trim();
      if (p.length < 2 || STOP.has(p)) continue;
      if (!/[\u4e00-\u9fffA-Za-z0-9]/.test(p)) continue;
      if ([...p].every((ch) => STOP_CHARS.has(ch))) continue;
      words.add(p);
    }
  }
  return [...words];
}

/** 某条 entry 的 text 命中了多少个句子的 3-gram。 */
function matchedGrams(entryText: string, grams: string[]): number {
  const t = norm(entryText);
  return grams.filter((g) => t.includes(g)).length;
}

/** 某条 entry 的 text 命中了多少个句子的关键词（只在句子没有 3-gram 时用）。 */
function matchedKeywords(entryText: string, kws: string[]): number {
  const t = norm(entryText);
  return kws.filter((w) => t.includes(w)).length;
}

/** 摘录：压空白、超长截断。 */
function clip(s: unknown, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 一条支撑原话：`#id entries.jsonl:<line>「<正文摘录>」`（带 id + 行号出处）。 */
function fmtSupport(e: FactEntry): string {
  const id = String(e.id ?? '—');
  const line = Number(e.src?.line ?? 0);
  return `#${id} entries.jsonl:${line}「${clip(e.text, 40)}」`;
}

/**
 * 说前事实核对（纯函数）。
 * @param text 准备说出去的那句话。
 * @param entries 鱼脑原话列表（entries.jsonl 的每一行解析后的对象数组）。
 */
export function factCheck(text: string, entries: FactEntry[]): FactCheckResult {
  const q = String(text ?? '').trim();
  if (!q) return { verdict: 'none', message: '没有可核对的句子。' };

  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) {
    return { verdict: 'none', message: '原话库是空的（0 条），这句没有可查的依据 —— 别说得像记得。' };
  }

  const grams = cjk3grams(q);
  const kws = cjkKeywords(q);
  if (!grams.length && !kws.length) {
    return { verdict: 'none', message: '这句话里没有具体事实可核（全是「今天/在/了」这类泛词），按「我记不准」说。' };
  }

  // 单 3-gram 的短句（就 3 字具体内容）命中即算；其余要 ≥2 个不同 3-gram；不足 3 字退回关键词。
  const gramGate = grams.length === 1 ? 1 : SUPPORT_MIN_GRAMS;

  const scored: Array<{ e: FactEntry; ov: number }> = [];
  for (const e of list) {
    if (e.invalid || e.hidden) continue;
    const t = String(e.text ?? '').trim();
    if (!t) continue;
    let ok = false;
    let strength = 0;
    if (grams.length > 0) {
      strength = matchedGrams(t, grams);
      ok = strength >= gramGate;
    } else {
      strength = matchedKeywords(t, kws);
      ok = strength >= 1;
    }
    if (ok) scored.push({ e, ov: strength });
  }

  if (!scored.length) {
    return { verdict: 'unsupported', message: '没有记忆支撑，别当事实说。原话库里没有跟这句对得上的内容。' };
  }

  // 重合度高的在前；同分按 id 稳定排序（保证同一句话连查结果一致）。
  scored.sort((a, b) => b.ov - a.ov || String(a.e.id ?? '').localeCompare(String(b.e.id ?? '')));
  const support = scored.slice(0, SUPPORT_CAP).map(({ e }) => fmtSupport(e));
  return {
    verdict: 'supported',
    support,
    message: `可以这样说，依据是：${support.join('；')}`,
  };
}
