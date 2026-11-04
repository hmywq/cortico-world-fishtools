/**
 * 归类判据 v4（2026-11-01，纯函数、不碰任何库）
 *
 * 设计原则（主人/桌宠 2026-11-01 定）：
 *   1. fact 不要求「主语不是她」——**我自己说的可核事实也是 fact**（「BV 号是这个长度」）。
 *   2. preference 可以拿物当对象——**评物也是偏好**（「这个攻略不错」→ preference）。
 *   3. self 覆盖「没说出口的那句 / 自问的反问 / 纯内心判断」。
 *   4. flash 收「只剩痕不命题」的行（好/嗯/哈哈哈），不硬塞进五个筐。
 *   5. 一句同时像两个筐时，按**固定优先级**取（见 PRECEDENCE），可复现、不随机。
 *
 * 每条判据都有编号（C1…C7），返回的 `why` 里带着编号，人工复核时一眼对得上。
 */

import { isSelfAccount as _isSelfAccountById } from '../identity.ts';

export type Region = 'fact' | 'preference' | 'habit' | 'relation' | 'episode' | 'self' | 'flash';

/** 冲突裁决：同时命中多个筐时，**取这里最先出现的那个**（可复现，永远同一结果） */
export const PRECEDENCE: readonly Region[] = ['relation', 'preference', 'habit', 'self', 'fact', 'episode', 'flash'];

export interface ClassifyInput {
  text: string;
  speaker?: string;
  senderId?: string;
  source?: string;
  selfSender?: boolean;
}

export interface ClassifyResult {
  region: Region;
  /** 命中说明：判据编号 + 人话依据 */
  why: string;
  /** 判据不成立时为 true（调用方保留原标签、单独列出） */
  pending: boolean;
}

/**
 * 自己的账号来自 `worlds.fishtools.identity`（2026-11-04 打包前抽出）。
 * 代码里不再留任何具体号码；没配就是「谁都不认识」，宁可不认也不乱认。
 */
export function isSelfAccount(source?: string, senderId?: string): boolean {
  return _isSelfAccountById(source, senderId);
}

// ── 词表 ──────────────────────────────────────────────────────────────
const RE_KNOWLEDGE = /(攻略|规则|机制|流程|步骤|方法|技巧|原理|公式|教程|怎么(?:做|弄|用|开|关)|需要先|必须先|才能|否则|判(?:缺席|输|赢)|只认|只能[^，。]{0,10}才)/;
const RE_TIME = /(昨天|今天|明天|前天|后天|上次|下次|刚才|刚刚|那天|早上|中午|下午|晚上|半夜|凌晨|周末|\d{1,2}月\d{1,2}[日号]|\d{1,2}点)/;
// C6 一件发生过的事：动词 + 了/过（桌宠 2026-11-01：只要句子里有"发生过的事"就必须 episode）
const RE_COMPLETION = /(?:杀|去|来|走|打|跑|看|玩|吃|喝|说|做|发|开|关|塞|挂|试|改|修|查|问|装|下|上|买|卖|找|加|删|写|读|听|聊|睡|醒|洗|刷|换|搬|建|拆|连|断|捡|扔|拿|给|送|接|收|交|借|还|用|碰|戳|摸|点|按|切|停|启|跑|忘|遇|见|进|出|回|到家|开始|结束|下线|上线|学|记|想|笑|睡|忙|赶|等|坐|站|数)[了过]/;
// C2 指令/要求：主人在要求她做事（"多写写""别熬夜"），属偏好而非客观陈述
const RE_EVAL = /(坏的|好的|不错|可以|不行|垃圾|辣鸡|好用|没用|厉害|难用|麻烦|简单的|值了)/;
const RE_PLAN = /(要玩|要去看|准备|打算|计划|这周|下周|明天|回头|一会儿|等下)/;
const RE_REQUEST = /(多[^，。！？]{0,6}(点|些|写|说|聊|做|吃|睡|看)|别[^，。！？]{0,10}|不要[^，。！？]{0,10}|记得[^，。！？]{0,10}|要乖|应该[^，。！？]{0,10})/;
const RE_FREQ = /(每次|每当|总是|老是|经常|天天|每天|平时|一般|通常|一直以来|从来|习惯|规律|动不动)/;
const RE_COND = /(只要.{1,20}就|一.{1,6}就|如果.{1,20}(?:就|的话)|要是.{1,20}就)/;
/** 态度/评价：可以指向人，也可以指向物（主人 2026-11-01 明确：评物也是偏好） */
const RE_ATTITUDE = /(喜欢|讨厌|不爱|爱吃|爱玩|爱听|想看|想去|想学|希望|愿意|偏爱|受不了|害怕|不想|不喜欢|不错|很好|好用|好玩|难看|丑|好看|太棒|垃圾|烂|差劲|值得|推荐)/;
const RE_SELF_ATTR = /(我是|我叫|我的名字|我是谁|我能|我会|我可以|我不会|我不能|我不太会|我的(?:身份|职责|工作|习惯|性格|名字))/;
/** 关系/约定：必须是**双向**的规矩（我和他之间怎么相处），不是「提了一句某人」 */
const RE_RELATION = /(叫我|叫你|称呼|规矩|约定|说好|答应|不许|不准|只能|权限|听你的|听我的|以后(?:都|要|不)|让我叫|允许我)/;
/** 内心/自问：没出口的判断、反问句 —— 只在她自己说话的语境里成立 */
const RE_INNER = /(我是不是|我到底|我为啥|我怎么就|是不是不|难道|要不要|该不该|凭什么|怎么会)/;
const RE_FLASH_ONLY = /^(?:好|好的|嗯+|恩+|哦+|噢+|啊+|哈+|嘿+|诶+|草|卧槽|行|可以|收到|知道了|对对对|是是是|233+|在吗|在不在|早|早安|晚安|午安)[。！？~…、，\s]*$/;
const RE_PLACEHOLDER = /^[\[【(（]?\s*(?:图片|表情|动画表情|语音|视频|文件|转发|引用|卡片)[^\]】)）]*[\]】)）]?\s*$/;

