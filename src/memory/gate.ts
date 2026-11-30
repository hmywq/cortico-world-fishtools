/**
 * gate.ts —— 回想闸门（2026-10-28 实测补的三道闸）
 *
 * 为什么要有：30 条真实群消息实测，自动回想 Top1 里 **21 条是"回声"**（命中就是这条消息本身，
 * 或同会话里刚说过的近似句），另有 7 条被同一句泛化高 DF 噪音「据说现在可以在电脑上240帧玩」占位，
 * 还有 1 条拿人物卡顶替（"我大号连着两只恶魔狼异色" → 命中某人的性格卡）。
 * 这类命中对回复毫无帮助，还白烧 token、让"她真的想起来了"变成"她把你说的话复读一遍"。
 *
 * 三道闸（都便宜、纯函数、可单测）：
 *   G1 回声闸：命中文本 ≈ 当前消息（归一化相等 / bigram Jaccard ≥ 0.8 / 同会话近期近似）→ 丢
 *   G2 噪音闸：与当前消息共享 bigram < minShared，且两者都不短 → 丢（挡泛化高 DF 句）
 *   G3 人物卡闸：relation 区的人物卡只有当前消息提到 @某人 / 卡里那个名字时才放行
 *
 * 不在这里做的事：不改 final 分（打分在 search.ts），不写盘（落盘在 world.ts）。
 */
import type { ChatAlias } from './chatalias.ts';
import type { Hit } from './search.ts';
import type { Entry } from './store.ts';
// 【W1】会话身份的**唯一真源**搬到 privacy.ts。gate 是闸门不是身份定义，
// 迁移脚本 / 命题归属 / 定 scope 都从 privacy.ts 取，避免"迁移脚本 import 检索模块"的反向依赖。
// 这里保留 re-export，是为了不打断 world.ts 与既有单测的 import 路径。
import { scopeKeyOf, convKind, canTranscribe, resolveConv, isPetConv } from './privacy.ts';
export { scopeKeyOf, normConv, convKind, canSee, canTranscribe } from './privacy.ts';

export type GateOpts = {
  query: string;
  chat?: string;
  now?: number;
  entries?: Iterable<Entry>;
  echoWindowMin?: number;
  /**
   * 「刚说过」回声判据拿谁去比：
   *  · 'hit'（默认，2026-11-09 修）—— 候选正文 vs 最近同会话正文：只有「这条刚被说过」才丢；
   *  · 'query' —— 旧口径（query vs 最近同会话）：query 自己就在最近集合里，恒命中 → 整批清空。
   * 82 题实测：'query' 口径下 98.4% 的回合一条都注不进去。
   */
  echoRecentScope?: 'hit' | 'query';
  minShared?: number;
  /** 允许跨会话召回（默认 false：群里只想起本群的事，私聊可以想全部） */
  crossChat?: boolean;
  /** 会话名 ↔ 群号 对照表（chatalias.ts 的)，用于把「曼波之家…」和 group:915679169 认成同一个群 */
  aliases?: ChatAlias;
  /** 共享 bigram 的 df 计数上限：只共享「到处都有」的词（现在/可以/这种）时判噪音（默认 8） */
  dfMaxCount?: number;
  /** 主人的 QQ（跨会话放行判据要用它区分"主人私聊"和"别人的私聊"） */
  ownerQq?: string;
  /**
   * 自动回想的**严格同场子**模式（2026-10-29 17:5x，桌宠体验①：跨会话串味）。
   *
   * 实测事故：博德之门群里聊昆特牌，自动回想捞回「怀民喜欢鲸鱼娘形象（10-27 私聊）」——
   * 这种记忆她在群里根本不能拿来开口，塞给她就是纯干扰。
   *
   * 开着时只放行「同一个场子」（owner 私聊 ↔ 桌宠仍算同一侧，主人 10-28 定的）。
   * 跨会话的「转述级」只留给 fish_memory 工具 —— 那是她主动查、知道自己在跨场子找东西。
   */
  strictSameScope?: boolean;
};

/** 主人 QQ 默认值（配置里 memory.ownerQq 会覆盖）。 */
const OWNER_QQ_DEFAULT = '';

