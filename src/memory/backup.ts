import {readFileSync,lstatSync,existsSync,readdirSync,mkdirSync,renameSync} from 'node:fs';
import {join,resolve,dirname,relative,isAbsolute} from 'node:path';
import {sha256,withWriterLock,withLockedFiles,readEntriesSnapshot} from './txn.ts';
import {withFileSetTransaction} from './file-set.ts';

type Member={path:string;bytes:number;revision:string};
type Manifest={schema:1;operationId:string;sourceKey:string;createdAt:number;members:Member[]};
const MAX_FILE=32*1024*1024,MAX_TOTAL=128*1024*1024;
const validId=(id:unknown):id is string=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(id);
const validPath=(path:unknown):path is string=>typeof path==='string'&&path.length>0&&path.length<=240&&!/[\\:*?"<>|\x00-\x1f]/.test(path)&&path.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!/[. ]$/.test(p)&&! /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p));
function plain(file:string){for(let path=resolve(file);;path=dirname(path)){try{const st=lstatSync(path);if(st.isSymbolicLink()||(!st.isDirectory()&&(!st.isFile()||st.nlink!==1)))throw Error('UNSAFE_BACKUP_SOURCE');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}if(dirname(path)===path)break;}}
function pathsOf(paths:string[]){if(!Array.isArray(paths)||!paths.length||paths.length>4096||paths.some(p=>!validPath(p))||new Set(paths.map(p=>p.toLowerCase())).size!==paths.length)throw Error('INVALID_BACKUP_INVENTORY');return[...paths].sort();}
function manifestBytes(value:Manifest){return Buffer.from(JSON.stringify({...value,checksum:sha256(JSON.stringify(value))})+'\n');}
function readManifest(directory:string):{manifest:Manifest;revision:string}{
 const file=join(directory,'manifest.json');plain(file);if(lstatSync(file).size>2*1024*1024)throw Error('BACKUP_MANIFEST_CORRUPT');const bytes=readFileSync(file);
 try{const{checksum,...m}=JSON.parse(bytes.toString('utf8'));if(checksum!==sha256(JSON.stringify(m))||m.schema!==1||!validId(m.operationId)||!/^[a-f0-9]{64}$/.test(m.sourceKey)||!Number.isSafeInteger(m.createdAt)||!Array.isArray(m.members))throw Error();const paths=pathsOf(m.members.map((p:Member)=>p.path));let total=0;for(let i=0;i<paths.length;i++){const p=m.members[i];if(p.path!==paths[i]||!Number.isSafeInteger(p.bytes)||p.bytes<0||p.bytes>MAX_FILE||!/^[a-f0-9]{64}$/.test(p.revision))throw Error();total+=p.bytes;}if(total>MAX_TOTAL)throw Error();return{manifest:m as Manifest,revision:sha256(bytes)};}catch{throw Error('BACKUP_MANIFEST_CORRUPT');}
}
function inventory(directory:string):string[]{const files:string[]=[];let visited=0;const walk=(root:string,depth=0)=>{if(depth>32)throw Error('BACKUP_MEMBERS_CHANGED');plain(root);for(const name of readdirSync(root)){if(++visited>10000)throw Error('BACKUP_MEMBERS_CHANGED');const file=join(root,name);plain(file);if(lstatSync(file).isDirectory())walk(file,depth+1);else files.push(relative(directory,file).replace(/\\/g,'/'));}};walk(directory);return files.sort();}
function inspect(directory:string,manifest:Manifest,partial=false){
 const expected=['manifest.json',...manifest.members.map(m=>'data/'+m.path)].sort(),actual=inventory(directory);
 if(actual.some(p=>!expected.includes(p))||!partial&&JSON.stringify(actual)!==JSON.stringify(expected))throw Error('BACKUP_MEMBERS_CHANGED');
 for(const member of manifest.members){const file=join(directory,'data',member.path);if(partial&&!existsSync(file))continue;plain(file);const stat=lstatSync(file);if(stat.size!==member.bytes)throw Error('BACKUP_MEMBER_MISMATCH');const bytes=readFileSync(file);if(bytes.length!==member.bytes||sha256(bytes)!==member.revision)throw Error('BACKUP_MEMBER_MISMATCH');}
}
export function verifyBackup({directory,expected}:{directory:string;expected?:{sourceDirectory:string;operationId:string;paths:string[]}}){
 directory=resolve(directory);plain(directory);const{manifest,revision}=readManifest(directory);inspect(directory,manifest);
 if(expected&&(manifest.sourceKey!==sha256(resolve(expected.sourceDirectory).toLowerCase())||manifest.operationId!==expected.operationId||JSON.stringify(manifest.members.map(m=>m.path))!==JSON.stringify(pathsOf(expected.paths))))throw Error('BACKUP_OPERATION_CONFLICT');
 return{status:'FINALIZED' as const,directory,operationId:manifest.operationId,sourceKey:manifest.sourceKey,createdAt:manifest.createdAt,files:manifest.members.length,bytes:manifest.members.reduce((n,m)=>n+m.bytes,0),manifestRevision:revision};
}
function rawSource(directory:string,path:string){const file=join(directory,path);plain(file);const st=lstatSync(file);if(!st.isFile()||st.size>MAX_FILE)throw Error('BACKUP_SOURCE_CAPACITY');const snapshot=readEntriesSnapshot(file);if(snapshot.bytes>MAX_FILE)throw Error('BACKUP_SOURCE_CAPACITY');return snapshot;}
function writeExact(file:string,bytes:Buffer){plain(file);withLockedFiles([file],port=>port.replace(file,bytes,'missing'));}
export function createVerifiedBackup({directory,destination,operationId,paths}:{directory:string;destination:string;operationId:string;paths:string[]}){
 if(!isAbsolute(directory)||!isAbsolute(destination)||!validId(operationId))throw Error('INVALID_BACKUP_REQUEST');directory=resolve(directory);destination=resolve(destination);const selected=pathsOf(paths),sourceKey=sha256(directory.toLowerCase());plain(directory);plain(destination);
 const final=join(destination,operationId),staging=join(destination,'.staging-'+operationId),history=join(destination,'.backup-operations',operationId);
 // A backup member cannot recursively select its own output or lock metadata.
 for(const path of selected){const file=resolve(directory,path).toLowerCase();if(file===destination.toLowerCase()||file.startsWith(destination.toLowerCase()+'\\')||path.split('/').some(p=>p.toLowerCase()==='.file-set')||/\.lock$/i.test(path))throw Error('INVALID_BACKUP_INVENTORY');}
 return withFileSetTransaction(directory,()=>withWriterLock(join(destination,'.backup-locks',operationId),()=>{
  const match=(manifest:Manifest)=>{if(manifest.operationId!==operationId||manifest.sourceKey!==sourceKey||JSON.stringify(manifest.members.map(m=>m.path))!==JSON.stringify(selected))throw Error('BACKUP_OPERATION_CONFLICT');};
  const known=existsSync(history)?readManifest(history):undefined;if(known)match(known.manifest);
  if(known&&!existsSync(final)&&!existsSync(staging))throw Error('BACKUP_UNKNOWN_REQUIRES_RECONCILIATION');
  if(!known&&(existsSync(final)||existsSync(staging)))throw Error('BACKUP_OPERATION_HISTORY_MISSING');
  if(existsSync(final)){const{manifest,revision}=readManifest(final);match(manifest);if(revision!==known!.revision)throw Error('BACKUP_OPERATION_CONFLICT');return verifyBackup({directory:final});}
  let manifest:Manifest;
  if(existsSync(staging)&&!existsSync(join(staging,'manifest.json'))){
   // An empty staging directory may remain after the first manifest rename
   // fails. Only the retained exact intent may initialize it; never infer a
   // manifest for independently populated bytes or capture a newer source.
   plain(staging);if(!known||readdirSync(staging).length)throw Error('BACKUP_STAGING_MANIFEST_MISSING');
   writeExact(join(staging,'manifest.json'),manifestBytes(known.manifest));
  }
  if(existsSync(staging)){const captured=readManifest(staging);manifest=captured.manifest;match(manifest);if(captured.revision!==known!.revision)throw Error('BACKUP_OPERATION_CONFLICT');inspect(staging,manifest,true);}
  else{
   let total=0;const members=selected.map(path=>{const s=rawSource(directory,path);total+=s.bytes;if(total>MAX_TOTAL)throw Error('BACKUP_SOURCE_CAPACITY');return{path,bytes:s.bytes,revision:s.revision};});
   manifest={schema:1,operationId,sourceKey,createdAt:Date.now(),members};writeExact(join(history,'manifest.json'),manifestBytes(manifest));mkdirSync(staging,{recursive:true});writeExact(join(staging,'manifest.json'),manifestBytes(manifest));
  }
  for(const member of manifest.members){const file=join(staging,'data',member.path);if(existsSync(file))continue;const snapshot=rawSource(directory,member.path);if(snapshot.revision!==member.revision||snapshot.bytes!==member.bytes)throw Error('BACKUP_UNKNOWN_REQUIRES_RECONCILIATION');writeExact(file,snapshot.rawBytes);}
  verifyBackup({directory:staging});plain(staging);plain(final);renameSync(staging,final);return verifyBackup({directory:final});
 }));
}
