/**
 * 经历层（2026-11-01，主人点名「必须把你所有经历也全部记进去」）。
 *
 * 和 entries.jsonl 的分工（主人红线：不能混）：
 *   · entries  = **谁说了什么**（有说话人的话）
 *   · experience = **我做过什么 / 我看见什么**（动作、被戳、看过的视频、参与的牌局、见闻）
 *
 * 为什么不塞进 entries：①容量闸 softLimit 8000 / hardLimit 12000，历史经历一次回填就过万，
 * 会把「话」那条线顶到硬闸停摆；②经历没有"说话人"，混进 who-said-what 会污染归属判断。
 *
 * 幂等：id = sha1(ts|kind|text) 前 16 位；同一事件重复扫不会写两遍。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readEntriesSnapshot, transactEntries, TxnError, type Snapshot } from './txn.ts';

export type ExperienceKind = 'action' | 'touch' | 'watch' | 'game' | 'seen' | 'other';

export interface ExperienceRecord {
  id: string;
  ts: string;
  kind: ExperienceKind;
  source: string;
  text: string;
  ref?: string;
}

export function experienceId(ts: string, kind: string, text: string): string {
  return createHash('sha1').update(`${ts}|${kind}|${text}`).digest('hex').slice(0, 16);
}

export function experienceFile(memDir: string): string {
  return join(memDir, 'experience.jsonl');
}

let cache: { file: string; revision: string; rows: ExperienceRecord[] } | null = null;
type StoredExperience = ExperienceRecord & Record<string, unknown>;

function isExperience(value: unknown): value is StoredExperience {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return typeof r.id === 'string' && !!r.id && typeof r.ts === 'string' && Number.isFinite(Date.parse(r.ts))
    && typeof r.text === 'string' && !!r.text.trim() && typeof r.kind === 'string' && !!r.kind
    && typeof r.source === 'string';
}

export function loadExperiences(memDir: string): ExperienceRecord[] {
  const file = experienceFile(memDir);
  const snapshot = readEntriesSnapshot(file);
  if (!cache || cache.file !== file || cache.revision !== snapshot.revision) {
    cache = { file, revision: snapshot.revision, rows: snapshot.entries.filter(isExperience) };
  }
  // A caller may annotate a returned row; that must not modify the cached source.
  return cache.rows.map((row) => ({ ...row }));
}

/** Pure byte-preserving append plan shared by individual and file-set writers. */
export function planExperienceAppend(snapshot: Snapshot, recs: Array<Omit<ExperienceRecord, 'id'>>) {
  const known = new Set(snapshot.entries.filter(isExperience).map((r) => r.id));
  const added: StoredExperience[] = [];
  for (const input of recs) {
    const { ts, kind, source, text, ref } = input;
    const record = { id: experienceId(ts, kind, text), ts, kind, source, text, ref };
    if (!isExperience(record)) throw Error('INVALID_EXPERIENCE');
    if (known.has(record.id)) continue;
    known.add(record.id); added.push(record);
  }
  const base = snapshot.rawBytes;
  const separator = base.length && base.at(-1) !== 10 && added.length ? Buffer.from('\n') : Buffer.alloc(0);
  const suffix = added.length ? Buffer.from(added.map((r) => JSON.stringify(r)).join('\n') + '\n') : Buffer.alloc(0);
  return { raw: Buffer.concat([base, separator, suffix]), value: added.length };
}

/** 追加（自动补 id、跳过已存在），返回真正写入条数。 */
export function appendExperiences(memDir: string, recs: Array<Omit<ExperienceRecord, 'id'>>): number {
  if (!recs.length) return 0;
  const inputs = recs.map(({ ts, kind, source, text, ref }) => ({ ts, kind, source, text, ref }));
  const result = transactEntries(experienceFile(memDir), snapshot => planExperienceAppend(snapshot, inputs));
  cache = null;
  return Number(result.value);
}

function* byteLines(raw: Buffer): Generator<{ line: number; offset: number; bytes: Buffer }> {
  for (let start = 0, line = 1; start < raw.length; line++) {
    const newline = raw.indexOf(10, start), end = newline < 0 ? raw.length : newline + 1;
    yield { line, offset: start, bytes: raw.subarray(start, end) }; start = end;
  }
}
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
function parseRecord(bytes: Buffer): StoredExperience | null {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return null;
  try { const value = JSON.parse(text); return isExperience(value) ? value : null; } catch { return null; }
}

/** Read-only diagnostics; never returns the private body in a bad-line report. */
export function inspectExperiences(memDir: string) {
  const snapshot = readEntriesSnapshot(experienceFile(memDir));
  const badLines = [...byteLines(snapshot.rawBytes)].filter(({ bytes }) => bytes.toString('utf8').trim() && !parseRecord(bytes))
    .map(({ line, offset, bytes }) => ({ line, offset, bytes: bytes.length, sha256: digest(bytes) }));
  return { status: badLines.length ? 'DEGRADED' : 'PASS', revision: snapshot.revision, records: snapshot.entries.filter(isExperience).length, badLines };
}

