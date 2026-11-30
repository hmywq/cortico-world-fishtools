import {join,relative,resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {buildL2a,collectMdFiles} from './l2a.ts';
import {commitFileSet,readFileSet,readFileSetOperation,withFileSetTransaction,withFileSetBarrier} from './file-set.ts';
import {readEntriesSnapshot,sha256} from './txn.ts';

const STATE='.l2a-state.json',OUTPUTS=['propositions.jsonl','profiles.jsonl'];
type Source={path:string;revision:string};
type State={schema:1;operationId:string;completedAt:number;sources:Source[];outputs:Source[];stats:Record<string,any>};
const validId=(id:unknown):id is string=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,90}$/.test(id);
const validPath=(path:unknown):path is string=>typeof path==='string'&&path.length<=240&&!/[\\:*?"<>|\x00-\x1f]/.test(path)&&path.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!p.startsWith('.')&&!/[. ]$/.test(p));
function encode(state:State):Buffer{return Buffer.from(JSON.stringify({...state,checksum:sha256(JSON.stringify(state))})+'\n');}
function decode(bytes:Buffer):State{
 try{
  const{checksum,...state}=JSON.parse(bytes.toString('utf8'));
  if(checksum!==sha256(JSON.stringify(state))||state.schema!==1||!validId(state.operationId)||!Number.isSafeInteger(state.completedAt)||!state.stats||!Array.isArray(state.sources)||state.sources.length>1024||!Array.isArray(state.outputs)||state.outputs.length!==2)throw Error();
  const seen=new Set<string>();for(const source of state.sources){if(!validPath(source.path)||seen.has(source.path.toLowerCase())||!/^[a-f0-9]{64}$/.test(source.revision))throw Error();seen.add(source.path.toLowerCase());}
  if(state.outputs.some((out:Source,i:number)=>out.path!==OUTPUTS[i]||!/^[a-f0-9]{64}$/.test(out.revision)))throw Error();
  return state as State;
 }catch{throw Error('L2A_STATE_CORRUPT');}
}
function capture(directory:string){
 let bytes=0;
 return collectMdFiles(directory).map(file=>{
  const path=relative(directory,file).replace(/\\/g,'/');if(!validPath(path))throw Error('UNSAFE_L2A_SOURCE');
  const snapshot=readEntriesSnapshot(file);bytes+=snapshot.rawBytes.length;if(bytes>32*1024*1024)throw Error('L2A_SOURCE_CAPACITY');
  const raw=snapshot.rawBytes.toString('utf8');if(!Buffer.from(raw).equals(snapshot.rawBytes)||raw.includes('\0'))throw Error('L2A_SOURCE_ENCODING');
  return{file,path,raw,revision:snapshot.revision};
 });
}
function sameSources(a:Source[],b:Source[]):boolean{return a.length===b.length&&a.every((s,i)=>s.path===b[i].path&&s.revision===b[i].revision);}
const versioned=(rows:any[])=>rows.some(row=>row?.sourceRevision||row?.evidence?.some((e:any)=>e?.revision));
export function runL2a({directory,operationId,expectedSourcePaths}:{directory:string;operationId:string;expectedSourcePaths?:string[]}){
 if(!validId(operationId))throw Error('L2A_OPERATION_ID_REQUIRED');
 if(typeof directory!=='string'||!existsSync(directory))throw Error('L2A_DIRECTORY_REQUIRED');
 if(expectedSourcePaths!==undefined&&(!Array.isArray(expectedSourcePaths)||expectedSourcePaths.length>1024||expectedSourcePaths.some(path=>!validPath(path))||new Set(expectedSourcePaths.map(path=>path.toLowerCase())).size!==expectedSourcePaths.length))throw Error('L2A_SOURCE_SET_CHANGED');
 directory=resolve(directory);
 return withFileSetTransaction(directory,()=>{
  const previous=readFileSetOperation({directory,operationId:'l2a-'+operationId});
  if(previous){const target=previous.targets.find(t=>t.path===STATE);if(!target)throw Error('L2A_STATE_CORRUPT');const state=decode(target.bytes);if(state.operationId!==operationId)throw Error('L2A_STATE_CORRUPT');return{...state,reason:'already-finalized'};}
  const prior=readFileSet({directory,paths:[...OUTPUTS,STATE]});if(prior[2].committedRevision!=='missing'){
   const current=decode(prior[2].rawBytes);if(current.operationId===operationId)throw Error('L2A_OPERATION_HISTORY_MISSING');
  }
  else if(prior.slice(0,2).some(s=>versioned(s.entries)))throw Error('L2A_STATE_MISSING');
  const snapshots=capture(directory),sourcePaths=snapshots.map(({path})=>path);
  if(expectedSourcePaths&&JSON.stringify(sourcePaths)!==JSON.stringify([...expectedSourcePaths].sort()))throw Error('L2A_SOURCE_SET_CHANGED');
  const sources=snapshots.map(({path,revision})=>({path,revision})),result=buildL2a(directory,snapshots),versions=new Map(sources.map(s=>[s.path,s.revision]));
  for(const proposition of result.propositions)for(const evidence of proposition.evidence)evidence.revision=versions.get(evidence.file);
  for(const profile of result.profiles)profile.sourceRevision=versions.get(profile.file);
  const outputBytes=[result.propositions,result.profiles].map(rows=>Buffer.from(rows.map(row=>JSON.stringify(row)+'\n').join('')));
  const state:State={schema:1,operationId,completedAt:Date.now(),sources,outputs:OUTPUTS.map((path,i)=>({path,revision:sha256(outputBytes[i])})),stats:result.stats};
  // Shared-protocol writers are held by the coordinator. Out-of-band source
  // changes observed before commit refuse; readers independently revalidate.
  if(!sameSources(sources,capture(directory)))throw Error('L2A_SOURCE_CHANGED');
  commitFileSet({directory,operationId:'l2a-'+operationId,changes:[...OUTPUTS,STATE].map((path,i)=>({path,expectedRevision:prior[i].committedRevision,bytes:i<2?outputBytes[i]:encode(state)}))});
  return{...state,reason:'completed'};
 });
}
/** Legacy files remain readable during explicit migration. Once the shared
 * manifest exists, source drift suppresses derived claims until a new build. */
export function readPublishedL2aSnapshot(directory:string):{entries:any[];revision:string}{
 return withFileSetBarrier(join(directory,'propositions.jsonl'),()=>{
  if(!existsSync(join(directory,STATE))){const snapshot=readEntriesSnapshot(join(directory,OUTPUTS[0]));if(versioned(snapshot.entries))throw Error('L2A_STATE_MISSING');return{entries:snapshot.entries,revision:snapshot.revision};}
  const snapshots=readFileSet({directory,paths:[...OUTPUTS,STATE]});
  const state=decode(snapshots[2].rawBytes);
  if(state.outputs.some((out,i)=>out.revision!==snapshots[i].committedRevision))throw Error('L2A_OUTPUT_VERSION_MISMATCH');
  const current=capture(directory);if(!sameSources(state.sources,current))return{entries:[],revision:sha256(JSON.stringify({outputs:snapshots.map(item=>item.committedRevision),sources:current.map(({path,revision})=>({path,revision}))}))};
  return{entries:snapshots[0].entries,revision:sha256(JSON.stringify({outputs:snapshots.map(item=>item.committedRevision),sources:state.sources}))};
 });
}
export function readPublishedL2a(directory:string):any[]{return readPublishedL2aSnapshot(directory).entries;}
export function readCurrentL2aState(directory:string):State{
 return withFileSetTransaction(directory,()=>{
  const snapshots=readFileSet({directory,paths:[...OUTPUTS,STATE]});
  const state=decode(snapshots[2].rawBytes);
  if(state.outputs.some((out,i)=>out.revision!==snapshots[i].committedRevision))throw Error('L2A_OUTPUT_VERSION_MISMATCH');
  return state;
 });
}
/** A changed source generation binds both its exact versions and predecessor.
 * Reverting A→B→A therefore does not reuse A's already settled request. */
export function runAutomaticL2a({directory}:{directory:string}){
 return withFileSetTransaction(directory,()=>{
  const snapshots=readFileSet({directory,paths:[...OUTPUTS,STATE]});
  const previous=snapshots[2].committedRevision==='missing'?undefined:decode(snapshots[2].rawBytes);
  const sources=capture(directory).map(({path,revision})=>({path,revision}));
  if(previous&&sameSources(previous.sources,sources)&&previous.outputs.every((out,i)=>out.revision===snapshots[i].committedRevision))return runL2a({directory,operationId:previous.operationId});
  return runL2a({directory,operationId:'auto-'+sha256(JSON.stringify({previous:previous?.operationId||null,sources})).slice(0,48)});
 });
}
