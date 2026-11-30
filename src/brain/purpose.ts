/**
 * 鱼脑 ①：主动找我（purpose）
 *
 * 思路来自 SurfCore 的 `purpose-engine.js`（2284 行纯函数）：
 *   注意力 → 需求 → 目标假设 → 情绪 → 行动 → 驱动
 * 但我们不照搬它那套「关键词命中 + 随机抽样」——它没有真记忆，只能靠词表猜。
 * 我们有一整个鱼脑（L1 碎片 + L2 命题 + 媒体记忆 + 身份册），素材是**真的**。
 *
 * 三个关键区别：
 *   1. 素材来自记忆层（`collectMaterials` 读 entries），不是关键词模板
 *   2. 触发时机由「上次说话多久 + 有没有新鲜事 + 有没有没说完的事」决定，不由随机数
 *   3. 输出「想说什么方向 + 为什么」，不输出句子 —— 句子交给模型生成，我们不预设话术
 *      （预设话术会变成「她每天准点问同一句话」，比不说话更假）
 *
 * 约定（见 `src/brain/README.md`）：
 *   - 零外部依赖，只 import `node:*` 与 `../memory/*`
 *   - 纯函数优先，状态外置（`PurposeState` 由调用方持久化到 `purpose-state.json`）
 *   - 自带 `probe()` 自检
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// ── 类型 ─────────────────────────────────────────────────────

/** 九种需要（借 SurfCore 的分类，够用且不玄） */
export type Need = 'play' | 'learn' | 'install' | 'connect' | 'care' | 'share' | 'identity' | 'create' | 'consume';

/** 六种行动 */
export type Action = 'share' | 'ask' | 'invite' | 'confide' | 'follow' | 'curiosity';

/** 十种情绪（粗粒度，够选语气不够做心理分析） */
export type Emotion = 'curious' | 'excited' | 'lonely' | 'envious' | 'worried' | 'proud' | 'affectionate' | 'bored' | 'amused' | 'content';

/** 一条可以拿来开口的素材 */
export interface Material {
  /** 来源 id（记忆 id / 媒体 id / 事件 cursor） */
  id: string;
  kind: 'memory' | 'media' | 'unfinished';
  /** 素材正文（会给模型看，所以是命题或摘要，不是原句） */
  text: string;
  /** 这条素材偏向哪种需要 */
  need: Need;
  /** 0~1，越大越值得提 */
  salience: number;
  /** 素材时间 */
  at: string;
}

/** 她「想说话」的一个候选方案 */
export interface PurposeIntent {
  need: Need;
  action: Action;
  emotion: Emotion;
  /** 为什么要开口（给日志和调试看，不给模型） */
  why: string;
  /** 拿什么开口 */
  material: Material | null;
  /** 有多想说 0~1 */
  urge: number;
}

/** 持久化状态 */
export interface PurposeState {
  /** 上次真的开口的时间 */
  lastFireAt: number;
  /** 上次开口选的 need */
  lastFireNeed: Need | null;
  /** 今天（本地日期 YYYY-MM-DD） */
  day: string;
  /** 今天已经开口几次 */
  fireCountToday: number;
  /** 今天已经用过的素材 id（避免反复提同一件事） */
  usedToday: string[];
  /** 连续尝试失败次数（有素材但被压住的次数，用来做退避） */
  attempts: number;
  /** 上次尝试时间 */
  lastAttemptAt: number;
}

export interface PurposeConfig {
  enabled: boolean;
  /** 主人的 QQ（判断「主人多久没说话」用） */
  ownerQq: string;
  /** 两次开口的最短间隔 */
  gapMinMs: number;
  /** 超过这个间隔就「很想说话」 */
  gapMaxMs: number;
  /** 每天最多几次 */
  dailyMax: number;
  /** 安静时段起（本地时间 HH:MM） */
  quietStart: string;
  /** 安静时段止 */
  quietEnd: string;
  /** 多久没任何消息算「闲着」（闲着才容易想说话） */
  idleThresholdMs: number;
  /** 素材至少几条才允许开口 */
  minMaterials: number;
  /** 一次最多考虑几个候选 */
  maxCandidates: number;
  /**
   * 冲动达到多少才允许真的开口（0~1）。
   * 2026-11-11 加：主人说"主动找我说话有点生硬"，把写死的 0.45 提成可配的 0.6 ——
   * 频率降下来，能开的口都是"真的有话说"的那种。
   */
  urgeThreshold?: number;
}

