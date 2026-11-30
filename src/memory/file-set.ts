import {readFileSync,lstatSync,existsSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {withWriterLock,withLockedFiles,transactEntries,revisionOf,sha256,TxnError} from './txn.ts';

type Change={path:string;expectedRevision:string;bytes:Buffer};
type Participant={path:string;baseRevision:string;baseBase64:string;targetRevision:string;targetBase64:string};
type Operation={schema:1;operationId:string;digest:string;status:'PREPARED'|'COMMITTED'|'FINALIZED';participants:Participant[]};
const id=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(value);
const heldRoots=new Set<string>();
/** Existing single-file ports enter this coordinator only after a file-set
 * directory exists. This keeps legacy source readers/writers behind recovery;
 * metadata operations and already-owned synchronous scopes do not re-lock. */
export function withFileSetBarrier<T>(file:string,work:()=>T):T{
 const absolute=resolve(file),parts=absolute.split(/[\\/]/);
 if(parts.some(part=>part.toLowerCase()==='.file-set'))return work();
 for(let root=absolute;;root=dirname(root)){
  if(heldRoots.has(root.toLowerCase()))return work();
  if(existsSync(join(root,'.file-set')))return coordinate(root,resolved=>{recoverActive(resolved);return work();});
  if(dirname(root)===root)return work();
 }
}
function pathOf(root:string,path:string):string{
 if(typeof path!=='string'||path.length>240||/[\\:*?"<>|\x00-\x1f]/.test(path)||path.split('/').some(part=>!part||part==='.'||part==='..'||part.toLowerCase()==='.file-set'||/[. ]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)))throw Error('INVALID_PATH');
 return join(root,...path.split('/'));
}
function plain(file:string):void{
 for(let path=resolve(file);;path=dirname(path)){
  try{const stat=lstatSync(path);if(stat.isSymbolicLink()||(!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1)))throw Error('UNSAFE_FILE_SET_SOURCE');}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(dirname(path)===path)break;
 }
}
function json(file:string):any{
 plain(file);try{
  const {checksum,...value}=JSON.parse(readFileSync(file,'utf8'));
  if(typeof checksum!=='string'||checksum!==sha256(JSON.stringify(value)))throw Error('FILE_SET_JOURNAL_CORRUPT');return value;
 }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
}
function save(file:string,value:Record<string,unknown>):void{
 plain(file);const checksum=sha256(JSON.stringify(value));transactEntries(file,()=>({raw:JSON.stringify({...value,checksum})+'\n'}));
}
const journal=(root:string,operationId:string)=>join(root,'.file-set','operations',operationId+'.json');
const fingerprint=(participants:Participant[])=>sha256(JSON.stringify(participants.map(p=>({path:p.path,baseRevision:p.baseRevision,targetRevision:p.targetRevision}))));
function validate(root:string,value:any):Operation{
 if(value?.schema!==1||!id(value.operationId)||!['PREPARED','COMMITTED','FINALIZED'].includes(value.status)||!Array.isArray(value.participants)||!value.participants.length||value.participants.length>128)throw Error('FILE_SET_JOURNAL_CORRUPT');
 const paths=new Set<string>();let bytes=0;
 for(const part of value.participants){
  const path=pathOf(root,part.path).toLowerCase();if(paths.has(path))throw Error('FILE_SET_JOURNAL_CORRUPT');paths.add(path);
  for(const field of ['base','target']){
   const encoded=part[field+'Base64'];if(typeof encoded!=='string')throw Error('FILE_SET_JOURNAL_CORRUPT');const raw=Buffer.from(encoded,'base64');bytes+=raw.length;
   if(encoded!==raw.toString('base64')||(field==='base'&&part.baseRevision==='missing'?raw.length!==0:sha256(raw)!==part[field+'Revision']))throw Error('FILE_SET_JOURNAL_CORRUPT');
  }
 }
 if(bytes>64*1024*1024||value.digest!==fingerprint(value.participants))throw Error('FILE_SET_JOURNAL_CORRUPT');return value;
}
function finish(root:string,operation:Operation):{status:'FINALIZED';operationId:string;recovered:boolean}{
 if(operation.status==='FINALIZED')return{status:'FINALIZED',operationId:operation.operationId,recovered:true};
 const paths=operation.participants.map(p=>pathOf(root,p.path));paths.forEach(plain);
 withLockedFiles(paths,port=>{
  // Check every participant before the first write. A later unrelated commit
  // is never guessed to be part of this operation or silently overwritten.
  for(let i=0;i<paths.length;i++){
   const current=revisionOf(paths[i]),part=operation.participants[i];
   if(current!==part.baseRevision&&current!==part.targetRevision)throw Error('FILE_SET_UNKNOWN_REQUIRES_RECONCILIATION');
  }
  for(let i=0;i<paths.length;i++){
   const part=operation.participants[i],current=revisionOf(paths[i]);
   if(current!==part.targetRevision)port.replace(paths[i],Buffer.from(part.targetBase64,'base64'),part.baseRevision);
  }
  operation.status='COMMITTED';save(journal(root,operation.operationId),operation);
  operation.status='FINALIZED';save(journal(root,operation.operationId),operation);
 });return{status:'FINALIZED',operationId:operation.operationId,recovered:true};
}
function recoverActive(root:string):void{
 const active=json(join(root,'.file-set','active.json'));if(!active)return;
 if(!id(active.operationId))throw Error('FILE_SET_JOURNAL_CORRUPT');
 const record=json(journal(root,active.operationId));if(!record)throw Error('FILE_SET_JOURNAL_MISSING');if(record.operationId!==active.operationId)throw Error('FILE_SET_JOURNAL_CORRUPT');finish(root,validate(root,record));
}
function coordinate<T>(directory:string,work:(root:string)=>T):T{
 const root=resolve(directory),key=root.toLowerCase();plain(root);plain(join(root,'.file-set'));
 if(heldRoots.has(key))return work(root);
 // A parent capture must also serialize nested coordinators. Always acquire
 // known roots from ancestor to descendant, independent of the writer's port.
 const roots:string[]=[];for(let path=root;;path=dirname(path)){if(path===root||existsSync(join(path,'.file-set')))roots.push(path);if(dirname(path)===path)break;}roots.reverse();
 const take=(index:number):T=>{
  if(index===roots.length)return work(root);
  const current=roots[index],held=current.toLowerCase();if(heldRoots.has(held))return take(index+1);
  plain(join(current,'.file-set'));
  return withWriterLock(join(current,'.file-set','coordinator'),()=>{heldRoots.add(held);try{if(current!==root)recoverActive(current);return take(index+1);}finally{heldRoots.delete(held);}});
 };
 return take(0);
}
/** Host-only synchronous capture/commit scope. All shared single-file ports
 * enter this same coordinator once it exists. Never retain ownership. */
export function withFileSetTransaction<T>(directory:string,work:()=>T):T{
 return coordinate(directory,root=>{
  recoverActive(root);const value=work();
  if(value&&typeof(value as {then?:unknown}).then==='function')throw Error('ASYNC_FILE_SET_UNSUPPORTED');
  return value;
 });
}
/** Retained exact completion, independent of the current participant bytes. */
export function readFileSetOperation({directory,operationId}:{directory:string;operationId:string}){
 if(!id(operationId))throw Error('INVALID_FILE_SET_OPERATION');
 return coordinate(directory,root=>{
  recoverActive(root);const value=json(journal(root,operationId));if(!value)return undefined;
  const operation=validate(root,value);if(operation.operationId!==operationId)throw Error('FILE_SET_JOURNAL_CORRUPT');
  finish(root,operation);
  return{operationId,targets:operation.participants.map(p=>({path:p.path,revision:p.targetRevision,bytes:Buffer.from(p.targetBase64,'base64')}))};
 });
}
export function commitFileSet({directory,operationId,changes}:{directory:string;operationId:string;changes:Change[]}):{status:'FINALIZED';operationId:string;recovered:boolean}{
 if(!id(operationId)||!Array.isArray(changes)||!changes.length||changes.length>128)throw Error('INVALID_FILE_SET_OPERATION');
 const root=resolve(directory),seen=new Set<string>();let bytes=0;
 const captured=changes.map(change=>{
  const file=pathOf(root,change.path),key=file.toLowerCase();if(seen.has(key))throw Error('INVALID_PATH');seen.add(key);
  if(!Buffer.isBuffer(change.bytes)||typeof change.expectedRevision!=='string')throw Error('INVALID_FILE_SET_OPERATION');
  bytes+=change.bytes.length;if(bytes>32*1024*1024)throw Error('FILE_SET_CAPACITY');return{...change,bytes:Buffer.from(change.bytes)};
 }).sort((a,b)=>a.path.toLowerCase()<b.path.toLowerCase()?-1:1);
 return coordinate(directory,root=>{
  const previous=json(journal(root,operationId));
  if(previous){const record=validate(root,previous),digest=fingerprint(captured.map(c=>({path:c.path,baseRevision:c.expectedRevision,targetRevision:sha256(c.bytes),baseBase64:'',targetBase64:''})));
   if(record.operationId!==operationId)throw Error('FILE_SET_JOURNAL_CORRUPT');
   if(record.digest!==digest)throw Error('FILE_SET_OPERATION_CONFLICT');recoverActive(root);save(join(root,'.file-set','active.json'),{operationId});return finish(root,record);
  }
  recoverActive(root);
  const paths=captured.map(c=>pathOf(root,c.path));paths.forEach(plain);
  const participants=withLockedFiles(paths,port=>captured.map((change,i)=>{
   if(revisionOf(paths[i])!==change.expectedRevision)throw new TxnError('CONFLICT','文件集来源修订已变化');
   const snapshot=port.read(paths[i]);return{path:change.path,baseRevision:change.expectedRevision,baseBase64:snapshot.rawBytes.toString('base64'),targetRevision:sha256(change.bytes),targetBase64:change.bytes.toString('base64')};
  }));
  const operation:Operation={schema:1,operationId,status:'PREPARED',participants,digest:fingerprint(participants)};
  validate(root,operation);save(journal(root,operationId),operation);save(join(root,'.file-set','active.json'),{operationId});
  const result=finish(root,operation);return{...result,recovered:false};
 });
}
export function recoverFileSet({directory,operationId}:{directory:string;operationId:string}){
 if(!id(operationId))throw Error('INVALID_FILE_SET_OPERATION');return coordinate(directory,root=>{
  const value=json(journal(root,operationId));if(!value)throw Error('FILE_SET_OPERATION_NOT_FOUND');if(value.operationId!==operationId)throw Error('FILE_SET_JOURNAL_CORRUPT');recoverActive(root);return finish(root,validate(root,value));
 });
}
export function readFileSet({directory,paths}:{directory:string;paths:string[]|(()=>string[])}){
 return coordinate(directory,root=>{
  recoverActive(root);const files=(typeof paths==='function'?paths():paths).map(path=>pathOf(root,path));files.forEach(plain);return withLockedFiles(files,port=>files.map(file=>({...port.read(file),committedRevision:revisionOf(file)})));
 });
}
