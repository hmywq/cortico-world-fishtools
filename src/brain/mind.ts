/**
 * mind.ts —— 「惦记」：想说但还没说的话（2026-10-29 小助手6号，替代人味 `mind` 模块）
 *
 * 是什么：从记忆里挑出**值得记挂**的东西排成队列，到点再吐出来当"想起来找你说话"的由头。
 * 不是什么：不是"把聊天记录搬一遍"。真实库 1456 条记忆，harvest 出来必须是精挑的几条。
 *
 * 判据（四条，宁可漏也不滥）：
 *   ① 承诺/约定：主人说过"回头/晚点/明天…给你/帮你/弄/发"，但之后没落实的
 *   ② 悬而未决的问题：主人问过一句，之后同一个会话里没有应答痕迹
 *   ③ 明确的待办：出现「记得 / 别忘了 / 提醒我 / 待办」
 *   ④ 情绪事件的后续：负面情绪事件之后 24h 内没再提过（怕他其实还在难受）
 *
 * 自我节流（dueMind）：每天最多 N 条、两条至少隔 M 分钟、安静时段不吐 ——
 * 主人的红线是"别没事找事"，所以默认值给得很紧（每天 1 条、隔 4 小时）。
 *
 * 纯 ESM TypeScript、零依赖；状态由调用方落盘，本文件不写盘。
 */
import type { Entry } from '../memory/store.ts';

export type MindItem = {
  id: string;
  /** 到时候准备说的话（不是原句照搬，是"要提的事"） */
  text: string;
  /** 关于谁/哪个会话 */
  about: string;
  createdAt: string;
  /** 最早什么时候可以提（ISO）；没定就没有 */
  dueAt?: string;
  /** 为什么值得记（写清楚，方便事后核对 harvest 判得对不对） */
  reason: string;
  /** 去重用：**原始记忆文本**的归一形式（不是 text 字段）。缺了的老数据按 text 兜底。 */
  srcKey?: string;
};

export type MindState = {
  items: MindItem[];
  lastEmitAt?: string;
  /** 当天已吐条数（跨天要重置） */
  emittedDay?: string;
  emittedCount?: number;
};

export const EMPTY_MIND: MindState = { items: [] };

const HOUR = 3600 * 1000;

/** 承诺 / 约定：主语是主人，动词后跟"给你/帮你/弄/发/看"这类兑现动作。 */
const PROMISE_RE = /(回头|晚点|等下|明天|后天|下周|周末|待会|一会儿)[^。！？\n]{0,12}(给你|帮你|弄|做|发|看|找|问|带|改|写|回)/;
/** 明确待办。
 *  ⚠️ 实测补：只写 `记得` 会把「我记得B站有很多bd的文章图片」这种**回忆陈述**当成待办，
 *  所以要求「记得」后面跟一个明确的动词/对象。 */
const TODO_RE = /(别忘了|提醒我|待办|要做|得去|必须|记得(要|去|给|把|别|带|买|交|发|问|看))/;
/** 负面情绪词（判据④用；只认明确的，不猜） */
const NEG_RE = /(烦|累死|崩了|难受|焦虑|委屈|不想干|顶不住|撑不住|失眠|睡不着)/;

/**
 * 噪声闸（2026-10-29 实测补三轮）：真实库里混着这些"不是主人要办的事"的东西 ——
 * 系统提示、桌宠状态播报、她的动作记录、被她自己引用的回声、人物卡条目。
 * 不排掉就会当成承诺（第一次 harvest 一口气挑出 37 条全是噪声）。
 * **mind 与 together 共用这一份**，别各写各的。
 */
