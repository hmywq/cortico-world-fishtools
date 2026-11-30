/**
 * coldrecall.ts —— 「往回指才翻冷库」（2026-10-30，C 方案）
 *
 * 背景：`splitdb.ts` 把两周前的条目按 **会话 × 月份** 搬进冷库（`memory/cold/<会话>/<YYYY-MM>.jsonl.gz`）。
 * 搬走以后默认**查不到** —— 这就是"分库了但记忆断了"的风险。这一层补的是**受控的回捞**：
 * 只有"话里带往回指的钩子"时才去翻冷库，闲聊一律不翻（省解压、省噪声）。
 *
 * 三段：
 *   1. `needsColdLookup()` —— 纯函数闸（四类触发 + 六条豁免），返回 {need, reason} 供打日志
 *   2. `coldRecall()`      —— 过了闸才读：按 会话键 + 月份 + 锚点 只读需要的分片
 *   3. 结果整形            —— 冷库命中 **×0.6**、**最多 3 条**、必须带 `src.file:line`；
 *                            跨场子**只给索引不给正文**（正文只在同一个场子里给）
 *
 * 设计取自 `study-memory.md` 的判据草稿；六条豁免都是防"把老掉牙的琐事拽回来"。
 * 零依赖（只读 fs + splitdb/chatalias）。
 */
import { join } from 'node:path';
import type { ChatAlias } from './chatalias.ts';
import { withFileSetBarrier } from './file-set.ts';
import { crossAllowed } from './gate.ts';
import { scopeKeyOf } from './privacy.ts';
import { loadCold } from './splitdb.ts';
import { loadEntries, uniqueRecallEntries } from './store.ts';
import type { Entry } from './store.ts';

const DAY = 86_400_000;
const MIN = 60_000;

/** ① 时间回指 */
const TRIG_TIME = /(上次|上回|上一回|之前|以前|早先|那会儿|那时候|当时|当年|老早|前段时间|前阵子|前几天|好久以前|之前那次)/;
/** ② 记忆回指 */
const TRIG_MEMORY = /(还记得|记不记得|是不是说过|我说过|你说过|我跟你讲过|你答应过|提过|聊过|说过|问过)/;
/** ③ 具体时间锚：X 月 X 日/号 */
const TRIG_DATE_CN = /(\d{1,2})\s*月\s*(\d{1,2})\s*[号日]/;
/** ③ 相对日（**不含"今天"** —— 今天属于"当场"，热库就够） */
const TRIG_RELDAY = /(昨天|昨儿|昨晚|前天)/;
/** ④ 锚点词由调用方传（`记忆钩子目录` 里的别名）；这里是"泛指"形态 */
const TRIG_VAGUE = /(那个东西|那个事|那个事|那件事|之前那个|上次那个)/;

/** 豁免 1：当场词（问"刚才/现在/今天"就是当下，热库就够） */
const EXEMPT_NOW = /(刚才|刚刚|现在|这会儿|马上|立刻|今天|今儿)/;
/** 豁免 2：引用块里的回指不算（`「引用 某某：…上次…」` 是别人的话） */
const QUOTE_SEG = /「引用[^」]*」|\[引用[^\]]*\]/g;
/** 豁免 3：@ 别人的话（不是在问她） */
const AT_OTHER = /^\s*@\d{5,}/;
/** 2026-11-30（P1 提速）：过滤混入钩子目录的高频虚词/疑问词，避免闲聊误触发翻冷库拖爆 1600ms 预算 */
const ANCHOR_STOPWORDS = new Set([
  '是什么', '为什么', '怎么样', '怎么办', '怎么回事', '可以吗', '有没有', '是不是', '对不对', '好不好',
  '什么', '怎么', '如何', '一下', '这个', '那个', '这些', '那些', '这样', '那样', '没有', '可以',
  '不能', '不要', '应该', '觉得', '知道', '看看', '帮我', '请问', '意思', '问题', '情况', '地方',
]);

export type NeedColdOpts = {
  now?: number;
  /** 这条 query 是不是对她的（`atOther=true` 直接豁免） */
  atOther?: boolean;
  /** 热库强命中的条数（默认按 hotHits 里 score ≥ strongScore 的数） */
  strongHits?: number;
  strongScore?: number;
  /** 上一轮翻冷库的时间（做 10 分钟节流） */
  lastColdAt?: number;
  /** 锚点词表（`记忆钩子目录` 的别名/编号）；命中就算 ④ */
  anchors?: readonly string[];
  /** 节流窗口（默认 10 分钟；0 = 不节流） */
  throttleMs?: number;
};

export type NeedColdResult = { need: boolean; reason: string; triggers: string[] };

/**
 * 这条 query 要不要翻冷库。**纯函数**，不打日志、不读盘。
 * @param text 用户/她的话（或 fetch 到的问句）
 * @param hotHits 热库已经召回到的命中（用来判"强命中就收手"）
 */
