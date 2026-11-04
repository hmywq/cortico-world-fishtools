/**
 * @unwired 2026-10-31：等库过 30 天再接（现在标废 0 条）。
 *   判据与 dry-run 工具（tools/evict-dryrun.mjs）已就绪；接线位置=maintain 的巩固同步区（consolidate 后、saveEntries 前）。
 */
/**
 * evict.ts —— 容量淘汰（2026-10-30，按 `study-memory.md` 的结论改造后搬进来的）
 *
 * 来源：朋友版 `fishbrain/src/memory/evict.ts`（341 行）。改了四处：
 *   1. **keepDays 提到 30（群/他人）/ 120（主人侧）** —— 原版 14/60 与我们刚做的
 *      `splitdb`（两周/按会话×月份归档）口径重合；分库负责"老但有价值"，淘汰只该治
 *      "两周内就涌入几千条"这种突发（例如 10-27 补录 1759 条那种）。
 *   2. 接我们的 `capacity` 语义（软线 8000 / 硬线 12000，**不扩**）。
 *   3. imp 分位保护**按 id** 取（实测我们库 imp 挤在 18–28、max 44，写死 `imp≥70` 一条都保护不到）。
 *   4. 加 `explainProtections()`：给 dry-run 报"每条豁免救了多少条"。
 *
 * 判据（照抄原版，删不动）：
 *   六条硬保护：置顶 / core / hits≥1（想起来过）/ imp 前 10% 分位 / kind=profile / 未结约定
 *   两档年龄：主人侧 120 天、其它 30 天；不够旧的只能被"应急阀"动
 *   淘汰顺序：imp 低先走 → 同 imp 时间旧先走（不随机，同数据同结果，事后能复盘）
 *   落标记：只写 `invalid/invalidAt/invalidWhy`，**不删行、不动 id**，去掉 invalidAt 就复活
 *
 * 纯函数、零依赖（不读盘、不写盘）。
 */
import type { Entry } from './store.ts';

const DAY = 86_400_000;

export type EvictConfig = {
  enabled?: boolean;
  /** 有效命题超过这个数才动手（0 = 用 capacity.softLimit） */
  triggerAbove?: number;
  /** 压回到这个数（0 = 触发线 × 0.6） */
  downTo?: number;
  /** 非主人侧保留天数（我们改：30） */
  keepDays?: number;
  /** 主人侧保留天数（我们改：120） */
  keepOwnerDays?: number;
  /** 注入过就永久保留 */
  keepHits?: number;
  /** imp 前百分之几保护（0 = 不按分位） */
  keepTopImpRatio?: number;
  maxPerRun?: number;
  hardGuardRatio?: number;
};

export const EVICT_DEFAULTS: Required<EvictConfig> = {
  enabled: true,
  triggerAbove: 0,
  downTo: 0,
  keepDays: 30, // ← 原版 14；与分库口径错开（见文件头）
  keepOwnerDays: 120, // ← 原版 60
  keepHits: 1,
  keepTopImpRatio: 0.1,
  maxPerRun: 2000,
  hardGuardRatio: 0.9,
};

function withDefaults(given?: EvictConfig): Required<EvictConfig> {
  const out = { ...EVICT_DEFAULTS } as Required<EvictConfig>;
  if (given) {
    for (const k of Object.keys(given) as Array<keyof EvictConfig>) {
      const v = given[k];
      if (v !== undefined && v !== null && Number.isFinite(Number(v))) out[k] = Number(v);
    }
  }
  return out;
}

/** 主人侧：主人私聊 + 桌宠（与 gate.ts 的 onOwnerSide 同口径）。 */
export function isOwnerSide(chat: string, ownerQq = ''): boolean {
  const s = String(chat || '').trim();
  if (!s) return false;
  if (s === '私聊' || s === '桌宠' || s === 'desktop-pet' || s === 'pet') return true;
  const m = /^private[:_.](\d{5,})$/i.exec(s);
  return !!m && !!ownerQq && m[1] === ownerQq;
}

export function impOf(e: Entry): number {
  const v = Number((e as Entry & { imp?: number }).imp);
  return Number.isFinite(v) ? v : 0;
}

