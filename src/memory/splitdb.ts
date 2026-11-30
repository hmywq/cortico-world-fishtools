/**
 * splitdb.ts —— 记忆分库：热库（近两周）+ 冷库（按 会话 + 月份 双键归档）
 * （2026-10-30，主人原话：「分的是存档不是删」「按 会话+时间 双键切，别按纯时间切」）
 *
 * 为什么要有这一层
 * ----------------
 * `entries.jsonl` 是**唯一真相源**、只追加：合并只打 `dupOf/invalid`，容量下沉只把 `hot=false`，
 * 磁盘上一条都不少。于是它只会单向变大（2026-10-30 实测 3316 行 / 3000 条有效），
 * 而每次召回都要把它整份加载 + 建 BM25 索引 —— 8000 软线是**天花板，不是目标**。
 * 「先归档先压缩」说的就是：把两周以前、而且**已经没人再翻**的条目搬到冷库（搬走 = 存档，不删），
 * 让热库重新变薄。
 *
 * 为什么按「会话 + 月份」双键，而不是纯按时间
 * ------------------------------------------
 * 纯按时间切会把一场连续对话劈成两半：`私聊` 的两周前和昨天分别在两个文件里，
 * 想「顺着这个人上次说的事」回看就得跨好几个库；而按会话分桶后，同一场子的历史是连续的，
 * 月份只是桶内的分片（一个月一片，别让单个文件无限长）。所以键是
 * `cold/<会话>/<YYYY-MM>.jsonl[.gz]`。
 *
 * 与老结构的差别（重要，接的人看这段就够）
 * --------------------------------------
 *   老：memory/entries.jsonl（全量、只追加、检索只读它）
 *   新：memory/entries.jsonl（**只放热**：近两周 / 受保护 / 最近还在用）
 *       memory/cold/<会话>/<YYYY-MM>.jsonl.gz（冷库分片，gzip + 紧凑打包）
 *   · 冷库里**一条都不删**：只是换了位置、换了更省的写法；`loadCold()` 读回来字段一致。
 *   · 老字段全部保留（id/text/t/region/tags/level/weight/valence/hits/lastHitAt/src/...），
 *     只是把「等于默认值」的字段省掉（`invalid:false`、`vec:[]`…），读的时候补回来。
 *   · 不变的东西：id 生成规则、`appendEntries` 的合并/去重/脱敏、检索算法、8000 软线。
 *
 * 纯 ESM TypeScript、零依赖（gzip 用 node:zlib）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fpOfEntry } from './fingerprint.ts';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Entry } from './store.ts';
import { normalizeLevel } from './store.ts';
import { chatKey, type ChatAlias } from './chatalias.ts';
import {transactEntries,snapshotFromBytes} from './txn.ts';
import {isDeepStrictEqual} from 'node:util';
import {withFileSetBarrier} from './file-set.ts';

/** 热库窗口：近两周（与「分库」口径一致；不是检索参数，别和 decay 的 τ 混了）。 */
export const DEFAULT_HOT_DAYS = 14;

/** 冷库目录名（相对 memory 目录）。 */
export const COLD_DIR = 'cold';

const DAY_MS = 24 * 3600 * 1000;

export type SplitOptions = {
  /** 热库窗口天数，默认 14 */
  hotDays?: number;
  /**
   * 按**日期 cutoff** 切（`YYYY-MM-DD`）：`t >= beforeDay` 留热、`t < beforeDay` 进冷库。
   * **优先于 `hotDays`**（2026-10-30 加，Lead 要求：按日期可复现、能对账；按"近 N 天"会随跑的时间漂）。
   */
  beforeDay?: string;
  /** 判定用的「现在」，测试注入 */
  now?: number;
  /** 这些 level 永远留热库（默认 important + core：晋升过的都是整理出来的结论） */
  keepLevels?: readonly string[];
  /** 冷库是否 gzip 压缩（默认 true） */
  gzip?: boolean;
  /**
   * 会话别名表（`memory/.chat-alias.json`，由 chatalias.ts 读）。
   * 为什么需要：同一条会话在历史数据里有三种写法 —— `group:915679169`、
   * `博德之门3交流群，蒸！`、`群1129696764`。不带别名表切库会把**一个场子劈成三个桶**，
   * 所以这里复用 chatalias.ts 的 `chatKey()` 归一（'g915679169' / 'n<名字>'）。
   */
  alias?: ChatAlias;
};

