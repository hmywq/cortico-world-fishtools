/**
 * selfstate.ts —— ⑥ 行为模块的**自主状态层**（2026-10-29 小助手6号，路线 A：彻底替代人味）
 *
 * 为什么要它：⑥ 原来 100% 寄生 `cortico-world-humanlike-alont1` 的 `life.json`/`affinity.json`
 * （`behavior.ts:70-142`）。卸掉那个插件，⑥ 会**静默降级**成「精力 70% / 状态平常」——不报错、不打日志。
 * 主人的要求是"自主独立的插件"，所以这里用**鱼脑自己的数据**重算状态：
 *   · 输入只有两样：`entries.jsonl`（她自己的记忆）+ 事件库里的消息时间戳（Coo 核心，不是别的插件）
 *   · 零模型调用、零网络、纯本地（和人味同一个技术层级）
 *
 * 分工（重要，别把文案写进来）：
 *   selfstate.ts   → **只算数字**（精力/情绪/交情/间隔/时段/近期话题）
 *   lifecontent.ts → **只出文案**（把数字变成「在补白天没看完的东西」这种人话）
 *   behavior.ts    → 保持 BehaviorState 形状不变，⑥ 的渲染一个字都不用改
 *
 * 纯 ESM TypeScript、零依赖。
 */
import type { Entry } from '../memory/store.ts';

export type Slot = 'deepNight' | 'earlyMorning' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';
export type DayKind = 'workday' | 'weekend';

export type AffinityRow = {
  /** 归一后的身份键：私聊/桌宠是 p<qq> / pet，群聊里的人只能拿到昵称 */
  key: string;
  /** 显示名（昵称或身份册里的名字） */
  name: string;
  /** 0~1 */
  score: number;
  /** 见过多少次 */
  msgs: number;
  /** 最近一次说话（ISO），没记录就给空串 */
  lastAt: string;
};

/** 只算数字，不带一个字的主张。文案由 lifecontent.ts 负责。 */
export type SelfNumbers = {
  at: string;
  /** 精力 0~1 */
  energy: number;
  /** 情绪 0~1：0.5 = 平常，<0.5 偏负面。目前 valence 全库为 0 → 恒 0.5，等情绪抽取上线后才有分辨率 */
  valence: number;
  slot: Slot;
  dayKind: DayKind;
  /** 距主人上次说话多少分钟；Infinity = 库里没有主人的记录 */
  ownerGapMin: number;
  /** 近 24h 消息条数（她自己的记忆条数，不是原始事件） */
  msgs24h: number;
  /** 近 3h 消息条数 */
  msgs3h: number;
  /** 近 24h 出现过的人数（乐观估计） */
  chatters24h: number;
  /** 最近 6h 的话题标签，按频次降序（给文案层生成「在折腾 XX」） */
  recentTags: Array<{ tag: string; n: number }>;
  /** 最近 6h 里出现最多的会话（给⑩「她所在的那个会话」用） */
  busiestChat: { chat: string; n: number } | null;
  /** 交情表，按分数降序；主人排第一（如果库里有） */
  affinity: AffinityRow[];
  /** 数据健全度：用来判断"到底是真没消息还是数据没接上" */
  evidence: { entries: number; valid: number; newestEntryAgoMin: number | null };
};

export type SelfOpts = {
  now?: number;
  ownerQq?: string;
  /** 昵称 → 规范名（可选；不传就用昵称原样） */
  nameOf?: (speaker: string, chat: string) => string;
  /**
   * 心情状态机当前档位的数值（-1..1，由 `memory/emotion.ts` 的 moodValence 提供）。
   * 不传就退回"从记忆 valence 算均值"，再没有就是 0.5（如实表示不知道）。
   */
  moodValence?: number;
};

const DAY = 24 * 3600 * 1000;
const OWNER_DEFAULT = ''; // 由配置提供

export function slotFor(now: number): Slot {
  const h = new Date(now).getHours();
  if (h < 6) return 'deepNight';
  if (h < 9) return 'earlyMorning';
  if (h < 12) return 'morning';
  if (h < 14) return 'noon';
  if (h < 18) return 'afternoon';
  if (h < 22) return 'evening';
  return 'night';
}

