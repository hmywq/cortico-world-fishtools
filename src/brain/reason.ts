/**
 * 鱼脑 ⑧：逻辑（reason）——「这事该不该我管」
 *
 * 思路来自 SurfCore 的两块，拆解见 `38-surfcore拆解_行为与主动.md`：
 *   - `hypothesesForEvent()`（§2.2）：置信度是**六项线性组合**，可解释、可单测、可调权
 *   - `assessConversationClosure()`（§2.6）：`openLoops > 0` 是硬闸，**不许用沉默逃问题**
 * 还有三条「反自欺」约束（§3.4）里跟判断有关的：归属先分清是谁的事、
 * 风险只影响动作不影响是否开口、看到一次不等于永久念头（`sightings` 走观察账本）。
 *
 * 和 ① `purpose.ts` 的分工（**别混**）：
 *   - `purpose.ts` 管**时间维度**：没人跟她说话时，要不要主动找个由头开口。
 *   - `reason.ts` 管**回合维度**：已经有一条消息进来了，这一轮该「答 / 动手 / 反问 / 按兵不动 / 不管」。
 *   两个都可能否掉自己，谁也别越界：reason 不排时间表，purpose 不判断某句话该不该接。
 *
 * 硬红线（主人 2026-10-29 定）：任何「主动打扰」必须先过抑制条件——
 *   深夜（`budget.quiet`）、连续没人回（`budget.ignoredStreak`）、频率上限（`budget.actsMax`）。
 *   **但这三道只压「凑热闹」，不压「被点名」**——主人 @ 她 / 私聊问 / 直接提问，
 *   半夜也得答（SurfCore 的收尾冷却也是同一口径：只压软唤醒，@ 和提问一律不压，见 §2.6）。
 *
 * 约定（见 `src/brain/README.md`）：零外部依赖（只 `node:*` 与 `../memory/*`）、纯函数、
 * 状态外置、自带 `probe()`。本模块**不写盘**，也不 import `world.ts`。
 */

import { sharedBigrams } from '../memory/gate.ts';

// ── 类型 ─────────────────────────────────────────────────────

/** 场景：在哪说话 */
export type SceneKind = 'private' | 'group' | 'pet' | 'other';

/** 谁在说 */
export type Speaker = 'owner' | 'member' | 'self' | 'unknown';

/** 这条消息是什么类型（照 SurfCore `classifyMessage` 的五分类，少一类 endings 合并进 ack 语境） */
export type MsgKind = 'question' | 'request' | 'statement' | 'ack' | 'ending' | 'empty';

/** 这一轮的决定：五种，缺省是 `silent`（不动声色） */
export type ReasonAct =
  | 'answer'   // 正常回
  | 'act'      // 该动手（主人明确让她做事）
  | 'ask'      // 该反问一句（贵，尽量少用）
  | 'hold'     // 这轮先不接，等下一轮（有挂在空中的问题 / 她刚说完在等回音）
  | 'silent';  // 不该我管

/** 命中的抑制项 / 否决原因（按判定顺序追加，给日志与调试看） */
export type ReasonBlock =
  | 'disabled'
  | 'privacy'       // 隐私闸：这条根本不该看见
  | 'rule'          // 铁律：不许回
  | 'empty'         // 空消息 / 纯符号
  | 'echo'          // 她自己刚说过近似的话
  | 'not-mine'      // 群里别人闲聊，没点名，跟她无关
  | 'quiet'         // 深夜红线
  | 'ignored'       // 连续没人接，收回主动
  | 'budget'        // 今天主动凑热闹的次数用满
  | 'too-long'      // 本会话已经连太多轮，该收
  | 'low-confidence';

/** 归属：这话该由谁管（SurfCore §3.4 第 1 条，不许把别人的欲望当成自己的） */
export type Attribution = 'owner' | 'member' | 'self' | 'unknown';

export interface ReasonScene {
  kind: SceneKind;
  /** 直接对着她说：私聊 / @她 / 叫名字 / 回复她 */
  addressed: boolean;
  speaker: Speaker;
}

