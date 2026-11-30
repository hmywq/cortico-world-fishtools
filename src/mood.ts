/**
 * mood.ts —— 「心光」：心情/状态的事件驱动层（2026-10-31，mood-builder）
 *
 * 主循环八格第②格。桌宠要的是「事件驱动 + 按时间衰减 + 兜底」：
 *   · 有新事件（主人新消息 / 她自己写的感受事件 / 工具动作）就重算，不死等缓存；
 *   · 最近事件权重高、越旧越衰减（半衰期衰减）；
 *   · 有感受事件时感受优先（她主动写的感受压过主人消息和工具流水）；
 *   · 永远不整格空着：推不出也有兜底文案。
 *
 * 定位（与 memory/moodderive.ts 的分工）：
 *   moodderive 从「鱼脑条目 + 识海点」累积长期心情（读库、零 token、结果 null 就明说没数据）；
 *   这里只吃「事件流 + 当前心情」，算即时、可衰减、可兜底的一格，是 moodderive 的
 *   事件驱动前馈层，不是替代它。
 *
 * 硬规矩：
 *   · 纯函数：不读盘、不写盘、不碰 world.ts、不注册工具，只导出可被 world.ts 接线用的函数；
 *   · 不 `as any`；
 *   · 兜底函数对任意输入都返回一句非空的人话，绝不空。
 */

export type MoodKind = 'negative' | 'positive' | 'neutral';

/** 事件类别：主人消息 / 她自己的感受事件 / 工具动作 */
export type MoodEventKind = 'owner' | 'feeling' | 'tool';

/** 一条事件（谁、什么时间、哪类；情绪信息可选但建议给） */
export type MoodEvent = {
  /** 类别 */
  kind: MoodEventKind;
  /** 时间：epoch 毫秒 或 ISO 字符串 */
  at: number | string;
  /** 谁：如「主人」「她自己」或工具名（可选，用于依据） */
  who?: string;
  /** 情绪标签（难过/开心/…）；给了就优先当标签 */
  mood?: string;
  /** 情绪正负 -1..1（负数=负面，正数=正面）；给了就以它为准 */
  valence?: number;
  /** 唤醒 0..1（越兴奋越重） */
  arousal?: number;
  /** 一句话（可选，兜底/依据用） */
  text?: string;
};

/** 当前心情状态（上一次算出来的结果，用来做衰减延续） */
export type MoodState = {
  /** 当前心情标签；还没有就 null */
  mood: string | null;
  /** 0..1 强度 */
  intensity: number;
  /** 分类 */
  kind: MoodKind | null;
  /** 该状态的时间戳（epoch 毫秒） */
  at: number;
};

/** 衰减参数（都可选，全部给默认值） */
export type MoodDecay = {
  /** 半衰期（毫秒），默认 12 小时 */
  halfLifeMs?: number;
  /** 时间窗（毫秒），只算最近这么久的事件，默认 24 小时 */
  windowMs?: number;
  /** 感受事件权重倍数，默认 2.0（她主动写的感受更重） */
  feelingWeight?: number;
  /** 主人消息权重，默认 1.0 */
  ownerWeight?: number;
  /** 工具动作权重，默认 0.4（流水不该主导心情） */
  toolWeight?: number;
  /** 低于这个强度就视为「没情绪」，默认 0.1 */
  minIntensity?: number;
  /** 最多取多少条事件，默认 64（调用方给「最近 N 条」，这里再兜一道） */
  maxEvents?: number;
  /** 现在的时刻（测试用），默认 Date.now() */
  now?: number;
};

/** 事件驱动心情的产出 */
export type MoodResult = {
  /** 心情标签（永远非空；推不出来是「说不上来」） */
  mood: string;
  /** 分类 */
  kind: MoodKind;
  /** 0~1 强度 */
  intensity: number;
  /** 兜底文案（永远非空，能直接放进八格） */
  fallback: string;
  /** 是不是由事件驱动出来的（false = 纯兜底/衰减到空） */
  driven: boolean;
  /** 用了哪些事件（按权重降序，最多 3 条） */
  evidence: Array<{ who: string; kind: MoodEventKind; mood: string; weight: number }>;
  /** 参与了的事件条数 */
  sampled: number;
};

