import {readFileSync,lstatSync} from 'node:fs';
import {join,resolve,relative,isAbsolute,dirname} from 'node:path';
import {createVerifiedBackup,verifyBackup} from './backup.ts';
import {sha256,transactEntries,withWriterLock} from './txn.ts';
type Request={backupDirectory:string;manifestRevision:string;destination:string;operationId:string};
function plain(file:string){for(let p=resolve(file);;p=dirname(p)){try{const s=lstatSync(p);if(s.isSymbolicLink()||(!s.isDirectory()&&(!s.isFile()||s.nlink!==1)))throw Error('UNSAFE_RESTORE_PATH');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}if(dirname(p)===p)break;}}
const within=(root:string,file:string)=>{const r=relative(root.toLowerCase(),file.toLowerCase());return !r||r!=='..'&&!r.startsWith('..'+(process.platform==='win32'?'\\':'/'))&&!isAbsolute(r);};
/** Reconstruct an independently verified immutable generation in a separate
 * destination. This never switches a live directory or deletes later writes.
 * Requires the operator's pinned backup manifest revision, not a fresh guess.
 * Reuses the existing durable copy protocol; native race-safe cutover and full
 * production inventory/recovery metadata remain deployment responsibilities. */
export function stageVerifiedRestore(request:Request){
 const {manifestRevision,operationId}=request;
 if(!isAbsolute(request.backupDirectory)||!isAbsolute(request.destination)||!/^[a-f0-9]{64}$/.test(manifestRevision)||!/^[a-zA-Z0-9_-]{1,96}$/.test(operationId))throw Error('INVALID_RESTORE_REQUEST');
 const backupDirectory=resolve(request.backupDirectory),destination=resolve(request.destination);
 if(within(backupDirectory,destination)||within(destination,backupDirectory))throw Error('RESTORE_REQUIRES_SEPARATE_DESTINATION');
 plain(backupDirectory);plain(destination);
 const verified=verifyBackup({directory:backupDirectory});
 if(verified.manifestRevision!==manifestRevision)throw Error('RESTORE_BACKUP_REVISION_CONFLICT');
 const manifestBytes=readFileSync(join(backupDirectory,'manifest.json'));
 if(sha256(manifestBytes)!==manifestRevision)throw Error('RESTORE_BACKUP_REVISION_CONFLICT');
 const manifest=JSON.parse(manifestBytes.toString('utf8'));
 const paths=manifest.members.map((m:{path:string})=>m.path);
 const intent={schema:1,operationId,backupDirectory,manifestRevision,members:manifest.members};
 const encoded=Buffer.from(JSON.stringify({...intent,checksum:sha256(JSON.stringify(intent))})+'\n');
 const receipt=join(destination,'.restore-operations',operationId+'.json');
 return withWriterLock(join(destination,'.restore-locks',operationId),()=>{
  plain(receipt);
  transactEntries(receipt,s=>{
   if(s.bytes&&!s.rawBytes.equals(encoded))throw Error('RESTORE_OPERATION_CONFLICT');
   return {raw:encoded};
  });
  const result=createVerifiedBackup({directory:join(backupDirectory,'data'),destination,operationId,paths});
  const restored=verifyBackup({directory:result.directory,expected:{sourceDirectory:join(backupDirectory,'data'),operationId,paths}});
  const reconstructed=JSON.parse(readFileSync(join(result.directory,'manifest.json'),'utf8'));
  if(JSON.stringify(reconstructed.members)!==JSON.stringify(manifest.members)||verifyBackup({directory:backupDirectory}).manifestRevision!==manifestRevision)throw Error('RESTORE_BYTES_NOT_VERIFIED');
  return {status:'RESTORE_STAGED' as const,operationId,directory:join(result.directory,'data'),backupManifestRevision:manifestRevision,restoreManifestRevision:restored.manifestRevision,files:restored.files,bytes:restored.bytes};
 });
}
