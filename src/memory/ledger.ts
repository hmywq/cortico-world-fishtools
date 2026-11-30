import { readArchiveSnapshot } from './cold-archive.ts';
import { withFileSetTransaction, readFileSet, commitFileSet } from './file-set.ts';
import { revisionOf, snapshotFromBytes, transactEntries, withLockedFiles } from './txn.ts';
import { gunzipSync } from 'node:zlib';
import { mutateEmotions, emotionSpans } from './emotion2.ts';
/**
 * ledger.ts —— 只追加台账的轮转 + 记忆目录卫生（2026-11-06，P0 止血第②刀）
 *
 * 三个问题，一份实现：
 *   ① **台账只涨不轮转**：`ingest-judge.jsonl` 8.8MB / `ingest-gate.jsonl` 3.7MB /
 *      `retrieve.jsonl` 2.3MB / `decisions.jsonl` 1.8MB，全是 append-only，没有上限。
 *      轮转规则：**按天 + 按大小**（任一触发），旧段改名进 `ledger-archive/`，
 *      超过 keep 份的再挪进 `ledger-archive/older/`（只搬不删，随时能翻）。
 *   ② **孤儿 emotion id**：`emotions.jsonl` 里有大量 id 在 `entries.jsonl` 里已经不存在
 *      （2026-11-06 实测 16,593 行里 7,770 行是孤儿 = 46.8%）。这些行只占体积、永远读不到，
 *      清掉之前**先备份**，坏行也一并计数。
 *   ③ **废弃备份堆在 memory 目录**：`*.bak-*` 42.9MB + `.bak-rebuild-*` 84.8MB +
 *      `.backup/` 2.7MB ≈ 130MB，全都不是活数据。搬到 memory 目录外的
 *      `<backup-dir>/fishtools-memory-cleanup-<日期>/`，留 MANIFEST + 恢复说明。
 *
 * 红线：
 *   · 只动上面点名的台账 / sidecar / 备份；**绝不碰 entries.jsonl 正文**（只读 id 集合）。
 *   · 轮转 = 改名搬家，**不删**；清理 = 先备份再重写，备份失败就不写。
 *   · 纯 node:fs，无第三方依赖，单测可直接 import。
 */