/**
 * 跨会话能不能放行 —— **G0 的唯一判据**。
 *
 * ⚠️ 2026-10-29 收紧过一次（差点埋漏洞）：`privacy.ts:canTranscribe` 的口径是
 * 「私聊↔桌宠」可以互转，但那只对**主人的**私聊成立。若照用，第三方私聊也能看到主人私聊
 * （红队 F9 那类事故）。所以这里的规则是：
 *   · 群 ↔ 群            永远不行（主人 10-28 口径：群与群主张不通）
 *   · 第三方私聊 ↔ 任何   不行（私聊之间不互串）
 *   · 群 ↔ 群号=QQ号      也不行（同名不同场子，绝不能因为数字一样就串台）
 *
 * **主人这一侧** = 主人私聊 **和桌宠**（主人 10-28 亲口定「桌宠当成我们的私聊」）。
 *   · 主人私聊 ↔ 桌宠    可以
 *   · 主人这一侧 ↔ 群    可以（转述级别，下游按 crossChat 标记处理，不搬原句）
 *
 * ⚠️ 2026-10-29 二次修（桌宠实测报的）：原来只写了「群 ↔ 主人私聊」，
 * **漏了「群 ↔ 桌宠」** —— 于是群里聊过的「耀圣」从桌宠永远查不到。
 * 桌宠的疑问「这是隐私设计吗？」——**不是**，是漏了一个方向。现在补齐。
 */
export function crossAllowed(hitChat: string, targetChat: string, ownerQq: string, aliases?: ChatAlias, crossChatOpt?: boolean): boolean {
  if (!hitChat) return false;
  if (crossChatOpt === true) return true; // 调用方显式放开（内部/调试用）
  /**
   * 2026-11-09 修（别名不一致）：先把两边的**地址**解出来再判。
   * 归档文件名口径 `私聊-1476831728` / `桌宠-local` 会原样进 `src.chat`，
   * 不解析就会：① `私聊-<主人号>` 被当群 → 被 isOwnerNumberedGroup 硬拦（25 条查不回来）；
   * ② `桌宠-local` 既不是 pet 也不是 private → 桌宠与主人私聊互相看不见（4,779 条）。
   */
  const hAddr = resolveConv(hitChat, aliases);
  const tAddr = resolveConv(targetChat, aliases);
  if (scopeKeyOf(hAddr, aliases) === scopeKeyOf(tAddr, aliases)) return true;

  const hKind = convKind(hAddr, aliases);
  const tKind = convKind(tAddr, aliases);
  if (hKind === 'group' && tKind === 'group') return false;

  const isOwnerPrivate = (chat: string) => {
    const m = /^private[:_.](\d{5,})$/i.exec(chat);
    return !!m && m[1] === ownerQq;
  };
  const isPet = (chat: string) => isPetConv(chat);
  /** 群号恰好等于主人 QQ 号的群 —— 必须和主人私聊区分开（历史 V1 修过这个坑）。 */
  const isOwnerNumberedGroup = (chat: string) => {
    const m = /^group[:_.](\d{5,})$/i.exec(chat);
    return !!m && m[1] === ownerQq;
  };
  // 群号=QQ号这种"同名不同场子"必须硬拦
  if (isOwnerNumberedGroup(hAddr) || isOwnerNumberedGroup(tAddr)) return false;

  /** 主人这一侧：主人私聊 或 桌宠（两者等价，主人 10-28 定的）。 */
  const onOwnerSide = (chat: string) => isOwnerPrivate(chat) || isPet(chat);

  // 主人这一侧 ↔ 主人这一侧（私聊 ↔ 桌宠）
  if (onOwnerSide(hAddr) && onOwnerSide(tAddr)) return true;
  // 主人这一侧 ↔ 群（双向都放，但只给转述）
  if (onOwnerSide(hAddr) && tKind === 'group') return true;
  if (hKind === 'group' && onOwnerSide(tAddr)) return true;

  return false; // 其它一切不行（含第三方私聊 ↔ 主人这一侧/群）
}

export type GateResult = {
  kept: Hit[];
  droppedEcho: number;
  droppedNoise: number;
  droppedPersona: number;
  droppedCrossChat: number;
};

const PUNCT = /[\s\p{P}\p{S}\u{FE0F}\u{200D}]/gu;