export interface ReasonMessage {
  text: string;
  kind: MsgKind;
}

export interface ReasonSignals {
  /** 主人多久没说话了（ms，0 = 不知道） */
  ownerIdleMs?: number;
  /** 她问过、对方还没答的问题数（SurfCore 的 openLoops，硬闸） */
  openLoops?: number;
  /** 这条消息跟她的关系强度 0~1（不传就按 scene 推） */
  selfRelevance?: number;
  /** 同一件事被看到第几次（观察账本 count，一次观看 ≠ 永久念头） */
  sightings?: number;
  /** 本会话已经连续聊了几轮 */
  engagedTurns?: number;
  /** 隐私闸结论（`privacy.ts` / `gate.ts` 给的），true = 不该看见 */
  privacyBlocked?: boolean;
  /** 铁律命中（`rules.ts` 给的），true = 不许回 */
  ruleBlocked?: boolean;
  /** 她上一句是不是刚说完一长段（是 → 这轮别抢） */
  selfSpokeLast?: boolean;
  /** 她自己最近说过的几句（用于回声闸，复用 `gate.ts` 的 bigram） */
  recentSelf?: string[];
}

/** 打扰预算与红线（主人 2026-10-29 钉死的三道抑制） */
export interface ReasonBudget {
  /** 今天已经「主动凑热闹」几次 */
  actsToday?: number;
  /** 一天最多凑几次 */
  actsMax?: number;
  /** 现在是不是安静时段（深夜红线） */
  quiet?: boolean;
  /** 连续几次她开口没人接 */
  ignoredStreak?: number;
}

export interface ReasonConfig {
  enabled: boolean;
  /** 被点名 / 私聊时也要到这条线才答（低，因为被点名本来就该答） */
  minConfidenceAddressed: number;
  /** 群里没被点名时的门槛（高：没到这条线就当没看见） */
  minConfidenceUnaddressed: number;
  /** 连续被冷落几次就不再主动 */
  ignoredLimit: number;
  /** 本会话连续多少轮之后就不再主动加话 */
  engagedLimit: number;
  /** 回声判定的 Jaccard 阈值（沿用 `gate.ts` G1 的 0.8 口径） */
  echoThreshold: number;
}

export const DEFAULT_REASON_CONFIG: ReasonConfig = {
  enabled: true,
  // 2026-10-29 调（47 号实测）：0.45 → 0.40。原值配合旧的 relevance 顺序会把
  // 私聊里主人的普通陈述（0.416）卡在门外，造成"私聊 32.7% 不回"。
  minConfidenceAddressed: 0.40,
  // 2026-10-29 调（47 号实测）：0.62 是**数学不可达**的（群里实测上限 0.543、理论 0.552），
  // 等于"主动凑热闹永远 0 次"。降到 0.55 —— 保守但不至于恒为 0。
  minConfidenceUnaddressed: 0.55,
  ignoredLimit: 2,
  engagedLimit: 8,
  echoThreshold: 0.8,
};

/**
 * 置信度权重（SurfCore §2.2 的六项线性组合，权重原样保留，只换了输入名）。
 * 导出来是为了「为什么她这次决定开口」能被解释、能被单测钉住，不是为了调参好看。
 */
export const REASON_WEIGHTS = {
  base: 0.15,
  relevance: 0.22,
  persistence: 0.20,
  stance: 0.10,
  credibility: 0.10,
  engaged: 0.08,
} as const;

/** 上限 0.95：留 5% 的「她也没把握」，不给她虚假的确定感（同 SurfCore `min(0.95, …)`） */
export const CONFIDENCE_CAP = 0.95;

export interface ReasonInput {
  now: number;
  scene: ReasonScene;
  message: ReasonMessage;
  signals?: ReasonSignals;
  budget?: ReasonBudget;
  cfg?: Partial<ReasonConfig>;
}

