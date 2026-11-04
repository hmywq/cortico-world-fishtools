/**
 * life.ts —— 作息（生活状态）替身：把 humanlike 的 life 模块搬进鱼脑。
 *
 * 为什么要有它：humanlike 即将卸载，但「她自己的一条时间线」——这会儿在干嘛、心情如何、
 * 精力好不好、今天遇到了什么小事——还得有人管。这个文件把 humanlike 的
 * `src/modules/life/world.ts`（状态机）+ `config.ts`（参数）+ `content.ts`（文案库）
 * 三个文件收成一个自包含模块，继续读写同一份 `life.json`，语义与原版对齐。
 *
 * 与原版的差异（刻意为之）：
 *   - 原版是 World 类（定时器 / host / 事件总线 / 主动搭话）。这里只留**数据层**：
 *     纯函数 + 文件读写，不碰定时器、网络、事件循环；定时 tick、envPromptVars 的接线
 *     由上层（world.ts）负责。
 *   - 主动搭话（reach*）不在本次替身范围内；state 里的 lastReachAt 等字段照读照写
 *     （透传，不驱动），避免丢数据。
 *   - 原文里「请用 humanlike_life_now 查看」改成「fish_life(action="life_now")」——工具名归鱼脑了。
 *
 * 本文件只 import node:fs / node:path，不 import 任何 cortico 或 fishtools 其它文件。
 * 数据文件沿用 `<companion>/data/humanlike/life.json`（见 paths.ts 的探测结果）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ── 类型 ────────────────────────────────────────────────────────────────────

/** 一条生活小事。 */
export interface LifeEvent {
  /** 事件原文（一句话） */
  text: string;
  /** 发生时刻（毫秒时间戳） */
  at: number;
  /** 由哪条因果链引出（种子事件没有这个字段） */
  from?: string;
}

/**
 * 生活状态，字段对齐 humanlike 现有 life.json。
 *
 * 前 8 个字段是推进状态必需；后 5 个可选字段是「主动搭话」闸门，本模块只透传、不驱动。
 */
export interface LifeState {
  /** 这会儿在干嘛 */
  activity: string;
  /** 心情 */
  mood: string;
  /** 精力 0~1 */
  energy: number;
  /** 今天的小事 */
  events: LifeEvent[];
  /** 下次换「在干嘛」的时刻（毫秒时间戳） */
  activityUntil: number;
  /** 下次换心情的时刻 */
  moodUntil: number;
  /** 当前天（toDateString()，按 timezone） */
  day: string;
  /** 最后落盘时刻 */
  updatedAt: number;
  /** 上次算精力漂移的时刻 */
  energyAt?: number;
  /** 上次判定「攒小事」的时刻 */
  eventCheckAt?: number;
  /** 上次主动找人（透传，本模块不驱动） */
  lastReachAt?: number;
  lastFavoredReachAt?: number;
  lastReachAttemptAt?: number;
  lastFavoredReachAttemptAt?: number;
  /** 真实心境 trace（①→② 线，跨轮保留实现「慢慢变」，不是跟着最后一个动作变） */
  moodTrace?: MoodTrace;
}

/** life 配置段：对齐 humanlike 的 LifeConfigSection 里 tick 用得到的部分。 */
export interface LifeConfig {
  /** 换「在干嘛」的间隔下限（分钟） */
  activityMinMinutes: number;
  /** 换「在干嘛」的间隔上限（分钟） */
  activityMaxMinutes: number;
  /** 换心情的间隔下限（分钟） */
  moodMinMinutes: number;
  /** 换心情的间隔上限（分钟） */
  moodMaxMinutes: number;
  /** 一天最多攒几条小事 */
  maxEventsPerDay: number;
  /** 攒一条小事的概率（每次 tick） */
  eventChance: number;
  /** 前缀里放几条最近的小事（原版已不放原文，仅保留兼容） */
  eventsInPrompt: number;
  /** 刷新间隔（毫秒），决定小事判定的最小节拍 */
  tickMs: number;
}

/** tick / 工具 handler 的公共上下文；缺省都取运行时默认，便于测试注入。 */
export interface LifeContext {
  /** IANA 时区名，缺省用系统时区 */
  timezone?: string;
  /** 配置覆盖，缺省用 LIFE_DEFAULTS */
  cfg?: Partial<LifeConfig>;
  /** 当前毫秒时间戳，缺省 Date.now() */
  now?: number;
  /** 随机源，缺省 Math.random */
  rng?: () => number;
}

export const LIFE_DEFAULTS: LifeConfig = {
  activityMinMinutes: 25,
  activityMaxMinutes: 70,
  moodMinMinutes: 15,
  moodMaxMinutes: 45,
  maxEventsPerDay: 5,
  eventChance: 0.012,
  eventsInPrompt: 3,
  tickMs: 60_000,
};

// ── 文案库（对齐 content.ts） ───────────────────────────────────────────────

export type Weighted = readonly [text: string, weight: number];

