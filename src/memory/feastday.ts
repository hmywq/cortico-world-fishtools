import { relative, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { experienceFile, planExperienceAppend, type ExperienceRecord } from './experience.ts';
import { commitFileSet, readFileSet, withFileSetTransaction } from './file-set.ts';
import { sha256, transactEntries, type Snapshot } from './txn.ts';

export interface FeastPlanItem {
  start: string;
  end: string;
  activity: string;
  location: string;
  detail: string;
}

export interface FeastConfirmedFact {
  ts: string;
  kind: 'action' | 'other';
  source: string;
  text: string;
  ref?: string;
}

export interface FeastSimulatedMoment {
  ts: string;
  source: string;
  text: string;
  segment?: string;
  ref: string;
}

export interface FeastDayView {
  date: string;
  updatedAt: number;
  plan: {
    dayType: string;
    title: string;
    mood: string;
    items: FeastPlanItem[];
    source: string;
  };
  simulated: FeastSimulatedMoment[];
  confirmed: FeastConfirmedFact[];
  unconfirmed: FeastPlanItem[];
  summaryRef: string;
  summaryVersion: 1;
  summaryText?: string;
  summaryWritten?: boolean;
}

export interface FeastDayOptions {
  timezone?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 240;
/**
 * 与食时（cortico-world-feast）自己用的时区保持一致。
 *
 * 依据：食时 `src/world.js` 里 `this.timezone = opts.timezone || 'Asia/Shanghai'`，
 * Coo 传入的 ctx.timezone 在本机是 +08:00。实测证据：`data/feast/state.json` 的
 * `fired["11:30"] = 1794454219277`（UTC 2026-11-12T03:30Z），只有按东八区才会在
 * 北京 11:30 触发饭点；`feast/life/play-2026-11-12.json` 的 done 同理。
 * 若按 UTC/西八区归日，北京时间早上与中午的两顿饭会被算到前一日。
 * 需要别的时区时传 `options.timezone`。
 */
const DEFAULT_TIMEZONE = 'Asia/Shanghai';

function localDay(ms: number, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
    const y = parts.find((x) => x.type === 'year')?.value;
    const m = parts.find((x) => x.type === 'month')?.value;
    const d = parts.find((x) => x.type === 'day')?.value;
    return y && m && d ? `${y}-${m}-${d}` : '';
  } catch { return new Date(ms).toISOString().slice(0, 10); }
}

function text(value: unknown, max = MAX_TEXT): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function requireDate(value: unknown): string {
  if (!validDate(value)) throw new Error('日期必须是有效的 YYYY-MM-DD');
  return value;
}

function dayOf(value: unknown, timezone = DEFAULT_TIMEZONE): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = value < 10_000_000_000 ? value * 1000 : value;
    return localDay(n, timezone);
  }
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (validDate(s)) return s;
  const n = Number(s);
  if (Number.isFinite(n)) return dayOf(n, timezone);
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? localDay(parsed, timezone) : '';
}

function isoTs(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = value < 10_000_000_000 ? value * 1000 : value;
    try { return new Date(n).toISOString(); } catch { /* fall through */ }
  }
  return `${fallback}T00:00:00.000Z`;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function decodeObject(snapshot: Snapshot & { committedRevision: string }, strict: boolean): Record<string, unknown> {
  if (snapshot.committedRevision === 'missing') return {};
  try {
    if (!Buffer.from(snapshot.raw, 'utf8').equals(snapshot.rawBytes)) throw Error('UTF8');
    const value = JSON.parse(snapshot.raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('OBJECT');
    return value;
  } catch {
    if (strict) throw Error('FEAST_SOURCE_CORRUPT');
    return {};
  }
}

const companionRoot = (memoryDir: string): string => resolve(memoryDir, '..', '..');
const memberPath = (root: string, file: string): string => relative(root, file).split(String.fromCharCode(92)).join('/');

/** Capture cooperating sources under the common ancestor, including recovery. */
function captureDay(memoryDir: string, date: string, strict: boolean, includeExperience = false) {
  const root = companionRoot(memoryDir), feast = resolveFeastDataDir(memoryDir);
  const files = [ledgerFile(memoryDir, date), join(feast, 'life', `${date}.json`), join(feast, 'life', `play-${date}.json`), join(feast, 'state.json')];
  if (includeExperience) files.push(experienceFile(memoryDir));
  const paths = files.map(file => memberPath(root, file));
  const snapshots = readFileSet({ directory: root, paths });
  const [existing, planRaw, playRaw, stateRaw] = snapshots.slice(0, 4).map((snapshot, index) => decodeObject(snapshot, index === 0 || strict));
  for (const key of ['simulated', 'confirmed']) {
    if (existing[key] === undefined) continue;
    if (!Array.isArray(existing[key]) || (existing[key] as unknown[]).some(value => {
      const row = object(value);
      return typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts)) || typeof row.text !== 'string' || !row.text.trim()
        || (key === 'simulated' && (typeof row.ref !== 'string' || !row.ref))
        || (row.kind !== undefined && !['action', 'other'].includes(String(row.kind)));
    })) throw Error('FEAST_HISTORY_CORRUPT');
  }
  return { root, paths, snapshots, existing, planRaw, playRaw, stateRaw };
}