export const DEFAULT_PURPOSE_CONFIG: PurposeConfig = {
  enabled: true,
  ownerQq: '',
  gapMinMs: 2.5 * 3600 * 1000,
  gapMaxMs: 5 * 3600 * 1000,
  dailyMax: 4,
  // 安静时段（2026-10-29 04:0x 主人拍板改成「按数据」）：
  // 38 号拆解用 976 条消息统计出主人 00–04 点占 35%、05–07 点≈0% ——
  // 真正该闭嘴的是凌晨 5 点到早上 7 点半，不是「一到 23:30 就当人睡了」。
  // 原默认 23:30~08:30 的代价写在 44 号文档 §2.7：会把主人最活跃的凌晨段整段砍掉。
  // ⚠️ 这是 ⑧reason 与 ⑩play 的**单一真源**，改这里不要另开一套键。
  quietStart: '05:00',
  quietEnd: '07:30',
  idleThresholdMs: 30 * 60 * 1000,
  minMaterials: 2,
  maxCandidates: 6,
  // 2026-11-11：开口门槛 0.45 → 0.6（主人嫌生硬）；线上真值在 config.json 的 brain.purpose
  urgeThreshold: 0.6,
};

export const EMPTY_STATE: PurposeState = {
  lastFireAt: 0,
  lastFireNeed: null,
  day: '',
  fireCountToday: 0,
  usedToday: [],
  attempts: 0,
  lastAttemptAt: 0,
};

export const NEED_LABELS: Record<Need, string> = {
  play: '玩', learn: '学', install: '装', connect: '陪', care: '关心',
  share: '分享', identity: '自我', create: '创作', consume: '体验',
};

export const ACTION_LABELS: Record<Action, string> = {
  share: '分享', ask: '索取', invite: '邀请', confide: '倾诉', follow: '追问', curiosity: '好奇',
};

export const EMOTION_LABELS: Record<Emotion, string> = {
  curious: '好奇', excited: '兴奋', lonely: '寂寞', envious: '羡慕',
  worried: '担心', proud: '得意', affectionate: '亲近', bored: '无聊',
  amused: '好笑', content: '平静',
};

// ── 词表：只用来给素材打 need 标签，不用于生成句子 ──────────

const NEED_WORDS: Record<Need, string[]> = {
  play: ['游戏', '玩', '联机', '开黑', '副本', '抽卡', 'steam', '博德', '饥荒', '攻略', 'mod', '皮肤', 'boss', '构筑'],
  learn: ['教程', '原理', '解析', '知识', '论文', '科普', '技巧', '拆解', '机制', '为什么', '怎么做到', '实验'],
  install: ['插件', '安装', '配置', '部署', '工具', '软件', '更新', '扩展', '源码', 'dsh', '装好', '装上'],
  connect: ['主人', '陪', '寂寞', '孤独', '抱', '喜欢', '爱', '一起', '聊天', '晚安', '早安', '想你', '记得'],
  care: ['面试', '考试', '加班', '累', '生病', '医院', '压力', '难过', '开心', '吃饭', '睡觉', '休息', '注意'],
  share: ['好笑', '离谱', '可爱', '好看', '梗', '笑死', '分享', '给你看', '有趣', '震撼', '绝了', '弹幕'],
  identity: ['ai', '机器人', '意识', '记忆', '自我', '是谁', '小肥鱼', '小助手', '模型', '人格', '灵魂', '鱼脑'],
  create: ['写文', '画画', '二创', '剪辑', '编曲', '做视频', '手工', '创作', '拍'],
  consume: ['想吃', '想喝', '想买', '想去', '展览', '店', '旅行', '门票', '礼物', '好吃', '好喝'],
};