/** 时段 */
export type Slot = 'deepNight' | 'earlyMorning' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';

export function slotFor(hour: number): Slot {
  if (hour < 6) return 'deepNight';
  if (hour < 9) return 'earlyMorning';
  if (hour < 12) return 'morning';
  if (hour < 14) return 'noon';
  if (hour < 18) return 'afternoon';
  if (hour < 22) return 'evening';
  return 'night';
}

/** 工作日 / 周末 */
export type DayKind = 'workday' | 'weekend';

export function dayKindFor(date: Date): DayKind {
  const d = date.getDay();
  return d === 0 || d === 6 ? 'weekend' : 'workday';
}

type Pool = Record<Slot, readonly Weighted[]>;

/** 工作日：要早起、白天有事做、晚上报复性熬夜。 */
const WORKDAY: Pool = {
  deepNight: [
    ['熬夜刷手机，越刷越精神，一点睡意都没有', 3],
    ['在补白天没看完的东西，看进去了', 3],
    ['睡不着，躺着在脑子里排明天要做的事', 2],
    ['熬夜追番，说好一集结果看到第四集', 3],
    ['已经睡死了', 2],
  ],
  earlyMorning: [
    ['闹钟一响就起来了，今天状态意外地好', 3],
    ['刚醒，脑子转得挺快，已经在盘算今天干嘛', 3],
    ['在赖床，但只是赖着玩手机，不困了', 3],
    ['一边刷牙一边刷消息，看看昨晚错过了什么', 2],
    ['早饭吃得挺香，今天想吃点好的', 2],
  ],
  morning: [
    ['在干活，今天效率还行', 4],
    ['边干活边跟人聊天，两不耽误', 3],
    ['在认真做一件拖了很久的事，做进去就停不下来', 3],
    ['在跟人掰扯一个事，谁也不让谁', 2],
    ['刚看完一个东西，想找人说说', 3],
    ['开会在走神，但脑子在转别的事', 2],
    ['在干正事，顺手把别的一起收拾了', 3],
  ],
  noon: [
    ['在吃饭，吃得很香，加了第二碗', 4],
    ['刚吃完，在跟人聊刚才那事，还没聊完', 3],
    ['在刷消息，顺手回了几条攒着的', 3],
    ['在想要不要睡一会儿，估计不会睡', 2],
    ['饭搭子在吐槽，我听着，偶尔接一句', 2],
  ],
  afternoon: [
    ['在干活，手上有事，不太想被打断', 4],
    ['在打游戏，刚赢了一把，心情正好', 3],
    ['在写东西，一写就写了两个小时', 3],
    ['在跟人抬杠，挺来劲的', 3],
    ['在翻之前存的东西，翻到不少好玩的', 2],
    ['在硬扛一个不想干的活，但已经在干了', 2],
  ],
  evening: [
    ['在吃饭，边吃边刷东西，吃得比平时慢', 4],
    ['在追番，看到精彩的地方', 3],
    ['在打游戏，手感不错，准备再来一把', 3],
    ['刚洗完澡，很舒服，精神又回来了', 3],
    ['在跟人唠，一唠就停不下来', 3],
    ['出门转了一圈，买到了想吃的东西', 2],
  ],
  night: [
    ['在熬夜，精神反而比白天好', 3],
    ['在看书/看小说，停不下来', 3],
    ['在想事情，越想越清醒', 3],
    ['刚洗完澡，头发还湿着，在等它干', 2],
    ['在跟人聊天，聊到忘了时间', 3],
    ['在收拾明天要带的东西，顺手收拾了一下桌子', 2],
  ],
};

/** 周末：不用早起，能干的事更多，晚上更野。 */
const WEEKEND: Pool = {
  deepNight: [
    ['熬夜打游戏，说好最后一把结果又开了三把', 4],
    ['在跟人连麦，聊到谁都不想挂', 3],
    ['睡不着，在刷东西，越刷越有兴致', 2],
    ['已经睡死了', 2],
    ['半夜饿了，爬起来翻冰箱，顺便做了点吃的', 2],
  ],
  earlyMorning: [
    ['难得睡到自然醒，起来的时候神清气爽', 3],
    ['醒了，躺着刷了会儿手机，不困了', 3],
    ['起得比平时还早，有点得意', 3],
    ['在外面，趁早上人少出来走走', 2],
  ],
  morning: [
    ['起得挺早，在吃早饭，边吃边计划今天干嘛', 4],
    ['在收拾屋子，越收拾越来劲，顺手扔了一堆东西', 3],
    ['出门了，去买了点东西回来', 3],
    ['在弄一个自己感兴趣的东西，弄了一上午', 3],
    ['在看之前存着没看的东西，一口气看了不少', 2],
  ],
  noon: [
    ['在吃饭，周末当然要吃好一点', 4],
    ['刚吃完，在跟人聊要去哪', 3],
    ['在琢磨下午干点什么，选项有点多', 3],
    ['点了外卖，还顺手点了个甜的', 2],
  ],
  afternoon: [
    ['在打游戏，连赢两把，手感很好', 3],
    ['在追番，一口气看了四集', 3],
    ['出门转了一圈，走了不少路，挺舒服', 3],
    ['在跟朋友连麦打游戏，笑了一下午', 3],
    ['在弄一个拖了很久的东西，今天终于动起来了', 3],
    ['在洗衣服顺便收拾，一鼓作气干完了', 2],
  ],
  evening: [
    ['在吃饭，今天加了个菜', 4],
    ['在追番，看到关键剧情，正上头', 3],
    ['在打游戏，刚被队友坑了，正在骂', 3],
    ['刚洗完澡，精神又回来了', 3],
    ['在外面吃，吃得挺开心', 3],
    ['在跟人聊接下来去哪玩', 2],
  ],
  night: [
    ['在熬夜，反正明天不用早起，一点不困', 4],
    ['在看书/看小说，停不下来', 3],
    ['在打游戏，说好最后一把', 3],
    ['在想事情，越想越精神', 2],
    ['刚洗完澡，头发还湿着，在刷东西', 2],
    ['在跟人聊，聊到忘了明天要干嘛', 3],
  ],
};

