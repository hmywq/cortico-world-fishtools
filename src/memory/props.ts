/**
 * L2 命题 → 检索条目（W11，2026-10-29）
 *
 * 为什么需要这一步：L2a（69 条）+ L2b（145 条）两批命题此前**只写不读** ——
 * `world.ts` 里 grep "propositions" 一条都搜不到（41 号报告核实），等于整层白做。
 * 这里把命题转成 `Entry` 形状、**只读不写回** `entries.jsonl`，让它们和 L1 碎片
 * 一起参与同一套检索、同一套隐私闸、同一套打分。
 *
 * 两个必须做对的点：
 *
 * 1. **scope 要先还原成原始地址**。命题的 `scope` 存的是归一后的 key
 *    （`g96631545` / `p1000000000` / `pet`），而 `scopeKeyOf()` 对 `p<QQ>`
 *    这种形态会走 `nameKey` 抓数字，误判成 `g<QQ>`（priv/群撞命名空间）。
 *    所以这里必须先还原成 `group:` / `private:` / `桌宠` 再交给闸门。
 *
 * 2. **不写回主库**。命题是派生层，写回会让 `saveEntries()` 的整库重写
 *    把 1734 条变成 1950 条、并破坏 id 稳定性（PITFALLS C1）。
 *
 * W13（2026-11-10）**假场子闸**：L2a 的 `scope.chatKey` 有一大批根本不是场子 ——
 * 16,100 条是日结页面的模板标题（`n时间线（索引：时刻+场子+谁+正文前15字）`），
 * 还有交接页 / 牌局账 / SESSION_STATE / 星邮 这类笔记本页名。它们归一不出
 * `pet` / `p<QQ>` / `g<QQ>`，于是 `gate.ts` 的跨会话闸把它们 100% 剔掉 ——
 * 白占词表、白吃检索预算（实测把 A 档 p50 从 622ms 拖到 1,221ms），
 * 还让 gold 候选挤不进 topK。L2b 早就有 `if (!chat) continue` 的 fail-closed，
 * L2a 缺这一层，这里补上：
 *   · 能还原成真实地址的（`n群-<QQ>` / `n私聊-<QQ>` / 别名表里的群名）→ 改成真实地址；
 *   · 还原不出来的 → 在 `on` 模式下**不进自动召回池**；
 *   · `shadow` 只统计不丢（部署第一步，用来核对会丢多少条、丢的是哪些）；
 *   · `off` 完全回到旧行为（回滚用）。
 */

import {readEntriesSnapshot,transactEntries} from './txn.ts';
import {withFileSetBarrier} from './file-set.ts';
import {readPublishedL2a} from './l2a-maintenance.ts';
import {currentL2bSource} from './l2b-maintenance.ts';
import { join } from 'node:path';
import { computeGua } from './gua.ts';
import { loadChatAlias } from './chatalias.ts';
import { isPetConv, resolveConv, scopeKeyOf } from './privacy.ts';
import type { Entry, EntryLevel } from './store.ts';
import type { ChatAlias } from './chatalias.ts';

/** 每类命题走哪个 region（region 影响检索分区与衰减口径） */
const REGION_OF_KIND: Record<string, string> = {
  fact: 'fact',
  rule: 'fact',
  identity: 'relation',
  relation: 'relation',
  event: 'episode',
  task: 'episode',
  episode: 'episode',
  preference: 'preference',
  habit: 'habit',
  self: 'self',
};

/** rule 类命题是「她必须照办的事」，抬成 important；其余保持 normal 让 imp 去算 */
function levelOfKind(kind: string): EntryLevel {
  return kind === 'rule' ? 'important' : 'normal';
}

/**
 * 把归一后的 key 还原成原始会话地址。
 * `g123` → `group:123`；`p123` → `private:123`；`pet` → `桌宠`；其余原样。
 */
export function chatOfScopeKey(scopeKey: string): string {
  const s = String(scopeKey || '').trim();
  if (!s) return '';
  if (s === 'pet') return '桌宠';
  const p = /^p(\d{5,})$/.exec(s);
  if (p) return `private:${p[1]}`;
  const g = /^g(\d{5,})$/.exec(s);
  if (g) return `group:${g[1]}`;
  return s;
}

