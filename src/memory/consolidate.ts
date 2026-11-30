/**
 * consolidate.ts —— 夜间巩固与维护（08 v1.1 §7）
 *
 * 六个算子 + 两个新算子（晋升、容量下沉），全部**只改字段、不删行**：
 *   合并（相似 ≥0.78）：新条打 dupOf/invalid，旧条保留
 *   抽象（≤3/夜）：本版**不实现**（要模型），留接口位
 *   时间连线：同会话 2 小时窗口建 temporal 边（返回边表，由调用方落盘）
 *   冲突取代：同话题且明显矛盾 → 新条 invalid=false、旧条 invalid=true（本版只做精确重复）
 *   自审（≤3 条/夜删除）→ 改成降级：level→normal、weight×0.5、hidden=true
 *   情绪回归：valence 每晚 ×0.98
 *   晋升：hits ≥4 → important；≥12 → core，weight×1.2（最多叠 3 次）
 *   容量下沉（P0-A/P0-B，2026-11-10）：每 scope 保底 40 条 + 最近 30 天窗优先 +
 *     (hits, weight, t) 填到 hotNodes（默认 1800，池压 1.5–2k）；双向写 hot ——
 *     进池 `undefined`、出池 `false`
 *
 * 纯 ESM TypeScript、零依赖。
 */
import { normalizeLevel } from './store.ts';
import type { Entry } from './store.ts';
import { shouldMerge } from './gua.ts';
import type { Edge } from './graph.ts';
import { applyImportance } from './imp.ts';
import { scopeKeyOf } from './privacy.ts';
import type { ChatAlias } from './chatalias.ts';

export type ConsolidateStats = {
  merged: number;
  promoted: number;
  demoted: number;
  timeEdges: number;
  valenceDecayed: number;
  sunk: number;
  tookMs: number;
  /** W4：本夜达标但受迟滞压制、下一夜才升的条数 */
  impPendingUp?: number;
  /** W4：是否 shadow（只打分不改 level） */
  impShadow?: boolean;
  /** W4：打分了但没动档的条数 */
  impScored?: number;
  /** ④自审降权（weight×0.5 + hidden，**不改 level**）——以前误记进 demoted，导致日志看起来像掉档 */
  selfReviewed?: number;
  /** P0-A：本轮结束时仍在热库（hot !== false）的条数 */
  hotKept?: number;
  /** P0-B：按「每 scope 保底」进池的条数 */
  hotFloor?: number;
  /** P0-B：按「新近 + (hits,weight,t)」补位进池的条数 */
  hotFill?: number;
};

const DAY = 24 * 60 * 60 * 1000;
/** 热库节点上限（P0-B：池压 1.5–2k）。 */
const HOT_NODES = 1800;
/** P0-B：每个 scope 至少保底进池的条数（同会话闸下，会话在池里没条目 = 永远召回不到）。 */
const POOL_FLOOR_PER_SCOPE = 40;
/** P0-B：最近 N 天内写入的条目视为「新近」，填池时优先。 */
const RECENT_WINDOW_DAYS = 30;

/**
 * 跑一轮巩固。会就地修改传入的 entries（调用方随后 saveEntries）。
 * 返回新建的 temporal 边（调用方追加到 edges.jsonl）。
 */
