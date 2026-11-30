/**
 * 配置：默认值 + WebUI 的配置组（表情包 / 记忆与鱼脑十模块）。
 *
 * 键名规则沿用 Coo 的约定：配置组里写 `worlds.fishtools.<点号路径>`，
 * 值直接落在 `data/home/companion/config.json` 的 `worlds.fishtools` 下面。
 * `x-hot: true` 的项改完即时生效（World 里读的是 `ctx.cfg` 活引用）；
 * `x-hot: false` 的项 WebUI 会标「重启 World」——那些值是 start() 里读走/排定时器的。
 *
 * 分组按鱼脑十模块走（2026-10-29 配置框架整理）：
 *   ① 主动找我      `brain.purpose.*` + `brain.reachMaterial.enabled` → 组 `world:fishtools.brain.purpose`
 *   ② 身份          —— 目前无配置项（identity.ts 还没被 world 接线，见 42 号文档）
 *   ③ 容量          `memory.capacity.*`        → 组 `world:fishtools.memory.capacity`
 *   ④ 隐私脱敏      —— 目前无配置项（sanitize.ts 是硬策略，见 42 号文档）
 *   ⑤ 唤起/召回      `memory.recall.*` + `memory.props.*` + `memory.ownerQq`（在既有 memory 组里）
 *   ⑥ 行为          —— 目前无配置项（behavior.ts 从 humanlike 状态算，无参数）
 *   ⑦ 学习巩固      `memory.consolidate.*`     → 组 `world:fishtools.memory.consolidate`
 *   ⑧ reason        —— 未实现，**故意不给配置项**（避免"有配置没功能"）
 *   ⑨ 看过的视频    `brain.media.enabled`      → 组 `world:fishtools.brain.media`
 *   ⑩ play          —— 未实现，**故意不给配置项**
 *
 * 默认值铁律：数值一律 import 真源（`MAINTAIN_DEFAULTS` / `CAPACITY_DEFAULTS` /
 * `DEFAULT_PURPOSE_CONFIG`）或与之逐字一致，不许在面板里另写一套数字。
 */
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import { CAPACITY_DEFAULTS, MAINTAIN_DEFAULTS } from './memory/maintain.ts';
import type { CapacityConfig, MaintainConfig } from './memory/maintain.ts';
import { DEFAULT_PURPOSE_CONFIG } from './brain/purpose.ts';
import type { PurposeConfig } from './brain/purpose.ts';
// humanlike 三块替身（2026-10-31）：配置默认值 import 真源（模块各自的 DEFAULT）
import { DEFAULT_AFFINITY_CONFIG } from './affinity.ts';
import type { AffinityConfig } from './affinity.ts';
import { LIFE_DEFAULTS } from './life.ts';
import type { LifeConfig } from './life.ts';
import { TOGETHER_DEFAULTS } from './together.ts';
import type { TogetherConfig } from './together.ts';
// 事件折叠闸（2026-11-01）：高频来源折成一行摘要，默认值在 fold.ts（不动这里写死）
import { FOLD_DEFAULTS, type FoldConfig } from './fold.ts';
// 2026-11-05 配置页整改：守夜与身份两组以前「代码在读、面板没有」
import { WATCH_DEFAULTS } from './watch.ts';
import type { WatchConfig } from './watch.ts';
import { EMPTY_IDENTITY } from './identity.ts';
import type { Identity } from './identity.ts';

export const FISHTOOLS_ID = 'fishtools';

export const FISHTOOLS_NATIVE_DEFAULTS = Object.freeze({
  automaticRecall: true,
  background: true,
  starLimit: 6000,
});

export type FishToolsPreset = 'full' | 'lean' | 'custom';

export interface FishToolsModulesConfig {
  /** 表情包挑选与看图（fish_sticker / fish_sticker_view） */
  sticker: boolean;
  /** 意愿与目标账本（fish_want） */
  want: boolean;
  /** 识海运维、见闻与好感度（fish_shihai） */
  shihai: boolean;
  /** 作息与共同经历（fish_life） */
  life: boolean;
}

/** 默认全开，保证老用户零破坏；新用户可通过 preset: "lean" 一键切到纯记忆精简模式。 */
export const FISHTOOLS_MODULES_DEFAULTS: FishToolsModulesConfig = {
  sticker: true,
  want: true,
  shihai: true,
  life: true,
};

export function resolveEnabledModules(cfg?: Partial<FishToolsConfigSection>): FishToolsModulesConfig {
  if (cfg?.preset === 'lean') {
    return { sticker: false, want: false, shihai: false, life: false };
  }
  if (cfg?.preset === 'full') {
    return { sticker: true, want: true, shihai: true, life: true };
  }
  const raw = cfg?.modules;
  return {
    sticker: (raw?.sticker ?? FISHTOOLS_MODULES_DEFAULTS.sticker) && cfg?.sticker?.enabled !== false,
    want: raw?.want ?? FISHTOOLS_MODULES_DEFAULTS.want,
    shihai: raw?.shihai ?? FISHTOOLS_MODULES_DEFAULTS.shihai,
    life: raw?.life ?? FISHTOOLS_MODULES_DEFAULTS.life,
  };
}