/** Derive the companion data directory using the same two-level convention as world.ts. */
export function resolveFeastDataDir(memoryDir: string): string {
  const dir = String(memoryDir ?? '').trim();
  return dir ? resolve(dir, '..', '..', 'data', 'feast') : '';
}

function derivedDir(memoryDir: string): string {
  const feast = resolveFeastDataDir(memoryDir);
  return feast ? resolve(feast, '..', 'fishtools', 'feast-days') : '';
}

function ledgerFile(memoryDir: string, date: string): string {
  return join(derivedDir(memoryDir), `${date}.json`);
}

function normalizePlan(raw: Record<string, unknown>, date: string): FeastDayView['plan'] {
  const dayType = object(raw.dayType);
  const items = array(raw.items).map((v) => {
    const item = object(v);
    return {
      start: text(item.start, 8), end: text(item.end, 8), activity: text(item.activity, 100),
      location: text(item.location, 80), detail: text(item.detail, 160),
    };
  }).filter((v) => v.activity);
  return {
    dayType: text(dayType.name ?? dayType.id, 40), title: text(raw.title, 100), mood: text(raw.mood, 100),
    items, source: text(raw.source, 40),
  };
}

function normalizeSimulated(value: unknown): FeastSimulatedMoment[] {
  return array(value).map((v) => {
    const x = object(v);
    return { ...x, ts: String(x.ts), source: String(x.source || 'feast'), text: String(x.text), segment: x.segment as string | undefined, ref: String(x.ref) };
  }).filter((v) => v.ts && v.text && v.ref);
}

