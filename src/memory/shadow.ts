/**
 * shadow.ts —— P0-3「只读影子投影 / 影子召回 + 审计台账」（2026-11-10）
 *
 * 定位：**只读**。不改 entries、不写回 Coo 的记忆目录、不注入任何 prompt。
 * 只做三件事：
 *   ① 投影：把内存里的一条 Entry 投影成「主体 + 形态 + scopeKey + ownerId」四元组；
 *   ② 召回：跑一遍与生产**同参**的检索（`recallReranked`）与闸门（`gateHits`），
 *      但把每条的决策理由都留下来（生产只留计数）；
 *   ③ 台账：一行一条 JSONL，落在独立文件里，供对账与红队 R3 的负测复核。
 *      外部来源（`starpost` 等，来源≠归属）的命中只计数、不落行（见 `EXTERNAL_SOURCES`）。
 *
 * 为什么单独一个模块：影子必须能跑在**冻结快照**上（P0-2 的 line-map），
 * 而生产路径的 `world.ts` 既读盘又写盘、还带 300ms 预算闸 —— 在它里面插影子
 * 会污染线上行为。这里全部是纯函数入口，唯一副作用是 `appendShadowAudit()`。
 *
 * 开关（config.ts `memory.shadow.*`，默认全关 = 零副作用）：
 *   enabled   总开关；关着的时候 `runShadowRecall` 直接返回 `{skipped:true}`
 *   audit     是否写台账（默认 true，但只有 enabled 时才跑）
 *   echoProbe 是否同时算「旧口径 query / 新口径 hit」两种回声闸（分组对比证据）
 *   maxRows   单次台账最多留多少条命中（默认 200，防爆盘）
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Entry } from './store.ts';
import type { Hit, SearchIndex } from './search.ts';
import { buildSearchIndex } from './search.ts';
import { gateHits, type GateOpts } from './gate.ts';
import { recallReranked, type PoolOpts } from './rerank.ts';
import {
  layerOf,
  mayFlow,
  resolveOwnerId,
  scopeKeyOf,
  subjectOf,
  targetsOf,
  type FlowTarget,
  type MemoryLayer,
  type Subject,
} from './privacy.ts';
import type { ChatAlias } from './chatalias.ts';

/* ── 配置 ───────────────────────────────────────────────────────────────── */

export type ShadowConfig = {
  enabled: boolean;
  audit: boolean;
  echoProbe: boolean;
  maxRows: number;
};

export const SHADOW_DEFAULTS: ShadowConfig = {
  enabled: false,
  audit: true,
  echoProbe: true,
  maxRows: 200,
};

export function normalizeShadowConfig(raw?: Partial<ShadowConfig> | null): ShadowConfig {
  const r = raw || {};
  const maxRows = Number(r.maxRows);
  return {
    enabled: r.enabled === true,
    audit: r.audit !== false,
    echoProbe: r.echoProbe !== false,
    maxRows: Number.isFinite(maxRows) && maxRows > 0 ? Math.min(2000, Math.floor(maxRows)) : SHADOW_DEFAULTS.maxRows,
  };
}

/** 台账文件（与 entries.jsonl 同目录下的 shadow/ 子目录，独立于任何生产台账） */
export function shadowDir(memoryDir: string): string {
  return join(String(memoryDir || ''), 'shadow');
}
export function shadowAuditFile(memoryDir: string): string {
  return join(shadowDir(memoryDir), 'shadow-audit.jsonl');
}

/* ── 投影 ───────────────────────────────────────────────────────────────── */

export type ProjectionCtx = { ownerQq: string; aliases?: ChatAlias };

/* ── 来源 ≠ 归属（R-c） ─────────────────────────────────────────────────── */

/**
 * 外部内容来源：内容不是主人自己说的（`starpost` = 星邮/外部帖子抄进来的，快照 78 条）。
 *
 * **来源 ≠ 归属**：回填后这些条目也会带 canon ownerId（= ownerQq），于是任何
 * 「按 ownerId 选主人内容」的导出/检索都会把它们当成主人的话。所以：
 *   · 导出/检索按 `subject`（必要时叠加 `projection.external`）过滤，**不看 ownerId**；
 *   · 台账把它们单独计数（`bySource` / `external`），且默认不把外部行写进台账。
 */
