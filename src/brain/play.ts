/**
 * 鱼脑 ⑩：玩（play）——她自己找点事做，玩完可能想跟主人说
 *
 * 定位（`src/brain/README.md` 第 10 条「学习玩游戏」）：这是**对内**的行为，
 * 不是又一个「主动说话」通道。⑧ `reason.ts` 管「这一轮该不该接别人的话」，
 * ① `purpose.ts` 管「没人说话时要不要开口」，⑩ `play.ts` 只管**没人理的时候她自己干什么**：
 * 从已经学过的游戏知识（`humanlike/learn.json` 里 `kind:'game'` 的 notes）里挑一个自己玩一会儿，
 * 产出一条可以进记忆的素材，交给 `purpose.ts` 当「我有新东西想说」的原料。
 *
 * 为什么这么切（依据 `38-surfcore拆解_行为与主动.md` §5.4）：
 *   「她话太多」和「她没话说」同时成立 —— 密度是 SurfCore 的 50~100 倍，内容是零素材模板。
 *   所以 ⑩ 的产出**必须是素材**，不是 nudge 文案；文案永远由模型在 `purpose` 那一路生成。
 *
 * 硬红线（主人 2026-10-29 定，与 ⑧ 同一口径）：
 *   1. **深夜不玩**（`signals.quiet`）—— 她安静，别在主人睡前冒出来；
 *   2. **频率上限**（`cfg.dailyMax` + `cfg.minGapMs`）；
 *   3. **被冷落怎么退**：连续 `cfg.ignoredLimit` 次「玩完想分享但没人接」→ 直接停，
 *      并按 `backoffBaseMs * 2^(streak-limit)` 指数退避（封顶 24h），不是一直傻等。
 *
 * 约定：零外部依赖（只有 `import type` 摸一下 `purpose.ts` 的类型）、纯函数、状态外置、自带 `probe()`。
 * 本模块**不写盘、不读盘**；读 `learn.json` / `life.json` 由 `behavior.ts` 和 world 负责，
 * 这里只吃传进来的普通对象。
 */

import type { Material } from './purpose.ts';

// ── 类型 ─────────────────────────────────────────────────────

/** 不玩的原因（按判定顺序，取第一个命中的） */
export type PlayBlock =
  | 'disabled'
  | 'quiet'      // 深夜红线
  | 'busy'       // 主人正在跟她说话 / 她手上有别的事
  | 'tired'      // 精力不够
  | 'budget'     // 今天玩够了
  | 'too-soon'   // 距上次玩太近
  | 'ignored'    // 连续被冷落，停
  | 'no-topic';  // 没有可玩的题材（learn.json 里没 game）

/** `humanlike/learn.json` 里的一条笔记（只用得到 kind/key/meaning/usage） */
export interface GameNote {
  kind: string;
  key: string;
  meaning?: string;
  usage?: string;
  from?: string;
}

/** 她现在什么状态（`behavior.readLife()` 能直接喂进来） */
export interface PlayPortrait {
  /** 精力 0~1 */
  energy: number;
  /** 在做什么（原文，只用来判断「手上有事」） */
  activity?: string;
  /** 手头这件事做到什么时候（ms；0 = 没有） */
  activityUntil?: number;
  /** 心情（原文，只用来判断要不要少玩点） */
  mood?: string;
}

/** 外部世界的信号 */
export interface PlaySignals {
  /** 任何人最后一条消息距今多久（ms；0 = 不知道） */
  lastAnyMsgAgoMs?: number;
  /** 她自己最后一条消息距今（ms；0 = 不知道） */
  lastSelfMsgAgoMs?: number;
  /** 现在是不是安静时段（深夜红线，由 `purpose.inQuietHours` 算好传进来） */
  quiet?: boolean;
}

/** 持久化状态（由 world 落到自己的文件，例如 `memory/play-state.json`） */
export interface PlayState {
  /** 今天（本地日期 YYYY-MM-DD） */
  day: string;
  /** 今天玩了几次 */
  playsToday: number;
  /** 上次玩的时间（ms，0 = 没玩过） */
  lastPlayAt: number;
  /** 连续几次「玩完想分享但没人接」 */
  ignoredStreak: number;
  /** 退避到期时间（ms；0 = 没有退避） */
  cooldownUntil: number;
  /** 上次玩了哪个（避免连着玩同一个） */
  lastGame: string;
}