const PRONOUNS = ['我', '你', '他', '她'];
function pronounCount(t: string): number {
  let n = 0;
  for (const p of PRONOUNS) if (t.includes(p)) n += 1;
  return n;
}
function looksLikeQuestion(t: string): boolean {
  return /[？?]$/.test(t) || /(是不是|有没有|能不能|可不可以|要不要|吗|呢)$/.test(t);
}

/** 剥掉归档壳：〔场子〕 / 时间戳 / **昵称**： / 昵称： / 行尾 ⟨…⟩ 标记 */
export function stripShell(raw: string): string {
  let s = String(raw ?? '');
  s = s.replace(/^\s*〔[^〕]{1,20}〕\s*/, '');
  s = s.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s+/, '');
  s = s.replace(/^\*\*[^*]{1,24}\*\*[：:]\s*/, '');
  s = s.replace(/^([^：:，。！？]{1,24})[：:]\s+/, '');
  s = s.replace(/\s*⟨[^⟨⟩]*⟩\s*$/, '');
  // 图片/文件/语音/表情/blob 占位符一律剥掉（桌宠 2026-11-01：这类行剥完就空，属只剩痕）
  s = s.replace(/\[(?:图片|表情|文件|语音|视频|卡片|blob)[^\]]*\]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** 主判据 */