export interface ReasonDecision {
  act: ReasonAct;
  /** 0~1；`silent` 时也保留这个数，方便事后复盘「差多少就开口了」 */
  confidence: number;
  /** 一句话解释（给日志 / 面板 / 单测断言用，不进提示词） */
  why: string;
  /** 命中的抑制项，按判定顺序 */
  blocks: ReasonBlock[];
  /** 这事该由谁管 */
  owner: Attribution;
  /** 要不要在回复里动用记忆（false = 不动声色地答，别翻旧账） */
  withMemory: boolean;
  /** 建议语气：brief = 短一句就够 */
  tone: 'normal' | 'soft' | 'brief';
}

// ── 纯工具 ───────────────────────────────────────────────────

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function num(x: number | undefined, dflt: number): number {
  return Number.isFinite(x as number) ? Number(x) : dflt;
}

/** 一条消息里有没有「真的内容」（去掉表情、图片占位、纯标点之后） */
export function hasContent(text: string): boolean {
  const t = String(text || '')
    .replace(/\[图片[^\]]*\]/g, '')
    .replace(/\[表情[^\]]*\]/g, '')
    .replace(/\[blob[^\]]*\]/g, '')
    .replace(/\[[^\]]{0,20}\]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  return t.length > 0;
}

/** bigram Jaccard —— 复用 `gate.ts` 的 `bigrams`（不另写一套，避免两套阈值打架） */
export function jaccard(a: string, b: string): number {
  const A = new Set<string>();
  const B = new Set<string>();
  const sa = String(a || '');
  const sb = String(b || '');
  // 直接用 sharedBigrams 的分母思路：这里只要交集大小，所以借 sharedBigrams 算交集
  const inter = sharedBigrams(sa, sb);
  if (inter === 0) return 0;
  for (const g of bigramsOf(sa)) A.add(g);
  for (const g of bigramsOf(sb)) B.add(g);
  const union = A.size + B.size - inter;
  return union <= 0 ? 0 : inter / union;
}

