/**
 * maintain.ts —— ⑦ 学习 / 维护的**真实入口**（2026-10-29 小助手6号）
 *
 * 背景（交接 5号 → 6号 §三-2）：
 *   `consolidate()` 的六个算子写完了、单测也过了，但**生产代码里零调用** ——
 *   只有 test/pipeline.test.mjs 在调。等于「学了但从来不整理」。本文件把它接进运行流程：
 *     · 定时检查（默认启动 5 分钟后看一眼，之后每 30 分钟看一眼）
 *     · 两次巩固之间至少隔 `minGapHours`（默认 20 小时）→ 一天一次，Coo 关机错过也能补
 *     · 顺带做 ③ 容量闸判定（软/硬上限）与索引预算，供 world.ts 的写入路径调用
 *
 * 安全边界（照 5号定的口径）：
 *   · 只改字段、不删行（合并打 dupOf+invalid、自审降 weight+hidden、下沉 hot=false）
 *   · 整库写回走 store.ts 的 `writeTextAtomic`（同目录 tmp + rename，断电不会全库归零）
 *   · 边表只追加**新的** temporal 边（按 a|b|type 去重），单次最多 `maxNewEdges` 条
 *   · 全流程同步 IO、中间不 await → 同一进程里不会和 ingest 的 append 交错
 *
 * 纯 ESM TypeScript、零依赖（只用 node:fs / node:path）。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { loadEntries, saveEntries, writeTextAtomic, type Entry } from './store.ts';
import { consolidate, type ConsolidateStats } from './consolidate.ts';
import type { Edge } from './graph.ts';

// ───────────────────────────── 配置默认值 ─────────────────────────────

export type MaintainConfig = {
  enabled?: boolean;
  /** 两次巩固的最小间隔（小时）。默认 20：一天一次，偶尔错过一天也不会连跑两夜。 */
  minGapHours?: number;
  /** 启动后多少秒做第一次检查。默认 300（5 分钟，避开开机那阵高峰）。 */
  firstCheckSec?: number;
  /** 之后每隔多少秒检查一次。默认 1800。 */
  checkEverySec?: number;
  /** true = 只打分不改档（观察期）；默认 false = 真升档（imp.ts 自带一夜迟滞）。 */
  impShadow?: boolean;
  /** 每夜自审降级上限（默认 3）。 */
  maxSelfReview?: number;
  /** 热库节点上限（超过就按 weight 排序把尾部 hot=false，默认 5000）。 */
  hotNodes?: number;
  /** 单次最多追加多少条时间边（默认 2000，防一次把边表撑爆）。 */
  maxNewEdges?: number;
};

export type CapacityConfig = {
  enabled?: boolean;
  /** 有效命题软上限：到这就告警 + 触发容量下沉（默认 8000）。 */
  softLimit?: number;
  /** 硬上限：到这就拒绝新增命题，只留合并/字段更新（默认 12000）。 */
  hardLimit?: number;
  /** 建检索索引的时间预算（毫秒），超了就告警（默认 300，autoRecallTick 是 1.5s 轮询）。 */
  indexBudgetMs?: number;
};

export const MAINTAIN_DEFAULTS: Required<MaintainConfig> = {
  enabled: true,
  minGapHours: 20,
  firstCheckSec: 300,
  checkEverySec: 1800,
  impShadow: false,
  maxSelfReview: 3,
  hotNodes: 5000,
  maxNewEdges: 2000,
};

export const CAPACITY_DEFAULTS: Required<CapacityConfig> = {
  enabled: true,
  softLimit: 8000,
  hardLimit: 12000,
  indexBudgetMs: 300,
};

function withDefaults<T extends object>(defaults: T, given?: Partial<T>): T {
  const out = { ...defaults } as T;
  if (given) {
    for (const k of Object.keys(given) as (keyof T)[]) {
      const v = given[k];
      if (v !== undefined && v !== null) out[k] = v as T[keyof T];
    }
  }
  return out;
}

export function maintainCfg(c?: MaintainConfig): Required<MaintainConfig> {
  return withDefaults(MAINTAIN_DEFAULTS, c);
}

export function capacityCfg(c?: CapacityConfig): Required<CapacityConfig> {
  return withDefaults(CAPACITY_DEFAULTS, c);
}

// ───────────────────────────── 状态落盘 ─────────────────────────────

export type CapacityState = {
  level: 'ok' | 'soft' | 'hard';
  valid: number;
  total: number;
  softLimit: number;
  hardLimit: number;
  at: string;
  /** 首次跨线的告警已经喊过了（避免每次 tick 重复刷日志） */
  warned?: boolean;
};

export type MaintainState = {
  updatedAt?: string;
  lastConsolidateAt?: string;
  lastStats?: ConsolidateStats;
  lastEdgesAdded?: number;
  runs?: number;
  capacity?: CapacityState;
};

