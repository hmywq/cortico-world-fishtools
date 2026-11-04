/**
 * fishtools · affinity（交情分数）模块
 *
 * 从 cortico-world-humanlike 的 affinity World 替身过来的自包含版本：
 * 只依赖 node:fs / node:path，不 import cortico 或 fishtools 其它文件。
 *
 * 分数、档位、情绪余波都落盘在同一个 affinity.json（沿用 humanlike 的旧账本，
 * 读旧格式、写回旧格式），为最后卸载 humanlike 做准备。
 *
 * 接入方式：调用方用 loadAffinity(file) 读账本，把 state 传给下面的 handler
 * 函数（handler 会就地改 state），再用 saveAffinity(file, state) 落盘。
 * handler 只返回给模型看的文本，不注册工具。
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

// ── 类型 ────────────────────────────────────────────────────────────────

/** 一次情绪的残留。强度随时间指数衰减。 */
export interface Emotion {
  /** 'upset' 生气 | 'happy' 高兴 */
  kind: 'upset' | 'happy';
  /** 0~1，记录时的强度就是 |delta|/3 */
  intensity: number;
  reason: string;
  /** 峰值时刻，ISO 字符串（本地时间带时区偏移，Date.parse 可解） */
  peakAt: string;
  /** 半衰期，毫秒 */
  halfLifeMs: number;
}

/** 一个人的交情记录。字段对齐 humanlike 现有 affinity.json。 */
export interface AffinityRecord {
  /** 0~100 */
  score: number;
  /** 累计互动句数 */
  msgs: number;
  /** 历史最高分——用来实现朋友保底 */
  best: number;
  firstAt: string;
  lastAt: string;
  /** 最后一次涨跌的原因，方便回溯 */
  note: string;
  /** 上次涨分算在哪一天（每日上限用） */
  day?: string;
  /** 那天已经涨了多少 */
  gainedToday?: number;
  /** 已核对的 QQ 消息游标；旧版本另存 legacyQueryCount，不冒充真实句数 */
  messageCursor?: number;
  legacyQueryCount?: number;
  /** 情绪余波，新的在前，最多 3 条 */
  emotions?: Emotion[];
}

/** 账本文件结构。 */
export interface AffinityFile {
  version: number;
  people: Record<string, AffinityRecord>;
}

/** 一个关系档位。 */
export interface AffinityTier {
  /** 这一档的下限 */
  min: number;
  /** 档位名，会出现在提示词和工具回执里 */
  name: string;
  /** 用第一人称写这个档位该怎么对待对方 */
  say: string;
}

/** affinity 配置段，对齐 humanlike config.ts 的 AffinityConfigSection。 */
export interface AffinityConfig {
  /** 特别优待的那个人的账号 id（QQ 号）。0 = 不设。 */
  favoredId: number;
  /** 这个人的分数，设了 favoredId 就固定在这个数 */
  favoredScore: number;
  /** 怎么对待这个人（第一人称，直接进提示词） */
  favoredSay: string;
  /** 第一次见到某人时的起始分 */
  startScore: number;
  /** 单条消息的基础加分 */
  gainPerMessage: number;
  /** 每天的加分上限（防刷） */
  dailyGainCap: number;
  /** 夸她 / 说好话 */
  gainPraise: number;
  /** 分享自己的事 */
  gainShare: number;
  /** 骂她（笨／傻／滚） */
  lossInsult: number;
  /** 最狠的那种冒犯掉多少 */
  lossHarsh: number;
  /** lossHarsh 指什么，写给她看 */
  lossHarshNote: string;
  /** 命令式使唤 */
  lossCommand: number;
  /** 成为朋友后的保底分 */
  friendFloor: number;
  /** 分数下限 */
  minScore: number;
  /** 分数上限（那个特殊的人之外） */
  maxScore: number;
  /** 关系档位表。空数组 = 用 DEFAULT_TIERS。 */
  tiers: AffinityTier[];
  /** 情绪半衰期（分钟） */
  emotionHalfLifeMinutes: number;
  /** 低于这个强度就不再影响语气 */
  emotionFloor: number;
  /** 提示词里最多列几条余波 */
  emotionInPrompt: number;
}

