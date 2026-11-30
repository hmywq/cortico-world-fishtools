/**
 * rulemine.ts —— 规矩候选捕获（半自动）
 *   用户 2026-10-28 定的规则：「捕获自动，生效手动」。
 *   - 自动：群聊里听到像「以后别/不许/说过了」的话，把原句写进 rules.pending.jsonl（只存，不生效、不进前缀、0 token）
 *   - 手动：主人（或我）把候选挪进 rules.md 才算正式铁律
 * 为什么不做全自动：① 她理解偏了会给自己加一条假约束；② 每加一条改一次前缀 = 一次缓存重算，规矩越长越挤。
 */
import {resolve,dirname,basename} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {readEntriesSnapshot,transactEntries,sha256} from './txn.ts';
import {withFileSetTransaction,readFileSet,readFileSetOperation,commitFileSet} from './file-set.ts';
const observed=new WeakMap<RuleCandidate[],{file:string;revision:string}>();

export interface RuleCandidate {
  /** 稳定 id：原文归一化后的短哈希 */
  id: string;
  at: string;
  chat: string;
  speaker: string;
  /** 原句（未改写，便于主人判断） */
  text: string;
  /** 命中哪类说法，给汇报用 */
  why: string;
}

/** 像规矩的说法。顺序即优先级（先命中先记）。 */
const PATTERNS: Array<{ why: string; re: RegExp }> = [
  // 「以后别…」这类将来时否定，最像长期规矩
  { why: '以后别再', re: /(以后|下次|今后|往后)[^。！？\n]{0,8}(别|不要|不许|不准|不可以|记得|别忘了)/ },
  // 句首直接下达否定指令（别急/不要紧/别慌 这类只剩两三个字的感叹已排除）
  { why: '句首禁止', re: /^(别|不要|不准|不许)(?!人|的|急|慌|怕|哭|紧|客气|介意)[^。！？\n]{1,30}$/ },
  // 「说了多少次了…」：被反复提醒的，几乎都是长期规矩
  { why: '说过了', re: /(说过了|说过几遍|说过多少次|说了多少次|说了几遍|说多少遍|不是说了|跟你说过|记住了没|记住没)/ },
  { why: '禁止', re: /(不许|不准|不可以|禁止|不允许|不要再|别再)/ },
  // 句中禁止（群里不要发长段 / 这个别外传）；排除「别人/别的/别急」这类
  { why: '句中禁止', re: /(不要|不许|不准|别)(?!人|的|急|慌|怕|哭|紧|客气|介意)[^。！？\n]{2,30}/ },
  { why: '提到规矩', re: /(规矩|铁律|底线|禁忌|记住一条|记牢|以后一律)/ },
  { why: '别再', re: /(别再|别老是|别总|不要老|不要总)/ },
];

/** 明显是在提问/反问，不是在下规矩。 */
const NEGATIVE = /[?？]\s*$|\b(吗|么|呢)\s*$/;

