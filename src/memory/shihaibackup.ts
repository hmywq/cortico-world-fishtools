/** Shihai backup: immutable verified generations plus recoverable daily views.
 * The timer and CLI share this implementation. Journal bytes are never edited;
 * shared coordination metadata may be created in the source root. Automatic
 * retention deletion is disabled; historical payload versions remain intact.
 */
import { readFileSync, existsSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { join, basename, dirname, resolve, relative, isAbsolute } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createVerifiedBackup, verifyBackup } from './backup.ts';
import { readFileSet, withFileSetTransaction, commitFileSet } from './file-set.ts';
import { sha256, transactEntries } from './txn.ts';

/* ───────────────────────── 类型 ───────────────────────── */

export type JournalFile = {
  profile: string;
  /** 源文件绝对路径 */
  file: string;
  /** 源文件字节数 */
  bytes: number;
  /** 非空行数（识海 journal 一行一个 op，所以等于 op 数） */
  lines: number;
  sha256: string;
  /** 源文件 mtime（ISO） */
  mtime: string;
};

/** create = 今天第一次；update = 同日内容已改，另存新版本；same = 完全一样；shrink-keep-old = 新副本更小（保护） */
export type BackupActionMode = 'create' | 'update' | 'same' | 'shrink-keep-old';

export type BackupAction = JournalFile & {
  target: string;
  mode: BackupActionMode;
};

export type RetentionAction = 'keep-raw' | 'compress' | 'delete' | 'keep-archive' | 'delete-archive';

export type RetentionItem = {
  name: string;
  /** 距今天数（本地时区，向下取整；NaN 表示名字不是日期） */
  ago: number;
  action: RetentionAction;
};

export type BackupPlan = {
  sourceDirectory: string;
  day: string;
  dayDir: string;
  actions: BackupAction[];
  retention: RetentionItem[];
};

export type BackupState = {
  sourceKey?: string;
  generation?: string;
  manifestRevision?: string;
  dayManifestRevision?: string;
  /** 上次真跑成功那天的本地日期 YYYY-MM-DD（跳过前还须核验代际与日清单） */
  lastDay?: string;
  lastAt?: string;
  lines?: number;
  bytes?: number;
  profiles?: number;
};

export type BackupRunResult = {
  ran: boolean;
  reason: string;
  day?: string;
  profiles: Array<{ profile: string; lines: number; bytes: number; sha256: string; mode: BackupActionMode }>;
  written?: number;
  pruned?: number;
  manifestPath?: string;
};

/* ───────────────────────── 小工具 ───────────────────────── */

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地时区的 YYYY-MM-DD（**不能用 toISOString**：那是 UTC，东八区凌晨会错一天）。 */
export function localDay(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** 日期名距今天数（本地时区）。 */
export function daysAgoOf(name: string, now: Date = new Date()): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(name));
  if (!m) return Number.NaN;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((t0.getTime() - d.getTime()) / 86_400_000);
}

/** 给人看的体积。 */
export function humanBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/* ───────────────────────── 极简 ustar 打包（零依赖） ───────────────────────── */

export type TarEntry = { name: string; data: Buffer; mtime?: Date };

