import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {isDeepStrictEqual} from 'node:util';
import {commitFileSet,readFileSetOperation,readFileSet,withFileSetTransaction} from './file-set.ts';
import {snapshotFromBytes,sha256} from './txn.ts';
import {planSplit,mergeColdBytes,unpackEntry,type SplitOptions} from './splitdb.ts';
import type {Entry} from './store.ts';

/** Source consistency only. This is not a native hostile-path security broker.
 * Every production hot/cold reader and writer must use the set protocol before
 * enabling archive apply in a running installation. */
function coldPaths(directory:string):string[]{
 const paths:string[]=[];
 let folders;try{folders=readdirSync(join(directory,'cold'),{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return paths;throw error;}
 for(const folder of folders){
  if(folder.isSymbolicLink())throw Error('UNSAFE_ARCHIVE_PATH');if(!folder.isDirectory())continue;
  for(const item of readdirSync(join(directory,'cold',folder.name),{withFileTypes:true})){
   if(item.isSymbolicLink())throw Error('UNSAFE_ARCHIVE_PATH');if(item.isFile()&&/^\d{4}-\d{2}\.jsonl(?:\.gz)?$/.test(item.name))paths.push(`cold/${folder.name}/${item.name}`);
  }
 }return paths.sort();
}
function unpack(file:string,bytes:Buffer):Entry[]{
 if(!bytes.length)return[];
 const raw=file.endsWith('.gz')?gunzipSync(bytes):bytes;
 return snapshotFromBytes(file,raw).entries.map(unpackEntry).filter((entry):entry is Entry=>entry!==null);
}
export function readArchiveSnapshot(directory:string){
 const snapshots=readFileSet({directory,paths:()=>['entries.jsonl',...coldPaths(directory)]});
 return{hot:snapshots[0],cold:snapshots.slice(1).flatMap(snapshot=>unpack(snapshot.file,snapshot.rawBytes)),snapshots};
}
/** Unknown objects and malformed spans remain hot. Duplicate entry IDs are
 * accepted only when every original field agrees; never choose a winner. */
function archiveEntries(raw:unknown[]):Entry[]{
 const seen=new Map<string,Entry>();
 for(const value of raw){
  if(!unpackEntry(value))continue;
  const entry=value as Entry,previous=seen.get(entry.id);
  if(previous&&!isDeepStrictEqual(previous,entry))throw Error('ARCHIVE_ID_CONFLICT');
  seen.set(entry.id,entry);
 }
 return[...seen.values()];
}
function retainHot(original:Buffer,archived:Map<string,Entry>):Buffer{
 const spans:Buffer[]=[];
 for(let start=0;start<original.length;){
  const newline=original.indexOf(10,start),end=newline<0?original.length:newline+1,span=original.subarray(start,end);start=end;
  const parsed=snapshotFromBytes('',span),entry=parsed.entries[0];
  if(parsed.entries.length===1&&unpackEntry(entry)&&isDeepStrictEqual(archived.get(String(entry.id)),entry))continue;
  spans.push(span);
 }return Buffer.concat(spans);
}
export function archiveCold({directory,operationId,options}:{directory:string;operationId:string;options:SplitOptions}){
 if(!/^[a-zA-Z0-9_-]{1,100}$/.test(operationId))throw Error('INVALID_ARCHIVE_OPERATION');
 // A clock-relative migration must bind an explicit instant for replay.
 if(!options?.beforeDay&&!Number.isFinite(options?.now))throw Error('ARCHIVE_REQUIRES_STABLE_CUTOFF');
 const optionKey=sha256(JSON.stringify({beforeDay:options.beforeDay??null,now:options.now??null,hotDays:options.hotDays??14,keepLevels:options.keepLevels??['important','core'],gzip:options.gzip!==false,alias:options.alias?[...options.alias].sort(([a],[b])=>a<b?-1:a>b?1:0):[]}));
 const receiptPath=String.raw`archive-operations/${operationId}.json`;
 return withFileSetTransaction(directory,()=>{
  const previous=readFileSetOperation({directory,operationId});
  const currentReceipt=readFileSet({directory,paths:[receiptPath]})[0];
  if(previous){
   // The checksummed journal binds replay to its original output. A mutable
   // receipt alone cannot redefine the operation or its completion counts.
   const target=previous.targets.find(part=>part.path===receiptPath);
   if(!target)throw Error('ARCHIVE_OPERATION_CONFLICT');
   let receipt;try{receipt=JSON.parse(target.bytes.toString('utf8'));}catch{throw Error('ARCHIVE_OPERATION_CONFLICT');}
   if(receipt?.schema!==1||receipt.optionKey!==optionKey||!Number.isSafeInteger(receipt.archived)||receipt.archived<0||!Number.isSafeInteger(receipt.hot)||receipt.hot<0)throw Error('ARCHIVE_OPERATION_CONFLICT');
   if(!currentReceipt.rawBytes.equals(target.bytes))throw Error('ARCHIVE_RECEIPT_CONFLICT');
   return{status:'FINALIZED' as const,operationId,recovered:true,archived:receipt.archived as number};
  }
  if(currentReceipt.committedRevision!=='missing')throw Error('ARCHIVE_OPERATION_HISTORY_MISSING');
  const initial=readArchiveSnapshot(directory),hot=archiveEntries(initial.hot.entries),plan=planSplit(hot,options);
  const paths=plan.files.map(file=>String.raw`cold/${file.slug}/${file.month}.jsonl${options.gzip===false?'':'.gz'}`);
  const participants=readFileSet({directory,paths:['entries.jsonl',...paths,receiptPath]});
  if(participants[0].committedRevision!==initial.hot.committedRevision)throw Error('ARCHIVE_SOURCE_CONFLICT');
  if(participants.at(-1)!.committedRevision!=='missing')throw Error('ARCHIVE_OPERATION_HISTORY_MISSING');
  const coldChanges=plan.files.map((file,i)=>{
   const snapshot=participants[i+1],merged=mergeColdBytes(paths[i],snapshot.rawBytes,file.entries);
   return{path:paths[i],expectedRevision:snapshot.committedRevision,bytes:merged.raw};
  });
  const receipt=Buffer.from(JSON.stringify({schema:1,optionKey,archived:plan.cold.length,hot:plan.hot.length})+'\n');
  const result=commitFileSet({directory,operationId,changes:[
   {path:'entries.jsonl',expectedRevision:initial.hot.committedRevision,bytes:retainHot(initial.hot.rawBytes,new Map(plan.cold.map(entry=>[entry.id,entry])))},
   ...coldChanges,
   {path:receiptPath,expectedRevision:participants.at(-1)!.committedRevision,bytes:receipt},
  ]});
  return{...result,archived:plan.cold.length};
 });
}