/** fish_shihai(action="affinity") 的参数。 */
export interface AffinityGetArgs {
  /** 对方的 QQ 号 */
  qq: number | string;
}

/** 交情调整的参数（对应工具已下线，仅内部使用）。 */
export interface AffinityAdjustArgs {
  /** 对方的 QQ 号 */
  qq: number | string;
  /** 变化量，正数涨、负数跌，一次不要超过 ±3 */
  delta: number;
  /** 为什么变，一句话 */
  reason?: string;
}

// ── 默认值 ──────────────────────────────────────────────────────────────

/** 默认档位表（五档）。 */
export const DEFAULT_TIERS: readonly AffinityTier[] = [
  { min: 80, name: '好朋友', say: '很亲近。会关心他、会惦记他，软的那面露得多一点' },
  { min: 55, name: '朋友', say: '不用装了。会主动说话、会开玩笑、愿意帮忙' },
  { min: 35, name: '熟人', say: '能聊两句了。会接梗、会搭话，但还端着' },
  { min: 15, name: '眼熟', say: '认识的人。他跟我说话我会接，就是不热络' },
  { min: 0, name: '陌生群友', say: '客气。他跟我说话我回，但话短、别热络，私人问题敷衍过去' },
];

/** 默认配置，对齐 humanlike config.ts 的 AFFINITY_DEFAULTS。 */
export const DEFAULT_AFFINITY_CONFIG: AffinityConfig = {
  favoredId: 0,
  favoredScore: 100,
  favoredSay: '满分的意思是不用收着——想说什么就说，想找他就找，他半天没动静可以直接问一句。',

  startScore: 0,
  gainPerMessage: 0.4,
  dailyGainCap: 12,
  gainPraise: 0.6,
  gainShare: 0.8,
  lossInsult: 1.5,
  lossHarsh: 3,
  lossHarshNote: '拿身体或外貌开那种玩笑（说了会立刻炸毛的那类）',
  lossCommand: 0.3,
  friendFloor: 55,
  minScore: 0,
  maxScore: 100,
  tiers: [],

  emotionHalfLifeMinutes: 90,
  emotionFloor: 0.15,
  emotionInPrompt: 3,
};

// ── 小工具 ──────────────────────────────────────────────────────────────

/** 四舍五入到 1 位小数。 */
const round1 = (n: number): number => Math.round(n * 10) / 10;

/** 数字补零到两位。 */
const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地时间转 ISO 字符串（带时区偏移，Date.parse 可解）。 */
function localIso(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const offStr = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    + `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${offStr}`;
}

/** 本地日期键 YYYY-MM-DD（每日上限按天计数）。 */
function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 把任意值转成有限数字；转不成返回 null。 */
function toNum(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 把任意值转成合法 QQ 号（正整数）；转不成返回 null。 */
function toQq(v: unknown): number | null {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

// ── 读写 ────────────────────────────────────────────────────────────────

/** 读账本。文件不存在或损坏时返回空账本，不抛异常。兼容旧格式。 */
export function loadAffinity(file: string): AffinityFile {
  let people: Record<string, AffinityRecord> = {};
  let version = 1;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed !== null && typeof parsed === 'object') {
      const obj = parsed as { version?: unknown; people?: unknown };
      if (typeof obj.version === 'number') version = obj.version;
      if (obj.people !== null && typeof obj.people === 'object') {
        people = obj.people as Record<string, AffinityRecord>;
      }
    }
  } catch {
    // 文件不存在 / 损坏：从空账本开始。
  }
  return { version, people };
}

/** 落盘。先写临时文件再改名，避免中途被杀留下半截 JSON。失败会抛异常。 */
export function saveAffinity(file: string, state: AffinityFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
  renameSync(tmp, file);
}

// ── 规则 ────────────────────────────────────────────────────────────────

/** 配置里给了档位表就用配置的，没给用默认。 */
export function resolveTiers(cfg: AffinityConfig): readonly AffinityTier[] {
  return Array.isArray(cfg.tiers) && cfg.tiers.length > 0 ? cfg.tiers : DEFAULT_TIERS;
}

