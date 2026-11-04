/**
 * 鱼脑 · 行为（behavior）
 *
 * 目标 ⑥「行为」——把散在 humanlike 四个 json 里的状态聚合成一句人话。
 *
 * 为什么不是重写一套：
 *   `cortico-world-humanlike` 已经有 1300 行在跑（`life.json` 的活动/心情/精力/生活事件、
 *   `affinity.json` 的交情分、`together.json` 的共同经历、`learn.json` 学到的东西），
 *   而它给她的只有一句「交情 100 分，满分」——数字和档位，没有「所以你现在该怎么说」。
 *   这里不重算任何状态，只做翻译：**状态 → 行为倾向**。
 *
 * 六条约定（见 README.md）：只用 node:*、纯函数与只读、自带 probe。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from '../memory/store.ts';
import { computeSelfNumbers, type SelfNumbers } from './selfstate.ts';
import { describeSelf } from './lifecontent.ts';

export interface LifeState {
  activity: string;
  mood: string;
  energy: number;
  events: string[];
  activityUntil: number;
  moodUntil: number;
  lastFavoredReachAt: number;
  lastFavoredReachAttemptAt: number;
}

export interface AffinityPerson {
  qq: string;
  score: number;
  msgs: number;
  lastAt: string;
  note: string;
}

export type Tone = 'lively' | 'calm' | 'tired' | 'down';

export interface BehaviorState {
  /** 精力 0~1（humanlike life.energy） */
  energy: number;
  /** 在做什么（原文） */
  activity: string;
  /** 心情（原文） */
  mood: string;
  /** 最近的生活小事（最多 3 条） */
  events: string[];
  /** 跟主人的交情分（0~100，缺数据时 null） */
  affinity: number | null;
  /** 由精力与心情推导的语气档 */
  tone: Tone;
  /** 距离上次主动找主人过了多少分钟（null = 没记录） */
  minutesSinceReach: number | null;
}

export interface BehaviorOpts {
  ownerQq?: string;
  /** humanlike 数据目录；不传则从 memoryDir 往上自动探测 */
  humanlikeDir?: string;
  now?: number;
  /**
   * 状态来源（2026-10-29 路线 A）：
   *   'auto'      —— 鱼脑**自己算**（`selfstate.ts` + `lifecontent.ts`），不再依赖人味
   *   'humanlike' —— 读人味的 json（旧路径，留着做并行对比/回滚）
   * 默认 'auto'：主人要的是自主独立，人味卸掉之后 ⑥ 不能静默降级。
   */
  mode?: 'auto' | 'humanlike';
}

const DEFAULT_OWNER = ''; // 由配置 memory.ownerQq / brain.purpose.ownerQq 提供，不在代码里写死

/**
 * 从 memoryDir 反推出 humanlike 数据目录。
 *
 * 层数不固定（`memory` 目录可能在 workspace 下、也可能被指到别处），
 * 所以往上试三层，认 `life.json` 存在的那一层。
 */
export function resolveHumanlikeDir(memoryDir: string): string {
  const candidates = [
    join(memoryDir, '..', '..', 'data', 'humanlike'),
    join(memoryDir, '..', '..', '..', 'data', 'humanlike'),
    join(memoryDir, '..', '..', '..', '..', 'data', 'humanlike'),
    '',
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'life.json')) || existsSync(join(c, 'affinity.json'))) return c;
  }
  return candidates[1];
}

/** 心情词 → 是否偏负面。只认明确负面词，不猜。 */
const NEGATIVE_MOOD = ['焦虑', '烦', '累', '疲惫', '难过', '低落', '委屈', '不爽', '生气', '闷', 'down', '丧'];
const POSITIVE_MOOD = ['开心', '高兴', '轻松', '满足', '兴奋', '期待', '愉快', '舒服', '好'];

function readJson<T>(p: string): T | null {
  try {
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return null;
  }
}

function hasAny(text: string, words: string[]): boolean {
  const s = String(text || '');
  return words.some((w) => s.includes(w));
}

/**
 * 由精力 + 心情推语气档。
 *
 * 顺序很重要：**先看负面心情再看精力** —— 累但心情好（刷手机刷到半夜）跟
 * 累又焦虑是两回事，后者的行为提示要收得多。
 */
export function toneOf(energy: number, mood: string): Tone {
  const neg = hasAny(mood, NEGATIVE_MOOD);
  const pos = hasAny(mood, POSITIVE_MOOD);
  if (neg && energy < 0.5) return 'down';
  if (energy < 0.3) return 'tired';
  if (neg) return 'down';
  if (energy >= 0.7 && !neg) return pos || energy >= 0.85 ? 'lively' : 'calm';
  return 'calm';
}

