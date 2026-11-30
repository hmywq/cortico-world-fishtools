/**
 * COO-DATA-001：entries.jsonl 跨进程小事务。
 *
 * 目标：所有写者（插件 append / 冷热剔重 / 外部维护 consolidate、appendFast / 导入脚本）
 * 都在同一把锁下做「读 → 改 → 原子替换」，提交时带修订校验，避免旧快照覆盖新数据。
 *
 * 约定：
 *   · `${file}.lock` 是唯一锁；锁内写 `{pid,token,createdAt}`，只有持有者能删自己的锁。
 *   · `${file}.rev.json` 是修订侧车：`{revision,bytes,lines,updatedAt}`。修订 = 文件内容 sha256。
 *   · 写入先写同目录唯一临时文件、fsync，再 rename；修订侧车最后原子替换。
 *   · 崩溃在 rename 前：旧文件完整；崩溃在 rename 后、侧车更新前：
 *     读取方始终按内容重算修订。
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname,resolve } from 'node:path';
import {withFileSetBarrier} from './file-set.ts';

export type EntryLike = { id?: string; [k: string]: unknown };

export class TxnError extends Error {
  code: 'LOCK_TIMEOUT' | 'LOCK_HELD' | 'CONFLICT' | 'BAD_SNAPSHOT' | 'WRITE_FAILED';
  detail: Record<string, unknown>;
  constructor(code: TxnError['code'], message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'TxnError';
    this.code = code;
    this.detail = detail;
  }
}

export type Snapshot<T = EntryLike> = {
  file: string;
  raw: string;
  /** Authoritative bytes; raw is only a UTF8 convenience view. */
  rawBytes: Buffer;
  entries: T[];
  badLines: string[];
  /** Original malformed spans, including their original line terminators. */
  badLineBytes: Buffer[];
  revision: string;
  bytes: number;
  lines: number;
};

export type TransactResult<T = EntryLike> = {
  /** Advisory metadata only; content revision remains authoritative. */
  sidecarUpdated: boolean;
  entries: T[];
  raw: string;
  rawBytes: Buffer;
  revision: string;
  bytes: number;
  lines: number;
  value?: unknown;
};

function ensureDir(file: string): void {
  const d = dirname(file);
  if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
}

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function revisionPath(file: string): string {
  return file + '.rev.json';
}

export function lockPath(file: string): string {
  return file + '.lock';
}

/** 内容是修订的唯一依据；侧车仅供诊断，不能用大小相等证明内容相等。 */
export function revisionOf(file: string): string {
  let raw: Buffer;
  try {
    raw = readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
  return sha256(raw);
}

function readSnapshot(file: string): Snapshot {
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    rawBytes = Buffer.alloc(0);
  }
  return snapshotFromBytes(file, rawBytes);
}

export function snapshotFromBytes(file: string, rawBytes: Buffer): Snapshot {
  const raw = rawBytes.toString('utf8');
  const entries: EntryLike[] = [];
  const badLines: string[] = [];
  const badLineBytes: Buffer[] = [];
  for (let start = 0; start < rawBytes.length;) {
    const newline = rawBytes.indexOf(10, start);
    const end = newline < 0 ? rawBytes.length : newline + 1;
    const span = rawBytes.subarray(start, end);
    let body = newline < 0 ? span : span.subarray(0, span.length - 1);
    if (body.at(-1) === 13) body = body.subarray(0, body.length - 1);
    start = end;
    const line = body.toString('utf8');
    const decodedExactly = Buffer.from(line, 'utf8').equals(body);
    if (decodedExactly && !line.trim()) continue;
    try {
      if (!decodedExactly) throw Error('INVALID_UTF8');
      const entry = JSON.parse(line);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error('INVALID_RECORD');
      entries.push(entry as EntryLike);
    } catch {
      badLines.push(line);
      badLineBytes.push(Buffer.from(span));
    }
  }
  const bytes = rawBytes.length;
  return {
    file,
    raw,
    rawBytes,
    entries,
    badLines,
    badLineBytes,
    revision: sha256(rawBytes),
    bytes,
    lines: raw ? raw.split(/\r?\n/).length - (raw.endsWith('\n') ? 1 : 0) : 0,
  };
}

