/**
 * judgequeue.ts —— 模型闸「判不了」条目的暂缓 / 重判 / 隔离队列（2026-11-06，P0 止血第①刀）
 *
 * 背景：`ingestjudge.ts` 以前的硬规矩是「判定失败 → 整批放行」。2026-11-06 实测
 * 当天 71.4% 的台账行 failed>0（1,966/2,755 行），也就是大部分条目**没经过任何判定
 * 就直接进了长期记忆**。脏数据是这么进来的，不是闸不准。
 *
 * 新规矩：判不了就**不放进 entries**，先把整批冻结在 `ingest-judge-pending.jsonl`，
 * 下一轮入库时重判；重判成功再补入库，试满次数 / 超过时效仍不行就进 quarantine（也留原文，
 * 供人工决定），绝不静默放行。
 *
 * 文件格式：一行 = 一个失败批（≤20 条），字段见 DeferredBatch。
 * 说明：这里只做文件读写，不做判定；判定仍归 ingestjudge.ts（纯函数，好测）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {createHash} from 'node:crypto';
import {readEntriesSnapshot,transactEntries,TxnError} from './txn.ts';
import type { Entry } from './store.ts';

export interface DeferredBatch {
  /** 第一次被冻住的时间（ISO）。 */
  at: string;
  /** 最近一次重判时间（ISO）。 */
  lastAt: string;
  /** 归档日（YYYY-MM-DD）。 */
  day: string;
  /** 来源 md 相对路径。 */
  file: string;
  /** 已经重判过几次（0 = 刚冻住）。 */
  attempts: number;
  /** 最近一次失败原因（errorKind，见 ingestjudge.ts）。 */
  errorKind: string;
  /** 最近一次失败摘要（≤200 字）。 */
  message: string;
  entries: Entry[];
}

export function pendingJudgeFile(dataDir: string): string {
  return join(String(dataDir || ''), 'ingest-judge-pending.jsonl');
}

export function quarantineJudgeFile(dataDir: string): string {
  return join(String(dataDir || ''), 'ingest-judge-quarantine.jsonl');
}

/** 读 pending（坏行跳过；entries 不是数组的行也跳过）。 */
export function loadDeferred(file: string): DeferredBatch[] {
  const out: DeferredBatch[] = [];
  for (const row of readEntriesSnapshot(file).entries as Partial<DeferredBatch>[]) {
    try {
      const entries = Array.isArray(row.entries) ? (row.entries as Entry[]) : [];
      if (!entries.length) continue;
      out.push({
        at: String(row.at || new Date().toISOString()),
        lastAt: String(row.lastAt || row.at || ''),
        day: String(row.day || ''),
        file: String(row.file || ''),
        attempts: Math.max(0, Number(row.attempts) || 0),
        errorKind: String(row.errorKind || 'unknown'),
        message: String(row.message || ''),
        entries,
      });
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 整表重写（pending 只由本进程的入库循环改；原子写避免半截文件）。 */
export function saveDeferred(file: string, rows: DeferredBatch[], opts: {expectRevision?:string} = {}): void {
  if(typeof opts.expectRevision!=='string'||!opts.expectRevision)throw new TxnError('BAD_SNAPSHOT','队列替换必须携带读取时修订',{file});
  transactEntries(file,()=>({entries:rows as unknown as Record<string,unknown>[]}),{expectRevision:opts.expectRevision});
}

function appendRows(file:string,rows:unknown[]):number {
  if(!rows.length)return 0;
  const suffix=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  transactEntries(file,s=>({raw:Buffer.concat([s.rawBytes,s.rawBytes.length&&s.rawBytes.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),suffix])}));
  return rows.length;
}
export function appendDeferred(file:string,rows:DeferredBatch[]):number{return appendRows(file,rows);}

function quarantineId(row: Record<string,unknown>):string {
  return createHash('sha256').update(JSON.stringify([row.firstAt??row.at,row.day,row.file,row.attempts,row.reason,row.entries])).digest('hex');
}
/** Idempotent destination commit precedes pending removal. A failed pending CAS
 * may replay this transition, but never creates a second quarantine copy. */
export function appendToQuarantine(file:string,rows:DeferredBatch[],reason:string):number {
  if(!rows.length)return 0;
  const candidates=rows.map(r=>({reason,firstAt:r.at,lastAt:r.lastAt,day:r.day,file:r.file,attempts:r.attempts,errorKind:r.errorKind,message:r.message,entries:r.entries}));
  const result=transactEntries(file,s=>{
    const known=new Set(s.entries.map(r=>String(r.operationId??quarantineId(r))));
    const fresh=[];
    for(const row of candidates){const operationId=quarantineId(row);if(known.has(operationId))continue;known.add(operationId);fresh.push({at:new Date().toISOString(),...row,operationId});}
    const suffix=fresh.length?Buffer.from(fresh.map(r=>JSON.stringify(r)).join('\n')+'\n'):Buffer.alloc(0);
    return{raw:Buffer.concat([s.rawBytes,s.rawBytes.length&&s.rawBytes.at(-1)!==10&&fresh.length?Buffer.from('\n'):Buffer.alloc(0),suffix]),value:fresh.length};
  });
  return Number(result.value);
}

export interface QueueStats {
  pendingBatches: number;
  pendingEntries: number;
  quarantineBatches: number;
  quarantineEntries: number;
  oldestPendingAt: string;
  errorKinds: Record<string, number>;
}

/** 给面板 / 报告 / tools/judge-report.mjs 用的一眼统计。 */
export function queueStats(dataDir: string): QueueStats {
  const pending = loadDeferred(pendingJudgeFile(dataDir));
  const qFile = quarantineJudgeFile(dataDir);
  let quarantineBatches = 0;
  let quarantineEntries = 0;
  if (existsSync(qFile)) {
    try {
      for (const line of readFileSync(qFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as { entries?: unknown[] };
          quarantineBatches += 1;
          quarantineEntries += Array.isArray(r.entries) ? r.entries.length : 0;
        } catch {
          /* 忽略坏行 */
        }
      }
    } catch {
      /* 忽略 */
    }
  }
  const errorKinds: Record<string, number> = {};
  let pendingEntries = 0;
  for (const r of pending) {
    pendingEntries += r.entries.length;
    errorKinds[r.errorKind || 'unknown'] = (errorKinds[r.errorKind || 'unknown'] ?? 0) + 1;
  }
  return {
    pendingBatches: pending.length,
    pendingEntries,
    quarantineBatches,
    quarantineEntries,
    oldestPendingAt: pending.length ? pending[0].at : '',
    errorKinds,
  };
}
