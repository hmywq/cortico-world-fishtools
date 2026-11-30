import {createHash} from 'node:crypto';
import {readFileSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {loadNotes} from './notes.ts';

/** Conservative content dependency fingerprint. Never trust size/mtime as content. */
export function memoryDataRevision(memoryDir: string, notesEnabled: boolean): string {
  const hash=createHash('sha256');
  const add=(label:string,value:string|Buffer)=>{hash.update(JSON.stringify([label,Buffer.byteLength(value)]));hash.update(value);};
  const file=(path:string)=>{
    try{add(path+':content',readFileSync(path));}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;add(path+':missing','');}
  };
  for(const name of ['entries.jsonl','propositions.jsonl','l2b-props.jsonl','media.jsonl','visual.jsonl','.chat-alias.json','annotations.jsonl','entries.sidecar.jsonl','emotions.jsonl'])file(join(memoryDir,name));
  const ws=dirname(memoryDir);
  file(join(ws,'记忆钩子目录.md'));
  const workspace=['PARTNER.md','CONSTITUTION.md','knowledge','partner',join('memory','rules.md')].some(p=>existsSync(join(ws,p)));
  if(notesEnabled&&workspace){
    // Reuse the actual reader's selection, exclusions, age cutoff, links and limits.
    add('notes:projected',JSON.stringify(loadNotes(ws)));
  }
  return hash.digest('hex');
}
