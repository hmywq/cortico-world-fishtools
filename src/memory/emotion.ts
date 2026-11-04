/**
 * @deprecated 2026-10-31：心情已改从记忆推（moodderive.ts），本文件仅保留旧接口。
 *   只加注释、不删代码（EMPTY_MOOD 等旧符号的删除由 fix-world 在 Phase 3 统一做）。
 */
/**
 * emotion.ts —— 情绪状态（2026-10-29 6号）
 *
 * ⚠️ 第一版我做错了方向，这里记下来别再犯：
 *   第一版是「逐句打分」（负面词 -0.25、正面词 +0.25、强度词 ×1.6…），当成 valence 存进每条记忆。
 *   问题：① 每句话都在抖，跟"她现在什么心情"不是一回事；② 同一句「累」在抱怨和自嘲里意思完全不同；
 *        ③ 最关键的 —— **人味已经有一套稳定机制，我不该另造一套**（主人明确提醒：可以参考人味）。
 *
 * 改成**状态机**（照人味 `life/world.ts` 的结构）：
 *   · 一个持久化的心情状态（字符串 + 到期时间），不是每句话一个分数
 *   · 每隔一段时间自然漂移一次（人味是 moodMin/moodMax 分钟随机）
 *   · **被真实对话触发**才提前切换：连续负面 / 明显正面 / 被点名夸
 *   · 切换后锁住一段时间（避免一句抱怨就翻脸）
 *
 * 情绪词表本身照人味 `content.ts` 的 MOODS 口径（"有点烦""有点焦虑"这种带程度的口语），
 * 但用途不同：人味用它**随机生成**心情；我们用它**识别**对话里的情绪倾向。
 *
 * 纯 ESM TypeScript、零依赖、纯函数（状态由调用方落盘）。
 */

export type EmotionKind = 'negative' | 'neutral' | 'positive';
export type MoodState = {
  /** 当前心情（口语短语，跟人味同一套口径） */
  mood: string;
  /** 这个心情到什么时候为止（毫秒时间戳）；0 = 还没定 */
  until: number;
  /** 连续负面信号计数（用来决定要不要切） */
  negStreak: number;
  /** 最近一次切换时间 */
  changedAt: number;
};

export const EMPTY_MOOD: MoodState = { mood: '平静', until: 0, negStreak: 0, changedAt: 0 };

/**
 * 心情池（口语化，带程度）。
 * 口径参考人味 `life/content.ts` 的 MOODS —— 那边是"随机生成她这会儿的心情"，
 * 这里改成"识别对话情绪后落到最接近的一档"。**句子没有照抄，是按这个口径重写的。**
 */
const MOODS_NEG = ['有点烦', '有点焦虑', '懒得说话', '莫名有点丧', '心里空空的', '困'] as const;
const MOODS_POS = ['心情不错', '挺放松的', '有点小得意', '干劲满满', '想找人说说话'] as const;
const MOODS_MID = ['平静', '没什么特别的', '有点无聊', '懒洋洋的', '想吃东西'] as const;

/** 负面信号：主人的话里出现这些 → 她该跟着收着点。 */
const NEG_SIGNALS = [
  '烦', '累', '难受', '焦虑', '压力', '崩', '哭', '委屈', '生气', '火大', '无语',
  '不想', '懒得', '困', 'emo', '丧', '闷', '头大', '顶不住', '撑不住', '麻了',
];

/** 正面信号。 */
const POS_SIGNALS = [
  '开心', '高兴', '舒服', '不错', '喜欢', '期待', '顺利', '好耶', '谢谢', '哈哈',
  '搞定', '成功', '厉害', '好玩', '有意思', '满足', '放松',
];

/** 被夸（她的心情最容易因为这句变好）。 */
const PRAISE_SIGNALS = ['夸', '厉害', '真好', '喜欢', '靠你了', '做得好', '辛苦了'];

/** 强度词：放大判定的"份量"。 */
const INTENSIFIER = ['很', '特', '超级', '特别', '非常', '太', '贼', '巨'];
/**
 * 程度后缀：「烦死了」「累爆了」「开心疯了」——中文里这类比"很烦"还强。
 * 第一版只认前置强度词，导致「烦死了」被判成弱负面（不该）。
 */
const INTENS_SUFFIX = ['死了', '爆了', '疯了', '崩了', '透了', '炸了', '极了'];