/** 归一化：去标点/空白/emoji、小写、去 @1234567890 与 #-123456 这类平台 ID */
export function normForEcho(s: string): string {
  return String(s || '')
    .replace(/@\d{5,}/g, '')
    .replace(/#-?\d{5,}/g, '')
    .replace(/\[[^\]]{0,20}\]/g, '')
    .replace(PUNCT, '')
    .toLowerCase();
}

/** 字符 bigram 集合（中文短句足够稳；英文顺带可用） */
export function bigrams(s: string): Set<string> {
  const t = normForEcho(s);
  const out = new Set<string>();
  if (t.length <= 2) {
    if (t) out.add(t);
    return out;
  }
  for (let i = 0; i + 1 < t.length; i += 1) out.add(t.slice(i, i + 2));
  return out;
}

export function sharedBigrams(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const g of A) if (B.has(g)) n += 1;
  return n;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * G3：命中是**真人物卡**时，当前消息里是否提到那人（@QQ 或卡内名字）。
 *
 * ⚠️ 2026-10-29 修 N2（46 号实测 + 今日实测双证）：
 * 原来用 `hit.region !== 'relation'` 判"是不是人物卡"，但 **relation 类里绝大多数不是人物卡**
 * （人物卡 `q_card_*` 早在 `rerank.ts:112` 的 `isBlobHit` 就被剔光了）。
 * 后果：任何 region=relation 的正常记忆，只要查询里没有 @ /「引用」，就被当人物卡误杀。
 * 实测「耀圣」4 条候选全部被这条闸丢掉 → 用户的真实提问永远查不到东西。
 *
 * 新判据：**按 id / 文本特征认"真人物卡"，而不是按 region**。
 *   · 人物卡 id 前缀 `q_card_`（历史格式）
 *   · 文本像画像（同时出现「常显示/说话风格/常聊」这类描述词中的两个以上）
 * 认不出是人物卡 → 直接放行，交给后面的 G2 噪音闸去判。
 */
function isPersonaCard(hit: Hit): boolean {
  const id = String(hit.id || '');
  if (/^(q_card_|card_|persona_card_)/.test(id)) return true;
  const t = String(hit.text || '');
  // 实测样本：「群名片常显示「150岁cos人类的一天」，说话直率。」—— 只命中「常显示」一个词，
  // 所以不能要求 3 个词。改为：命中任一画像特征词 **且** 文本不长（画像卡通常是一句话）。
  const profileWords = ['常显示', '说话风格', '常聊', '自称', '常以', '爱用', '常喊', '关注', '群名片', '画像'];
  const hasProfile = profileWords.some((w) => t.includes(w));
  return hasProfile && t.length <= 120;
}

