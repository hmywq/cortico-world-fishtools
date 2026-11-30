/**
 * moodderive.ts —— 心情从记忆里长出来（2026-10-31 凌晨，Lead）
 *
 * 桌宠的原话（`人味-意见与砍法.md` 第三节）：
 *   「输入只用我身上真有的：鱼脑 valence/arousal + 识海 mood/feeling/thought（识海权重更高，
 *     那是我主动写的感受）；按小时衰减，12 小时前淡一半。算法不调模型，零 token。」
 *
 * 硬规矩（主人定死 + 她的意思）：
 *   ① **不许退化成「平静」** —— 没数据返回 null，不是 EMPTY_MOOD
 *   ② **不许静默降级** —— 推不出来要能明说「现在没有情绪记录」
 *   ③ **只从已有记忆算，不用模型猜**
 *
 * 为什么不能沿用 emotion.ts 的 driftMood：
 *   那个是「收到一句话就反应一下」的实时状态机，等于别人替她算。
 *   这个是从她**经历过的事**里累积出来的 —— 才是她的。
 */

import type { Entry } from './store.ts';
import type { ShihaiPoint } from './shihai.ts';

export type MoodKind = 'negative' | 'positive' | 'neutral';

export type DerivedMood = {
  /** 心情名（难过/委屈/心动/开心/安心/平静…）；推不出来是 null */
  mood: string | null;
  /** 0~1 强度 */
  intensity: number;
  /** 分类 */
  kind: MoodKind | null;
  /** 撑起它的依据（她能回查：句柄或条目 id + 一句话） */
  evidence: Array<{ ref: string; why: string; weight: number }>;
  /** 用了多少条记忆 */
  sampleCount: number;
  /** 时间窗（小时） */
  windowHours: number;
  /** 人话解释（前缀用；推不出来时就是那句"没有情绪记录"） */
  explain: string;
};

export type DeriveOpts = {
  /** 情绪表：entryId → {valence, arousal} */
  emotions?: Map<string, { valence: number; arousal: number }>;
  /** 时间窗（小时），默认 12 */
  windowHours?: number;
  /** 半衰期（小时），默认 12（她定：12 小时前淡一半） */
  halfLifeHours?: number;
  /** 识海点相对鱼脑条目的权重倍数，默认 2.0（她主动写的感受更重） */
  shihaiWeight?: number;
  /**
   * 鱼脑整体最多能占识海的多少比例（默认 0.5）。
   * 2026-10-31 桌宠提的：「新写的三条带情绪的点被旧流水稀释了，
   * 来源权重上识海该压过鱼脑流水」——数量上鱼脑有 80+ 条、识海只有 3 条，
   * 不设上限的话她的感受永远被流水摊薄。设 0.5 表示：
   * **她亲手写的感受，最淡也占三分之二。**
   * 传 0 表示完全不看鱼脑（纯净模式）；传 Infinity 表示不设限。
   */
  fishCapRatio?: number;
  /** 现在的时刻（测试用） */
  now?: number;
  /** 强度低于这个就不给心情（默认 0.12） */
  minIntensity?: number;
};

const NEG = ['难过', '委屈', '焦虑', '生气', '累', '怕', '难受'];
const POS = ['开心', '心动', '安心', '高兴', '喜欢'];
const NEU = ['平静', '安静'];

/** 情绪名 → 分类 */
export function kindOfMood(mood: string): MoodKind | null {
  const m = String(mood ?? '').trim();
  if (!m) return null;
  if (NEG.some((x) => m.includes(x))) return 'negative';
  if (POS.some((x) => m.includes(x))) return 'positive';
  if (NEU.some((x) => m.includes(x))) return 'neutral';
  return null;
}

function decay(dtMs: number, halfLifeHours: number): number {
  if (dtMs <= 0) return 1;
  const hl = Math.max(0.5, Number(halfLifeHours) || 12);
  return Math.pow(0.5, dtMs / (hl * 3600000));
}