function ensureDirFor(file: string): void {
  const d = dirname(file);
  if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
}

export function maintainStateFile(dir: string): string {
  return join(dir, '.maintain-state.json');
}

export function loadMaintainState(dir: string): MaintainState {
  try {
    const raw = readFileSync(maintainStateFile(dir), 'utf8');
    const st = JSON.parse(raw) as MaintainState;
    return st && typeof st === 'object' ? st : {};
  } catch {
    return {};
  }
}

export function saveMaintainState(dir: string, st: MaintainState): void {
  const file = maintainStateFile(dir);
  ensureDirFor(file);
  const next: MaintainState = { ...st, updatedAt: new Date().toISOString() };
  try {
    writeTextAtomic(file, JSON.stringify(next));
  } catch {
    /* 状态写不下不影响主流程，下次按「不知道」处理会再跑一遍巩固（幂等） */
  }
}

// ───────────────────────────── ③ 容量闸 ─────────────────────────────

export type CapacityCheck = {
  level: 'ok' | 'soft' | 'hard';
  valid: number;
  total: number;
  softLimit: number;
  hardLimit: number;
};

/** 纯函数：只数数，不改任何东西。world.ts 在写入前调它。 */
export function checkCapacity(entries: Entry[], c?: CapacityConfig): CapacityCheck {
  const cfg = capacityCfg(c);
  let valid = 0;
  for (const e of entries) if (!e.invalid) valid++;
  const total = entries.length;
  let level: CapacityCheck['level'] = 'ok';
  if (cfg.enabled) {
    if (valid >= cfg.hardLimit) level = 'hard';
    else if (valid >= cfg.softLimit) level = 'soft';
  }
  return { level, valid, total, softLimit: cfg.softLimit, hardLimit: cfg.hardLimit };
}

/** 把一次容量判定写进状态文件（给面板/工具读），并给出「要不要喊一嗓子」。 */
export function recordCapacity(dir: string, chk: CapacityCheck): { state: CapacityState; shout: boolean } {
  const st = loadMaintainState(dir);
  const prev = st.capacity;
  const at = new Date().toISOString();
  const state: CapacityState = {
    level: chk.level,
    valid: chk.valid,
    total: chk.total,
    softLimit: chk.softLimit,
    hardLimit: chk.hardLimit,
    at,
    // 同一档位只喊一次；降回 ok 后再次越线才会重新喊
    warned: prev?.level === chk.level ? prev.warned === true : false,
  };
  const shout = chk.level !== 'ok' && state.warned !== true;
  if (shout) state.warned = true;
  if (prev?.level !== state.level || prev?.warned !== state.warned) {
    saveMaintainState(dir, { ...st, capacity: state });
  }
  return { state, shout };
}

// ───────────────────────────── 边表 ─────────────────────────────

function edgeKey(e: Edge): string {
  return `${e.a}|${e.b}|${e.type}`;
}

function readEdgeKeys(file: string): Set<string> {
  const set = new Set<string>();
  if (!existsSync(file)) return set;
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return set;
  }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const e = JSON.parse(s) as Edge;
      if (e && e.a && e.b && e.type) set.add(edgeKey(e));
    } catch {
      /* 坏行跳过 */
    }
  }
  return set;
}

// ───────────────────────────── ⑦ 巩固 ─────────────────────────────

export type ConsolidateRunResult = {
  ran: boolean;
  reason: string;
  stats?: ConsolidateStats;
  edgesAdded?: number;
  tookMs?: number;
  capacity?: CapacityCheck;
};

/** 现在该不该跑巩固？只看时间间隔，不做 IO 以外的判断。 */
export function shouldConsolidate(
  state: MaintainState,
  now: number,
  c?: MaintainConfig
): { run: boolean; reason: string } {
  const cfg = maintainCfg(c);
  if (!cfg.enabled) return { run: false, reason: 'disabled' };
  const last = state.lastConsolidateAt ? Date.parse(state.lastConsolidateAt) : 0;
  if (!last) return { run: true, reason: 'never' };
  const gapMs = Math.max(1, cfg.minGapHours) * 3600 * 1000;
  const age = now - last;
  if (age >= gapMs) return { run: true, reason: `gap ${(age / 3600000).toFixed(1)}h` };
  return { run: false, reason: `too soon (${(age / 3600000).toFixed(1)}h)` };
}

/**
 * 跑一轮真正的巩固：读库 → 六算子 → 原子写回 → 追加时间边 → 落状态与日志。
 * 全程同步，调用方（world.ts 的定时器）不需要关心并发。
 */