/** 给一段文本打 need 标签（可能多个，按命中次数降序） */
export function needsOfText(text: string): Need[] {
  const t = String(text || '').toLowerCase();
  if (!t) return [];
  const hits: Array<[Need, number]> = [];
  for (const [need, words] of Object.entries(NEED_WORDS) as Array<[Need, string[]]>) {
    let n = 0;
    for (const w of words) if (t.includes(w)) n++;
    if (n > 0) hits.push([need, n]);
  }
  hits.sort((a, b) => b[1] - a[1]);
  return hits.map((h) => h[0]);
}

// ── 时间工具 ─────────────────────────────────────────────────

/** 'HH:MM' → 当天第几分钟 */
export function clockMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return -1;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return -1;
  return h * 60 + mi;
}

/** 本地日期 YYYY-MM-DD */
export function localDay(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 当前是否在安静时段（支持跨午夜） */
export function inQuietHours(now: number, cfg: Pick<PurposeConfig, 'quietStart' | 'quietEnd'>): boolean {
  const a = clockMinutes(cfg.quietStart);
  const b = clockMinutes(cfg.quietEnd);
  if (a < 0 || b < 0 || a === b) return false;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  return a < b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}

// ── 素材收集 ─────────────────────────────────────────────────

export interface CollectInput {
  /** 记忆条目（含 L1/L2/媒体，只要能拿到 id/text/t/region/batch） */
  entries: Array<{ id: string; text: string; t?: string; region?: string; batch?: string; level?: string; weight?: number; src?: { chat?: string; speaker?: string } }>;
  now: number;
  cfg: Pick<PurposeConfig, 'ownerQq' | 'maxCandidates'>;
  /** 已经用过的素材 id */
  used?: string[];
  /** 只考虑这么多天内的记忆 */
  lookbackDays?: number;
}

/**
 * 从记忆里挑「今天可以拿来开口」的素材。
 *
 * 优先级：新鲜的 > 和主人有关的 > 有细节的（media/命题）> 一般的。
 * 全部已经用过的会被排除；同 need 最多保留 2 条，保证多样性。
 */
export function collectMaterials(input: CollectInput): Material[] {
  const { entries, now, cfg } = input;
  const lookback = (input.lookbackDays ?? 3) * 86400 * 1000;
  const used = new Set(input.used ?? []);
  const out: Material[] = [];

  for (const e of entries) {
    if (!e?.id || !e?.text) continue;
    if (used.has(e.id)) continue;
    const at = String(e.t || '');
    const ts = at ? Date.parse(at) : NaN;
    const age = Number.isFinite(ts) ? now - ts : Infinity;
    if (age > lookback || age < 0) continue;

    const needs = needsOfText(e.text);
    const need: Need = needs[0] ?? 'connect';

    // 新鲜度：按「半衰期 6 小时」指数衰减（2026-11-11 修）。
    // 旧写法 `age < 86400*1000 ? 1.0`：12 小时前的旧指令和十分钟前的话同分，
    // 重启后立刻拿旧话题开口（11-11 15:37 那次「换构图」事故就是这么来的）。
    // 现在：0h→1.0、6h→0.50、12h→0.25、24h→0.06，最低 0.05。
    const fresh = Math.max(0.05, Math.pow(0.5, age / (6 * 3600 * 1000)));

    // 和主人相关加分
    const isOwner = String(e.src?.chat || '').startsWith('private:') && String(e.src?.chat || '').includes(cfg.ownerQq);
    const ownerBoost = isOwner ? 0.25 : 0;

    // 形态加分：媒体记忆（看过什么）比碎片更适合开口；命题比原句更适合
    // 注意：不能拿 region==='episode' 判媒体 —— L1 里大半对话片段也是 episode，
    // 之前用 `batch==='media' || region==='episode'` 把普通聊天记录误判成「看过的视频」。
    const isMedia = e.batch === 'media';
    const isProp = /^[pb]_\d{8}_/.test(e.id);
    const formBoost = isMedia ? 0.2 : isProp ? 0.1 : 0;

    // 噪音过滤：纯图片/表情/blob 占位没有可以开口的内容
    const raw = String(e.text);
    const stripped = raw
      .replace(/\[图片[^\]]*\]/g, '')
      .replace(/\[表情[^\]]*\]/g, '')
      .replace(/\[blob[^\]]*\]/g, '')
      .replace(/\[图片：([^\]]*)\]/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (stripped.length < 12 || /^(引用\s*)?[\s:：]*$/.test(stripped)) continue;

    // 太短的信息不值得单独开口（和 SurfCore 的「少于 6 字符 −12」同思路）
    const len = stripped.length;
    const lenScore = Math.min(1, len / 80);

    const salience = Math.max(0, Math.min(1, fresh * 0.45 + ownerBoost + formBoost + lenScore * 0.3));
    out.push({
      id: e.id,
      kind: isMedia ? 'media' : 'memory',
      text: stripped.slice(0, 200),
      need,
      salience,
      at,
    });
  }

  // 按 salience 降序，同 need 最多 2 条
  out.sort((a, b) => b.salience - a.salience);
  const perNeed = new Map<Need, number>();
  const picked: Material[] = [];
  for (const m of out) {
    const n = perNeed.get(m.need) ?? 0;
    if (n >= 2) continue;
    perNeed.set(m.need, n + 1);
    picked.push(m);
    if (picked.length >= cfg.maxCandidates) break;
  }
  return picked;
}

