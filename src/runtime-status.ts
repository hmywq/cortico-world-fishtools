// 运行状态只读汇总：给星图右栏「运行」页用。
//
// 设计原则：
//  - 只读文件，绝不碰 Coo 进程内部（进程里的节拍器/复盘计时器在内存里，由 world 侧另行注入）。
//  - 每个数据源按 mtime 缓存，mtime 没变就不重算（entries 2.3MB，别每 10 秒重扫一遍）。
//  - 拿不到就如实空着，不编数字。

import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface FileFacts {
  /** 文件是否存在 */
  ok: boolean;
  /** 行数（jsonl）或字节数（非 jsonl） */
  lines: number;
  /** 修改时间（毫秒） */
  mtime: number;
  /** 修改时间的 ISO 字符串，前端直接显示 */
  mtimeIso: string;
}

export interface EntryPeek {
  id: string;
  t: string;
  tMs: number;
  region: string;
  speaker: string;
  text: string;
}

export interface SelfCheckRow {
  at: string;
  entryId: string;
  text: string;
}

export interface RuntimeStatus {
  now: number;
  nowIso: string;
  files: Record<string, FileFacts>;
  entries: {
    rows: number;
    visible: number;
    merged: number;
    hidden: number;
    last: EntryPeek | null;
  };
  seen: {
    count: number;
    bySource: Record<string, number>;
    last: { ts: string; source: string; what: string } | null;
  };
  state: {
    mind: { count: number; due: number };
    notes: { count: number };
    summaries: { count: number; lastAt: string };
    goals: { open: number };
  };
  ledger: {
    date: string;
    entries: { lines: number; ok: boolean | null };
    shihai: { lines: number; ok: boolean | null };
    vectors: { lines: number; ok: boolean | null };
  };
  selfcheck: { count: number; latest: SelfCheckRow[] };
  recent: EntryPeek[];
}

export interface DeltaResult {
  since: number;
  maxT: number;
  entries: EntryPeek[];
  seen: Array<{ ts: string; source: string; what: string }>;
}

/** 统一两种时间写法：19 字符本地时间 + 24 字符带 Z 的 UTC */
export function parseT(value: unknown): number {
  if (typeof value === 'number') return value;
  const s = String(value ?? '').trim();
  if (!s) return 0;
  const direct = Date.parse(s);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (!m) return 0;
  const [, y, mo, d, h, mi, se] = m;
  const local = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(se ?? '0'),
  ).getTime();
  return Number.isFinite(local) ? local : 0;
}

