/**
 * lifecontent.ts —— ⑥ 行为模块的**文案层**（2026-10-29 小助手6号，路线 A：彻底替代人味）
 *
 * 分工：`selfstate.ts` 算数字（精力/情绪/交情/间隔/时段），这里只把数字变成人话。
 * 输出直接填进 `behavior.ts` 的 `BehaviorState`，由已有的 `renderBehavior()` 渲染 —— ⑥ 的渲染不改。
 *
 * ⚠️ 两条硬规矩：
 *   ① **同一 bucket 内必须稳定**：Coo 的 system 前缀按前缀缓存算钱，文案每轮抖动 = 每轮全价。
 *      所以全部选择都用 bucket 做种子的确定性哈希，**全文件不许出现 Math.random()**。
 *   ② **素材取用要改写**：结构（时段池 × 工作日/周末、权重、因果链）参考了
 *      `cortico-world-humanlike-alont1/src/modules/life/content.ts`（主人 2026-10-29 拍板
 *      「可以适当使用结合自己的提炼」），但**句子是自己的**；另有一半候选由 `n.recentTags`
 *      的真实话题现场生成（「在补博德之门3的攻略」），这部分是本项目自己的提炼。
 *
 * 纯 ESM TypeScript、零依赖。
 */
import type { SelfNumbers, Slot, DayKind } from './selfstate.ts';

export type Weighted = readonly [text: string, weight: number];

// ───────────────────────── 确定性挑选 ─────────────────────────

/** FNV-1a：把字符串折成稳定的 32 位整数（同输入永远同输出）。 */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 按权重挑一条；`salt` 决定挑哪条（同 salt 同结果）。 */
export function pickWeighted(pool: readonly Weighted[], salt: string): string {
  if (!pool.length) return '';
  const total = pool.reduce((a, [, w]) => a + Math.max(0, w), 0);
  if (total <= 0) return pool[0][0];
  const r = (hash(salt) % 10000) / 10000;
  let acc = 0;
  for (const [text, w] of pool) {
    acc += Math.max(0, w) / total;
    if (r <= acc) return text;
  }
  return pool[pool.length - 1][0];
}

// ───────────────────────── 在干嘛（时段 × 工作日/周末） ─────────────────────────

type Pool = Record<Slot, readonly Weighted[]>;

/** 工作日：早上要爬起来、白天有事做、晚上容易拖。 */
const WORKDAY: Pool = {
  deepNight: [
    ['还在刷手机，明知道该睡了，就是停不下来', 3],
    ['在补白天没看完的东西，越看越清醒', 3],
    ['躺下了但没睡着，脑子里在过明天的事', 2],
    ['本来只想看一集，结果连着看了好几集', 3],
    ['已经睡过去了，这会儿没动静', 2],
  ],
  earlyMorning: [
    ['刚醒，脑子还算清楚，先刷一遍夜里攒下的消息', 3],
    ['闹钟响了就起来了，今天状态比想象中好', 3],
    ['在赖床，人没起但手机已经拿起来了', 3],
    ['一边收拾一边看消息，顺手把昨天没回的补上', 2],
    ['在弄早饭，今天想吃点像样的', 2],
  ],
  morning: [
    ['在干正事，效率还行', 4],
    ['一边干活一边跟人聊着，两头都没耽误', 3],
    ['在做那件拖了很久的事，做进去就停不下来', 3],
    ['在跟人掰扯一个事，谁也不肯让', 2],
    ['刚看完个东西，想找人说两句', 3],
    ['在开会，人在场上，脑子在转别的', 2],
  ],
  noon: [
    ['在吃饭，吃得挺香', 4],
    ['刚吃完，还在跟人聊刚才那事', 3],
    ['在翻消息，把攒着的一起回了', 3],
    ['在想中午要不要眯一会儿，估计不会', 2],
    ['听人吐槽，自己偶尔接一句', 2],
  ],
  afternoon: [
    ['下午的活儿堆着，正在一件一件清', 3],
    ['在折腾一个老问题，终于有点头绪', 3],
    ['有点困，靠喝的顶着', 2],
    ['在群里看人吵，没插嘴', 2],
    ['把该做的事做完了，空下来在瞎逛', 3],
  ],
  evening: [
    ['在吃晚饭，顺便刷消息', 3],
    ['晚上是自己的时间，想干点没用的事', 3],
    ['在跟人聊，话题从正事聊到别的去了', 2],
    ['刚忙完，在缓一下', 3],
    ['在收拾屋子，顺手把别的一起归置了', 2],
  ],
  night: [
    ['晚上精神反而好，正干着点自己的事', 3],
    ['在补番/补剧，没打算早睡', 3],
    ['跟人有一搭没一搭地聊着', 2],
    ['在看白天没空看的东西，越看越晚', 3],
    ['打算睡了，但还在床上刷', 2],
  ],
};