/** 读 humanlike 的生活状态。文件缺失一律给安全默认值，不抛。 */
export function readLife(humanlikeDir: string): LifeState | null {
  const raw = readJson<any>(join(humanlikeDir, 'life.json'));
  if (!raw) return null;
  const events = Array.isArray(raw.events)
    ? raw.events.slice(-3).map((e: any) => String(e?.text || '')).filter(Boolean)
    : [];
  return {
    activity: String(raw.activity || ''),
    mood: String(raw.mood || ''),
    energy: Number.isFinite(raw.energy) ? Math.max(0, Math.min(1, Number(raw.energy))) : 0.7,
    events,
    activityUntil: Number(raw.activityUntil || 0),
    moodUntil: Number(raw.moodUntil || 0),
    lastFavoredReachAt: Number(raw.lastFavoredReachAt || 0),
    lastFavoredReachAttemptAt: Number(raw.lastFavoredReachAttemptAt || 0),
  };
}

/** 读交情分（只取主人那一条）。 */
export function readAffinity(humanlikeDir: string, ownerQq: string): AffinityPerson | null {
  const raw = readJson<any>(join(humanlikeDir, 'affinity.json'));
  const people = raw?.people;
  if (!people || typeof people !== 'object') return null;
  const rec = people[ownerQq];
  if (!rec) return null;
  return {
    qq: ownerQq,
    score: Number.isFinite(rec.score) ? Number(rec.score) : 0,
    msgs: Number(rec.msgs || 0),
    lastAt: String(rec.lastAt || ''),
    note: String(rec.note || ''),
  };
}

/** 自算路径：不读人味的任何文件，只用鱼脑自己的记忆 + 事件时间。
 *  @returns state 给 `renderBehavior()`；numbers 给面板/状态灯/⑧ 用（别浪费，别再算一遍） */
export function readBehaviorAuto(
  entries: Entry[],
  opts: { now?: number; ownerQq?: string; bucket?: number; moodValence?: number } = {}
): { state: BehaviorState; numbers: SelfNumbers } {
  const now = opts.now ?? Date.now();
  const numbers = computeSelfNumbers(entries, {
    now,
    ownerQq: opts.ownerQq ?? DEFAULT_OWNER,
    // 情绪状态机（memory/emotion.ts）给的值；不给就退回"从记忆 valence 算"
    moodValence: opts.moodValence,
  });
  const words = describeSelf(numbers, { bucket: opts.bucket });
  const owner = numbers.affinity.find((a) => a.key === 'p' + (opts.ownerQq ?? DEFAULT_OWNER)) ?? numbers.affinity[0];
  // 交情分换算成 0~100（renderBehavior 按这个口径显示）
  const affinity = owner ? Math.round(owner.score * 100) : null;
  const tone: Tone = toneOf(numbers.energy, words.mood);
  return {
    state: {
      energy: numbers.energy,
      activity: words.activity,
      mood: words.mood,
      events: words.events,
      affinity,
      tone,
      // 自算路径下"上次主动找主人"没有单独记录 → 用「距主人上次说话」代替，语义写清在渲染里
      minutesSinceReach: Number.isFinite(numbers.ownerGapMin) ? Math.round(numbers.ownerGapMin) : null,
    },
    numbers,
  };
}

/** 组装行为状态。任何一块缺失都不影响其它块。 */
export function readBehavior(memoryDir: string, opts: BehaviorOpts = {}): BehaviorState {
  const now = opts.now ?? Date.now();
  const ownerQq = opts.ownerQq ?? DEFAULT_OWNER;
  const dir = opts.humanlikeDir || resolveHumanlikeDir(memoryDir);
  const life = readLife(dir);
  const aff = readAffinity(dir, ownerQq);

  const energy = life?.energy ?? 0.7;
  const mood = life?.mood ?? '';
  const lastReach = life?.lastFavoredReachAt || 0;
  return {
    energy,
    activity: life?.activity ?? '',
    mood,
    events: life?.events ?? [],
    affinity: aff ? aff.score : null,
    tone: toneOf(energy, mood),
    minutesSinceReach: lastReach > 0 ? Math.max(0, Math.round((now - lastReach) / 60000)) : null,
  };
}

const TONE_HINT: Record<Tone, string> = {
  lively: '精神不错，可以主动多说两句，也可以自己起个话题。',
  calm: '状态平常，正常接话就行。',
  tired: '现在有点累，别写长篇、别硬撑着演精神。',
  down: '心情不太好，可以先说说自己的感受，别急着讲道理、别安慰人。',
};

/**
 * 渲染成给她的提示块。
 *
 * 只喂事实（在做什么、心情、精力、多久没联系、交情几分），
 * **不替她下结论该怎么做** —— 具体怎么说交还语言模型，这一条抄自
 * 《小助手记忆技术概念》v4.0 的「状态去结论化」。
 * 唯一的例外是 `TONE_HINT`：那是行为倾向，不是话术。
 *
 * ⚠️ 2026-10-29 补：数字要**分档**，不然每过一分钟「精力 27%→27%→28%」「距上次说话 250→251」
 * 都会变一次，system 前缀缓存每分钟失效一次（按前缀算钱的地方这是纯亏）。
 * 所以精力取 10% 档、时间距离取粗档 —— 信息量没丢多少，但一个时段内是稳定的。
 */