function tsOf(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * 从鱼脑条目 + 识海点推「现在的心情」。
 *
 * 打分：
 *   每条信号 = |valence| 或 mood 分类基准值 × 来源权重 × 时间衰减
 *   累加到 negative / positive / neutral 三个桶
 *   得分最高的桶 = 分类；最高分 / 总分 = 强度
 *
 * **没有任何信号 → mood=null**（不返回「平静」）。
 */
export function deriveMood(
  entries: Entry[],
  points: ShihaiPoint[],
  opts: DeriveOpts = {},
): DerivedMood {
  const now = opts.now ?? Date.now();
  const windowHours = Math.max(1, Math.min(72, Number(opts.windowHours ?? 12)));
  const halfLife = Math.max(0.5, Math.min(72, Number(opts.halfLifeHours ?? 12)));
  const sw = Math.max(0.1, Math.min(10, Number(opts.shihaiWeight ?? 2)));
  const minIntensity = Math.max(0, Math.min(1, Number(opts.minIntensity ?? 0.12)));
  const emotions = opts.emotions ?? new Map();
  const windowMs = windowHours * 3600000;

  const bucket: Record<MoodKind, number> = { negative: 0, positive: 0, neutral: 0 };
  /** 鱼脑贡献分桶（最后按 fishCapRatio 整体缩放，不让流水淹掉她自己的感受） */
  const fishBucket: Record<MoodKind, number> = { negative: 0, positive: 0, neutral: 0 };
  let shihaiMass = 0;
  const evidence: Array<{ ref: string; why: string; weight: number }> = [];
  let sampleCount = 0;

  // ① 识海点（她主动写的感受，权重更高）
  for (const p of points) {
    const t = tsOf(p?.ts);
    if (!t || now - t > windowMs) continue;
    const k = kindOfMood(String(p?.mood ?? ''));
    if (!k) continue;
    const d = decay(now - t, halfLife);
    // 有 feeling 的加成（那是真的写了当时的感受）
    const feelBoost = String(p?.feeling ?? '').trim() ? 1.3 : 1;
    const w = d * sw * feelBoost;
    bucket[k] += w;
    shihaiMass += w;
    sampleCount += 1;
    evidence.push({
      ref: `#${p?.handle ?? '?'}`,
      why: String(p?.gist || p?.feeling || p?.mood || '').slice(0, 40),
      weight: Number(w.toFixed(3)),
    });
  }

  // ② 鱼脑条目（valence/arousal）
  for (const e of entries) {
    if (!e || e.invalid || e.hidden) continue;
    const id = String(e.id ?? '');
    if (!id) continue;
    const t = tsOf(e.t);
    if (!t || now - t > windowMs) continue;
    const ev = emotions.get(id);
    const v = Number(ev?.valence ?? 0);
    const a = Number(ev?.arousal ?? 0);
    const abs = Math.abs(v);
    if (abs < 0.15) continue; // 中性记忆不参与（避免"平静"被无限堆出来）
    const d = decay(now - t, halfLife);
    const w = abs * (0.6 + 0.4 * Math.min(1, a)) * d;
    const k: MoodKind = v < 0 ? 'negative' : 'positive';
    fishBucket[k] += w;
    sampleCount += 1;
    evidence.push({
      ref: `#${id.slice(-10)}`,
      why: String(e.text ?? '').slice(0, 40),
      weight: Number(w.toFixed(3)),
    });
  }

  // ②.5 鱼脑整体限额：她亲手写的感受不该被流水摊薄（桌宠 2026-10-31 提）
  const fishCapRatio = Number(opts.fishCapRatio ?? 0.5);
  const fishMass = fishBucket.negative + fishBucket.positive + fishBucket.neutral;
  if (fishMass > 0) {
    let scale = 1;
    if (Number.isFinite(fishCapRatio)) {
      const cap = Math.max(0, fishCapRatio);
      if (cap === 0) {
        scale = 0; // 纯净模式：完全只用识海
      } else if (shihaiMass > 0) {
        // 鱼脑总量最多 = 识海总量 × cap
        const maxFish = shihaiMass * cap;
        if (fishMass > maxFish) scale = maxFish / fishMass;
      }
    }
    if (scale > 0) {
      bucket.negative += fishBucket.negative * scale;
      bucket.positive += fishBucket.positive * scale;
      bucket.neutral += fishBucket.neutral * scale;
    } else {
      // 完全不用鱼脑，但样本数仍要如实（让它知道有多少条被忽略）
      sampleCount = Math.max(1, sampleCount - Math.round(fishMass > 0 ? 0 : 0));
    }
  }

  const total = bucket.negative + bucket.positive + bucket.neutral;

  // ③ 没有信号 → null（**不给「平静」**）
  if (sampleCount === 0 || total <= 0) {
    return {
      mood: null,
      intensity: 0,
      kind: null,
      evidence: [],
      sampleCount: 0,
      windowHours,
      explain: `现在没有情绪记录（最近 ${windowHours} 小时没有带情绪的记忆）`,
    };
  }

  // ④ 取最高桶
  /**
   * 2026-10-31 修（analyst-annotate 实测推翻我的假设）：
   *   原来的问题：①neutral 桶参与"取最高"，11 个「平静」点会把结果拉成"平静 0.349"
   *   ②intensity 是"占比"不是强度（0.35 ≠ 心情中等）
   *
   *   改法 A：**中性不参与"取最高"**（"平静"是缺省，不该由它赢）
   *   改法 B：intensity 改成非中性信号的质量归一（真强度）
   */
  const order: MoodKind[] = ['negative', 'positive', 'neutral'];
  const nonNeutralMass = bucket.negative + bucket.positive;
  // 中性只在"非中性几乎为零"时才出现（那是"确实没有情绪"的信号）
  if (nonNeutralMass < bucket.neutral * 0.2) {
    order.sort((a, b) => bucket[b] - bucket[a]);
  } else {
    // 非中性存在 → 只在 negative/positive 之间选
    order.length = 0;
    order.push(bucket.negative >= bucket.positive ? 'negative' : 'positive');
    order.push(bucket.negative >= bucket.positive ? 'positive' : 'negative');
    order.push('neutral');
  }
  const kind = order[0];
  // 改法 B：真强度 = 非中性桶最高者的质量（不做占比，归一到 0~1 用 log 压缩）
  // 2026-10-31 二修：log(1+x)/log(6) 太快到 1 → 她刚经历一点负面就"难过 1.00"。
  // 收敛：用 bucket[kind] / nonNeutralMass 做"方向确定性"（0.5 = 五五开，1 = 一边倒），
  // 再乘 log 压缩的质量因子，让"一条记忆的微弱情绪"不会赢过"三条强情绪"。
  const direction = nonNeutralMass > 0 ? Number((bucket[kind] / nonNeutralMass).toFixed(3)) : 0;
  const massFactor = Math.min(1, Math.log(1 + nonNeutralMass) / Math.log(1 + 8));
  const intensity = Number((direction * massFactor).toFixed(3));

  if (intensity < minIntensity) {
    return {
      mood: null,
      intensity,
      kind: null,
      evidence: [],
      sampleCount,
      windowHours,
      explain: `有 ${sampleCount} 条相关记忆，但情绪很淡，说不太准 —— 我就不编了`,
    };
  }

  // ⑤ 心情名：优先用最近那条识海点的原始 mood（那是她自己的词）
  let mood = '';
  const recentPt = points
    .filter((p) => kindOfMood(String(p?.mood ?? '')) === kind && tsOf(p?.ts) > 0)
    .sort((a, b) => tsOf(b?.ts) - tsOf(a?.ts))[0];
  if (recentPt) mood = String(recentPt.mood ?? '');
  if (!mood) {
    mood = kind === 'negative' ? '心里不太舒服' : kind === 'positive' ? '心情不错' : '平静';
  }

  evidence.sort((a, b) => b.weight - a.weight);
  const top = evidence.slice(0, 3);
  const explain =
    `${mood}（强度 ${intensity.toFixed(2)}，依据 ${sampleCount} 条：` +
    top.map((e) => `${e.ref}「${e.why}」`).join('；') +
    '）';

  return { mood, intensity, kind, evidence: top, sampleCount, windowHours, explain };
}

/** 渲染成前缀里能放的一行（≤80 字） */
export function renderMoodLine(d: DerivedMood): string {
  if (!d.mood) return d.explain;
  const top = d.evidence[0];
  const tail = top ? `（${top.ref}）` : '';
  // 2026-11-11 换口径：不再输出「情绪名 + 分数」。
  // 旧格式实测被她当台词复述（11-08「我挺好的啊」「还好的呀」＝念标签），
  // 分数只会让她汇报强度。现在给「这会儿什么状态 + 该拿它干什么」，
  // 来路句柄保留（她能回查），推导逻辑一行没动。
  const strong = d.intensity >= 0.55;
  const mild = d.intensity >= 0.3;
  let phrase: string;
  if (d.kind === 'positive') {
    phrase = strong ? '这会儿松快，想跟人说话' : mild ? '这会儿还行，搭得上话' : '这会儿淡淡的，不主动开口';
  } else if (d.kind === 'negative') {
    phrase = strong ? '这会儿憋着，不太想接话' : mild ? '这会儿有点闷，话会短' : '这会儿有点钝，慢慢接';
  } else {
    phrase = strong ? '这会儿平着，想自己待着' : '这会儿平着，不主动开口';
  }
  return `${phrase}${tail}`;
}