export function dayKindFor(now: number): DayKind {
  const d = new Date(now).getDay();
  return d === 0 || d === 6 ? 'weekend' : 'workday';
}

/**
 * 身份键：私聊/桌宠有稳定号，群里只有昵称（库里 speaker 存的就是昵称）。
 * 这里**不猜**——昵称就按昵称聚合，宁可分裂也不要把两个人合成一个。
 *
 * 例外（2026-10-29 实测补）：私聊的 chat 里带着 QQ 号，而 speaker 是昵称 →
 * 同一个人的私聊记成 `p<qq>`、群聊记成 `n<昵称>`，交情表里就出现两行
 * （实测：主人被算成 `p1000000000` 和 `n主人` 两个人）。
 * 所以先扫一遍私聊建立「昵称 → QQ」，再拿它把群聊里的同名 speaker 归到同一人。
 * 这只做**等号匹配**，不做模糊匹配：昵称不同就当两个人，绝不瞎合。
 */
function nameToQqOf(entries: Entry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of entries) {
    const chat = String(e.src?.chat || '');
    const pv = /^private[:_.](\d{5,})$/.exec(chat);
    if (!pv) continue;
    const name = String(e.src?.speaker || '').trim();
    if (name && !map.has(name)) map.set(name, pv[1]);
  }
  return map;
}

function keyOf(e: Entry, nameToQq?: Map<string, string>): { key: string; name: string } {
  const chat = String(e.src?.chat || '');
  const speaker = String(e.src?.speaker || '').trim();
  if (chat === 'pet' || chat === 'desktop-pet' || chat === '桌宠') return { key: 'pet', name: speaker || '主人' };
  const pv = /^private[:_.](\d{5,})$/.exec(chat);
  if (pv) return { key: 'p' + pv[1], name: speaker || pv[1] };
  const linked = nameToQq?.get(speaker);
  if (linked) return { key: 'p' + linked, name: speaker };
  return { key: 'n' + (speaker || '?'), name: speaker || '?' };
}

/**
 * 精力估算。
 *
 * 三个因子，都可解释：
 *   ① 时段基线：白天高、深夜低，但不是"一到点就归零"——很多人熬夜反而更精神（01:00–03:00 给一点回弹）
 *   ② 近期活跃：近 1h 消息越多越"在线"
 *   ③ 独处时长：主人很久没说话 → 她闲着，但**不因此变得低精力**（闲着≠累），只扣一点
 * 明确不做的：不按"应该睡觉了"硬压 —— 那是主人的作息，由 ⑧ 的安静时段管，不该塞进精力里。
 */
function energyOf(now: number, msgs1h: number, msgs3h: number, ownerGapMin: number): number {
  const h = new Date(now).getHours() + new Date(now).getMinutes() / 60;
  // 基线曲线：09–23 高，00–05 低，05–07 最低（最困的时段）
  let base: number;
  if (h >= 9 && h < 23) base = 0.62;
  else if (h >= 23 || h < 1) base = 0.5;
  else if (h >= 1 && h < 3) base = 0.55; // 熬夜回弹
  else if (h >= 3 && h < 5) base = 0.38;
  else base = 0.3; // 05–07 最困
  const active = Math.min(0.22, msgs1h * 0.015 + msgs3h * 0.004);
  const idle = Number.isFinite(ownerGapMin) ? Math.max(-0.12, -ownerGapMin / 3000) : 0;
  return Math.max(0.15, Math.min(1, base + active + idle));
}

/**
 * 情绪：**改成读心情状态机**（2026-10-29 6号）。
 *
 * 第一版是从记忆里的 valence 均值算 —— 但实测全库 valence 全是 0，于是恒返回 0.5（等于没有情绪）。
 * 而且"每句话的情绪均值"本来就不等于"她现在什么心情"。
 * 现在：如果有 `moodState` 传进来就直接用它（`memory/emotion.ts` 的状态机维护），
 * 没有就退回 0.5（**如实表示"不知道"**，不假装中性是算出来的）。
 */