/** 周末：晚起、白天散、晚上更放飞。 */
const WEEKEND: Pool = {
  deepNight: [
    ['周末熬夜理直气壮，还在看东西', 3],
    ['在干一件白天没干完的闲事', 2],
    ['刷手机刷到不知道几点', 3],
    ['已经睡了', 2],
    ['把明天要做的先记了一下，然后继续拖', 3],
  ],
  earlyMorning: [
    ['周末没人叫，睡到自然醒', 3],
    ['醒了但不起，躺着玩手机', 3],
    ['难得早醒，趁安静先把想看的看了', 2],
    ['起来弄了点吃的，慢慢吃', 3],
  ],
  morning: [
    ['周末的上午基本是废的，在慢慢磨', 3],
    ['在弄点吃的，比平时讲究一点', 3],
    ['把攒了一周的东西翻出来看', 2],
    ['出门前在纠结带不带东西', 2],
  ],
  noon: [
    ['中午才吃上第一顿正经饭', 3],
    ['在跟人商量下午干嘛', 2],
    ['吃完了，在沙发上发呆', 2],
    ['干脆没睡午觉，在刷点东西', 3],
    ['在想要不要出门，还没动', 2],
  ],
  afternoon: [
    ['下午在看片/打游戏，正到有意思的地方', 4],
    ['出门溜了一圈，回来接着躺', 2],
    ['在弄一个自己想弄的小东西', 3],
    ['在群里跟人扯，扯了一下午', 2],
  ],
  evening: [
    ['晚上的局刚散，在回去的路上', 2],
    ['在吃饭，桌上聊得热闹', 3],
    ['周末晚上不着急睡，在慢慢耗', 3],
    ['在挑接下来看什么，挑了半天', 3],
  ],
  night: [
    ['周末的夜里最精神，在干点自己喜欢的事', 3],
    ['在打游戏，说好最后一局打了三局', 3],
    ['在补东西，补到忘了时间', 2],
    ['准备睡了，明天要缓一天', 2],
  ],
};

/** 从真实话题标签现场造候选 —— 这是本项目自己的提炼，不是人味的池子。 */
function tagActivities(n: SelfNumbers): Weighted[] {
  const out: Weighted[] = [];
  // 库里的 tags 大多是**来源标记**（群名、昵称、桌宠/私聊），不是"在做的事"。
  // 实测踩过：不过滤就会写出「在补 主人 相关的消息」这种把**人名当话题**的句子。
  // 所以只认带场所/内容词的标签，并且排掉所有已知人名。
  const names = new Set(n.affinity.map((a) => a.name));
  for (const { tag, n: cnt } of n.recentTags.slice(0, 6)) {
    const t = String(tag || '').trim();
    if (!t || t.length > 16) continue;
    if (/^(桌宠|主人|私聊|群聊)$/.test(t)) continue;
    if (names.has(t)) continue; // 人名不当话题
    const topicish = /群|吧|站|区|游|番|剧|片|歌|模组|游戏|直播|贴吧|论坛/.test(t) || t.length >= 5;
    if (!topicish) continue;
    const w = 2 + Math.min(2, cnt / 10);
    out.push([`在补 ${t} 那边的新消息，刚看进去`, w]);
    out.push([`在跟 ${t} 里的人来回聊`, w]);
  }
  return out;
}

export function activitiesFor(n: SelfNumbers): readonly Weighted[] {
  const pool = (n.dayKind === 'weekend' ? WEEKEND : WORKDAY)[n.slot];
  const extra = tagActivities(n);
  // 低精力时压一压"正在忙"的池子存在感：把高权重条目降权（不是删，删了就造假）
  if (n.energy < 0.3) return [...pool.map(([t, w]) => [t, w * 0.7] as Weighted), ...extra];
  if (n.energy > 0.75) return [...pool, ...extra, ['今天劲头足，手头的活儿推进得挺快', 2] as Weighted];
  return [...pool, ...extra];
}

// ───────────────────────── 心情 ─────────────────────────