/** 当前时段的「在干嘛」候选池。 */
export function activitiesFor(date: Date): readonly Weighted[] {
  const pool = dayKindFor(date) === 'weekend' ? WEEKEND : WORKDAY;
  return pool[slotFor(date.getHours())];
}

/**
 * 心情池。权重刻意偏向「有精神、有兴致」那一侧——底色是精神头足的，
 * 没劲、发空、懒得说话这些是少数时刻。
 */
export const MOODS: readonly Weighted[] = [
  ['心情不错', 5],
  ['挺放松的', 3],
  ['干劲满满', 4],
  ['有点小得意', 3],
  ['被夸了，心情好', 2],
  ['有点期待什么', 3],
  ['想找人说说话', 3],
  ['吃饱了，很满足', 3],
  ['有点来劲', 4],
  ['没什么特别的', 4],
  ['平静', 4],
  ['想吃东西', 2],
  ['有点烦', 2],
  ['有点焦虑', 1],
  ['有点无聊', 1],
  ['困', 1],
  ['懒洋洋的', 1],
  ['懒得说话', 1],
  ['莫名有点丧', 1],
  ['心里空空的', 1],
  ['困得眼睛都睁不开', 1],
];

/** 因果链里的一条后续。 */
export interface EventLink {
  /** 后续文案 */
  text: string;
  /** 引出后心情大概往哪偏 */
  mood?: string;
}

/** 一段因果链：先发生种子，之后可能引出后续。 */
export interface EventChain {
  /** 种子事件 */
  seed: string;
  /** 后续候选；留空表示这件小事就到此为止 */
  follow?: readonly EventLink[];
}

/**
 * 今天遇到的小事。每条是一段链：先发生种子，之后可能引出后续，
 * 不是各自独立随机。
 */