export function runConsolidation(opts: {
  dir: string;
  maintain?: MaintainConfig;
  capacity?: CapacityConfig;
  now?: number;
  /** 被几条 active L2 命题引用（imp 第六因子）；不传就按空表 */
  l2Support?: Map<string, number>;
  log?: (msg: string) => void;
}): ConsolidateRunResult {
  const dir = String(opts.dir || '').trim();
  if (!dir) return { ran: false, reason: 'no dir' };
  const cfg = maintainCfg(opts.maintain);
  if (!cfg.enabled) return { ran: false, reason: 'disabled' };
  const entriesFile = join(dir, 'entries.jsonl');
  if (!existsSync(entriesFile)) return { ran: false, reason: 'no entries.jsonl' };

  const now = opts.now ?? Date.now();
  const t0 = Date.now();
  const entries = loadEntries(entriesFile);
  if (!entries.length) return { ran: false, reason: 'empty' };

  const capacity = checkCapacity(entries, opts.capacity);

  // ⚠️ 从这里到 saveEntries 结束不能有 await：同一进程里 ingest 随时会 append。
  const { edges, stats } = consolidate(entries, now, {
    hotNodes: cfg.hotNodes,
    maxSelfReview: cfg.maxSelfReview,
    l2Support: opts.l2Support,
    impShadow: cfg.impShadow,
  });
  saveEntries(entriesFile, entries);
  // ── 同步区结束

  // 时间边：只追加新的，单次封顶
  let edgesAdded = 0;
  if (edges.length) {
    const edgeFile = join(dir, 'edges.jsonl');
    const seen = readEdgeKeys(edgeFile);
    const fresh: Edge[] = [];
    for (const e of edges) {
      const k = edgeKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      fresh.push(e);
      if (fresh.length >= cfg.maxNewEdges) break;
    }
    if (fresh.length) {
      try {
        ensureDirFor(edgeFile);
        appendFileSync(edgeFile, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
        edgesAdded = fresh.length;
      } catch (err) {
        opts.log?.(`时间边写入失败（不影响巩固结果）：${(err as Error).message}`);
      }
    }
  }

  const tookMs = Date.now() - t0;
  const prev = loadMaintainState(dir);
  saveMaintainState(dir, {
    ...prev,
    lastConsolidateAt: new Date(now).toISOString(),
    lastStats: stats,
    lastEdgesAdded: edgesAdded,
    runs: (prev.runs ?? 0) + 1,
    capacity: {
      level: capacity.level,
      valid: capacity.valid,
      total: capacity.total,
      softLimit: capacity.softLimit,
      hardLimit: capacity.hardLimit,
      at: new Date(now).toISOString(),
      warned: prev.capacity?.level === capacity.level ? prev.capacity.warned : false,
    },
  });

  // 每次跑都留一行台账，方便事后核对「这一夜到底动了什么」
  try {
    appendFileSync(
      join(dir, 'consolidate-log.jsonl'),
      JSON.stringify({ at: new Date(now).toISOString(), tookMs, edgesAdded, capacity, stats }) + '\n',
      'utf8'
    );
  } catch {
    /* 台账写不下不影响巩固本身 */
  }

  opts.log?.(
    `巩固完成：合并 ${stats.merged}、晋升 ${stats.promoted}、降档 ${stats.demoted}、自审 ${stats.selfReviewed ?? 0}、` +
      `情绪回归 ${stats.valenceDecayed}、下沉 ${stats.sunk}、时间边 +${edgesAdded}，${tookMs}ms（有效 ${capacity.valid}/${capacity.total}）`
  );
  return { ran: true, reason: 'ok', stats, edgesAdded, tookMs, capacity };
}

/** 索引预算：world.ts 建完索引后调它，超预算才告警（避免每轮刷日志）。 */
export function indexOverBudget(ms: number, c?: CapacityConfig): boolean {
  const cfg = capacityCfg(c);
  return cfg.enabled && ms > cfg.indexBudgetMs;
}

/** 状态文件里留一句话给面板/工具（不写就别写，不要造数据）。 */
export function maintainSummary(dir: string): string {
  const st = loadMaintainState(dir);
  const cap = st.capacity;
  const parts: string[] = [];
  if (st.lastConsolidateAt) parts.push(`上次巩固 ${st.lastConsolidateAt}`);
  if (cap) parts.push(`容量 ${cap.level}（${cap.valid}/${cap.total}，软 ${cap.softLimit}／硬 ${cap.hardLimit}）`);
  return parts.join(' · ') || '还没跑过巩固';
}

/** 手工触发（脚本/测试用）：绕过时间间隔，直接跑一轮。 */
export function forceConsolidation(dir: string, log?: (m: string) => void): ConsolidateRunResult {
  return runConsolidation({ dir, now: Date.now(), log });
}

/** 只是给外部写一个明文统计文件（面板读），没有就空着，不编。 */
export function writeMaintainSnapshot(dir: string): void {
  if (!dir) return;
  try {
    const st = loadMaintainState(dir);
    const file = join(dir, 'maintain.json');
    ensureDirFor(file);
    writeFileSync(file, JSON.stringify({ ...st, summary: maintainSummary(dir) }, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}