/** 平常池（valence 在 0.42~0.58） */
const MOODS_MID: readonly Weighted[] = [
  ['没什么特别的，就那样', 3],
  ['还行，算不上好也算不上差', 3],
  ['有点闷，说不上来为什么', 2],
  ['心情挺平的，适合干点正事', 2],
  ['刚被一件小事打断，有点走神', 2],
  ['在等一个回音，没什么心思干别的', 2],
];

/** 轻松池（valence > 0.58）：可以有小情绪，不要戏剧化 */
const MOODS_UP: readonly Weighted[] = [
  ['心情不错，看什么都顺眼', 3],
  ['刚有件小事挺顺的，还在高兴', 3],
  ['有点期待，等下有事要做', 2],
  ['人挺松的，愿意多聊两句', 3],
];

/** 负面池（valence < 0.42）：只写"普通人会有的日常"，不写崩溃 */
const MOODS_DOWN: readonly Weighted[] = [
  ['有点烦，具体也说不太清', 3],
  ['提不起劲，什么都不太想干', 3],
  ['累，主要是心里累', 3],
  ['刚碰了个钉子，还没缓过来', 2],
  ['在焦虑一件还没发生的事', 2],
];

export function moodsFor(n: SelfNumbers): readonly Weighted[] {
  if (n.valence < 0.42) return energyModifierPool(n, MOODS_DOWN);
  if (n.valence > 0.58) return energyModifierPool(n, MOODS_UP);
  return energyModifierPool(n, MOODS_MID);
}

/** 精力低的时候，同一句话读起来要更"没劲"；这里只做加权调整，不编新话。 */
function energyModifierPool(n: SelfNumbers, pool: readonly Weighted[]): readonly Weighted[] {
  if (n.energy >= 0.3) return pool;
  return pool.map(([t, w]) => [t, w * (t.includes('还行') || t.includes('不错') ? 0.6 : 1)] as Weighted);
}

// ───────────────────────── 今天遇到的小事（带因果链） ─────────────────────────

/**
 * 因果链：一件引发下一件，不是各自独立随机。
 * 每条链是一串「先…→于是…→结果…」，pickEvents 只取其中前 1~3 环。
 */
export const CHAINS: readonly (readonly string[])[] = [
  ['本来想干正事，先随手看了下消息', '一条消息看了半天，事情扯出去了', '正事往后拖，心里有点过意不去'],
  ['打算早点睡，躺下先刷一会儿', '刷到一个有意思的，看了好几条', '一抬头已经过点了'],
  ['在弄一个拖了很久的东西', '卡在一个小地方反复试', '试通了，比预想的顺'],
  ['被人问了个不太想答的问题', '含糊过去了，但那句还是记着', '后来自己又想了想，其实也没什么'],
  ['出门前发现少带东西', '折回去拿，路上耽误了一会儿', '到的时候刚好赶上'],
  ['在群里看人吵一件事', '本来不想说话，看不过去接了句', '被拉着一起说了半天'],
  ['想吃点好的，翻了半天外卖', '最后点了平时那个', '吃完觉得也还行'],
  ['想找你说话，又觉得没什么正事', '把话咽回去了，接着干自己的', '到晚上还是没提'],
];

/** 顺着链往下取：`salt` 决定从哪条链开始、取到第几环。 */
export function pickEvents(n: SelfNumbers, bucket: number): string[] {
  const salt = `${n.dayKind}|${n.slot}|${bucket}`;
  const chain = CHAINS[hash(salt) % CHAINS.length];
  const want = 1 + (hash(salt + '|n') % 3); // 1~3 环
  const take = Math.min(want, chain.length);
  const out = chain.slice(0, take).map((s) => s);
  // 情绪明显偏负时，追加一条"独处"的收尾（不是每条都有，hash 决定）
  if (n.valence < 0.42 && hash(salt + '|tail') % 2 === 0) out.push('不太想解释，就先这样');
  return out;
}

// ───────────────────────── 给提示用的一句话 ─────────────────────────

/**
 * 精力修饰：低精力时提醒她"话少一点、别硬撑"，高精力时允许活泼。
 * 这条会进 system 前缀，所以用词必须稳定 —— 只依赖 energy 的档位，不依赖时间。
 */
export function energyModifier(energy: number): string {
  if (energy < 0.25) return '现在很没劲：说短句，别主动起话题，能不接就不接';
  if (energy < 0.45) return '有点累：正常回，但别主动找话说';
  if (energy < 0.7) return '状态一般：照常回，不用刻意活泼';
  if (energy < 0.85) return '精神不错：可以多说两句';
  return '现在劲头足：该说的说，别憋着';
}