/** 假场子的分类标签（只用于统计/日志，不参与召回） */
const FAKE_CLASS: Array<[RegExp, string]> = [
  [/索引/, 'page:timeline-index'],
  [/时间线/, 'page:timeline'],
  [/交接页|HANDOFF/i, 'page:handoff'],
  [/牌局账/, 'page:ledger'],
  [/星邮|STARPOST/i, 'page:starpost'],
  [/SESSION_STATE/i, 'page:session-state'],
  [/笔记/, 'page:note'],
];

export interface VenueHit {
  /** 交给闸门的会话地址（`group:123` / `private:123` / `桌宠`） */
  chat: string;
  /** `scopeKeyOf(chat)` 的结果（`g123` / `p123` / `pet`） */
  key: string;
  /** 是否是真实场子：归一后必须是 pet / p<QQ> / g<QQ> 三者之一 */
  real: boolean;
  /** 统计用分类：pet / private / group / page:* / unresolved-name / empty */
  cls: string;
}

/**
 * 把命题里的 chatKey 归一成真实场子地址。
 *
 * 认得的写法：
 *   `pet` / `桌宠-local`            → 桌宠
 *   `g915679169` / `群-915679169`    → group:915679169
 *   `p1476831728` / `私聊-1476831728` → private:1476831728
 *   `n群-1129696764`（L2a 的 n 前缀） → group:1129696764
 *   `博德之门3交流群蒸`（别名表）     → group:915679169
 *
 * 认不得的（页面/笔记本标题）→ real=false，由调用方按模式决定丢不丢。
 */
export function resolveVenue(chatKey: string, aliases?: ChatAlias): VenueHit {
  const raw = String(chatKey || '').trim();
  if (!raw) return { chat: '', key: '', real: false, cls: 'empty' };
  if (isPetConv(raw)) return { chat: '桌宠', key: 'pet', real: true, cls: 'pet' };
  // L2a 的 `n<归一名字>` 命名空间：先剥掉 n 再交给隐私层归一
  // （`n群-1129696764` 不剥就永远匹配不上 `group:1129696764`）
  const bare = raw.startsWith('n') ? raw.slice(1) : raw;
  const real = (chat: string, cls: string): VenueHit => ({ chat, key: scopeKeyOf(chat, aliases), real: true, cls });

  // ① 显式地址（与 L1 归档命名同口径）：群-<QQ> / 私聊-<QQ> / g<QQ> / p<QQ>
  const g1 = /^(?:群|group)[-_]?(\d{5,12})$/i.exec(bare);
  if (g1) return real(`group:${g1[1]}`, 'group');
  const p1 = /^(?:私聊|私信|private)[-_]?(\d{5,12})$/i.exec(bare);
  if (p1) return real(`private:${p1[1]}`, 'private');
  const g2 = /^g(\d{5,12})$/i.exec(bare);
  if (g2) return real(`group:${g2[1]}`, 'group');
  const p2 = /^p(\d{5,12})$/i.exec(bare);
  if (p2) return real(`private:${p2[1]}`, 'private');

  // ② 别名表映射出来的名字（`九鱼城寨` → `group:1129696764`）：只有真映射过才算数，
  //    否则 resolveConv 会把原名原样返回，后面的数字启发式会把页名猜成群号。
  const mapped = resolveConv(chatOfScopeKey(bare), aliases);
  const bareAddr = chatOfScopeKey(bare);
  if (aliases && mapped !== bareAddr) {
    const key = scopeKeyOf(mapped, aliases);
    const mp = /^p(\d{5,})$/.exec(key);
    if (mp) return { chat: `private:${mp[1]}`, key, real: true, cls: 'private' };
    const mg = /^g(\d{5,})$/.exec(key);
    if (mg) return { chat: `group:${mg[1]}`, key, real: true, cls: 'group' };
  }

  // ③ 页面/笔记本标题 → 判假（先于数字启发式，免得 `时间线-20261109` 被猜成群）
  for (const [re, cls] of FAKE_CLASS) {
    if (re.test(raw)) return { chat: raw, key: scopeKeyOf(bare, aliases), real: false, cls };
  }

  // ④ 名字里带长数字（`群名123456`）——旧口径的兜底，保持与改造前一致
  const boxed = scopeKeyOf(bare, aliases);
  const bp = /^p(\d{5,})$/.exec(boxed);
  if (bp) return { chat: `private:${bp[1]}`, key: boxed, real: true, cls: 'private' };
  const bg = /^g(\d{5,})$/.exec(boxed);
  if (bg) return { chat: `group:${bg[1]}`, key: boxed, real: true, cls: 'group' };

  return { chat: raw, key: boxed, real: false, cls: 'unresolved-name' };
}