function normalizeConfirmed(value: unknown): FeastConfirmedFact[] {
  return array(value).map((v) => {
    const x = object(v);
    const kind = x.kind === 'other' ? 'other' : 'action';
    return { ...x, ts: String(x.ts), kind, source: String(x.source || 'feast'), text: String(x.text), ref: x.ref as string | undefined };
  }).filter((v) => v.ts && v.text);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function stableRef(parts: unknown[]): string {
  return createHash('sha1').update(parts.map((v) => String(v ?? '')).join('|')).digest('hex').slice(0, 16);
}

function stateFacts(raw: Record<string, unknown>, date: string, timezone = DEFAULT_TIMEZONE): FeastConfirmedFact[] {
  const out: FeastConfirmedFact[] = [];
  for (const v of array(raw.eaten)) {
    const x = object(v);
    if (dayOf(x.at, timezone) !== date) continue;
    const name = text(x.name, 100);
    if (!name) continue;
    const flags = [x.by === 'owner' ? '主人喂的' : '自己吃的', x.bite === true ? '一口' : '', x.miss === true ? '不太合口味' : ''].filter(Boolean).join('，');
    out.push({ ts: isoTs(x.at, date), kind: 'action', source: 'feast.state', text: `吃了：${name}${flags ? `（${flags}）` : ''}`, ref: `feast:eat:${stableRef([x.at, x.id, name, x.bite, x.by])}` });
  }
  for (const v of array(raw.reactions)) {
    const x = object(v);
    if (dayOf(x.at, timezone) !== date) continue;
    const name = text(x.name, 100);
    const note = text(x.note, 180);
    const liked = x.liked === true ? '喜欢' : x.liked === false ? '不喜欢' : '';
    if (!name && !note) continue;
    out.push({ ts: isoTs(x.at, date), kind: 'other', source: 'feast.state', text: `对${name || '这道菜'}的反应：${[liked, note].filter(Boolean).join('，') || '已记录反应'}`, ref: `feast:reaction:${stableRef([x.at, x.id, name, x.liked, note])}` });
  }
  return out;
}

function playFacts(raw: Record<string, unknown>, date: string, timezone = DEFAULT_TIMEZONE): FeastConfirmedFact[] {
  return array(raw.done).map((v) => {
    const x = object(v);
    if (dayOf(x.at, timezone) !== date) return null;
    const activity = text(x.activity, 120);
    if (!activity) return null;
    const note = text(x.note, 160);
    return { ts: isoTs(x.at, date), kind: 'action' as const, source: 'feast.play', text: `做了：${activity}${note ? `（${note}）` : ''}`, ref: `feast:play:${stableRef([x.at, activity, note])}` };
  }).filter((v): v is FeastConfirmedFact => Boolean(v));
}

function dedupe<T extends { ref?: string; ts: string; text: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = row.ref || `${row.ts}|${row.text}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

function unconfirmedPlan(plan: FeastDayView['plan'], confirmed: FeastConfirmedFact[]): FeastPlanItem[] {
  const hay = confirmed.map((x) => x.text).join(' ');
  return plan.items.filter((item) => !hay.includes(item.activity));
}

function makeView(capture: ReturnType<typeof captureDay>, date: string, timezone = DEFAULT_TIMEZONE): FeastDayView {
  const { existing, planRaw, playRaw, stateRaw } = capture;
  const plan = normalizePlan(planRaw, date);
  const history = normalizeConfirmed(existing.confirmed);
  const fresh = [...playFacts(playRaw, date, timezone), ...stateFacts(stateRaw, date, timezone)].map(fact => ({ ...history.find(old => old.ref === fact.ref), ...fact }));
  const confirmed = dedupe([...fresh, ...history])
    .sort((a, b) => a.ts.localeCompare(b.ts) || a.text.localeCompare(b.text));
  const simulated = normalizeSimulated(existing.simulated)
    .sort((a, b) => a.ts.localeCompare(b.ts) || a.ref.localeCompare(b.ref));
  return {
    ...existing, date, updatedAt: Date.now(), plan, simulated, confirmed,
    unconfirmed: unconfirmedPlan(plan, confirmed),
    summaryRef: `feast-day:${date}`, summaryVersion: 1,
    summaryText: typeof existing.summaryText === 'string' ? existing.summaryText : undefined,
    summaryWritten: existing.summaryWritten === true,
  };
}

export function feastDateOf(value: unknown, timezone = DEFAULT_TIMEZONE): string {
  return dayOf(value, timezone);
}

export function feastDateNow(timezone = DEFAULT_TIMEZONE): string {
  return localDay(Date.now(), timezone);
}

export function feastDatePrevious(timezone = DEFAULT_TIMEZONE): string {
  const today = feastDateNow(timezone);
  const parts = today.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return '';
  return localDay(Date.UTC(parts[0], parts[1] - 1, parts[2], 12) - 86_400_000, timezone);
}

export function readFeastDay(memoryDir: string, date: string, options: FeastDayOptions = {}): FeastDayView {
  const valid = requireDate(date);
  return withFileSetTransaction(companionRoot(memoryDir), () => makeView(captureDay(memoryDir, valid, false), valid, options.timezone ?? DEFAULT_TIMEZONE));
}

export function recordFeastMoment(memoryDir: string, event: Record<string, unknown>, options: FeastDayOptions = {}): number {
  if (String(event?.type ?? '') !== 'feast.life.moment') return 0;
  const timezone = options.timezone ?? DEFAULT_TIMEZONE;
  const date = dayOf(event?.ts, timezone);
  if (!validDate(date)) return 0;
  const momentText = text(event?.text);
  if (!momentText) return 0;
  const meta = object(event?.meta);
  const ref = `feast:moment:${stableRef([date, event.ts, momentText, stableJson(meta)])}`;
  return withFileSetTransaction(companionRoot(memoryDir), () => {
    const capture = captureDay(memoryDir, date, true);
    const view = makeView(capture, date, timezone);
    if (view.simulated.some((x) => x.ref === ref)) return 0;
    view.simulated.push({ ts: isoTs(event.ts, date), source: text(event.source, 40) || 'feast', text: momentText, segment: text(meta.segment, 40) || undefined, ref });
    view.summaryWritten = false; view.summaryText = undefined;
    transactEntries(ledgerFile(memoryDir, date), () => ({ raw: JSON.stringify(view, null, 2) + '\n' }), { expectRevision: capture.snapshots[0].revision });
    return 1;
  });
}

export function confirmedExperiences(view: FeastDayView): FeastConfirmedFact[] {
  return view.confirmed.map((v) => ({ ...v }));
}

export function feastSummaryText(view: FeastDayView): string {
  const facts = view.confirmed.map((x) => x.text);
  const simulated = view.simulated.map((x) => x.text);
  const plan = view.unconfirmed.map((x) => `${x.start}-${x.end} ${x.activity}`);
  const parts = [`食时日总结 ${view.date}。`];
  if (facts.length) parts.push(`已确认：${facts.join('；')}。`);
  if (simulated.length) parts.push(`模拟时段：${simulated.join('；')}。`);
  if (plan.length) parts.push(`原计划但未确认完成：${plan.join('；')}。`);
  return parts.join('');
}


export function renderFeastDay(view: FeastDayView, detail = false): string {
  const lines = [`【食时日账 ${view.date}】`];
  lines.push(`已确认：${view.confirmed.length ? view.confirmed.map((x) => x.text).join('；') : '暂无确认记录'}`);
  lines.push(`模拟时段：${view.simulated.length ? view.simulated.map((x) => x.text).join('；') : '暂无模拟记录'}`);
  if (view.summaryWritten || view.summaryText) lines.push(`日总结：${view.summaryText || feastSummaryText(view)}`);
  if (detail && view.plan.items.length) lines.push(`原计划/未确认：${view.unconfirmed.length ? view.unconfirmed.map((x) => `${x.start}-${x.end} ${x.activity}`).join('；') : '计划均有对应记录或暂无未确认项'}`);
  else lines.push(`原计划/未确认：${view.unconfirmed.length} 项未找到完成证据`);
  return lines.join('\n').slice(0, detail ? 4000 : 1800);
}

export function settleFeastDay(memoryDir: string, date: string, options: FeastDayOptions = {}): FeastDayView {
  const valid = requireDate(date);
  return withFileSetTransaction(companionRoot(memoryDir), () => {
    const capture = captureDay(memoryDir, valid, true, true);
    const view = makeView(capture, valid, options.timezone ?? DEFAULT_TIMEZONE);
    const facts: Array<Omit<ExperienceRecord, 'id'>> = view.confirmed.map(({ ts, kind, source, text, ref }) => ({ ts, kind, source, text, ref }));
    const experience = planExperienceAppend(capture.snapshots[4], facts);
    view.summaryText = feastSummaryText(view); view.summaryWritten = true;
    // A settled unchanged projection does not manufacture another generation.
    const withoutTime = ({ updatedAt: _time, ...rest }: Record<string, unknown>) => rest;
    if (stableJson(withoutTime(view as unknown as Record<string, unknown>)) === stableJson(withoutTime(capture.existing))) view.updatedAt = Number(capture.existing.updatedAt);
    const proposed = [{ index: 0, bytes: Buffer.from(JSON.stringify(view, null, 2) + '\n') }, { index: 4, bytes: experience.raw }];
    const changes = proposed.filter(({ index, bytes }) => !bytes.equals(capture.snapshots[index].rawBytes)).map(({ index, bytes }) => ({ path: capture.paths[index], expectedRevision: capture.snapshots[index].committedRevision, bytes }));
    if (changes.length) {
      const operationId = 'feast-' + sha256(JSON.stringify(changes.map(change => [change.path, change.expectedRevision, sha256(change.bytes)])));
      commitFileSet({ directory: capture.root, operationId, changes });
    }
    return view;
  });
}