const NOISE_RES: readonly RegExp[] = [
  /关掉了提问/,
  /没有作答/,
  /主人把[你她我]/,
  /拎起来/,
  /^通知[:：]/,
  /^【.*】/,                       // 事件前缀播报
  /^\s*\[/,                        // 方括号开头的元信息
  /(截图|画面|缩略图|面板|按钮)/,
  /^(好的?|嗯|哦|行|收到)$/,
  /^[「\[【]?\s*(引用|回复)/,       // 「引用 小助手：…」这种回声
  /\[reply\]/,
  /QQ[:：]\s*\d{5,}/,               // 人物卡里带的号
  /自称[^。]{0,10}(身份|昵称)/,      // 人物卡：自称「怀民哥」，有技术向身份…
  /常以[^。]{0,12}(昵称|指称)/,
  /(常喊|爱用|说话跳脱)/,
];

/** 这一行是不是不该进"惦记/共同经历"的噪声。 */
export function isNoisyLine(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return true;
  if (s.length > 60) return true;         // 语音转写长文
  if (/https?:\/\//.test(s)) return true; // 链接
  return NOISE_RES.some((re) => re.test(s));
}

function localDay(t: number): string {
  const d = new Date(t);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 会话键：私聊/桌宠有号，群聊用 chat 本身。 */
export function chatKeyOf(e: Entry): string {
  const c = String(e.src?.chat || '');
  if (c === 'pet' || c === 'desktop-pet' || c === '桌宠') return 'pet';
  return c || '?';
}

/** 她自己的说话人写法（库里有几种）。实测踩坑：私聊里**两边的话都存在**，
 *  如果把私聊里出现过的名字全当"主人的名字"，那她自己的名字也会被加进去，
 *  于是群聊里她说的话会被当成主人说的 → 共同经历出现镜像重复。所以这里要排除。 */
export const HER_NAMES = new Set(['小助手', '小助手', '小助手', '我']);

/**
 * 主人说的话吗？（私聊要看说话人；桌宠要看说话人；群里靠名字。）
 *
 * ⚠️ 2026-10-29 实测踩坑：原来桌宠会话**一律**当成主人说的，结果把语音转写的长文、
 * 系统提示、甚至她自己说的话全当成了「主人的承诺」，harvest 一口气挑出 37 条噪声。
 * 现在一律看说话人，并且先排掉她自己的名字。
 */
export function isOwnerLine(e: Entry, ownerQq: string, ownerNames: Set<string>): boolean {
  const c = String(e.src?.chat || '');
  const sp = String(e.src?.speaker || '').trim();
  if (HER_NAMES.has(sp)) return false;
  if (/^private[:_.]/.test(c)) {
    const qq = /(\d{5,})/.exec(c)?.[1];
    if (qq !== ownerQq) return false;
    // 私聊里她自己说的话不算主人说的
    return true;
  }
  if (c === 'pet' || c === 'desktop-pet' || c === '桌宠') return ownerNames.has(sp) || sp === '主人';
  return ownerNames.has(sp) || sp === '主人';
}

/** 收集"主人的名字"：从私聊里出现过的 speaker 名字 + 显式的「主人」。 */
export function ownerNamesOf(entries: Entry[], ownerQq: string): Set<string> {
  const names = new Set<string>(['主人']);
  for (const e of entries) {
    const c = String(e.src?.chat || '');
    const m = /^private[:_.](\d{5,})$/.exec(c);
    if (m && m[1] === ownerQq) {
      const sp = String(e.src?.speaker || '').trim();
      if (sp && !HER_NAMES.has(sp)) names.add(sp);
    }
  }
  return names;
}

/**
 * 扫一遍记忆，把值得记挂的排进队列。
 * 同一件事只留一条（按归一文本去重）；队列上限 60 条，超出丢最老的。
 */
export function harvestMind(input: { entries: Entry[]; state: MindState; now: number; ownerQq?: string; maxItems?: number }): { next: MindState; added: number; dropped: number } {
  const { entries, now } = input;
  const ownerQq = String(input.ownerQq || '');
  const maxItems = Math.max(10, input.maxItems ?? 60);
  const ownerNames = ownerNamesOf(entries, ownerQq);

  // 按会话分桶、按时间排序，方便判"之后有没有应答"
  const byChat = new Map<string, Entry[]>();
  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    const k = chatKeyOf(e);
    if (!byChat.has(k)) byChat.set(k, []);
    byChat.get(k)!.push(e);
  }
  for (const arr of byChat.values()) arr.sort((a, b) => (Date.parse(a.t) || 0) - (Date.parse(b.t) || 0));

  const seen = new Set(input.state.items.map((i) => i.srcKey || norm(i.text)));
  const addedItems: MindItem[] = [];

  for (const [chat, arr] of byChat) {
    for (let i = 0; i < arr.length; i++) {
      const e = arr[i];
      const t = Date.parse(e.t) || 0;
      if (!t || now - t > 14 * 24 * HOUR) continue; // 两周以前的不再记挂
      if (!isOwnerLine(e, ownerQq, ownerNames)) continue;
      // 定规矩：**惦记只从 QQ 会话里挑**（私聊/群聊）。桌宠通道里基本都是系统播报、
      // 语音转写和动作记录，实测挑出来全是噪声，且那里的 speaker 常常写着「主人」但并不是他在说话。
      if (chat === 'pet') continue;
      const text0 = String(e.text || '').trim();
      // 归档格式里带的 @提及 / 引用头不是内容，先剥掉再判（实测：不清掉会污染判据与展示）
      const text = text0
        .replace(/^\[reply\]/i, '')
        .replace(/^@\d{5,}\s*/g, '')
        .replace(/^@我\s*/g, '')
        .replace(/#-?\d{5,}/g, ' ')
        .trim();
      if (isNoisyLine(text)) continue;

      let reason = '';
      if (PROMISE_RE.test(text)) reason = '主人说过要办的事';
      else if (TODO_RE.test(text)) reason = '明确的待办';
      else if (NEG_RE.test(text)) reason = '负面情绪事件（看后续）';
      else if (/[?？]$/.test(text) && text.length >= 6) {
        // 悬而未决：之后 30 分钟里同会话没有任何内容（别人答了就不记）
        const next = arr[i + 1];
        const gap = next ? (Date.parse(next.t) || 0) - t : Infinity;
        if (gap > 30 * 60 * 1000) reason = '问过但没下文';
      }
      if (!reason) continue;
      const key = norm(text);
      if (seen.has(key)) continue;
      seen.add(key);
      addedItems.push({
        id: `mind_${chat}_${String(e.id || i)}`,
        text: `之前你说的「${text.slice(0, 40)}」——后来怎么样了`,
        about: chat,
        createdAt: new Date(t).toISOString(),
        // 记挂的最小间隔：事情发生 2 小时后才允许提（别当场追问）
        dueAt: new Date(t + 2 * HOUR).toISOString(),
        reason,
        srcKey: key,
      });
    }
  }

  // 新的在前，保留最近 maxItems 条
  const merged = [...addedItems, ...input.state.items];
  const nextItems = merged
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, maxItems);
  const dropped = merged.length - nextItems.length;
  return { next: { ...input.state, items: nextItems }, added: addedItems.length, dropped };
}

function norm(s: string): string {
  return String(s || '').replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 40);
}

function clockMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 安静时段判定（跟 purpose.ts 一个口径：支持跨午夜）。 */
function inQuiet(now: number, start: string, end: string): boolean {
  const a = clockMinutes(start);
  const b = clockMinutes(end);
  if (a < 0 || b < 0 || a === b) return false;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

/**
 * 到点该吐哪些。节流三件套：当日上限、最小间隔、安静时段。
 * **默认很紧**（每天 1 条、隔 4 小时、安静时段 05:00–07:30）——主人的红线是别没事找事。
 */
export function dueMind(input: {
  state: MindState;
  now: number;
  opts?: { maxPerDay?: number; minGapMin?: number; quietStart?: string; quietEnd?: string };
}): { next: MindState; emit: MindItem[] } {
  const now = input.now;
  const maxPerDay = Math.max(0, input.opts?.maxPerDay ?? 1);
  const minGapMin = Math.max(0, input.opts?.minGapMin ?? 240);
  const quietStart = input.opts?.quietStart ?? '05:00';
  const quietEnd = input.opts?.quietEnd ?? '07:30';
  const day = localDay(now);
  const emittedToday = input.state.emittedDay === day ? input.state.emittedCount ?? 0 : 0;

  if (inQuiet(now, quietStart, quietEnd)) return { next: { ...input.state, emittedDay: day, emittedCount: emittedToday }, emit: [] };
  if (emittedToday >= maxPerDay) return { next: { ...input.state, emittedDay: day, emittedCount: emittedToday }, emit: [] };
  const last = input.state.lastEmitAt ? Date.parse(input.state.lastEmitAt) : 0;
  if (last && now - last < minGapMin * 60000) return { next: { ...input.state, emittedDay: day, emittedCount: emittedToday }, emit: [] };

  const due = input.state.items
    .filter((i) => !i.dueAt || Date.parse(i.dueAt) <= now)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (!due.length) return { next: { ...input.state, emittedDay: day, emittedCount: emittedToday }, emit: [] };

  const emit = due.slice(0, 1);
  const emitted = new Set(emit.map((i) => i.id));
  return {
    next: {
      items: input.state.items.filter((i) => !emitted.has(i.id)),
      lastEmitAt: new Date(now).toISOString(),
      emittedDay: day,
      emittedCount: emittedToday + emit.length,
    },
    emit,
  };
}

/** 状态读写给调用方用（本文件不做 IO，这里只提供纯函数）。 */
export function resetState(): MindState {
  return { ...EMPTY_MIND };
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const now = Date.parse('2026-10-29T12:00:00+08:00');
  // 测试用的中性假号（对外发布的源码里不留真实主人信息）
  const TEST_OWNER = '1000000000';
  const mk = (id: string, text: string, t: string, chat = `private:${TEST_OWNER}`, speaker = '主人'): Entry =>
    ({ id, text, t, region: 'chat', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'x', line: 1, speaker, chat } }) as Entry;

  const h1 = harvestMind({
    entries: [
      mk('a', '明天上午我给你把那个补丁发过去', '2026-10-29T10:00:00+08:00'),
      mk('b', '今天天气不错', '2026-10-29T10:05:00+08:00'),
    ],
    state: EMPTY_MIND,
    now,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '承诺能被 harvest', pass: h1.added === 1 && h1.next.items[0].reason === '主人说过要办的事', detail: JSON.stringify(h1.next.items[0]?.reason) });
  checks.push({ name: '闲聊不会被 harvest', pass: !h1.next.items.some((i) => i.text.includes('天气')) });

  const h2 = harvestMind({ entries: [mk('a', '明天上午我给你把那个补丁发过去', '2026-10-29T10:00:00+08:00')], state: h1.next, now, ownerQq: TEST_OWNER });
  checks.push({ name: '同一句二次 harvest 不重复', pass: h2.added === 0 });

  const h3 = harvestMind({ entries: [mk('c', '别忘了提醒我交电费', '2026-10-29T09:00:00+08:00')], state: EMPTY_MIND, now, ownerQq: TEST_OWNER });
  checks.push({ name: '待办能被 harvest', pass: h3.added === 1 && h3.next.items[0].reason === '明确的待办' });

  const q = harvestMind({
    entries: [mk('d', '那个镜华的事到底查不查？', '2026-10-29T09:00:00+08:00')],
    state: EMPTY_MIND,
    now,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '没下文的提问能被 harvest', pass: q.added === 1 });

  const answered = harvestMind({
    entries: [
      mk('e', '那个镜华的事到底查不查？', '2026-10-29T09:00:00+08:00'),
      mk('f', '我查了，是模组冲突', '2026-10-29T09:10:00+08:00', `private:${TEST_OWNER}`, '小助手'),
    ],
    state: EMPTY_MIND,
    now,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '答过了就不记挂', pass: answered.added === 0 });

  const st: MindState = { items: [{ id: 'x', text: 't', about: 'private:1000000000', createdAt: '2026-10-29T08:00:00+08:00', dueAt: '2026-10-29T10:00:00+08:00', reason: 'r' }] };
  const d1 = dueMind({ state: st, now });
  checks.push({ name: 'dueMind 能吐', pass: d1.emit.length === 1 });
  const d2 = dueMind({ state: { ...d1.next, emittedDay: '2026-10-29', emittedCount: 1 }, now: now + 5 * HOUR });
  checks.push({ name: '当日上限拦住第二条', pass: d2.emit.length === 0 });
  const d3 = dueMind({ state: st, now: Date.parse('2026-10-29T06:00:00+08:00') });
  checks.push({ name: '安静时段不吐', pass: d3.emit.length === 0 });
  const d4 = dueMind({ state: st, now: Date.parse('2026-10-29T09:00:00+08:00') });
  checks.push({ name: '未到 dueAt 不吐', pass: d4.emit.length === 0 });
  checks.push({ name: '没到间隔不吐', pass: dueMind({ state: { ...st, lastEmitAt: new Date(now - 60 * 60000).toISOString() }, now }).emit.length === 0 });
  checks.push({ name: '空队列不抛', pass: dueMind({ state: EMPTY_MIND, now }).emit.length === 0 });
  return { ok: checks.every((c) => c.pass), checks };
}