export function needsColdLookup(text: string, hotHits: ReadonlyArray<{ score?: number; final?: number; text?: string }> = [], opts: NeedColdOpts = {}): NeedColdResult {
  const raw = String(text ?? '').trim();
  if (!raw) return { need: false, reason: '空 query', triggers: [] };

  // 先把「引用」段剥掉（豁免 2）
  const t = raw.replace(QUOTE_SEG, ' ').trim();
  const triggers: string[] = [];

  // ③ 具体时间锚 / 相对日
  const dateHit = TRIG_DATE_CN.exec(t);
  const relHit = TRIG_RELDAY.exec(t);
  // ① ② ④
  const timeHit = TRIG_TIME.exec(t);
  const memHit = TRIG_MEMORY.exec(t);
  const anchorHits = (opts.anchors ?? [])
    .map((a) => String(a).trim())
    .filter((a) => a.length >= 2 && !ANCHOR_STOPWORDS.has(a) && t.includes(a))
    .slice(0, 3);
  if (dateHit) triggers.push(`时间锚 ${dateHit[1]}月${dateHit[2]}日`);
  if (relHit) triggers.push(`相对日 ${relHit[1]}`);
  if (timeHit) triggers.push(`时间回指 ${timeHit[1]}`);
  if (memHit) triggers.push(`记忆回指 ${memHit[1]}`);
  if (anchorHits.length) triggers.push(`锚点 ${anchorHits.join('/')}`);

  if (!triggers.length) return { need: false, reason: '没有往回指的词（闲聊不翻冷库）', triggers };

  // 豁免 1：当场词（且没有明确日期/锚点）
  if (!dateHit && !anchorHits.length && EXEMPT_NOW.test(t) && !timeHit) {
    return { need: false, reason: `当场词（${(EXEMPT_NOW.exec(t) || [])[0]}）→ 热库就够`, triggers };
  }
  // 豁免 3：在 @ 别人 / 明确不是在问她
  if (opts.atOther || AT_OTHER.test(raw)) return { need: false, reason: '@ 别人的话，不是在问她', triggers };

  // 豁免 4：纯泛指（无锚点、无具体日期、只有"那个东西/之前那个"）
  // 只对**短指代**生效（「之前那个东西」6 字）。带具体诉求的长句（「上次说的那个事呢」）不算泛指。
  if (!anchorHits.length && !dateHit && !relHit && TRIG_VAGUE.test(t) && [...t].length <= 8) {
    return { need: false, reason: '无锚点泛指（「之前那个」）→ 只搜热库', triggers };
  }

  // 豁免 5：热库已有 ≥3 条强命中 → 收手
  const strongScore = opts.strongScore ?? 0.35;
  const strong = opts.strongHits ?? hotHits.filter((h) => Number(h.final ?? h.score ?? 0) >= strongScore).length;
  if (strong >= 3) return { need: false, reason: `热库已有 ${strong} 条强命中 → 不再翻冷库`, triggers };

  // 豁免 6：同会话 10 分钟节流
  const now = opts.now ?? Date.now();
  const throttle = opts.throttleMs ?? 10 * MIN;
  if (throttle > 0 && opts.lastColdAt && now - opts.lastColdAt < throttle) {
    return { need: false, reason: `同会话 ${Math.round((now - opts.lastColdAt) / MIN)} 分钟内已翻过 → 节流`, triggers };
  }

  return { need: true, reason: `要翻冷库：${triggers.join('、')}`, triggers };
}

/** 冷库命中的对外形状：同场子给正文，跨场子只给索引。 */
export type ColdItem = {
  id: string;
  t: string;
  chat: string;
  /** 同场子才有正文；跨场子为 undefined（只给索引，不给原文） */
  text?: string;
  /** 冷库降权后的分数（已 ×0.6） */
  score: number;
  crossChat: boolean;
  /** 必须能回溯 */
  src: { file: string; line: number };
};

/** 冷库命中统一降权系数与条数上限（2026-10-30 定） */
export const COLD_WEIGHT = 0.6;
export const COLD_MAX = 3;
/** 最近几个月（时间锚给不出具体月份时用它兜） */
const DEFAULT_MONTHS_BACK = 3;

function monthOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** 从 query 里推"要看哪几个月"；给不出就用最近 3 个月。 */
export function coldMonths(text: string, nowMs = Date.now()): string[] {
  const t = String(text ?? '');
  const out: string[] = [];
  const now = new Date(nowMs);
  for (const m of t.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*[号日]/g)) {
    const mo = Number(m[1]);
    if (mo >= 1 && mo <= 12) out.push(`${now.getFullYear()}-${String(mo).padStart(2, '0')}`);
  }
  if (/昨天|昨儿|昨晚/.test(t)) out.push(monthOf(nowMs - DAY));
  if (/前天/.test(t)) out.push(monthOf(nowMs - 2 * DAY));
  if (!out.length) for (let i = 0; i < DEFAULT_MONTHS_BACK; i++) out.push(monthOf(nowMs - i * 30 * DAY));
  return [...new Set(out)];
}

export type ColdRecallArgs = {
  text: string;
  hotHits?: ReadonlyArray<{ score?: number; final?: number; text?: string }>;
  memDir: string;
  /** 当前场子（用来判"同场子给正文 / 跨场子只给索引"） */
  chat?: string;
  ownerQq?: string;
  alias?: ChatAlias;
  anchors?: readonly string[];
  now?: number;
  lastColdAt?: number;
  need?: NeedColdOpts;
};

