/**
 * 卦编码 + 去重：给「记忆是否值得再次提醒/复用」打一个 6 位卦，
 * 并判定两条记忆是否该合并。
 *
 * 纯 ESM TypeScript，无任何依赖；只用了类型标注和普通函数，
 * 可在 Node 24 的「类型剥离」模式下直接运行。
 */

/** 卦编码的输入：一条记忆事件。 */
export type GuaInput = {
  /** 情绪值（可正可负）：>= 0 记为「正面」，初爻 = 1。 */
  valence: number;
  /** 权重（热度/重要度）：>= 5 记为「高权重」，二爻 = 1。 */
  weight: number;
  /** 上次命中时间；没有就用 t 兜底（三爻）。 */
  lastHitAt?: string | null;
  /** 事件时间（ISO 字符串），也是三爻/上爻的时间基准。 */
  t: string;
  /** 记忆来源区域（如 chat / self / flash…）。 */
  region: string;
  /** 说话人 id；与 ownerId 相同（或 region 为 self）→ 四爻 = 1。 */
  speakerId?: string | null;
  /** 事件文本（五爻判断数字 / 日期 / 引号专名）。 */
  text: string;
  /** 记忆归属人 id；四爻用它和 speakerId 比较。 */
  ownerId?: string;
};

/** 中国农历般朴素的 6 位卦编码：初爻 = bit0，上爻 = bit5，返回 0~63。 */
export function computeGua(e: GuaInput, now?: Date): number {
  const base = now instanceof Date ? now : new Date();
  const t = new Date(e.t);
  const last = e.lastHitAt ? new Date(e.lastHitAt) : t;
  const DAY = 24 * 60 * 60 * 1000;

  // 初爻：valence >= 0 → 1（情绪不负面就记正面）。
  const yao1 = e.valence >= 0 ? 1 : 0;
  // 二爻：weight >= 5 → 1（高权重）。
  const yao2 = e.weight >= 5 ? 1 : 0;
  // 三爻：最近 30 天内命中过（没有 lastHitAt 就按 t 算）→ 1。
  const yao3 = nowDiffDays(base, last) <= 30 ? 1 : 0;
  // 四爻：自己说的（speaker 就是 owner）或自己的区域 → 1。
  const yao4 = (!!e.ownerId && e.speakerId === e.ownerId) || e.region === 'self' ? 1 : 0;
  // 五爻：文本含数字 \d 或日期 d{1,2}[-/月]d{1,2} 或引号内专名 「…」 → 1。
  const yao5 = hasFactText(e.text) ? 1 : 0;
  // 上爻：t 在 7 天内（刚发生，新鲜）→ 1。
  const yao6 = nowDiffDays(base, t) <= 7 ? 1 : 0;

  return (
    (yao1 << 0) | // bit0
    (yao2 << 1) | // bit1
    (yao3 << 2) | // bit2
    (yao4 << 3) | // bit3
    (yao5 << 4) | // bit4
    (yao6 << 5) //  bit5
  );
}

/** 卦编码中的「事实性」判断（五爻用）。 */
function hasFactText(text: string): boolean {
  const s = String(text ?? '');
  if (/\d/.test(s)) return true; // 数字
  if (/\d{1,2}[-/月]\d{1,2}/.test(s)) return true; // 日期 12-31 / 12/31 / 12月31日
  if (/「[^」]+」/.test(s)) return true; // 引号内专名
  return false;
}

/** now 与 date 相差的天数（正 = date 在过去）。 */
function nowDiffDays(now: Date, date: Date): number {
  const ms = now.getTime() - date.getTime();
  if (Number.isNaN(ms)) return Infinity; // 非法时间一律当「很久以前」→ 爻 0
  return ms / (24 * 60 * 60 * 1000);
}

/**
 * 同卦第 occurrence 条的去重惩罚系数：
 * 第 1 条 1.00，第 2 条 0.86，第 3 条 0.72，第 4 条及以后 0.60。
 */
export function sameGuaPenalty(occurrence: number): number {
  if (occurrence <= 1) return 1;
  if (occurrence === 2) return 0.86;
  if (occurrence === 3) return 0.72;
  return 0.6;
}

/** 把文本切成 2-gram 小写 token 集合（去重）。 */
function tokenize(text: string): Set<string> {
  const s = String(text ?? '').toLowerCase().replace(/\s+/g, ' ');
  const out = new Set<string>();
  if (s.length < 2) {
    if (s) out.add(s);
    return out;
  }
  for (let i = 0; i <= s.length - 2; i++) {
    const g = s.slice(i, i + 2);
    if (g.trim()) out.add(g); // 丢弃含空白的 2-gram（跨词空隙没意义）
  }
  return out;
}

/**
 * Jaccard 相似度：|A∩B| / |A∪B|，集合为空时返回 0。
 * token 是文本的 2-gram（本文件内自实现，不依赖 bm25.ts）。
 */
export function jaccard(a: string, b: string): number {
  const A = tokenize(a);
  const B = tokenize(b);
  if (A.size === 0 && B.size === 0) return 1; // 两边都空 → 完全一致
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * 包含度：|A∩B| / min(|A|,|B|)。
 * 短文本的 token 全被长文本覆盖时 = 1。
 */
export function containment(a: string, b: string): number {
  const A = tokenize(a);
  const B = tokenize(b);
  if (A.size === 0 || B.size === 0) return 0;
  // 2026-11-02 修：短边只有 1 个 bigram 时，只要被包含就恒为 1.0（"妈妈" ⊂ "叫妈妈"），
  // 导致短句被当成"重复"吞掉。单 token 不足以证明包含关系，直接判 0，交给 jaccard 处理完全相同的短句。
  const smaller = Math.min(A.size, B.size);
  if (smaller < 2) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / smaller;
}

/** 参与合并判定的最小结构：文本 + 区域 + 可选标签。 */
export type MergeCandidate = {
  text: string;
  region: string;
  tags?: string[];
};

/**
 * 两条记忆是否该合并：
 * 1) jaccard >= 0.60；
 * 2) containment >= 0.78；
 * 3) 同 region，或 tags 有交集；
 * 4) region === 'flash' 一律 false（闪现的念头不合并）。
 */
export function shouldMerge(
  a: { text: string; region: string; tags?: string[] },
  b: { text: string; region: string; tags?: string[] },
): boolean {
  if (a.region === 'flash' || b.region === 'flash') return false;
  if (jaccard(a.text, b.text) < 0.6) return false;
  if (containment(a.text, b.text) < 0.78) return false;
  const sameRegion = a.region === b.region;
  const tagA = a.tags ?? [];
  const tagB = b.tags ?? [];
  const sharedTag = tagA.some((t) => tagB.includes(t));
  return sameRegion || sharedTag;
}