/** 归一化：去标点空白、小写，用于查重。 */
export function normRule(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .replace(/^(以后|下次|今后)/, '');
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** 归一小段哈希（djb2），只做 id，不做安全用途。 */
function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export function makeCandidate(text: string, opts: { chat?: string; speaker?: string; at?: string; why?: string } = {}): RuleCandidate {
  const norm = normRule(text);
  return {
    id: 'p_' + shortHash(norm),
    at: opts.at || new Date().toISOString(),
    chat: opts.chat || '',
    speaker: opts.speaker || '',
    text: String(text || '').trim().slice(0, 160),
    why: opts.why || '',
  };
}

/**
 * 从一句话里判断「这像不像一条规矩」。
 * 返回 null = 不像，不记。宁可漏，不要往候选里灌噪音（否则每日汇报没人看）。
 */
export function mineRules(
  text: string,
  opts: { chat?: string; speaker?: string; at?: string } = {}
): RuleCandidate | null {
  const raw = String(text || '')
    .replace(/\[blob[^\]]*\]/g, '')
    .replace(/\[图片[^\]]*\]/g, '')
    .replace(/\[表情包[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length < 4 || raw.length > 120) return null;
  if (NEGATIVE.test(raw)) return null;
  // 引用别人的话（「他说以后别发」）不算她在被下规矩
  if (/^(他|她|它|人家|别人|有人)说/.test(raw)) return null;
  for (const p of PATTERNS) {
    if (!p.re.test(raw)) continue;
    // 只留含规矩动词的那一小句，避免把整段长文塞进候选
    const sentence = raw.split(/[。！!；;\n]/).find((s) => p.re.test(s)) || raw;
    const picked = sentence.trim().slice(0, 90);
    if (picked.length < 3) continue;
    return makeCandidate(picked, { ...opts, why: p.why });
  }
  return null;
}

/** 是否与已有文本重复（候选之间 / 候选与已生效铁律之间）。 */
export function isDuplicate(text: string, others: string[]): boolean {
  const n = normRule(text);
  if (!n) return true;
  for (const o of others) {
    const m = normRule(o);
    if (!m) continue;
    if (n === m || n.includes(m) || m.includes(n)) return true;
    const a = bigrams(n);
    const b = bigrams(m);
    if (!a.size || !b.size) continue;
    let shared = 0;
    for (const g of a) if (b.has(g)) shared++;
    if (shared / (a.size + b.size - shared) >= 0.6) return true;
  }
  return false;
}

export function loadPending(file: string): RuleCandidate[] {
  const snapshot=readEntriesSnapshot(file),out=snapshot.entries.filter(o=>typeof o.id==='string'&&typeof o.text==='string'&&o.text) as RuleCandidate[];
  observed.set(out,{file:resolve(file),revision:snapshot.revision});return out;
}

function pendingBytes(raw:Buffer,captured:RuleCandidate[]):Buffer{
  const targets=new Map(captured.map(c=>[c.id,c])),parts:Buffer[]=[];
  for(let at=0;at<raw.length;){const newline=raw.indexOf(10,at),end=newline<0?raw.length:newline+1,span=raw.subarray(at,end);at=end;let row;try{const text=span.toString('utf8');if(!Buffer.from(text).equals(span))throw Error();row=JSON.parse(text);}catch{parts.push(span);continue;}
    if(!row||typeof row.id!=='string'||typeof row.text!=='string'){parts.push(span);continue;}
    const next=targets.get(row.id);if(next){parts.push(JSON.stringify(next)===JSON.stringify(row)?span:Buffer.from(JSON.stringify(next)+'\n'));targets.delete(row.id);}
  }
  const prior=Buffer.concat(parts),extra=[...targets.values()].map(row=>JSON.stringify(row)+'\n').join('');
  return extra?Buffer.concat([prior,prior.length&&prior.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),Buffer.from(extra)]):prior;
}

export function savePending(file: string, list: RuleCandidate[],opts:{base?:RuleCandidate[]}={}): void {
  const captured=JSON.parse(JSON.stringify(list)) as RuleCandidate[],base=observed.get(opts.base??list);
  if(base&&base.file!==resolve(file))throw Error('PENDING_SOURCE_MISMATCH');
  if(captured.some(c=>!c||typeof c.id!=='string'||!c.id||typeof c.text!=='string'||!c.text)||new Set(captured.map(c=>c.id)).size!==captured.length)throw Error('INVALID_PENDING_RECORD');
  const result=transactEntries(file,snapshot=>{
    if(!base&&snapshot.bytes)throw Error('PENDING_VERSION_REQUIRED');
    return{raw:pendingBytes(snapshot.rawBytes,captured)};
  },base?{expectRevision:base.revision}:{});observed.set(list,{file:resolve(file),revision:result.revision});
}

