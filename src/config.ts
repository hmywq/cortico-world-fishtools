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

export const FISHTOOLS_ID = 'fishtools';

export interface FishToolsConfigSection {
  enabled: boolean;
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
    props?: { enabled?: boolean };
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
      /** 每次最多想起来几条 */
      cap?: number;
      /** 召回阶段先剔掉「这条消息自己」 */
      stripEcho?: boolean;
      /** 工具 fish_memory 的覆盖度门槛（比自动回想松，因为是她主动查） */
      toolCovMin?: number;
      /** 「谁问的」人物表门槛（更低，为了把人凑齐） */
      whoCovMin?: number;
      /** 召回结果是否带前后各一句（默认带） */
      contextLines?: boolean;
    };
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
    props: { enabled: true },
    // 视觉记忆：看过的表情包/图片（独立开关，别再像媒体记忆那样被塞进 props 里一起关）
    visual: { enabled: true },
    // 笔记本：她手写的 PARTNER/rules/knowledge/handoffs 也进检索（只读）
    notes: { enabled: true },
    // ⑫ 清理上下文那一刻（H2）：自动交接稿 + 醒来重认。enabled 关掉后既不写也不读
    handoffRehydrate: { enabled: true, everyMin: 25 },
    // 空串 = 命题权重不区分主人（一律 1.5），与加这个键之前完全一致
    ownerQq: '',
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
      minScore: 0.3,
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
      cap: 2,
      stripEcho: true,
      toolCovMin: 0.18,
      whoCovMin: 0.12,
      contextLines: true,
    },
  },
  // humanlike 三块替身默认值（import 模块真源 DEFAULT，缺项由 world.ts 合并 DEFAULT 兜底）
  affinity: { ...DEFAULT_AFFINITY_CONFIG },
  life: { ...LIFE_DEFAULTS },
  together: { ...TOGETHER_DEFAULTS },
};

export function fishtoolsConfigGroups(): ConfigGroup[] {
  const at = (key: string): string => `worlds.${FISHTOOLS_ID}.${key}`;
  return [
    {
      id: `world:${FISHTOOLS_ID}.main`,
      owner: `world:${FISHTOOLS_ID}`,
      schema: {
        type: 'object',
        title: '鱼脑 · 总开关',
        properties: {
          [at('enabled')]: {
            type: 'boolean',
            title: '启用这组工具',
            description: '关掉后下面两个工具都不会出现在她的工具表里。',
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
        title: '鱼脑 ⑩ · 素材来源（表情包与图片）',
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
            title: '主动配图概率（%）',
            description: '写进提示词里的建议值：她要发图时按这个概率用表情包。默认 20。',
            minimum: 0,
            maximum: 100,
            'x-hot': true,
          },
          [at('sticker.cooldownSec')]: {
            type: 'number',
            title: '同一会话冷却（秒）',
            description: '同一会话两次用表情包至少隔这么久，防刷屏。默认 120。',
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
        title: '鱼脑 ④ · 记住的原话（原话库 · 召回 · 规矩）',
        properties: {
          [at('memory.enabled')]: {
            type: 'boolean',
            title: '启用记忆归档',
            description: '把 QQ 的新消息按「日期/会话」追加到工作区的 memory 目录，她以后能自己 list_files / grep_files 翻。纯本地、零 token。',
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
          [at('memory.recall.minScore')]: {
            type: 'number',
            title: '工具检索的命中门槛（旧口径）',
            description: '默认 0.30。仅影响 fish_memory 工具那条路；自动回想已改用「覆盖度门槛」。',
            minimum: 0,
            maximum: 1,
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
            maximum: 2000,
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
        description:
          '每 20 分钟评一次「现在该不该主动开口」（挂在归档循环里）：看距上次开口多久、最近有没有人在说话、' +
          '记忆里有没有值得说的事，通过就推一条内部提示（brain.purpose）让她自己决定说什么 —— 不预设话术。' +
          '注意：整组依赖「记忆沉淀 → 启用记忆归档」，那个总开关关掉时这组一律不跑。',
        properties: {
          [at('brain.purpose.enabled')]: {
            type: 'boolean',
            title: '主动开口（默认关）',
            description:
              '总开关。默认是关的：world.ts 里写明「humanlike 的 life.reach 已经在做『什么时候想找谁说话』的触发，' +
              '不再自己开一套」。两套一起开会重复找话。' +
              '内测要试这项能力就打开它（此时若 life.reach 也开着，可能一天多找你几次）。' +
              '改完下一个评估周期（≤20 分钟）生效，不用重启。',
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
        description:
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
              '默认 8000。',
            minimum: 100,
            maximum: 1000000,
            'x-hot': true,
          },
          [at('memory.capacity.hardLimit')]: {
            type: 'number',
            title: '硬上限（有效命题条数）',
            description:
              '到这儿：摄入（ingestNewArchive）直接返回 —— 不再收新命题，只剩合并与字段更新。默认 12000。' +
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
        title: '鱼脑 ⑤ · 夜间整理（巩固）',
        description:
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
            maximum: 20000,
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
        title: '鱼脑 ⑥ · 看过的视频',
        description:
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
        title: '鱼脑 ⑦ · 场子里的谁（人物卡）',
        description:
          '主人 2.0 图里「心光」那段：记人不该靠检索，该像常驻的小卡片，见到人就在。' +
          '这张卡进 system 前缀（不走检索），显示**当前这个场子**最近在场的 2-3 个人 + 各自最近一句原话（每句 ≤40 字）。' +
          '只取当前场子，绝不跨场子；整卡硬顶 300 字；内容按「同一状态同一文本」渲染并缓存 5 分钟，避免前缀缓存失效。',
        properties: {
          [at('brain.stateCard.enabled')]: {
            type: 'boolean',
            title: '场子状态文件（每局到哪儿了）',
            description:
              '默认开。每个场子一份 `workspace/state/<会话键>.md`（≤200 字，模板拼装、零模型调用）：'
              + '最近谁说了什么、这局攒了多少条、那句回没回。每 12 分钟或该场子攒够 10 条就重写一次。'
              + '⚠️ **目前是休眠状态**：环境提示词里还没有引用它的占位符，所以对前缀/成本零影响；'
              + '主人点头后加一行 `{{fishtools.stateCard}}` 才会真正生效。',
            'x-hot': false,
          },
          [at('brain.resumeLine.enabled')]: {
            type: 'boolean',
            title: '一行接续摘要（卡回来后接得上）',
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
        title: '鱼脑 ⑧ · 视觉记忆',
        description:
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
        title: '鱼脑 ⑨ · 清理上下文',
        description:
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
              '默认开。关掉后**既不写交接稿也不做重认**（一个文件都不动，已有交接稿原样保留）。' +
              '改了即时生效，不用重启。',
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
        title: '鱼脑 ② · 现在的状态',
        description:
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
        description:
          '高频来源（星邮这类一条消息一条 event 的）攒到 K 条就折成**一行摘要**，原文留在事件库里，' +
          '要细节再用 fish_memory(action="events") 按来源+时间区间取。' +
          '该叫醒她的（@我、私聊、点名、邀请/报到/缺人这类要动手的）原样投递，不进折叠。',
        properties: {
          [at('fold.enabled')]: {
            type: 'boolean',
            title: '启用事件折叠',
            description: '关掉就什么都不折，所有事件原样进上下文（等于回到今天以前）。',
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
            description: '没攒够 K 条也不能一直压着，等超过这个时间就折。默认 120000（2 分钟）。',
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
  ];
}