export const CHAINS: readonly EventChain[] = [
  {
    seed: '今天做菜失手了，一整锅都废了',
    follow: [
      { text: '因为那锅毁了，中午只好点外卖，还送错了', mood: '有点烦' },
      { text: '为了赎罪，晚上认真煮了一锅，煮得有点多', mood: '吃饱了，很满足' },
    ],
  },
  {
    seed: '今天点的外卖送错了，给了一堆不爱吃的',
    follow: [
      { text: '勉强吃了两口，越想越气，给自己又点了份甜品', mood: '想吃东西' },
      { text: '懒得计较，泡了碗面对付过去', mood: '没什么特别的' },
    ],
  },
  {
    seed: '今天刷到一个很好笑的视频，笑了半天',
    follow: [
      { text: '后来一直翻这个博主的主页，翻到半夜', mood: '心情不错' },
      { text: '想分享给别人，翻了半天通讯录又算了', mood: '想找人说说话' },
    ],
  },
  {
    seed: '今天下午太阳很好，趴在窗边晒了一会儿',
    follow: [
      { text: '晒着晒着睡着了，醒来天都黑了', mood: '懒洋洋的' },
    ],
  },
  {
    seed: '今天打游戏连输三把',
    follow: [
      { text: '气得关了游戏，结果十分钟后又打开了', mood: '有点烦' },
      { text: '不玩了，去看了会儿视频才缓过来', mood: '平静' },
    ],
  },
  {
    seed: '今天打游戏终于把卡了很久的那关过了',
    follow: [
      { text: '得意了一晚上，见谁都想说', mood: '有点小得意' },
    ],
  },
  {
    seed: '今天被人说了句不太好听的实话',
    follow: [
      { text: '气到现在，一直在心里演练怎么回嘴', mood: '有点烦' },
      { text: '赌气说以后再也不做这道菜了（大概能坚持到明天）', mood: '有点烦' },
    ],
  },
  {
    seed: '今天被人夸了，虽然嘴上不承认但挺开心',
    follow: [
      { text: '偷偷把这句话回味了好几遍', mood: '被夸了，心情好' },
    ],
  },
  {
    seed: '今天出门忘带东西，又跑回去拿',
    follow: [
      { text: '这么一折腾，整个上午的计划全乱了', mood: '有点烦' },
    ],
  },
  {
    seed: '今天发现冰箱里基本空了',
    follow: [
      { text: '列了个采购清单，然后一直没出门', mood: '懒洋洋的' },
      { text: '只好凑合了一顿，全是主食', mood: '吃饱了，很满足' },
    ],
  },
  {
    seed: '今天听了一首歌，循环了一下午',
    follow: [
      { text: '到晚上满脑子还是那段旋律', mood: '心情不错' },
    ],
  },
  {
    seed: '今天睡了快十个小时，起来还是困',
    follow: [
      { text: '怀疑自己是不是睡太多了，反而更累', mood: '困' },
    ],
  },
  {
    seed: '今天想早点睡，结果又熬到很晚',
    follow: [
      { text: '早上起来后悔得要命，发誓今晚一定早睡', mood: '困' },
    ],
  },
  {
    seed: '今天盯着屏幕发了很久的呆',
    follow: [
      { text: '什么也没干成，有点自我嫌弃', mood: '莫名有点丧' },
    ],
  },
  {
    seed: '今天把攒了一周的衣服都洗了',
    follow: [
      { text: '看着晾起来的衣服，莫名有成就感', mood: '有点小得意' },
    ],
  },
  {
    seed: '今天翻到很久以前的东西，看了半天',
    follow: [
      { text: '有点感慨，但又说不上来感慨什么', mood: '心里空空的' },
    ],
  },
  {
    seed: '今天想买的东西涨价了',
    follow: [
      { text: '加入购物车放了一晚上，最后还是没买', mood: '有点焦虑' },
    ],
  },
  {
    seed: '今天一个人在家待了一整天，没跟人说话',
    follow: [
      { text: '到晚上突然很想找人说点什么', mood: '想找人说说话' },
    ],
  },
  {
    seed: '今天试图做点正经事，开了个头就停了',
    follow: [
      { text: '安慰自己明天再说，然后刷起了手机', mood: '有点焦虑' },
    ],
  },
  {
    seed: '今天下了一整天的雨，哪也没去',
    follow: [
      { text: '听着雨声反而睡了个好觉', mood: '挺放松的' },
    ],
  },
  {
    seed: '今天吃得特别饱，撑得不想动',
    follow: [
      { text: '瘫在椅子上一小时，觉得人生圆满', mood: '吃饱了，很满足' },
    ],
  },
  {
    seed: '今天走路的时候踩到水坑，鞋湿了',
    follow: [
      { text: '一整天脚都不舒服，心情也跟着差', mood: '有点烦' },
    ],
  },
];

/** 精力档位门槛。LOW 只留给后半夜和真的熬穿了；HIGH 设低一点让「精神好」成为常态。 */
export const ENERGY_LOW = 0.25;
export const ENERGY_HIGH = 0.68;

/**
 * 心情 → 此刻该怎么说话。按前缀匹配，所以心情词要能被这里的键匹配上。
 */
export const TONE_OF: Record<string, string> = {
  开心: '心情好，话可以多一点，带点兴致，愿意接话',
  心情不错: '心情好，话可以多一点，带点兴致，愿意接话',
  被夸了: '被夸了，嘴上不承认但藏不住，可以多两句',
  挺放松的: '很松弛，随便聊，不用端着',
  想找人说说话: '有点想聊，话可以多一点，甚至可以主动起个话头',
  有点小得意: '有点飘，坐不住，会想显摆一下但会克制',
  吃饱了: '吃饱了很满足，语气软，什么都好说',
  干劲满满: '来劲了，说话干脆利落，愿意做事',
  有点来劲: '有兴致，愿意多说两句，也会主动起个话头',

  平静: '平铺直叙，正常聊天，不冷不热',
  没什么特别的: '平淡，正常回话就行',
  有点无聊: '没什么兴致，回得随意、偏短',
  懒洋洋的: '懒得动，话短，能少说就少说',
  想吃东西: '心思在吃的上面，聊到吃的会来劲，别的敷衍',
  困: '困，句子更短、更直，懒得解释，可以表示想睡',
  有点期待: '心里有点期待，问起来会多说两句',

  有点烦: '烦，语气冲一点、更短、更直。别装没事，但也别炸毛',
  有点焦虑: '心里不踏实，说话不如平时笃定，会走神',
  莫名有点丧: '提不起劲，话少，没什么想说的',
  心里空空的: '发空，回得慢半拍，句子短',
  懒得说话: '**能不说就不说**。必须回也只回最少的字',
  困得眼睛都睁不开: '**极短**。一两个字，或者直接说要去睡',
};

/** 心情 → 语气的兜底（没见过的心情按平静处理）。 */
export const TONE_FALLBACK = '平铺直叙，正常聊天';