/** 情绪词库（只做本地规则映射，不调模型） */
const NEG = ['难过', '委屈', '焦虑', '生气', '累', '怕', '难受', '烦', '失望', '孤独', '心酸'];
const POS = ['开心', '心动', '安心', '高兴', '喜欢', '期待', '幸福', '踏实', '暖', '甜'];
const NEU = ['平静', '安静', '安稳', '说不上来', '没感觉'];

/** 打过分的内部事件（不导出） */
type Scored = {
  ev: MoodEvent;
  at: number;
  v: number;
  a: number;
  w: number;
  label: string;
  who: string;
};

/** 把未知值压进 [lo,hi]；不是有限数就用默认值。 */
function bounded(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/** 兼容 epoch 毫秒 / ISO 字符串；解析不了返回 0。 */
function toMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  const t = Date.parse(String(v ?? '').trim());
  return Number.isNaN(t) ? 0 : t;
}

/** 半衰期衰减：dt=0 → 1，dt=一个半衰期 → 0.5。 */
function decay(dtMs: number, halfLifeMs: number): number {
  if (dtMs <= 0) return 1;
  const hl = Math.max(60_000, halfLifeMs || 0);
  return Math.pow(0.5, dtMs / hl);
}

/** 情绪标签 → 分类；不认识返回 null。 */
export function kindOfMood(mood: string): MoodKind | null {
  const m = String(mood ?? '').trim();
  if (!m) return null;
  if (NEG.some((x) => m.includes(x))) return 'negative';
  if (POS.some((x) => m.includes(x))) return 'positive';
  if (NEU.some((x) => m.includes(x))) return 'neutral';
  return null;
}

/** 情绪标签 → 基准正负（只做方向映射，不叠加）。 */
function valenceOfMood(mood: string): number {
  const k = kindOfMood(mood);
  if (k === 'negative') return -0.6;
  if (k === 'positive') return 0.6;
  return 0;
}

/** 类别默认的「谁」。 */
function defaultWho(kind: MoodEventKind): string {
  if (kind === 'owner') return '主人';
  if (kind === 'feeling') return '她自己';
  return '工具';
}

/** 分类默认的心情标签。 */
function defaultMoodFor(kind: MoodKind): string {
  if (kind === 'negative') return '心里不太舒服';
  if (kind === 'positive') return '心情不错';
  return '平静';
}

/** 从事件里取方向值 + 唤醒度。 */
function eventSignal(ev: MoodEvent): { v: number; a: number } {
  let v: number;
  if (typeof ev.valence === 'number' && Number.isFinite(ev.valence)) {
    v = Math.max(-1, Math.min(1, ev.valence));
  } else {
    const k = kindOfMood(String(ev.mood ?? ''));
    if (k === 'negative') v = -0.6;
    else if (k === 'positive') v = 0.6;
    else if (k === 'neutral') v = 0;
    else v = ev.kind === 'owner' ? 0.2 : 0; // 主人被想起：一点很轻的正向
  }
  const a = Math.max(
    0,
    Math.min(1, typeof ev.arousal === 'number' && Number.isFinite(ev.arousal) ? ev.arousal : 0.5),
  );
  return { v, a };
}

/** 最近一条中性标签（「平静/安静/…」），没有返回 null。 */
function neutralLabel(scored: Scored[]): string | null {
  const byAt = [...scored].sort((x, y) => y.at - x.at);
  for (const s of byAt) {
    if (s.label && kindOfMood(s.label) === 'neutral') return s.label.slice(0, 20);
  }
  return null;
}

/** 挑前 3 条做依据（按权重降序）。 */
function buildEvidence(scored: Scored[]): MoodResult['evidence'] {
  return scored
    .slice()
    .sort((a, b) => b.w - a.w)
    .slice(0, 3)
    .map((s) => ({
      who: s.who,
      kind: s.ev.kind,
      mood: s.label || s.ev.kind,
      weight: Number(s.w.toFixed(3)),
    }));
}