export interface PlayConfig {
  enabled: boolean;
  /** 主人安静多久她才自己玩（默认 30 分钟，和 ① 的 idleThresholdMs 同口径） */
  minIdleMs: number;
  /** 两次玩之间最少隔多久（默认 3 小时） */
  minGapMs: number;
  /** 一天最多玩几次（默认 3） */
  dailyMax: number;
  /** 精力下限（默认 0.35：累了就歇着，别硬玩） */
  minEnergy: number;
  /** 连续被冷落几次就停（默认 2） */
  ignoredLimit: number;
  /** 退避基数（默认 1 小时，按 2 的幂涨，封顶 24 小时） */
  backoffBaseMs: number;
  /** 单次时长上限（分钟，默认 45） */
  maxMinutes: number;
}

export const DEFAULT_PLAY_CONFIG: PlayConfig = {
  enabled: true,
  minIdleMs: 30 * 60 * 1000,
  minGapMs: 3 * 3600 * 1000,
  dailyMax: 3,
  minEnergy: 0.35,
  ignoredLimit: 2,
  backoffBaseMs: 3600 * 1000,
  maxMinutes: 45,
};

export const EMPTY_PLAY_STATE: PlayState = {
  day: '',
  playsToday: 0,
  lastPlayAt: 0,
  ignoredStreak: 0,
  cooldownUntil: 0,
  lastGame: '',
};

/** 一次「自己玩」的计划（给她自己看的，不是话术） */
export interface PlayPlan {
  /** 玩哪个（`learn.json` 的 key 原文） */
  game: string;
  /** 她在干什么（一句状态位，不进提示词当台词） */
  activity: string;
  /** 打算玩多久（分钟） */
  minutes: number;
  /** 玩完有多想说 0~1（喂给 `purpose.ts` 当素材 salience） */
  shareIntent: number;
  /** 为什么这次玩（日志用） */
  why: string;
}

export interface PlayDecision {
  play: boolean;
  blockedBy: PlayBlock | null;
  plan: PlayPlan | null;
  why: string;
}

export interface PlayInput {
  now: number;
  portrait: PlayPortrait;
  notes: GameNote[];
  state: PlayState;
  signals?: PlaySignals;
  cfg?: Partial<PlayConfig>;
}

// ── 纯工具 ───────────────────────────────────────────────────

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function num(x: number | undefined, dflt: number): number {
  return Number.isFinite(x as number) ? Number(x) : dflt;
}