import {
  existsSync,
  statSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地日期 YYYY-MM-DD（台账按本地日切，不看 UTC）。 */
export function localDay(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function stampOf(now: number): string {
  const d = new Date(now);
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

export interface RotateOptions {
  /** 超过这个字节数就轮转（默认 4MB）。 */
  maxBytes?: number;
  /** 跨天也轮转（默认 true）。 */
  byDay?: boolean;
  /** 旧段放哪（默认同目录 ledger-archive/）。 */
  archiveDir?: string;
  /** archiveDir 里最多留几份，超出的挪到 older/（默认 10；不删）。 */
  keep?: number;
  now?: number;
}

export interface RotateResult {
  file: string;
  rotated: boolean;
  reason: 'size' | 'day' | '';
  fromBytes: number;
  day: string;
  archive?: string;
  movedOlder?: number;
  retentionError?: string;
}

interface RotateState {
  day: string;
  at: string;
}

function statePath(file: string): string {
  return `${file}.rotate.json`;
}

function readRotateState(raw: string, revision: string): RotateState | null {
  if (revision === 'missing') return null;
  let value;
  try { value = JSON.parse(raw); } catch { throw Error('ROTATION_STATE_CORRUPT'); }
  if (!value || typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) throw Error('ROTATION_STATE_CORRUPT');
  return value;
}

/** Completed immutable segments may move within the coordinated root only. */
function pruneArchive(archiveDir: string, basePrefix: string, keep: number): number {
  const parts = readdirSync(archiveDir).filter(name => name.startsWith(basePrefix) && name.endsWith('.jsonl')).sort();
  let moved = 0;
  if (parts.length <= keep) return moved;
  const olderDir = join(archiveDir, 'older');
  mkdirSync(olderDir, { recursive: true });
  if (lstatSync(olderDir).isSymbolicLink()) throw Error('UNSAFE_LEDGER_ARCHIVE');
  for (const name of parts.slice(0, parts.length - keep)) {
    const from = join(archiveDir, name), stat = lstatSync(from);
    if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()) throw Error('UNSAFE_LEDGER_ARCHIVE');
    let to = join(olderDir, name), index = 1;
    while (existsSync(to)) to = join(olderDir, name.replace(/\.jsonl$/, `-${index++}.jsonl`));
    withLockedFiles([from, to], () => { renameSync(from, to); });
    moved++;
  }
  return moved;
}

/** A partial rotation is recovered before any subsequent read or append. */
export function rotateLedgerIfNeeded(file: string, opts: RotateOptions = {}): RotateResult {
  file = resolve(file);
  const root = dirname(file), archiveDir = resolve(opts.archiveDir || join(root, 'ledger-archive'));
  const archiveRelative = relative(root, archiveDir);
  if (!archiveRelative || archiveRelative === '..' || archiveRelative.startsWith('..' + String.fromCharCode(92)) || archiveRelative.startsWith('../') || isAbsolute(archiveRelative)) throw Error('ARCHIVE_OUTSIDE_LEDGER_ROOT');
  return withFileSetTransaction(root, () => {
    const now = opts.now ?? Date.now(), day = localDay(now);
    const maxBytes = Math.max(1024, Number(opts.maxBytes) || 4 * 1024 * 1024);
    const keep = Math.max(1, Number(opts.keep) || 10);
    const [source, state] = readFileSet({ directory: root, paths: [basename(file), basename(statePath(file))] });
    const st = readRotateState(state.raw, state.committedRevision);
    const res: RotateResult = { file, rotated: false, reason: '', fromBytes: source.bytes, day };
    const nextState = Buffer.from(JSON.stringify({ day, at: new Date(now).toISOString() }) + '\n');
    const dayHit = opts.byDay !== false && !!st && st.day !== day;
    const sizeHit = source.bytes >= maxBytes;
    if (source.committedRevision === 'missing' || !sizeHit && !dayHit) {
      if (!st || st.day !== day) transactEntries(statePath(file), () => ({ raw: nextState }), { expectRevision: state.revision });
      return res;
    }
    const base = basename(file).replace(/\.jsonl$/i, '');
    const label = st?.day && st.day !== day ? `${st.day}-` : '';
    const operationId = 'ledger-' + randomUUID();
    const target = join(archiveDir, `${base}.${label}${stampOf(now)}-${operationId.slice(-12)}.jsonl`);
    const targetPath = relative(root, target).split(String.fromCharCode(92)).join('/');
    commitFileSet({ directory: root, operationId, changes: [
      { path: targetPath, expectedRevision: 'missing', bytes: source.rawBytes },
      { path: basename(file), expectedRevision: source.committedRevision, bytes: Buffer.alloc(0) },
      { path: basename(statePath(file)), expectedRevision: state.committedRevision, bytes: nextState },
    ] });
    res.rotated = true; res.reason = sizeHit ? 'size' : 'day'; res.archive = target;
    try { res.movedOlder = pruneArchive(archiveDir, `${base}.`, keep); }
    catch (error) { res.retentionError = String((error as Error).message); }
    return res;
  });
}

/** Diagnostic best-effort policy belongs to callers; this port never hides I/O errors. */
export function appendLedgerLine(file: string, line: string, opts: RotateOptions = {}): void {
  if (typeof line !== 'string' || !line.endsWith('\n') || line.slice(0, -1).includes('\n')) throw Error('INVALID_LEDGER_LINE');
  const parsed = JSON.parse(line);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('INVALID_LEDGER_LINE');
  withFileSetTransaction(dirname(file), () => {
    rotateLedgerIfNeeded(file, opts);
    transactEntries(file, snapshot => ({ raw: Buffer.concat([snapshot.rawBytes, Buffer.from((snapshot.bytes && snapshot.rawBytes.at(-1) !== 10 ? '\n' : '') + line)]) }));
  });
}

export interface LedgerRotationSummary {
  at: string;
  results: RotateResult[];
  rotated: number;
}

/** 一次把四本台账过一遍（judge/gate 在 data/fishtools，retrieve/decisions 在 memory）。 */
export function runLedgerRotation(memDir: string, dataDir: string, opts: RotateOptions = {}): LedgerRotationSummary {
  const now = opts.now ?? Date.now();
  const results = [
    rotateLedgerIfNeeded(join(dataDir, 'ingest-judge.jsonl'), { ...opts, now }),
    rotateLedgerIfNeeded(join(dataDir, 'ingest-gate.jsonl'), { ...opts, now }),
    rotateLedgerIfNeeded(join(memDir, 'retrieve.jsonl'), { ...opts, now }),
    rotateLedgerIfNeeded(join(memDir, 'decisions.jsonl'), { ...opts, now }),
  ];
  return { at: new Date(now).toISOString(), results, rotated: results.filter((r) => r.rotated).length };
}

// ─────────────────────────── ② 孤儿 emotion id ───────────────────────────

export interface EmotionPruneResult {
  file: string;
  before: number;
  after: number;
  removed: number;
  orphan: number;
  duplicate: number;
  bad: number;
  backup: string;
  skipped?: string;
}

/** The hot/cold snapshot is recovered under one coordinator before pruning. */
export function entryIdSet(entriesFile: string): Set<string> {
  const snapshot = readArchiveSnapshot(dirname(entriesFile));
  if (snapshot.hot.committedRevision === 'missing') throw Error('ENTRIES_REQUIRED');
  const ids = new Set<string>();
  for (const source of snapshot.snapshots) {
    const parsed = source.file.endsWith('.gz') ? snapshotFromBytes(source.file, gunzipSync(source.rawBytes)) : source;
    if (parsed.badLineBytes.length || parsed.entries.some(entry => typeof entry.id !== 'string' || !entry.id)) throw Error('ENTRIES_CORRUPT_RECONCILE');
    for (const entry of parsed.entries) ids.add(String(entry.id));
  }
  return ids;
}

/** Keep the last duplicate, malformed spans, and IDs present in either store. */
export function pruneOrphanEmotions(memDir: string, opts: { backupDir?: string; now?: number } = {}): EmotionPruneResult {
  return withFileSetTransaction(memDir, () => {
    const file = join(memDir, 'emotions.jsonl');
    const out: EmotionPruneResult = { file, before: 0, after: 0, removed: 0, orphan: 0, duplicate: 0, bad: 0, backup: '' };
    if (revisionOf(file) === 'missing') { out.skipped = 'no-emotions-file'; return out; }
    const ids = entryIdSet(join(memDir, 'entries.jsonl'));
    const result = mutateEmotions(memDir, snapshot => {
      const spans = emotionSpans(snapshot.rawBytes), last = new Map<string, number>();
      spans.forEach((span, index) => { if (span.id) last.set(span.id, index); });
      const kept = spans.filter((span, index) => {
        if (!span.nonblank) return true;
        out.before++;
        if (!span.id) { out.bad++; return true; }
        if (last.get(span.id) !== index) { out.duplicate++; return false; }
        if (!ids.has(span.id)) { out.orphan++; return false; }
        out.after++; return true;
      });
      out.removed = out.orphan + out.duplicate;
      return { raw: Buffer.concat(kept.map(span => span.bytes)), value: undefined };
    }, opts.backupDir);
    out.backup = result.backedUp;
    return out;
  });
}

// ─────────────────────────── ③ 废弃备份外迁 ───────────────────────────

export interface BackupMoveItem {
  name: string;
  type: 'file' | 'dir';
  bytes: number;
  from: string;
  to: string;
}

export interface BackupRelocateResult {
  targetDir: string;
  moved: BackupMoveItem[];
  bytes: number;
  failed: Array<{ name: string; error: string }>;
  manifest: string;
}

const BACKUP_FILE_RE = /(\.bak$|\.bak-|\.old$|\.dead$)/i;
const BACKUP_DIR_RE = /^(\.backup|\.bak-rebuild-.*)$/i;

function dirSize(dir: string): number {
  let sum = 0;
  try {
    for (const n of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, n.name);
      if (n.isDirectory()) sum += dirSize(p);
      else {
        try {
          sum += statSync(p).size;
        } catch {
          /* 忽略 */
        }
      }
    }
  } catch {
    /* 忽略 */
  }
  return sum;
}

/**
 * 把 memory 目录下的废弃备份（`*.bak-*` / `.backup/` / `.bak-rebuild-*`）搬到 targetDir。
 * **只搬不删**，并写 MANIFEST.json + 恢复说明.md。
 * `minAgeMs`：最近 N 毫秒内还在写的文件先不动（默认 60s，避开 Coo 正在生成的备份）。
 */
export function relocateLegacyBackups(
  memDir: string,
  targetDir: string,
  opts: { minAgeMs?: number; now?: number } = {},
): BackupRelocateResult {
  const now = opts.now ?? Date.now();
  const minAgeMs = Math.max(0, Number(opts.minAgeMs ?? 60_000));
  const res: BackupRelocateResult = {
    targetDir, moved: [], bytes: 0, failed: [], manifest: '',
  };
  if (!existsSync(memDir)) return res;
  mkdirSync(targetDir, { recursive: true });
  const entries = readdirSync(memDir, { withFileTypes: true });
  for (const ent of entries) {
    const name = ent.name;
    if (name === 'emotions.jsonl.bak-current') continue; // Active verified recovery data.
    const from = join(memDir, name);
    let type: 'file' | 'dir' | null = null;
    if (ent.isDirectory() && BACKUP_DIR_RE.test(name)) type = 'dir';
    else if (ent.isFile() && BACKUP_FILE_RE.test(name)) type = 'file';
    if (!type) continue;
    let ageOk = true;
    try {
      ageOk = now - statSync(from).mtimeMs >= minAgeMs;
    } catch {
      ageOk = false;
    }
    if (!ageOk) continue;
    const size = type === 'file' ? statSync(from).size : dirSize(from);
    let to = join(targetDir, name);
    let i = 1;
    while (existsSync(to)) {
      to = join(targetDir, `${name}~${i}`);
      i += 1;
    }
    try {
      renameSync(from, to);
      const item: BackupMoveItem = { name, type, bytes: size, from, to };
      res.moved.push(item);
      res.bytes += size;
    } catch (err) {
      res.failed.push({ name, error: String((err as Error)?.message ?? err) });
    }
  }
  // 2026-11-06 修：只有真搬了东西才写清单，且文件名带时间戳 ——
  // 否则每天 00:20 的例行卫生会把「第一次 130MB 外迁」的 MANIFEST 覆盖成「0 项」。
  if (!res.moved.length) return res;
  res.manifest = join(targetDir, `MANIFEST-${stampOf(now)}.json`);
  try {
    writeFileSync(
      res.manifest,
      JSON.stringify(
        {
          at: new Date(now).toISOString(),
          source: memDir,
          target: targetDir,
          totalBytes: res.bytes,
          totalMB: Math.round((res.bytes / 1024 / 1024) * 100) / 100,
          items: res.moved,
          failed: res.failed,
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(targetDir, '恢复说明.md'),
      [
        '# 鱼脑 P0 · memory 目录废弃备份外迁',
        '',
        `- 时间：${new Date(now).toISOString()}`,
        `- 来源：\`${memDir}\``,
        `- 体积：${Math.round((res.bytes / 1024 / 1024) * 100) / 100} MB（${res.moved.length} 项）`,
        '',
        '## 怎么恢复',
        '把 MANIFEST.json 里 `items[].to` 对应项搬回 `items[].from` 即可（都是同盘 rename，没改内容）。',
        '这些是 entries/emotions/ingest-state 的历史备份与一次 rebuild 快照，**不是活数据**；',
        '确认不需要后可按主人删除守则移入 `E:\\deepseek\\_待删区\\`。',
        '',
        '## 明细',
        ...res.moved.map((m) => `- ${m.name}（${m.type}，${Math.round((m.bytes / 1024 / 1024) * 100) / 100} MB）`),
      ].join('\n'),
      'utf8',
    );
  } catch (err) {
    res.failed.push({ name: 'MANIFEST', error: String((err as Error)?.message ?? err) });
  }
  return res;
}

export interface P0MaintenanceResult {
  at: string;
  ledger: LedgerRotationSummary;
  emotions: EmotionPruneResult;
  backups: BackupRelocateResult;
}

/**
 * 一次性 P0 卫生总入口：台账轮转 → 孤儿 emotion 清理 → 废弃备份外迁。
 * 给「每日健康 tick」和手动 CLI（tools/p0-maint.mjs）共用。
 */
export function runP0Maintenance(
  memDir: string,
  dataDir: string,
  opts: { backupRoot?: string; now?: number; rotate?: RotateOptions; minBackupAgeMs?: number } = {},
): P0MaintenanceResult {
  const now = opts.now ?? Date.now();
  const day = localDay(now);
  const backupRoot = String(opts.backupRoot || '').trim() || join(dataDir, 'memory-cleanup', day);
  const ledger = runLedgerRotation(memDir, dataDir, { ...(opts.rotate ?? {}), now });
  const emotions = pruneOrphanEmotions(memDir, { backupDir: join(backupRoot, 'emotion-backups'), now });
  const backups = relocateLegacyBackups(memDir, backupRoot, { minAgeMs: opts.minBackupAgeMs ?? 60_000, now });
  return { at: new Date(now).toISOString(), ledger, emotions, backups };
}