/** 没有新事件时，把当前心情按时间衰减延续；衰减到阈值以下就返回 null。 */
function decayCurrent(
  current: MoodState | null,
  now: number,
  halfLifeMs: number,
  minIntensity: number,
): { mood: string; kind: MoodKind; intensity: number } | null {
  if (!current) return null;
  const at = toMs(current.at);
  if (!at || at > now) return null;
  const d = decay(now - at, halfLifeMs);
  const prev = Math.max(0, Math.min(1, bounded(current.intensity, 0, 1, 0)));
  const intensity = Number((prev * d).toFixed(3));
  if (intensity < minIntensity) return null;
  const kind: MoodKind =
    current.kind === 'negative' || current.kind === 'positive' ? current.kind : 'neutral';
  const mood = String(current.mood ?? '').trim() || defaultMoodFor(kind);
  return { mood: mood.slice(0, 20), kind, intensity };
}

// 2026-11-11 与 renderMoodLine 同口径：不给情绪名和分数，只说「这会儿什么状态」。
const DEFAULT_FALLBACK = '这会儿说不上来，最近没什么事，先安静待着。';

/** 从任意输入里抠一个能当标签的词；抠不出返回空串。 */
function pickLabel(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const mood = String(rec.mood ?? '').trim();
  if (mood) return mood.slice(0, 16);
  const kind = String(rec.kind ?? '').trim();
  if (kind === 'negative') return '心里不太舒服';
  if (kind === 'positive') return '心情不错';
  if (kind === 'neutral') return '平静';
  const text = String(rec.text ?? '').trim();
  if (text) return text.slice(0, 16);
  return '';
}

/**
 * 兜底函数：任何输入下都返回一句非空的合理心情描述，绝不空。
 * 给得出标签就贴着它说；给不出就用一句安稳的默认话。
 */
export function fallbackMood(input?: unknown): string {
  try {
    const label = pickLabel(input);
    if (label) return `这会儿${label}，还没什么根据，先记一笔。`;
    return DEFAULT_FALLBACK;
  } catch {
    return DEFAULT_FALLBACK;
  }
}

/**
 * 事件驱动心情：事件流 + 当前心情 + 衰减参数 → 新心情。
 *
 * 规则（按顺序）：
 *   ① 归一化 + 时间窗过滤 + 半衰期衰减，最近的权重高、越旧越淡；
 *   ② 「感受优先」：只要还有带方向的感受事件，就用它定方向，主人消息/工具流水不掺和；
 *   ③ 有方向信号 → 取负/正桶里高的那一边当分类，强度 = 方向确定性 × 质量压缩因子；
 *      太淡就落到「平静」（有信号但说不准），不硬编；
 *   ④ 有事件但全没方向（中性/弱信号）→ 平静；
 *   ⑤ 没有可用事件 → 对当前心情做衰减延续；
 *   ⑥ 什么都不剩 → 兜底，绝不空。
 */
