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
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, lstatSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { readEntriesWithRevision, loadEntries, saveEntries, writeTextAtomic, type Entry } from './store.ts';
import { consolidate, type ConsolidateStats } from './consolidate.ts';
import { loadChatAlias } from './chatalias.ts';
import type { Edge } from './graph.ts';
import {randomUUID} from 'node:crypto';
import {withWriterLock,withLockedFiles,transactEntries,readEntriesSnapshot,revisionOf,sha256} from './txn.ts';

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
  /** 热库节点上限（超过就按「每 scope 保底 + 新近 + hits/weight/t」选池，默认 1800 → 池压 1.5–2k）。 */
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
  hotNodes: 1800,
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
  consolidationLedgerVersion?: number;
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
  } catch (error) {
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {};
    throw error;
  }
}

export function saveMaintainState(dir: string, st: MaintainState): void {
  const file = maintainStateFile(dir);
  ensureDirFor(file);
  const next: MaintainState = { ...st, updatedAt: new Date().toISOString() };
  transactEntries(file,()=>({raw:JSON.stringify(next)}));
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
  return withWriterLock(join(dir,'.consolidation-coordinator'),()=>recordCapacityLocked(dir,chk));
}
function recordCapacityLocked(dir:string,chk:CapacityCheck):{state:CapacityState;shout:boolean}{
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
  operationId?: string;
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
 * 计算使用同一内容快照与修订；跨进程变化由提交时冲突检测拒绝。
 */
export function runConsolidation(opts: {
  dir: string;
  maintain?: MaintainConfig;
  capacity?: CapacityConfig;
  now?: number;
  /** Host-supplied stable request identity; requires explicitly initialized ledger. */
  operationId?: string;
  /** Verified exact preimage before preparing a new operation. */
  backupDir?: string;
  /** 被几条 active L2 命题引用（imp 第六因子）；不传就按空表 */
  l2Support?: Map<string, number>;
  log?: (msg: string) => void;
}): ConsolidateRunResult {
  if(!String(opts.dir||'').trim())return{ran:false,reason:'no dir'};
  return withWriterLock(join(opts.dir,'.consolidation-coordinator'),()=>runConsolidationLocked(opts));
}

type ConsolidationOptions=Parameters<typeof runConsolidation>[0];
/** Host scheduler: fresh durable state and due check share the mutation lock.
 * Receipt initialization is an explicit deployment/migration step. */
export function runScheduledConsolidation(opts:Omit<ConsolidationOptions,'operationId'>):ConsolidateRunResult{
 if(!String(opts.dir||'').trim())return{ran:false,reason:'no dir'};
 return withWriterLock(join(opts.dir,'.consolidation-coordinator'),()=>{
  const previous=loadMaintainState(opts.dir).lastConsolidateAt||'initial';
  return runConsolidationLocked({...opts,operationId:'scheduled-'+sha256(JSON.stringify([previous,revisionOf(join(opts.dir,'entries.jsonl'))])),backupDir:opts.backupDir??join(resolve(opts.dir),'.pre-consolidate')},true);
 });
}
type ConsolidationBackup={file:string;revision:string;bytes:number};
type ConsolidationOperation={schema:1;operationId:string;requestDigest?:string;backup?:ConsolidationBackup;status:'PREPARED'|'COMMITTED'|'FINALIZED';beforeRevision:string;targetRevision:string;targetBase64?:string;state:MaintainState;edges:Edge[];result:ConsolidateRunResult;checksum?:string};
type ConsolidationReceipt={kind:'meta'|'receipt';schema?:number;id?:string;requestDigest?:string;result?:ConsolidateRunResult;checksum:string;[key:string]:unknown};
const receiptFile=(dir:string)=>join(dir,'.consolidation-receipts.jsonl');
function sealedReceipt(value:Omit<ConsolidationReceipt,'checksum'>):ConsolidationReceipt{return{...value,checksum:sha256(Buffer.from(JSON.stringify(value)))} as ConsolidationReceipt;}
function receiptRows(snapshot:ReturnType<typeof readEntriesSnapshot>):ConsolidationReceipt[]{
 if(snapshot.badLineBytes.length||!snapshot.entries.length)throw Error('CONSOLIDATION_LEDGER_UNAVAILABLE');const rows=snapshot.entries as ConsolidationReceipt[],ids=new Set();
 for(let i=0;i<rows.length;i++){
  const{checksum,...value}=rows[i];if(checksum!==sha256(Buffer.from(JSON.stringify(value))))throw Error('CONSOLIDATION_LEDGER_UNAVAILABLE');
  if(i===0){if(value.kind!=='meta'||value.schema!==1)throw Error('CONSOLIDATION_LEDGER_UNAVAILABLE');continue;}
  if(value.kind!=='receipt'||typeof value.id!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/.test(value.id)||ids.has(value.id)||typeof value.requestDigest!=='string'||!/^[0-9a-f]{64}$/.test(value.requestDigest)||!value.result||typeof value.result!=='object')throw Error('CONSOLIDATION_LEDGER_UNAVAILABLE');ids.add(value.id);
 }return rows;
}
/** Explicit migration/initialization, never an automatic repair of missing history. */
export function initializeConsolidationLedger(dir:string):void{
 withWriterLock(join(dir,'.consolidation-coordinator'),()=>{
  const file=receiptFile(dir);if(revisionOf(file)==='missing'){
   let known=loadMaintainState(dir).consolidationLedgerVersion===1;
   try{known||=typeof JSON.parse(readFileSync(join(dir,'.consolidation-operation.json'),'utf8')).requestDigest==='string';}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw Error('CONSOLIDATION_LEDGER_UNAVAILABLE');}
   if(known)throw Error('CONSOLIDATION_LEDGER_UNAVAILABLE');
   transactEntries(file,()=>({raw:JSON.stringify(sealedReceipt({kind:'meta',schema:1}))+'\n'}));
  }
  receiptRows(readEntriesSnapshot(file));
 });
}
function requestDigest(opts:ConsolidationOptions):string{
 const support=[...(opts.l2Support??new Map()).entries()].sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0);
 const backupDir=opts.backupDir===undefined?undefined:(process.platform==='win32'?resolve(opts.backupDir).toLowerCase():resolve(opts.backupDir));
 return sha256(Buffer.from(JSON.stringify({maintain:maintainCfg(opts.maintain),capacity:capacityCfg(opts.capacity),support,backupDir})));
}
function plainBackupPath(file:string):void{
 for(let path=resolve(file);;path=dirname(path)){
  try{const info=lstatSync(path);if(info.isSymbolicLink()||path===resolve(file)&&(!info.isFile()||info.nlink!==1))throw Error('CONSOLIDATION_BACKUP_UNAVAILABLE');}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(dirname(path)===path)break;
 }
}
function verifyBackup(backup:ConsolidationBackup):void{
 try{if(!isAbsolute(backup.file)||!/^[0-9a-f]{64}$/.test(backup.revision)||!Number.isSafeInteger(backup.bytes))throw Error();plainBackupPath(backup.file);const bytes=readFileSync(backup.file);if(bytes.length!==backup.bytes||sha256(bytes)!==backup.revision)throw Error();}
 catch{throw Error('CONSOLIDATION_BACKUP_UNAVAILABLE');}
}
function prepareBackup(directory:string,operationId:string,bytes:Buffer):ConsolidationBackup{
 const file=join(directory,operationId+'.entries.jsonl'),backup={file,revision:sha256(bytes),bytes:bytes.length};plainBackupPath(file);
 withLockedFiles([file],port=>{const current=revisionOf(file);if(current==='missing')port.replace(file,bytes,'missing');else if(current!==backup.revision)throw Error('CONSOLIDATION_BACKUP_UNAVAILABLE');});
 verifyBackup(backup);return backup;
}
function saveReceipt(dir:string,operation:ConsolidationOperation):void{
 if(!operation.requestDigest)return;
 transactEntries(receiptFile(dir),snapshot=>{
  const known=receiptRows(snapshot).find(row=>row.id===operation.operationId);
  if(known){if(known.requestDigest!==operation.requestDigest||JSON.stringify(known.result)!==JSON.stringify(operation.result))throw Error('CONSOLIDATION_OPERATION_CONFLICT');return{raw:snapshot.rawBytes};}
  const row=sealedReceipt({kind:'receipt',id:operation.operationId,requestDigest:operation.requestDigest,result:operation.result});
  return{raw:Buffer.concat([snapshot.rawBytes,snapshot.rawBytes.at(-1)===10?Buffer.alloc(0):Buffer.from('\n'),Buffer.from(JSON.stringify(row)+'\n')])};
 });
}
function operationChecksum(operation:ConsolidationOperation):string {
 const{checksum,...payload}=operation;return sha256(Buffer.from(JSON.stringify(payload)));
}
function writeOperation(file:string,operation:ConsolidationOperation):void {
  operation.checksum=operationChecksum(operation);
  transactEntries(file,()=>({raw:JSON.stringify(operation)+'\n'}));
}
function finalizeOperation(dir:string,operation:ConsolidationOperation):ConsolidateRunResult {
  const file=join(dir,'.consolidation-operation.json');
  if(operation.backup)verifyBackup(operation.backup);
  if(operation.status==='PREPARED'){
    const current=revisionOf(join(dir,'entries.jsonl'));
    if(current!==operation.targetRevision){
      if(current!==operation.beforeRevision)throw Error('CONSOLIDATION_UNKNOWN_REQUIRES_RECONCILIATION');
      const bytes=Buffer.from(operation.targetBase64??'','base64');
      if(sha256(bytes)!==operation.targetRevision)throw Error('CONSOLIDATION_JOURNAL_CORRUPT');
      transactEntries(join(dir,'entries.jsonl'),()=>({raw:bytes}),{expectRevision:operation.beforeRevision});
    }
    operation.status='COMMITTED';writeOperation(file,operation);
  }
  // Destination edges are idempotent; state is an exact prepared result, not
  // another increment from whatever a partial run left on disk.
  if(operation.edges.length)transactEntries(join(dir,'edges.jsonl'),snapshot=>{
    const known=new Set(snapshot.entries.map(e=>edgeKey(e as unknown as Edge)));
    const fresh=operation.edges.filter(e=>{const key=edgeKey(e);if(known.has(key))return false;known.add(key);return true;});
    const suffix=fresh.length?Buffer.from(fresh.map(e=>JSON.stringify(e)).join('\n')+'\n'):Buffer.alloc(0);
    return{raw:Buffer.concat([snapshot.rawBytes,snapshot.rawBytes.length&&snapshot.rawBytes.at(-1)!==10&&suffix.length?Buffer.from('\n'):Buffer.alloc(0),suffix])};
  });
  saveMaintainState(dir,operation.state);
  saveReceipt(dir,operation);
  operation.status='FINALIZED';delete operation.targetBase64;writeOperation(file,operation);
  return operation.result;
}
function runConsolidationLocked(opts:ConsolidationOptions,scheduled=false):ConsolidateRunResult {
  const dir = String(opts.dir || '').trim();
  if (!dir) return { ran: false, reason: 'no dir' };
  const cfg = maintainCfg(opts.maintain);
  if (!cfg.enabled) return { ran: false, reason: 'disabled' };
  const entriesFile = join(dir, 'entries.jsonl');
  if(opts.backupDir!==undefined&&(typeof opts.backupDir!=='string'||!isAbsolute(opts.backupDir)))throw Error('INVALID_CONSOLIDATION_BACKUP_DIRECTORY');
  const operationId=opts.operationId??randomUUID();

  const now = opts.now ?? Date.now();
  const t0 = Date.now();
  const operationFile=join(dir,'.consolidation-operation.json');
  let digest:string|undefined;
  if(opts.operationId!==undefined){if(typeof opts.operationId!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/.test(opts.operationId))throw Error('INVALID_CONSOLIDATION_OPERATION_ID');digest=requestDigest(opts);receiptRows(readEntriesSnapshot(receiptFile(dir)));}
  try{
    const pending=JSON.parse(readFileSync(operationFile,'utf8')) as ConsolidationOperation;
    if(pending.schema!==1||pending.checksum!==operationChecksum(pending)||!['PREPARED','COMMITTED','FINALIZED'].includes(pending.status))throw Error('CONSOLIDATION_JOURNAL_CORRUPT');
    if(pending.status!=='FINALIZED'){
      if(opts.operationId===pending.operationId&&pending.requestDigest!==digest)throw Error('CONSOLIDATION_OPERATION_CONFLICT');
      const recovered=finalizeOperation(dir,pending);
      if(!opts.operationId||opts.operationId===pending.operationId)return{...recovered,reason:'recovered'};
    }
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(opts.operationId){
    const known=receiptRows(readEntriesSnapshot(receiptFile(dir))).find(row=>row.id===opts.operationId);
    if(known){if(known.requestDigest!==digest)throw Error('CONSOLIDATION_OPERATION_CONFLICT');return{...known.result!,operationId:opts.operationId,ran:false,reason:'already-finalized'};}
  }
  if(scheduled){const due=shouldConsolidate(loadMaintainState(dir),now,opts.maintain);if(!due.run)return{ran:false,reason:due.reason};}
  const settleNoop=(reason:string,sourceRevision:string):ConsolidateRunResult=>{
    if(!digest)return{ran:false,reason};
    const operation:ConsolidationOperation={schema:1,operationId,requestDigest:digest,status:'PREPARED',beforeRevision:sourceRevision,targetRevision:sourceRevision,state:{...loadMaintainState(dir),consolidationLedgerVersion:1},edges:[],result:{ran:false,reason,operationId}};
    writeOperation(operationFile,operation);return finalizeOperation(dir,operation);
  };
  if(!existsSync(entriesFile))return settleNoop('no entries.jsonl','missing');
  const snap = readEntriesWithRevision(entriesFile);
  const entries = snap.entries;
  if (!entries.length){if(snap.badLines.length)throw Error('CONSOLIDATION_NO_VALID_RECORDS');return settleNoop('empty',snap.revision);}

  const capacity = checkCapacity(entries, opts.capacity);

  // 外部进程仍可能写入；保存必须携带本次快照的修订。
  const { edges, stats } = consolidate(entries, now, {
    hotNodes: cfg.hotNodes,
    maxSelfReview: cfg.maxSelfReview,
    l2Support: opts.l2Support,
    impShadow: cfg.impShadow,
    // P0-B：池子按会话 scope 保底，必须用召回同口径的别名表（桌宠三种写法、群名→群号）
    aliases: loadChatAlias(dir),
  });
  const original=readEntriesSnapshot(entriesFile);
  if(original.revision!==snap.revision)throw Object.assign(Error('修订已变化'),{code:'CONFLICT'});
  const targetBytes=Buffer.concat([Buffer.from(entries.map(e=>JSON.stringify(e)).join('\n')+'\n'),...original.badLineBytes]);
  const backup=opts.backupDir?prepareBackup(opts.backupDir,operationId,original.rawBytes):undefined;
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
    edges.splice(0,edges.length,...fresh);edgesAdded=fresh.length;
  }

  const tookMs = Date.now() - t0;
  const prev = loadMaintainState(dir);
  const nextState:MaintainState={
    ...prev,
    ...(digest?{consolidationLedgerVersion:1}:{}),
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
  };
  const operation:ConsolidationOperation={schema:1,operationId,...(digest?{requestDigest:digest}:{}),...(backup?{backup}:{}),status:'PREPARED',beforeRevision:snap.revision,targetRevision:sha256(targetBytes),targetBase64:targetBytes.toString('base64'),state:nextState,edges,result:{ran:true,reason:'ok',stats,edgesAdded,tookMs,capacity,...(opts.operationId?{operationId:opts.operationId}:{})}};
  writeOperation(operationFile,operation);
  finalizeOperation(dir,operation);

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

  try { opts.log?.(
    `巩固完成：合并 ${stats.merged}、晋升 ${stats.promoted}、降档 ${stats.demoted}、自审 ${stats.selfReviewed ?? 0}、` +
      `情绪回归 ${stats.valenceDecayed}、下沉 ${stats.sunk}、时间边 +${edgesAdded}，${tookMs}ms（有效 ${capacity.valid}/${capacity.total}）`
  ); } catch { /* Diagnostics cannot turn a finalized operation into a retryable failure. */ }
  return operation.result;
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
export function forceConsolidation(dir: string, log?: (m: string) => void, operationId?:string): ConsolidateRunResult {
  if(typeof operationId!=='string'||!operationId)throw Error('EXPLICIT_CONSOLIDATION_OPERATION_ID_REQUIRED');
  return runConsolidation({ dir, now: Date.now(), log,operationId,backupDir:join(resolve(dir),'.pre-consolidate') });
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