/** `off` = 旧行为；`shadow` = 只统计不丢；`on` = 真丢（默认） */
export type ScopeStrictMode = 'off' | 'shadow' | 'on';

export interface ScopeAudit {
  at: string;
  mode: ScopeStrictMode;
  l2a: { total: number; real: number; fake: number };
  l2b: { total: number; real: number; fake: number };
  byClass: Record<string, number>;
  byKey: Record<string, number>;
  samples: string[];
}

let lastAudit: ScopeAudit | null = null;

/** 最近一次加载的假场子统计（world.ts 打日志 / 排查用） */
export function propositionScopeAudit(): ScopeAudit | null {
  return lastAudit;
}

const STATS_FILE = '.props-scope-stats.json';

function writeAuditFile(dir: string, audit: ScopeAudit): void {
  try {
    transactEntries(join(dir,STATS_FILE),()=>({raw:JSON.stringify(audit,null,1)+'\n'}));
  } catch {
    /* 统计文件写不出来不影响召回 */
  }
}

function normMode(v: unknown): ScopeStrictMode {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'off' || s === 'shadow' || s === 'on') return s;
  return 'on';
}

/** 日期（`YYYY-MM-DD` 或 ISO）→ 中午的 ISO，避免时区边界把当天算成昨天 */
function whenIso(v: any, fallback: string): string {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T12:00:00+08:00`;
  if (s.length >= 10) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback;
}

function readJsonl(file: string): any[] {
  return readEntriesSnapshot(file).entries;
}

function baseWeightOf(chat: string, ownerQq: string): number {
  // 与 store.ts 同口径：主人 4.0 / 其他人 1.5
  const m = /private[:_.](\d{5,})/i.exec(chat);
  if (m && ownerQq && m[1] === ownerQq) return 4.0;
  if (chat === '桌宠') return 4.0;
  return 1.5;
}

function bump(obj: Record<string, number>, k: string, max = 60): void {
  if (Object.keys(obj).length >= max && !(k in obj)) return;
  obj[k] = (obj[k] || 0) + 1;
}

/**
 * 读两种命题文件，转成 Entry 数组。
 *
 * @param dir       记忆目录（`memory/`）
 * @param ownerQq   主人 QQ（决定 weight 基数；不传就按 1.5）
 * @param opts.scopeStrict  假场子闸：`on`（默认）真丢 / `shadow` 只统计 / `off` 旧行为
 * @param opts.aliases      别名表（不传就从 `dir/.chat-alias.json` 读）
 */
export function loadPropositionEntries(
  dir: string,
  ownerQq = '',
  opts: { scopeStrict?: ScopeStrictMode; aliases?: ChatAlias } = {},
): Entry[] {
  return withFileSetBarrier(join(dir,'propositions.jsonl'),()=>loadPropositionEntriesLocked(dir,ownerQq,opts));
}
function loadPropositionEntriesLocked(dir:string,ownerQq:string,opts:{scopeStrict?: ScopeStrictMode; aliases?: ChatAlias}):Entry[]{
  const now = new Date().toISOString();
  const out: Entry[] = [];
  const mode = normMode(opts.scopeStrict);
  let aliases: ChatAlias | undefined = opts.aliases;
  if (!aliases) {
    try {
      aliases = loadChatAlias(dir);
    } catch {
      /* 别名表坏了就当空表：名字类场子会被 fail-closed 挡住，但不会波及其它命题 */
    }
  }
  const audit: ScopeAudit = {
    at: now,
    mode,
    l2a: { total: 0, real: 0, fake: 0 },
    l2b: { total: 0, real: 0, fake: 0 },
    byClass: {},
    byKey: {},
    samples: [],
  };

  // ── L2a：日结解析出来的命题（一条一行）──────────────────────────
  for (const p of readPublishedL2a(dir)) {
    if (!p || !p.id || !p.text) continue;
    if (p.status && p.status !== 'active') continue;
    const kind = String(p.kind || 'fact');
    const rawKey = String(p.scope?.chatKey || p.subject?.id || '');
    const venue = resolveVenue(rawKey, aliases);
    audit.l2a.total += 1;
    bump(audit.byClass, venue.cls);
    if (venue.real) {
      audit.l2a.real += 1;
    } else {
      audit.l2a.fake += 1;
      bump(audit.byKey, rawKey, 40);
      if (audit.samples.length < 12) audit.samples.push(`${String(p.id).slice(0, 60)} :: ${rawKey.slice(0, 40)}`);
      // on：无真实场子的 L2a 不进自动召回池（fail-closed，和 L2b 一致）
      if (mode === 'on') continue;
    }
    // on 用还原出来的真实地址；off/shadow 保持旧地址，行为与改造前逐条一致
    const chat = mode === 'on' ? venue.chat : chatOfScopeKey(rawKey);
    const t = whenIso(p.when?.from, now);
    const conf = Number(p.confidence) || 0.5;
    const sal = Number(p.salience) || 0.5;
    const ev = Array.isArray(p.evidence) && p.evidence.length ? p.evidence[0] : {};
    const text = String(p.text).trim();
    out.push({
      id: String(p.id),
      text,
      t,
      region: REGION_OF_KIND[kind] || 'fact',
      tags: [rawKey, kind].filter(Boolean),
      gua: computeGua(text, Number(p.valence) || 0, baseWeightOf(chat, ownerQq) * conf, t),
      level: levelOfKind(kind),
      // confidence × salience 让「笃定的、显眼的」命题天然排在前面，不靠 hits
      weight: Number((baseWeightOf(chat, ownerQq) * conf * (0.6 + 0.8 * sal)).toFixed(3)),
      valence: Number(p.valence) || 0,
      hits: 0,
      lastHitAt: '',
      src: {
        file: String(ev.file || p.srcWindow?.day || ''),
        ...(typeof ev.revision==='string'?{contentRevision:ev.revision}:{}),
        line: Number(ev.line) || 0,
        speaker: ev.speakerStatus === 'known' ? String(ev.speaker || '未知说话人') : '未知说话人',
        author: String(ev.author || 'Coo'),
        evidenceKind: 'authored-note',
        speakerStatus: ev.speakerStatus === 'known' ? 'known' : 'unknown',
        timeStatus: 'document-date',
        chat,
      },
      batch: 'l2a',
    });
  }

  // ── L2b：LLM 精炼出来的命题（一块一行，items 里多条）────────────
  for (const block of readJsonl(join(dir, 'l2b-props.jsonl'))) {
    if(!currentL2bSource(dir,block))continue;
    const items: any[] = Array.isArray(block?.items) ? block.items : [];
    const day = String(block?.day || '');
    const source = String(block?.source || '');
    for (const it of items) {
      if (!it || !it.id || !it.text) continue;
      const kind = String(it.kind || 'fact');
      const venue = resolveVenue(String(it.scope || ''), aliases);
      audit.l2b.total += 1;
      if (venue.real) audit.l2b.real += 1;
      else audit.l2b.fake += 1;
      const chat = mode === 'on' ? venue.chat : chatOfScopeKey(String(it.scope || ''));
      if (!chat) continue; // 没定 scope 的命题一律不召回（fail-closed）
      if (mode === 'on' && !venue.real) continue;
      const t = whenIso(it.when || day, now);
      const text = String(it.text).trim();
      const lines: number[] = Array.isArray(it.lines) ? it.lines : [];
      out.push({
        id: String(it.id),
        text,
        t,
        region: REGION_OF_KIND[kind] || 'fact',
        tags: [it.scope || '', kind].filter(Boolean),
        gua: computeGua(text, 0, baseWeightOf(chat, ownerQq), t),
        level: levelOfKind(kind),
        // L2b 是 LLM 概括，可信度略低于原话，给 0.8 的折算
        weight: Number((baseWeightOf(chat, ownerQq) * 0.8).toFixed(3)),
        valence: 0,
        hits: 0,
        lastHitAt: '',
        src: { file: source, line: lines[0] ?? 0, speaker: '', chat,...(block.sourceRevision?{contentRevision:block.sourceRevision}:{}) },
        batch: 'l2b',
      });
    }
  }

  lastAudit = audit;
  if (mode !== 'off') writeAuditFile(dir, audit);
  return out;
}