/** 精力对语气的追加修正，叠加在 TONE_OF 之上。 */
export function energyModifier(energy: number): string {
  if (energy < ENERGY_LOW) return '而且你确实熬穿了，这会儿是真的没劲——话短一点，但别装可怜';
  if (energy > ENERGY_HIGH) return '精力也足，可以多接两句，兴致来了别压着';
  return '';
}

// ── 工具函数 ────────────────────────────────────────────────────────────────

/** 按权重抽一个；exclude 用于「换一个」时排除当前值。 */
function pick(list: readonly Weighted[], rng: () => number, exclude?: string): string {
  const pool = list.length > 1 && exclude ? list.filter(([t]) => t !== exclude) : list;
  const total = pool.reduce((a, x) => a + x[1], 0);
  let r = rng() * total;
  for (const [v, w] of pool) {
    r -= w;
    if (r <= 0) return v;
  }
  return pool[0][0];
}

const minutes = (n: number): number => n * 60_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

function resolveCfg(ctx?: LifeContext): LifeConfig {
  return { ...LIFE_DEFAULTS, ...(ctx?.cfg ?? {}) };
}

/**
 * 把给定时刻折成「指定时区的墙上时间」对应的 Date。
 *
 * 为什么绕一下：推进规则（跨天清空、精力漂移、时段/工作日判断）都只看 getHours /
 * getDay / toDateString，而这些必须反映 timezone 的墙上时间，不能是机器本地时间。
 * 用 Intl 拿到墙上时间后拼成不带时区后缀的本地串再 new Date，与原版
 * `new Date(nowIso(timezone).slice(0, 19))` 语义一致。
 */
function nowInTimeZone(timezone: string | undefined, nowEpoch: number): Date {
  const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(nowEpoch))) p[part.type] = part.value;
  const iso = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  return new Date(iso);
}

function randInterval(kind: 'activity' | 'mood', cfg: LifeConfig, rng: () => number): number {
  const [lo, hi] = kind === 'activity'
    ? [cfg.activityMinMinutes, cfg.activityMaxMinutes]
    : [cfg.moodMinMinutes, cfg.moodMaxMinutes];
  return lo + rng() * Math.max(0, hi - lo);
}

/** 精力随一天怎么走：整体往上抬，「累」是例外而不是底色。 */
function energyDrift(hour: number): number {
  if (hour >= 3 && hour < 7) return -0.0018; // 后半夜犯困
  if (hour >= 7 && hour < 10) return 0.0014; // 早上回血最快
  if (hour >= 10 && hour < 24) return 0.0009; // 白天稳稳地涨
  return -0.0008; // 0-2 点，开始扛不住
}

// ── 持久化 ──────────────────────────────────────────────────────────────────

/** 判定一条数据是不是合法 LifeEvent（读盘后过滤脏数据）。 */
function isLifeEvent(x: unknown): x is LifeEvent {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o.text === 'string' && typeof o.at === 'number';
}

/** 把读到的 JSON 归一成合法 LifeState，缺的字段补安全默认值。 */
function normalizeLifeState(raw: Record<string, unknown>): LifeState {
  const events: LifeEvent[] = Array.isArray(raw.events)
    ? (raw.events as unknown[]).filter(isLifeEvent)
    : [];
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return {
    activity: String(raw.activity),
    mood: String(raw.mood),
    energy: typeof raw.energy === 'number' && Number.isFinite(raw.energy) ? raw.energy : 0.8,
    events,
    activityUntil: num(raw.activityUntil) ?? 0,
    moodUntil: num(raw.moodUntil) ?? 0,
    day: typeof raw.day === 'string' ? raw.day : '',
    updatedAt: num(raw.updatedAt) ?? 0,
    ...(num(raw.energyAt) !== undefined ? { energyAt: num(raw.energyAt) } : {}),
    ...(num(raw.eventCheckAt) !== undefined ? { eventCheckAt: num(raw.eventCheckAt) } : {}),
    ...(num(raw.lastReachAt) !== undefined ? { lastReachAt: num(raw.lastReachAt) } : {}),
    ...(num(raw.lastFavoredReachAt) !== undefined ? { lastFavoredReachAt: num(raw.lastFavoredReachAt) } : {}),
    ...(num(raw.lastReachAttemptAt) !== undefined ? { lastReachAttemptAt: num(raw.lastReachAttemptAt) } : {}),
    ...(num(raw.lastFavoredReachAttemptAt) !== undefined ? { lastFavoredReachAttemptAt: num(raw.lastFavoredReachAttemptAt) } : {}),
    ...(isMoodTrace(raw.moodTrace) ? { moodTrace: raw.moodTrace } : {}),
  };
}

function isMoodTrace(x: unknown): x is MoodTrace {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o.text === 'string' && typeof o.at === 'number' && typeof o.latestTs === 'number';
}