export function consolidate(
  entries: Entry[],
  now?: number,
  opts?: {
    hotNodes?: number;
    maxSelfReview?: number;
    /** W4：entryId -> 被几条 active L2 命题引用（第六因子）；缺省为空表 */
    l2Support?: Map<string, number>;
    /** W4：true = 只算 imp 不改 level（观察期；下一夜起才真升档） */
    impShadow?: boolean;
    /** P0-B：每 scope 保底进池条数（默认 40） */
    poolFloorPerScope?: number;
    /** P0-B：最近 N 天视为「新近」优先填池（默认 30） */
    recentDays?: number;
    /** P0-B：会话别名表（与召回同一口径 scopeKeyOf；不传则只按 chat 字面归一） */
    aliases?: ChatAlias;
  },
): { edges: Edge[]; stats: ConsolidateStats } {
  const t0 = Date.now();
  const at = now ?? t0;
  const hot = opts?.hotNodes ?? HOT_NODES;
  const maxSelfReview = opts?.maxSelfReview ?? 3;
  const stats: ConsolidateStats = { merged: 0, promoted: 0, demoted: 0, timeEdges: 0, valenceDecayed: 0, sunk: 0, tookMs: 0 };

  const valid = entries.filter((e) => !e.invalid);

  // ① 合并：同 region 内两两比（按 tag 分桶降低比较量）
  const buckets = new Map<string, Entry[]>();
  for (const e of valid) {
    for (const tag of e.tags || []) {
      if (!buckets.has(tag)) buckets.set(tag, []);
      const arr = buckets.get(tag)!;
      if (arr.length < 80) arr.push(e);
    }
  }
  const mergedIds = new Set<string>();
  for (const arr of buckets.values()) {
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i], b = arr[j];
        if (mergedIds.has(b.id) || mergedIds.has(a.id)) continue;
        if (!shouldMerge(a, b)) continue;
        // 保留 weight 高的，另一条打 dupOf
        const [keep, drop] = a.weight >= b.weight ? [a, b] : [b, a];
        drop.dupOf = keep.id;
        drop.invalid = true;
        keep.hits = (keep.hits || 0) + 1;
        mergedIds.add(drop.id);
        stats.merged++;
      }
    }
  }

  // ② 时间连线：同会话、2 小时内、相邻两条
  const byChat = new Map<string, Entry[]>();
  for (const e of entries) {
    if (e.invalid) continue;
    const chat = e.src?.chat || 'unknown';
    if (!byChat.has(chat)) byChat.set(chat, []);
    byChat.get(chat)!.push(e);
  }
  const edges: Edge[] = [];
  for (const arr of byChat.values()) {
    arr.sort((a, b) => (Date.parse(a.t) || 0) - (Date.parse(b.t) || 0));
    for (let i = 1; i < arr.length; i++) {
      const dt = Math.abs((Date.parse(arr[i].t) || 0) - (Date.parse(arr[i - 1].t) || 0));
      if (dt <= 2 * 60 * 60 * 1000) {
        edges.push({ a: arr[i - 1].id, b: arr[i].id, type: 'temporal' });
        stats.timeEdges++;
      }
    }
  }

  // ③ 晋升（W4：五因子 + l2support 打分，带迟滞）+ 情绪回归
  //
  // 旧判据 `hits>=12→core / hits>=4→important` 已废：178 次召回/9 小时里单条最高只命中 5 次，
  // 召回只碰 5.0% 的库 → 那个阈值反映的是召回偏置，不是重要度（会选出「@我 叫妈妈」那种 5 字口水话）。
  // 新判据见 imp.ts；迟滞保证第一夜只记 streak 不升档，天然留一夜观察期。
  const imp = applyImportance(valid, {
    now: at,
    l2Support: opts?.l2Support,
    shadow: opts?.impShadow === true,
  });
  stats.promoted += imp.promoted;
  stats.demoted += imp.demoted;
  stats.impPendingUp = imp.pendingUp;
  stats.impShadow = opts?.impShadow === true;
  stats.impScored = imp.scored;

  for (const e of valid) {
    if (typeof e.valence === 'number' && e.valence !== 0) {
      e.valence = e.valence * 0.98;
      stats.valenceDecayed++;
    }
  }

  // ④ 自审 → 降级（最多 3 条/夜）：最低权重、从未命中、且不是主人/flash 的
  const candidates = valid
    .filter((e) => (e.hits || 0) === 0 && e.region !== 'flash' && normalizeLevel(e.level) === 'normal')
    .sort((a, b) => (a.weight || 0) - (b.weight || 0))
    .slice(0, maxSelfReview);
  for (const e of candidates) {
    e.weight = Math.max(0.1, Number(e.weight || 1) * 0.5);
    e.hidden = true;
    stats.selfReviewed = (stats.selfReviewed || 0) + 1;
  }

  // ⑤ 容量下沉（P0-A/P0-B）：池子按「每 scope 保底 40 条 → 最近 30 天窗优先 → (hits,weight,t)」
  //    填到 hotNodes；**双向写** —— 进池 hot=undefined（清掉历史 true），出池 hot=false。
  //    旧实现只写 false 不写 undefined，且按 weight 排序（全库 9,810 条 weight=1.0）⇒
  //    池子退化成一条连续中段，最新的 11-04~11-09 只有 6 条能召回。
  const live = valid.filter((e) => !e.invalid);
  const floorPerScope = Math.max(1, Math.floor(opts?.poolFloorPerScope ?? POOL_FLOOR_PER_SCOPE));
  const recentDays = Math.max(1, opts?.recentDays ?? RECENT_WINDOW_DAYS);
  const aliases = opts?.aliases;

  if (live.length <= hot) {
    for (const e of live) (e as Entry & { hot?: boolean }).hot = true;
    stats.hotKept = live.length;
  } else {
    const scopeOf = (e: Entry) => scopeKeyOf(e.src?.chat || '', aliases);
    // 保底排序：最近被主动命中优先，没有命中记录才看写入时间
    const recencyOf = (e: Entry) =>
      (e.lastHitAt ? Date.parse(e.lastHitAt) || 0 : 0) || (Date.parse(e.t) || 0);
    const groups = new Map<string, Entry[]>();
    for (const e of live) {
      const k = scopeOf(e);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(e);
    }
    // 保底集：每个 scope 取最近 floorPerScope 条 —— 同会话闸下这是「这个场子还能不能想起话」的底线
    const keep = new Map<string, 'floor' | 'fill'>();
    for (const arr of groups.values()) {
      arr.sort((a, b) => recencyOf(b) - recencyOf(a));
      for (const e of arr.slice(0, floorPerScope)) keep.set(String(e.id), 'floor');
    }
    // 补位：先最近 30 天窗内的，再按 (hits, weight, t)
    const recentCut = at - recentDays * DAY;
    const isRecent = (e: Entry) => (Date.parse(e.t) || 0) >= recentCut;
    const rest = live
      .filter((e) => !keep.has(String(e.id)))
      .sort(
        (a, b) =>
          Number(isRecent(b)) - Number(isRecent(a)) ||
          (b.hits || 0) - (a.hits || 0) ||
          (b.weight || 0) - (a.weight || 0) ||
          (Date.parse(b.t) || 0) - (Date.parse(a.t) || 0),
      );
    const slots = Math.max(0, hot - keep.size);
    for (const e of rest.slice(0, slots)) keep.set(String(e.id), 'fill');

    let floorKept = 0;
    for (const kind of keep.values()) if (kind === 'floor') floorKept++;
    stats.hotFloor = floorKept;
    stats.hotFill = keep.size - floorKept;
    for (const e of live) {
      const wantHot = keep.has(String(e.id));
      const cur = (e as Entry & { hot?: boolean }).hot;
      // 双向：进池一定归一成 undefined；出池一定是 false（不能只写一边）
      if (wantHot ? cur !== undefined : cur !== false) {
        (e as Entry & { hot?: boolean }).hot = wantHot ? undefined : false;
        if (!wantHot) stats.sunk++;
      }
    }
    stats.hotKept = keep.size;
  }

  stats.tookMs = Date.now() - t0;
  return { edges, stats };
}

/** 巩固前先检查「都应该在热库里」的条数，给日志用。 */
export function hotCount(entries: Entry[]): number {
  return entries.filter((e) => !e.invalid && (e as Entry & { hot?: boolean }).hot !== false).length;
}