export interface FishToolsConfigSection {
  enabled: boolean;
  /**
   * 模块预设（v0.4.1 新增，缺省保持老行为全开）：
   * - `full` / 缺省：全部 8 工具开启；
   * - `lean`：纯记忆精简模式（仅下发 fish_memory / fish_note / fish_check 3 个核心工具，省 ~52.9% 工具定义 Token）；
   * - `custom`：按 `modules.*` 逐项开关。
   */
  preset?: FishToolsPreset;
  modules?: Partial<FishToolsModulesConfig>;
  native?: { automaticRecall: boolean; background: boolean; starLimit: number };
  /**
   * 时间替身（2026-11-01 主人 11:31「把这种容易被覆盖的弄到插件里挂着」）：
   * 原来钉在 persona.ts 的补丁里，Coo 本体一升级就被冲掉；搬进世界层跟 fishtools 走。
   * 关掉就不注册 fish_check(action="now")；timeZone 留空 = 跟操作系统（`Intl` 的 resolvedOptions）。
   */
  clock?: { enabled: boolean; timeZone: string };
  /**
   * 事件折叠闸（2026-11-01 主人 11:5x「看看其他频繁的地方都可以考虑这个」）：
   * 星邮这类一条消息一条 event 的来源，攒到 K 条就折成一行摘要，原文留事件库按需展开。
   * 该叫醒的（@我、私聊、点名、邀请/报到/缺人）原样投递，不进折叠。
   */
  fold?: FoldConfig;
  sticker: {
    enabled: boolean;
    chance: number;
    cooldownSec: number;
    indexFile: string;
    emojiDir: string;
    /** 看图时单张上限（MB）：超过只回文件名，不塞进上下文。 */
    viewMaxMB: number;
    /** 面板缩略图单张上限（MB）：只是传给浏览器显示，可以比 viewMaxMB 大。 */
    thumbMaxMB: number;
    /** 图片库目录（qq_image 存图的地方），fish_sticker(action="keep") 从这里挑图入库。 */
    imageDir: string;
  };
  /**
   * humanlike 三块替身（2026-10-31 主人 m02876 批准，为卸 humanlike 做准备）。
   * 缺项由模块各自的 DEFAULT（affinity.ts / life.ts / together.ts）兜底。
   */
  affinity?: Partial<AffinityConfig>;
  life?: Partial<LifeConfig>;
  together?: Partial<TogetherConfig>;
  /** 守夜（2026-11-05）：watch.ts 一直按这 10 个键在跑，面板以前没有。 */
  watch?: Partial<WatchConfig>;
  /** 身份（2026-11-05）：world.ts 启动就读 identity.ts，填错会认错人。 */
  identity?: Partial<Identity>;
  /**
   * 鱼脑 ① / ⑨：brain 层的开关。
   *
   * 2026-10-29 补：world.ts 早就按 `cfg.brain?.purpose` / `cfg.brain?.media` /
   * `cfg.brain?.reachMaterial` 在读，但 config.ts 里**从来没声明过这些键** ——
   * 结果面板上看不见，内测想调只能改 config.json 或改代码（"功能在跑、开关找不到"）。
   */
  brain?: {
    /** ① 主动找我：整份 PurposeConfig（缺项由 brain/purpose.ts 的 DEFAULT_PURPOSE_CONFIG 兜底） */
    purpose?: Partial<PurposeConfig>;
    /** ① 主动找我：humanlike 的 life.reach 触发后，补一段「最近有什么值得说」的素材 */
    reachMaterial?: { enabled?: boolean };
    /** ⑨ 看过的视频：把 browser.video.scene 采样聚合成「一次观看」写进 media.jsonl */
    media?: { enabled?: boolean };
    /**
     * ⑥ 行为的状态来源（2026-10-29 路线 A「自主独立」）。
     *   `auto`（默认）—— 鱼脑**自己算**（selfstate + lifecontent），不读人味任何文件；
     *   `humanlike`     —— 读人味 json（回滚 / 并行对比用）。
     * 改了即时生效（每次渲染都会重新取），不需重启。
     */
    behavior?: { mode?: 'auto' | 'humanlike' };
    /**
     * ② 身份册（2026-10-29 接线）：从 `identities.jsonl` + `profiles.jsonl` + `entries.jsonl` 反推出「谁是谁」。
     * 进 system 前缀时**只给昵称、不给 QQ 号**（QQ 进前缀容易被截图外泄）。
     */
    identity?: { enabled?: boolean };
    /**
     * ⑪ 常驻人物卡（2026-10-30，主人 2.0 图「心光」的常驻灯之一）：
     * 「记人不该靠检索，该像常驻的小卡片，见到人就在」。
     * 关掉后 `ENV_PROMPT.md` 的 `{{fishtools.cards}}` 输出空串（前缀里少一段，不改行为）。
     */
    cards?: { enabled?: boolean };
    /** 2026-10-30（S-4）场子状态文件（workspace/state/<会话键>.md，≤200 字，模板拼装零模型） */
    stateCard?: { enabled?: boolean };
    /** 2026-10-30（S-5）一行接续摘要（距上次开口 >5 分钟 + 场里有新消息时给一行） */
    resumeLine?: { enabled?: boolean };
    /**
     * ⑧ reason（2026-10-29 接线）：现在只跑 **shadow**（把"她本来会怎么判"写进 decisions.jsonl，
     * **不改变任何实际行为**）。24 小时拿到分布后再标阈值、再真正开闸。
     * `shadow: false` 可以完全关掉这项观察。
     */
    reason?: { shadow?: boolean };
    /**
     * ⑩ play（2026-10-29 接线）：同样只跑 shadow（记录"她本来会不会玩、被哪道闸挡"），
     * 不会真去玩、不会冒泡。题材来源已改成她自己的记忆（`gamelearn.ts`），不再读人味 learn.json。
     */
    play?: { shadow?: boolean };
  };
  memory: {
    enabled: boolean;
    /** 归档落盘目录（建议放在 Coo 的工作区里，她才能自己 list/grep 到）。 */
    dir: string;
    intervalSec: number;
    /**
     * 2026-10-29 新增（⑤ 召回素材层）：L2 命题 + 媒体记忆是否进检索池。
     * world.ts 的 memoryEntries() 读它（`!== false` 才算开）。
     * 注意：media.jsonl 也在这同一个 if 里，关掉它会连「看过的视频」一起关。
     */
    props?: {
      enabled?: boolean;
      /**
       * 2026-11-10 新增（W13 假场子闸）：L2a 命题的 `scope.chatKey` 有一大批根本不是场子
       * （日结页模板标题 `n时间线（索引…）` 16,100 条、交接页、牌局账、SESSION_STATE 等），
       * 它们归一不出 `pet`/`p<QQ>`/`g<QQ>`，跨会话闸必然全剔，白占词表白吃检索预算。
       * `on`（默认）= 还原真实地址，还原不出来的不进自动召回池；
       * `shadow` = 只统计（写 memory/.props-scope-stats.json）不丢，部署第一步用来核对；
       * `off` = 完全旧行为（回滚）。
       */
      scopeStrict?: 'off' | 'shadow' | 'on';
    };
    /**
     * 视觉记忆（2026-10-29 新增，⑥号补的洞）：她看过/挑过/收过的表情包与图片。
     * 记的不是"图里有什么"（没有视觉模型），而是**语境**：哪张、在哪个会话、谁发的、当时在聊什么、她挑它想表达什么。
     */
    visual?: { enabled?: boolean };
    /**
     * 笔记本（2026-10-29 新增，按桌宠实测）：她手写的 PARTNER.md / rules.md / knowledge / handoffs
     * 也扫进检索池。**只读**、不改那些文件、不进 entries.jsonl。
     */
    notes?: { enabled?: boolean };
    /**
     * 2026-10-30 新增（H2）「清理上下文那一刻」：自动交接稿 + 醒来重认。
     * world.ts 的 `handoffEnabled()` / `autoHandoffTick()` / `maybeRehydrateHandoff()` 读它。
     *   · `enabled`（默认 true）：关掉后**既不写交接稿也不做重认**（一个文件都不动）；
     *   · `everyMin`（默认 25，允许 20~30）：自动交接稿的滚动周期（分钟）。
     *     会话空档（20 分钟没人说话）另有一条触发，不受这个值影响。
     */
    handoffRehydrate?: { enabled?: boolean; everyMin?: number };
    /**
     * 2026-10-29 新增：主人 QQ，决定命题的权重基数（主人 4.0 / 别人 1.5）。
     * 默认空串 = 一律 1.5，和加这个键之前的行为一致。
     */
    ownerQq?: string;
    /**
     * 2026-11-10 新增（P0-1）：privacy 单一真源的两个开关，默认值都 = 旧行为，逐项可回滚。
     *   · `ownerIdUnify`：写入口是否用真主人号代替硬编码 `1000000000`；
     *   · `flowMatrix`：召回是否走「主体 × 形态」矩阵（P0 仅影子读取，注入端 P1 才开）。
     */
    privacy?: { ownerIdUnify?: boolean; flowMatrix?: boolean };
    /**
     * 2026-11-10 新增（P0-3）：只读影子召回。默认全关；开了只写 memory/shadow/shadow-audit.jsonl，
     * 不改变注入内容、不写 entries。字段含义见 memory.shadow.* 的面板描述。
     */
    shadow?: { enabled?: boolean; audit?: boolean; echoProbe?: boolean; maxRows?: number };
    /** 2026-10-28 新增：铁律层（必须记住、跟话题无关、不许忘的规矩） */
    rules?: {
      enabled?: boolean;
      /** 规矩文件（相对 memory.dir，或绝对路径）。一行一条，`- ` 开头 */
      file?: string;
      /** 常驻进环境提示的长度上限（字） */
      maxChars?: number;
      /** 2026-10-28 新增：规矩候选捕获（半自动。捕获只写候选文件，不生效） */
      mine?: {
        enabled?: boolean;
      };
      /** 候选文件名（相对 memory.dir，或绝对路径） */
      pendingFile?: string;
    };
    /**
     * 2026-10-29 新增（7号 ⑦ 学习）：夜间巩固的真实入口。
     * `consolidate()` 六算子原来只有单测在调，生产零调用 —— 这里给它配上定时器参数。
     */
    consolidate?: MaintainConfig;
    /**
     * 2026-10-29 新增（③ 容量）：条目上限与索引预算。
     * 1734 条时建索引 16~30ms；涨到几万条会打爆 autoRecallTick 的 1.5s 轮询，所以先设闸。
     */
    capacity?: CapacityConfig;
    /** 2026-10-28 新增：记忆召回（entries.jsonl 检索 + 每轮环境块 + 工具） */
    recall: {
      enabled: boolean;
      /** 注入块字数上限（≈1.6 字/token，520 字 ≈ 325 token） */
      blockChars: number;
      /** 工具 fish_memory 最多返回几条 */
      topK: number;
      /** 自动回想：收到新消息就查一次（2026-10-28 起） */
      autoInject?: boolean;
      /** 工具检索门槛（旧绝对分口径，自动回想已改用 covMin） */
      minScore?: number;
      cooldownSec?: number;
      minShared?: number;
      echoWindowMin?: number;
      dfMaxCount?: number;
      maxMs?: number;
      /**
       * 2026-10-30（L-1）冷库回捞总开关（默认 true）。
       * 关掉 = 回到纯热库：一句都不读冷库（0 次解压/0 次读盘）。
       */
      coldLookup?: boolean;
      /**
       * 2026-10-30（fish_memory(action="recall") 统一入口）识海 + 鱼脑合成回执的开关与预算。
       * `enabled=false` 一行就能回到今天（工具不注册）；`selfCrossSummary=false` 关掉跨场子窄门。
       */
      unified?: {
        enabled?: boolean;
        shihaiDir?: string;
        budgetChars?: number;
        shihaiLimit?: number;
        selfCrossSummary?: boolean;
        /**
         * 2026-10-30（主人拍板）识海 journal 的每日只读备份，默认 true。
         * 备份跟着 Coo 生命周期走：启动 5 分钟后查一次、之后每 6 小时查一次、**每天最多真跑一次**
         * （闸记在 `memory/shihai-backup/_last.json`）。关掉 = 定时器直接返回，连状态都不读。
         * 为什么要它：识海 `compact()` 满 4000 行会原地重写、丢掉全部 op 历史，而它自己零备份。
         */
        shihaiBackup?: boolean;
      };
      /**
       */
      crossChat?: boolean;
      /** 多路召回条数（rerank.ts） */
      poolTopK?: number;
      /** 覆盖度门槛：候选覆盖了消息里多少信息量才算命中 */
      covMin?: number;
      /**
       * cov 的用法：'filter'（默认，低于 covMin 直接丢）/ 'rank'（只当排序信号，不丢人）。
       * 实测（68 题回放）：filter 口径下召回出池只剩 2.5 条，真命中在进闸门之前就被筛掉了。
       */
      covMode?: 'filter' | 'rank';
      /**
       * 把 cov 融回 final 的权重（0~1，默认 0 = 不融，保持旧行为）。
       * 为什么要融：coverageRank 只重排不改 final，真命中的 final 仍是 0.03~0.11 的原始分，
       * 被 autoMinScore 0.25 的地板整批压掉 —— 召回层命中、注入层全空手的直接原因。
       */
      covScore?: number;
      /** 召回深池下限（cap 至少放到这么多条，给下游闸门挑；默认 0 不启用） */
      gatePool?: number;
      /** 自动回想要的「原话直查」置顶是否生效（默认 true；关掉可少占 cap 名额） */
      exactLookup?: boolean;
      /**
       * 近重复折叠阈值（bigram Jaccard，0=关，默认关；建议 0.8）。
       * 同一件事连着说几遍时（实测「我闺女…」系列 8 条）它们互相挤占 cap，
       * 真命中被压到 #5~#6，折叠后同一段话只占一个名额。
       */
      dedupe?: number;
      /** 每次最多想起来几条 */
      cap?: number;
      /** 召回阶段先剔掉「这条消息自己」 */
      stripEcho?: boolean;
      /**
       * 「刚说过」回声判据拿谁去比：'hit'（默认，候选正文 vs 最近同会话）/
       * 'query'（旧口径，query 自己就在最近集合里 → 恒命中 → 整批候选被判回声）。
       */
      echoRecentScope?: 'hit' | 'query';
      /** 工具 fish_memory 的覆盖度门槛（比自动回想松，因为是她主动查） */
      toolCovMin?: number;
      /** 「谁问的」人物表门槛（更低，为了把人凑齐） */
      whoCovMin?: number;
      /** 召回结果是否带前后各一句（默认带） */
      contextLines?: boolean;
    };
  };
}