function sleepMs(ms: number): void {
  // 有界阻塞等待（锁持有者通常毫秒级）；不用于长等待。
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

type Lock = { lockFile: string; token: string; pid: number };

function writeAll(fd: number, text: string | Buffer): void {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < bytes.length) {
    const wrote = writeSync(fd, bytes, offset, bytes.length - offset, null);
    if (wrote <= 0) throw new Error('Write made no progress');
    offset += wrote;
  }
}

function acquireLock(file: string, waitMs: number): Lock {
  ensureDir(file);
  const lockFile = lockPath(file);
  const token = randomUUID();
  const started = Date.now();
  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx');
      try {
        writeAll(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
        fsyncSync(fd);
      } catch (err) {
        // Only remove the inode opened by this attempt; never a replacement lock.
        try {
          const own = fstatSync(fd);
          const current = statSync(lockFile);
          if (own.dev === current.dev && own.ino === current.ino) unlinkSync(lockFile);
        } catch { /* Retain uncertain ownership for explicit recovery. */ }
        throw err;
      } finally {
        closeSync(fd);
      }
      return { lockFile, token, pid: process.pid };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      let info: { pid?: number; token?: string; createdAt?: number } = {};
      try {
        info = JSON.parse(readFileSync(lockFile, 'utf8')) as typeof info;
      } catch {
        /* 坏锁 */
      }
      // Fail closed: automatic unlink can remove a replacement owner's lock.
      // Recovery requires quiescing all writers and explicitly inspecting the lock.
      if (Date.now() - started >= waitMs) {
        throw new TxnError('LOCK_TIMEOUT', `锁被占用超过 ${waitMs}ms`, { file, holder: info });
      }
      sleepMs(Math.min(40, 10 + Math.floor(Math.random() * 20)));
    }
  }
}

function releaseLock(lock: Lock): void {
  try {
    const info = JSON.parse(readFileSync(lock.lockFile, 'utf8')) as { token?: string };
    if (info?.token === lock.token) unlinkSync(lock.lockFile);
  } catch {
    /* 锁已不在或已被接管 */
  }
}

/** Synchronous coordinator lock. The resource name must be separate from files
 * transacted inside work. Async work is rejected: ownership must not escape. */
export function withWriterLock<T>(resource:string,work:()=>T):T {
 return withFileSetBarrier(resource,()=>{
  const lock=acquireLock(resource,10000);
  try{
    const result=work();
    if(result&&typeof (result as {then?:unknown}).then==='function')throw Error('ASYNC_WRITER_LOCK_UNSUPPORTED');
    return result;
  }finally{releaseLock(lock);}
 });
}

/** Short synchronous multi-resource transaction primitive. Every existing
 * single-file writer uses the same participant lock. Ports expire on return;
 * neither an async callback nor a retained replace function owns the locks. */
export function withLockedFiles<T>(files:string[],work:(port:{read:(file:string)=>Snapshot;replace:(file:string,bytes:Buffer,expected:string)=>string})=>T):T{
  const key=(file:string)=>process.platform==='win32'?resolve(file).toLowerCase():resolve(file);
  const paths=[...new Map(files.map(file=>[key(file),resolve(file)])).values()].sort((a,b)=>key(a)<key(b)?-1:key(a)>key(b)?1:0);
  const allowed=new Set(paths.map(key));let active=false;
  const check=(file:string)=>{if(!active||!allowed.has(key(file)))throw Error('FILE_LOCK_PORT_NOT_OWNED');};
  const port={read:(file:string)=>{check(file);return readSnapshot(file);},replace:(file:string,bytes:Buffer,expected:string)=>{
    check(file);if(revisionOf(file)!==expected)throw new TxnError('CONFLICT','文件集参与者修订已变化',{file});
    const captured=Buffer.from(bytes);writeAtomic(file,captured);return sha256(captured);
  }};
  const lock=(i:number):T=>i<paths.length?withWriterLock(paths[i],()=>lock(i+1)):(()=>{active=true;try{return work(port);}finally{active=false;}})();
  return lock(0);
}

