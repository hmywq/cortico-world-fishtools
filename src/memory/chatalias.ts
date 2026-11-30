/**
 * chatalias.ts —— 会话名 ↔ 群号 对照表（隐私闸用）
 *
 * 为什么需要：鱼脑里的记忆条目会话标识有三种写法 ——
 *   `group:915679169`（QQA 导入 / 事件）、`曼波之家，一年逛七次`（Coo 归档的 md 文件名）、
 *   `群1129696764`（早期 Coo 归档）。要判断"这条记忆是不是本群的"，必须先把它们归一。
 *
 * 数据来源：归档时解析到的 `chatName + chatAddr`（两者同时存在）→ 落 `memory/.chat-alias.json`。
 * 没有对照的名字保持原样，隐私闸会按"不确定就保守"处理（见 gate.ts 的 crossChat）。
 */
import {join,resolve} from 'node:path';
import {readEntriesSnapshot,transactEntries} from './txn.ts';

export type ChatAlias = Map<string, string>; // 名字(归一) → 群号/会话地址
const observed=new WeakMap<ChatAlias,{file:string;base:ChatAlias}>();
function decode(bytes:Buffer):ChatAlias{
 if(!bytes.length)return new Map();const text=bytes.toString('utf8');if(!Buffer.from(text).equals(bytes))throw Error('CHAT_ALIAS_CORRUPT');
 let obj;try{obj=JSON.parse(text);}catch{throw Error('CHAT_ALIAS_CORRUPT');}
 if(!obj||typeof obj!=='object'||Array.isArray(obj)||Object.entries(obj).some(([k,v])=>!k||typeof v!=='string'||!v))throw Error('CHAT_ALIAS_CORRUPT');
 return new Map(Object.entries(obj) as [string,string][]);
}

export function aliasPath(memoryDir: string): string {
  return join(memoryDir, '.chat-alias.json');
}

export function loadChatAlias(memoryDir: string): ChatAlias {
  const file=resolve(aliasPath(memoryDir)),out=decode(readEntriesSnapshot(file).rawBytes);
  observed.set(out,{file,base:new Map(out)});return out;
}

export function saveChatAlias(memoryDir: string, map: ChatAlias): void {
  const file=resolve(aliasPath(memoryDir)),previous=observed.get(map),target=new Map(map);
  if(previous&&previous.file!==file)throw Error('CHAT_ALIAS_SOURCE_MISMATCH');
  if([...target].some(([k,v])=>typeof k!=='string'||!k||typeof v!=='string'||!v))throw Error('INVALID_CHAT_ALIAS');
  const result=transactEntries(file,snapshot=>{
    const current=decode(snapshot.rawBytes);if(!previous&&snapshot.bytes)throw Error('CHAT_ALIAS_VERSION_REQUIRED');
    const base=previous?.base??new Map();
    for(const key of new Set([...base.keys(),...target.keys()])){
      if(base.get(key)===target.get(key))continue;
      if(current.get(key)!==base.get(key)&&current.get(key)!==target.get(key))throw Error('CHAT_ALIAS_CONFLICT');
      if(target.has(key))current.set(key,target.get(key)!);else current.delete(key);
    }
    return{raw:Buffer.from(JSON.stringify(Object.fromEntries(current),null,1)+'\n'),value:[...current]};
  });
  map.clear();for(const [k,v]of result.value as [string,string][])map.set(k,v);observed.set(map,{file,base:new Map(map)});
}

/** 会话标识归一：'group:915679169' / '群915679169' / 群名 → 'g915679169' 或原名字 */
export function chatKey(chat: string, alias?: ChatAlias): string {
  const raw = String(chat || '').trim();
  if (!raw) return '';
  const id = /(\d{6,})/.exec(raw);
  if (id) return 'g' + id[1];
  const norm = raw.replace(/[\s,，。!！?？]+/g, '');
  const mapped = alias?.get(norm) || alias?.get(raw);
  if (mapped) {
    const mid = /(\d{6,})/.exec(String(mapped));
    if (mid) return 'g' + mid[1];
  }
  return 'n' + norm;
}