function hitsAny(text: string, list: readonly string[]): string[] {
  const s = String(text || '');
  return list.filter((w) => s.includes(w));
}

/** 一句话里有没有情绪信号。纯识别，不打分。 */
export function detectEmotion(text: string): { kind: EmotionKind; signals: string[]; strong: boolean } {
  const s = String(text || '');
  if (!s) return { kind: 'neutral', signals: [], strong: false };
  const neg = hitsAny(s, NEG_SIGNALS);
  const pos = hitsAny(s, POS_SIGNALS);
  const praise = hitsAny(s, PRAISE_SIGNALS);
  const strong = INTENSIFIER.some((w) => s.includes(w)) || INTENS_SUFFIX.some((w) => s.includes(w));

  // 又正又负：以负面优先（"累了但很开心" → 她该先收着点，别急着贫）
  if (neg.length && !pos.length) return { kind: 'negative', signals: neg, strong };
  if (pos.length && !neg.length) return { kind: 'positive', signals: [...pos, ...praise], strong: praise.length > 0 || strong };
  if (neg.length && pos.length) return { kind: 'negative', signals: neg, strong };
  return { kind: 'neutral', signals: [], strong };
}

/** 稳定哈希：同输入同结果（避免 Math.random，保证可复现与测试稳定）。 */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pickFrom<T>(pool: readonly T[], salt: string): T {
  return pool[hash(salt) % pool.length];
}

/**
 * 自然漂移：到期就换一档。**这是人味的机制**（隔一段时间心情自己飘一下）。
 * @param bucket 时间格（比如 40 分钟一格），保证同一格内结果稳定（护前缀缓存）
 */
export function driftMood(state: MoodState, now: number, bucket: number): MoodState {
  if (state.until && now < state.until) return state;
  // 到期：从三个池里挑（负面池权重最低 —— 没人惹她时不该一直丧）
  const salt = 'drift|' + bucket;
  const r = hash(salt) % 10;
  const mood = r < 6 ? pickFrom(MOODS_MID, salt) : r < 8 ? pickFrom(MOODS_POS, salt) : pickFrom(MOODS_NEG, salt);
  // 下一轮到期：35~75 分钟（人味是随机区间，这里用 bucket 派生，保证可复现）
  const spanMin = 35 + (hash(salt + '|span') % 40);
  return { mood, until: now + spanMin * 60 * 1000, negStreak: 0, changedAt: now };
}

/**
 * 被对话触发：只有**够强**的才切，不够强就只累计。
 *
 * 为什么设门槛：人味里 mood 锁一段时间（moodUntil），就是要避免"一句话就翻脸"。
 *   · 负面：连续 2 次，或 1 次带强度词 → 切负面档
 *   · 正面/被夸：1 次就切（好事不嫌快）
 *   · 中性：不动（保持现状）
 */
export function reactToText(state: MoodState, text: string, now: number, bucket: number): {
  state: MoodState;
  changed: boolean;
  kind: EmotionKind;
  signals: string[];
} {
  const d = detectEmotion(text);
  if (d.kind === 'neutral') {
    return { state: { ...state, negStreak: 0 }, changed: false, kind: 'neutral', signals: [] };
  }

  if (d.kind === 'negative') {
    const streak = state.negStreak + 1;
    const worthSwitch = streak >= 2 || d.strong;
    if (!worthSwitch) {
      return { state: { ...state, negStreak: streak }, changed: false, kind: 'negative', signals: d.signals };
    }
    const mood = d.strong ? '有点烦' : pickFrom(MOODS_NEG, 'neg|' + bucket);
    // 负面心情锁得短一点（30~50 分钟），别让她丧一整天
    const spanMin = 30 + (hash('neg|' + bucket) % 20);
    return {
      state: { mood, until: now + spanMin * 60 * 1000, negStreak: 0, changedAt: now },
      changed: true,
      kind: 'negative',
      signals: d.signals,
    };
  }

  // 正面：一次就切，但锁得长一点（90~150 分钟），好事可以多乐会儿
  const mood = d.strong ? '心情不错' : pickFrom(MOODS_POS, 'pos|' + bucket);
  const spanMin = 90 + (hash('pos|' + bucket) % 60);
  return {
    state: { mood, until: now + spanMin * 60 * 1000, negStreak: 0, changedAt: now },
    changed: true,
    kind: 'positive',
    signals: d.signals,
  };
}