/** 本地日期 YYYY-MM-DD */
export function localDay(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 只留 `kind === 'game'` 且有 key 的笔记（`learn.json` 里还有 term / person，那些不是玩的题材） */
export function gameNotesOf(notes: GameNote[]): GameNote[] {
  if (!Array.isArray(notes)) return [];
  return notes.filter((n) => n && n.kind === 'game' && String(n.key || '').trim().length > 0);
}

/**
 * 挑一个题材。**确定性**（不用随机数）：
 *   先排掉上次玩的那个，再按今天第几次玩轮转 —— 这样单测能钉住行为，也不会天天同一款。
 */
export function pickTopic(notes: GameNote[], state: PlayState): GameNote | null {
  const games = gameNotesOf(notes);
  if (games.length === 0) return null;
  const filtered = games.length > 1 && state.lastGame
    ? games.filter((g) => g.key !== state.lastGame)
    : games;
  const idx = Math.abs(num(state.playsToday, 0)) % filtered.length;
  return filtered[idx] ?? null;
}

/**
 * 「被冷落怎么退」的唯一算法：
 *   streak 还没到 limit → 不退避（继续正常节奏）；
 *   到了 limit → `backoffBaseMs * 2^(streak-limit)`，封顶 24 小时。
 */
export function backoffMs(streak: number, cfg: PlayConfig): number {
  const limit = Math.max(1, num(cfg.ignoredLimit, 2));
  if (streak <= limit) return 0;
  const steps = Math.min(6, streak - limit);
  return Math.min(24 * 3600 * 1000, num(cfg.backoffBaseMs, 3600 * 1000) * Math.pow(2, steps));
}

/** 由精力定时长：高 45 / 中 30 / 低 20，再被 `maxMinutes` 压住 */
export function minutesFor(energy: number, cfg: PlayConfig): number {
  const e = clamp01(energy);
  const raw = e >= 0.7 ? 45 : e >= 0.5 ? 30 : 20;
  return Math.max(10, Math.min(num(cfg.maxMinutes, 45), raw));
}

// ── 主判定 ───────────────────────────────────────────────────

/**
 * 现在能不能自己玩一会儿。
 *
 * 顺序：功能关 → 深夜 → 手上有事 / 主人在说话 → 精力 → 今天上限 → 间隔 / 退避 → 冷落 → 题材。
 * 「深夜」放在第二位、在「手上有事」之前：宁可这段时间什么都不干，也不要在半夜冒出来。
 */
export function evaluatePlayTick(input: PlayInput): PlayDecision {
  const cfg: PlayConfig = { ...DEFAULT_PLAY_CONFIG, ...(input.cfg || {}) };
  const { now, portrait, notes, state } = input;
  const signals = input.signals || {};
  const blocked = (by: PlayBlock, why: string): PlayDecision => ({ play: false, blockedBy: by, plan: null, why });

  if (!cfg.enabled) return blocked('disabled', '功能关着');

  // ① 深夜红线
  if (signals.quiet) return blocked('quiet', '安静时段（深夜红线），不玩也不冒泡');

  // ② 主人在跟她说话 / 她手上有别的事
  const idle = num(signals.lastAnyMsgAgoMs, Number.POSITIVE_INFINITY);
  if (idle < cfg.minIdleMs) {
    return blocked('busy', `最近 ${Math.floor(idle / 60000)} 分钟内有对话，先陪人`);
  }
  const actUntil = num(portrait.activityUntil, 0);
  if (actUntil > now) {
    return blocked('busy', `手上有事（${String(portrait.activity || '正在做点什么').slice(0, 20)}），做完再说`);
  }

  // ③ 精力
  const energy = clamp01(num(portrait.energy, 0.7));
  if (energy < cfg.minEnergy) {
    return blocked('tired', `精力 ${energy.toFixed(2)} 不到 ${cfg.minEnergy}，歇着`);
  }

  // ④ 今天玩够了
  const day = localDay(now);
  const playsToday = state.day === day ? num(state.playsToday, 0) : 0;
  if (playsToday >= cfg.dailyMax) {
    return blocked('budget', `今天已经玩了 ${playsToday} 次（上限 ${cfg.dailyMax}）`);
  }

  // ⑤ 退避：被冷落后的冷却期
  const cdUntil = num(state.cooldownUntil, 0);
  if (cdUntil > now) {
    const leftMin = Math.ceil((cdUntil - now) / 60000);
    return blocked('ignored', `被冷落退避中，还要 ${leftMin} 分钟`);
  }

  // ⑥ 间隔
  const sincePlay = state.lastPlayAt ? now - state.lastPlayAt : Number.POSITIVE_INFINITY;
  if (sincePlay < cfg.minGapMs) {
    const leftMin = Math.ceil((cfg.minGapMs - sincePlay) / 60000);
    return blocked('too-soon', `离上次玩才 ${Math.floor(sincePlay / 60000)} 分钟，还要等 ${leftMin} 分钟`);
  }

  // ⑦ 连续被冷落到了上限：直接停（不是降频，是停）
  const streak = num(state.ignoredStreak, 0);
  if (streak >= cfg.ignoredLimit) {
    return blocked('ignored', `连着 ${streak} 次玩完没人接，先不玩了`);
  }

  // ⑧ 题材
  const topic = pickTopic(notes, { ...state, playsToday });
  if (!topic) return blocked('no-topic', 'learn.json 里没有可玩的游戏笔记');

  // 攒计划
  const minutes = minutesFor(energy, cfg);
  // 玩完有多想说：精力越高越想说；今天已经被冷落过一次就收着点
  const shareIntent = clamp01(0.35 + energy * 0.35 + (streak === 0 ? 0.15 : -0.1));

  return {
    play: true,
    blockedBy: null,
    plan: {
      game: topic.key,
      activity: `自己开一局「${topic.key}」，玩 ${minutes} 分钟`,
      minutes,
      shareIntent,
      why: `主人已经 ${Number.isFinite(idle) ? Math.floor(idle / 60000) + ' 分钟' : '很久'}没说话 + 精力 ${energy.toFixed(2)} + 今天第 ${playsToday + 1} 次`,
    },
    why: '可以自己玩一会儿',
  };
}

// ── 状态推进 ─────────────────────────────────────────────────

/** 真的玩了 → 记一次（不清冷落计数：冷落是「分享没人接」，跟玩不玩无关） */
export function applyPlayed(state: PlayState, plan: PlayPlan, now: number): PlayState {
  const day = localDay(now);
  const sameDay = state.day === day;
  return {
    day,
    playsToday: (sameDay ? num(state.playsToday, 0) : 0) + 1,
    lastPlayAt: now,
    ignoredStreak: num(state.ignoredStreak, 0),
    cooldownUntil: num(state.cooldownUntil, 0),
    lastGame: plan.game,
  };
}

export interface PlayOutcome {
  /** 玩完有没有拿去跟主人说 */
  shared: boolean;
  /** 说了有没有人接（对方回没回） */
  pickedUp: boolean;
}

/**
 * 一次「玩 → 分享」的结果回执。
 *
 * - 说了且有人接 → streak 清零，退避清掉；
 * - 说了没人接 → streak +1，到 `ignoredLimit` 就按指数退避进冷却（这就是「被冷落怎么退」）；
 * - 没说（自己玩自己的）→ 什么都不动。
 */
export function applyPlayOutcome(state: PlayState, outcome: PlayOutcome, now: number, cfg?: Partial<PlayConfig>): PlayState {
  const c: PlayConfig = { ...DEFAULT_PLAY_CONFIG, ...(cfg || {}) };
  if (!outcome.shared) return { ...state };
  if (outcome.pickedUp) {
    return { ...state, ignoredStreak: 0, cooldownUntil: 0 };
  }
  const streak = num(state.ignoredStreak, 0) + 1;
  const back = backoffMs(streak, c);
  return {
    ...state,
    ignoredStreak: streak,
    cooldownUntil: back > 0 ? now + back : num(state.cooldownUntil, 0),
  };
}

/**
 * 把「玩了什么」变成一条能进记忆、也能喂 `purpose.ts` 的素材。
 *
 * 注意：`text` 是**素材**（一件发生过的事），不是要说出口的话。
 * 台词由模型在 `purpose` 那一路现编——预设话术会变成「她每天准点说同一句」。
 */
export function toMaterial(plan: PlayPlan, now: number, note?: GameNote): Material {
  const day = localDay(now).replace(/-/g, '');
  const tail = String(note?.meaning || note?.usage || '').replace(/\s+/g, ' ').trim();
  const detail = tail ? `（${tail.slice(0, 60)}）` : '';
  return {
    id: `play_${day}_${plan.game}`,
    kind: 'unfinished',
    text: `我自己开了一局「${plan.game}」，玩了 ${plan.minutes} 分钟${detail}`,
    need: 'play',
    salience: clamp01(plan.shareIntent),
    at: new Date(now).toISOString(),
  };
}

// ── 自检 ─────────────────────────────────────────────────────

export interface PlayProbe {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

/** 自检：纯逻辑，不依赖 Coo 运行时。 */
export function probe(): PlayProbe {
  const checks: PlayProbe['checks'] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const now = new Date(2026, 9, 29, 20, 0).getTime();

  const NOTES: GameNote[] = [
    { kind: 'game', key: '博德之门3', meaning: '拉瑞安的 D&D 规则 RPG，回合制战斗，章节推进' },
    { kind: 'game', key: '杀戮尖塔', meaning: '卡牌 Roguelike，一层层往上爬' },
    { kind: 'term', key: '复读机', meaning: '群里重复别人话的人' },
  ];

  const quietPortrait: PlayPortrait = { energy: 0.8, activity: '', activityUntil: 0 };
  const base = { now, portrait: quietPortrait, notes: NOTES, state: { ...EMPTY_PLAY_STATE } };
  const idle = { lastAnyMsgAgoMs: 3 * 3600 * 1000, quiet: false };

  // 1. 正常情况该能玩
  const d1 = evaluatePlayTick({ ...base, signals: idle });
  add('该玩时会玩', d1.play === true && !!d1.plan && d1.plan.game.length > 0, d1.play ? `game=${d1.plan?.game}` : String(d1.blockedBy));

  // 2. 深夜不玩
  const d2 = evaluatePlayTick({ ...base, signals: { ...idle, quiet: true } });
  add('深夜不玩', d2.play === false && d2.blockedBy === 'quiet', String(d2.blockedBy));

  // 3. 主人在说话就不玩
  const d3 = evaluatePlayTick({ ...base, signals: { lastAnyMsgAgoMs: 5 * 60 * 1000, quiet: false } });
  add('有人在聊就不玩', d3.play === false && d3.blockedBy === 'busy', String(d3.blockedBy));

  // 4. 累了不玩
  const d4 = evaluatePlayTick({ ...base, portrait: { ...quietPortrait, energy: 0.2 }, signals: idle });
  add('累了不玩', d4.play === false && d4.blockedBy === 'tired', String(d4.blockedBy));

  // 5. 今天上限
  const day = localDay(now);
  const d5 = evaluatePlayTick({ ...base, state: { ...EMPTY_PLAY_STATE, day, playsToday: DEFAULT_PLAY_CONFIG.dailyMax }, signals: idle });
  add('每日上限', d5.play === false && d5.blockedBy === 'budget', String(d5.blockedBy));

  // 6. 太近
  const d6 = evaluatePlayTick({ ...base, state: { ...EMPTY_PLAY_STATE, day, lastPlayAt: now - 60 * 1000 }, signals: idle });
  add('太近不玩', d6.play === false && d6.blockedBy === 'too-soon', String(d6.blockedBy));

  // 7. 被冷落到上限 → 停
  const d7 = evaluatePlayTick({ ...base, state: { ...EMPTY_PLAY_STATE, day, ignoredStreak: DEFAULT_PLAY_CONFIG.ignoredLimit }, signals: idle });
  add('被冷落就停', d7.play === false && d7.blockedBy === 'ignored', String(d7.blockedBy));

  // 8. 没有题材
  const d8 = evaluatePlayTick({ ...base, notes: [{ kind: 'person', key: '2029581825' }], signals: idle });
  add('没题材不玩', d8.play === false && d8.blockedBy === 'no-topic', String(d8.blockedBy));

  // 9. 轮转：上次玩的排掉
  const t = pickTopic(gameNotesOf(NOTES), { ...EMPTY_PLAY_STATE, lastGame: '博德之门3' });
  add('换着玩', t?.key === '杀戮尖塔', String(t?.key));

  // 10. 退避指数涨、封顶 24h
  const b1 = backoffMs(2, DEFAULT_PLAY_CONFIG);
  const b2 = backoffMs(3, DEFAULT_PLAY_CONFIG);
  const b9 = backoffMs(20, DEFAULT_PLAY_CONFIG);
  add('退避指数', b1 === 0 && b2 === 2 * DEFAULT_PLAY_CONFIG.backoffBaseMs && b9 === 24 * 3600 * 1000,
    `streak2=${b1} streak3=${b2} streak20=${b9}`);

  // 11. 说了没人接 → streak+1 且进冷却；有人接 → 清零
  const st1 = applyPlayOutcome({ ...EMPTY_PLAY_STATE, ignoredStreak: DEFAULT_PLAY_CONFIG.ignoredLimit }, { shared: true, pickedUp: false }, now);
  const st2 = applyPlayOutcome({ ...EMPTY_PLAY_STATE, ignoredStreak: 3, cooldownUntil: now + 1000 }, { shared: true, pickedUp: true }, now);
  add('冷落回执', st1.ignoredStreak === DEFAULT_PLAY_CONFIG.ignoredLimit + 1 && st1.cooldownUntil > now && st2.ignoredStreak === 0 && st2.cooldownUntil === 0,
    `nostreak=${st1.ignoredStreak}/cd=${st1.cooldownUntil > now} ok=${st2.ignoredStreak}/${st2.cooldownUntil}`);

  // 12. 产出素材的形状能喂 purpose.Material
  const plan1 = d1.plan as PlayPlan;
  const m = toMaterial(plan1, now, NOTES[0]);
  add('产出素材', m.need === 'play' && m.kind === 'unfinished' && m.salience >= 0 && m.salience <= 1 && m.text.includes(plan1.game),
    `${m.id} salience=${m.salience}`);

  // 13. 状态推进：同一天累计、跨天重置
  const st3 = applyPlayed(applyPlayed(EMPTY_PLAY_STATE, plan1, now), plan1, now);
  const st4 = applyPlayed(st3, plan1, now + 86400 * 1000);
  add('次数推进', st3.playsToday === 2 && st4.playsToday === 1, `${st3.playsToday}/${st4.playsToday}`);

  return { ok: checks.every((c) => c.ok), checks };
}