/** 本地实现的 bigram 集合（和 `gate.ts:bigrams` 同口径，仅用于算并集大小） */
function bigramsOf(s: string): Set<string> {
  const t = String(s || '')
    .replace(/@\d{5,}/g, '')
    .replace(/#-?\d{5,}/g, '')
    .replace(/[\s\p{P}\p{S}\u{FE0F}\u{200D}]/gu, '')
    .toLowerCase();
  const out = new Set<string>();
  if (t.length <= 2) {
    if (t) out.add(t);
    return out;
  }
  for (let i = 0; i + 1 < t.length; i += 1) out.add(t.slice(i, i + 2));
  return out;
}

/** 她自己最近说过的话里，有没有跟这句近似到该闭嘴的程度 */
export function isEcho(text: string, recentSelf: string[], threshold = DEFAULT_REASON_CONFIG.echoThreshold): boolean {
  if (!text || !Array.isArray(recentSelf) || recentSelf.length === 0) return false;
  for (const s of recentSelf) {
    if (!s) continue;
    if (jaccard(text, s) >= threshold) return true;
  }
  return false;
}

/**
 * 归属：这话该由谁管。
 *
 * SurfCore §3.4 第 1 条——看到群友说「想玩这个」，先记成**群友的事**；
 * 只有「重复出现 / 直接点她 / 领域是玩与学」才升级成她的事。
 * 这里只做判断用的粗分档，真记账在记忆层（`props.ts` / `l1`），不在本模块。
 */
export function attribute(scene: ReasonScene, signals: ReasonSignals = {}): Attribution {
  if (scene.speaker === 'owner') return 'owner';
  if (scene.speaker === 'self') return 'self';
  if (scene.speaker === 'unknown') return 'unknown';
  // 群友：被点名或被多次提到才算她的事
  const sightings = num(signals.sightings, 1);
  if (scene.addressed && sightings >= 2) return 'self';
  return 'member';
}

/**
 * 六项线性组合算「这条消息有多值得她管」。
 *
 * 和 SurfCore 的差别：它的一项输入是「领域驱力 drives」，我们没有实体世界的读数
 * （38 号 §4.3 的结论：v4 那套要传感器，取不到值），所以换成「本会话已聊几轮」——
 * 连续聊着说明在场，没聊说明插话成本高。这一项只影响权重，不会被说出口。
 */
export function scoreConfidence(scene: ReasonScene, message: ReasonMessage, signals: ReasonSignals = {}): number {
  const w = REASON_WEIGHTS;

  // 1. relevance：跟她多有关（SurfCore 1060-1066 的档位：self 1 / 提到她 0.8 / 点名 0.6 / 主人 0.35 / 路人 0.2）
  //
  // ⚠️ 2026-10-29 修（47 号万轮实测的结论）：
  //   原顺序是 `addressed ? 0.8 : owner ? 1 : private ? 0.7 : 0.35`，
  //   **私聊里主人说的普通陈述（没点名）会落到 0.7**，再被 base 权重稀释后置信度只有 **0.416 < 0.45**，
  //   于是"私聊 32.7% 的消息她不回"。
  //   现在顺序改成 **self → owner → addressed**：主人说的话不该因为"没点名"而降级。
  const relevance = Number.isFinite(signals.selfRelevance as number)
    ? clamp01(Number(signals.selfRelevance))
    : scene.speaker === 'self'
      ? 1
      : scene.speaker === 'owner'
        ? 1
        : scene.addressed
          ? 0.8
          : scene.kind === 'private'
            ? 0.7
            : 0.35;

  // 2. persistence：同一件事第几次出现（(count-1)/3，看到第 4 次才到顶，同 SurfCore 的实测口径）
  const persistence = Math.min(1, Math.max(0, (num(signals.sightings, 1) - 1) / 3));

  // 3. stance：这条消息的「想要」强度（question 0.03 / request 0.1 / 其它 0）
  const stance = message.kind === 'request' ? 0.1 : message.kind === 'question' ? 0.03 : 0;

  // 4. credibility：谁说的算不算数（owner 0.9 / self 0.8 / member 0.45 / unknown 0.3）
  const credibility =
    scene.speaker === 'owner' ? 0.9 : scene.speaker === 'self' ? 0.8 : scene.speaker === 'member' ? 0.45 : 0.3;

  // 5. engaged：本会话已经聊了几轮（0 轮 = 插话成本高，给 0；3 轮以上给满）
  const engaged = Math.min(1, Math.max(0, num(signals.engagedTurns, 0) / 3));

  const raw = w.base + w.relevance * relevance + w.persistence * persistence + w.stance * stance
    + w.credibility * credibility + w.engaged * engaged;
  return Math.max(0, Math.min(CONFIDENCE_CAP, raw));
}

// ── 主判定 ───────────────────────────────────────────────────

/**
 * 这一轮该不该她管。
 *
 * 判定顺序是刻意的：**硬闸（隐私 / 铁律 / 空消息）先走**，然后是归属与置信度，
 * 再是「被点名就该答」（绕过软抑制），最后才是三道打扰抑制。
 * 顺序错了会出现「深夜主人 @ 她、她因为静默时段不回」这种最不该发生的事。
 */
export function decideReason(input: ReasonInput): ReasonDecision {
  const cfg: ReasonConfig = { ...DEFAULT_REASON_CONFIG, ...(input.cfg || {}) };
  const { scene, message } = input;
  const signals = input.signals || {};
  const budget = input.budget || {};
  const owner = attribute(scene, signals);
  const confidence = scoreConfidence(scene, message, signals);
  const blocks: ReasonBlock[] = [];

  const mk = (act: ReasonAct, why: string, extra: Partial<ReasonDecision> = {}): ReasonDecision => ({
    act,
    confidence,
    why,
    blocks,
    owner,
    withMemory: false,
    tone: 'normal',
    ...extra,
  });

  // ① 功能关
  if (!cfg.enabled) return mk('silent', '功能关着', { blocks: ['disabled'] });

  // ② 硬闸：隐私（40 号 §5 的 fail-closed 口径：看不见的一律按看不见处理）
  if (signals.privacyBlocked) return mk('silent', '隐私闸拦了：这条不该看见', { blocks: ['privacy'] });

  // ③ 硬闸：铁律
  if (signals.ruleBlocked) return mk('silent', '铁律拦了：这条不许回', { blocks: ['rule'] });

  // ④ 空消息
  if (message.kind === 'empty' || !hasContent(message.text)) {
    return mk('silent', '空消息 / 纯符号，没什么可接的', { blocks: ['empty'] });
  }

  // ⑤ 回声：她刚说过近似的话，别复读（gate.ts G1 同一口径）
  if (isEcho(message.text, signals.recentSelf || [], cfg.echoThreshold)) {
    return mk('silent', '跟她自己刚说的近似，别复读', { blocks: ['echo'] });
  }

  const ignoredStreak = num(budget.ignoredStreak, 0);
  const actsToday = num(budget.actsToday, 0);
  const actsMax = num(budget.actsMax, 6);
  const engagedTurns = num(signals.engagedTurns, 0);
  const openLoops = num(signals.openLoops, 0);

  // ⑥ 被点名 / 直接提问 → 必须接（SurfCore `closeGate`: 不许用沉默逃问题）
  const mustAnswer =
    (scene.addressed || scene.kind === 'private') && (message.kind === 'question' || message.kind === 'request');

  if (mustAnswer) {
    const act: ReasonAct = message.kind === 'request' ? 'act' : 'answer';
    // 软抑制只压语气，不压「答不答」——所以这里不往 blocks 里记（记了会被误读成被拦下）
    return mk(act, `被点名 + ${message.kind === 'request' ? '明确让做事' : '直接提问'} → 必须接，深夜也接`, {
      tone: 'brief',
      withMemory: owner === 'owner' || scene.kind === 'private',
    });
  }

  // ⑦ 挂在空中的问题还没答，她别再追（openLoops 硬闸）
  if (openLoops > 0 && signals.selfSpokeLast) {
    return mk('hold', `还有 ${openLoops} 个我抛出去的问题没答，这轮先不追`, { tone: 'brief' });
  }

  // ⑧ 三道打扰抑制（主人红线）
  if (budget.quiet) {
    blocks.push('quiet');
    return mk('silent', '安静时段（深夜红线），不主动凑热闹', { tone: 'brief' });
  }
  if (ignoredStreak >= cfg.ignoredLimit) {
    blocks.push('ignored');
    return mk('silent', `连续 ${ignoredStreak} 次没人接，收回主动`, { tone: 'brief' });
  }
  if (actsToday >= actsMax) {
    blocks.push('budget');
    return mk('silent', `今天已经主动凑了 ${actsToday} 次（上限 ${actsMax}）`, { tone: 'brief' });
  }

  // ⑨ 群里没被点名的闲聊：门槛更高，没到线就当没看见
  if (!scene.addressed && scene.kind !== 'private') {
    if (confidence < cfg.minConfidenceUnaddressed) {
      blocks.push('not-mine');
      return mk('silent', `群里闲聊没点名，置信 ${confidence.toFixed(2)} < ${cfg.minConfidenceUnaddressed}`, { tone: 'brief' });
    }
  }

  // ⑩ 聊太久了，该收（不是不理，是这轮别再加话）
  if (engagedTurns >= cfg.engagedLimit) {
    blocks.push('too-long');
    return mk('hold', `本会话已经 ${engagedTurns} 轮，这轮让位`, { tone: 'brief' });
  }

  // ⑪ 她刚说完一长段
  if (signals.selfSpokeLast && message.kind !== 'question') {
    return mk('hold', '我上一句刚说完，等对方开口', { tone: 'brief' });
  }

  // ⑫ 到门槛才开口；没到就 silent，但保留 confidence 供复盘
  const need = scene.addressed ? cfg.minConfidenceAddressed : cfg.minConfidenceUnaddressed;
  if (confidence < need) {
    blocks.push('low-confidence');
    return mk('silent', `置信 ${confidence.toFixed(2)} < ${need}`, { tone: 'brief' });
  }

  // ack / ending 这类只需要一个字，不需要翻记忆
  if (message.kind === 'ack' || message.kind === 'ending') {
    return mk('answer', `${message.kind} 类，简短应一声就够`, { tone: 'brief' });
  }

  return mk('answer', `到门槛了（${confidence.toFixed(2)} ≥ ${need}），正常接`, {
    tone: ignoreQuietTone(budget) ? 'soft' : 'normal',
    withMemory: owner === 'owner' || scene.kind === 'private',
  });
}

/** 深夜或刚被冷落时，语气收一点（判断逻辑不变，只是别太热闹） */
function ignoreQuietTone(budget: ReasonBudget): boolean {
  return Boolean(budget.quiet) || num(budget.ignoredStreak, 0) > 0;
}

// ── 状态推进 ─────────────────────────────────────────────────

export interface ReasonState {
  /** 今天（本地日期 YYYY-MM-DD） */
  day: string;
  /** 今天主动凑热闹几次 */
  actsToday: number;
  /** 连续几次开口没人接（被冷落） */
  ignoredStreak: number;
  /** 最近她说过的话（回声闸用，只留尾部） */
  recentSelf: string[];
}

export const EMPTY_REASON_STATE: ReasonState = { day: '', actsToday: 0, ignoredStreak: 0, recentSelf: [] };

function localDay(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export { localDay };

/** 她真的接了 / 真的主动说了 → 记一次，并把自己这句收进回声窗口 */
export function applySpoke(state: ReasonState, text: string, now: number, opts: { proactive?: boolean } = {}): ReasonState {
  const day = localDay(now);
  const sameDay = state.day === day;
  return {
    day,
    actsToday: (sameDay ? num(state.actsToday, 0) : 0) + (opts.proactive ? 1 : 0),
    ignoredStreak: 0,
    recentSelf: [...(state.recentSelf || []), String(text || '')].filter(Boolean).slice(-8),
  };
}

/**
 * 她开了口但没人接 → 冷落计数 +1。
 * 这是「被冷落怎么退」的唯一入口：streak 涨到 `ignoredLimit`，上一层的 `decideReason`
 * 就会把这些话压成 `silent`，不需要另写一套退避定时器。
 */
export function applyIgnored(state: ReasonState, now: number): ReasonState {
  return { ...state, day: localDay(now), ignoredStreak: num(state.ignoredStreak, 0) + 1 };
}

/** 对方接话了 → 冷落清零（不清主动次数，那一天照旧算） */
export function applyReplied(state: ReasonState, now: number): ReasonState {
  return { ...state, day: localDay(now), ignoredStreak: 0 };
}

// ── 自检 ─────────────────────────────────────────────────────

export interface ReasonProbe {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

/**
 * 自检：不需要 Coo 运行时，纯逻辑验证。
 * 每一项都是一个「这条行为对不对」的断言，方便挂面板或跑单测。
 */
export function probe(): ReasonProbe {
  const checks: ReasonProbe['checks'] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const at = (h: number, m: number) => new Date(2026, 9, 29, h, m).getTime();
  const now = at(20, 0);

  const priv: ReasonScene = { kind: 'private', addressed: true, speaker: 'owner' };
  const grp: ReasonScene = { kind: 'group', addressed: false, speaker: 'member' };

  // 1. 隐私闸最优先：被点名也不答
  const r1 = decideReason({ now, scene: priv, message: { text: '你还记得我上次说的吗', kind: 'question' }, signals: { privacyBlocked: true } });
  add('隐私闸优先', r1.act === 'silent' && r1.blocks.includes('privacy'), r1.act + '/' + r1.blocks.join(','));

  // 2. 深夜 + 被点名 → 仍然答
  const r2 = decideReason({ now, scene: priv, message: { text: '在吗', kind: 'question' }, budget: { quiet: true } });
  add('深夜被点名也答', r2.act === 'answer' && r2.tone === 'brief', r2.act + '/' + r2.tone);

  // 3. 深夜 + 群里没点名 → 不说话
  const r3 = decideReason({ now, scene: grp, message: { text: '这游戏真难啊', kind: 'statement' }, budget: { quiet: true } });
  add('深夜不凑热闹', r3.act === 'silent' && r3.blocks.includes('quiet'), r3.act + '/' + r3.blocks.join(','));

  // 4. 连续被冷落 → 收回主动
  const r4 = decideReason({ now, scene: grp, message: { text: '这游戏真难啊', kind: 'statement' }, budget: { ignoredStreak: 2 } });
  add('被冷落就收回', r4.act === 'silent' && r4.blocks.includes('ignored'), r4.act + '/' + r4.blocks.join(','));

  // 5. 主动次数用满
  const r5 = decideReason({ now, scene: grp, message: { text: '这游戏真难啊', kind: 'statement' }, budget: { actsToday: 6, actsMax: 6 } });
  add('频率上限', r5.act === 'silent' && r5.blocks.includes('budget'), r5.act + '/' + r5.blocks.join(','));

  // 6. 群里闲聊没点名：低置信 → 不管
  const r6 = decideReason({ now, scene: grp, message: { text: '今天好热', kind: 'statement' } });
  add('群闲聊不管', r6.act === 'silent' && r6.blocks.includes('not-mine'), r6.act + '/' + r6.blocks.join(','));

  // 7. 空消息
  const r7 = decideReason({ now, scene: grp, message: { text: '。。。', kind: 'empty' } });
  add('空消息', r7.act === 'silent' && r7.blocks.includes('empty'), r7.act + '/' + r7.blocks.join(','));

  // 8. 回声
  const r8 = decideReason({
    now, scene: priv, message: { text: '今天的鱼脑测试全绿了', kind: 'statement' },
    signals: { recentSelf: ['今天的鱼脑测试全绿了'], engagedTurns: 3 },
  });
  add('回声不复读', r8.act === 'silent' && r8.blocks.includes('echo'), r8.act + '/' + r8.blocks.join(','));

  // 9. 挂在空中的问题 → hold，不追
  const r9 = decideReason({
    now, scene: grp, message: { text: '随便说点什么', kind: 'statement' },
    signals: { openLoops: 2, selfSpokeLast: true },
  });
  add('不追未答的问题', r9.act === 'hold', r9.act + '/' + r9.blocks.join(','));

  // 10. 归属：群友的欲望不是她的
  add('归属分档', attribute(grp) === 'member' && attribute({ kind: 'private', addressed: true, speaker: 'owner' }) === 'owner', 'member / owner');

  // 11. 置信度：主人直接提问应高于路人闲聊
  const cOwner = scoreConfidence(priv, { text: '帮我看看这个', kind: 'request' });
  const cMember = scoreConfidence(grp, { text: '今天好热', kind: 'statement' });
  add('置信度有区分', cOwner > cMember && cOwner <= CONFIDENCE_CAP, `${cOwner.toFixed(2)} > ${cMember.toFixed(2)}`);

  // 12. 状态推进：主动一次 +1，被冷落 +1，被回清零
  let st = applySpoke({ ...EMPTY_REASON_STATE }, '我说了一句', now, { proactive: true });
  st = applyIgnored(st, now);
  const st2 = applyReplied(st, now);
  add('状态推进', st.actsToday === 1 && st.ignoredStreak === 1 && st2.ignoredStreak === 0,
    `acts=${st.actsToday} streak=${st.ignoredStreak}→${st2.ignoredStreak}`);
  add('回声窗口有上限', st.recentSelf.length <= 8, String(st.recentSelf.length));

  return { ok: checks.every((c) => c.ok), checks };
}