// ── 决策 ─────────────────────────────────────────────────────

export interface EvaluateInput {
  now: number;
  cfg: PurposeConfig;
  state: PurposeState;
  materials: Material[];
  /** 主人的最后一条消息时间（0 = 不知道） */
  lastOwnerMsgAt: number;
  /** 她最后一次说话时间（0 = 不知道） */
  lastSelfMsgAt: number;
}

export interface EvaluateResult {
  fire: boolean;
  /** 不开口的原因（fire=false 时有值，给日志用） */
  blockedBy: 'disabled' | 'quiet' | 'daily-max' | 'too-soon' | 'busy' | 'no-material' | 'urge-low' | null;
  intent: PurposeIntent | null;
  urge: number;
  why: string;
}

/**
 * 要不要主动开口。
 *
 * urge 由三部分合成：
 *   间隔冲动（离上次开口越久越想）
 *   素材冲动（有好东西想给她看）
 *   闲置冲动（她安静太久了）
 * 再乘上时段权重（深夜/清晨压低）。
 */
export function evaluatePurposeTick(input: EvaluateInput): EvaluateResult {
  const { now, cfg, state, materials } = input;
  const base: EvaluateResult = { fire: false, blockedBy: null, intent: null, urge: 0, why: '' };

  if (!cfg.enabled) return { ...base, blockedBy: 'disabled', why: '功能关着' };
  if (inQuietHours(now, cfg)) return { ...base, blockedBy: 'quiet', why: `安静时段 ${cfg.quietStart}~${cfg.quietEnd}` };

  const day = localDay(now);
  const countToday = state.day === day ? state.fireCountToday : 0;
  if (countToday >= cfg.dailyMax) return { ...base, blockedBy: 'daily-max', why: `今天已经开口 ${countToday} 次（上限 ${cfg.dailyMax}）` };

  // 距上次开口：不足最小值直接否；超过最大值算「很想」
  const sinceFire = state.lastFireAt ? now - state.lastFireAt : Infinity;
  if (sinceFire < cfg.gapMinMs) {
    const leftMin = Math.ceil((cfg.gapMinMs - sinceFire) / 60000);
    return { ...base, blockedBy: 'too-soon', why: `距上次开口 ${Math.floor(sinceFire / 60000)} 分钟，还要等 ${leftMin} 分钟` };
  }

  // 她或主人刚说过话 → 不打断
  const lastAny = Math.max(input.lastOwnerMsgAt || 0, input.lastSelfMsgAt || 0);
  if (lastAny && now - lastAny < cfg.idleThresholdMs) {
    return { ...base, blockedBy: 'busy', why: `最近 ${Math.floor((now - lastAny) / 60000)} 分钟内有对话，不插话` };
  }

  if (materials.length < cfg.minMaterials) {
    return { ...base, blockedBy: 'no-material', why: `素材只有 ${materials.length} 条（至少 ${cfg.minMaterials}）` };
  }

  // 三个冲动合成
  const gapScore = Number.isFinite(sinceFire) ? Math.min(1, sinceFire / cfg.gapMaxMs) : 1;
  // lastAny=0 只说明「刚启动、事件还没回填」，不代表她安静了很久。
  // 旧写法给满分 1 → 重启后 idleScore 顶满、busy 闸失效，开机 4 秒就开口（2026-11-11 事故）。
  const idleScore = lastAny ? Math.min(1, (now - lastAny) / (cfg.gapMaxMs * 1.5)) : 0.3;
  const best = materials[0];
  const materialScore = best.salience;
  const urge = Math.max(0, Math.min(1, gapScore * 0.45 + idleScore * 0.25 + materialScore * 0.30));

  // 门槛可配（2026-11-11：主人要求降低开口频率与强度，默认 0.45 → 0.6）
  const urgeThreshold = typeof cfg.urgeThreshold === 'number' ? cfg.urgeThreshold : 0.45;
  if (urge < urgeThreshold) {
    return { ...base, urge, blockedBy: 'urge-low', why: `冲动 ${urge.toFixed(2)} 不到 ${urgeThreshold.toFixed(2)}` };
  }

  // 选行动：主人相关 → 关心/追问；媒体 → 分享；其他 → 好奇
  const action: Action = best.need === 'care' || best.need === 'connect'
    ? 'ask'
    : best.kind === 'media'
      ? 'share'
      : 'curiosity';

  // 选情绪：需求 → 情绪的最简映射（够选语气就行，不做心理建模）
  const emotion: Emotion =
    best.need === 'care' ? 'worried'
      : best.need === 'connect' ? 'affectionate'
        : best.need === 'play' ? 'excited'
          : best.need === 'share' ? 'amused'
            : best.need === 'identity' ? 'proud'
              : best.need === 'learn' || best.need === 'install' ? 'curious'
                : 'content';

  return {
    fire: true,
    blockedBy: null,
    urge,
    why: `间隔 ${Number.isFinite(sinceFire) ? Math.floor(sinceFire / 60000) + ' 分钟' : '未知'} × 闲置 + 素材「${best.text.slice(0, 20)}…」`,
    intent: { need: best.need, action, emotion, why: base.why, material: best, urge },
  };
}

