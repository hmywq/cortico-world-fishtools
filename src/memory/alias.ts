/**
 * alias.ts —— 别名直达通道（2026-10-30 深夜，Lead）
 *
 * 为什么需要它：
 *   实测 15 条「换说法」query，BM25 只能找到 7/15。其中「会吼的剑」「石头缝那把」这类，
 *   她自己在 `记忆钩子目录.md` 里**已经写了别名**（"别人可能怎么问"），但那些别名只被用来
 *   触发冷库，**从来没参与常规召回** —— 等于她认真写的钩子白写了。
 *
 * 做法：检索之前先做一次**字面直达**：
 *   query 里出现某个别名 → 直接把它挂的条目 id 捞出来，作为"必进候选"交给上层。
 *   绕开 covMin / 骨架 / idf 这一整套 —— "她亲手写的别名命中"比任何统计信号都强。
 *
 * 红线：
 *   · 纯函数 + 只读；不改任何数据
 *   · 没命中别名 → 返回空数组（零副作用，行为与今天完全一致）
 *   · 不越权：只返回 id 列表，正文由上层按既有隐私闸取
 */

import { loadHookIndex, type HookIndex, type HookRow } from './hooks.ts';

export type AliasHit = {
  /** 命中的别名（她写的那种说法） */
  alias: string;
  /** 该别名挂的条目 id */
  ids: string[];
  /** 她在目录里写的那句话 */
  note?: string;
};

/** 别名最大长度，太长的不当别名（那种多半是整句） */
const MAX_ALIAS_LEN = 20;

function normalize(s: string): string {
  return String(s ?? '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[，。！？、；：,.!?;:]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * 从 query 里找命中的别名。
 * @param query 她/用户这句话
 * @param wsDir workspace 根（`记忆钩子目录.md` 所在处）
 * @param opts.maxHits 最多返回几个别名（默认 3）
 */
export function aliasLookup(
  query: string,
  wsDir: string,
  opts: { maxHits?: number; index?: Pick<HookIndex, 'rows'> } = {},
): AliasHit[] {
  const q = normalize(query);
  if (!q) return [];
  let rows: HookRow[];
  if (opts.index?.rows) {
    rows = opts.index.rows;
  } else {
    try {
      rows = loadHookIndex(wsDir).rows;
    } catch {
      return [];
    }
  }
  const maxHits = Math.max(1, Math.min(10, Number(opts.maxHits ?? 3)));
  const out: AliasHit[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.ids || row.ids.length === 0) continue;
    let best: { alias: string } | null = null;
    for (const a of row.anchors || []) {
      const al = normalize(a);
      if (!al || al.length < 2 || al.length > MAX_ALIAS_LEN) continue;
      // 别名是"别人可能怎么问"，所以要被**包含在 query 里**才算命中
      if (!q.includes(al)) continue;
      if (!best || a.length > best.alias.length) best = { alias: a };
    }
    if (!best) continue;
    const key = row.ids.join(',') + '|' + best.alias;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ alias: best.alias, ids: [...row.ids], note: row.note });
    if (out.length >= maxHits) break;
  }
  // 别名越长越具体 → 优先（「石头缝那把」比「剑」准）
  out.sort((a, b) => b.alias.length - a.alias.length);
  return out.slice(0, maxHits);
}

/** 把直达结果压成 id 列表（去重，保持顺序）。 */
export function aliasIds(hits: AliasHit[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    for (const id of h.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** 手工核对（`node --test` 之外用；也可被 test 调用）。 */
export function probeAlias(): Array<{ name: string; pass: boolean }> {
  const rows = [
    { anchors: ['会吼的剑', '石头缝那把'], ids: ['e_a'], note: '测试' },
    { anchors: ['附伤'], ids: ['e_b'], note: '附伤那条' },
  ] as HookRow[];
  const idx = { rows };
  return [
    { name: '别名命中', pass: aliasIds(aliasLookup('那把会吼的剑在哪儿', 'x', { index: idx })).includes('e_a') },
    { name: '未命中返回空', pass: aliasLookup('今天吃什么', 'x', { index: idx }).length === 0 },
    { name: '空 query 返回空', pass: aliasLookup('', 'x', { index: idx }).length === 0 },
    { name: '长别名优先', pass: (aliasLookup('石头缝那把是啥', 'x', { index: idx })[0]?.alias.length ?? 0) >= 5 },
    { name: '限流生效', pass: aliasLookup('会吼的剑和附伤', 'x', { index: idx, maxHits: 1 }).length === 1 },
  ];
}