export type ColdRecallResult = {
  need: boolean;
  reason: string;
  /** 实际读了几片（闸没过就是 0 —— 验收里"闲聊 0 次读"看这个） */
  shardsRead: number;
  items: ColdItem[];
};

/**
 * 过了闸才翻冷库。**只读**、冷库为空/缺片一律安静返回空。
 * 结果整形：×0.6、最多 3 条、必带 src.file:line、跨场子不给正文。
 */
export function coldRecall(args: ColdRecallArgs): ColdRecallResult {
  const now = args.now ?? Date.now();
  const gate = needsColdLookup(args.text, args.hotHits ?? [], { anchors: args.anchors, now, ...(args.need ?? {}) });
  if (!gate.need) return { need: false, reason: gate.reason, shardsRead: 0, items: [] };

  const anchors = (args.anchors ?? []).filter((a) => String(a).trim().length >= 2 && String(args.text).includes(String(a).trim()));
  const months = coldMonths(args.text, now);
  const wantChat = scopeKeyOf(args.chat ?? '', args.alias);

  // 同场子先捞（给正文）
  let same: Entry[] = [];
  let cross: Entry[] = [];
  let shardsRead = 0;
  try {
    withFileSetBarrier(args.memDir, () => {
      const currentIds = new Set(loadEntries(join(args.memDir, 'entries.jsonl')).map(entry => entry.id));
      const rows = anchors.length
        ? loadCold(args.memDir, { allChats: true, months })
        : wantChat ? loadCold(args.memDir, { chat: args.chat, months, alias: args.alias }) : [];
      for (const entry of uniqueRecallEntries(rows)) {
        if (currentIds.has(entry.id) || (anchors.length && !anchors.some(anchor => entry.text.includes(anchor)))) continue;
        const sourceChat = String(entry.src?.chat ?? '');
        const sourceKey = scopeKeyOf(sourceChat, args.alias);
        if (sourceKey && sourceKey === wantChat) same.push(entry);
        else if (sourceKey && anchors.length
          && (args.ownerQq === undefined || crossAllowed(sourceChat, args.chat ?? '', args.ownerQq, args.alias))) cross.push(entry);
      }
    });
    shardsRead = Number(same.length > 0) + Number(cross.length > 0);
  } catch {
    return { need: true, reason: `${gate.reason}（读冷库失败，安静返回空）`, shardsRead: 0, items: [] };
  }

  const scoreOf = (e: Entry): number => {
    const t = String(e.text || '');
    let s = 0;
    for (const a of anchors) if (t.includes(a)) s += 0.5;
    if (!s) s = 0.3; // 同场子按月捞到的，给个基础分
    return Number((s * COLD_WEIGHT).toFixed(3));
  };
  const toItem = (e: Entry, crossChat: boolean): ColdItem => ({
    id: String(e.id),
    t: String(e.t || ''),
    chat: String(e.src?.chat || ''),
    ...(crossChat ? {} : { text: String(e.text || '') }),
    score: scoreOf(e),
    crossChat,
    src: { file: String(e.src?.file || ''), line: Number(e.src?.line || 0) },
  });

  const items = [...same.map((e) => toItem(e, false)), ...cross.map((e) => toItem(e, true))]
    .sort((a, b) => b.score - a.score || (a.t < b.t ? 1 : -1))
    .slice(0, COLD_MAX);

  return { need: true, reason: gate.reason, shardsRead, items };
}

/** 自检（不读盘）：四类触发 + 六条豁免。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const push = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, detail });
  const A = { anchors: ['会吼的剑', '石头缝'] };
  push('① 时间回指触发', needsColdLookup('上次说的那个事后来怎么样了', [], A).need);
  push('② 记忆回指触发', needsColdLookup('你还记得我跟你说的吗', [], A).need);
  push('③ 具体日期触发', needsColdLookup('10 月 27 号那天怎么了', [], A).need);
  push('④ 锚点词触发', needsColdLookup('会吼的剑还在吗', [], A).need);
  push('豁免1 当场词不翻', !needsColdLookup('刚才说的那句', [], A).need);
  push('豁免2 引用里的不算', !needsColdLookup('「引用 某人：上次那个事」', [], A).need);
  push('豁免3 @别人不翻', !needsColdLookup('@123456 你上次说的', [], { ...A, atOther: true }).need);
  push('豁免4 无锚点泛指不翻', !needsColdLookup('之前那个东西', [], A).need);
  push('豁免5 热库强命中就收手', !needsColdLookup('上次那个会吼的剑到底在哪儿', [{ final: 0.9 }, { final: 0.8 }, { final: 0.7 }], A).need);
  push('豁免6 十分钟节流', !needsColdLookup('上次那个会吼的剑到底在哪儿', [], { ...A, now: 1000_000, lastColdAt: 1000_000 - 5 * 60_000 }).need);
  push('闲聊不翻', !needsColdLookup('今天吃什么', [], A).need);
  return { ok: checks.every((c) => c.pass), checks };
}
