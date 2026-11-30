import {readFileSync,lstatSync,existsSync,readdirSync} from 'node:fs';
import {join,resolve,dirname,basename} from 'node:path';
import {extractEntries} from './extract.ts';
import {normalizeLevel,baseWeight} from './store.ts';
import {computeGua} from './gua.ts';
import {scrubSensitive} from './sanitize.ts';
import {sha256} from './txn.ts';
import {withFileSetTransaction,readFileSet,readFileSetOperation,commitFileSet} from './file-set.ts';

type Binding={baseId:string;id:string;digest:string;recordDigest:string};
type SourceRealm={scope:string;realmId:string};
type State={schema:1;path:string;ownerId:string;sourceRealm?:SourceRealm;operationId:string;revision:string;completedAt:number;watermark:number;baselineLine:number;baselineBytes:number;baselineRevision:string;baselineTerminated:boolean;bindings:Binding[];added:number};
function validSourceRealm(value:unknown):value is SourceRealm{
 if(!value||typeof value!=='object'||!('scope' in value)||!('realmId' in value))return false;
 return typeof value.scope==='string'&&value.scope.length>0&&value.scope.length<=128&&!/[\x00-\x1f]/.test(value.scope)
  &&typeof value.realmId==='string'&&/^[a-f0-9]{64}$/.test(value.realmId);
}
const validPath=(path:unknown):path is string=>typeof path==='string'&&path.length<=220&&!/[\\:*?"<>|\x00-\x1f]/.test(path)&&path.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!p.startsWith('.')&&!/[. ]$/.test(p))&&/^\d{4}-\d{2}-\d{2}\/[^/]+\.md$/.test(path);
const manifest=(path:string)=>'.extraction-sources/'+sha256(path.toLowerCase())+'.json';
function plain(file:string){for(let path=resolve(file);;path=dirname(path)){try{const s=lstatSync(path);if(s.isSymbolicLink()||(!s.isDirectory()&&(!s.isFile()||s.nlink!==1)))throw Error('UNSAFE_EXTRACTION_SOURCE');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}if(dirname(path)===path)break;}}
function source(directory:string,path:string){const file=join(directory,path);plain(file);let bytes:Buffer;try{bytes=readFileSync(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return{bytes:Buffer.alloc(0),raw:'',revision:'missing',watermark:0};throw error;}if(bytes.length>4*1024*1024)throw Error('EXTRACTION_SOURCE_CAPACITY');const raw=bytes.toString('utf8');if(!Buffer.from(raw).equals(bytes)||raw.includes('\0'))throw Error('EXTRACTION_SOURCE_ENCODING');return{bytes,raw,revision:sha256(bytes),watermark:raw?raw.split(/\r?\n/).length-(raw.endsWith('\n')?1:0):0};}
function encode(state:State){return Buffer.from(JSON.stringify({...state,checksum:sha256(JSON.stringify(state))})+'\n');}
function decode(bytes:Buffer):State{
 try{const{checksum,...state}=JSON.parse(bytes.toString('utf8'));if(checksum!==sha256(JSON.stringify(state))||state.schema!==1||!validPath(state.path)||typeof state.ownerId!=='string'||!state.ownerId||!/^extract-[a-f0-9]{64}$/.test(state.operationId)||!/^([a-f0-9]{64}|missing)$/.test(state.revision)||!Number.isSafeInteger(state.completedAt)||!Number.isSafeInteger(state.watermark)||state.watermark<0||!Number.isSafeInteger(state.baselineLine)||state.baselineLine<0||!Number.isSafeInteger(state.baselineBytes)||state.baselineBytes<0||!/^[a-f0-9]{64}$/.test(state.baselineRevision)||typeof state.baselineTerminated!=='boolean'||!Array.isArray(state.bindings)||state.bindings.length>50000)throw Error();
 if(state.sourceRealm!==undefined&&!validSourceRealm(state.sourceRealm))throw Error();
 const ids=new Set<string>(),bases=new Set<string>();for(const b of state.bindings){if(typeof b.baseId!=='string'||!b.baseId||typeof b.id!=='string'||!b.id||ids.has(b.id)||bases.has(b.baseId)||!/^[a-f0-9]{64}$/.test(b.digest)||!/^[a-f0-9]{64}$/.test(b.recordDigest))throw Error();ids.add(b.id);bases.add(b.baseId);}return state as State;}catch{throw Error('EXTRACTION_STATE_CORRUPT');}
}
function fingerprint(entry:any,sourceRealm?:SourceRealm){
 const{contentRevision:_version,...src}=entry.src||{};
 const realm=sourceRealm?{scope:entry.scope,realmId:entry.realmId}:{};
 return sha256(JSON.stringify({text:entry.text,t:entry.t,region:entry.region,ownerId:entry.ownerId||'',src,...realm}));
}
function prefix(bytes:Buffer,lines:number):Buffer{let end=0;for(let i=0;i<lines;i++){const at=bytes.indexOf(10,end);end=at<0?bytes.length:at+1;}return bytes.subarray(0,end);}
/** Preserve untouched valid rows and every malformed byte span in place. */
function patch(original:Buffer,updates:Map<string,any>,added:any[]):Buffer{
 const chunks:Buffer[]=[];for(let start=0;start<original.length;){const at=original.indexOf(10,start),end=at<0?original.length:at+1,span=original.subarray(start,end);start=end;let row:any;try{const text=span.toString('utf8');if(!Buffer.from(text).equals(span))throw Error();row=JSON.parse(text);}catch{chunks.push(span);continue;}const next=updates.get(row?.id);if(next){const newline=span.at(-1)===10?(span.at(-2)===13?'\r\n':'\n'):'';chunks.push(Buffer.from(JSON.stringify(next)+newline));}else chunks.push(span);}
 const before=Buffer.concat(chunks),suffix=Buffer.from(added.map(row=>JSON.stringify(row)+'\n').join(''));return Buffer.concat([before,suffix.length&&before.length&&before.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),suffix]);
}
export function runExtractionSource({directory,path,ownerId,baselineLine=0,sourceRealm}:{directory:string;path:string;ownerId:string;baselineLine?:number;sourceRealm?:SourceRealm}){
 if(!validPath(path))throw Error('EXTRACTION_SOURCE_PATH');if(typeof ownerId!=='string'||!ownerId||ownerId.length>128||!Number.isSafeInteger(baselineLine)||baselineLine<0)throw Error('EXTRACTION_BINDING_REQUIRED');directory=resolve(directory);
 if(sourceRealm!==undefined){
  if(!validSourceRealm(sourceRealm))throw Error('EXTRACTION_BINDING_REQUIRED');
  sourceRealm={scope:sourceRealm.scope,realmId:sourceRealm.realmId};
 }
 return withFileSetTransaction(directory,()=>{
  const statePath=manifest(path),snapshots=readFileSet({directory,paths:['entries.jsonl',statePath]}),prior=snapshots[1].committedRevision==='missing'?undefined:decode(snapshots[1].rawBytes);
  if(prior&&(prior.path!==path||prior.ownerId!==ownerId||prior.sourceRealm?.scope!==sourceRealm?.scope||prior.sourceRealm?.realmId!==sourceRealm?.realmId))throw Error('EXTRACTION_BINDING_CONFLICT');
  if(!prior&&snapshots[0].entries.some((e:any)=>e.extraction?.path===path))throw Error('EXTRACTION_STATE_MISSING');
  const current=source(directory,path);if(!prior&&current.revision==='missing')throw Error('EXTRACTION_SOURCE_MISSING');
  const entries=snapshots[0].entries as any[],byId=new Map<string,any>(),counts=new Map<string,number>();for(const row of entries){byId.set(row.id,row);counts.set(row.id,(counts.get(row.id)||0)+1);}
  for(const binding of prior?.bindings||[]){const row=byId.get(binding.id);if(!row||counts.get(binding.id)!==1||fingerprint(row,sourceRealm)!==binding.recordDigest)throw Error('EXTRACTION_RECORD_REQUIRES_RECONCILIATION');}
  if(prior?.revision===current.revision){if(!readFileSetOperation({directory,operationId:prior.operationId}))throw Error('EXTRACTION_OPERATION_HISTORY_MISSING');return{...prior,reason:'already-finalized',added:0};}
  const baseline=prior?.baselineLine??baselineLine,initialPrefix=prior?undefined:prefix(current.bytes,baseline);
  const baselineBytes=prior?.baselineBytes??initialPrefix!.length,baselineRevision=prior?.baselineRevision??sha256(initialPrefix!),baselineTerminated=prior?.baselineTerminated??(baselineBytes===0||initialPrefix!.at(-1)===10);
  if(current.revision!=='missing'&&(baseline>current.watermark||current.bytes.length<baselineBytes||sha256(current.bytes.subarray(0,baselineBytes))!==baselineRevision||(!baselineTerminated&&current.bytes.length>baselineBytes&&![10,13].includes(current.bytes[baselineBytes]))))throw Error('EXTRACTION_LEGACY_PREFIX_REQUIRES_RECONCILIATION');
  const operationId='extract-'+sha256(JSON.stringify({path,ownerId,previous:prior?.operationId||null,revision:current.revision,sourceRealm}));
  const candidates=(current.revision==='missing'?[]:extractEntries(current.raw,{date:path.slice(0,10),chat:basename(path,'.md'),file:path,ownerId})) as any[];
  if(candidates.length>50000)throw Error('EXTRACTION_SOURCE_CAPACITY');
  const previous=new Map((prior?.bindings||[]).map(b=>[b.baseId,b])),bindings:Binding[]=[],updates=new Map<string,any>(),added:any[]=[];
  for(const candidate of candidates){
   if(Number(candidate.src.line)<=baseline)continue;
   const digest=sha256(JSON.stringify(candidate)),old=previous.get(candidate.id);let entry:any;
   if(old?.digest===digest)entry={...byId.get(old.id),src:{...byId.get(old.id).src,contentRevision:current.revision}};
   else{
    entry={...candidate,...sourceRealm,level:normalizeLevel(candidate.level),text:scrubSensitive(candidate.text).text,src:{...candidate.src,contentRevision:current.revision},batch:'coo-versioned-extract',supersedes:old?[old.id]:[],extraction:{path,operationId,baseId:candidate.id}};
    entry.weight=Number(entry.weight)>0?Number(entry.weight):baseWeight(ownerId,entry.src.speaker);if(!entry.vec?.length)delete entry.vec;
    entry.id=candidate.id+'_v'+sha256(digest+operationId).slice(0,16);entry.gua=computeGua({...entry,speakerId:entry.src.speaker,ownerId});
    const legacy=byId.get(candidate.id);if(!prior&&legacy){if(counts.get(candidate.id)!==1||fingerprint(legacy,sourceRealm)!==fingerprint(entry,sourceRealm))throw Error('EXTRACTION_LEGACY_REQUIRES_RECONCILIATION');if(!legacy.invalid)entry={...legacy,src:{...legacy.src,contentRevision:current.revision},extraction:entry.extraction};}
    if(byId.has(entry.id)){if(entry.id!==candidate.id)throw Error('EXTRACTION_OPERATION_CONFLICT');updates.set(entry.id,entry);}else added.push(entry);
   }
   if(byId.has(entry.id))updates.set(entry.id,entry);
   bindings.push({baseId:candidate.id,id:entry.id,digest,recordDigest:fingerprint(entry,sourceRealm)});
  }
  const retained=new Set(bindings.map(b=>b.id)),replacement=new Map(bindings.map(b=>[b.baseId,b.id]));
  for(const old of prior?.bindings||[])if(!retained.has(old.id))updates.set(old.id,{...byId.get(old.id),invalid:true,sourceInvalidation:{kind:current.revision==='missing'?'source_deleted':'source_changed',fromRevision:prior!.revision,toRevision:current.revision,operationId},supersededBy:replacement.has(old.baseId)?[replacement.get(old.baseId)]:[]});
  const state:State={schema:1,path,ownerId,operationId,revision:current.revision,completedAt:Date.now(),watermark:current.watermark,baselineLine:baseline,baselineBytes,baselineRevision,baselineTerminated,bindings,added:added.length,...(sourceRealm?{sourceRealm}:{})};
  if(source(directory,path).revision!==current.revision)throw Error('EXTRACTION_SOURCE_CHANGED');
  const bytes=patch(snapshots[0].rawBytes,updates,added);if(bytes.length>24*1024*1024)throw Error('EXTRACTION_DATA_CAPACITY');
  commitFileSet({directory,operationId,changes:[{path:'entries.jsonl',expectedRevision:snapshots[0].committedRevision,bytes},{path:statePath,expectedRevision:snapshots[1].committedRevision,bytes:encode(state)}]});
  return{...state,reason:'completed'};
 });
}
export { validPath as isExtractionSourcePath };
export function listExtractionSources(directory:string):string[]{
 return withFileSetTransaction(directory,()=>{
  const root=join(directory,'.extraction-sources');plain(root);if(!existsSync(root))return[];const names=readdirSync(root);if(names.length>1024)throw Error('EXTRACTION_SOURCE_CAPACITY');
  return names.map(name=>{if(!/^[a-f0-9]{64}\.json$/.test(name))throw Error('EXTRACTION_STATE_CORRUPT');const file=join(root,name);plain(file);const state=decode(readFileSync(file));if(manifest(state.path)!=='.extraction-sources/'+name)throw Error('EXTRACTION_STATE_CORRUPT');return state.path;}).sort();
 });
}