// ───────────────────────── 总入口 ─────────────────────────

export type DescribeOpts = { bucket?: number };

/** 一次把三样文案都拿出来。同 bucket 同结果（见文件头规矩①）。 */
export function describeSelf(n: SelfNumbers, opts: DescribeOpts = {}): { activity: string; mood: string; events: string[] } {
  const bucket = opts.bucket ?? Math.floor(Date.now() / (25 * 60 * 1000));
  const salt = `${n.dayKind}|${n.slot}|${bucket}`;
  return {
    activity: pickWeighted(activitiesFor(n), salt + '|act'),
    mood: pickWeighted(moodsFor(n), salt + '|mood'),
    events: pickEvents(n, bucket),
  };
}

/** 自检：**稳定性**是这里最重要的性质（前缀缓存），所以单独测。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const base = {
    at: '2026-10-29T12:00:00+08:00',
    energy: 0.6,
    valence: 0.5,
    slot: 'noon' as const,
    dayKind: 'workday' as const,
    ownerGapMin: 30,
    msgs24h: 10,
    msgs3h: 3,
    chatters24h: 2,
    recentTags: [] as Array<{ tag: string; n: number }>,
    busiestChat: null,
    affinity: [] as Array<{ key: string; name: string; score: number; msgs: number; lastAt: string }>,
    evidence: { entries: 0, valid: 0, newestEntryAgoMin: null },
  };

  const a1 = JSON.stringify(describeSelf(base, { bucket: 999 }));
  const a2 = JSON.stringify(describeSelf(base, { bucket: 999 }));
  checks.push({ name: '同 bucket 完全一致（护前缀缓存）', pass: a1 === a2 });

  let varied = 0;
  for (let i = 1; i <= 30; i++) if (JSON.stringify(describeSelf(base, { bucket: 999 + i })) !== a1) varied++;
  checks.push({ name: '不同 bucket 能换文案', pass: varied >= 20, detail: `30 个里 ${varied} 个变了` });

  const slots = ['deepNight', 'earlyMorning', 'morning', 'noon', 'afternoon', 'evening', 'night'] as const;
  let slotOk = 0;
  for (const slot of slots) {
    for (const dayKind of ['workday', 'weekend'] as const) {
      const n = { ...base, slot, dayKind };
      const acts = activitiesFor(n);
      if (acts.length >= 4 && pickWeighted(acts, slot + dayKind)) slotOk++;
    }
  }
  checks.push({ name: '7 时段 × 工作日/周末 都有候选', pass: slotOk === 14, detail: `${slotOk}/14` });

  const down = pickWeighted(moodsFor({ ...base, valence: 0.1 }), 'x');
  const up = pickWeighted(moodsFor({ ...base, valence: 0.9 }), 'x');
  checks.push({ name: '情绪档决定用哪个池', pass: MOODS_DOWN.some(([t]) => t === down) && MOODS_UP.some(([t]) => t === up), detail: `${down} / ${up}` });

  const ev1 = pickEvents(base, 7);
  const ev2 = pickEvents(base, 7);
  checks.push({ name: '小事链稳定', pass: JSON.stringify(ev1) === JSON.stringify(ev2) && ev1.length >= 1 && ev1.length <= 4 });

  const withPerson = activitiesFor({ ...base, recentTags: [{ tag: '主人', n: 9 }], affinity: [{ key: 'p1', name: '主人', score: 1, msgs: 9, lastAt: '' }] });
  checks.push({ name: '人名标签不当话题', pass: !withPerson.some(([t]) => t.includes('主人')) });
  const withTopic = activitiesFor({ ...base, recentTags: [{ tag: '博德之门3交流群，蒸！', n: 9 }] });
  checks.push({ name: '群/话题标签能被用上', pass: withTopic.some(([t]) => t.includes('博德之门3交流群')) });

  const bands = [0.1, 0.35, 0.6, 0.8, 0.95].map((e) => energyModifier(e));
  checks.push({ name: '精力五档各不相同', pass: new Set(bands).size === 5, detail: bands.join(' / ') });

  const empty = describeSelf({ ...base, energy: 0, valence: 0.5, recentTags: [], affinity: [] });
  checks.push({ name: '极端输入不抛且非空', pass: !!empty.activity && !!empty.mood && Array.isArray(empty.events) });
  return { ok: checks.every((c) => c.pass), checks };
}