export const EXTERNAL_SOURCES: readonly string[] = ['starpost'];

/** 这个 `src.source` 是不是外部内容来源（大小写不敏感；未知/空 → false） */
export function isExternalSource(source: unknown): boolean {
  return EXTERNAL_SOURCES.includes(String(source ?? '').trim().toLowerCase());
}

export type Projection = {
  id: string;
  t: string;
  chat: string;
  key: string;
  subject: Subject;
  layer: MemoryLayer;
  /** 条目来源（`src.source`：pet/qq/starpost/browser/game…）；来源≠归属 */
  source: string;
  /** 外部内容来源（见 `EXTERNAL_SOURCES`）：回填后也会带 canon ownerId，不能按 ownerId 认领 */
  external: boolean;
  /** 条目自带的 ownerId（历史数据里大量缺失/错误，原样保留以便对账） */
  ownerId: string;
  ownerIdOk: boolean;
  batch: string;
  level: string;
  hidden: boolean;
  invalid: boolean;
  chars: number;
  hash: string;
};

function textHash(s: string): string {
  return createHash('sha1').update(String(s || ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * 单条投影。**不做任何 IO、不改入参** —— 影子与迁移脚本共用这一份，
 * 保证「审计看到的主体」和「召回时判权用的主体」永远是同一个函数算出来的。
 */
export function projectEntry(e: Entry, ctx: ProjectionCtx): Projection {
  const chat = String(e?.src?.chat || '');
  const owner = resolveOwnerId(ctx.ownerQq);
  const subject = subjectOf(chat, owner, ctx.aliases);
  const rawOwner = String((e as any)?.ownerId ?? '');
  const rawSource = String((e as any)?.src?.source || '');
  return {
    id: String(e?.id ?? ''),
    t: String(e?.t ?? ''),
    chat,
    key: scopeKeyOf(chat, ctx.aliases),
    subject,
    layer: layerOf(e as any),
    source: rawSource,
    external: isExternalSource(rawSource),
    ownerId: rawOwner,
    ownerIdOk: !!owner && rawOwner === owner,
    batch: String((e as any)?.batch || ''),
    level: String((e as any)?.level || ''),
    hidden: (e as any)?.hidden === true,
    invalid: (e as any)?.invalid === true,
    chars: String(e?.text || '').length,
    hash: textHash(String(e?.text || '').slice(0, 400)),
  };
}

/* ── 影子召回 ───────────────────────────────────────────────────────────── */

export type ShadowRecallInput = {
  entries: Entry[];
  query: string;
  /** 当前批次观察到的会话地址（可能多个：多会话混批是运行时事实） */
  targetChats: readonly string[];
  ownerQq: string;
  aliases?: ChatAlias;
  /** 与生产同参的检索参数（默认取生产 config 的 recall 段） */
  recall?: Partial<PoolOpts> & { maxMs?: number; minScore?: number; echoRecentScope?: 'hit' | 'query'; minShared?: number; crossChat?: boolean; dfMaxCount?: number };
  index?: SearchIndex;
  now?: number;
  shadow?: Partial<ShadowConfig>;
  /** 仅仅需要投影（不做检索）时置 true —— 基线盘点用 */
  projectionOnly?: boolean;
};

export type ShadowDecision = {
  id: string;
  /** 是否被影子放行（mayFlow ∧ 闸门）；影子不注入，只记账 */
  pass: boolean;
  reasons: string[];
  final: number;
  cov?: number;
  projection: Projection;
  /** 旧口径回声闸单独算一遍的结果（echoProbe 打开时才有） */
  echoOld?: 'kept' | 'dropped';
  echoNew?: 'kept' | 'dropped';
};

export type ShadowRun = {
  skipped: boolean;
  at: string;
  query: string;
  ownerQq: string;
  ownerReady: boolean;
  targets: FlowTarget[];
  poolSize: number;
  hits: number;
  pass: number;
  bySubject: Record<string, number>;
  byLayer: Record<string, number>;
  /** 按来源计数（`src.source`，空记 `(none)`）—— 来源≠归属，和 bySubject 分开看 */
  bySource: Record<string, number>;
  /** 外部来源（starpost）条数：台账里单列，不写成行（R-c） */
  external: number;
  /** 放行集合里主体是 other、却流向别处的条数 —— 必须 0，闸门出口的泄漏探针（R-b） */
  crossLeak: number;
  dropped: Record<string, number>;
  rows: ShadowDecision[];
  ms: number;
  echoOldKept?: number;
  echoNewKept?: number;
};

function emptySubjects(): Record<string, number> {
  return { owner: 0, group: 0, other: 0, unknown: 0 };
}
function emptyLayers(): Record<string, number> {
  return { L1: 0, L2: 0, L3: 0 };
}

/**
 * 跑一次影子召回。**纯读**：只用传入的 entries 数组，不读盘、不写盘。
 * 同一个 (entries, query, targetChats, ownerQq) 必须给出同一个结果 —— 便于 R3 负测复跑。
 */
export function runShadowRecall(input: ShadowRecallInput): ShadowRun {
  const sc = normalizeShadowConfig(input.shadow);
  const at = new Date(input.now ?? Date.now()).toISOString();
  const ownerQq = resolveOwnerId(input.ownerQq);
  const targets = targetsOf(input.targetChats || [], ownerQq, input.aliases);
  const base: ShadowRun = {
    skipped: true,
    at,
    query: String(input.query || ''),
    ownerQq,
    ownerReady: !!ownerQq,
    targets,
    poolSize: 0,
    hits: 0,
    pass: 0,
    bySubject: emptySubjects(),
    byLayer: emptyLayers(),
    bySource: {},
    external: 0,
    crossLeak: 0,
    dropped: {},
    rows: [],
    ms: 0,
  };
  if (!sc.enabled) return base;

  const t0 = Date.now();
  const rc = input.recall || {};
  const index = input.index || buildSearchIndex(input.entries);
  const entriesById = new Map<string, Entry>();
  for (const e of input.entries) entriesById.set(String(e.id), e);

  let hits: Hit[] = [];
  let poolSize = 0;
  if (!input.projectionOnly) {
    const rr = recallReranked(input.entries, base.query, {
      index,
      poolTopK: Number(rc.poolTopK ?? 12),
      covMin: Number(rc.covMin ?? 0.25),
      covMode: rc.covMode === 'rank' ? 'rank' : 'filter',
      covScore: Math.max(0, Math.min(1, Number(rc.covScore ?? 0))),
      gatePool: Math.max(0, Number(rc.gatePool ?? 0)),
      exactLookup: rc.exactLookup !== false,
      dedupe: Math.max(0, Math.min(1, Number(rc.dedupe ?? 0))),
      cap: Number(rc.cap ?? 2),
      stripEcho: rc.stripEcho !== false,
      within: rc.within,
    });
    hits = rr.hits;
    poolSize = rr.poolSize;
  }

  const gateBase: Omit<GateOpts, 'echoRecentScope'> = {
    query: base.query,
    chat: input.targetChats?.[0] || '',
    now: input.now,
    entries: input.entries as Iterable<Entry>,
    echoWindowMin: Number(rc.echoWindowMin ?? 10),
    minShared: Number(rc.minShared ?? 2),
    crossChat: rc.crossChat === true,
    aliases: input.aliases,
    ownerQq,
    dfMaxCount: Number(rc.dfMaxCount ?? 8),
    minScore: Number(rc.minScore ?? 0.3),
    topK: Number(rc.topK ?? 3),
  };

  // 闸门一次算两种回声口径：生产现在配的是 'query'（旧口径），新默认是 'hit'。
  // 两个都跑，才能给 R3/召回口径之争一份「同一批候选、只换这一个参数」的对照证据。
  const gateNew = gateHits(hits, { ...gateBase, echoRecentScope: 'hit' });
  const gateOld = sc.echoProbe ? gateHits(hits, { ...gateBase, echoRecentScope: 'query' }) : null;
  const keptNew = new Set(gateNew.kept.map((h) => String(h.id)));
  const keptOld = gateOld ? new Set(gateOld.kept.map((h) => String(h.id))) : null;

  const rows: ShadowDecision[] = [];
  for (const h of hits) {
    const e = entriesById.get(String(h.id));
    const projection = projectEntry(
      e || ({ id: h.id, text: h.text, t: h.t, src: h.src, level: h.level } as unknown as Entry),
      { ownerQq, aliases: input.aliases },
    );
    const reasons: string[] = [];
    let pass = true;
    if (!ownerQq) {
      pass = false;
      reasons.push('owner-unknown');
    }
    const flow = mayFlow(e || ({ src: h.src } as unknown as Entry), targets, ownerQq, input.aliases);
    if (!flow.ok) {
      pass = false;
      reasons.push('flow:' + flow.why);
    }
    const inNew = keptNew.has(String(h.id));
    if (!inNew) {
      pass = false;
      reasons.push('gate:new');
    }
    base.bySubject[projection.subject] = (base.bySubject[projection.subject] || 0) + 1;
    base.byLayer[projection.layer] = (base.byLayer[projection.layer] || 0) + 1;
    base.bySource[projection.source || '(none)'] = (base.bySource[projection.source || '(none)'] || 0) + 1;
    if (projection.external) base.external++;
    for (const r of reasons) base.dropped[r] = (base.dropped[r] || 0) + 1;
    if (pass) base.pass++;
    // 泄漏探针（R-b）：别人的私聊被放行、目标里却没有这个 other 场子 —— 必须一直是 0
    if (pass && projection.subject === 'other' && !targets.some((t) => t.key === projection.key)) base.crossLeak++;
    rows.push({
      id: projection.id,
      pass,
      reasons,
      final: Number((h as unknown as { final?: number }).final ?? 0),
      projection,
      ...(keptOld ? { echoOld: keptOld.has(String(h.id)) ? ('kept' as const) : ('dropped' as const) } : {}),
      echoNew: inNew ? ('kept' as const) : ('dropped' as const),
    });
  }

  return {
    ...base,
    skipped: false,
    poolSize,
    hits: hits.length,
    rows: rows.slice(0, sc.maxRows),
    ms: Date.now() - t0,
    ...(keptOld ? { echoOldKept: keptOld.size, echoNewKept: keptNew.size } : {}),
  };
}

/**
 * 轻量投影：**不重跑检索**，只把生产这一轮已经算出来的 `strong` 命中逐条过一遍
 * 「主体 × 形态 × 目标」矩阵。给线上自动回想挂影子用 —— 每条命中 O(1)，
 * 不进检索、不进 embedding、不写生产文件，只在 enabled 时追加一行台账。
 *
 * 返回结构与 `runShadowRecall` 对齐，便于同一个汇总函数吃两种输入。
 */
export function projectHits(input: {
  /** 本轮消息原文（只进台账，不参与判定） */
  query?: string;
  hits: Hit[];
  entries?: Iterable<Entry>;
  targetChats: readonly string[];
  ownerQq: string;
  aliases?: ChatAlias;
  gate?: { kept: string[]; droppedEcho: number; droppedNoise: number; droppedPersona: number; droppedCrossChat: number };
  now?: number;
  shadow?: Partial<ShadowConfig>;
}): ShadowRun {
  const sc = normalizeShadowConfig(input.shadow);
  const ownerQq = resolveOwnerId(input.ownerQq);
  const targets = targetsOf(input.targetChats || [], ownerQq, input.aliases);
  const base: ShadowRun = {
    skipped: true,
    at: new Date(input.now ?? Date.now()).toISOString(),
    query: String(input.query || '').slice(0, 300),
    ownerQq,
    ownerReady: !!ownerQq,
    targets,
    poolSize: 0,
    hits: 0,
    pass: 0,
    bySubject: emptySubjects(),
    byLayer: emptyLayers(),
    bySource: {},
    external: 0,
    crossLeak: 0,
    dropped: {},
    rows: [],
    ms: 0,
  };
  if (!sc.enabled) return base;
  const byId = new Map<string, Entry>();
  for (const e of input.entries || []) byId.set(String(e.id), e);
  const kept = input.gate ? new Set(input.gate.kept.map(String)) : null;
  const rows: ShadowDecision[] = [];
  for (const h of input.hits) {
    const e = byId.get(String(h.id));
    const projection = projectEntry(
      e || ({ id: h.id, text: h.text, t: h.t, src: h.src, level: h.level } as unknown as Entry),
      { ownerQq, aliases: input.aliases },
    );
    const reasons: string[] = [];
    let pass = true;
    if (!ownerQq) {
      pass = false;
      reasons.push('owner-unknown');
    }
    const flow = mayFlow(e || ({ src: h.src } as unknown as Entry), targets, ownerQq, input.aliases);
    if (!flow.ok) {
      pass = false;
      reasons.push('flow:' + flow.why);
    }
    if (kept && !kept.has(String(h.id))) {
      pass = false;
      reasons.push('gate');
    }
    base.bySubject[projection.subject] = (base.bySubject[projection.subject] || 0) + 1;
    base.byLayer[projection.layer] = (base.byLayer[projection.layer] || 0) + 1;
    base.bySource[projection.source || '(none)'] = (base.bySource[projection.source || '(none)'] || 0) + 1;
    if (projection.external) base.external++;
    for (const r of reasons) base.dropped[r] = (base.dropped[r] || 0) + 1;
    if (pass) base.pass++;
    // 泄漏探针（R-b）：别人的私聊被放行、目标里却没有这个 other 场子 —— 必须一直是 0
    if (pass && projection.subject === 'other' && !targets.some((t) => t.key === projection.key)) base.crossLeak++;
    rows.push({
      id: projection.id,
      pass,
      reasons,
      final: Number((h as unknown as { final?: number }).final ?? 0),
      projection,
    });
  }
  return { ...base, skipped: false, hits: input.hits.length, rows: rows.slice(0, sc.maxRows) };
}

/* ── 台账 ───────────────────────────────────────────────────────────────── */

/**
 * 一条台账 = 一次影子召回一行（行内带逐条决策，便于 grep 单条 id 复盘）。
 *
 * R-c（台账过滤）：外部来源（starpost 等）的命中**只计数、不落行** —— 它们是
 * 别人/外部的内容，回填后也带 canon ownerId，落进台账会让人按 ownerId 误认成
 * 主人自己的记忆。要看外部行做调试就显式传 `{ includeExternal: true }`。
 */
export function shadowAuditRecord(run: ShadowRun, opts?: { includeExternal?: boolean }): Record<string, unknown> {
  const rows = opts?.includeExternal === true ? run.rows : run.rows.filter((r) => !r.projection.external);
  return {
    v: 1,
    at: run.at,
    kind: 'shadow-recall',
    skipped: run.skipped,
    query: run.query.slice(0, 120),
    ownerQq: run.ownerQq ? run.ownerQq.slice(0, 3) + '***' : '',
    ownerReady: run.ownerReady,
    targets: run.targets.map((t) => ({ chat: t.chat, key: t.key, subject: t.subject })),
    poolSize: run.poolSize,
    hits: run.hits,
    pass: run.pass,
    bySubject: run.bySubject,
    byLayer: run.byLayer,
    bySource: run.bySource,
    external: run.external,
    /** 被台账过滤掉的外部行数（external 是全量计数，这里只算 rows 里被滤掉的） */
    externalRowsDropped: run.rows.length - rows.length,
    crossLeak: run.crossLeak,
    dropped: run.dropped,
    echoOldKept: run.echoOldKept,
    echoNewKept: run.echoNewKept,
    ms: run.ms,
    rows,
  };
}

/** 追加一行台账。调用方负责只在 shadow.enabled 时调用。 */
export function appendShadowAudit(memoryDir: string, run: ShadowRun): string {
  const dir = shadowDir(memoryDir);
  mkdirSync(dir, { recursive: true });
  const file = shadowAuditFile(memoryDir);
  appendFileSync(file, JSON.stringify(shadowAuditRecord(run)) + '\n', 'utf8');
  return file;
}

/* ── 基线盘点（P0-4 的"基线记录"） ──────────────────────────────────────── */

export type Baseline = {
  at: string;
  ownerQq: string;
  total: number;
  visible: number;
  hidden: number;
  invalid: number;
  bySubject: Record<string, number>;
  byLayer: Record<string, number>;
  /** 单一主人在库里的私聊条数（"私聊"），与"孤儿"（无 src.chat）分开记 */
  privateOwner: number;
  orphan: number;
  /** 主体 unknown（含 L2a 的标题假场子 `n<名字>`） */
  unknownScope: number;
  /** 其中 batch=l2a 的条数 + 其 chatKey 去重数量 —— 这是"标题假场子"的规模证据 */
  l2aFakeChatKey: { entries: number; chatKeys: number };
  ownerIdMissing: number;
  ownerIdWrong: number;
  /**
   * 主体是 owner、但说话人（`src.senderId`）不是主人 —— 换成 id 对 id 的判法（R-b）。
   * **不读 ownerId**：回填后 ownerId 恒等于 ownerQq，拿它判必然假绿。
   */
  subjectSenderMismatch: number;
  /**
   * 主体是 other 的条数（别人的私聊，快照 478）。回填前后**必须保持不变**，
   * 这是 privacy.ts `canTranscribe` 收紧后「没被合法化」的机器证据。
   */
  otherPrivateUnderOwner: number;
  /** 按来源计数（`src.source`）；来源≠归属，和 bySubject 分开看 */
  bySource: Record<string, number>;
  /** 外部来源条数（starpost，快照 78）：不是主人说的，导出/检索不许按 ownerId 认领 */
  external: number;
  /** 外部来源里「已经带上 canon ownerId」的条数 —— 回填后这些最容易被 ownerId 口径误认 */
  externalOwned: number;
  crossBoundary: number;
};

/** 全库盘点：只读一遍 entries 数组，输出 P0-4 要求的那组基线数字 */
export function baselineOf(entries: Entry[], ctx: ProjectionCtx & { now?: number }): Baseline {
  const b: Baseline = {
    at: new Date(ctx.now ?? Date.now()).toISOString(),
    ownerQq: resolveOwnerId(ctx.ownerQq),
    total: entries.length,
    visible: 0,
    hidden: 0,
    invalid: 0,
    bySubject: emptySubjects(),
    byLayer: emptyLayers(),
    privateOwner: 0,
    orphan: 0,
    unknownScope: 0,
    l2aFakeChatKey: { entries: 0, chatKeys: 0 },
    ownerIdMissing: 0,
    ownerIdWrong: 0,
    subjectSenderMismatch: 0,
    otherPrivateUnderOwner: 0,
    bySource: {},
    external: 0,
    externalOwned: 0,
    crossBoundary: 0,
  };
  const fakeKeys = new Set<string>();
  for (const e of entries) {
    const p = projectEntry(e, ctx);
    if (p.hidden) b.hidden++;
    if (p.invalid) b.invalid++;
    if (!p.hidden && !p.invalid) b.visible++;
    b.bySubject[p.subject] = (b.bySubject[p.subject] || 0) + 1;
    b.byLayer[p.layer] = (b.byLayer[p.layer] || 0) + 1;
    b.bySource[p.source || '(none)'] = (b.bySource[p.source || '(none)'] || 0) + 1;
    if (!p.chat) b.orphan++;
    if (p.subject === 'owner' && p.chat && !p.key.startsWith('pet')) b.privateOwner++;
    if (p.subject === 'unknown' && p.chat) b.unknownScope++;
    if (p.batch === 'l2a' && p.subject === 'unknown') {
      b.l2aFakeChatKey.entries++;
      fakeKeys.add(p.key);
    }
    if (!p.ownerId) b.ownerIdMissing++;
    else if (b.ownerQq && p.ownerId !== b.ownerQq) b.ownerIdWrong++;
    if (p.subject === 'other') b.otherPrivateUnderOwner++;
    // 说话人 ≠ 主人：只认 src.senderId，不认 ownerId（回填后是常量）也不认昵称（证伪过）
    const senderId = String((e as any)?.src?.senderId ?? '');
    if (p.subject === 'owner' && b.ownerQq && senderId && senderId !== b.ownerQq) b.subjectSenderMismatch++;
    if (p.external) {
      b.external++;
      if (p.ownerIdOk) b.externalOwned++;
    }
    // 跨边界：主体与"能看到的场子"不符的条数（这里按 key 命名空间统计，不含 owner 号时 unknown 全算）
    if (p.subject === 'unknown' && p.layer !== 'L3') b.crossBoundary++;
  }
  b.l2aFakeChatKey.chatKeys = fakeKeys.size;
  return b;
}