function nulRecovery(raw: Buffer) {
  const spans = [...byteLines(raw)], known = new Set(spans.map((s) => parseRecord(s.bytes)?.id).filter(Boolean));
  const candidates: Array<{ line: number; offset: number; removedNuls: number; id: string; originalSha256: string; restoredSha256: string }> = [];
  const output: Buffer[] = []; let rejected = 0;
  for (const span of spans) {
    let nuls = 0; while (span.bytes[nuls] === 0) nuls++;
    if (!nuls) { output.push(span.bytes); continue; }
    const restored = span.bytes.subarray(nuls), row = parseRecord(restored);
    if (!row || row.id !== experienceId(row.ts, row.kind, row.text) || known.has(row.id)) {
      rejected++; output.push(span.bytes); continue;
    }
    known.add(row.id); output.push(restored);
    candidates.push({ line: span.line, offset: span.offset, removedNuls: nuls, id: row.id, originalSha256: digest(span.bytes), restoredSha256: digest(restored) });
  }
  return { candidates, recoverable: candidates.length, rejected, raw: Buffer.concat(output) };
}

/** Offline repair primitive, not a model tool. Default is a read-only preview.
 * Applying requires the exact inspected content revision. Keep the receipt and
 * migration snapshot before any production use; this is not a recovery journal. */
export function repairLeadingNulExperiences(memDir: string, opts: { apply?: boolean; expectRevision?: string } = {}) {
  const file = experienceFile(memDir);
  if (!opts.apply) {
    const snapshot = readEntriesSnapshot(file), { raw: _raw, ...report } = nulRecovery(snapshot.rawBytes);
    return { ...report, revision: snapshot.revision, repaired: 0 };
  }
  if (typeof opts.expectRevision !== 'string' || !opts.expectRevision) throw new TxnError('BAD_SNAPSHOT', '修复必须携带预检的内容修订', { file });
  const result = transactEntries(file, (snapshot) => {
    const { raw, ...report } = nulRecovery(snapshot.rawBytes);
    return { raw, value: { ...report, beforeRevision: snapshot.revision } };
  }, { expectRevision: opts.expectRevision });
  cache = null;
  const report = result.value as Omit<ReturnType<typeof nulRecovery>, 'raw'> & { beforeRevision: string };
  return { ...report, revision: result.revision, repaired: report.recoverable };
}

function dayOf(ts: string): string {
  return String(ts || '').slice(0, 10);
}

export interface ExperienceQuery {
  q?: string;
  kind?: string;
  day?: string;
  limit?: number;
}

/** 关键词 / 类型 / 日期检索，按时间倒序。 */
export function searchExperiences(memDir: string, query: ExperienceQuery = {}): ExperienceRecord[] {
  const all = loadExperiences(memDir);
  const q = String(query.q ?? '').trim().toLowerCase();
  const kind = String(query.kind ?? '').trim();
  const day = String(query.day ?? '').trim();
  const limit = Math.max(1, Math.min(500, Number(query.limit) || 40));
  const hit = all.filter((r) => {
    if (kind && r.kind !== kind) return false;
    if (day && dayOf(r.ts) !== day) return false;
    if (q && !`${r.text} ${r.source}`.toLowerCase().includes(q)) return false;
    return true;
  });
  return hit.sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, limit);
}

export function experienceStats(memDir: string): { total: number; byKind: Record<string, number>; days: number; first?: string; last?: string } {
  const all = loadExperiences(memDir);
  const byKind: Record<string, number> = {};
  const days = new Set<string>();
  for (const r of all) {
    byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    const d = dayOf(r.ts);
    if (d) days.add(d);
  }
  const sorted = all.map((r) => r.ts).sort();
  return { total: all.length, byKind, days: days.size, first: sorted[0], last: sorted[sorted.length - 1] };
}

export function formatExperiences(rows: ExperienceRecord[]): string {
  if (!rows.length) return '（没有匹配的经历）';
  return rows
    .map((r) => `· ${String(r.ts).replace('T', ' ').slice(0, 19)} 〔${r.kind}〕${String(r.text ?? '').slice(0, 300)}${r.ref ? ` (${r.ref})` : ''}`)
    .join('\n') +
    (rows.some((r) => String(r.text ?? '').length > 300)
      ? '\n（有 ' + rows.filter((r) => String(r.text ?? '').length > 300).length + ' 条正文超过 300 字已截断；要看全：原文在 memory/experience.jsonl（按 id 定位），或用 fish_shihai(action="experience")(action=search, kind=… / day=… / q=…) 收窄后逐条查）'
      : '');
}