/** 受保护 = 人工置顶 / imp 已到 core 档（与 decay.ts 的 isPinnedOrCore 同口径）。 */
function isProtected(e: Entry): boolean {
  if (e.pinned === true || (e as Entry & { pin?: unknown }).pin === true) return true;
  const imp = Number((e as Entry & { imp?: unknown }).imp);
  return Number.isFinite(imp) && (e as Entry & { imp?: unknown }).imp !== undefined && imp >= 70;
}

/** 最近一次被用到（真注入 / 联想命中都算），毫秒；没有就 0。 */
function lastUsedMs(e: Entry): number {
  let best = 0;
  for (const raw of [e.lastHitAt, e.lastSeenAt]) {
    const n = Date.parse(String(raw || ''));
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}

/** 条目自己的时间（毫秒）；解析不了就 0（→ 视为超老，但见 isHot 的兜底）。 */
function entryMs(e: Entry): number {
  const n = Date.parse(String(e.t || ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * 会话键：优先 src.chat（走 chatalias 的 chatKey 归一），其次 src.file 里的文件名，最后 unknown。
 * 归一之后 'group:915679169' / '博德之门3交流群，蒸！' / '群1129696764' 会落进同一个桶
 * （前提是别名表里有对照；没有对照就各自成桶 —— 不猜）。
 */
export function chatKeyOf(e: Entry, alias?: ChatAlias): string {
  const chat = String(e.src?.chat || '').trim();
  if (chat) {
    const k = chatKey(chat, alias);
    if (k) return k;
  }
  const file = String(e.src?.file || '');
  const base = file.includes('/') ? file.slice(file.lastIndexOf('/') + 1) : file;
  const name = base.replace(/\.md$/i, '').trim();
  if (name) {
    const k = chatKey(name, alias);
    if (k) return k;
  }
  return 'unknown';
}

/** 会话键 → 目录名：只挡掉文件系统非法字符，中文原样留着（和归档 md 的命名一致）。 */
export function chatSlugOf(chat: string): string {
  const s = String(chat || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return s || 'unknown';
}

/**
 * 月份键 `YYYY-MM`：先看条目自己的 `t`，再退回 `src.file` 的 `YYYY-MM-DD/` 前缀。
 * 两个都拿不到 → 返回 ''（调用方会当成「时间不明」，这种一律留热库，不归档 —— 宁可不省这点地方）。
 */
export function monthKeyOf(e: Entry): string {
  const t = String(e.t || '');
  const m = /^(\d{4})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}`;
  const f = String(e.src?.file || '');
  const m2 = /^(\d{4})-(\d{2})-\d{2}/.exec(f);
  if (m2) return `${m2[1]}-${m2[2]}`;
  return '';
}

/**
 * 这条要不要留热库。留热库的四种情况（其余才归档）：
 *  ① 时间落在热窗口内（近两周）；
 *  ② 受保护（pinned / imp≥70）—— 主人交代过的事不许说"记不清"；
 *  ③ 晋升过的 level（important / core）—— 那是整理出来的结论，不是流水；
 *  ④ 最近还在被用（lastHitAt / lastSeenAt 在窗口内）；
 *  ⑤ 时间不明（t 和 src.file 都给不出月份）→ 留热，宁可多留也不误归档。
 */
export function isHot(e: Entry, opts?: SplitOptions): boolean {
  const now = opts?.now ?? Date.now();
  const windowMs = (opts?.hotDays ?? DEFAULT_HOT_DAYS) * DAY_MS;
  const cutoff = now - windowMs;
  if (!monthKeyOf(e)) return true; // ⑤ 时间不明

  /**
   * 2026-10-30（Lead 要求）：`beforeDay` 优先于 `hotDays` —— 按**日期 cutoff** 切，
   * `t >= beforeDay` 留热，`t < beforeDay` 才进冷库。四类保护照旧（受保护/晋升/最近用过/时间不明）。
   * 为什么要它：按"近 N 天"切会随跑的时间漂（今天跑和明天跑结果不同），
   * 而按"某天之前"切是可复现的、事后能对账的。
   */
  if (opts?.beforeDay) {
    const b = Date.parse(`${String(opts.beforeDay).slice(0, 10)}T00:00:00`);
    if (Number.isFinite(b)) {
      const tb = entryMs(e);
      if (tb >= b) return true; // cutoff 之后 → 热
      if (isProtected(e)) return true;
      const keepB = opts?.keepLevels ?? ['important', 'core'];
      if (keepB.includes(normalizeLevel(e.level))) return true;
      if (lastUsedMs(e) >= cutoff) return true;
      return false;
    }
  }

  const t = entryMs(e);
  if (t >= cutoff) return true; // ① 近两周
  if (isProtected(e)) return true; // ②
  const keep = opts?.keepLevels ?? ['important', 'core'];
  if (keep.includes(normalizeLevel(e.level))) return true; // ③
  if (lastUsedMs(e) >= cutoff) return true; // ④
  return false;
}

export type ColdFilePlan = { chat: string; slug: string; month: string; file: string; entries: Entry[] };

export type SplitPlan = {
  hot: Entry[];
  cold: Entry[];
  files: ColdFilePlan[];
  stats: {
    total: number;
    hot: number;
    cold: number;
    /** 因为受保护/晋升/最近还在用而没归档的（细分，给人看） */
    keptProtected: number;
    keptPromoted: number;
    keptRecentlyUsed: number;
    chatCount: number;
    fileCount: number;
  };
};

/** 冷库分片路径：`<memDir>/cold/<会话>/<YYYY-MM>.jsonl[.gz]`。 */
export function coldPathOf(memDir: string, chat: string, month: string, gzip = true): string {
  return join(memDir, COLD_DIR, chatSlugOf(chat), `${month}.jsonl${gzip ? '.gz' : ''}`);
}

/**
 * 纯函数：把一份 entries 拆成「留热 / 进冷库」，并给出冷库分片计划。
 * 不改任何入参（不 mutate），不碰磁盘。
 */
export function planSplit(entries: Entry[], opts?: SplitOptions): SplitPlan {
  const now = opts?.now ?? Date.now();
  const windowMs = (opts?.hotDays ?? DEFAULT_HOT_DAYS) * DAY_MS;
  const cutoff = now - windowMs;
  const keepLevels = opts?.keepLevels ?? ['important', 'core'];
  const gzip = opts?.gzip !== false;

  const hot: Entry[] = [];
  const cold: Entry[] = [];
  const byFile = new Map<string, ColdFilePlan>();
  const stats = { total: entries.length, hot: 0, cold: 0, keptProtected: 0, keptPromoted: 0, keptRecentlyUsed: 0, chatCount: 0, fileCount: 0 };

  for (const e of entries) {
    if (isHot(e, { ...opts, now, hotDays: opts?.hotDays ?? DEFAULT_HOT_DAYS })) {
      hot.push(e);
      if (!monthKeyOf(e)) continue;
      if (entryMs(e) >= cutoff) continue;
      if (isProtected(e)) stats.keptProtected += 1;
      else if (keepLevels.includes(normalizeLevel(e.level))) stats.keptPromoted += 1;
      else if (lastUsedMs(e) >= cutoff) stats.keptRecentlyUsed += 1;
      continue;
    }
    cold.push(e);
    const chat = chatKeyOf(e, opts?.alias);
    const month = monthKeyOf(e);
    const file = coldPathOf('', chat, month, gzip);
    const rec = byFile.get(file) ?? { chat, slug: chatSlugOf(chat), month, file, entries: [] };
    rec.entries.push(e);
    byFile.set(file, rec);
  }

  const files = [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
  stats.hot = hot.length;
  stats.cold = cold.length;
  stats.chatCount = new Set(files.map((f) => f.slug)).size;
  stats.fileCount = files.length;
  return { hot, cold, files, stats };
}

/**
 * 紧凑打包：省掉「等于默认值 / 恒为空」的字段。
 * 只省**能无损还原**的：`vec:[]`、`invalid:false`、`hidden:false`、`hits:0`、
 * `lastHitAt:''`、`valence:0`、以及所有 `undefined`；显式 null 和非空向量原样保留。
 * 语义字段一个都不动 —— `unpackEntry()` 会把省掉的原值补回来。
 */
export function packEntry(e: Entry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (k === 'vec' && Array.isArray(v) && v.length === 0) continue;
    if (k === 'invalid' && v === false) continue;
    if (k === 'hidden' && v === false) continue;
    if (k === 'hits' && v === 0) continue;
    if (k === 'lastHitAt' && v === '') continue;
    if (k === 'valence' && v === 0) continue;
    out[k] = v;
  }
  return out;
}

/** packEntry 的逆：把省掉的默认值补回来（loadEntries 的字段契约保持一致）。 */
export function unpackEntry(raw: unknown): Entry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || typeof o.text !== 'string') return null;
  const e = {
    vec: [],
    invalid: false,
    hidden: false,
    hits: 0,
    lastHitAt: '',
    valence: 0,
    tags: [],
    ...o,
  } as unknown as Entry;
  e.level = normalizeLevel(e.level);
  if (!Array.isArray(e.tags)) e.tags = [];
  if (!e.src || typeof e.src !== 'object') e.src = { file: '', line: 0, speaker: '', chat: '' };
  return e;
}

function ensureDir(p: string): void {
  const d = dirname(p);
  if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
}

/** 读一个冷库分片（`.jsonl` / `.jsonl.gz` 都认）。坏行跳过，不影响整个分片。 */
export function readColdFile(file: string): Entry[] {
 return withFileSetBarrier(file,()=>readColdFileUnlocked(file));
}
function readColdFileUnlocked(file:string):Entry[]{
  if (!existsSync(file)) return [];
  let text = '';
  try {
    const buf = readFileSync(file);
    text = file.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  } catch {
    return [];
  }
  const out: Entry[] = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const e = unpackEntry(JSON.parse(s));
      if (e) out.push(e);
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

/**
 * 写一个冷库分片：**合并**写入（按 id 去重，老的先、新的后），原子替换。
 * 已存在就先读出来、按 id 合并 —— 所以重复跑迁移脚本不会重复堆条目（幂等）。
 */
export function writeColdFile(file: string, incoming: Entry[]): { added: number; total: number; bytes: number } {
  const captured=JSON.parse(JSON.stringify(incoming)) as Entry[];
  const result=transactEntries(file,snapshot=>mergeColdBytes(file,snapshot.rawBytes,captured));
  return{...(result.value as {added:number;total:number}),bytes:result.bytes};
}

/** Pure byte planner used by the recoverable hot/cold file-set transaction. */
export function mergeColdBytes(file:string,source:Buffer,captured:Entry[]):{raw:Buffer;value:{added:number;total:number}}{
    const gz=file.endsWith('.gz');
    // A corrupt compressed source is an error, never an empty successful read.
    const original=source.length?(gz?gunzipSync(source):source):Buffer.alloc(0);
    const decoded=snapshotFromBytes(file,original),seen=new Map<string,Entry>();
    for(const raw of decoded.entries){if(unpackEntry(raw)){const entry=raw as Entry;
      const previous=seen.get(entry.id);if(previous&&!isDeepStrictEqual(packEntry(previous),packEntry(entry)))throw Error('COLD_ID_CONFLICT');seen.set(entry.id,entry);
    }}
    const fresh:Entry[]=[];
    for(const entry of captured){
      if(!unpackEntry(entry))throw Error('INVALID_COLD_ENTRY');
      const previous=seen.get(entry.id);
      if(previous){if(!isDeepStrictEqual(packEntry(previous),packEntry(entry)))throw Error('COLD_ID_CONFLICT');continue;}
      seen.set(entry.id,entry);fresh.push(entry);
    }
    const value={added:fresh.length,total:seen.size};
    if(!fresh.length)return{raw:source,value};
    fresh.sort((a,b)=>String(a.t).localeCompare(String(b.t))||a.id.localeCompare(b.id));
    const separator=original.length&&original.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0);
    const bytes=Buffer.concat([original,separator,Buffer.from(fresh.map(entry=>JSON.stringify(packEntry(entry))).join('\n')+'\n')]);
    return{raw:gz?gzipSync(bytes,{level:9}):bytes,value};
}

/**
 * 落地一份拆分计划：只写冷库（**不动** entries.jsonl —— 那一步由调用方/迁移脚本做，
 * 而且要等这里全部校验通过再动，见 tools/split-memory.mjs）。
 * 顺手维护 `cold/_index.json`（slug → 人类可读的会话名/月份/条数），
 * 免得过几个月只剩 `g915679169` 这种编号，没人知道是哪个群。
 */
export function writeCold(memDir: string, plan: SplitPlan, opts?: SplitOptions): { files: number; written: number; bytes: number; detail: Array<{ file: string; added: number; total: number; bytes: number }> } {
  const gzip = opts?.gzip !== false;
  const detail: Array<{ file: string; added: number; total: number; bytes: number }> = [];
  let written = 0;
  let bytes = 0;
  for (const f of plan.files) {
    const abs = join(memDir, COLD_DIR, f.slug, `${f.month}.jsonl${gzip ? '.gz' : ''}`);
    const res = writeColdFile(abs, f.entries);
    written += res.added;
    bytes += res.bytes;
    detail.push({ file: `${COLD_DIR}/${f.slug}/${f.month}.jsonl${gzip ? '.gz' : ''}`, added: res.added, total: res.total, bytes: res.bytes });
  }
  try {
    writeColdIndex(memDir, plan);
  } catch {
    /* 索引写不了不影响冷库本体（loadCold 靠扫目录工作） */
  }
  return { files: detail.length, written, bytes, detail };
}

type ColdIndexEntry = { names?: string[]; months?: string[]; count?: number };

/** 维护 `cold/_index.json`：slug → {names, months, count}。合并式更新，不清旧记录。 */
function writeColdIndex(memDir: string, plan: SplitPlan): void {
  const file = join(memDir, COLD_DIR, '_index.json');
  let idx: { schema?: number; updatedAt?: string; chats?: Record<string, ColdIndexEntry> } = { schema: 1, chats: {} };
  if (existsSync(file)) {
    try {
      idx = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      idx = { schema: 1, chats: {} };
    }
  }
  if (!idx.chats || typeof idx.chats !== 'object') idx.chats = {};
  for (const f of plan.files) {
    const cur = idx.chats[f.slug] ?? {};
    const names = new Set(cur.names ?? []);
    for (const e of f.entries) {
      const raw = String(e.src?.chat || '').trim();
      if (raw) names.add(raw);
    }
    const months = new Set(cur.months ?? []);
    months.add(f.month);
    idx.chats[f.slug] = { names: [...names].sort(), months: [...months].sort(), count: Number(cur.count ?? 0) + f.entries.length };
  }
  idx.schema = 1;
  idx.updatedAt = new Date().toISOString();
  ensureDir(file);
  writeFileSync(file, JSON.stringify(idx, null, 1), 'utf8');
}

/** 读 `cold/_index.json`（没有就返回空表）。 */
export function loadColdMeta(memDir: string): Record<string, { names: string[]; months: string[]; count: number }> {
  const file = join(memDir, COLD_DIR, '_index.json');
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { chats?: Record<string, ColdIndexEntry> };
    const out: Record<string, { names: string[]; months: string[]; count: number }> = {};
    for (const [slug, v] of Object.entries(raw.chats ?? {})) {
      out[slug] = { names: v.names ?? [], months: v.months ?? [], count: Number(v.count ?? 0) };
    }
    return out;
  } catch {
    return {};
  }
}

/** 冷库清单：扫 `cold/<会话>/<YYYY-MM>.jsonl[.gz]`，给出每片的条数与体积。 */
export function loadColdIndex(memDir: string): Array<{ chat: string; slug: string; month: string; file: string; count: number; bytes: number }> {
 return withFileSetBarrier(memDir,()=>loadColdIndexUnlocked(memDir));
}
function loadColdIndexUnlocked(memDir:string):Array<{ chat: string; slug: string; month: string; file: string; count: number; bytes: number }>{
  const root = join(memDir, COLD_DIR);
  if (!existsSync(root)) return [];
  const out: Array<{ chat: string; slug: string; month: string; file: string; count: number; bytes: number }> = [];
  let slugs: string[] = [];
  try {
    slugs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  for (const slug of slugs.sort()) {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, slug)).filter((f) => /\.jsonl(\.gz)?$/.test(f));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const abs = join(root, slug, name);
      const month = name.replace(/\.jsonl(\.gz)?$/, '');
      let bytes = 0;
      try {
        bytes = statSync(abs).size;
      } catch {
        /* ignore */
      }
      out.push({ chat: slug, slug, month, file: `${COLD_DIR}/${slug}/${name}`, count: readColdFile(abs).length, bytes });
    }
  }
  return out;
}

/**
 * 读冷库。给「以后要接检索的人」（world.ts 侧还没接，接法见报告）：
 *   loadCold(memDir)                      → 全部冷库条目
 *   loadCold(memDir, { chat: '私聊' })     → 只读某个会话的所有月份
 *   loadCold(memDir, { chat: '私聊', month: '2026-09' }) → 精确一片
 *   loadCold(memDir, { months: ['2026-09','2026-08'] }) → 多片（按月回看时用）
 *   loadCold(memDir, { chat: '私聊', anchors: ['会吼的剑'] }) → 只留正文含锚点词的（2026-10-30 加）
 *   loadCold(memDir, { allChats: true, anchors: [...] })      → 跨场子按锚点捞（跨场只给索引，见 coldrecall.ts）
 *
 * 冷库为空 / 目录不存在 / 某片坏掉 → 一律返回 `[]`（**不抛错**）：冷库是"锦上添花"的通道，
 * 它挂了不许把正常回想带崩。
 */
export function loadCold(
  memDir: string,
  filter?: { chat?: string; month?: string; months?: readonly string[]; alias?: ChatAlias; anchors?: readonly string[]; allChats?: boolean },
): Entry[] {
 return withFileSetBarrier(memDir,()=>{
  const index = loadColdIndex(memDir);
  const wantChat = filter?.chat ? chatSlugOf(chatKey(filter.chat, filter.alias)) : '';
  const wantMonths = filter?.months?.length ? new Set(filter.months) : filter?.month ? new Set([filter.month]) : null;
  const anchors = (filter?.anchors ?? []).map((a) => String(a).trim()).filter((a) => a.length >= 2);
  const allChats = filter?.allChats === true;
  const out: Entry[] = [];
  for (const item of index) {
    if (wantChat && !allChats && item.slug !== wantChat) continue;
    if (wantMonths && !wantMonths.has(item.month)) continue;
    const entries = readColdFile(join(memDir, item.file));
    if (!anchors.length) {
      out.push(...entries);
      continue;
    }
    for (const e of entries) {
      const t = String(e.text || '');
      if (anchors.some((a) => t.includes(a))) out.push(e);
    }
  }
  return out;
 });
}

/**
 * 自检：给迁移脚本和单测用的口径说明（纯函数，不碰磁盘）。
 * 返回「一条条目会落到哪里」的人类可读判定理由 —— 方便 verify 抽查。
 */
export function explainSplit(e: Entry, opts?: SplitOptions): { hot: boolean; reason: string; bucket: string } {
  const now = opts?.now ?? Date.now();
  const cutoff = now - (opts?.hotDays ?? DEFAULT_HOT_DAYS) * DAY_MS;
  const month = monthKeyOf(e);
  const bucket = month ? `${COLD_DIR}/${chatSlugOf(chatKeyOf(e, opts?.alias))}/${month}.jsonl.gz` : '(留热)';
  if (!month) return { hot: true, reason: '时间不明（t 与 src.file 都给不出月份）→ 不归档', bucket };
  if (entryMs(e) >= cutoff) return { hot: true, reason: '在热窗口内', bucket };
  if (isProtected(e)) return { hot: true, reason: '受保护（pinned / imp≥70）', bucket };
  const keep = opts?.keepLevels ?? ['important', 'core'];
  if (keep.includes(normalizeLevel(e.level))) return { hot: true, reason: `已晋升（level=${normalizeLevel(e.level)}）`, bucket };
  if (lastUsedMs(e) >= cutoff) return { hot: true, reason: '最近还在被用（lastHitAt/lastSeenAt）', bucket };
  return { hot: false, reason: '超过两周且没人再翻 → 归档', bucket };
}

// ── 基线清单 + 漂移体检（2026-10-30，主人要求「机制按周空跑一次三重校验」） ──────────────

/** 冷库基线清单文件名（放在 cold/ 下，和分片一起）。 */
export const MANIFEST_FILE = '_manifest.json';

export type ColdShardInfo = { file: string; count: number; bytes: number; sha256: string };
export type ColdManifest = {
  schema: number;
  at: string;
  hotDays?: number;
  hotCount: number;
  coldCount: number;
  total: number;
  coldHash: string;
  shards: ColdShardInfo[];
};

/**
 * 冷库全量快照：每片的条数/体积/字节 sha256 + 全库 id 集合 hash。
 * 为什么要两个 hash：分片 sha256 抓「文件被改动/截断」，id 集合 hash 抓「搬家漏了/多算了」。
 */
export function coldSnapshot(memDir: string): { shards: ColdShardInfo[]; ids: string[]; coldHash: string; coldCount: number; bytes: number } {
 return withFileSetBarrier(memDir,()=>{
  const index = loadColdIndex(memDir);
  const shards: ColdShardInfo[] = [];
  const ids: string[] = [];
  let bytes = 0;
  for (const it of index) {
    const abs = join(memDir, it.file);
    const entries = readColdFile(abs);
    let sha = '';
    try {
      sha = createHash('sha256').update(readFileSync(abs)).digest('hex');
    } catch {
      sha = '';
    }
    bytes += it.bytes;
    shards.push({ file: it.file, count: entries.length, bytes: it.bytes, sha256: sha });
    for (const e of entries) ids.push(String(e.id));
  }
  const sorted = ids.sort();
  const coldHash = createHash('sha256').update(sorted.join('\n')).digest('hex');
  return { shards, ids: sorted, coldHash, coldCount: ids.length, bytes };
 });
}

/** 写基线清单（迁移脚本收尾时调用；体检工具读它判漂移）。 */
export function writeColdManifest(memDir: string, extra: { hotCount: number; hotDays?: number }): ColdManifest {
  const snap = coldSnapshot(memDir);
  const manifest: ColdManifest = {
    schema: 1,
    at: new Date().toISOString(),
    hotDays: extra.hotDays,
    hotCount: extra.hotCount,
    coldCount: snap.coldCount,
    total: extra.hotCount + snap.coldCount,
    coldHash: snap.coldHash,
    shards: snap.shards,
  };
  const file = join(memDir, COLD_DIR, MANIFEST_FILE);
  ensureDir(file);
  writeFileSync(file, JSON.stringify(manifest, null, 1), 'utf8');
  return manifest;
}

/** 读基线清单；没有/坏了返回 null（体检工具会明确说"没有基线"）。 */
export function loadColdManifest(memDir: string): ColdManifest | null {
  const file = join(memDir, COLD_DIR, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as ColdManifest;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.shards)) return null;
    return raw;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-30（生产事故：迁移后重启，10-28 那批 724 条被重新灌回热库 → 热冷双份）
//
// 根因：入库判定（R3b「正文不在库里就算新内容」）只查热库，看不到冷库。
// 这里给它一个**轻量**能力：给一批 id / 指纹，回答"哪些已经在冷库里了"。
// 关键约束：**不许每次全量解压** —— 首次构建后缓存 5 分钟（`ttlMs` 可调），
// 冷库不存在/为空直接返回空集合、不抛错。
// ─────────────────────────────────────────────────────────────────────────────

export type ColdContainsArgs = {
  memDir: string;
  /** 要查的条目 id（可选） */
  ids?: readonly string[];
  /** 要查的内容指纹（`fingerprint.fpOfEntry()` 算出来的 fp；可选） */
  fingerprints?: readonly string[];
  /** 缓存有效期（默认 5 分钟；0 = 不缓存） */
  ttlMs?: number;
  /** 测试注入的"现在" */
  now?: number;
};

export type ColdContainsResult = {
  /** 输入里哪些 id 已在冷库 */
  ids: string[];
  /** 输入里哪些指纹已在冷库 */
  fingerprints: string[];
  /** 冷库总条数（缓存的快照） */
  coldCount: number;
  /** 这次是不是吃的缓存 */
  fromCache: boolean;
  /** 缓存构建时间（ISO），方便排查 */
  builtAt: string;
};

type ColdIdCache = { at: number; ids: Set<string>; fps: Set<string>; count: number; builtAt: string; revision:string };
const coldIdCache = new Map<string, ColdIdCache>();
const DEFAULT_COLD_TTL_MS = 5 * 60 * 1000;

function cacheKeyOf(memDir: string): string {
  return String(memDir || '').replace(/[\/]+$/, '');
}

/** 丢掉某个记忆目录的冷库缓存（迁移/回滚之后调一次，避免读到旧快照）。 */
export function invalidateColdCache(memDir?: string): void {
  if (!memDir) {
    coldIdCache.clear();
    return;
  }
  coldIdCache.delete(cacheKeyOf(memDir));
}

/** 扫冷库建 id/指纹集合（内部用；同一目录 5 分钟内复用）。 */
function coldIdSet(memDir: string, now: number, ttlMs: number): ColdIdCache {
 return withFileSetBarrier(memDir,()=>{
  const key = cacheKeyOf(memDir);
  const index=loadColdIndex(memDir);
  const revision=createHash('sha256').update(JSON.stringify(index.map(item=>[item.file,createHash('sha256').update(readFileSync(join(memDir,item.file))).digest('hex')]))).digest('hex');
  const hit = coldIdCache.get(key);
  if (hit && hit.revision===revision && ttlMs > 0 && now - hit.at < ttlMs) return hit;

  const ids = new Set<string>();
  const fps = new Set<string>();
  let count = 0;
    for (const item of index) {
      for (const e of readColdFile(join(memDir, item.file))) {
        const id = String(e.id ?? '');
        if (!id) continue;
        ids.add(id);
        count += 1;
        // 指纹：与 fingerprint.ts 同口径（说话人 + 归一正文）
        try {
          const info = fpOfEntry(e);
          if (info.norm) fps.add(info.fp);
        } catch {
          /* 单条算不出来不影响整体 */
        }
      }
    }
  const snap: ColdIdCache = { at: now, ids, fps, count, builtAt: new Date(now).toISOString(),revision };
  if (ttlMs > 0) coldIdCache.set(key, snap);
  return snap;
 });
}

/**
 * 给一批 id / 指纹，返回**已经在冷库里**的那些（入库判重的前置闸）。
 *
 * 用法（world 侧入库判定）：
 * ```ts
 * const hit = coldContains({ memDir, ids: batchIds, fingerprints: batchFps });
 * const fresh = batch.filter((e) => !hit.ids.includes(e.id) && !hit.fingerprints.includes(fp));
 * ```
 * 冷库不存在/为空 → `{ids: [], fingerprints: [], coldCount: 0}`，**不抛错**。
 */
export function coldContains(args: ColdContainsArgs): ColdContainsResult {
  const memDir = String(args?.memDir || '');
  const now = args?.now ?? Date.now();
  const ttlMs = args?.ttlMs ?? DEFAULT_COLD_TTL_MS;
  const wantIds = (args?.ids ?? []).map(String);
  const wantFps = (args?.fingerprints ?? []).map(String);
  if (!memDir) return { ids: [], fingerprints: [], coldCount: 0, fromCache: false, builtAt: '' };

  const snap = coldIdSet(memDir, now, ttlMs);
  const fromCache = ttlMs > 0 && coldIdCache.get(cacheKeyOf(memDir)) === snap && now - snap.at < ttlMs && snap.at !== now;
  return {
    ids: wantIds.filter((id) => snap.ids.has(id)),
    fingerprints: wantFps.filter((f) => snap.fps.has(f)),
    coldCount: snap.count,
    // 第一次构建时 snap.at === now（不是"命中缓存"）
    fromCache: snap.at !== now ? fromCache : false,
    builtAt: snap.builtAt,
  };
}

/** 冷库 id/指纹全集（给 `tools/rebuild-fp-store.mjs` 用；同样走 5 分钟缓存）。 */
export function coldIdSnapshot(memDir: string, opts?: { ttlMs?: number; now?: number }): { ids: string[]; fps: string[]; count: number; builtAt: string } {
  const snap = coldIdSet(memDir, opts?.now ?? Date.now(), opts?.ttlMs ?? DEFAULT_COLD_TTL_MS);
  return { ids: [...snap.ids], fps: [...snap.fps], count: snap.count, builtAt: snap.builtAt };
}
