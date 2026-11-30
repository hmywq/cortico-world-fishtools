import {existsSync,lstatSync,readdirSync,readFileSync,mkdirSync,renameSync} from 'node:fs';
import {dirname,join,resolve,relative,isAbsolute} from 'node:path';
import {sha256,snapshotFromBytes,readEntriesSnapshot,withLockedFiles,withWriterLock} from './txn.ts';
import {withFileSetTransaction} from './file-set.ts';

type Member={path:string;revision:string;bytes:number};
type Manifest={schema:1;operationId:string;sourceKey:string;createdAt:number;badRows:number;sources:Member[];outputs:Member[]};
const MAX_FILE=32*1024*1024,MAX_TOTAL=128*1024*1024;
const id=(s:unknown):s is string=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,90}$/.test(s);
const pathOK=(s:unknown):s is string=>typeof s==='string'&&s.length>0&&s.length<=240&&!/[\\:*?"<>|\x00-\x1f]/.test(s)&&s.split('/').every(p=>p&&p!=='.'&&p!=='..'&&!/[. ]$/.test(p)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p));
function pathsOf(paths:string[]){if(!Array.isArray(paths)||!paths.length||paths.length>8192||paths.some(p=>!pathOK(p))||new Set(paths.map(p=>p.toLowerCase())).size!==paths.length)throw Error('INVALID_MIRROR_INVENTORY');return[...paths].sort();}
function plain(file:string){for(let p=resolve(file);;p=dirname(p)){try{const st=lstatSync(p);if(st.isSymbolicLink()||(!st.isDirectory()&&(!st.isFile()||st.nlink!==1)))throw Error('UNSAFE_MIRROR_PATH');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}if(dirname(p)===p)break;}}
function encode(m:Manifest){return Buffer.from(JSON.stringify({...m,checksum:sha256(JSON.stringify(m))})+'\n');}
function readManifest(file:string):Manifest{
 plain(file);if(lstatSync(file).size>4*1024*1024)throw Error('MIRROR_MANIFEST_CORRUPT');
 try{const{checksum,...m}=JSON.parse(readFileSync(file,'utf8'));if(m.schema!==1||!id(m.operationId)||!/^[a-f0-9]{64}$/.test(m.sourceKey)||!Number.isSafeInteger(m.createdAt)||!Number.isSafeInteger(m.badRows)||m.badRows<0||checksum!==sha256(JSON.stringify(m)))throw Error();for(const key of ['sources','outputs']){const paths=pathsOf(m[key].map((p:Member)=>p.path));let bytes=0;for(let i=0;i<paths.length;i++){const p=m[key][i];if(p.path!==paths[i]||!Number.isSafeInteger(p.bytes)||p.bytes<0||p.bytes>MAX_FILE||!/^[a-f0-9]{64}$/.test(p.revision))throw Error();bytes+=p.bytes;}if(bytes>MAX_TOTAL)throw Error();}return m;}catch{throw Error('MIRROR_MANIFEST_CORRUPT');}
}
function inventory(root:string){const files:string[]=[];let count=0;function walk(dir:string,depth=0){plain(dir);if(depth>32)throw Error('MIRROR_MEMBERS_CHANGED');for(const name of readdirSync(dir)){if(++count>20000)throw Error('MIRROR_MEMBERS_CHANGED');const path=join(dir,name);plain(path);if(lstatSync(path).isDirectory())walk(path,depth+1);else files.push(relative(root,path).replace(/\\/g,'/'));}}walk(root);return files.sort();}
function inspect(directory:string,m:Manifest,partial=false){const expected=['manifest.json',...m.outputs.map(o=>o.path)].sort(),actual=inventory(directory),allowed=new Set(expected);if(actual.some(p=>!allowed.has(p))||!partial&&JSON.stringify(actual)!==JSON.stringify(expected))throw Error('MIRROR_MEMBERS_CHANGED');for(const output of m.outputs){const file=join(directory,output.path);if(partial&&!existsSync(file))continue;plain(file);if(lstatSync(file).size!==output.bytes||sha256(readFileSync(file))!==output.revision)throw Error('MIRROR_OUTPUT_CHANGED');}}
function sameRequest(m:Manifest,expected:{directory:string;operationId:string;paths:string[]}){if(m.sourceKey!==sha256(resolve(expected.directory).toLowerCase())||m.operationId!==expected.operationId||JSON.stringify(m.sources.map(s=>s.path))!==JSON.stringify(pathsOf(expected.paths)))throw Error('MIRROR_OPERATION_CONFLICT');}
export function verifyMirror({directory,expected}:{directory:string;expected?:{directory:string;operationId:string;paths:string[]}}){directory=resolve(directory);const m=readManifest(join(directory,'manifest.json'));if(expected)sameRequest(m,expected);inspect(directory,m);return{status:'FINALIZED' as const,directory,operationId:m.operationId,sourceKey:m.sourceKey,createdAt:m.createdAt,badRows:m.badRows,files:m.outputs.length,manifestRevision:sha256(encode(m))};}
function member(path:string,bytes:Buffer):Member{return{path,bytes:bytes.length,revision:sha256(bytes)};}
function writeExact(file:string,bytes:Buffer){plain(file);withLockedFiles([file],port=>port.replace(file,bytes,'missing'));}

/** Derived view only: no source label grants a realm or model authority. */
function render(sources:Map<string,Buffer>,createdAt:number){
 const output=new Map<string,Buffer>();let badRows=0;
 const add=(path:string,body:string|Buffer)=>{if(output.has(path))throw Error('MIRROR_OUTPUT_COLLISION');output.set(path,Buffer.isBuffer(body)?body:Buffer.from(body));};
 const rows=(path:string)=>{const s=snapshotFromBytes(path,sources.get(path)||Buffer.alloc(0));badRows+=s.badLines.length;return s.entries as any[];};
 const matching=(path:any,revision:any)=>typeof path==='string'&&typeof revision==='string'&&sources.has('memory/'+path)&&sha256(sources.get('memory/'+path)!)===revision;
 const active=(row:any)=>row&&typeof row==='object'&&!row.invalid;
 const line=(v:any)=>String(v??'').replace(/[\r\n]+/g,' ');
 const entries=rows('memory/entries.jsonl').filter(active).filter(e=>!e.src?.contentRevision||matching(e.src.file,e.src.contentRevision));
 const props=rows('memory/propositions.jsonl').filter(active).filter(p=>!p.evidence?.some((e:any)=>e.revision&&!matching(e.file,e.revision)));
 const profiles=rows('memory/profiles.jsonl').filter(active).filter(p=>!p.sourceRevision||matching(p.file,p.sourceRevision));
 const blocks=rows('memory/l2b-props.jsonl').filter(active).filter(b=>!b.sourceRevision||matching(b.source,b.sourceRevision));
 const l2b=blocks.flatMap(b=>Array.isArray(b.items)?b.items.filter(active).map((item:any)=>({...item,scope:b.scope??item.scope,day:b.day})):[]);
 const hits=rows('memory/entries.hits.jsonl');
 const groups=new Map<string,any[]>();for(const e of entries){const label=String(e.src?.chatRaw??e.src?.chat??'未标注');if(!groups.has(label))groups.set(label,[]);groups.get(label)!.push(e);}
 const headings=['# 会话索引','','> 会话名称是原记录标签，未经身份/范围认证。',''];
 for(const [label,items]of groups){const page='索引/会话/'+sha256(label).slice(0,24)+'.md',body=items.map(e=>`- ${line(e.t)} **${line(e.src?.speaker)}**：${line(e.text)}`);add(page,`# ${line(label)}\n\n${body.join('\n')}\n`);headings.push(`## [${line(label)}](${page.slice(3)})`,...body,'');}
 add('索引/会话.md',headings.join('\n'));add('索引/最近.md','# 最近 40 条\n\n'+entries.slice(-40).reverse().map(e=>`- ${line(e.t)} ${line(e.text)}`).join('\n'));
 add('索引/命题.md','# L2 命题\n\n## 解析日结\n'+props.map(p=>`- ${line(p.kind)} ${line(p.text)}`).join('\n')+'\n\n## LLM 精炼\n'+l2b.map(p=>`- ${line(p.day)} ${line(p.scope)} ${line(p.text)}`).join('\n'));
 add('索引/人物.md','# 人物\n\n'+profiles.map(p=>`## ${line(p.name??p.qq??p.id)}\n\n${String(p.raw??p.text??p.summary??'')}\n`).join('\n'));
 for(const [path,bytes]of sources){let target;if(/^memory\/\d{4}-\d{2}-\d{2}\/.+\.md$/.test(path))target='流水/'+path.slice(7);else if(/^knowledge\/.+\.md$/.test(path))target='知识/'+path.slice(10);if(target){const text=bytes.toString('utf8');if(!Buffer.from(text).equals(bytes)||text.includes('\0'))throw Error('MIRROR_SOURCE_ENCODING');add(target,bytes);}}
 add('README.md',`# 鱼脑记忆镜像\n\n这是一份只读派生快照；修改此处不会回写原记忆。\n\n生成时间：${new Date(createdAt).toISOString()}\n\n有效条目 ${entries.length}；L2a ${props.length}；L2b ${l2b.length}；人物 ${profiles.length}；命中台账 ${hits.length}。\n\n发现 ${badRows} 行无法解析的原始数据，原文件保持不变。历史标签未经认证，不能用于授权。\n\n- [会话](索引/会话.md)\n- [命题](索引/命题.md)\n- [人物](索引/人物.md)\n- [最近](索引/最近.md)\n`);
 return{output,badRows};
}
export function createMirror({directory,destination,operationId,paths}:{directory:string;destination:string;operationId:string;paths:string[]}){
 if(!isAbsolute(directory)||!isAbsolute(destination)||!id(operationId))throw Error('INVALID_MIRROR_REQUEST');directory=resolve(directory);destination=resolve(destination);const selected=pathsOf(paths);if(selected.length>4096||selected.some(p=>!(/^memory\/(entries|propositions|profiles|l2b-props|entries\.hits)\.jsonl$/.test(p)||/^memory\/\d{4}-\d{2}-\d{2}\/.+\.md$/.test(p)||/^knowledge\/.+\.md$/.test(p))))throw Error('INVALID_MIRROR_INVENTORY');
 const a=directory.toLowerCase(),b=destination.toLowerCase();if(a===b||a.startsWith(b+'\\')||b.startsWith(a+'\\'))throw Error('MIRROR_ROOT_OVERLAP');plain(directory);plain(destination);
 return withFileSetTransaction(directory,()=>withWriterLock(join(destination,'.mirror-lock'),()=>{
  const final=join(destination,operationId),stage=join(destination,'.staging-'+operationId),history=join(destination,'.mirror-operations',operationId+'.json'),expected={directory,operationId,paths:selected};
  const known=existsSync(history)?readManifest(history):undefined;if(known)sameRequest(known,expected);
  if(!known&&(existsSync(final)||existsSync(stage)))throw Error('MIRROR_OPERATION_HISTORY_MISSING');
  if(existsSync(final)){const r=verifyMirror({directory:final,expected});if(r.manifestRevision!==sha256(encode(known!)))throw Error('MIRROR_OPERATION_CONFLICT');return r;}
  if(known&&!existsSync(stage))throw Error('MIRROR_UNKNOWN_REQUIRES_RECONCILIATION');
  const capture=new Map<string,Buffer>();let total=0;for(const path of selected){const file=join(directory,path);plain(file);if(lstatSync(file).size>MAX_FILE)throw Error('MIRROR_SOURCE_CAPACITY');const bytes=readEntriesSnapshot(file).rawBytes;total+=bytes.length;if(bytes.length>MAX_FILE||total>MAX_TOTAL)throw Error('MIRROR_SOURCE_CAPACITY');capture.set(path,bytes);}
  const sources=[...capture].map(([path,bytes])=>member(path,bytes));if(known&&JSON.stringify(known.sources)!==JSON.stringify(sources))throw Error('MIRROR_SOURCE_CHANGED');
  const createdAt=known?.createdAt??Date.now(),{output,badRows}=render(capture,createdAt),outputs=[...output].sort(([a],[b])=>a<b?-1:1).map(([path,bytes])=>member(path,bytes));pathsOf(outputs.map(o=>o.path));if(outputs.some(o=>o.bytes>MAX_FILE)||outputs.reduce((n,o)=>n+o.bytes,0)>MAX_TOTAL)throw Error('MIRROR_OUTPUT_CAPACITY');
  const manifest:Manifest={schema:1,operationId,sourceKey:sha256(directory.toLowerCase()),createdAt,badRows,sources,outputs};if(known&&!encode(known).equals(encode(manifest)))throw Error('MIRROR_OPERATION_CONFLICT');
  if(!known){writeExact(history,encode(manifest));mkdirSync(stage,{recursive:true});writeExact(join(stage,'manifest.json'),encode(manifest));}else{if(!encode(readManifest(join(stage,'manifest.json'))).equals(encode(manifest)))throw Error('MIRROR_OPERATION_CONFLICT');inspect(stage,manifest,true);}
  for(const [path,bytes]of output)if(!existsSync(join(stage,path)))writeExact(join(stage,path),bytes);
  verifyMirror({directory:stage,expected});plain(stage);plain(final);renameSync(stage,final);return verifyMirror({directory:final,expected});
 }));
}