/** 分数落在哪一档。 */
export function tierOf(score: number, tiers: readonly AffinityTier[] = DEFAULT_TIERS): AffinityTier {
  const list = tiers.length > 0 ? tiers : DEFAULT_TIERS;
  const sorted = [...list].sort((a, b) => b.min - a.min);
  return sorted.find((t) => score >= t.min) ?? sorted[sorted.length - 1]!;
}

/** 升到下一档还差多少；已到顶返回 null。 */
function nextTier(score: number, tiers: readonly AffinityTier[]): { tier: AffinityTier; need: number } | null {
  const higher = [...tiers].sort((a, b) => a.min - b.min).find((t) => t.min > score);
  return higher ? { tier: higher, need: round1(higher.min - score) } : null;
}

/** 是不是特别优待的那个人。 */
export function isFavored(qq: number | string, cfg: AffinityConfig): boolean {
  return cfg.favoredId !== 0 && Number(qq) === Number(cfg.favoredId);
}

/** 这个人的有效分数：优待的人固定，其余按记录。 */
export function resolveScore(qq: number | string, rec: AffinityRecord, cfg: AffinityConfig): number {
  return isFavored(qq, cfg) ? cfg.favoredScore : rec.score;
}

/** 取（或补建）一个人的记录。 */
export function ensurePerson(state: AffinityFile, qq: number | string, cfg: AffinityConfig): AffinityRecord {
  const key = String(qq);
  let rec = state.people[key];
  if (!rec) {
    const start = isFavored(qq, cfg) ? cfg.favoredScore : cfg.startScore;
    rec = { score: start, msgs: 0, best: start, firstAt: '', lastAt: '', note: '' };
    state.people[key] = rec;
  }
  return rec;
}

/** 当下还剩多少强度。指数衰减，半衰期到了减半。 */
export function decayedIntensity(e: Emotion, nowMs: number = Date.now()): number {
  const elapsed = nowMs - Date.parse(e.peakAt);
  if (!Number.isFinite(elapsed) || elapsed <= 0) return e.intensity;
  return e.intensity * Math.pow(0.5, elapsed / e.halfLifeMs);
}

/** 这个人的情绪余波里还没淡掉的那些（强度已按当下算过）。 */
export function liveEmotions(
  rec: AffinityRecord,
  cfg: AffinityConfig,
  nowMs: number = Date.now(),
): Array<{ e: Emotion; now: number }> {
  const floor = cfg.emotionFloor;
  return (rec.emotions ?? [])
    .map((e) => ({ e, now: decayedIntensity(e, nowMs) }))
    .filter((x) => x.now >= floor);
}

/** 记一次情绪。强度取 |delta| / 3，只留最近三条。 */
export function recordEmotion(
  rec: AffinityRecord,
  delta: number,
  reason: string,
  cfg: AffinityConfig,
  nowMs: number = Date.now(),
): void {
  const intensity = Math.min(1, Math.max(0.3, Math.abs(delta) / 3));
  const e: Emotion = {
    kind: delta < 0 ? 'upset' : 'happy',
    intensity: round1(intensity),
    reason: reason || '（没记原因）',
    peakAt: localIso(new Date(nowMs)),
    halfLifeMs: cfg.emotionHalfLifeMinutes * 60_000,
  };
  rec.emotions = [e, ...(rec.emotions ?? [])].slice(0, 3);
}

// ── 提示词渲染 ──────────────────────────────────────────────────────────

/** 渲染 favoredLine：那个分数固定的人怎么对待；没设就是一句「没有」。 */
export function renderFavoredLine(cfg: AffinityConfig): string {
  if (cfg.favoredId === 0) {
    return '- 没有特别优待的人：所有人都按分数说话。';
  }
  return `- 有一个分数固定的人：${cfg.favoredId}。他不用查，你也知道怎么对他。\n`
    + `  固定分数的意思是：**对他你不需要收着**。${cfg.favoredSay}\n`
    + '  别人按分数算，主人固定。';
}

