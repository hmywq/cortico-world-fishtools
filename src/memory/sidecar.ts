import {copyFileSync,readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {readEntriesSnapshot,transactEntries,TxnError} from './txn.ts';

/** Side stores share the entries writer protocol. Malformed spans remain on
 * disk; a failed read is not an empty source. Backups precede replacement. */
export type SidecarRow=Record<string,unknown>&{id?:string};
const observed=new WeakMap<SidecarRow[],{file:string;revision:string}>();
const key=(file:string)=>process.platform==='win32'?resolve(file).toLowerCase():resolve(file);

export function readSidecar(file:string):SidecarRow[]{
 const snapshot=readEntriesSnapshot<SidecarRow>(file);
 const rows=snapshot.entries;observed.set(rows,{file:key(file),revision:snapshot.revision});return rows;
}
export function sidecarById(file:string):Map<string,SidecarRow>{
 const map=new Map<string,SidecarRow>();for(const row of readSidecar(file))if(typeof row.id==='string')map.set(row.id,row);return map;
}
export function appendSidecar(file:string,rows:SidecarRow[]):number{
 if(!rows.length)return 0;
 const captured=JSON.parse(JSON.stringify(rows)) as SidecarRow[];
 const result=transactEntries<SidecarRow>(file,snapshot=>{
  const have=new Set(snapshot.entries.map(row=>String(row.id??'')).filter(Boolean)),fresh:SidecarRow[]=[];
  for(const row of captured){if(!row?.id||have.has(String(row.id)))continue;have.add(String(row.id));fresh.push(row);}
  if(!fresh.length)return{raw:snapshot.rawBytes,value:0};
  const separator=snapshot.bytes&&snapshot.rawBytes.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0);
  return{raw:Buffer.concat([snapshot.rawBytes,separator,Buffer.from(fresh.map(row=>JSON.stringify(row)).join('\n')+'\n')]),value:fresh.length};
 });return result.value as number;
}
/** Existing data requires the revision bound to readSidecar's exact array, or
 * an explicit revision from a trusted computed replacement. No truncate fallback. */
export function rewriteSidecar(file:string,rows:SidecarRow[],options:{expectRevision?:string}={}):void{
 const binding=observed.get(rows),expected=options.expectRevision??(binding?.file===key(file)?binding.revision:undefined);
 const captured=JSON.parse(JSON.stringify(rows)) as SidecarRow[];
 const result=transactEntries<SidecarRow>(file,snapshot=>{
  if(expected===undefined&&snapshot.bytes)throw new TxnError('BAD_SNAPSHOT','替换已有旁库必须携带已读取修订');
  if(existsSync(file)){
   const backup=`${file}.bak-${Date.now()}-${randomUUID()}`;
   copyFileSync(file,backup,1);
   if(!readFileSync(backup).equals(snapshot.rawBytes))throw Error('BACKUP_CONTENT_MISMATCH');
  }
  return{entries:captured};
 },{expectRevision:expected});
 observed.set(rows,{file:key(file),revision:result.revision});
}
/** Compatibility API: reads no longer keep a mutable or mtime-only cache. */
export function invalidateSidecar(_file?:string):void{}
export function sidecarPath(memDir:string,name:string):string{return join(memDir,name);}