/** 打一个 `.tar.gz`。只支持普通文件（备份场景够用）。 */
export function makeTarGz(files: TarEntry[], mtime: Date = new Date()): Buffer {
  const blocks: Buffer[] = [];
  for (const f of files) {
    const data = f.data;
    const h = Buffer.alloc(512, 0);
    const put = (str: string, off: number, len: number): void => void h.write(String(str).slice(0, len), off, len, 'utf8');
    const oct = (n: number, len: number): string => `${n.toString(8).padStart(len - 1, '0')}\0`;
    put(f.name.replace(/\\/g, '/').replace(/^\/+/, ''), 0, 100);
    put(oct(0o644, 8), 100, 8);   // mode
    put(oct(0, 8), 108, 8);       // uid
    put(oct(0, 8), 116, 8);       // gid
    put(oct(data.length, 12), 124, 12);
    put(oct(Math.floor((f.mtime ?? mtime).getTime() / 1000), 12), 136, 12);
    h.write('        ', 148, 8, 'ascii'); // 校验和位置先填空格
    h.write('0', 156, 1, 'ascii');        // typeflag：普通文件
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    put('node', 265, 32);
    put('node', 297, 32);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(h, data);
    const padLen = (512 - (data.length % 512)) % 512;
    if (padLen) blocks.push(Buffer.alloc(padLen, 0));
  }
  blocks.push(Buffer.alloc(1024, 0)); // 两个全零块 = 结束
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

/** 解回来验一遍（只证明写出的包没坏，不做通用解包）。返回解压后的字节数。 */
export function verifyTarGz(buf: Buffer): number {
  return gunzipSync(buf).length;
}

/* ───────────────────────── 源 / 目标 ───────────────────────── */

/**
 * 列出识海所有档的 journal。
 * @param shihaiRoot 识海根（含 `profiles/<档>/journal.jsonl`）
 */
function plain(file: string): void {
  for (let current = resolve(file);; current = dirname(current)) {
    try { const st = lstatSync(current); if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))) throw Error('UNSAFE_SHIHAI_BACKUP_PATH'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (dirname(current) === current) break;
  }
}
export function collectJournals(shihaiRoot: string): JournalFile[] {
  if (!String(shihaiRoot ?? '').trim()) return [];
  const dir = resolve(shihaiRoot, 'profiles'); plain(dir);
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const out: JournalFile[] = []; let total = 0;
  for (const name of names) {
    const profile = join(dir, name); plain(profile); if (!lstatSync(profile).isDirectory()) continue;
    const file = join(profile, 'journal.jsonl'); plain(file);
    let st; try { st = lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (!st.isFile() || st.size > 32 * 1024 * 1024 || out.length >= 100) throw Error('SHIHAI_BACKUP_CAPACITY');
    const buf = readFileSync(file); total += buf.length; if (buf.length > 32 * 1024 * 1024 || total > 128 * 1024 * 1024) throw Error('SHIHAI_BACKUP_CAPACITY');
    out.push({ profile: name, file, bytes: buf.length, lines: buf.toString('utf8').split('\n').filter(line => line.trim()).length, sha256: sha256(buf), mtime: new Date(st.mtimeMs).toISOString() });
  }
  return out;
}

/** 备份根下现状：日期目录（明文）/ `<日期>.tar.gz` / 其它（手工留的，原样不动）。 */
export function listBackups(backupDir: string, now: Date = new Date()): {
  dir: string;
  days: Array<{ name: string; path: string; bytes: number; jsonl: number; ago: number }>;
  archives: Array<{ name: string; path: string; bytes: number; ago: number }>;
  others: Array<{ name: string; path: string; bytes: number }>;
} {
  const days: Array<{ name: string; path: string; bytes: number; jsonl: number; ago: number }> = [];
  const archives: Array<{ name: string; path: string; bytes: number; ago: number }> = [];
  const others: Array<{ name: string; path: string; bytes: number }> = [];
  if (!existsSync(backupDir)) return { dir: backupDir, days, archives, others };
  let names: string[] = [];
  try {
    names = readdirSync(backupDir).sort();
  } catch {
    return { dir: backupDir, days, archives, others };
  }
  for (const name of names) {
    const p = join(backupDir, name);
    try {
      const st = statSync(p);
      if (st.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(name)) {
        let bytes = 0;
        let jsonl = 0;
        for (const f of readdirSync(p)) {
          try {
            const s2 = statSync(join(p, f));
            if (!s2.isFile()) continue;
            bytes += s2.size;
            if (f.endsWith('.jsonl')) jsonl += 1;
          } catch {
            /* 单个文件读不到就跳过 */
          }
        }
        days.push({ name, path: p, bytes, jsonl, ago: daysAgoOf(name, now) });
      } else if (/^\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(name)) {
        archives.push({ name, path: p, bytes: st.size, ago: daysAgoOf(name.replace(/\.tar\.gz$/, ''), now) });
      } else {
        others.push({ name, path: p, bytes: st.isDirectory() ? 0 : st.size });
      }
    } catch {
      /* 单个条目坏了不影响盘点 */
    }
  }
  return { dir: backupDir, days, archives, others };
}

/** 算一份「今天该做什么」的计划（纯函数 + 读目录，不写任何东西）。 */
export function buildPlan(
  shihaiRoot: string,
  backupDir: string,
  now: Date = new Date(),
  _opts: { rawDays?: number; keepDays?: number } = {}
): BackupPlan {
  const journals = collectJournals(shihaiRoot);
  const day = localDay(now);
  const dayDir = join(backupDir, day);
  const actions: BackupAction[] = [];
  for (const j of journals) {
    const target = join(dayDir, `${j.profile}.journal.jsonl`);
    let mode: BackupActionMode = 'create';
    if (existsSync(target)) {
      {
        plain(target);
        const old = statSync(target).size;
        if (old === j.bytes && sha256(readFileSync(target)) === j.sha256) mode = 'same';
        else if (j.bytes < old) mode = 'shrink-keep-old'; // 红线②：绝不覆盖更大的旧副本
        else mode = 'update';
      }
    }
    actions.push({ ...j, target, mode });
  }
  const { days, archives } = listBackups(backupDir, now);
  const retention: RetentionItem[] = [];
  for (const d of days) {
    retention.push({ name: d.name, ago: d.ago, action: 'keep-raw' });
  }
  for (const a of archives) {
    retention.push({ name: a.name, ago: a.ago, action: 'keep-archive' });
  }
  return { sourceDirectory: resolve(shihaiRoot), day, dayDir: resolve(dayDir), actions, retention };
}

function checkedObject(raw: Buffer, label: string): Record<string, any> {
  try {
    const decoded = raw.toString('utf8'); if (!Buffer.from(decoded).equals(raw)) throw Error();
    const value = JSON.parse(decoded); if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    if (value.schema !== undefined) { const { checksum, ...body } = value; if (value.schema !== 1 || checksum !== sha256(JSON.stringify(body))) throw Error(); }
    return value;
  } catch { throw Error(label + '_CORRUPT'); }
}
function checkedBytes(value: Record<string, unknown>): Buffer {
  const { checksum: _old, ...body } = value;
  return Buffer.from(JSON.stringify({ ...body, checksum: sha256(JSON.stringify(body)) }) + '\n');
}
const sourceIdentity = (rows: JournalFile[]) => JSON.stringify(rows.map(row => [row.profile, resolve(row.file).toLowerCase(), row.bytes, row.sha256]));

/** Publish exact immutable source generation and its daily view; no retention deletion. */
export function applyPlan(plan: BackupPlan, backupDir: string, now: Date = new Date(), _opts: { noPrune?: boolean } = {}): {
  written: BackupAction[]; pruned: Array<{ name: string; action: string; out?: string; bytes?: number }>; manifestPath: string;
} {
  if (!isAbsolute(plan.sourceDirectory) || !/^\d{4}-\d{2}-\d{2}$/.test(plan.day) || !plan.actions.length) throw Error('INVALID_SHIHAI_BACKUP_PLAN');
  const source = resolve(plan.sourceDirectory), destination = resolve(backupDir), dayDir = join(destination, plan.day);
  const sourceKey = source.toLowerCase(), destinationKey = destination.toLowerCase(), sep = String.fromCharCode(92);
  if (sourceKey === destinationKey || sourceKey.startsWith(destinationKey + sep) || destinationKey.startsWith(sourceKey + sep) || resolve(plan.dayDir).toLowerCase() !== dayDir.toLowerCase()) throw Error('INVALID_SHIHAI_BACKUP_PLAN');
  plain(source); plain(destination);
  return withFileSetTransaction(source, () => withFileSetTransaction(destination, () => {
    const current = collectJournals(source);
    if (sourceIdentity(current) !== sourceIdentity(plan.actions)) throw Error('SHIHAI_BACKUP_SOURCE_CHANGED');
    const manifestPath = join(dayDir, '_manifest.json'), manifestRelative = plan.day + '/_manifest.json';
    const [previous] = readFileSet({ directory: destination, paths: [manifestRelative] });
    const manifest = previous.committedRevision === 'missing' ? { items: [] } : checkedObject(previous.rawBytes, 'SHIHAI_MANIFEST');
    if (!Array.isArray(manifest.items)) throw Error('SHIHAI_MANIFEST_CORRUPT');
    const items: Array<Record<string, any>> = manifest.items.map((item: Record<string, any>) => ({ ...item }));
    const seen = new Set<string>();
    for (const item of items) {
      if (typeof item.file !== 'string' || basename(item.file) !== item.file || /[\\/:]/.test(item.file) || !/^[a-f0-9]{64}$/.test(item.sha256) || seen.has(item.file.toLowerCase())) throw Error('SHIHAI_MANIFEST_CORRUPT');
      seen.add(item.file.toLowerCase());
      const [stored] = readFileSet({ directory: destination, paths: [plan.day + '/' + item.file] });
      if (stored.committedRevision !== item.sha256 || stored.bytes !== item.bytes) throw Error('SHIHAI_MANIFEST_MEMBER_MISMATCH');
    }
    const operationId = 'shihai-' + plan.day + '-' + sha256(sourceIdentity(current));
    const paths = current.map(row => relative(source, row.file).split(sep).join('/'));
    const generation = createVerifiedBackup({ directory: source, destination: join(destination, '.generations'), operationId, paths });
    const verified = verifyBackup({ directory: generation.directory, expected: { sourceDirectory: source, operationId, paths } });
    if (sourceIdentity(collectJournals(source)) !== sourceIdentity(current)) throw Error('SHIHAI_BACKUP_SOURCE_CHANGED');
    const changes: Array<{ path: string; expectedRevision: string; bytes: Buffer }> = [], written: BackupAction[] = [];
    for (let index = 0; index < current.length; index++) {
      const row = current[index], original = row.profile + '.journal.jsonl';
      const [base] = readFileSet({ directory: destination, paths: [plan.day + '/' + original] });
      const name = base.committedRevision === 'missing' || base.committedRevision === row.sha256 ? original : row.profile + '.journal.' + row.sha256 + '.jsonl';
      const [target] = name === original ? [base] : readFileSet({ directory: destination, paths: [plan.day + '/' + name] });
      if (target.committedRevision !== 'missing' && target.committedRevision !== row.sha256) throw Error('SHIHAI_BACKUP_TARGET_CONFLICT');
      const bytes = readFileSync(join(generation.directory, 'data', paths[index]));
      if (sha256(bytes) !== row.sha256 || bytes.length !== row.bytes) throw Error('BACKUP_MEMBER_MISMATCH');
      if (target.committedRevision === 'missing') {
        changes.push({ path: plan.day + '/' + name, expectedRevision: 'missing', bytes });
        written.push({ ...row, target: join(dayDir, name), mode: plan.actions[index].mode });
      }
      const prior = items.find(item => item.file === name);
      if (!prior) items.push({ profile: row.profile, file: name, bytes: row.bytes, lines: row.lines, sha256: row.sha256, source: row.file, sourceMtime: row.mtime, copiedAt: now.toISOString() });
    }
    const nextManifest = checkedBytes({ ...manifest, schema: 1, day: plan.day, updatedAt: now.toISOString(), items });
    const [state] = readFileSet({ directory: destination, paths: ['_last.json'] });
    if (state.committedRevision !== 'missing') checkedObject(state.rawBytes, 'SHIHAI_STATE');
    const nextState = checkedBytes({ schema: 1, lastDay: plan.day, lastAt: now.toISOString(), lines: current.reduce((n, row) => n + row.lines, 0), bytes: current.reduce((n, row) => n + row.bytes, 0), profiles: current.length, generation: '.generations/' + operationId, sourceKey: verified.sourceKey, manifestRevision: verified.manifestRevision, dayManifestRevision: sha256(nextManifest) });
    changes.push({ path: manifestRelative, expectedRevision: previous.committedRevision, bytes: nextManifest }, { path: '_last.json', expectedRevision: state.committedRevision, bytes: nextState });
    const changed = changes.filter(change => sha256(change.bytes) !== change.expectedRevision);
    if (changed.length) commitFileSet({ directory: destination, operationId: 'shihai-publish-' + sha256(JSON.stringify(changed.map(c => [c.path, c.expectedRevision, sha256(c.bytes)]))), changes: changed });
    readBackupState(destination);
    return { written, pruned: [], manifestPath };
  }));
}

/* ───────────────────────── 每日闸（world.ts 定时器用这个） ───────────────────────── */

export function backupStateFile(backupDir: string): string {
  return join(backupDir, '_last.json');
}

export function readBackupState(backupDir: string): BackupState {
  return withFileSetTransaction(resolve(backupDir), () => {
    const [snapshot] = readFileSet({ directory: backupDir, paths: ['_last.json'] });
    if (snapshot.committedRevision === 'missing') return {};
    const state = checkedObject(snapshot.rawBytes, 'SHIHAI_STATE');
    if (state.generation !== undefined) {
      if (typeof state.generation !== 'string' || !/^\.generations\/shihai-\d{4}-\d{2}-\d{2}-[a-f0-9]{64}$/.test(state.generation) || !/^\d{4}-\d{2}-\d{2}$/.test(state.lastDay)) throw Error('SHIHAI_STATE_CORRUPT');
      const receipt = verifyBackup({ directory: join(backupDir, state.generation) });
      if (receipt.manifestRevision !== state.manifestRevision || receipt.sourceKey !== state.sourceKey) throw Error('SHIHAI_BACKUP_RECEIPT_MISMATCH');
      const [manifest] = readFileSet({ directory: backupDir, paths: [state.lastDay + '/_manifest.json'] });
      if (manifest.committedRevision !== state.dayManifestRevision) throw Error('SHIHAI_MANIFEST_CHANGED');
      const value = checkedObject(manifest.rawBytes, 'SHIHAI_MANIFEST');
      if (!Array.isArray(value.items)) throw Error('SHIHAI_MANIFEST_CORRUPT');
      for (const item of value.items) {
        if (typeof item.file !== 'string' || basename(item.file) !== item.file || /[\\/:]/.test(item.file)) throw Error('SHIHAI_MANIFEST_CORRUPT');
        const [member] = readFileSet({ directory: backupDir, paths: [state.lastDay + '/' + item.file] });
        if (member.committedRevision !== item.sha256 || member.bytes !== item.bytes) throw Error('SHIHAI_MANIFEST_MEMBER_MISMATCH');
      }
    }
    return state;
  });
}

/** Compatibility metadata writer; legacy state alone never authorizes a skip. */
export function writeBackupState(backupDir: string, state: BackupState): void {
  transactEntries(backupStateFile(backupDir), () => ({ raw: checkedBytes({ ...state, schema: 1 }) }));
}

/**
 * 今天要不要真跑？
 * 判据只有一条：**上次成功备份的本地日期 ≠ 今天**。
 * （所以定时器每 6 小时检查一次，一天最多真跑一次；跨天后的第一次检查就会跑。）
 */
export function shihaiBackupDue(state: BackupState, now: Date = new Date()): { due: boolean; reason: string } {
  const today = localDay(now);
  if (!state.lastDay) return { due: true, reason: 'never' };
  if (state.lastDay !== today) return { due: true, reason: `lastDay=${state.lastDay}` };
  return { due: false, reason: 'already-today' };
}

/**
 * 定时器入口：该跑就跑，跑完记 `_last.json`。**绝不抛**。
 * @param opts.force 忽略每日闸（手工补跑用）
 */
export function runShihaiBackup(opts: {
  shihaiRoot: string;
  backupDir: string;
  now?: Date;
  force?: boolean;
  rawDays?: number;
  keepDays?: number;
  noPrune?: boolean;
}): BackupRunResult {
  const now = opts.now ?? new Date();
  const shihaiRoot = String(opts.shihaiRoot ?? '').trim();
  const backupDir = String(opts.backupDir ?? '').trim();
  if (!shihaiRoot || !backupDir) return { ran: false, reason: 'no-path', profiles: [] };

  try {
    return withFileSetTransaction(resolve(shihaiRoot), () => withFileSetTransaction(resolve(backupDir), () => {
      const state = readBackupState(backupDir);
      if (state.generation && state.sourceKey !== sha256(resolve(shihaiRoot).toLowerCase())) throw Error('SHIHAI_BACKUP_SOURCE_CONFLICT');
      if (!opts.force && state.generation) {
        const { due, reason } = shihaiBackupDue(state, now);
        if (!due) return { ran: false, reason, profiles: [] };
      }
      const plan = buildPlan(shihaiRoot, backupDir, now, { rawDays: opts.rawDays, keepDays: opts.keepDays });
      if (!plan.actions.length) return { ran: false, reason: 'no-journal', profiles: [] };
      const applied = applyPlan(plan, backupDir, now, { noPrune: opts.noPrune });
      return { ran: true, reason: 'ok', day: plan.day, profiles: plan.actions.map(({ profile, lines, bytes, sha256, mode }) => ({ profile, lines, bytes, sha256, mode })), written: applied.written.length, pruned: applied.pruned.length, manifestPath: applied.manifestPath };
    }));
  } catch (error) { return { ran: false, reason: 'backup-failed: ' + (error as Error).message, profiles: [] }; }
}