function writeAtomic(file: string, text: string | Buffer): void {
  ensureDir(file);
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(tmp, 'wx');
    try {
      writeAll(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw new TxnError('WRITE_FAILED', `原子写入失败: ${(err as Error).message}`, { file });
  }
}

export type MutateResult<T> =
  | { raw: string | Buffer; entries?: T[]; value?: unknown }
  | { entries: T[]; raw?: string | Buffer; value?: unknown };

/**
 * 在锁内执行一次读改写。
 * mutator 返回 raw 时按原字节写回（可保留坏行）；只返回 entries 时按 JSONL 重写。
 * opts.expectRevision：外部计算型提交必须带读到的修订，若已被别人改过则抛 CONFLICT。
 */
export function transactEntries<T extends EntryLike = EntryLike>(
  file: string,
  mutator: (snap: Snapshot<T>) => MutateResult<T>,
  opts: { expectRevision?: string; lockWaitMs?: number } = {}
): TransactResult<T> {
 return withFileSetBarrier(file,()=>{
  const lock = acquireLock(file, opts.lockWaitMs ?? 10000);
  try {
    const snap = readSnapshot(file) as Snapshot<T>;
    if (opts.expectRevision !== undefined && opts.expectRevision !== snap.revision) {
      throw new TxnError('CONFLICT', '修订已变化，拒绝用旧快照覆盖', {
        file,
        expected: opts.expectRevision,
        actual: snap.revision,
      });
    }
    // The mutator owns its snapshot view; retain a private committed baseline
    // so in-place Buffer edits cannot turn the change check into a no-op.
    const originalBytes = Buffer.from(snap.rawBytes);
    const originalRaw = snap.raw;
    const originalBadLines = snap.badLineBytes.map(bytes => Buffer.from(bytes));
    const out = mutator(snap);
    if (typeof out.raw === 'string' && !Buffer.from(originalRaw, 'utf8').equals(originalBytes)) {
      throw new TxnError('BAD_SNAPSHOT', '原始数据含不可逆UTF8字节；字符串重写被拒绝，请使用原字节提交', { file });
    }
    const records = (out.entries ?? snap.entries).map((e) => JSON.stringify(e));
    const finalBytes = Buffer.isBuffer(out.raw) ? out.raw
      : typeof out.raw === 'string' ? Buffer.from(out.raw, 'utf8')
      : Buffer.concat([Buffer.from(records.length ? records.join('\n') + '\n' : '', 'utf8'), ...originalBadLines]);
    const finalRaw = finalBytes.toString('utf8');
    const finalEntries = out.entries ?? snapshotFromBytes(file, finalBytes).entries as T[];
    let sidecarUpdated = true;
    if (!finalBytes.equals(originalBytes)) {
      writeAtomic(file, finalBytes);
      const side = {
        revision: sha256(finalBytes),
        bytes: finalBytes.length,
        lines: finalRaw ? finalRaw.split(/\r?\n/).length - (finalRaw.endsWith('\n') ? 1 : 0) : 0,
        updatedAt: new Date().toISOString(),
      };
      try {
        writeAtomic(revisionPath(file), JSON.stringify(side) + '\n');
      } catch (err) {
        // Data is already committed and readers hash content. Reporting failure
        // here makes non-idempotent consolidation run twice.
        sidecarUpdated = false;
      }
    }
    const rev = sha256(finalBytes);
    return {
      sidecarUpdated,
      entries: finalEntries,
      raw: finalRaw,
      rawBytes: finalBytes,
      revision: rev,
      bytes: finalBytes.length,
      lines: finalRaw ? finalRaw.split(/\r?\n/).length - (finalRaw.endsWith('\n') ? 1 : 0) : 0,
      value: out.value,
    };
  } finally {
    releaseLock(lock);
  }
 });
}

/** 只读快照（用于外部先算后提交）。 */
export function readEntriesSnapshot<T extends EntryLike = EntryLike>(file: string): Snapshot<T> {
  return withFileSetBarrier(file,()=>readSnapshot(file) as Snapshot<T>);
}

export function fileBytes(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