export function readNativeFishtoolsSettings(cfg: FishToolsConfigSection) {
  const config = cfg.native;
  const starLimit = config?.starLimit;
  return {
    automaticRecall: config?.automaticRecall !== false,
    background: config?.background !== false,
    starLimit: typeof starLimit === 'number' && Number.isInteger(starLimit) && starLimit >= 600 && starLimit <= 6000
      ? starLimit : FISHTOOLS_NATIVE_DEFAULTS.starLimit,
  };
}


import {
  DEFAULT_EMOJI_DIR,
  DEFAULT_IMAGE_DIR,
  DEFAULT_MEMORY_DIR,
  DEFAULT_STICKER_INDEX,
} from './paths.ts';

export const FISHTOOLS_DEFAULTS: FishToolsConfigSection = {
  enabled: true,
  native: { ...FISHTOOLS_NATIVE_DEFAULTS },
  // 时间替身：默认开（零成本、零副作用，纯粹让她能看真时间而不是猜）
  clock: { enabled: true, timeZone: '' },
  // 事件折叠闸：默认开，先只接 starpost 一个来源（跑通再扩 DSH 进度/节拍器）
  fold: { ...FOLD_DEFAULTS },
  sticker: {
    enabled: true,
    chance: 20,
    cooldownSec: 120,
    indexFile: DEFAULT_STICKER_INDEX,
    // 表情库放在 data 目录（曾经放程序目录，被清过一次）；必须和 qqbot 的 worlds.qqbot.emojiDir 一致，
    // 否则 keep/view 写读一个地方、qq_send 解析去另一个地方找 → 标记被丢弃，图发不出去。
    emojiDir: DEFAULT_EMOJI_DIR,
    viewMaxMB: 3,
    thumbMaxMB: 10,
    // 图片库仍是 qq_image 的那个目录（两个库刻意分开）
    imageDir: DEFAULT_IMAGE_DIR,
  },
  /**
   * 鱼脑 ① / ⑨（2026-10-29 配置框架补）：world.ts 早就在读 `cfg.brain?.*`，
   * 这里补上声明与默认值，面板才看得见、内测才调得动。
   *
   * ⚠️ `purpose.enabled` 是唯一一处**刻意不照抄真源**的地方：
   *   `brain/purpose.ts` 的 `DEFAULT_PURPOSE_CONFIG.enabled = true`（纯函数层默认开），
   *   但 `world.ts` 的 `purposeTick()` 用 `enabled !== true` 直接 return，注释写明
   *   「默认关闭：humanlike 的 life.reach 已经在做『什么时候想找谁说话』的触发」。
   *   两套一起开会重复找话，所以这里默认 false —— 与线上实际行为一致。
   * 其余数值全部来自 DEFAULT_PURPOSE_CONFIG，不另写一份。
   */
  brain: {
    purpose: { ...DEFAULT_PURPOSE_CONFIG, enabled: false },
    reachMaterial: { enabled: true },
    media: { enabled: true },
    // ⑥ 默认自己算（不读人味）——这是主人 2026-10-29 拍板的路线 A
    behavior: { mode: 'auto' as const },
    // ② 身份册：进前缀时只给昵称（不给 QQ）
    identity: { enabled: true },
    // ⑪ 常驻人物卡（2026-10-30）：默认开；关掉后 ENV_PROMPT.md 的 cards 变量输出空串
    cards: { enabled: true },
    // 2026-10-30（S-4/S-5）：代码侧已就绪但**休眠**（ENV_PROMPT.md 里没有占位符，前缀零变化），
    // 主人点头后加两行占位符即可生效
    stateCard: { enabled: true },
    resumeLine: { enabled: true },
    // ⑧⑩ 目前只跑 shadow（不改行为，只记录分布）
    reason: { shadow: true },
    play: { shadow: true },
  },
  memory: {
    enabled: true,
    dir: DEFAULT_MEMORY_DIR,
    intervalSec: 120,
    // ⑤ 召回素材层：L2 命题 + 媒体记忆进检索（world.memoryEntries 用 `!== false` 判开）
    props: { enabled: true, scopeStrict: 'on' },
    // 视觉记忆：看过的表情包/图片（独立开关，别再像媒体记忆那样被塞进 props 里一起关）
    visual: { enabled: true },
    // 笔记本：她手写的 PARTNER/rules/knowledge/handoffs 也进检索（只读）
    notes: { enabled: true },
    // ⑫ 清理上下文那一刻（H2）：自动交接稿 + 醒来重认。enabled 关掉后既不写也不读
    handoffRehydrate: { enabled: true, everyMin: 25 },
    // 空串 = 命题权重不区分主人（一律 1.5），与加这个键之前完全一致
    ownerQq: '',
    // ── P0-1（2026-11-10）privacy 单一真源的开关：默认值 = 旧行为，逐项可回滚 ──
    privacy: {
      /** 写入口统一 ownerId：false = 继续用 world.ts 里硬编码的 '1000000000'（历史行为）；true = 用推断出来的真主人号 */
      ownerIdUnify: false,
      /** 召回走 privacy.ts 的流动矩阵（fail-closed）：false = 旧 gate 逻辑；true = 主体×形态矩阵（P1 才注入，P0 只影子） */
      flowMatrix: false,
    },
    // ── P0-3（2026-11-10）只读影子召回：默认全关 ──
    // 开了只做三件事：投影 / 用同一批候选算一遍矩阵 / 追加一行台账；不注入、不写 entries。
    shadow: { enabled: false, audit: true, echoProbe: true, maxRows: 200 },
    rules: {
      enabled: true,
      file: 'rules.md',
      maxChars: 1200,
      mine: { enabled: true },
      pendingFile: 'rules.pending.jsonl',
    },
    // ⑦ 学习 / ③ 容量（2026-10-29 6号接入）：默认值集中在 maintain.ts，这里只做引用，
    // 免得「面板默认值」和「代码里的兜底值」两处各写一份、以后走岔。
    consolidate: { ...MAINTAIN_DEFAULTS },
    capacity: { ...CAPACITY_DEFAULTS },
    recall: {
      enabled: true,
      blockChars: 520,
      topK: 3,
      autoInject: true,
      autoMinScore: 0.25,
      metaQuota: 1,
      cooldownSec: 15,
      minShared: 2,
      echoWindowMin: 10,
      dfMaxCount: 8,
      /**
       * 2026-10-30 修复（P-1）**回想耗时上限 300 → 600**。
       * 依据（生产实测，19:08 / 19:10 两条日志）：
       *   `自动回想超预算 361ms > 300ms，这一次不注入` / `370ms > 300ms`。
       * 长问句在生产库（5500+ 条目 + 1500 notes）稳定落在 360~370ms，而我们改造后同一套代码
       * 在 7370 条口径下 p95 已经压到 128~144ms —— 剩下的差距是生产机的环境。
       * **每次超预算 = 这一次不注入 = 她"该想起来时想不起来"**，这比多等 300ms 严重得多。
       */
      maxMs: 600,
      // 2026-10-30（L-1）：冷库回捞（锚点/专有名词字面命中才翻），默认开
      coldLookup: true,
      // 2026-10-30（fish_memory(action="recall")）：默认开；预算 600（detail 1200）；识海最多取 4 个点；跨场子只放她自己亲历的 ≤60 字 gist
      // 2026-10-30（主人拍板）：shihaiBackup 默认开 —— 识海零备份，且 compact() 会吃掉 op 历史
      unified: { enabled: true, shihaiDir: '', budgetChars: 600, shihaiLimit: 4, selfCrossSummary: true, shihaiBackup: true },
      crossChat: false,
      poolTopK: 12,
      covMin: 0.25,
      // 召回层改造（2026-11-09）默认值 = **旧行为**，开关留着逐项 A/B，验完再翻
      covMode: 'filter',
      covScore: 0,
      gatePool: 0,
      exactLookup: true,
      dedupe: 0,
      cap: 2,
      stripEcho: true,
      // 2026-11-09：回声判据修口径（旧 'query' 会把整批候选清空，见 gate.ts 注释）
      echoRecentScope: 'hit',
      toolCovMin: 0.18,
      whoCovMin: 0.12,
      contextLines: true,
    },
  },
  // humanlike 三块替身默认值（import 模块真源 DEFAULT，缺项由 world.ts 合并 DEFAULT 兜底）
  affinity: { ...DEFAULT_AFFINITY_CONFIG },
  life: { ...LIFE_DEFAULTS },
  together: { ...TOGETHER_DEFAULTS },
  watch: { ...WATCH_DEFAULTS },
  identity: { ...EMPTY_IDENTITY },
};

export function nativeFishtoolsConfigGroups(): ConfigGroup[] {
  const owner = `world:${FISHTOOLS_ID}`;
  return [{
    id: `${owner}.native`,
    owner,
    schema: {
      type: 'object',
      title: '鱼脑 · 记忆与星图',
      properties: {
        'worlds.fishtools.native.automaticRecall': {
          type: 'boolean',
          title: '回答前自动回想',
          description: '将当前会话有权访问的记忆随本轮请求交给 Coo。',
          'x-hot': true,
        },
        'worlds.fishtools.native.background': {
          type: 'boolean',
          title: '自动提炼和去重',
          description: '从新版原文账本提炼明确的偏好、习惯和约定。',
          'x-hot': true,
        },
        'worlds.fishtools.native.starLimit': {
          type: 'integer',
          title: '星图每批显示的记录数',
          minimum: 20,
          maximum: 6000,
          'x-hot': true,
        },
      },
    },
  }, ...fishtoolsConfigGroups().filter(group => [
    `${owner}.main`, `${owner}.sticker`, `${owner}.clock`, `${owner}.brain.behavior`,
  ].includes(group.id))];
}