/** Exact candidate adoption is one recoverable rules/pending transaction. */
export function adoptPending(file:string,rulesFile:string,candidate:RuleCandidate,note=''){
  file=resolve(file);rulesFile=resolve(rulesFile);const directory=dirname(file);
  if(dirname(rulesFile).toLowerCase()!==directory.toLowerCase()||rulesFile.toLowerCase()===file.toLowerCase()||!candidate?.id||typeof candidate.text!=='string'||!candidate.text.trim()||candidate.text.length>2000||/[\r\n\0]/.test(candidate.text)||typeof note!=='string'||note.length>120||/[\r\n\0]/.test(note))throw Error('INVALID_RULE_ADOPTION');
  const captured=JSON.parse(JSON.stringify(candidate)) as RuleCandidate,paths=[basename(file),basename(rulesFile)],operationId='rule-adopt-'+sha256(JSON.stringify({paths,candidate:captured,note}));
  return withFileSetTransaction(directory,()=>{
    if(readFileSetOperation({directory,operationId}))return{status:'FINALIZED',operationId};
    const snapshots=readFileSet({directory,paths}),current=snapshots[0].entries.filter(c=>c.id===captured.id);
    if(current.length!==1||!isDeepStrictEqual(current[0],captured))throw Error('PENDING_CANDIDATE_CHANGED');
    const original=snapshots[1].rawBytes,raw=original.toString('utf8');if(!Buffer.from(raw).equals(original)||raw.includes('\0'))throw Error('RULES_SOURCE_ENCODING');
    const line='- '+captured.text+(note?' @triggers: '+note:'')+'\n',rules=Buffer.concat([original,original.length&&original.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),Buffer.from(line)]);
    const pending=pendingBytes(snapshots[0].rawBytes,snapshots[0].entries.filter(c=>typeof c.id==='string'&&typeof c.text==='string'&&c.id!==captured.id) as RuleCandidate[]);
    commitFileSet({directory,operationId,changes:paths.map((path,i)=>({path,expectedRevision:snapshots[i].committedRevision,bytes:i===0?pending:rules}))});
    return{status:'FINALIZED',operationId};
  });
}

/**
 * 追加一条候选（自带查重）。返回 true = 真的记了。
 * existingRules 传已生效铁律原文，避免收一条已经在 rules.md 里的。
 */
export function appendPending(file: string, cand: RuleCandidate, existingRules: string[] = []): boolean {
  const captured=JSON.parse(JSON.stringify(cand)) as RuleCandidate,rules=[...existingRules];
  return transactEntries(file,snapshot=>{
    const pool=[...snapshot.entries.filter(c=>typeof c.text==='string').map(c=>c.text as string),...rules];
    if(isDuplicate(captured.text,pool))return{raw:snapshot.rawBytes,value:false};
    return{raw:Buffer.concat([snapshot.rawBytes,snapshot.bytes&&snapshot.rawBytes.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),Buffer.from(JSON.stringify(captured)+'\n')]),value:true};
  }).value as boolean;
}

/** 给「每日汇报 / fish_memory 查候选」用：确定性输出。 */
export function formatPendingDigest(list: RuleCandidate[], limit = 12): string {
  if (!list.length) return '【待收规矩】暂时没有候选。';
  const head = '【待收规矩（候选 · 还没生效）共 ' + list.length + ' 条' + (list.length > limit ? '，这里列前 ' + limit : '') + '】';
  const body = list.slice(-limit).map((c) => {
    const when = String(c.at || '').slice(5, 16).replace('T', ' ');
    const who = c.speaker ? c.speaker + (c.chat ? ' @' + c.chat.replace(/^group:/, '群') : '') : c.chat || '';
    return '- [' + when + (who ? ' · ' + who : '') + '] ' + c.text;
  });
  return [head, ...body, '（要我收哪条就说「收第几条」；收进 rules.md 才生效）'].join('\n');
}