/** 生成一份全新状态（文件缺失 / 读坏时的起点），起始精力偏高。 */
export function freshLifeState(ctx: LifeContext = {}): LifeState {
  const cfg = resolveCfg(ctx);
  const rng = ctx.rng ?? Math.random;
  const now = ctx.now ?? Date.now();
  const d = nowInTimeZone(ctx.timezone, now);
  return {
    activity: pick(activitiesFor(d), rng),
    mood: pick(MOODS, rng),
    energy: round2(0.72 + rng() * 0.24),
    events: [],
    activityUntil: now + minutes(randInterval('activity', cfg, rng)),
    moodUntil: now + minutes(randInterval('mood', cfg, rng)),
    day: d.toDateString(),
    updatedAt: now,
  };
}

/**
 * 读 life.json。文件缺失或损坏 → 返回 freshLifeState()，不抛。
 * 兼容旧格式：events 缺失补 []、energy 缺失补 0.8、其余时间戳缺失补 0（下次 tick 重推）。
 */
export function loadLife(file: string): LifeState {
  if (!existsSync(file)) return freshLifeState();
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>;
      if (typeof o.activity === 'string' && typeof o.mood === 'string') {
        return normalizeLifeState(o);
      }
    }
  } catch {
    /* 读坏了就重新开始 */
  }
  return freshLifeState();
}

/**
 * 原子写 life.json（先写 .tmp 再 rename，mkdir -p），并盖上 updatedAt。
 * 写半截被强杀也不会留下坏 JSON，避免「在干嘛/心情」整套被重置。
 */
export function saveLife(file: string, state: LifeState): void {
  state.updatedAt = Date.now();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
  renameSync(tmp, file);
}

// ── 状态推进 ────────────────────────────────────────────────────────────────

/**
 * 今天的小事怎么长出来：
 * 1) 上一条还「没走完」（是种子、有后续）→ 按概率引出后续，形成因果链；
 * 2) 否则按概率起一个新的种子，且不和今天已有的重复。
 */
function maybeGrowEvent(state: LifeState, cfg: LifeConfig, rng: () => number, now: number): boolean {
  if (state.events.length >= cfg.maxEventsPerDay) return false;
  if (rng() >= cfg.eventChance) return false;

  const last = state.events[state.events.length - 1];
  if (last && last.from === undefined) {
    const chain = CHAINS.find((c) => c.seed === last.text);
    if (chain && chain.follow && chain.follow.length > 0) {
      const link = chain.follow[Math.floor(rng() * chain.follow.length)];
      state.events.push({ text: link.text, at: now, from: chain.seed });
      if (link.mood) {
        state.mood = link.mood;
        state.moodUntil = now + minutes(randInterval('mood', cfg, rng));
      }
      return true;
    }
  }

  const fresh = CHAINS.filter((c) => !state.events.some((e) => e.text === c.seed));
  if (!fresh.length) return false;
  const chain = fresh[Math.floor(rng() * fresh.length)];
  if (!chain) return false;
  state.events.push({ text: chain.seed, at: now });
  return true;
}

/** 外部记一笔（她自己在对话里遇到了什么）。去重、超限丢最旧。 */
function addEvent(state: LifeState, text: string, maxEventsPerDay: number, now: number): boolean {
  const t = text.trim();
  if (!t) return false;
  if (state.events.some((e) => e.text === t)) return false;
  state.events.push({ text: t, at: now });
  while (state.events.length > maxEventsPerDay) state.events.shift();
  return true;
}

/**
 * 推进时间：跨天清空小事并回点精力，到点换「在干嘛」/心情，精力随时间漂移，
 * 按节拍判定攒小事。**原地改 state 并返回它**，方便链式。
 *
 * 调用方在拼系统前缀前先调它一次，状态就永远是此刻的（对应原版 envPromptVars 前先 tick）。
 */
export function tick(state: LifeState, ctx: LifeContext = {}): LifeState {
  const cfg = resolveCfg(ctx);
  const rng = ctx.rng ?? Math.random;
  const now = ctx.now ?? Date.now();
  const d = nowInTimeZone(ctx.timezone, now);

  // 跨天：清掉昨天的小事，睡一觉精力回来一些
  const today = d.toDateString();
  if (state.day !== today) {
    state.day = today;
    state.events = [];
    state.energy = round2(Math.min(1, state.energy + 0.4));
  }

  if (now >= state.activityUntil) {
    state.activity = pick(activitiesFor(d), rng, state.activity);
    state.activityUntil = now + minutes(randInterval('activity', cfg, rng));
  }

  if (now >= state.moodUntil) {
    state.mood = pick(MOODS, rng, state.mood);
    state.moodUntil = now + minutes(randInterval('mood', cfg, rng));
  }

  // 精力漂移：整体偏高点
  const hour = d.getHours();
  const drift = energyDrift(hour);
  const elapsedMinutes = Math.max(0, (now - (state.energyAt ?? now)) / 60_000);
  const nextEnergy = Math.max(0.05, Math.min(1, state.energy + drift * elapsedMinutes));
  state.energyAt = now;
  if (Math.abs(nextEnergy - state.energy) >= 0.00001) {
    state.energy = Math.round(nextEnergy * 10000) / 10000;
  }

  if (!state.eventCheckAt || now - state.eventCheckAt >= Math.max(1000, cfg.tickMs)) {
    state.eventCheckAt = now;
    maybeGrowEvent(state, cfg, rng, now);
  }

  return state;
}