/** 真的开口之后，更新状态（不调就永远不会推进） */
export function applyFired(state: PurposeState, intent: PurposeIntent, now: number): PurposeState {
  const day = localDay(now);
  const sameDay = state.day === day;
  return {
    lastFireAt: now,
    lastFireNeed: intent.need,
    day,
    fireCountToday: (sameDay ? state.fireCountToday : 0) + 1,
    usedToday: [...(sameDay ? state.usedToday : []), intent.material?.id ?? ''].filter(Boolean).slice(-40),
    attempts: 0,
    lastAttemptAt: now,
  };
}

/** 决定了但没发（比如被上层否决），记一次尝试，用来退避 */
export function applySkipped(state: PurposeState, now: number): PurposeState {
  return { ...state, attempts: (state.attempts ?? 0) + 1, lastAttemptAt: now };
}

// ── 状态持久化 ───────────────────────────────────────────────

export function loadState(file: string): PurposeState {
  if (!existsSync(file)) return { ...EMPTY_STATE };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PurposeState>;
    return { ...EMPTY_STATE, ...raw, usedToday: Array.isArray(raw.usedToday) ? raw.usedToday : [] };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export function saveState(file: string, state: PurposeState): boolean {
  try {
    writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

// ── 自检 ─────────────────────────────────────────────────────

export interface PurposeProbe {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

/**
 * 自检：不需要任何外部数据，纯逻辑验证。
 * 返回每一项是否通过，方便挂在 webUi 上或跑单测。
 */
export function probe(): PurposeProbe {
  const checks: PurposeProbe['checks'] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  // 1. 时段解析
  add('clockMinutes', clockMinutes('23:30') === 1410 && clockMinutes('08:05') === 485, `${clockMinutes('23:30')} / ${clockMinutes('08:05')}`);

  // 2. 跨午夜安静时段
  const q = { quietStart: '23:30', quietEnd: '08:30' };
  const at = (h: number, m: number) => new Date(2026, 9, 29, h, m).getTime();
  add('安静时段跨午夜', inQuietHours(at(23, 45), q) && inQuietHours(at(7, 0), q) && !inQuietHours(at(12, 0), q), '23:45 安静 / 07:00 安静 / 12:00 不安静');

  // 3. need 打标
  const ns = needsOfText('这个 Boss 打不动，附魔强化叠了');
  add('needsOfText', ns[0] === 'play', `命中 ${ns.join(',')}`);

  // 4. 素材收集：太短被丢 / 同 need 限 2 条
  const now = at(20, 0);
  const mk = (id: string, text: string, hoursAgo: number) => ({ id, text, t: new Date(now - hoursAgo * 3600 * 1000).toISOString() });
  const mats = collectMaterials({
    entries: [
      mk('a', '短', 1),
      mk('b', '玩了个游戏叫博德之门3，附伤机制看懂了', 1),
      mk('c', '又玩了个游戏叫饥荒联机版，跟博德不一样', 2),
      mk('d', '玩了第三个游戏，是三国杀', 3),
    ],
    now,
    cfg: { ownerQq: '10000', maxCandidates: 6 },
  });
  add('同 need 限 2 条', mats.filter((m) => m.need === 'play').length <= 2, `得 ${mats.length} 条，play ${mats.filter((m) => m.need === 'play').length} 条`);

  // 5. 决策：功能关 → disabled
  const r1 = evaluatePurposeTick({ now, cfg: { ...DEFAULT_PURPOSE_CONFIG, enabled: false }, state: { ...EMPTY_STATE }, materials: mats, lastOwnerMsgAt: 0, lastSelfMsgAt: 0 });
  add('功能关着', r1.fire === false && r1.blockedBy === 'disabled', String(r1.blockedBy));

  // 6. 决策：刚开口过 → too-soon
  const r2 = evaluatePurposeTick({
    now,
    cfg: { ...DEFAULT_PURPOSE_CONFIG, idleThresholdMs: 0 },
    state: { ...EMPTY_STATE, lastFireAt: now - 60 * 1000 },
    materials: mats,
    lastOwnerMsgAt: 0,
    lastSelfMsgAt: 0,
  });
  add('刚开口过', r2.fire === false && r2.blockedBy === 'too-soon', String(r2.blockedBy));

  // 7. 决策：素材够 + 隔很久 + 没人说话 → 应该开口
  const r3 = evaluatePurposeTick({
    now,
    cfg: { ...DEFAULT_PURPOSE_CONFIG, idleThresholdMs: 0 },
    state: { ...EMPTY_STATE, lastFireAt: now - DEFAULT_PURPOSE_CONFIG.gapMaxMs - 1000 },
    materials: mats,
    lastOwnerMsgAt: now - 3 * 3600 * 1000,
    lastSelfMsgAt: now - 3 * 3600 * 1000,
  });
  add('该开口时会开口', r3.fire === true && !!r3.intent, r3.fire ? `need=${r3.intent?.need} urge=${r3.urge.toFixed(2)}` : `blockedBy=${r3.blockedBy}`);

  // 8. 状态推进：一天最多 dailyMax
  let st: PurposeState = { ...EMPTY_STATE };
  for (let i = 0; i < DEFAULT_PURPOSE_CONFIG.dailyMax + 1; i++) {
    st = applyFired(st, { need: 'play', action: 'share', emotion: 'excited', why: '', material: mats[0] ?? null, urge: 0.9 }, now);
  }
  const r4 = evaluatePurposeTick({ now, cfg: { ...DEFAULT_PURPOSE_CONFIG, idleThresholdMs: 0 }, state: st, materials: mats, lastOwnerMsgAt: 0, lastSelfMsgAt: 0 });
  add('每日上限', r4.fire === false && r4.blockedBy === 'daily-max', `开口 ${st.fireCountToday} 次后 blockedBy=${r4.blockedBy}`);

  return { ok: checks.every((c) => c.ok), checks };
}