function valenceOf(entries: Entry[], now: number, moodValence?: number): number {
  if (typeof moodValence === 'number' && Number.isFinite(moodValence)) {
    return Math.max(0, Math.min(1, 0.5 + moodValence / 2));
  }
  // 退路：库里确实有 valence 时（历史/人工标注）才用均值
  let sum = 0;
  let n = 0;
  for (const e of entries) {
    const t = Date.parse(e.t) || 0;
    if (now - t > DAY) continue;
    const v = Number(e.valence);
    if (!Number.isFinite(v) || v === 0) continue;
    sum += v;
    n++;
  }
  if (!n) return 0.5;
  return Math.max(0, Math.min(1, 0.5 + sum / n / 2));
}

/**
 * 交情：只用自己的记忆算 —— 次数（对数）+ 新鲜度。
 * 为什么不用人味的 affinity：它的 `people` 里**根本没有主人的号**（实测），那半个功能早就坏了。
 */
function affinityOf(entries: Entry[], now: number, opts: SelfOpts, nameToQq?: Map<string, string>): AffinityRow[] {
  const map = new Map<string, { name: string; msgs: number; last: number }>();
  for (const e of entries) {
    const { key, name } = keyOf(e, nameToQq);
    const rec = map.get(key) || { name, msgs: 0, last: 0 };
    rec.msgs++;
    rec.last = Math.max(rec.last, Date.parse(e.t) || 0);
    map.set(key, rec);
  }
  const rows: AffinityRow[] = [];
  for (const [key, r] of map) {
    const countPart = Math.min(1, Math.log10(1 + r.msgs) / 2) * 0.7;
    const freshPart = r.last ? Math.min(1, DAY / (now - r.last + 60000)) * 0.3 : 0;
    rows.push({
      key,
      name: opts.nameOf ? opts.nameOf(r.name, key.startsWith('p') ? 'private:' + key.slice(1) : key) : r.name,
      score: +(countPart + freshPart).toFixed(3),
      msgs: r.msgs,
      lastAt: r.last ? new Date(r.last).toISOString() : '',
    });
  }
  rows.sort((a, b) => b.score - a.score);
  return rows;
}

/** 主入口：算出门店里的所有数字。纯函数（不读盘、不写盘、不看时钟以外的外部状态）。 */
export function computeSelfNumbers(entries: Entry[], opts: SelfOpts = {}): SelfNumbers {
  const now = opts.now ?? Date.now();
  const ownerQq = String(opts.ownerQq || OWNER_DEFAULT);
  const valid = entries.filter((e) => !e.invalid && !e.hidden);
  const nameToQq = nameToQqOf(valid);

  let msgs1h = 0;
  let msgs3h = 0;
  let msgs24h = 0;
  const chatters = new Set<string>();
  const tagCount = new Map<string, number>();
  const chatCount = new Map<string, number>();
  let newest = 0;

  for (const e of valid) {
    const t = Date.parse(e.t) || 0;
    if (!t) continue;
    newest = Math.max(newest, t);
    const age = now - t;
    if (age < 3600e3) msgs1h++;
    if (age < 3 * 3600e3) msgs3h++;
    if (age < DAY) {
      msgs24h++;
      chatters.add(keyOf(e, nameToQq).key);
    }
    if (age < 6 * 3600e3) {
      for (const g of e.tags || []) tagCount.set(g, (tagCount.get(g) || 0) + 1);
      const c = String(e.src?.chat || '');
      if (c) chatCount.set(c, (chatCount.get(c) || 0) + 1);
    }
  }

  const affinity = affinityOf(valid, now, opts, nameToQq);
  const ownerKey = 'p' + ownerQq;
  const ownerRow = affinity.find((r) => r.key === ownerKey) ||
    affinity.find((r) => r.key === 'pet') ||
    affinity.find((r) => /主人/.test(r.name));
  const ownerLast = ownerRow?.lastAt ? Date.parse(ownerRow.lastAt) : 0;
  const ownerGapMin = ownerLast ? (now - ownerLast) / 60000 : Infinity;

  // 主人排第一（在库里出现过才排，不造假）
  if (ownerRow) {
    affinity.splice(affinity.indexOf(ownerRow), 1);
    affinity.unshift(ownerRow);
  }

  const busiest = [...chatCount.entries()].sort((a, b) => b[1] - a[1])[0];

  return {
    at: new Date(now).toISOString(),
    energy: +energyOf(now, msgs1h, msgs3h, ownerGapMin).toFixed(3),
    valence: +valenceOf(valid, now, opts.moodValence).toFixed(3),
    slot: slotFor(now),
    dayKind: dayKindFor(now),
    ownerGapMin,
    msgs24h,
    msgs3h,
    chatters24h: chatters.size,
    recentTags: [...tagCount.entries()].map(([tag, n]) => ({ tag, n })).sort((a, b) => b.n - a.n).slice(0, 8),
    busiestChat: busiest ? { chat: busiest[0], n: busiest[1] } : null,
    affinity,
    evidence: {
      entries: entries.length,
      valid: valid.length,
      newestEntryAgoMin: newest ? Math.round((now - newest) / 60000) : null,
    },
  };
}