function energyBand(energy: number): string {
  const pct = Math.round(energy * 10) * 10;
  return `${clampPct(pct)}%`;
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, n));
}

/** 时间距离粗档：半小时内 / 两小时内 / 几小时内 / 半天内 / 一天以上。 */
export function coarseGap(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return '';
  if (minutes < 30) return '半小时内';
  if (minutes < 120) return '两小时内';
  if (minutes < 360) return '几小时内';
  if (minutes < 720) return '半天内';
  return '一天以上';
}

export function renderBehavior(s: BehaviorState, opts: { maxChars?: number } = {}): string {
  const lines: string[] = [];
  if (s.activity) lines.push(`你现在：${s.activity}`);
  if (s.mood) lines.push(`心情：${s.mood}（精力 ${energyBand(s.energy)}）`);
  else lines.push(`精力：${energyBand(s.energy)}`);
  if (s.events.length) lines.push(`最近的小事：${s.events.join('；')}`);
  if (s.affinity !== null) {
    // 交情分也分档（每 10 分一档），同样是缓存考虑
    const affinityBand = Math.round(s.affinity / 10) * 10;
    const gap = coarseGap(s.minutesSinceReach);
    lines.push(`跟主人的交情：${affinityBand} 分${gap ? `，距上次说话 ${gap}` : ''}`);
  }
  lines.push(TONE_HINT[s.tone]);
  // 2026-10-29 补：以前没有上限，状态可以无限长地进 system 前缀。
  // 现在按字数硬截（默认 400 字 ≈ 250 token），超了在末尾标一行，**不静默截断**。
  const maxChars = Math.max(80, opts.maxChars ?? 400);
  const joined = lines.join('\n');
  if (joined.length <= maxChars) return joined;
  const kept: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > maxChars) break;
    kept.push(l);
    used += l.length + 1;
  }
  const dropped = lines.length - kept.length;
  kept.push(`（还有 ${dropped} 行状态因长度上限没放进提示）`);
  return kept.join('\n');
}

/** 自检：不依赖磁盘也能跑的那几条。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const push = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, detail });

  push('toneOf 累且负面 → down', toneOf(0.2, '有点焦虑') === 'down');
  push('toneOf 精力低心情好 → tired', toneOf(0.2, '还不错') === 'tired');
  push('toneOf 精力高心情好 → lively', toneOf(0.9, '开心') === 'lively');
  push('toneOf 精力中 → calm', toneOf(0.6, '还行') === 'calm');
  push('toneOf 负面但精力够 → down', toneOf(0.8, '有点烦') === 'down');

  const fake: BehaviorState = {
    energy: 0.89,
    activity: '半夜刷手机',
    mood: '有点焦虑',
    events: ['出去找路边的水坑，鞋湿了'],
    affinity: 100,
    tone: 'down',
    minutesSinceReach: 42,
  };
  const txt = renderBehavior(fake);
  push('renderBehavior 含活动', txt.includes('半夜刷手机'));
  push('renderBehavior 含交情', txt.includes('100 分'));
  push('renderBehavior 含提示', txt.includes('心情不太好'));

  const empty = renderBehavior({ energy: 0.5, activity: '', mood: '', events: [], affinity: null, tone: 'calm', minutesSinceReach: null });
  push('空状态也能渲染', empty.length > 0 && !empty.includes('undefined'));

  // 2026-10-29 新增：自算路径（不读人味）必须能独立产出状态，且渲染带长度上限
  const mk = (id: string, text: string, t: string, chat: string, speaker: string): Entry =>
    ({ id, text, t, region: 'chat', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'x', line: 1, speaker, chat } }) as Entry;
  const auto = readBehaviorAuto(
    [
      mk('a', '在聊博德之门', '2026-10-29T11:50:00+08:00', 'private:1000000000', '主人'),
      mk('b', '你今晚是怎么了', '2026-10-29T11:55:00+08:00', 'private:1000000000', '小助手'),
    ],
    { now: Date.parse('2026-10-29T12:00:00+08:00'), ownerQq: '1000000000', bucket: 42 }
  );
  push('auto 给出非空活动/心情', !!auto.state.activity && !!auto.state.mood);
  push('auto 认得出主人', auto.state.affinity !== null && auto.state.affinity > 0);
  push('auto 不带 humanlike 数据', !auto.state.activity.includes('humanlike'));
  const autoTxt = renderBehavior(auto.state);
  push('auto 渲染可读', autoTxt.includes('你现在：') && autoTxt.includes('跟主人的交情'));
  const long = renderBehavior(auto.state, { maxChars: 60 });
  push('渲染有长度上限且会说清楚', long.length <= 120 && (long.includes('长度上限') || long.length <= 60));

  return { ok: checks.every((c) => c.pass), checks };
}