export function fishtoolsConfigGroups(): ConfigGroup[] {
  const at = (key: string): string => `worlds.${FISHTOOLS_ID}.${key}`;
  const legacyNotice = '集成模式说明：旧 World 的自动归档、回想、交接、主动素材、事件折叠与守夜不再单独启动；'
    + '保存这些设置不会创建集成身份或恢复旧循环。以下参数保留给旧独立模式及仍使用它们的显式工具，实际运行以状态页为准。';
  return [
    {
      id: `world:${FISHTOOLS_ID}.main`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 总开关',
        description: '控制工具可见性；配置开启不等同宿主运行、候选部署或验收通过。集成身份只由可信宿主装配。',
        properties: {
          [at('enabled')]: {
            type: 'boolean',
            title: '启用这组工具',
            description: '控制这组工具是否向 Coo 提供；不创建集成记忆能力，也不表示实际运行、部署或验收通过。',
            'x-hot': true,
          },
          [at('preset')]: {
            type: 'string',
            enum: ['full', 'lean', 'custom'],
            title: '功能预设（省 Token 模式）',
            description: 'full=完整8工具（默认）；lean=纯记忆精简3工具（每轮省 ~52.9% 工具定义 Token）；custom=按下方子模块开关。',
            'x-hot': true,
          },
          [at('modules.sticker')]: {
            type: 'boolean',
            title: '子模块 · 表情包工具（fish_sticker）',
            description: '关闭后不再向模型下发表情包工具与前缀说明（custom 模式下生效）。',
            'x-hot': true,
          },
          [at('modules.want')]: {
            type: 'boolean',
            title: '子模块 · 意愿与目标（fish_want）',
            description: '关闭后不再下发意愿/目标工具与惦记前缀（custom 模式下生效）。',
            'x-hot': true,
          },
          [at('modules.shihai')]: {
            type: 'boolean',
            title: '子模块 · 识海运维（fish_shihai）',
            description: '关闭后不再下发识海运维与见闻工具（custom 模式下生效）。',
            'x-hot': true,
          },
          [at('modules.life')]: {
            type: 'boolean',
            title: '子模块 · 作息与共同经历（fish_life）',
            description: '关闭后不再下发作息/共同经历工具与心境前缀（custom 模式下生效）。',
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `world:${FISHTOOLS_ID}.sticker`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 素材来源（表情包与图片）',
        properties: {
          [at('sticker.enabled')]: {
            type: 'boolean',
            title: '启用表情包挑选',
            description: '给她一个「按情绪挑表情包」的工具；发送仍走 qq_send 的 [表情包:文件名]。',
            'x-hot': true,
          },
          [at('sticker.imageDir')]: {
            type: 'string',
            title: '图片库目录',
            description: 'qq_image 存图的地方；fish_sticker(action="keep") 从这里挑图收进表情库。',
            'x-hot': false,
          },
          [at('sticker.viewMaxMB')]: {
            type: 'number',
            title: '看图上限（MB）',
            description: 'fish_sticker_view 把图读进上下文时的单张上限；超过只回文件名和体积。大 GIF 调大要小心 token。默认 3。',
            minimum: 0.2,
            maximum: 20,
            'x-hot': true,
          },
          [at('sticker.thumbMaxMB')]: {
            type: 'number',
            title: '面板缩略图上限（MB）',
            description:
              '表情包面板里那张缩略图的单张上限。只传给浏览器显示、不进上下文，所以可以比「看图上限」大得多。' +
              '默认 10；调小会让大 GIF 在面板里显示成占位图。',
            minimum: 0.2,
            maximum: 50,
            'x-hot': true,
          },
          [at('sticker.chance')]: {
            type: 'number',
            title: '旧字段：配图概率（已不使用）',
            description:
              '为兼容旧配置保留；不控制 Coo 是否配图，也不控制系统选图。实际时机与图片由 Coo 自己判断。',
            minimum: 0,
            maximum: 100,
            'x-hot': true,
          },
          [at('sticker.cooldownSec')]: {
            type: 'number',
            title: '同一会话冷却（秒）',
            description:
              '同一会话两次用表情包至少隔这么久，防刷屏。默认 120。' +
              'Coo 明确选择候选图片时由代码执行冷却检查。',
            minimum: 0,
            maximum: 3600,
            'x-hot': true,
          },
          [at('sticker.indexFile')]: {
            type: 'string',
            title: '表情包索引文件',
            description: 'qqbot 扩展自己维护的 sticker-index.json（含 emotion / usage / tag / label）。',
            'x-hot': false,
          },
          [at('sticker.emojiDir')]: {
            type: 'string',
            title: '表情包图片目录',
            description: '文件名与索引里的 file 字段对应。',
            'x-hot': false,
          },
        },
      },
    },
    {
      id: `world:${FISHTOOLS_ID}.memory`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 ⑤ · 记住的原话（原话库 · 召回 · 规矩）',
        description: legacyNotice,
        properties: {
          [at('memory.enabled')]: {
            type: 'boolean',
            title: '启用记忆归档',
            description: '仅控制旧独立模式归档；宿主集成模式不据此创建第二套归档，保存本项不能恢复旧自动循环。',
            'x-hot': true,
          },
          [at('memory.dir')]: {
            type: 'string',
            title: '归档目录',
            description: '建议放在 Coo 的工作区里（默认 workspace\\memory），否则她读不到。',
            'x-hot': false,
          },
          [at('memory.intervalSec')]: {
            type: 'number',
            title: '落盘间隔（秒）',
            description:
              '多久扫一次新消息。默认 120；太小会增加磁盘写入。这是 start() 里排的定时器（改完要重启这个 World 才换间隔）。',
            minimum: 30,
            maximum: 3600,
            'x-hot': false,
          },
          [at('memory.props.enabled')]: {
            type: 'boolean',
            title: '命题层 + 媒体记忆进检索',
            description:
              '把 propositions.jsonl / l2b-props.jsonl 里的 L2 命题、以及 media.jsonl 里「看过的视频」一起塞进检索池' +
              '（只读，不回写 entries.jsonl）。默认开。' +
              '⚠️ 这两层在 world.ts 里是同一段 if：关掉它等于连「看过的视频」也一起关。' +
              '改完最多 10 分钟（条目缓存）生效，或等文件变动立刻重读。',
            'x-hot': true,
          },
          [at('memory.props.scopeStrict')]: {
            type: 'string',
            enum: ['off', 'shadow', 'on'],
            title: '命题场子闸（假 chatKey 不进召回池）',
            description:
              'L2a 命题的 scope.chatKey 有一批不是真场子（日结页模板标题「时间线（索引…）」16,100 条、' +
              '交接页 / 牌局账 / SESSION_STATE / 星邮 等页名）：归一不出 pet / p<QQ> / g<QQ>，' +
              '跨会话闸 100% 剔掉，白占词表还拖慢检索（实测 A 档 p50 1,221ms → 622ms）。' +
              'on（默认）= 能还原成真实地址的改成真实地址，还原不出来的不进自动召回池；' +
              'shadow = 只统计不丢（写 memory/.props-scope-stats.json，部署第一步核对用）；' +
              'off = 完全旧行为（回滚）。改完重启生效（或等条目缓存 10 分钟）。',
            'x-hot': true,
          },
          [at('memory.ownerQq')]: {
            type: 'string',
            title: '主人 QQ（命题权重基数）',
            description:
              '填了之后：主人的私聊/桌宠命题权重基数取 4.0，别人 1.5 —— 决定「谁的事更容易被想起来」。' +
              '默认空 = 一律 1.5（和加这个键之前完全一致）。' +
              '填主人的 QQ 会更黏主人，但也可能满脑子都是主人；认人不是靠这里（靠 ② 身份册）。' +
              '改完最多 10 分钟（条目缓存）生效。',
            'x-hot': true,
          },
          [at('memory.rules.enabled')]: {
            type: 'boolean',
            title: '铁律（必须记住的规矩）',
            description:
              '开着她每次开口都带着 memory/rules.md 里的规矩（内容稳定，不影响前缀缓存）；关了就只靠检索，会漏。',
            'x-hot': true,
          },
          [at('memory.rules.file')]: {
            type: 'string',
            title: '规矩文件',
            description: '相对 memory.dir 的文件名（默认 rules.md）。一行一条，`- ` 开头；@triggers: 词1,词2 可让命中时单独提醒。',
            'x-hot': false,
          },
          [at('memory.rules.maxChars')]: {
            type: 'number',
            title: '铁律常驻字数上限',
            description: '默认 1200 字。超了按文件顺序截断，并在块尾注明还有几条。',
            minimum: 200,
            maximum: 4000,
            'x-hot': false,
          },
          [at('memory.rules.mine.enabled')]: {
            type: 'boolean',
            title: '自动抓取规矩候选（只存不生效）',
            description:
              '开着她听到「以后别…/不许…/说了多少次」这类话，就把原句记进 memory/rules.pending.jsonl 当候选；' +
              '候选不进前缀、不改行为，要你和主人把它挪进 rules.md 才生效。',
            'x-hot': true,
          },
          [at('memory.rules.pendingFile')]: {
            type: 'string',
            title: '规矩候选文件',
            description: '默认 rules.pending.jsonl（相对 memory.dir）。一行一条 JSON，用 tools/rules-pending.mjs 收或删。',
            'x-hot': false,
          },
          [at('memory.recall.enabled')]: {
            type: 'boolean',
            title: '启用记忆召回',
            description: '从 entries.jsonl 里检索相关记忆：每轮在环境提示末尾附一小段（≤blockChars 字），并开放 fish_memory 工具。关掉就回到「她自己去 grep」。',
            'x-hot': true,
          },
          [at('memory.recall.blockChars')]: {
            type: 'number',
            title: '每轮注入字数上限',
            description: '默认 520 字（≈325 token）。1.6 字/token，别超过 960（=600 token）。',
            minimum: 100,
            maximum: 960,
            'x-hot': true,
          },
          [at('memory.recall.topK')]: {
            type: 'number',
            title: 'fish_memory 返回条数',
            description: '默认 3 条。',
            minimum: 1,
            maximum: 8,
            'x-hot': true,
          },
          [at('memory.recall.autoInject')]: {
            type: 'boolean',
            title: '收到消息就自动回想',
            description: '每 1.5 秒看一次新消息：命中记忆就推一条「想起来了」事件进上下文（不是等她主动调工具）。关了就退回只有 fish_memory 工具可用。',
            'x-hot': true,
          },
          [at('memory.recall.cooldownSec')]: {
            type: 'number',
            title: '自动回想冷却（秒）',
            description: '默认 15 秒。群里刷屏时防止每条消息都推一次。',
            minimum: 3,
            maximum: 120,
            'x-hot': true,
          },
          [at('memory.recall.minShared')]: {
            type: 'number',
            title: '至少共享几个词才算想起（防噪音）',
            description: '默认 2。调高更保守（少想但也少错），调低容易想起无关的事。',
            minimum: 1,
            maximum: 6,
          },
          [at('memory.recall.echoWindowMin')]: {
            type: 'number',
            title: '回声闸窗口（分钟）',
            description: '默认 10。同会话里这个时段内说过的话，不会被当成"想起的旧记忆"复读一遍。',
            minimum: 0,
            maximum: 120,
          },
          [at('memory.recall.dfMaxCount')]: {
            type: 'number',
            title: '泛化词上限（多少条记忆里出现过就不算线索）',
            description: '默认 8。「现在/可以/这种」这类到处都是的词不算共享线索，避免靠它们凑命中。',
            minimum: 1,
            maximum: 200,
          },
          [at('memory.recall.crossChat')]: {
            type: 'boolean',
            title: '允许跨会话联想',
            description: '默认关。关着的时候往群里只注入本群记忆（私聊/别的群的东西不外泄）；开了会串味。',
          },
          [at('memory.recall.poolTopK')]: {
            type: 'number',
            title: '多路召回条数',
            description: '默认 12。先宽着捞一批候选，再按覆盖度重排；调大更全但慢一点点。',
            minimum: 4,
            maximum: 40,
          },
          [at('memory.recall.covMin')]: {
            type: 'number',
            title: '覆盖度门槛（多像才算想起）',
            description:
              '默认 0.25。候选要覆盖消息里至少这么多"信息量"才算命中；调低想得更多更易错，调高更谨慎。'
              + '30 条真实消息实测：0.25 时抓到 9/10、注入 15/30。'
              + '（2026-10-30：长句会被虚词撑大分母，长问句可以试 0.12~0.18。）',
            minimum: 0,
            maximum: 0.6,
            'x-hot': true,
          },
          [at('memory.recall.covMode')]: {
            type: 'string',
            title: '覆盖度当门槛还是当排序信号',
            enum: ['filter', 'rank'],
            enumNames: ['门槛（默认，低于 covMin 直接丢）', '只排序（不丢人，交给下游闸门）'],
            description:
              '默认 filter（旧行为）。改 rank 后 covMin 只影响名次，候选不会在召回层被砍 —— '
              + '适合"召回层给不出候选"的场子（实测 68 题：filter 口径出池仅 2.5 条）。',
            'x-hot': true,
          },
          [at('memory.recall.covScore')]: {
            type: 'number',
            title: '覆盖度融进分数的权重',
            description:
              '默认 0（不融，旧行为）。设为 0.5~1 时，候选 final = w×覆盖度 + (1-w)×原始分。'
              + '为什么要融：排序只看覆盖度、final 却还是 0.03~0.11 的原始分，'
              + '下游 autoMinScore 地板会把这些真命中整批压掉。',
            minimum: 0,
            maximum: 1,
            'x-hot': true,
          },
          [at('memory.recall.gatePool')]: {
            type: 'number',
            title: '召回深池（给闸门留几条）',
            description:
              '默认 0（= 只看 cap）。设成 8~20 时召回层多留候选，让隐私闸/回声闸/实词闸有东西可挑；'
              + '注入条数不变（仍由 cap 决定）。实测深池单独用无效，要和 covMode=rank 一起开。',
            minimum: 0,
            maximum: 40,
            'x-hot': true,
          },
          [at('memory.recall.exactLookup')]: {
            type: 'boolean',
            title: '自动回想保留「原话直查置顶」',
            description:
              '默认开。她刚说的话必然整句命中自己，置顶后又被回声闸丢掉、白占名额；'
              + '关掉可少占名额（手动 fish_memory 检索不受影响）。',
          },
          [at('memory.recall.dedupe')]: {
            type: 'number',
            title: '近重复折叠阈值',
            description:
              '默认 0（关）。同一件事连着说好几遍时（实测「我闺女…」系列 8 条）它们互相挤占名额，'
              + '真命中被压到第 5~6 名；设 0.8 可把正文相似度 ≥0.8 的候选折成一条。'
              + '实测（68 题）单独开它不提升召回，要和 covMode=rank 一起用。',
            minimum: 0,
            maximum: 1,
          },
          [at('memory.recall.cap')]: {
            type: 'number',
            title: '一次最多想起来几条',
            description: '默认 2（2026-10-30「少而准」定的口径，工具路的硬上限就是 2，这里调大只影响自动回想）。多了会挤占上下文。',
            minimum: 1,
            maximum: 6,
            'x-hot': true,
          },
          [at('memory.recall.toolCovMin')]: {
            type: 'number',
            title: '工具检索的覆盖度门槛',
            description: '默认 0.18。她自己调 fish_memory 时用，比自动回想松一点（主动查可以多给线索）。',
            minimum: 0.05,
            maximum: 0.9,
          },
          [at('memory.recall.whoCovMin')]: {
            type: 'number',
            title: '「谁问的」人物表门槛',
            description: '默认 0.12。问「谁问的/谁说过」时额外压门槛，把提过这件事的人都凑出来（带时间和次数）。',
            minimum: 0.05,
            maximum: 0.6,
          },
          [at('memory.recall.contextLines')]: {
            type: 'boolean',
            title: '召回结果带前后各一句',
            description: '默认开。每条记忆除了原句，再带前后各一句（含时间和说话人），免得她自己去翻文件。',
          },
          [at('memory.recall.stripEcho')]: {
            type: 'boolean',
            title: '先剔掉「这条消息自己」',
            description: '默认开。否则她最容易"想起"的就是别人刚说的那句话本身。',
          },
          [at('memory.recall.echoRecentScope')]: {
            type: 'string',
            title: '「刚说过」判据（回声闸）',
            enum: ['hit', 'query'],
            enumNames: ['拿候选正文比（默认，推荐）', '拿当前消息比（旧口径，会清空整批）'],
            description:
              '默认 hit：只有候选自己刚被说过才丢。旧口径 query 拿当前消息去比最近同会话记录，'
              + '而当前消息本身就在里面 → 恒命中 → 每轮一条都注不进去（68 题回放空手率 98.4%）。',
            'x-hot': true,
          },
          [at('memory.recall.maxMs')]: {
            type: 'number',
            title: '回想耗时上限（毫秒）',
            description:
              '默认 **600**（2026-10-30 从 300 调上来：生产实测长问句稳定 361/370ms，'
              + '原来 300 会把这几次直接判超预算**不注入** —— 等于她该想起来时想不起来）。'
              + '搜索超过这个时间就不注入，只记账。'
              + '⚠️ 长问句会用到 400~600ms，**调小会丢召回**（尤其生产库 7000+ 条时）；'
              + '调大只是让回复最多多等这么久。',
            minimum: 200,
            maximum: 12000,
            'x-hot': true,
          },
          [at('memory.recall.coldLookup')]: {
            type: 'boolean',
            title: '翻冷库（两周以前的老记忆）',
            description:
              '默认开。冷库是 `memory/cold/<会话>/<月份>.jsonl.gz`（两周以前、按会话×月份归档）。'
              + '**只有 query 里出现锚点/专有名词**（`记忆钩子目录.md` 的别名、人名、场子名等）**字面命中**才会翻，'
              + '「上次/之前」这类说法只能加速、不能单独触发；闲聊一次盘都不读。'
              + '跨场子的冷库命中只给索引不给正文（隐私闸不放宽）。关掉 = 完全回到纯热库。',
            'x-hot': true,
          },
          [at('memory.recall.autoMinScore')]: {
            type: 'number',
            title: '「想起来了」的相关度地板',
            description:
              '默认 0.25。自动回想（不是 fish_memory 工具）只推分数到线的条目；' +
              '不够就不弹 —— 宁可不弹，也别拿不相关的东西糊她。实测 176 次推送里最低那批（0.09~0.15）全是噪音。',
            minimum: 0,
            maximum: 0.9,
            'x-hot': true,
          },
          [at('memory.recall.metaQuota')]: {
            type: 'number',
            title: '「规矩/偏好」类结果的名额',
            description:
              '默认 1。检索结果按两个池子分名额：规矩/偏好（偏好、习惯、自我认知、rule 类命题）与经历（事件、事实、关系）。' +
              '查正经事情时规矩类最多占这么多，剩下的全给经历 —— 免得「不许做 X」把「真正发生了什么」挤到后面。' +
              '她自己问「规矩/偏好」这类问题时名额自动翻转（规矩多给）。',
            minimum: 0,
            maximum: 4,
            'x-hot': true,
          },
          // ── P0-1 / P0-3（2026-11-10）：privacy 真源与只读影子 ──
          [at('memory.privacy.ownerIdUnify')]: {
            type: 'boolean',
            title: '写入口统一 ownerId（P0-1）',
            description:
              '默认关。关着时 world.ts 仍把新条目写成硬编码占位号 `1000000000`（实测 10,156 条里 10,035 条是它，' +
              '主人真号 1476831728 只占 65 条）；开着时改用 identities.jsonl 推断出来的真主人号。' +
              '影响：新条目权重基数（主人 4.0 / 别人 1.5）与 gua 计算。**只影响新写入**，历史 entries 不回填（P0-2 冻结）。',
            'x-hot': true,
          },
          [at('memory.privacy.flowMatrix')]: {
            type: 'boolean',
            title: '召回走主体×形态矩阵（P0-1，注入端 P1 才开）',
            description:
              '默认关。矩阵是 29 号文档 §2：「target 是群 → 本群原句可用、主人条目只给 L2 大意；' +
              'target 是主人 → 任意形态；target 是别人私聊 → 只给该私聊自己；target 未知 → 只给 L3」。' +
              'P0 阶段这个开关只被影子模块读取（record-only），打开也不会改变实际注入 —— 注入端改造属 P1。',
            'x-hot': true,
          },
          [at('memory.shadow.enabled')]: {
            type: 'boolean',
            title: '只读影子召回（记台账，不注入）',
            description:
              '默认关。开着时每轮自动回想把「这一批候选按隐私矩阵该不该放行、为什么」写进 ' +
              '`memory/shadow/shadow-audit.jsonl`（一行一条），**不改变任何注入内容、不写 entries**。' +
              '用来在 P1 真正收紧之前，先拿到真实流量下的越界/误剔证据。',
            'x-hot': true,
          },
          [at('memory.shadow.audit')]: {
            type: 'boolean',
            title: '影子台账落盘',
            description: '默认开（但只有总开关开着才写）。关掉 = 只在内存里算，不落盘。',
            'x-hot': false,
          },
          [at('memory.shadow.echoProbe')]: {
            type: 'boolean',
            title: '影子同时算两种回声口径',
            description:
              '默认开。同一次影子会分别按 `echoRecentScope=hit`（新默认）与 `query`（生产现配）各算一遍闸门，' +
              '台账里留 `echoOldKept/echoNewKept` 两个数 —— 这是「换口径到底救回几条」的对照证据。',
            'x-hot': false,
          },
          [at('memory.shadow.maxRows')]: {
            type: 'number',
            title: '影子台账单轮最多留几条',
            description: '默认 200，上限 2000。只影响台账体积，不影响判定。',
            minimum: 1,
            maximum: 12000,
            'x-hot': false,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ① 主动找我（purpose） ─────────────────────────
    // 2026-10-29 补：world.ts 的 purposeTick() / reachMaterialTick() 一直在读
    // `cfg.brain?.purpose` / `cfg.brain?.reachMaterial`，但面板上从没有过这两组键。
    {
      id: `world:${FISHTOOLS_ID}.brain.purpose`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 ① · 主动找我',
        description: legacyNotice +
          '每 20 分钟评一次「现在该不该主动开口」（挂在归档循环里）：看距上次开口多久、最近有没有人在说话、' +
          '记忆里有没有值得说的事，通过就推一条内部提示（brain.purpose）让她自己决定说什么 —— 不预设话术。' +
          '注意：整组依赖「记忆沉淀 → 启用记忆归档」，那个总开关关掉时这组一律不跑。',
        properties: {
          [at('brain.purpose.enabled')]: {
            type: 'boolean',
            title: '主动开口（默认关）',
            description:
              '旧独立模式的主动提示开关，默认关闭；集成模式不启动这条旧循环。' +
              '保存本项不会恢复第二套主动循环，也不能授予消息发送权限。',
            'x-hot': true,
          },
          [at('brain.purpose.ownerQq')]: {
            type: 'string',
            title: '主人 QQ（挑素材时认谁）',
            description:
              '挑「今天能拿什么开口」时，和这个 QQ 有关的记忆加权更靠前。默认空（由用户在设置里填自己的号）。' +
              '改错等于把别人的闲聊当主人的事，慎改；认人不靠这里（靠 ② 身份册）。',
            'x-hot': true,
          },
          [at('brain.purpose.gapMinMs')]: {
            type: 'number',
            title: '两次主动的最短间隔',
            description:
              '距上次真开口不足这个时间就直接否掉（日志里写 blockedBy=too-soon）。默认 150 分钟（2.5 小时）：刚聊完不会马上又来找。' +
              '调小 = 更黏人，也更烦；调大 = 一天最多一两次。',
            minimum: 1800000,
            maximum: 86400000,
            'x-scale': 60000,
            'x-suffix': '分钟',
            'x-hot': true,
          },
          [at('brain.purpose.gapMaxMs')]: {
            type: 'number',
            title: '隔多久算「很想说话」',
            description:
              '冲动值里「间隔」那一路的满分线：距上次开口越接近这个值越想开口（占冲动 45%），同时兼作「闲置」那一路的分母（25%）。' +
              '默认 300 分钟（5 小时）。调小 = 更快憋不住；调大 = 更沉得住气。',
            minimum: 3600000,
            maximum: 259200000,
            'x-scale': 60000,
            'x-suffix': '分钟',
            'x-hot': true,
          },
          [at('brain.purpose.dailyMax')]: {
            type: 'integer',
            title: '每天最多主动几次',
            description:
              '按本地日期计数（记在 memory/purpose-state.json 的 fireCountToday）。默认 4。跨天自然归零，没有手动清零的按钮。' +
              '设 0 = 虽然开着也永远不开口（等于临时静音）。',
            minimum: 0,
            maximum: 24,
            'x-hot': true,
          },
          [at('brain.purpose.quietStart')]: {
            type: 'string',
            title: '安静时段开始（HH:MM）',
            description:
              '这段区间内一律不主动（深夜/清晨）。默认 23:30。写法必须是 24 小时制 HH:MM；' +
              '开始 > 结束 表示跨午夜（23:30~08:30）。跟「结束」填成一样 = 关闭安静时段。',
            'x-hot': true,
          },
          [at('brain.purpose.quietEnd')]: {
            type: 'string',
            title: '安静时段结束（HH:MM）',
            description: '默认 08:30。与「开始」配合，见上一项。',
            'x-hot': true,
          },
          [at('brain.purpose.idleThresholdMs')]: {
            type: 'number',
            title: '多久没人说话才算「她闲着」',
            description:
              '最近这个时间内有过任何对话（她说或你说）就不插话（blockedBy=busy）。默认 30 分钟。' +
              '调大 = 只在真冷场时才开口；调小 = 聊着聊着也插一句，容易打断。',
            minimum: 300000,
            maximum: 43200000,
            'x-scale': 60000,
            'x-suffix': '分钟',
            'x-hot': true,
          },
          [at('brain.purpose.minMaterials')]: {
            type: 'number',
            title: '至少几条素材才允许开口',
            description:
              '记忆里挑不到这么多条「可说的」就闭嘴 —— 宁可不说，也不说空话。默认 2。' +
              '素材池来自近 3 天的 L1 记忆 + L2 命题 + 媒体记忆（已经用过的当天不再用）。',
            minimum: 0,
            maximum: 20,
            'x-hot': true,
          },
          [at('brain.purpose.maxCandidates')]: {
            type: 'number',
            title: '一次最多考虑几个候选素材',
            description: '从素材池里最多取几条来排序（同一种「需要」最多留 2 条，保证不总说同一类事）。默认 6。调大更全面，但每轮多算一点。',
            minimum: 1,
            maximum: 30,
            'x-hot': true,
          },
          [at('brain.reachMaterial.enabled')]: {
            type: 'boolean',
            title: '给 humanlike 的「想找你」补素材',
            description:
              'humanlike 决定 life.reach（她想找谁说话）之后，这项在 15 分钟内挑最多 3 条最近的记忆推给她当开场料，' +
              '免得「想找你」演成一句干巴巴的「在吗」。默认开。' +
              '关掉后 life.reach 照样触发，只是没有素材可拿（她会自己找话题）。',
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ③ 容量 ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.memory.capacity`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 ③ · 容量',
        description: legacyNotice +
          'entries.jsonl 只追加、不删行；条数越涨，建检索索引越慢，而自动回想是 1.5 秒一轮 —— ' +
          '1734 条时 16~30ms，涨到几万条就会整体拖慢。这一组就是告警线与闸门。默认值全部来自 memory/maintain.ts 的 CAPACITY_DEFAULTS。',
        properties: {
          [at('memory.capacity.enabled')]: {
            type: 'boolean',
            title: '容量闸总开关',
            description: '关掉 = 不判软/硬上限、索引预算也不再告警（库会一直涨，直到轮询被拖垮）。默认开。改完立刻生效。',
            'x-hot': true,
          },
          [at('memory.capacity.softLimit')]: {
            type: 'number',
            title: '软上限（有效命题条数）',
            description:
              '到这儿：每次摄入 warn 一次（同一档只喊一次），并且每夜巩固时会触发「容量下沉」（按 weight 把尾部 hot=false）。' +
              '代码默认 8000；面板上的现值可能已被调过，以输入框里的数字为准。',
            minimum: 100,
            maximum: 1000000,
            'x-hot': true,
          },
          [at('memory.capacity.hardLimit')]: {
            type: 'number',
            title: '硬上限（有效命题条数）',
            description:
              '到这儿：摄入（ingestNewArchive）直接返回 —— 不再收新命题，只剩合并与字段更新。' +
              '代码默认 12000（面板现值可能已被调过）。' +
              '务必 ≥ 软上限，否则软上限永远判不出来。',
            minimum: 100,
            maximum: 1000000,
            'x-hot': true,
          },
          [at('memory.capacity.indexBudgetMs')]: {
            type: 'number',
            title: '建索引时间预算（毫秒）',
            description:
              '每批建完检索索引后比一下：超了 warn（10 分钟内最多一条）。这是「库该整理了」最早的信号。默认 300（因为自动回想是 1.5s 一轮）。',
            minimum: 20,
            maximum: 5000,
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ⑦ 学习巩固 ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.memory.consolidate`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 ⑦ · 夜间整理（巩固）',
        description: legacyNotice +
          '把 consolidate() 的算子接进运行流程：合并重复（相似 ≥0.78 打 dupOf）、时间连线（同会话 2 小时窗口建 temporal 边）、' +
          '自审降权（level→normal、weight×0.5、hidden=true）、情绪回归（valence 每晚 ×0.98）、' +
          '晋升（hits≥4→important，≥12→core）、容量下沉（超限按 weight 沉尾）。' +
          '只改字段、不删行；整库写回是原子替换（同目录 tmp + rename），断电不会全库归零。默认值来自 memory/maintain.ts 的 MAINTAIN_DEFAULTS。',
        properties: {
          [at('memory.consolidate.enabled')]: {
            type: 'boolean',
            title: '夜间巩固总开关',
            description: '默认开。关掉后六件事一件都不跑（记忆只增不整理，召回会越来越钝）。改完立刻生效：下一次检查就按新值判。',
            'x-hot': true,
          },
          [at('memory.consolidate.minGapHours')]: {
            type: 'number',
            title: '两次巩固至少隔几小时',
            description:
              '不是「定时跑」而是「定时检查、隔够才跑」。默认 20 小时：一天一次，Coo 关机错过一天也不会连跑两夜。' +
              '调小 = 更勤快（写盘更频繁）；调到 1 = 每小时那轮检查就会真跑一次。',
            minimum: 1,
            maximum: 168,
            'x-hot': true,
          },
          [at('memory.consolidate.firstCheckSec')]: {
            type: 'number',
            title: '启动后多少秒做第一次检查',
            description:
              '默认 300（5 分钟，避开开机那阵高峰）。world.ts 的 start() 里排的 setTimeout，改完要重启这个 World 才换。',
            minimum: 20,
            maximum: 21600,
            'x-hot': false,
          },
          [at('memory.consolidate.checkEverySec')]: {
            type: 'number',
            title: '之后多久检查一次（秒）',
            description:
              '默认 1800（30 分钟）：每半小时问一次「隔够 minGapHours 了吗」。同样是 start() 里排的 interval，改完要重启这个 World。',
            minimum: 60,
            maximum: 43200,
            'x-hot': false,
          },
          [at('memory.consolidate.impShadow')]: {
            type: 'boolean',
            title: '晋升只打分不改档（观察期）',
            description:
              '开着只按四因子算分、不真改 level（imp.ts 本身还带一夜迟滞），适合先看「本来会给谁升档」再决定开不开。' +
              '默认关 = 真升档。想观察就打开，看两夜台账再关掉。',
            'x-hot': true,
          },
          [at('memory.consolidate.maxSelfReview')]: {
            type: 'number',
            title: '每夜自审最多降权几条',
            description:
              '自审不是删：level→normal、weight×0.5、hidden=true（还能被检索到，只是靠后）。默认 3。' +
              '设 0 = 永不自动降权，错记的东西会一直留在一线。',
            minimum: 0,
            maximum: 20,
            'x-hot': true,
          },
          [at('memory.consolidate.hotNodes')]: {
            type: 'number',
            title: '热库节点上限',
            description:
              '有效条数超过它就按 weight 排序、尾部 hot=false（仍可检索，只是不进热库）。默认 5000（consolidate.ts 的 HOT_NODES）。' +
              '调小 = 更早开始下沉；调大 = 热库更全，但每夜多算一些。',
            minimum: 100,
            maximum: 50000,
            'x-hot': true,
          },
          [at('memory.consolidate.maxNewEdges')]: {
            type: 'number',
            title: '单次最多追加多少条时间边',
            description:
              '防一次把 edges.jsonl 撑爆。默认 2000；设 0 = 本轮不写时间边（已有边不受影响）。改完立刻生效。',
            minimum: 0,
            maximum: 120000,
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ⑨ 看过的视频 ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.brain.media`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 ⑨ · 看过的视频',
        description: legacyNotice +
          'Coo 的 browser.video.scene 每十几秒采一条（标题 / 进度 / 弹幕 / 画面切换点）。这项把它们聚合成「一次观看」' +
          '（同标题 + 相邻采样间隔 < 10 分钟），写成一条可回忆的记忆进 memory/media.jsonl，跟 L1/L2 一起参与召回。' +
          '同步最多每小时跑一次（在归档循环里）。',
        properties: {
          [at('brain.media.enabled')]: {
            type: 'boolean',
            title: '把看过的视频记成记忆',
            description:
              '默认开。关掉之后有三个连带：① 不再新增媒体记忆；② 已有的 media.jsonl 也不再进检索' +
              '（外层「命题层 + 媒体记忆进检索」那个开关里，两者是同一段代码）；③ 不影响历史文件，随时可以再开回来。' +
              '「同一次观看」的 10 分钟阈值和回看天数没接到配置（写死在 brain/media.ts / world.ts），要调得改代码。' +
              '改完最多 10 分钟（条目缓存）生效。',
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ⑪ 常驻人物卡 ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.brain.cards`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 场子里的谁（人物卡）',
        description: legacyNotice +
          '主人 2.0 图里「心光」那段：记人不该靠检索，该像常驻的小卡片，见到人就在。' +
          '这张卡进 system 前缀（不走检索），显示**当前这个场子**最近在场的 2-3 个人 + 各自最近一句原话（每句 ≤40 字）。' +
          '只取当前场子，绝不跨场子；整卡硬顶 300 字；内容按「同一状态同一文本」渲染并缓存 5 分钟，避免前缀缓存失效。',
        properties: {
          [at('brain.stateCard.enabled')]: {
            type: 'boolean',
            title: '场子状态文件（当前休眠：前缀里没占位符，开了也不生效）',
            description:
              '默认开。每个场子一份 `workspace/state/<会话键>.md`（≤200 字，模板拼装、零模型调用）：'
              + '最近谁说了什么、这局攒了多少条、那句回没回。每 12 分钟或该场子攒够 10 条就重写一次。'
              + '⚠️ **目前是休眠状态**：环境提示词里还没有引用它的占位符，所以对前缀/成本零影响；'
              + '主人点头后加一行 `{{fishtools.stateCard}}` 才会真正生效。',
            'x-hot': false,
          },
          [at('brain.resumeLine.enabled')]: {
            type: 'boolean',
            title: '一行接续摘要（当前休眠：前缀里没占位符，开了也不生效）',
            description:
              '默认开。距她上次开口超过 5 分钟、而那个场子又有新消息时，给一行「这场子刚说到：<一句>」（≤60 字）。'
              + '⚠️ 同样是**休眠状态**（前缀里没有占位符），加 `{{fishtools.resumeLine}}` 才生效。',
            'x-hot': false,
          },
          [at('brain.cards.enabled')]: {
            type: 'boolean',
            title: '开启常驻人物卡',
            description:
              '默认开。关掉后环境提示词里的 `{{fishtools.cards}}` 输出空串（前缀少这一段、不改变任何其它行为）。' +
              '改完下一轮生效（不用重启）；原料只在内存里，重启后要等下一条消息进来才有内容。',
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 视觉记忆（⑨ 之外的另一层） ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.memory.visual`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 视觉记忆',
        description: legacyNotice +
          '记「她看过什么图、用过什么表情包」，带语境（哪个会话、谁发的、当时在聊什么、她挑它想表达什么）。' +
          '**不记图里有什么** —— 没有视觉模型，编内容就是造假；所以检索锚点是语境而不是画面。' +
          '同一张表情包按「文件+动作」合并计次，同一会话同一天的图按「人+天」合成一句摘要，不会把库淹掉。',
        properties: {
          [at('memory.visual.enabled')]: {
            type: 'boolean',
            title: '开启视觉记忆',
            description:
              '默认开。关掉后：不再记录新的看图/用表情包/收到图；已有的 visual.jsonl 也不再进检索。' +
              '文件保留，随时可以开回来。改了即时生效（下次回想就读到）。',
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ⑫ 清理上下文那一刻（自动交接 + 醒来重认） ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.memory.handoffRehydrate`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 清理上下文',
        description: legacyNotice +
          '主人的原话：「清理前自己写一份交接稿，醒来第一件事读它。」' +
          '这项每 25 分钟（或检测到会话空档时）往 `workspace/handoffs/` 写一份 `<时间>-auto.md`，' +
          '三段：发生了什么 / 悬着什么 / 打算做什么（**纯模板拼装，不调模型**，单份 ≤600 字，只保留最近两版自动稿，' +
          '桌宠手写的手动稿永远不会被碰）。' +
          '下次有消息进来、且距上次重认超过 30 分钟时，会把这份交接（≤900 字，含按锚点找回的旧记忆）**一次性**注入她的上下文。' +
          '注入不写进记忆库、不参与检索排序、不占回想预算。',
        properties: {
          [at('memory.handoffRehydrate.enabled')]: {
            type: 'boolean',
            title: '开启自动交接与醒来重认',
            description:
              '仅供旧独立模式自动交接与重认；集成模式沿用原生交接，鱼脑提供受控接续补充。' +
              '保存本项不会开启第二份自动交接稿或恢复旧注入循环。',
            'x-hot': true,
          },
          [at('memory.handoffRehydrate.everyMin')]: {
            type: 'number',
            title: '自动交接稿滚动周期（分钟）',
            description:
              '默认 25（允许 20~30）。每隔这么久重写一份自动交接稿（同一分钟覆盖写）。' +
              '另外「20 分钟没人说话」这种会话空档也会触发一次，不受这个值影响。' +
              '改小 = 交接更新更及时（写得更勤），改大 = 更省。',
            minimum: 20,
            maximum: 30,
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 鱼脑 ⑥ 行为：状态来源 ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.brain.behavior`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 ⑥ · 现在的状态（行为）',
        description: legacyNotice +
          '这里决定「你现在在干嘛 / 心情 / 精力 / 交情」这几行提示从哪来。' +
          '以前 100% 读人味（cortico-world-humanlike）写好的 life.json / affinity.json；' +
          '2026-10-29 起默认改成**鱼脑自己算** —— 只用她自己的记忆（entries.jsonl）和事件时间，' +
          '不读任何别的插件的数据，所以人味卸掉也不会静默降级。',
        properties: {
          [at('brain.behavior.mode')]: {
            type: 'string',
            title: '状态来源',
            enum: ['auto', 'humanlike'],
            enumNames: ['自己算（默认，不依赖人味）', '读人味 json（回滚/对比用）'],
            description:
              'auto：精力/情绪/交情由 selfstate.ts 从记忆算，文案由 lifecontent.ts 出；' +
              'humanlike：走旧路径读 data/humanlike/*.json（人味卸了就只剩安全默认值）。' +
              '改了即时生效。注意 auto 下「距上次说话」是**距主人上次在记忆里出现**，不是"她上次主动找人"。',
            'x-hot': true,
          },
        },
      },
    },
    // ───────────────────────── 小道具：时间替身 ─────────────────────────
    {
      id: `world:${FISHTOOLS_ID}.clock`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '小道具 · 现在几点',
        description:
          '给她一个能看**真实完整时间**的工具（年-月-日 时:分:秒 + 星期 + 时区 + UTC 偏移）。' +
          '模型自己不知道现在几点，只能猜；有这个工具就能直接问。',
        properties: {
          [at('clock.enabled')]: {
            type: 'boolean',
            title: '启用时间工具（fish_check(action="now")）',
            description: '关掉后工具表里就没有 fish_check(action="now")，问时间她只能猜或看上下文里的时间戳。',
            'x-hot': true,
          },
          [at('clock.timeZone')]: {
            type: 'string',
            title: '时区（IANA，留空=跟系统）',
            description: '例如 Asia/Shanghai、UTC。留空就用系统时区；填错了会自动退回系统时区，不会挂。',
            'x-hot': true,
          },
        },
      },
    },
    // ─────────────────────── 小道具：事件折叠闸 ───────────────────────
    {
      id: `world:${FISHTOOLS_ID}.fold`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '小道具 · 事件折叠',
        description: legacyNotice +
          '高频来源（星邮这类一条消息一条 event 的）攒到 K 条就折成**一行摘要**，原文留在事件库里，' +
          '要细节再用 fish_memory(action="events") 按来源+时间区间取。' +
          '该叫醒她的（@我、私聊、点名、邀请/报到/缺人这类要动手的）原样投递，不进折叠。',
        properties: {
          [at('fold.enabled')]: {
            type: 'boolean',
            title: '启用事件折叠',
            description: '旧独立模式的事件折叠开关；集成模式不会创建 EventFoldGate，保存本项不启动第二条事件消费链。',
            'x-hot': true,
          },
          [at('fold.sources')]: {
            type: 'string',
            title: '哪些来源开折叠（逗号分隔）',
            description: '填 World 的 id，例如 starpost。默认只接星邮；以后要接别的（DSH 轮次进度、节拍器）往这里加名字。',
            'x-hot': true,
          },
          [at('fold.threshold')]: {
            type: 'integer',
            title: '攒多少条折一次（K）',
            description: '同一个来源攒够这么多条就折成一行。2–200，默认 8。',
            'x-hot': true,
          },
          [at('fold.maxWaitMs')]: {
            type: 'integer',
            title: '最多压多久就折（毫秒）',
            description: '没攒够 K 条也不能一直压着，等超过这个时间就折。默认 20000（20 秒）。',
            'x-hot': true,
          },
          [at('fold.maxChars')]: {
            type: 'integer',
            title: '摘要单行最多多少字',
            description: '折叠后那一行最多多少字符，超了截断。默认 600。',
            'x-hot': true,
          },
          [at('fold.passthroughKeywords')]: {
            type: 'string',
            title: '放行关键词（逗号分隔，命中就不折叠）',
            description: '要她动手的事不能吞掉。默认：报到,缺人,邀请,集合,上车,点名,@全体,@所有人。',
            'x-hot': true,
          },
          [at('fold.passthroughSenders')]: {
            type: 'string',
            title: '放行的发送方前缀（逗号分隔）',
            description: 'senderKey 以这些开头的原样投递。默认含 starpost.owner（主人手机端）、starpost.game.（对局全部频道）、starpost.notifications 等。',
            'x-hot': true,
          },
          [at('fold.passthroughTypes')]: {
            type: 'string',
            title: '放行的事件类型前缀（逗号分隔）',
            description: '事件 type 以这些开头的原样投递，是按 senderKey 放行之外的第二道保险。默认拦对局、封禁、维护、投递缺口、星邮自己的更新汇总。',
            'x-hot': true,
          },
          [at('fold.passthroughPrivate')]: {
            type: 'boolean',
            title: '私聊不折叠',
            description: '开着的话私聊消息永远原样投递（默认开）；关掉连私聊也折。',
            'x-hot': true,
          },
        },
      },
    },
    // ── 2026-11-05 配置页整改：守夜（watch.ts 10 键以前整组没面板） ──────────
    {
      id: `world:${FISHTOOLS_ID}.watch`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 守夜（她"睡了"的时候盯着场子）',
        description: legacyNotice,
        properties: {
          [at('watch.enabled')]: {
            type: 'boolean',
            title: '启用守夜',
            description:
              '旧独立模式的守夜开关；集成模式不会创建 NightWatch，也不另写旧守夜侧库。' +
              '保存本项不会开启第二套唤醒、事件消费或记录循环。',
            'x-hot': false,
          },
          [at('watch.sources')]: {
            type: 'string',
            title: '盯哪些来源',
            description: '逗号分隔，默认 starpost（星邮）。填 all 只认全部来源里带"找我"意味的。',
            'x-hot': false,
          },
          [at('watch.idleMinutes')]: {
            type: 'number',
            title: '静了多久才算"睡了"（分钟）',
            description: `默认 ${WATCH_DEFAULTS.idleMinutes}。低于这个时间她还在活跃，守夜不介入。`,
            minimum: 1,
            maximum: 720,
            'x-hot': false,
          },
          [at('watch.wakeScore')]: {
            type: 'number',
            title: '攒到几分叫醒她',
            description: `默认 ${WATCH_DEFAULTS.wakeScore}。每条新事件按其类型加分（点名/邀请权重高，普通闲聊低），到分才叫。`,
            minimum: 1,
            maximum: 100,
            'x-hot': false,
          },
          [at('watch.cooldownMin')]: {
            type: 'number',
            title: '叫醒冷却（分钟）',
            description: `默认 ${WATCH_DEFAULTS.cooldownMin}。防止醒了又醒。`,
            minimum: 1,
            maximum: 1440,
            'x-hot': false,
          },
          [at('watch.nightFrom')]: {
            type: 'number',
            title: '夜间开始（点）',
            description: `默认 ${WATCH_DEFAULTS.nightFrom}。夜里这个区间内守夜更积极（她"睡着"的时段）。`,
            minimum: 0,
            maximum: 23,
            'x-hot': false,
          },
          [at('watch.nightTo')]: {
            type: 'number',
            title: '夜间结束（点）',
            description: `默认 ${WATCH_DEFAULTS.nightTo}。可以跨零点（如 23 → 7）。`,
            minimum: 0,
            maximum: 23,
            'x-hot': false,
          },
          [at('watch.tickSec')]: {
            type: 'number',
            title: '巡查间隔（秒）',
            description: `默认 ${WATCH_DEFAULTS.tickSec}。别调太密，每次都要扫一遍事件库。`,
            minimum: 10,
            maximum: 3600,
            'x-hot': false,
          },
          [at('watch.maxChars')]: {
            type: 'number',
            title: '叫醒时最多带多少字',
            description: `默认 ${WATCH_DEFAULTS.maxChars}。攒下的事件拼成一段摘要塞给她，这是上限。`,
            minimum: 100,
            maximum: 8000,
            'x-hot': false,
          },
          [at('watch.maxBuffer')]: {
            type: 'number',
            title: '内存里最多留多少条',
            description: `默认 ${WATCH_DEFAULTS.maxBuffer}。守夜自己的缓冲，满了丢最旧的。`,
            minimum: 50,
            maximum: 120000,
            'x-hot': false,
          },
        },
      },
    },
    // ── 2026-11-05 配置页整改：身份（world.ts 启动就读，以前整组没面板） ──────
    {
      id: `world:${FISHTOOLS_ID}.identity`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 她是谁（账号识别）',
        properties: {
          [at('identity.selfQQ')]: {
            type: 'string',
            title: '她自己的 QQ',
            description:
              '用来判断"哪条是我说的"。填错 → 她会把自己的话当成别人的、也认不出别人在回她。',
            'x-hot': false,
          },
          [at('identity.ownerQQ')]: {
            type: 'string',
            title: '主人的 QQ',
            description: '判断"这句是不是主人在说"。留空 = 她不特别优待任何人。',
            'x-hot': false,
          },
          [at('identity.starpost')]: {
            type: 'string',
            title: '她在星邮的号',
            description: '星邮里判断"这是我"用的 id（数字串）。',
            'x-hot': false,
          },
          [at('identity.bilibili')]: {
            type: 'string',
            title: '她在 B 站的 UID',
            description: '看视频时认"这条弹幕是不是我发的"。',
            'x-hot': false,
          },
          [at('brain.identity.enabled')]: {
            type: 'boolean',
            title: '启用人物卡（认人）',
            description:
              '默认开。把她认出来的人按场子记成档（`brain/identity.ts` 的 profiles.jsonl），' +
              '往后聊天会带上"这人是谁"。关掉 = 不认人也不写档。',
            'x-hot': false,
          },
        },
      },
    },
    // ── 2026-11-05 配置页整改：感情锚点（affinity/together 里真正会想调的 5 个） ──
    {
      id: `world:${FISHTOOLS_ID}.anchor`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 感情锚点（她心里的底子）',
        properties: {
          [at('affinity.favoredId')]: {
            type: 'number',
            title: '固定满分的那个人（QQ 号）',
            description:
              '填 QQ 号 = 这个人的亲密度永远固定在下一项的分数，不随聊天涨落。填 0 = 取消。',
            'x-hot': true,
          },
          [at('affinity.favoredScore')]: {
            type: 'number',
            title: '固定分数',
            description: `默认 ${DEFAULT_AFFINITY_CONFIG.favoredScore}（满分）。只有上面填了 QQ 才生效。`,
            minimum: 0,
            maximum: 100,
            'x-hot': true,
          },
          [at('affinity.favoredSay')]: {
            type: 'string',
            title: '对这个人怎么说话（写给她看的）',
            description: '一句话描述能放开到什么程度，原样进她的提示词。',
            'x-hot': true,
          },
          [at('together.favoredKey')]: {
            type: 'string',
            title: '一起待着的记录挂在谁身上',
            description: '通常是主人 QQ（字符串）。换人会换一套"一起待过多久"的账。',
            'x-hot': false,
          },
          [at('together.favoredName')]: {
            type: 'string',
            title: '这个人的称呼',
            description: '渲染"和他一起待了几天"时用的名字。',
            'x-hot': false,
          },
        },
      },
    },
  ];
}