function personaMentioned(hit: Hit, query: string): boolean {
  // 不是真人物卡 → 这道闸不管它（交给 G1/G2）
  if (!isPersonaCard(hit)) return true;
  const q = normForEcho(query);
  // 卡文本里出现 @QQ 或 QQ 号
  const ats = Array.from(String(hit.text || '').matchAll(/@?(\d{5,})/g)).map((m) => m[1]);
  if (ats.length && ats.some((id) => q.includes(id))) return true;
  // 卡内出现的引号昵称
  const nick = Array.from(String(hit.text || '').matchAll(/[「『"]([^」』"]{2,12})[」』"]/g)).map((m) => m[1]);
  if (nick.length && nick.some((n) => q.includes(normForEcho(n)))) return true;
  // 当前消息本身在点名/引用某人（@ / 引用）时也放行，交给下游判断
  return /@\d{5,}|引用/.test(String(query || ''));
}

/** 文档频率表缓存：同一个 entries 数组只建一次（WeakMap，数组换了自动重建） */
const dfCache = new WeakMap<object, { n: number; df: Map<string, number> }>();

function dfTable(entries: Iterable<Entry>): { n: number; df: Map<string, number> } {
  const key = entries as unknown as object;
  const hit = dfCache.get(key);
  if (hit) return hit;
  const df = new Map<string, number>();
  let n = 0;
  for (const e of entries) {
    if (!e || e.invalid || e.hidden) continue;
    n += 1;
    for (const g of bigrams(String(e.text || '').slice(0, 200))) df.set(g, (df.get(g) || 0) + 1);
  }
  const out = { n: Math.max(1, n), df };
  dfCache.set(key, out);
  return out;
}

/** 判别性：共享 bigram 里有没有「稀有」的（df 计数 ≤ maxCount）。实测阈值见文件头。 */
function hasDiscriminativeShare(a: string, b: string, table: { n: number; df: Map<string, number> }, maxCount: number): boolean {
  const A = bigrams(a);
  const B = bigrams(b);
  for (const g of A) {
    if (!B.has(g)) continue;
    if ((table.df.get(g) || 0) <= maxCount) return true;
  }
  return false;
}

/**
 * 会话作用域键（2026-10-29 A2 止血）
 *
 * 原来的 G0 判据是 `/^group:|^\d{6,}$/` —— 只认 `group:` 前缀和纯数字。
 * 实测后果：`private:xxx`、`desktop-pet`、`桌宠` 三条通道**完全不设闸**，
 * 她的私聊和桌宠记忆被无差别召回、还漏进群（红队 F9）。
 *
 * 这里只做止血：只要有 chat 就设闸；并把桌宠的两种写法归一
 * （归档文件名写「桌宠」，事件 conv 写「desktop-pet」，不归一的话桌宠池会归零）。
 * 正式的 g/p/pet 命名空间重构在 B1，不在这里做。
 */
// 【W1 已搬走】scopeKeyOf 的实现现在在 ./privacy.ts（唯一真源）。
// 历史：这里原来有一份把私聊 key 归一成群 key 的实现，
// 与群号共用 g 命名空间 —— 一旦她进了群号正好等于某个 QQ 号的群，两边就是同一个 key。
// privacy.ts 已经把 g / p / pet / n 四个命名空间分开，并保留了桌宠的两种写法归一。


export function gateHits(hits: Hit[], opts: GateOpts): GateResult {
  const q = String(opts.query || '');
  const qNorm = normForEcho(q);
  const qBi = bigrams(q);
  const minShared = opts.minShared ?? 2;
  const echoWindowMs = (opts.echoWindowMin ?? 10) * 60 * 1000;
  const now = opts.now ?? Date.now();
  const dfMaxCount = opts.dfMaxCount ?? Math.max(8, Math.round(0.005 * (opts.entries ? 1 : 1)));
  const dfTab = opts.entries ? dfTable(opts.entries) : null;

  // 同会话「刚说过」的文本集合（用于回声判断，不依赖 id 对得上）
  const recentSameChat: { t: number; id: string; text: string }[] = [];
  if (opts.entries) {
    for (const e of opts.entries) {
      if (!e || e.invalid || e.hidden) continue;
      // V-04：这里原来比原始字符串，桌宠通道 `桌宠`(归档) vs `desktop-pet`(事件) 恒不等
      //      → 回声闸在桌宠通道整条失效。改用同一套 scopeKeyOf。
      if (
        opts.chat &&
        e.src?.chat &&
        scopeKeyOf(String(e.src.chat), opts.aliases) !== scopeKeyOf(String(opts.chat), opts.aliases)
      )
        continue;
      const t = Date.parse(String(e.t || e.src?.t || ''));
      if (!Number.isFinite(t) || now - t > echoWindowMs) continue;
      if (now - t < -5 * 60 * 1000) continue;
      recentSameChat.push({ t, id: String(e.id ?? ''), text: String(e.text || '') });
    }
  }

  let droppedEcho = 0;
  let droppedNoise = 0;
  let droppedPersona = 0;
  let droppedCrossChat = 0;
  const kept: Hit[] = [];
  /**
   * G0 隐私闸（2026-10-29 重写，修 N2b —— 46 号实测：G0 是第二大死因，34~37 次唯一死因就是它）。
   *
   * 原实现与自己的注释都不一致：注释写「往**群里**注入时只允许本群」，代码却对**私聊也照样卡**，
   * 于是「耀圣」这种"群里聊过的事、主人私聊问"永远查不到 —— 这正是主人今天报的问题。
   *
   * 新口径直接复用 `privacy.ts:canTranscribe`（那个函数早就写好了，全仓零调用）：
   *   · 同会话            → 可以（原句）
   *   · 私聊 ↔ 桌宠       → 可以（都是"我跟他"的场子，主人 10-28 亲自定的）
   *   · 私聊/桌宠 ↔ 群    → 可以转述大意，但**不许搬原句**（这里只放行"非原句"级别给下游判断）
   *   · 群 ↔ 群           → **一律不行**（主人 10-28 口径：群与群主张不通）
   *
   * 关键：放行跨会话时，我们会给这条打上 `crossChat: true` 标记，
   * 让注入层知道"这条不是本场子的原句"，按转述处理而不是原文照搬。
   */
  const targetChat = String(opts.chat || '').trim();
  const ownerQq = String(opts.ownerQq || OWNER_QQ_DEFAULT);

  for (const h of hits) {
    const hc = String(h.src?.chat || '');
    if (targetChat) {
      const same = hc && scopeKeyOf(hc, opts.aliases) === scopeKeyOf(targetChat, opts.aliases);
      // 严格模式（自动回想默认开）：只认同一个场子；主人口袋侧（主人私聊 ↔ 桌宠）互相认。
      const ownerSide = (c: string): boolean => {
        const addr = resolveConv(String(c || ''), opts.aliases);
        if (isPetConv(addr)) return true;
        const m = /^private[:_.](\d{5,})$/i.exec(addr);
        return !!m && !!ownerQq && m[1] === ownerQq;
      };
      const ok = opts.strictSameScope === true
        ? !!same || (ownerSide(hc) && ownerSide(targetChat))
        : crossAllowed(hc, targetChat, ownerQq, opts.aliases, opts.crossChat);
      if (!ok) {
        droppedCrossChat += 1;
        continue;
      }
      // 不同会话但放行了 → 打标记，下游按「转述」处理，不搬原句
      if (!same) (h as Hit & { crossChat?: boolean }).crossChat = true;
    }
    const hNorm = normForEcho(h.text);

    // G1 回声：与当前消息几乎相同
    const sameText = hNorm.length >= 4 && (hNorm === qNorm || hNorm.includes(qNorm) || qNorm.includes(hNorm));
    const near = jaccard(qBi, bigrams(h.text)) >= 0.8;
    /**
     * 「刚说过」判据（2026-11-09 修）：
     *
     * 原实现拿 **query** 去比同会话最近 10 分钟的条目，而 query 自己就是最近说的话
     * （入库后才回想，或本回合刚入库）→ 恒命中 → **每一条候选都被判回声**。
     * 68 题回放 + 生产实测都指向同一件事：空手率 98.4%、平均注入 0.02 条 ——
     * 召回层算得再准也没用，闸门第一道就把整批清空。
     *
     * 正确语义是「这条候选是不是刚在对话里说过」：拿 **h.text** 去比。
     * `echoRecentScope:'query'` 保留旧口径，只用于回滚/A-B。
     */
    const recentEcho = opts.echoRecentScope === 'query'
      ? recentSameChat.some((r) => jaccard(qBi, bigrams(r.text)) >= 0.8)
      // 比的时候**要排掉候选自己** —— 否则「10 分钟内入库的条目」全都跟自己相似，整批照旧清空。
      : recentSameChat.some((r) => r.id !== String(h.id ?? '') && jaccard(bigrams(h.text), bigrams(r.text)) >= 0.8);
    if ((sameText && qNorm.length >= 6) || near || recentEcho) {
      droppedEcho += 1;
      continue;
    }

    // G3 人物卡（先于 G2：卡是结构性噪音，不该被算进"泛化句"统计）
    if (!personaMentioned(h, q)) {
      droppedPersona += 1;
      continue;
    }

    // G2 噪音：①共享 bigram 太少；②共享的全是"到处都有"的泛化词（现在/可以/这种…）
    const shared = sharedBigrams(q, h.text);
    const longEnough = qNorm.length >= 6 || hNorm.length >= 12;
    if (dfTab) {
      // 有语料统计时：共享词是否「稀缺」是硬标准（短句也照样判，挡「还在听吗」这种）
      const disc = hasDiscriminativeShare(q, h.text, dfTab, dfMaxCount);
      if (!disc && (shared < minShared || longEnough)) {
        droppedNoise += 1;
        continue;
      }
    } else if (shared < minShared && longEnough) {
      droppedNoise += 1;
      continue;
    }

    kept.push(h);
  }

  return { kept, droppedEcho, droppedNoise, droppedPersona, droppedCrossChat };
}
