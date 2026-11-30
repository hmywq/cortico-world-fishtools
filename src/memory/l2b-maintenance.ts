import {readFileSync,lstatSync,existsSync} from 'node:fs';
import {resolve,dirname,join,basename} from 'node:path';
import {sha256,transactEntries,readEntriesSnapshot} from './txn.ts';
import {withFileSetTransaction,withFileSetBarrier,commitFileSet,readFileSet} from './file-set.ts';

type Request={path:string;scope:string;model:string;start:number;count:number};
type Item={kind:string;text:string;lines:number[]};
type Journal={schema:1;operationId:string;request:Request;requestDigest:string;sourceRevision:string;status:'ACCEPTING'|'RECEIVED'|'FINALIZED';items?:Item[];completedAt?:number};
const validPath=(p:unknown):p is string=>typeof p==='string'&&p.length<=220&&/^\d{4}-\d{2}-\d{2}\/[^/]+\.md$/.test(p)&&!/[\\:*?"<>|\x00-\x1f]/.test(p)&&p.split('/').every(s=>s&&s!=='.'&&s!=='..'&&!/[. ]$/.test(s));
function plain(file:string){for(let p=resolve(file);;p=dirname(p)){try{const s=lstatSync(p);if(s.isSymbolicLink()||(!s.isDirectory()&&(!s.isFile()||s.nlink!==1)))throw Error('UNSAFE_L2B_SOURCE');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}if(dirname(p)===p)break;}}
function capture(directory:string,path:string){const file=join(directory,path);plain(file);if(lstatSync(file).size>4*1024*1024)throw Error('L2B_SOURCE_CAPACITY');const snapshot=readEntriesSnapshot(file),raw=snapshot.rawBytes.toString('utf8');if(!Buffer.from(raw).equals(snapshot.rawBytes)||raw.includes('\0'))throw Error('L2B_SOURCE_ENCODING');return{revision:snapshot.revision,lines:raw.split(/\r?\n/)};}
function itemsOf(value:unknown,request:Request):Item[]{
 if(!Array.isArray(value)||value.length>200||Buffer.byteLength(JSON.stringify(value))>1024*1024)throw Error('INVALID_L2B_RESULT');
 return value.map(item=>{if(!item||!['fact','event','identity','rule','task'].includes(item.kind)||typeof item.text!=='string'||!item.text.trim()||Array.from(item.text).length>2000||!Array.isArray(item.lines)||!item.lines.length||item.lines.length>32||item.lines.some((n:any)=>!Number.isSafeInteger(n)||n<=request.start||n>request.start+request.count))throw Error('INVALID_L2B_RESULT');return{kind:item.kind,text:item.text.trim(),lines:[...new Set(item.lines as number[])]};});
}
function bytes(journal:Journal){return Buffer.from(JSON.stringify({...journal,checksum:sha256(JSON.stringify(journal))})+'\n');}
function readJournal(file:string):Journal|undefined{
 plain(file);if(!existsSync(file))return undefined;if(lstatSync(file).size>2*1024*1024)throw Error('L2B_JOURNAL_CORRUPT');
 try{const{checksum,...j}=JSON.parse(readFileSync(file,'utf8'));if(j.schema!==1||checksum!==sha256(JSON.stringify(j))||!/^[a-zA-Z0-9_-]{1,90}$/.test(j.operationId)||!['ACCEPTING','RECEIVED','FINALIZED'].includes(j.status)||j.requestDigest!==sha256(JSON.stringify(j.request))||!validPath(j.request?.path)||!/^([a-f0-9]{64})$/.test(j.sourceRevision))throw Error();if(j.status!=='ACCEPTING')itemsOf(j.items,j.request);return j as Journal;}catch{throw Error('L2B_JOURNAL_CORRUPT');}
}
/** Host-only invocation port. No network implementation or ambient endpoint. */
export async function refineL2b({directory,path,scope,model,start,count,operationId,expectedSourceRevision,invoke}:Request&{directory:string;operationId:string;expectedSourceRevision?:string;invoke:(request:Readonly<Request&{lines:readonly string[]}>)=>Promise<unknown>}){
 if(!validPath(path)||typeof scope!=='string'||!/^(pet|[pg]\d{5,12})$/.test(scope)||typeof model!=='string'||!model||model.length>128||!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(count)||count<1||count>150||typeof operationId!=='string'||!/^[a-zA-Z0-9_-]{1,90}$/.test(operationId)||typeof invoke!=='function')throw Error('INVALID_L2B_REQUEST');
 directory=resolve(directory);const request:Request={path,scope,model,start,count},requestDigest=sha256(JSON.stringify(request)),journalPath='.l2b-operations/'+operationId+'.json',file=join(directory,journalPath);
 if(expectedSourceRevision!==undefined&&(typeof expectedSourceRevision!=='string'||!/^[a-f0-9]{64}$/.test(expectedSourceRevision)))throw Error('INVALID_L2B_REQUEST');
 const prepared=withFileSetTransaction(directory,()=>{
  const prior=readJournal(file);if(prior){if(prior.operationId!==operationId||prior.requestDigest!==requestDigest||expectedSourceRevision!==undefined&&prior.sourceRevision!==expectedSourceRevision)throw Error('L2B_OPERATION_CONFLICT');if(prior.status==='ACCEPTING')throw Error('L2B_UNKNOWN_REQUIRES_RECONCILIATION');return{journal:prior};}
  if(readEntriesSnapshot(join(directory,'l2b-props.jsonl')).entries.some((row:any)=>row.operationId===operationId))throw Error('L2B_OPERATION_HISTORY_MISSING');
  const source=capture(directory,path);if(expectedSourceRevision!==undefined&&source.revision!==expectedSourceRevision)throw Error('L2B_SOURCE_CHANGED');if(start+count>source.lines.length)throw Error('INVALID_L2B_CHUNK');const journal:Journal={schema:1,operationId,request,requestDigest,sourceRevision:source.revision,status:'ACCEPTING'};transactEntries(file,()=>({raw:bytes(journal)}));return{journal,lines:source.lines.slice(start,start+count)};
 });
 if(prepared.lines){
  const items=itemsOf(await invoke(Object.freeze({...request,lines:Object.freeze(prepared.lines)})),request);
  withFileSetTransaction(directory,()=>{const current=readJournal(file);if(!current||current.status!=='ACCEPTING'||current.requestDigest!==requestDigest||current.sourceRevision!==prepared.journal.sourceRevision)throw Error('L2B_OPERATION_CONFLICT');transactEntries(file,()=>({raw:bytes({...current,status:'RECEIVED',items})}));});
 }
 return withFileSetTransaction(directory,()=>{
  const journal=readJournal(file);if(!journal||journal.requestDigest!==requestDigest)throw Error('L2B_OPERATION_CONFLICT');
  if(journal.status==='FINALIZED')return{status:'FINALIZED',operationId,completedAt:journal.completedAt,items:journal.items!.length};
  if(journal.status!=='RECEIVED')throw Error('L2B_UNKNOWN_REQUIRES_RECONCILIATION');
  let source;try{source=capture(directory,path);}catch{throw Error('L2B_SOURCE_CHANGED');}if(source.revision!==journal.sourceRevision)throw Error('L2B_SOURCE_CHANGED');
  const snapshots=readFileSet({directory,paths:['l2b-props.jsonl',journalPath]}),original=snapshots[0].rawBytes,parts:Buffer[]=[];
  for(let at=0;at<original.length;){const newline=original.indexOf(10,at),end=newline<0?original.length:newline+1,span=original.subarray(at,end);at=end;let row;try{const text=span.toString('utf8');if(!Buffer.from(text).equals(span))throw Error();row=JSON.parse(text);}catch{parts.push(span);continue;}
   if(row.source===path&&row.start===start&&row.scope===scope&&row.sourceRevision&&!row.invalid)parts.push(Buffer.from(JSON.stringify({...row,invalid:true,supersededBy:operationId})+(span.at(-1)===10?(span.at(-2)===13?'\r\n':'\n'):'')));else parts.push(span);
  }
  const completedAt=Date.now(),block={day:path.slice(0,10),chat:basename(path,'.md'),start,source:path,sourceRevision:source.revision,scope,layer:'l2b',model,operationId,at:new Date(completedAt).toISOString(),items:journal.items!.map((item,i)=>({...item,id:'b_'+sha256(operationId).slice(0,20)+'_'+i,scope,lines:item.lines.map(n=>n-1)}))};
  const before=Buffer.concat(parts),output=Buffer.concat([before,before.length&&before.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),Buffer.from(JSON.stringify(block)+'\n')]);
  commitFileSet({directory,operationId:'l2b-'+operationId,changes:[{path:'l2b-props.jsonl',expectedRevision:snapshots[0].committedRevision,bytes:output},{path:journalPath,expectedRevision:snapshots[1].committedRevision,bytes:bytes({...journal,status:'FINALIZED',completedAt})}]});
  return{status:'FINALIZED',operationId,completedAt,items:block.items.length};
 });
}
export function currentL2bSource(directory:string,block:any):boolean{
 if(block?.invalid)return false;if(block?.sourceRevision===undefined)return true;
 if(!validPath(block.source)||typeof block.sourceRevision!=='string'||!/^[a-f0-9]{64}$/.test(block.sourceRevision))return false;
 try{return capture(directory,block.source).revision===block.sourceRevision;}catch{return false;}
}
export function readCurrentL2bSnapshot(directory:string):{blocks:any[];revision:string}{
 const file=join(directory,'l2b-props.jsonl');return withFileSetBarrier(file,()=>{
  const snapshot=readEntriesSnapshot(file),current=snapshot.entries.filter(block=>currentL2bSource(directory,block)),ids=[...new Set(current.map(block=>block?.operationId).filter((id):id is string=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,90}$/.test(id)))],verified=new Set<string>();
  for(let at=0;at<ids.length;at+=512){const batch=ids.slice(at,at+512);try{verifyL2bReceipt(directory,batch);for(const id of batch)verified.add(id);}catch{for(const id of batch)try{verifyL2bReceipt(directory,[id]);verified.add(id);}catch{}}}
  const blocks=current.filter(block=>typeof block?.operationId==='string'&&verified.has(block.operationId)),revision=sha256(JSON.stringify([snapshot.revision,blocks.map(block=>block.operationId)]));return{blocks,revision};
 });
}
export function verifyL2bReceipt(directory:string,operationIds:unknown){
 if(!Array.isArray(operationIds)||operationIds.length>512||operationIds.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,90}$/.test(id))||new Set(operationIds).size!==operationIds.length)throw Error('INVALID_L2B_RECEIPT');
 return withFileSetTransaction(directory,()=>{const rows=readEntriesSnapshot(join(directory,'l2b-props.jsonl')).entries as any[];let completedAt=0;
  for(const id of operationIds){
   const journal=readJournal(join(directory,'.l2b-operations',id+'.json'));if(!journal||journal.status!=='FINALIZED'||journal.operationId!==id||!Number.isSafeInteger(journal.completedAt))throw Error('L2B_RECEIPT_UNCONFIRMED');
   const blocks=rows.filter(row=>row.operationId===id),block=blocks[0];
   if(blocks.length!==1||block.sourceRevision!==journal.sourceRevision||block.source!==journal.request.path||block.scope!==journal.request.scope||!Array.isArray(block.items)||block.items.length!==journal.items!.length)throw Error('L2B_RECEIPT_UNCONFIRMED');
   for(let i=0;i<block.items.length;i++){
    const item=block.items[i];
    if(!item||item.id!=='b_'+sha256(id).slice(0,20)+'_'+i||item.scope!==journal.request.scope||!Array.isArray(item.lines)||JSON.stringify({kind:item.kind,text:item.text,lines:item.lines.map((n:number)=>n+1)})!==JSON.stringify(journal.items![i]))throw Error('L2B_RECEIPT_UNCONFIRMED');
   }
   completedAt=Math.max(completedAt,journal.completedAt!);
  }
  return{status:'FINALIZED',operationIds:[...operationIds],completedAt};
 });
}