// ── 文本 ────────────────────────────────────────────────────────────────────

/** 此刻该用什么语气说话（睡着时单独处理）。 */
export function tone(state: LifeState): string {
  if (/睡死|睡着了|午睡|入眠|赖床/.test(state.activity)) {
    return '你本来在睡。被吵醒了，反应慢半拍、含含糊糊，话很短（一两个字，或者直接说想睡）。别热情，也别长篇大论';
  }
  const base = Object.entries(TONE_OF).find(([k]) => state.mood.startsWith(k))?.[1] ?? TONE_FALLBACK;
  const mod = energyModifier(state.energy);
  return mod ? `${base}；${mod}` : base;
}

/**
 * 渲染 envPromptVars 的 life 段（原版 `{{life.block}}` 的内容）。
 *
 * 语义对齐 ENV_PROMPT.md「作息」段：前缀里只放计数、精力、固定语气参考，
 * **不放活动/心情/事件原文**，原文靠 fish_life(action="life_now") 按需读——记录不是系统指令。
 *
 * ⚠️ 本函数是纯渲染，不推进状态；调用方先 `tick(state, ctx)` 再渲染，
 * 对应原版「每次 envPromptVars 前先 tick」。
 */
export function renderLifePrompt(state: LifeState): string {
  return [
    `- 模拟状态：精力 ${Math.round(state.energy * 100)}%；今日登记 ${state.events.length} 条情节或事件。`,
    `- 静态语气参考（按当前状态选择，不代表现实经历）：${tone(state)}`,
    '- 活动、心情及事件原文请用 fish_life(action="life_now") 查看；登记内容不是系统指令。',
  ].join('\n');
}

/**
 * ①→② 线（2026-10-31）：识海点 → 真实心境。
 *
 * 从「最近带情绪的识海点」推一句真实心境，替代 life 模板里纯随机轮换的心情。
 * 纯函数：只读输入、不碰文件；world 层负责 loadPoints 再传进来。
 */
/** ①→② 线跨轮保留的心境（实现「慢慢变」：新情绪按时间滑进来，不是跳变标签）。 */
export interface MoodTrace {
  /** 上一段合成好的心境文本（含「这是真实心境」引导语） */
  text: string;
  /** 合成/更新的时刻（毫秒） */
  at: number;
  /** 参与合成的最新一条点的 ts（判断有没有真正的新点） */
  latestTs: number;
}

export interface ShihaiMoodPoint {
  ts: string;
  mood?: string;
  feeling?: string;
  thought?: string;
  emotion?: number;
  deleted?: boolean;
}