export function deriveMoodFromEvents(
  events: readonly MoodEvent[],
  current: MoodState | null,
  params: MoodDecay = {},
): MoodResult {
  const now = bounded(params.now, 0, Number.MAX_SAFE_INTEGER, Date.now());
  const halfLifeMs = Math.max(60_000, bounded(params.halfLifeMs, 0, Number.MAX_SAFE_INTEGER, 12 * 3600_000));
  const windowMs = Math.max(60_000, bounded(params.windowMs, 0, Number.MAX_SAFE_INTEGER, 24 * 3600_000));
  const feelingWeight = Math.max(0, bounded(params.feelingWeight, 0, 100, 2));
  const ownerWeight = Math.max(0, bounded(params.ownerWeight, 0, 100, 1));
  const toolWeight = Math.max(0, bounded(params.toolWeight, 0, 100, 0.4));
  const minIntensity = Math.max(0, Math.min(1, bounded(params.minIntensity, 0, 1, 0.1)));
  const maxEvents = Math.max(1, Math.floor(bounded(params.maxEvents, 1, 10000, 64)));

  // ① 归一化 + 时间过滤 + 衰减打分
  const list: readonly MoodEvent[] = Array.isArray(events) ? events : [];
  const scored: Scored[] = [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object' || !ev.kind) continue;
    const at = toMs(ev.at);
    if (!at || at > now || now - at > windowMs) continue;
    const d = decay(now - at, halfLifeMs);
    if (d < 0.01) continue;
    const { v, a } = eventSignal(ev);
    const kindW = ev.kind === 'feeling' ? feelingWeight : ev.kind === 'owner' ? ownerWeight : toolWeight;
    const w = kindW * (0.6 + 0.4 * Math.min(1, a)) * Math.abs(v) * d;
    scored.push({
      ev,
      at,
      v,
      a,
      w,
      label: String(ev.mood ?? '').trim(),
      who: String(ev.who ?? '').trim() || defaultWho(ev.kind),
    });
  }
  scored.sort((x, y) => y.at - x.at);
  const recent = scored.slice(0, maxEvents);
  const seen = recent.length;

  // ② 感受优先：只要还有带方向的感受事件，就只用它定方向（她自己的感受压过流水）
  const directional = recent.filter((s) => Math.abs(s.v) >= 0.05);
  const feelingDirectional = directional.filter((s) => s.ev.kind === 'feeling');
  const active = feelingDirectional.length ? recent.filter((s) => s.ev.kind === 'feeling') : directional;

  let neg = 0;
  let pos = 0;
  for (const s of active) {
    if (s.v < 0) neg += s.w;
    else if (s.v > 0) pos += s.w;
  }
  const total = neg + pos;

  // ③ 有方向信号
  if (total > 0) {
    const kind: MoodKind = neg >= pos ? 'negative' : 'positive';
    const direction = total > 0 ? (kind === 'negative' ? neg : pos) / total : 0;
    const massFactor = Math.min(1, Math.log(1 + total) / Math.log(1 + 8));
    const intensity = Number((direction * massFactor).toFixed(3));
    if (intensity < minIntensity) {
      // 有信号但太淡 → 不硬说方向，落到「平静」，但也不空着
      const mood = neutralLabel(recent) ?? '平静';
      return {
        mood,
        kind: 'neutral',
        intensity: 0.05,
        fallback: `心情：${mood}　（有 ${seen} 件事，但情绪太淡，说不太准。）`,
        driven: true,
        evidence: buildEvidence(recent),
        sampled: seen,
      };
    }
    // 标签：优先最近一条同向、带 mood 词的事件
    let mood = '';
    const byAt = [...active].sort((x, y) => y.at - x.at);
    for (const s of byAt) {
      if (s.label && (s.v < 0 ? 'negative' : 'positive') === kind) {
        mood = s.label.slice(0, 20);
        break;
      }
    }
    if (!mood) mood = defaultMoodFor(kind);
    return {
      mood,
      kind,
      intensity,
      fallback: `心情：${mood}　强度 ${intensity.toFixed(2)}（最近 ${seen} 件事里 ${active.length} 件在说话）`,
      driven: true,
      evidence: buildEvidence(recent),
      sampled: seen,
    };
  }

  // ④ 有事件但全没方向（中性/弱信号）→ 平静
  if (seen > 0) {
    const mood = neutralLabel(recent) ?? '平静';
    return {
      mood,
      kind: 'neutral',
      intensity: 0.05,
      fallback: `心情：${mood}　（最近有 ${seen} 件事，但情绪很淡，不硬编。）`,
      driven: true,
      evidence: buildEvidence(recent),
      sampled: seen,
    };
  }

  // ⑤ 没有可用事件 → 对当前心情做衰减延续
  const carried = decayCurrent(current, now, halfLifeMs, minIntensity);
  if (carried) {
    return {
      mood: carried.mood,
      kind: carried.kind,
      intensity: carried.intensity,
      fallback: `心情：${carried.mood}　强度 ${carried.intensity.toFixed(2)}（慢慢淡下来了。）`,
      driven: false,
      evidence: [],
      sampled: 0,
    };
  }

  // ⑥ 兜底：什么都不剩，也绝不空着
  return {
    mood: '说不上来',
    kind: 'neutral',
    intensity: 0,
    fallback: fallbackMood(),
    driven: false,
    evidence: [],
    sampled: 0,
  };
}