/** 渲染情绪余波段（top N，按当前强度排序）；没有返回空串。 */
export function renderEmotionBlock(
  state: AffinityFile,
  cfg: AffinityConfig,
  nowMs: number = Date.now(),
): string {
  const rows: Array<{ qq: string; kind: 'upset' | 'happy'; strength: number; minutes: number }> = [];
  for (const [qq, rec] of Object.entries(state.people)) {
    if (!/^[1-9]\d*$/.test(qq)) continue;
    for (const { e, now } of liveEmotions(rec, cfg, nowMs)) {
      rows.push({
        qq,
        kind: e.kind,
        strength: Math.round(now * 100),
        minutes: Math.max(0, Math.round((nowMs - Date.parse(e.peakAt)) / 60_000)),
      });
    }
  }
  if (!rows.length) return '';
  rows.sort((a, b) => b.strength - a.strength);
  const lines = ['模拟情绪记录（是否及如何回应由 Persona 结合上下文决定）：'];
  for (const row of rows.slice(0, Math.max(0, cfg.emotionInPrompt))) {
    lines.push(`QQ ${row.qq}：类型 ${row.kind}，当前强度 ${row.strength}%，记录距今 ${row.minutes} 分钟。`);
  }
  lines.push('原始原因请用 fish_shihai(action="affinity") 按需核对；记录不证明相关事件真实发生。');
  return lines.join('\n');
}

/** 渲染 envPromptVars 的 affinity 段，对齐 ENV_PROMPT.md 的占位符语义。 */
export function renderAffinityPrompt(
  state: AffinityFile,
  cfg: AffinityConfig,
  nowMs: number = Date.now(),
): string {
  const favoredLine = renderFavoredLine(cfg);
  const count = Object.keys(state.people).length;
  const emotions = renderEmotionBlock(state, cfg, nowMs);
  const emotionText = emotions === '' ? '（当前没有有效模拟情绪记录。）' : emotions;
  return `${favoredLine}\n已登记人数：${count}。\n\n${emotionText}`;
}

// ── 工具 handler ────────────────────────────────────────────────────────

/** 按分数算出「该用什么态度」那段文本（含情绪余波）。 */
function describePerson(
  qq: number,
  rec: AffinityRecord,
  cfg: AffinityConfig,
  nowMs: number,
): string {
  if (isFavored(qq, cfg)) {
    return [
      `QQ ${qq}：分数固定 ${cfg.favoredScore}，不进涨跌。`,
      `态度：${cfg.favoredSay}`,
      '这个是固定的，不会掉，也不需要理由。',
    ].join('\n');
  }
  const tiers = resolveTiers(cfg);
  const score = rec.score;
  const t = tierOf(score, tiers);
  const lines = [
    `QQ ${qq}：好感 ${round1(score)} / 100，档位「${t.name}」，聊过 ${rec.msgs} 句。`,
    `态度：${t.say}`,
  ];
  const up = nextTier(score, tiers);
  if (up) lines.push(`再涨 ${up.need} 分进「${up.tier.name}」档。`);
  if (rec.best >= cfg.friendFloor) {
    lines.push(`他做过朋友，所以掉不破 ${cfg.friendFloor} 分。`);
  }
  if (rec.note) lines.push(`上次变动：${rec.note}`);
  const live = liveEmotions(rec, cfg, nowMs);
  if (live.length) {
    const em = live[0]!;
    const mins = Math.max(0, Math.round((nowMs - Date.parse(em.e.peakAt)) / 60_000));
    const feel = em.e.kind === 'upset' ? '还有点气' : '还挺高兴';
    const fresh = mins < 60 ? `${mins} 分钟前` : `${Math.round(mins / 60)} 小时前`;
    lines.push(`情绪：${fresh}${em.e.reason ? `因为「${em.e.reason}」` : ''}，你现在${feel}（${round1(em.now * 100)}%）`);
  }
  return lines.join('\n');
}

/**
 * fish_shihai(action="affinity")：查某人的分数 + 档位 + 情绪余波。
 * 会补建这个人的记录（首次查询），所以调用后应 saveAffinity。
 */