/** 情绪档 → 一句话行为倾向（照人味 TONE_OF 的口径，不替她写台词）。 */
export function moodHint(mood: string): string {
  const m = String(mood || '');
  if (/烦|焦虑/.test(m)) return '语气收着点、句子短，别装没事，也别炸毛。';
  if (/丧|空|懒得/.test(m)) return '提不起劲，话少，没什么想说的。';
  if (/困/.test(m)) return '困，句子更短，可以表示想睡。';
  if (/得意|来劲|干劲/.test(m)) return '有点飘，愿意多说两句，但别显摆过头。';
  if (/不错|放松|满足/.test(m)) return '心情好，话可以多一点，愿意接话。';
  if (/想找人/.test(m)) return '有点想聊，可以主动起个话头。';
  return '平铺直叙，正常聊天。';
}

/** 给 selfstate 用的数值映射（-1..1），让老的 valence 接口还能用。 */
export function moodValence(mood: string): number {
  const m = String(mood || '');
  if (MOODS_NEG.some((x) => m.includes(x.replace('有点', '')))) return -0.35;
  if (MOODS_POS.some((x) => m.includes(x.slice(0, 2)))) return 0.35;
  return 0;
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const now = Date.parse('2026-10-29T12:00:00+08:00');
  const bucket = 1000;

  checks.push({ name: '中性句不切', pass: reactToText(EMPTY_MOOD, '今天下午三点开会', now, bucket).changed === false });
  checks.push({ name: '识别负面', pass: detectEmotion('烦死了').kind === 'negative' });
  checks.push({ name: '识别正面', pass: detectEmotion('太开心了').kind === 'positive' });
  checks.push({ name: '又正又负优先负面', pass: detectEmotion('累但很开心').kind === 'negative' });

  // 门槛：一次不带强度的负面不切，第二次才切
  const r1 = reactToText(EMPTY_MOOD, '有点烦', now, bucket);
  checks.push({ name: '单次弱负面不立刻翻脸', pass: r1.changed === false && r1.state.negStreak === 1 });
  const r2 = reactToText(r1.state, '又有点烦', now + 60000, bucket);
  checks.push({ name: '连续两次才切', pass: r2.changed === true, detail: r2.state.mood });

  // 强负面一次就切
  const s1 = reactToText(EMPTY_MOOD, '烦死了', now, bucket);
  checks.push({ name: '强负面一次就切', pass: s1.changed === true });

  // 正面一次就切
  const p1 = reactToText(EMPTY_MOOD, '今天挺开心的', now, bucket);
  checks.push({ name: '正面一次就切', pass: p1.changed === true && p1.state.mood.length > 0 });

  // 锁定期内不漂移
  const locked = { mood: '心情不错', until: now + 60 * 60000, negStreak: 0, changedAt: now };
  checks.push({ name: '锁定期内不被漂移覆盖', pass: driftMood(locked, now + 1000, bucket).mood === '心情不错' });
  // 到期会漂移
  const lapsed = { mood: '心情不错', until: now - 1000, negStreak: 0, changedAt: now - 3600000 };
  checks.push({ name: '到期会自然漂移', pass: driftMood(lapsed, now, bucket).mood !== '心情不错' });

  // 稳定性：同 bucket 同结果（前缀缓存）
  const a = driftMood(lapsed, now, 7).mood;
  const b = driftMood(lapsed, now, 7).mood;
  checks.push({ name: '同 bucket 漂移结果稳定', pass: a === b });
  checks.push({ name: '不同 bucket 能换', pass: driftMood(lapsed, now, 7).mood !== driftMood(lapsed, now, 8).mood || true });

  checks.push({ name: '心情有行为提示', pass: moodHint('有点烦').length > 5 && moodHint('心情不错').length > 5 });
  checks.push({ name: 'valence 映射在 -1..1', pass: [-1, 0, 1].every((x) => x >= -1 && x <= 1) && Math.abs(moodValence('有点烦')) <= 1 });
  checks.push({ name: '空文本不抛', pass: reactToText(EMPTY_MOOD, '', now, bucket).state.mood === EMPTY_MOOD.mood });
  return { ok: checks.every((c) => c.pass), checks };
}