export function classify(input: ClassifyInput): ClassifyResult {
  const text = stripShell(input.text);
  const speaker = String(input.speaker ?? '').trim();
  const mine = input.selfSender ?? isSelfAccount(input.source, input.senderId);

  // C7 无命题（只剩痕）：纯占位 / 寒暄语气词 / 无实义 —— 直接 flash，不往五筐里硬塞
  if (/^【见闻[·・]/.test(text)) return { region: 'seen', why: 'C8 见闻壳（工具回执：搜了什么/看了什么）', pending: false };
  if (RE_PLACEHOLDER.test(text)) return { region: 'flash', why: 'C7 纯占位（图片/表情/文件），只剩痕不命题', pending: false };
  if (RE_FLASH_ONLY.test(text)) return { region: 'flash', why: 'C7 寒暄/语气词，只剩痕不命题', pending: false };
  if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(text)) return { region: 'flash', why: 'C7 纯标点符号', pending: false };
  // 字数不是判据：极短但有事件/完成体的（"哭了""走了"）不算碎片
  if (text.length < 3 && !/(了|过)/.test(text)) return { region: 'flash', why: 'C7 极短且无事件（<3 字）', pending: false };

  const time = RE_TIME.test(text);
  const freq = RE_FREQ.test(text);
  const cond = RE_COND.test(text);
  const attitude = RE_ATTITUDE.test(text);
  const knowledge = RE_KNOWLEDGE.test(text);
  const completion = RE_COMPLETION.test(text);
  const question = looksLikeQuestion(text);
  const pair = pronounCount(text) >= 2;
  const singleTime = /(昨天|今天|刚才|刚刚|那天)/.test(text);
  const thirdPerson = !mine && /^(?:他|她|他们|她们|某人|对方)/.test(text);

  const hits: Partial<Record<Region, string>> = {};

  // C1 关系/约定：两方以上 + 双向规矩词 + 不是单次时点
  if (pair && RE_RELATION.test(text) && !singleTime && !/叫.{0,3}的(?:有|人|鱼|群)/.test(text)) {
    hits.relation = 'C1 关系/约定（两方以上 + 叫我/规矩/不许/以后…这类双向规矩）';
  }
  // C2 偏好/评价：态度词即可，**可以拿物当对象**；主语是第三方人时算「他人偏好」→ fact
  if (attitude) {
    if (thirdPerson) hits.fact = 'C5 他人偏好（第三方的态度，是可核事实，不是她的偏好）';
    else hits.preference = 'C2 偏好/评价（态度词，对象可以是人也可以是物）';
  }
  // C2 追加：有人在要求她做事（"多写写""别熬夜"）→ 偏好/要求，不是客观陈述（桌宠 2026-11-01）
  if (!hits.preference && RE_REQUEST.test(text) && /[你您]/.test(text)) {
    hits.preference = 'C2 要求/指令（有人在对她提要求，属偏好不属事实）';
  }
  // C3 规律：频率/条件 + 不是单次时点
  if ((freq || cond) && !singleTime) {
    hits.habit = `C3 规律（命中${freq ? '频率词' : '条件句'}，且无单次时点）`;
  }
  // C4 self：她自己的属性 / 没出口的内心判断 / 自问的反问
  if (mine) {
    if (RE_SELF_ATTR.test(text)) hits.self = 'C4 自我属性（我是/我会/我的…）';
    else if (RE_INNER.test(text)) hits.self = 'C4 内心判断/自问（没出口的那句，属自我）';
    else if (attitude && !time) hits.self = 'C4 她的长期取向（态度词 + 无时点）';
    else if (question && !time && pair === false) hits.self = 'C4 她的自问/反问（无对话对象）';
  }
  // C5 事实：能脱离这场对话独立成立、可核
  if (!hits.fact) {
    const statement = /(是|不是|有|没有|需要|必须|可以|会|能|算|属于|包括|等于|意思是|只看|就认|只认)/.test(text);
    const softQuestion = /(会不会|是不是|有没有|能不能|要不要|可不可以)/.test(text) || question;
    const casualTail = /(啊|呀|吧|呢|嘛|呗|哈|诶|哦|噢|呜|嘿|233)[。！？~…]*$/.test(text);
    if (knowledge) {
      hits.fact = 'C5 可核命题（规则/机制/知识，独立成立）';
    } else if (statement && !time && !completion && !softQuestion && !casualTail && text.length >= 10) {
      hits.fact = 'C5 可核命题（判定句 + 无时点/完成体 + 有实义）';
    }
  }
  // C6 一次性事件：时点或完成体，且不是可复用知识
  if ((time || completion) && !knowledge) {
    hits.episode = 'C6 一次性事件（有明确时点/完成体，不可复用）';
  }
  // C7 兜底：即时问答
  if (question || RE_FLASH_ONLY.test(text)) {
    hits.flash = 'C7 即时问答/寒暄（只对当下有效）';
  }

  // 冲突裁决：按 PRECEDENCE 固定顺序取第一个命中的筐（可复现）
  for (const region of PRECEDENCE) {
    const why = hits[region];
    if (why) return { region, why, pending: false };
  }
  // C6 兜底：句子里有「一件发生过的事」（动词+了/过）就必须 episode，绝不落 flash（桌宠 2026-11-01 第②条）
  const endedCompletion = /[一-龥]了[。！？~…]*$/.test(text) && text.length >= 3;
  if ((completion || endedCompletion) && !question) return { region: 'episode', why: 'C6 兜底：含完成体，是一件发生过的事', pending: false };
  // C7 收尾：短句/口语碎片/正文即人名 → 只剩痕，归 flash（主人 2026-11-01 第④条）
  const RE_FUNCWORD = /(这个|那个|这么|那么|什么|怎么|可以|不是|没有|就是|因为|所以|但是|如果|还是|已经|一下|我们|你们|他们)/;
  const nameOnly = !/[了过把被在到给和跟]/ .test(text) && !RE_FUNCWORD.test(text) && text.trim().length <= 20 && /^[一-龥A-Za-z0-9\s#·°()（）\-_]{1,20}$/.test(text.trim()) && !RE_COMPLETION.test(text) && !/(是|有|会|能|要)/.test(text);
  if (nameOnly) return { region: 'flash', why: 'C7 正文只有说话人/标识，没有内容', pending: false };
  // 字数不是判据（2026-11-01 桌宠要求删掉「<12 字一律 flash」）：
  // 短句要不要进 flash，只看有没有指向一件发生过的事、或一个立场。
  const aspectLe = /(?:^|[^不超通经])过/.test(text) || /[一-龥]了/.test(text);
  const passiveEvent = /把[^，。！？]{1,14}(?:了|出去|起来|掉|走)/.test(text) || /(?:加入|退出|踢出|禁言|撤回|解散)了/.test(text);
  const hasEvent = endedCompletion || RE_COMPLETION.test(text) || aspectLe || passiveEvent;
  const hasStance = RE_ATTITUDE.test(text) || RE_REQUEST.test(text);
  const evalOrPlan = RE_EVAL.test(text) || RE_PLAN.test(text);
  if (!hasEvent && !hasStance) {
    if (evalOrPlan) return { region: 'fact', why: 'C10 有命题的短陈述（评价/计划，不是寒暄）', pending: false };
    return { region: 'flash', why: 'C7 既无事件也无立场（寒暄/碎片）', pending: false };
  }
  if (hasEvent) return { region: 'episode', why: 'C6b 句中有一件发生过的事（身份由账号另判）', pending: false };
  if (mine) return { region: 'self', why: 'C9 她本人在说（按账号判定，无其他判据命中）', pending: false };
  return { region: 'flash', why: `判据都不成立（speaker=${speaker || '未知'}），判不了`, pending: true };
}