function isoOf(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

interface Cached<T> {
  mtime: number;
  size: number;
  value: T;
}

const cache = new Map<string, Cached<unknown>>();

function statOf(file: string): { ok: boolean; lines: number; mtime: number; size: number } {
  if (!existsSync(file)) return { ok: false, lines: 0, mtime: 0, size: 0 };
  try {
    const st = statSync(file);
    return { ok: true, lines: 0, mtime: st.mtimeMs, size: st.size };
  } catch {
    return { ok: false, lines: 0, mtime: 0, size: 0 };
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function linesOf(file: string): string[] {
  const text = readText(file);
  if (!text) return [];
  const rows = text.split('\n');
  if (rows.length && rows[rows.length - 1] === '') rows.pop();
  return rows;
}

/** 带 mtime 缓存的 jsonl 解析（同一文件 mtime 不变则复用） */
function cachedJsonl<T>(file: string, parse: (row: Record<string, unknown>) => T | null): T[] {
  const st = statOf(file);
  if (!st.ok) return [];
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtime && hit.size === st.size) return hit.value as T[];
  const out: T[] = [];
  for (const line of linesOf(file)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const item = parse(raw as Record<string, unknown>);
    if (item) out.push(item);
  }
  cache.set(file, { mtime: st.mtime, size: st.size, value: out });
  return out;
}

function fileFacts(file: string): FileFacts {
  const st = statOf(file);
  return {
    ok: st.ok,
    lines: st.ok ? linesOf(file).length : 0,
    mtime: st.mtime,
    mtimeIso: isoOf(st.mtime),
  };
}

function fileFactsCached(file: string): FileFacts {
  const key = `facts:${file}`;
  const st = statOf(file);
  const hit = cache.get(key);
  if (hit && hit.mtime === st.mtime && hit.size === st.size) return hit.value as FileFacts;
  const facts = fileFacts(file);
  cache.set(key, { mtime: st.mtime, size: st.size, value: facts });
  return facts;
}

function toEntry(row: Record<string, unknown>): EntryPeek | null {
  const id = String(row.id ?? '');
  if (!id) return null;
  if (row.invalid === true || row.hidden === true) return null;
  const t = String(row.t ?? '');
  const src = (row.src ?? {}) as Record<string, unknown>;
  const text = String(row.text ?? '');
  return {
    id,
    t,
    tMs: parseT(t),
    region: String(row.region ?? ''),
    speaker: String(src.speaker ?? ''),
    text: text.length > 120 ? `${text.slice(0, 120)}…` : text,
  };
}

function toEntryRaw(row: Record<string, unknown>): EntryPeek | null {
  const id = String(row.id ?? '');
  if (!id) return null;
  const t = String(row.t ?? '');
  const src = (row.src ?? {}) as Record<string, unknown>;
  return {
    id,
    t,
    tMs: parseT(t),
    region: String(row.region ?? ''),
    speaker: String(src.speaker ?? ''),
    text: String(row.text ?? ''),
  };
}

function readJsonArray(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

function readJsonObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 对 append-only 文件前 N 行做 sha256，和账本基线比（只做前 N 行，和 world.ts 的 headHash 同口径） */
function headHash(file: string, lines: number): string {
  if (!lines) return '';
  const rows = linesOf(file).slice(0, lines);
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

function checkLedger(
  file: string,
  base: Record<string, unknown> | undefined,
): { lines: number; ok: boolean | null } {
  if (!base) return { lines: 0, ok: null };
  const lines = Number(base.lines ?? 0);
  const headHash0 = String(base.headHash ?? '');
  if (!lines || !headHash0) return { lines, ok: null };
  if (!existsSync(file)) return { lines, ok: false };
  try {
    return { lines, ok: headHash(file, lines) === headHash0 };
  } catch {
    return { lines, ok: null };
  }
}

/**
 * 汇总一次运行状态。
 * @param memDir 记忆库目录（workspace/memory）
 * @param dataDir 世界数据目录（data），里面有 fishtools/*.json 与 ledger.json
 */
export function readRuntime(memDir: string, dataDir: string): RuntimeStatus {
  const entriesFile = join(memDir, 'entries.jsonl');
  const edgesFile = join(memDir, 'edges.jsonl');
  const journalFile = join(memDir, 'shihai', 'profiles', 'default', 'journal.jsonl');
  const seenFile = join(memDir, 'seen.jsonl');
  const annFile = join(memDir, 'annotations.jsonl');
  const ft = join(dataDir, 'fishtools');

  const entriesRaw = cachedJsonl(entriesFile, toEntryRaw);
  const visible = entriesRaw;
  const allRows = (() => {
    // 统计 rows / merged / hidden 需要全量（含 invalid/hidden），另存一份不缓存的重口径
    const st = statOf(entriesFile);
    const key = `entryCounts:${entriesFile}`;
    const hit = cache.get(key);
    if (hit && hit.mtime === st.mtime && hit.size === st.size) {
      return hit.value as { rows: number; merged: number; hidden: number };
    }
    let rows = 0;
    let merged = 0;
    let hidden = 0;
    for (const line of linesOf(entriesFile)) {
      if (!line.trim()) continue;
      rows += 1;
      if (line.includes('"invalid":true')) merged += 1;
      if (line.includes('"hidden":true')) hidden += 1;
    }
    const v = { rows, merged, hidden };
    cache.set(key, { mtime: st.mtime, size: st.size, value: v });
    return v;
  })();

  const recent = visible
    .slice()
    .sort((a, b) => (b.tMs - a.tMs) || String(b.id).localeCompare(String(a.id)))
    .slice(0, 20)
    .map((e) => ({
      id: e.id,
      t: e.t,
      tMs: e.tMs,
      region: e.region,
      speaker: e.speaker,
      text: e.text.length > 120 ? `${e.text.slice(0, 120)}…` : e.text,
    }));

  const seenRows = cachedJsonl(seenFile, (row) => {
    const ts = String(row.ts ?? '');
    if (!ts) return null;
    return {
      ts,
      source: String(row.source ?? ''),
      what: String(row.what ?? ''),
    };
  });
  const bySource: Record<string, number> = {};
  for (const s of seenRows) bySource[s.source || '未知'] = (bySource[s.source || '未知'] ?? 0) + 1;
  const seenLast = seenRows.length ? seenRows[seenRows.length - 1] : null;

  const anns = cachedJsonl(annFile, (row) => {
    const kind = String(row.kind ?? '');
    if (kind !== '自检') return null;
    const at = String(row.at ?? row.ts ?? '');
    return {
      at,
      entryId: String(row.entryId ?? ''),
      text: String(row.text ?? ''),
    };
  });

  const mind = readJsonArray(join(ft, 'mind.json'));
  const notes = readJsonArray(join(ft, 'notes.json'));
  const summaries = readJsonArray(join(ft, 'summaries.json'));
  const goals = readJsonArray(join(ft, 'goals.json'));
  const now = Date.now();
  const due = mind.filter((m) => {
    if (m.doneAt || m.droppedAt) return false;
    const dueAt = parseT(m.dueAt ?? '');
    return dueAt > 0 && dueAt <= now;
  }).length;
  const lastSummary = summaries.reduce(
    (acc, s) => Math.max(acc, parseT(s.createdAt ?? s.toAt ?? '')),
    0,
  );

  const ledgerRaw = readJsonObject(join(ft, 'ledger.json'));
  const baseEntries = (ledgerRaw.entries ?? undefined) as Record<string, unknown> | undefined;
  const baseShihai = (ledgerRaw.shihai ?? undefined) as Record<string, unknown> | undefined;
  const baseVectors = (ledgerRaw.vectors ?? undefined) as Record<string, unknown> | undefined;

  return {
    now,
    nowIso: isoOf(now),
    files: {
      entries: fileFactsCached(entriesFile),
      edges: fileFactsCached(edgesFile),
      journal: fileFactsCached(journalFile),
      seen: fileFactsCached(seenFile),
      annotations: fileFactsCached(annFile),
      mind: fileFactsCached(join(ft, 'mind.json')),
      notes: fileFactsCached(join(ft, 'notes.json')),
      summaries: fileFactsCached(join(ft, 'summaries.json')),
      goals: fileFactsCached(join(ft, 'goals.json')),
      ledger: fileFactsCached(join(ft, 'ledger.json')),
    },
    entries: {
      rows: allRows.rows,
      visible: visible.length,
      merged: allRows.merged,
      hidden: allRows.hidden,
      last: recent.length ? recent[0] : null,
    },
    seen: {
      count: seenRows.length,
      bySource,
      last: seenLast,
    },
    state: {
      mind: { count: mind.filter((m) => !m.doneAt && !m.droppedAt).length, due },
      notes: { count: notes.length },
      summaries: { count: summaries.length, lastAt: isoOf(lastSummary) },
      goals: {
        open: goals.filter((g) => {
          const st = String(g.status ?? 'open');
          return st === 'open' || st === 'doing';
        }).length,
      },
    },
    ledger: {
      date: String(ledgerRaw.date ?? ''),
      entries: checkLedger(entriesFile, baseEntries),
      shihai: checkLedger(journalFile, baseShihai),
      vectors: baseVectors
        ? { lines: Number(baseVectors.lines ?? 0), ok: null }
        : { lines: 0, ok: null },
    },
    selfcheck: {
      count: anns.length,
      latest: anns.slice(-5).reverse(),
    },
    recent,
  };
}

/** 增量：给「增长生灭」用。since 毫秒，返回之后新增的条目与见闻 */
export function readDelta(memDir: string, since: number, limit = 200): DeltaResult {
  const entriesFile = join(memDir, 'entries.jsonl');
  const seenFile = join(memDir, 'seen.jsonl');
  const rows = cachedJsonl(entriesFile, toEntryRaw);
  const fresh = rows.filter((e) => e.tMs > since);
  fresh.sort((a, b) => a.tMs - b.tMs);
  const sliced = fresh.slice(-limit);
  const seenRows = cachedJsonl(seenFile, (row) => {
    const ts = String(row.ts ?? '');
    const tsMs = parseT(ts);
    if (!tsMs) return null;
    return { ts, tsMs, source: String(row.source ?? ''), what: String(row.what ?? '') };
  });
  const freshSeen = seenRows.filter((s) => s.tsMs > since).slice(-limit);
  let maxT = since;
  for (const e of sliced) if (e.tMs > maxT) maxT = e.tMs;
  for (const s of freshSeen) if (s.tsMs > maxT) maxT = s.tsMs;
  return {
    since,
    maxT,
    entries: sliced.map((e) => ({
      id: e.id,
      t: e.t,
      tMs: e.tMs,
      region: e.region,
      speaker: e.speaker,
      text: e.text.length > 120 ? `${e.text.slice(0, 120)}…` : e.text,
    })),
    seen: freshSeen.map((s) => ({ ts: s.ts, source: s.source, what: s.what })),
  };
}
