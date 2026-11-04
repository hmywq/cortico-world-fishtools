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
import { existsSync, readFileSync, appendFileSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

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

let cache: { file: string; mtimeMs: number; rows: ExperienceRecord[] } | null = null;

export function loadExperiences(memDir: string): ExperienceRecord[] {
  const file = experienceFile(memDir);
  if (!existsSync(file)) return [];
  try {
    const mtimeMs = Number(statSync(file).mtimeMs) || 0;
    if (cache && cache.file === file && cache.mtimeMs === mtimeMs) return cache.rows;
    const rows: ExperienceRecord[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const r = JSON.parse(s) as ExperienceRecord;
        if (r && r.ts && r.text) rows.push(r);
      } catch {
        /* 坏行跳过 */
      }
    }
    cache = { file, mtimeMs, rows };
    return rows;
  } catch {
    return [];
  }
}

/** 追加（自动补 id、跳过已存在），返回真正写入条数。 */
export function appendExperiences(memDir: string, recs: Array<Omit<ExperienceRecord, 'id'>>): number {
  const file = experienceFile(memDir);
  const known = new Set(loadExperiences(memDir).map((r) => r.id));
  const out: string[] = [];
  for (const r of recs) {
    const id = experienceId(r.ts, r.kind, r.text);
    if (known.has(id)) continue;
    known.add(id);
    out.push(JSON.stringify({ id, ts: r.ts, kind: r.kind, source: r.source, text: r.text, ref: r.ref } satisfies ExperienceRecord));
  }
  if (!out.length) return 0;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, out.join('\n') + '\n', 'utf8');
  cache = null;
  return out.length;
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