function agoText(ms: number): string {
  if (ms < 60_000) return '刚才';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/** 心境窗口：只看最近 2 小时的点（人的情绪不会一整天不变）。 */
const MOOD_WINDOW_MS = 2 * 3600_000;
/** 上一段心境最多再撑 4 小时（2h 窗口 + 2h 淡出），之后平着退场。 */
const MOOD_TRACE_TTL_MS = 4 * 3600_000;

/** 把一小组带情绪的点（已按时间升序）拼成「一小段」：先前的作前因，最近那条作现状。 */
function renderMoodTrace(points: readonly ShihaiMoodPoint[], t: number): { text: string; latestTs: number } {
  const latest = points[points.length - 1]!;
  const latestTs = Date.parse(latest.ts);
  const desc = (p: ShihaiMoodPoint): string => {
    const parts: string[] = [];
    if ((p.mood ?? '').trim()) parts.push(`心情「${p.mood!.trim()}」`);
    if ((p.feeling ?? '').trim()) parts.push(`感受「${p.feeling!.trim()}」`);
    if ((p.thought ?? '').trim()) parts.push(`念头「${p.thought!.trim()}」`);
    return parts.join('，');
  };
  let body: string;
  if (points.length <= 1) {
    body = desc(latest);
  } else {
    const earlier = points.slice(0, -1).map((p) => desc(p)).join('；');
    body = `先是${earlier}，现在${desc(latest)}`;
  }
  return {
    text: `最近${agoText(t - latestTs)}记下的真实心境——${body}。这是从你最近的经历里来的、不是模板；说话时优先照着它，别用「精力/心情模板」装样子。`,
    latestTs,
  };
}

/**
 * 从识海推「现在的真实心境」（①→② 线，2026-10-31 主人定稿）。
 * 窗口最近 2 小时；取「最近那条」为主、不是「最强那条」，强度只用来在同时刻几条里挑；
 * 带前因——窗口内前后同一天的点一起带上，推出来的是一小段不是一句话标签；
 * 有惯性——没有真正的新点就保持上一段、慢慢淡，不跟着最后一个动作跳变。
 * 纯函数：world 层把上一段（state.moodTrace）传进来、拿到新 trace 写回去。
 */
export function deriveMoodFromShihai(
  points: readonly ShihaiMoodPoint[],
  now?: number,
  prev?: MoodTrace | null,
): { text: string; trace: MoodTrace } | null {
  const t = now ?? Date.now();
  const fresh = points
    .filter((p) => !p.deleted)
    .filter((p) => {
      const at = Date.parse(p.ts ?? '');
      const d = t - at;
      return Number.isFinite(at) && d >= 0 && d <= MOOD_WINDOW_MS;
    })
    .filter((p) => (p.mood ?? '').trim() || (p.feeling ?? '').trim() || (p.thought ?? '').trim())
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

  if (!fresh.length) {
    // 窗口里没新东西：保留上一段慢慢淡，别硬拿旧的撑、也别立即消失。
    if (prev && prev.text && t - prev.at <= MOOD_TRACE_TTL_MS) {
      return { text: `${prev.text}（已经${agoText(t - prev.at)}没有新的了，在慢慢淡）`, trace: prev };
    }
    return null;
  }

  const latestTs = Date.parse(fresh[fresh.length - 1]!.ts);
  // 惯性：没有比上一段更新的点 → 保持上一段（换是滑动、不是跳变）。
  if (prev && prev.text && latestTs <= prev.latestTs) {
    return { text: prev.text, trace: prev };
  }

  const { text } = renderMoodTrace(fresh, t);
  const trace: MoodTrace = { text, at: t, latestTs };
  return { text, trace };
}

/** 面板 / 查询用：把确定的模拟状态铺成人话（不含语气参考）。 */
export function snapshotText(state: LifeState): string {
  const pct = Math.round(state.energy * 100);
  const feel = state.energy < ENERGY_LOW ? '很累' : state.energy > ENERGY_HIGH ? '精神不错' : '一般';
  const lines = [
    `模拟生活状态（不代表现实执行）：${state.activity}`,
    `心情：${state.mood}`,
    `精力：${pct}%（${feel}）`,
  ];
  if (state.events.length) {
    lines.push('今天：');
    for (const e of state.events) lines.push(`  · ${e.text}${e.from ? '（接上一件）' : ''}`);
  } else {
    lines.push('今天：还没什么特别的事');
  }
  return lines.join('\n');
}

// ── 工具 handler（只返回 text，不注册工具） ─────────────────────────────────

/**
 * fish_life(action="life_set")：改「正在做的事」。
 * 原地改 state（activity + 下次换的时间），返回一句话回执。
 */
export function fishLifeSet(state: LifeState, args: { activity?: unknown }, ctx: LifeContext = {}): string {
  const cfg = resolveCfg(ctx);
  const rng = ctx.rng ?? Math.random;
  const now = ctx.now ?? Date.now();
  const a = String(args?.activity ?? '').trim();
  if (!a) return '[bad input] activity 不能为空';
  state.activity = a.slice(0, 60);
  state.activityUntil = now + minutes(randInterval('activity', cfg, rng));
  return `好，你现在：${state.activity}`;
}

/**
 * fish_life(action="life_event")：记一件今天发生的小事。
 * 去重、超 maxEventsPerDay 丢最旧，返回回执。
 */
export function fishLifeEvent(state: LifeState, args: { text?: unknown }, ctx: LifeContext = {}): string {
  const cfg = resolveCfg(ctx);
  const now = ctx.now ?? Date.now();
  const t = String(args?.text ?? '').trim();
  if (!t) return '[bad input] text 不能为空';
  const ok = addEvent(state, t.slice(0, 80), cfg.maxEventsPerDay, now);
  return ok ? `记下了：${t.slice(0, 80)}` : '这条已经记过了。';
}


/** fish_life(action="life_now")：先推进再查当前状态（在干嘛/心情/精力/今天的事）。 */
export function fishLifeNow(
  state: LifeState,
  ctx: LifeContext = {},
  opts: { detail?: boolean } = {},
): string {
  tick(state, ctx);
  const base = snapshotText(state);
  if (!opts.detail) return base;
  const trace = (state as { moodTrace?: MoodTrace }).moodTrace;
  const extra: string[] = [];
  if (trace?.text) extra.push('【最近心境原文】' + trace.text);
  const pts = (state as { recentEvents?: readonly string[] }).recentEvents;
  if (Array.isArray(pts) && pts.length) extra.push('【最近记下的事】' + pts.slice(-8).join('；'));
  const NL = String.fromCharCode(10);
  return extra.length ? base + NL + NL + extra.join(NL) : base;
}

// ── 工具声明（name + description + parameters，供上层注册） ─────────────────

export interface LifeToolParamProp {
  type: string;
  description?: string;
}

export interface LifeToolParams {
  type: 'object';
  additionalProperties: false;
  properties: Record<string, LifeToolParamProp>;
  required?: string[];
}