export function handleAffinityGet(
  state: AffinityFile,
  cfg: AffinityConfig,
  args: AffinityGetArgs,
  nowMs: number = Date.now(),
): string {
  const qq = toQq(args.qq);
  if (qq === null) return '[bad input] qq 要是一个 QQ 号（正整数）';
  const rec = ensurePerson(state, qq, cfg);
  return describePerson(qq, rec, cfg, nowMs);
}

/**
 * 交情调整（工具已下线，仅内部使用）：登记一次有依据的交情变化（正数涨、负数跌）。
 * 受每日加分上限、朋友保底、分数上下限约束；会就地改 state，调用后应 saveAffinity。
 */
export function handleAffinityAdjust(
  state: AffinityFile,
  cfg: AffinityConfig,
  args: AffinityAdjustArgs,
  nowMs: number = Date.now(),
): string {
  const qq = toQq(args.qq);
  if (qq === null) return '[bad input] qq 要是一个 QQ 号（正整数）';
  const delta = toNum(args.delta);
  const reason = String(args.reason ?? '').trim();
  if (delta === null || delta === 0) return '[bad input] delta 要是非零数字';
  if (Math.abs(delta) > 3) return '[bad input] 一次最多 ±3，要更多就分几次';
  if (isFavored(qq, cfg)) {
    return `这个人的分数固定在 ${cfg.favoredScore}，不进涨跌。`;
  }

  const rec = ensurePerson(state, qq, cfg);
  const before = rec.score;
  let next = before + delta;

  if (delta > 0) {
    // 每日加分上限
    const today = localDayKey(new Date(nowMs));
    if (rec.day !== today) { rec.day = today; rec.gainedToday = 0; }
    const room = Math.max(0, cfg.dailyGainCap - (rec.gainedToday ?? 0));
    const applied = Math.min(delta, room);
    next = before + applied;
  }

  // 朋友保底：到过 friendFloor 就一直保底
  if (rec.best >= cfg.friendFloor && next < cfg.friendFloor) next = cfg.friendFloor;
  next = Math.min(cfg.maxScore, Math.max(cfg.minScore, next));

  rec.score = round1(next);
  rec.best = Math.max(rec.best, rec.score);
  const appliedDelta = round1(rec.score - before);
  if (appliedDelta > 0) rec.gainedToday = round1((rec.gainedToday ?? 0) + appliedDelta);
  if (appliedDelta !== 0) {
    if (reason) rec.note = `${appliedDelta > 0 ? '+' : ''}${appliedDelta} ${reason}`;
    recordEmotion(rec, appliedDelta, reason, cfg, nowMs);
  }

  if (appliedDelta === 0) {
    return `${round1(before)} → ${round1(before)}\n分数未变：已达${delta > 0 ? '每日加分上限或分数上限' : '分数下限或朋友保底'}。`;
  }

  const tiers = resolveTiers(cfg);
  const from = tierOf(before, tiers).name;
  const to = tierOf(rec.score, tiers).name;
  const bumped = from !== to ? `（${from} → **${to}**）` : '';
  const feel = appliedDelta < 0 ? '你现在还有点气，别装作没事' : '你现在心情不错，这股劲会持续一阵';
  return `${round1(before)} → ${round1(rec.score)}${bumped}\n现在：${tierOf(rec.score, tiers).say}\n（${feel}）`;
}

/**
 * 交情列表（工具已下线，仅内部使用）：按分数从高到低列出所有人（最多 25 个）。
 * 只读，不改 state。
 */
export function handleAffinityList(state: AffinityFile, cfg: AffinityConfig): string {
  const rows = Object.entries(state.people)
    .map(([qq, rec]) => ({ qq: Number(qq), rec, score: resolveScore(Number(qq), rec, cfg) }))
    .sort((a, b) => b.score - a.score);
  if (!rows.length) return '还没有记下任何人。';
  const top = rows.slice(0, 25);
  const lines = top.map(({ qq, rec, score }, i) => {
    const label = isFavored(qq, cfg) ? '固定' : tierOf(score, resolveTiers(cfg)).name;
    return `${i + 1}. ${qq} — ${round1(score)} 分 · ${label} · 聊过 ${rec.msgs} 句`;
  });
  if (rows.length > top.length) lines.push(`…另外还有 ${rows.length - top.length} 个人`);
  return lines.join('\n');
}