/** 一句话自检，给 status/日志用（不写文案、不猜）。 */
export function summarizeSelf(n: SelfNumbers): string {
  const gap = Number.isFinite(n.ownerGapMin) ? `${Math.round(n.ownerGapMin)} 分钟前` : '没有记录';
  const top = n.affinity[0];
  return (
    `精力 ${(n.energy * 100).toFixed(0)}% · 情绪 ${(n.valence * 100).toFixed(0)}% · ${n.slot}/${n.dayKind} · ` +
    `主人 ${gap} · 24h ${n.msgs24h} 条/${n.chatters24h} 人` +
    (top ? ` · 交情最高「${top.name}」${n.affinity[0].score}` : '')
  );
}

export function probe(entries: Entry[], now = Date.parse('2026-10-29T12:00:00+08:00')): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const mk = (id: string, text: string, t: string, chat = 'group:1', speaker = '甲', extra: Partial<Entry> = {}): Entry =>
    ({
      id, text, t, region: 'chat', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0,
      lastHitAt: '', src: { file: 'x', line: 1, speaker, chat }, ...extra,
    }) as Entry;

  const empty = computeSelfNumbers([], { now });
  checks.push({ name: '空库不抛错', pass: empty.evidence.valid === 0 && empty.energy > 0 });
  checks.push({ name: '空库交情为空', pass: empty.affinity.length === 0 });

  const one = computeSelfNumbers([mk('a', '主人说周六去吃火锅', '2026-10-29T11:30:00+08:00', 'private:1000000000', '主人')], { now, ownerQq: '1000000000' });
  checks.push({ name: '私聊识别为主人', pass: one.affinity[0]?.key === 'p1000000000' });
  checks.push({ name: '主人间隔可算', pass: one.ownerGapMin === 30 });
  checks.push({ name: '24h 计数', pass: one.msgs24h === 1 });

  const pet = computeSelfNumbers([mk('b', '主人：戳了戳你', '2026-10-29T11:00:00+08:00', 'desktop-pet', '主人')], { now });
  checks.push({ name: '桌宠归到 pet', pass: pet.affinity[0]?.key === 'pet' });

  const old = computeSelfNumbers([mk('c', '旧事', '2026-10-27T12:00:00+08:00')], { now });
  checks.push({ name: '超 24h 不计入', pass: old.msgs24h === 0 });
  checks.push({ name: '时段判定', pass: slotFor(now) === 'noon' && dayKindFor(now) === 'workday' });

  const val = computeSelfNumbers([mk('d', '开心', '2026-10-29T11:00:00+08:00', 'group:1', '甲', { valence: 1 })], { now });
  checks.push({ name: 'valence 参与情绪', pass: val.valence > 0.5 });

  return { ok: checks.every((c) => c.pass), checks };
}
