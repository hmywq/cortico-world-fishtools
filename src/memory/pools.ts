/**
 * pools.ts —— 检索结果分两个池子（2026-10-29 19:0x，桌宠体验⑤）
 *
 * 她原话：
 *   1. 「我查一件事，回来的前几条常常是『不许做 X』『说话要短』这类 meta 规矩，真正发生了什么被挤到后面」
 *   2. 「反过来查规矩的时候，又会捞回一堆经历，得自己从里面挑」
 *
 * 做法：按条目的 region（以及 L2 命题留在 tags 里的 kind）分成两组：
 *   · meta 池：preference 偏好 / habit 习惯 / self 自我认知 / 命中 kind=rule 的命题
 *   · exp  池：episode 事件 / fact 事实 / relation 关系 / flash 碎片
 * 两池**各自给名额**，不互相占位；查「规矩/偏好」类问题时把名额向 meta 倾斜。
 * 结果里带上「规矩/偏好」「经历」标签，她一眼能分。
 *
 * 纯函数、无 IO，方便单测。
 */

export type PoolName = 'meta' | 'exp';

/** 算 meta 的 region：偏好 / 习惯 / 自我认知 */
const META_REGIONS = new Set(['preference', 'habit', 'self']);

/** L2 命题的 kind 会留在 tags 里（props.ts: tags = [scope, kind]） */
const META_KINDS = new Set(['rule', 'preference', 'habit']);

type Pooled = { region?: string; tags?: readonly string[]; id?: string };

export function poolOf(h: Pooled): PoolName {
  const region = String(h.region || '');
  if (META_REGIONS.has(region)) return 'meta';
  const tags = Array.isArray(h.tags) ? h.tags.map(String) : [];
  if (tags.some((t) => META_KINDS.has(t))) return 'meta';
  return 'exp';
}

/** 这条结果该标什么类：给结果里加标签用 */
export function poolLabel(h: Pooled): string {
  return poolOf(h) === 'meta' ? '规矩/偏好' : '经历';
}

/**
 * 她是不是在问「规矩/偏好」这类东西。
 * 命中就给 meta 池更多名额；没命中就只留 1 个 meta 名额（够挡「前几条全是规矩」那个毛病）。
 */
const META_INTENT_RE =
  /(规矩|规则|铁律|偏好|喜好|喜欢|不喜欢|讨厌|不许|不能|禁止|习惯|原则|忌讳|要求|定位|人设|说话方式|怎么说话|别这样|该怎么)/;

export function wantsMeta(query: string): boolean {
  return META_INTENT_RE.test(String(query || ''));
}

/**
 * 按池子分名额。
 * @param hits 已按相关度排好的命中（顺序即优先级）
 * @param opts.total 本次最多给几条（默认 hits.length）
 * @param opts.metaQuota 基础 meta 名额（默认 1）
 * @param opts.query 用来判断意图；给 meta 意图时名额翻转
 * @returns 保持原相关度顺序、但两池都被名额限制过的列表
 */
export function pickByQuota<T extends Pooled>(
  hits: T[],
  opts: { total?: number; metaQuota?: number; query?: string } = {}
): T[] {
  if (!hits.length) return [];
  const total = Math.max(1, Math.min(hits.length, Number(opts.total ?? hits.length)));
  const baseMeta = Math.max(0, Number(opts.metaQuota ?? 1));
  const metaFirst = wantsMeta(opts.query || '');
  // 查规矩 → 经历只留 1 条；查事情 → 规矩只留 baseMeta。另一侧不设上限，自然补满名额。
  const metaCap = metaFirst ? total : baseMeta;
  const expCap = metaFirst ? 1 : total;

  const picked: T[] = [];
  const rest: T[] = [];
  let metaUsed = 0;
  let expUsed = 0;
  for (const h of hits) {
    const isMeta = poolOf(h) === 'meta';
    if (isMeta) {
      if (metaUsed < metaCap && picked.length < total) {
        metaUsed += 1;
        picked.push(h);
      } else rest.push(h);
    } else {
      if (expUsed < expCap && picked.length < total) {
        expUsed += 1;
        picked.push(h);
      } else rest.push(h);
    }
  }
  // 补充只从「没被限名额」的那一侧来：某一池本来就没那么多条时补满，但绝不让受限池超名额
  const allowPool: PoolName = metaFirst ? 'meta' : 'exp';
  for (const h of rest) {
    if (picked.length >= total) break;
    if (poolOf(h) === allowPool) picked.push(h);
  }
  const order = new Map(hits.map((h, i) => [h, i] as const));
  return picked.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}