function pinnedOf(e: Entry): boolean {
  const r = e as Entry & { pin?: boolean; pinned?: boolean };
  return r.pin === true || r.pinned === true;
}

function tsOf(e: Entry): number {
  const t = Date.parse(String(e.t || ''));
  return Number.isFinite(t) ? t : 0;
}

/** 命中的"最近用到"时间（注入 / 联想都算）。 */
function lastUsedMs(e: Entry): number {
  let best = 0;
  for (const raw of [e.lastHitAt, (e as Entry & { lastSeenAt?: string }).lastSeenAt]) {
    const n = Date.parse(String(raw ?? ''));
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}

export type ProtectionReason = 'pinned' | 'core' | 'hit' | 'impTop' | 'profile' | 'promise' | '';
export type EvictPlan = {
  run: boolean;
  reason: string;
  valid: number;
  protectedCount: number;
  eligible: number;
  evictedIds: string[];
  target: number;
  projected: number;
  /** 「够旧」的候选数（不含应急阀） */
  aged: number;
  /** 应急阀额外动的条数 */
  emergency: number;
};

/**
 * 纯函数：只算"该标废谁"，不动数据。
 * @param opts.simulate 压力模式：忽略软线，直接以「当前有效数」为触发线（dry-run 给主人看名单用）
 */
export function planEviction(
  entries: Entry[],
  opts: {
    now?: number;
    softLimit?: number;
    hardLimit?: number;
    evict?: EvictConfig;
    ownerQq?: string;
    simulate?: boolean;
    /** 关掉某类保护（"这条豁免救了多少"的对照实验用） */
    ignore?: ReadonlyArray<'recentHit' | 'pinnedOrImp' | 'level'>;
  } = {},
): EvictPlan {
  const cfg = withDefaults(opts.evict);
  const now = opts.now ?? Date.now();
  const ignore = new Set(opts.ignore ?? []);
  const valid = entries.filter((e) => e && !e.invalid && !e.hidden);
  const validCount = valid.length;
  const trigger = opts.simulate
    ? Math.max(1, validCount)
    : cfg.triggerAbove > 0
      ? cfg.triggerAbove
      : Math.max(1, Number(opts.softLimit) || 8000);
  const target = cfg.downTo > 0 ? cfg.downTo : Math.max(1, Math.round(trigger * 0.6));

  const idle: EvictPlan = { run: false, reason: '', valid: validCount, protectedCount: 0, eligible: 0, evictedIds: [], target, projected: validCount, aged: 0, emergency: 0 };
  if (!cfg.enabled) return { ...idle, reason: 'disabled' };
  if (validCount <= trigger && !opts.simulate) return { ...idle, reason: `ok (${validCount} ≤ ${trigger})` };

  // imp 分位保护（按 id，不按阈值 —— 实测 imp 挤在 18–28，阈值法一条都保护不到）
  const protectedByImp = new Set<string>();
  if (cfg.keepTopImpRatio > 0 && cfg.keepTopImpRatio < 1) {
    const n = Math.max(1, Math.floor(valid.length * cfg.keepTopImpRatio));
    const top = [...valid]
      .sort((a, b) => impOf(b) - impOf(a) || Number(b.hits || 0) - Number(a.hits || 0) || tsOf(b) - tsOf(a))
      .slice(0, n);
    for (const e of top) protectedByImp.add(e.id);
  }

  const aged: Entry[] = [];
  const young: Entry[] = [];
  let protectedCount = 0;
  for (const e of valid) {
    const r = protectionReason(e, { cfg, protectedByImp, now, ignore });
    if (r) {
      protectedCount++;
      continue;
    }
    const keepDays = isOwnerSide(String(e.src?.chat || ''), opts.ownerQq) ? Math.max(1, cfg.keepOwnerDays) : Math.max(1, cfg.keepDays);
    const ageDays = (now - tsOf(e)) / DAY;
    if (!(ageDays >= keepDays)) young.push(e);
    else aged.push(e);
  }

  const byPriority = (a: Entry, b: Entry) => impOf(a) - impOf(b) || tsOf(a) - tsOf(b);
  aged.sort(byPriority);
  young.sort(byPriority);

  const need = Math.max(0, validCount - target);
  const cap = Math.max(1, cfg.maxPerRun);
  const picked = aged.slice(0, Math.min(need, cap));

  // 应急阀：够旧的全标完还贴着硬线 → 从 young 里补（宁可控量遗忘，不要 ingest 整体停摆）
  const ratio = cfg.hardGuardRatio;
  const guard = opts.hardLimit && ratio > 0 && ratio < 1 ? Math.floor(opts.hardLimit * ratio) : 0;
  let emergency = 0;
  if (guard > 0 && validCount - picked.length > guard) {
    const extraNeed = Math.min(validCount - guard - picked.length, cap - picked.length);
    if (extraNeed > 0) {
      const extra = young.slice(0, extraNeed);
      for (const e of extra) picked.push(e);
      emergency = extra.length;
    }
  }

  return {
    run: picked.length > 0,
    reason: picked.length ? `over ${trigger} → trim to ${target}${emergency ? `（含应急 ${emergency}）` : ''}` : 'nothing to take',
    valid: validCount,
    protectedCount,
    eligible: aged.length,
    evictedIds: picked.map((e) => e.id),
    target,
    projected: validCount - picked.length,
    aged: aged.length,
    emergency,
  };
}

/** 一条条目的保护原因（'' = 不受保护）。`ignore` 可关掉某类，用来算"这条豁免救了多少"。 */
export function protectionReason(
  e: Entry,
  ctx: { cfg: Required<EvictConfig>; protectedByImp: Set<string>; now: number; ignore?: ReadonlySet<'recentHit' | 'pinnedOrImp' | 'level'> },
): ProtectionReason {
  const ignore = ctx.ignore ?? new Set();
  const isProfile = String((e as Entry & { kind?: string }).kind || '') === 'profile';
  const isOpenPromise =
    String((e as Entry & { kind?: string }).kind || '') === 'promise' &&
    (e as Entry & { promiseState?: string }).promiseState !== 'done' &&
    (e as Entry & { promiseState?: string }).promiseState !== 'cancelled';
  if (isProfile) return 'profile';
  if (isOpenPromise) return 'promise';

  // 三类可对照豁免（dry-run 要报"救了多少"）
  if (!ignore.has('pinnedOrImp') && (pinnedOf(e) || impOf(e) >= 70)) return 'pinned';
  if (!ignore.has('level') && String(e.level) === 'core') return 'core';
  if (!ignore.has('recentHit') && lastUsedMs(e) >= ctx.now - 30 * DAY) return 'hit';

  if (Number(e.hits || 0) >= Math.max(1, ctx.cfg.keepHits)) return 'hit';
  if (ctx.protectedByImp.has(e.id)) return 'impTop';
  return '';
}

/** 三类豁免的"救了多少"统计（dry-run 用）。 */
export function explainProtections(
  entries: Entry[],
  opts: Parameters<typeof planEviction>[1] = {},
): {
  classes: Array<{ key: 'recentHit' | 'pinnedOrImp' | 'level'; label: string; count: number; wouldEvict: number; saved: number }>;
} {
  const base = planEviction(entries, opts);
  const baseSet = new Set(base.evictedIds);
  const defs = [
    { key: 'recentHit' as const, label: '近 30 天命中过（lastHitAt/lastSeenAt）' },
    { key: 'pinnedOrImp' as const, label: '置顶 / imp≥70' },
    { key: 'level' as const, label: 'level 是 important·core' },
  ];
  const classes = defs.map((d) => {
    // 这一类在库里有多少条（按该类判据单独数）
    const count = entries.filter((e) => {
      if (!e || e.invalid || e.hidden) return false;
      if (d.key === 'recentHit') return lastUsedMs(e) >= (opts.now ?? Date.now()) - 30 * DAY;
      if (d.key === 'pinnedOrImp') return pinnedOf(e) || impOf(e) >= 70;
      return String(e.level) === 'core' || String(e.level) === 'important';
    }).length;
    // 关掉这一类保护后，新多出来会被标废的条数 = 这条豁免救下的
    const off = planEviction(entries, { ...opts, ignore: [...(opts.ignore ?? []), d.key] });
    const saved = off.evictedIds.filter((id) => !baseSet.has(id)).length;
    return { key: d.key, label: d.label, count, wouldEvict: saved, saved };
  });
  return { classes };
}
