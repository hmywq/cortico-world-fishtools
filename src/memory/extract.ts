/**
 * 从 Coo 记忆 md 里抽命题（proposition extraction）。
 *
 * 输入：Coo 归档的对话 md（如 `memory/2026-10-27/私聊.md`），典型内容：
 *
 *   # 私聊 · 某人(123456789) · 10-27
 *   ## 规矩（他明确说过，照办）
 *   - **鱼八股**：不许「我认」这种模板腔…（提炼稿，不抽）
 *   ## 小事
 *   - 12:40:27 **主人**：：#-983419053 你可以正常看见和标注了吗（原始流水，抽）
 *
 * 只抽「原始流水」行（`- HH:MM:SS **昵称**：正文`）；小节标题（##）与提炼稿
 * （不以时间开头）一律跳过。正文里的 `#<消息id>` 前缀是 qqbot 写的标记，
 * 进长期记忆前要去掉（与 world.ts 记忆归档口径一致；id 不参与命题内容）。
 *
 * 2026-10-30 修复（P0-#1）：除了机器流水，**她自己手写的时间小节也抽**——
 * `## 14:38–14:41 标题` + 其后的自由行（她手写的提炼稿常这么写，见 parseFlowLines）。
 * 不带时间的小节（`## 规矩`、`## 小事`）仍然按提炼稿跳过。
 *
 * 纯 ESM TypeScript、零依赖，Node 24 类型剥离直接可跑；不用 enum / namespace /
 * 装饰器（Node 剥离不了这类语法）。
 */

import { scrubSensitive } from './sanitize.ts';

/**
 * 一条原始流水：时间（HH:MM:SS）、说话人、正文（已去掉 `#<消息id>` 前缀）、在文件里的行号（1 起）。
 *
 * 2026-10-31（入库缺口修复）新增三个可选字段：归档行末尾可以带一段**机器归属标记**
 * （见 PROV_RE），把「这条话到底属于哪个场子 / 谁说的」从文件名里解放出来。
 * 没有标记 ⇒ 三个字段都是 undefined，行为与改前完全一致（旧 md 照旧按文件名归属）。
 */
export type RawLine = {
  time: string;
  speaker: string;
  text: string;
  line: number;
  /** 来源种类：`qq` / `starpost`（归档链路写进来的机器标记）。 */
  source?: string;
  /** 会话地址：`private:某账号A` / `starpost.group.<uuid>`。缺省 = 用文件名。 */
  chat?: string;
  /** 说话人账号（QQ 号 / 星邮 sender id）——判「是不是我」的唯一依据。 */
  spk?: string;
  /** 说话人当时的显示昵称（只用于展示；同名的人会撞，**绝不能拿来判簇**）。 */
  name?: string;
  /** 文稿转述与实际记录的消息分开，不把标题里提到的人当作原话发言人。 */
  evidenceKind?: 'raw-message' | 'authored-note';
  speakerStatus?: 'known' | 'reported' | 'unknown';
  timeStatus?: 'recorded' | 'section-start';
  author?: string;
  speakerOriginal?: string;
};

/**
 * 流水行正则：`[-*+]? HH:MM:SS **昵称**：正文`。
 * 列表符号可有可无（与 world.ts 的解析口径一致）；昵称 1–24 字；冒号中英都认。
 * 注意真实格式里说话人冒号后还跟着第二个冒号才是消息 id（`**昵称**：：#1700405392 内容`），
 * 所以 `#<id>` 前缀要连同前面的冒号一起剥（见 parseFlowLines）。
 * 不匹配：小节标题（##）、提炼稿（`- **鱼八股**：…` 无时间）、
 * 手写笔记（`- 11:31 他问我…` 只有分没有秒、也没有 `**昵称**：`）。
 */
const FLOW_RE = /^(?:[-*+]\s*)?(?:〔[^〕]{1,20}〕\s*)?(\d{2}:\d{2}:\d{2})\s+\*\*([^*]{1,24})\*\*[：:]\s*(.*)$/;

/** 说话人冒号后的 `：#<消息id> `（或 `：#-<id> `）前缀：qqbot 标记，进长期记忆前去掉。 */
const MSGID_RE = /^[：:]*\s*#-?\d+\s*/;

/**
 * 行尾「机器归属标记」（2026-10-31，入库缺口修复 #1/#2）。
 *
 * 为什么需要它：归档文件名只有一个（`私聊.md`），会话地址被文件名塌缩成了「私聊」——
 * `private:某账号A`（Magical Angel）、`private:某账号B`（可爱小梦鱼）的话全被记成
 * 「私聊」这一个场子，按号查一条都查不到，隐私闸也分不开这几个人。星邮同理（连原文都没落盘）。
 * 归档侧在每行末尾补一段 `⟨src:qq|chat:private:某账号A⟩`，
 * 这里把它剥出来交给 extractEntries 覆盖 `src.chat`（见该函数）。
 *
 * 形式：`⟨k:v|k:v|…⟩`，只认 src / chat / spk 三个键；值里不许出现 `⟩`。
 * **必须在正文之后**（行尾），正文里出现书名号 ⟨⟩ 的概率极低，且只认行尾，误伤面最小。
 */
const PROV_RE = /\s*⟨([^⟨⟩]{1,200})⟩\s*$/;

/** 剥掉行尾机器标记，返回正文 + 解析出的归属信息（没有标记就原样返回）。 */
export function stripProv(raw: string): {
  text: string;
  prov: { source?: string; chat?: string; spk?: string; name?: string };
} {
  const s = String(raw ?? '');
  const m = PROV_RE.exec(s);
  if (!m) return { text: s, prov: {} };
  const prov: { source?: string; chat?: string; spk?: string; name?: string } = {};
  for (const part of m[1].split('|')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!v) continue;
    if (k === 'src') prov.source = v;
    else if (k === 'chat') prov.chat = v;
    else if (k === 'spk') prov.spk = v;
    else if (k === 'nm') prov.name = v;
  }
  return { text: s.slice(0, m.index).replace(/\s+$/, ''), prov };
}

/**
 * 2026-10-30 修复（P0-#1）：她自己手写的「时间小节」标题，形如
 * `## 14:38–14:41 主人的一段话（重点）`。
 * 原因：原来只有 FLOW_RE 一条路，只认 `- HH:MM:SS **昵称**：…` 的机器流水，
 * 所以她手写进 `memory/2026-10-30/私聊.md` 第 48–74 行的那几节（标题 + 自由行）
 * **整段 0 条入库**，检索永远看不到。
 * 口径：`##`~`######` 都认；`HH:MM` 起（秒可省）；结束时间可有可无；
 * 中间破折号 - – — ～ ~ 至 到 都当分隔；标题文字抓到行尾（给 sender 用）。
 * 不匹配：`## 规矩（…）`、`## 小事`、`## 2026-10-30`（没有 `时:分`）。
 */
const SECTION_RE = /^#{2,6}\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(?:[-–—~～至到]+[\s]*(\d{1,2}):(\d{2})(?::\d{2})?)?[\s]*(.*)$/;

/** 任意 markdown 标题：时间小节的作用域到下一个标题为止。 */
const HEADING_RE = /^#{1,6}\s+/;

/** 2026-10-30 修复（P0-#1）：自由行开头的列表/编号前缀（`- `、`* `、`1. `、`（1）`）。 */
const BULLET_RE = /^(?:[-*+][\s]+|\d{1,2}[.、)][\s]*|[（(]\d{1,2}[）)][\s]*)/;

/** 2026-10-30 修复（P0-#1）：纯装饰行（`---`、`***`、`___`），不是命题。 */
const RULE_RE = /^[-*_=\s]{3,}$/;

/**
 * 剥掉消息里的占位/功能方括号块（图片、表情、blob 日志、reply、合并转发等）。
 * 用「反复剥最内层」处理 `[图片：[图片]]` 这种嵌套写法：先剥内层，再剥外层，
 * 直到没有可剥的块为止。
 */
function stripMarkers(s: string): string {
  let prev = '';
  let cur = String(s);
  while (cur !== prev) {
    prev = cur;
    cur = cur.replace(/\[[^[\]\n]*\]/g, '');
  }
  return cur;
}

/** 纯语气/叹词（含 6、常见标点、省略号）：整句都是这些 → 不是命题。 */
const TONE_RE = /^[哈嗯哦啊哎草6？！。，…~～\s]+$/;

/** 纯标点/符号兜底（剥掉表情标记后剩下的还只有符号）。 */
const PUNCT_RE = /^[\p{P}\p{S}\s]+$/u;

/** 日期模式：2026-10-27 / 2026年10月27日 / 10-27 / 10月27。 */
const DATE_RE = /(?:\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?|\d{1,2}[-/月]\d{1,2}日?)/;

/** 省略号（专名被截断的痕迹，如「米哈…」）。 */
const ELLIPSIS_RE = /…|\.{3,}/;

/** 谓词表：出现任一 → 有事实信号。多字词放前面（避免被单字先截走）。 */
const PREDICATE_RE = /(?:已经|正在|上次|明天|昨天|是|有|在|叫|开|换|加|删|给|带|做|买|卖|去|来|能|会|要|别|得|才|就|还|又|也)/;

/**
 * 2026-10-29 修 N5（实测验尸）：真实归档里 84 行有 **52 行被 isFactSentence 丢掉**，
 * 其中大量是**有价值但没谓词的短句** —— 「拿的狗尾巴草」(主人明确说"你记住它吧"的那件事)、
 * 「那我更喜欢了」、「先暂时用第二个声音吧」。
 *
 * 原来只要不含数字/日期/省略号/谓词就一律丢，阈值太狠：**名词短语本身就是信息**。
 * 加一条「实体短语」通道：长度 ≥ 5、���含标点、且含**具象名词/专名特征**的短句放行。
 * 仍然守住的三类必须丢：
 *   · 纯语气句（TONE_RE）
 *   · 纯图片/文件/语音占位（`[图片]`/`[blob …]`/`[文件：…]`/`[语音]`）
 *   · 纯标点/表情
 */
const PLACEHOLDER_RE = /\[(?:图片|动画表情|表情包|blob|文件|语音|视频|音频|CQ)[^\]]*\]/i;

/** 具象名词/专名特征：动植物、物件、人物称谓、作品名等常见收尾字。 */
const ENTITY_RE = /(草|花|树|鱼|猫|狗|鸟|熊|兔|图|歌|剧|番|游戏|模组|装备|武器|角色|皮肤|头像|昵称|名字|声音|表情|颜色|地方|城市|店|饭|菜|茶|酒|糕|糖|饼|钥匙|本子|卡片|手办|标语|梗|段子|术语|规矩|铁律|设定)/;

/** 人称/称谓/人名线索：有人就说明这是"关于谁的事"。 */
const PERSON_RE = /(他|她|主人|某人|谁|群友|宝宝|哥哥|姐姐|妹|哥|弟|叔|姨|佬|师傅|老板|朋友|对方)/;

/** 评价尾巴标记：从第一个命中处截断（标记本身也算尾巴），前面的才是事实本体。 */
const EVAL_MARKERS = ['应该', '最好', '建议', '我觉得', '这说明', '总的来说'];

/**
 * 输入：单条正文（流水行去掉 `#<消息id>` 后的部分）。
 * 输出：是否值得当命题入库。
 *
 * ⚠️ 2026-10-29 重写（桌宠需求二，「入库那把尺子不该量长度」）：
 *   老版判据是「长度 ≥6 且含数字/日期/省略号/谓词」，实测后果：
 *     · 私聊.md 84 行丢 **52 行**
 *     · 「拿的狗尾巴草」6 个字、没数字没谓词 → 直接没了（主人反复问的就是这条）
 *   新判据不再拿长度当主判据，改判**有没有具体对象**（人 / 物 / 动作，任一成立就收）：
 *     · 有人称或人名/称谓（他/她/主人/某人/某某）
 *     · 有具象物件（草/花/图/游戏/装备/声音/站名…）
 *     · 有动作谓词（给/拿/发/看/打/换/修/买/去/来/想/要/能/会/得/才…）
 *   仍然必须丢的只有三类（这三类收了是真垃圾）：
 *     · 纯语气/纯符号（「哈哈哈哈」「~~~」）
 *     · 纯占位（「[图片]」「[blob …]」「[语音]」）
 *     · 剥完比 2 个字还短（「嗯」「啊」）
 *
 * 原则：**宁多收，收错了占点空间；漏了永远查不到。**
 */
export function isFactSentence(text: string, opts?: { lenient?: boolean }): boolean {
  const s = String(text ?? '');
  const core = stripMarkers(s).trim();
  if (core.length <= 2) return false; // 比"嗯""啊"还短，确实没东西
  if (TONE_RE.test(core)) return false; // 纯语气句
  if (PUNCT_RE.test(core)) return false; // 纯标点
  if (PLACEHOLDER_RE.test(core) && core.length <= 8) return false; // 纯占位（图片/语音/文件）
  if (opts?.lenient) return true; // 桌宠对话：硬闸过了就收

  // ① 有具体对象（人 / 物 / 动作，任一成立就收）
  if (ENTITY_RE.test(core)) return true; // 具象名词/专名
  if (PERSON_RE.test(core)) return true; // 人称/称谓/人名线索
  if (PREDICATE_RE.test(core)) return true; // 动作谓词
  // ② 其它强事实信号（数字、日期、省略号）
  if (/\d/.test(core)) return true;
  if (DATE_RE.test(core)) return true;
  if (ELLIPSIS_RE.test(core)) return true;
  // ③ 4 个字以上的中文句子 —— 到了这个长度通常都带点信息，收（宁多收）
  //    但要排掉「叠词式应答」（「可以可以」「对对对」「好好好」）—— 那是答应，不是内容。
  if (core.length >= 4 && /[\p{Script=Han}]/u.test(core) && !isRepeatAck(core)) return true;
  return false;
}

/**
 * 叠词式应答（「可以可以」「对对对」「好好好」「行行行」）—— 是"我在听"，不是"一件事"。
 * 判据：把相邻重复的两字块折叠后长度 ≤2，且原串几乎全是同一个词重复。
 */
function isRepeatAck(core: string): boolean {
  const s = String(core || '');
  if (s.length > 12) return false;
  // 找最小重复单元
  for (let unit = 1; unit <= Math.min(3, Math.floor(s.length / 2)); unit++) {
    const one = s.slice(0, unit);
    const times = Math.floor(s.length / unit);
    if (times >= 2 && one.repeat(times) === s.slice(0, unit * times)) return true;
  }
  return false;
}

/** 关系/互动：@、权限规矩、找/回/问/跟/叫/帮/给 + 我/你。 */
const RE_RELATION = /(@|艾特|权限|规矩|找我|回我|问我|跟我|叫我|找你|问你|帮我|给我)/;

/** 习惯规律：频率词、条件句。 */
const RE_HABIT = /(每次|总是|经常|平时|一直|习惯|从来|以后|如果|一.{0,3}就)/;

/** 喜好：喜欢/讨厌/爱/想/希望/愿意/偏好/觉得。 */
const RE_PREF = /(喜欢|讨厌|爱|想|希望|愿意|偏好|觉得)/;

/** 关于「你」（对话里指助手）的能力/状态/身份。 */
const RE_SELF = /你[^，。！？\n]{0,8}(能|会|可以|在|有|是|没有|不能|不会|不在)/;

/** 当下琐碎：疑问尾或「现在/正在」等即时状态，无长期价值。 */
const RE_FLASH = /(吗|呢|嘛|吧|么|？|\?)$|(现在|正在|好了没|在干嘛)/;

/** 具体事件：时点词或完成体「了」。 */
const RE_EPISODE = /(昨天|今天|明天|上次|刚才|以前|之前|那天|晚上|早上|中午|下午|半夜|凌晨|月|号|了)/;

/**
 * 2026-10-30 修复（P0-#1）：从时间小节的标题文字里取说话人（取不到返回空串，调用方回落「桌宠」）。
 * 规则（按她真实稿子里的写法定的，宁可用泛指也不硬猜人名）：
 *  1) 标题里有 `**昵称**` → 用昵称；
 *  2) 标题里有「主人」→ 主人（真实写法：「主人的一段话（重点）」「主人今天教的（要紧，记牢）」）；
 *  3) 标题里有「群友 / 某人」→ 用它（泛指写法）；
 *  4) 都没有 → ''（调用方用「桌宠」）。
 */
function senderFromHeading(title: string): string {
  const s = String(title || '');
  const bold = /\*\*([^*]{1,24})\*\*/.exec(s);
  if (bold) return bold[1].trim();
  const who = /(主人|群友|某人)/.exec(s);
  if (who) return who[1];
  return '';
}

/**
 * 2026-10-30 修复（P0-#1）：把时间小节里的一行自由行洗成命题正文。
 * 去掉行首引用符 `>`、列表/编号前缀、加粗记号 `**`，两端 trim；空行/纯装饰行返回 ''（丢）。
 * 为什么连 `**` 也去掉：她手写的行经常整句加粗，`**` 只是排版记号，进记忆库只添噪。
 */
function freeLineText(rawLine: string): string {
  let s = String(rawLine ?? '').trim();
  if (!s) return '';
  if (RULE_RE.test(s)) return '';
  s = s.replace(/^>\s*/, '');
  s = s.replace(BULLET_RE, '');
  s = s.replace(/\*\*/g, '').trim();
  if (!s) return '';
  if (RULE_RE.test(s)) return '';
  return s;
}

/**
 * 输入：整份 md 文本。输出：原始流水行数组（按文件顺序）。
 * 只认 `- HH:MM:SS **昵称**：正文` 的行（列表符号可有可无）；## 小节标题、
 * 提炼稿（不以时间开头）全部跳过。正文去掉 `#<消息id>` 前缀后 trim。
 * opts.date / opts.chat 目前不参与解析，仅为与 extractEntries 对齐签名（预留）。
 *
 * 2026-10-30 修复（P0-#1）：除机器流水外，**再认她自己手写的时间小节**：
 *   `## 14:38–14:41 主人的一段话（重点）`
 *   - 他发了十来张我自己的思考过程截图……
 *   - 他的原话：「你可以多想想你自己……」
 * 小节里的每一行自由行产出一条 RawLine，与流水行同形：
 *   time   = 小节起始时间（补成 HH:MM:00，与流水行同宽度）
 *   speaker= 标题里能拿到的名字（见 senderFromHeading），拿不到用「桌宠」
 *   text   = 洗过的正文（见 freeLineText）
 *   line   = **小节标题所在行号**（同一小节的多行共用这个行号，id 去重见 extractEntries）
 * 作用域：到下一个 markdown 标题为止；**遇到机器流水行也立刻结束小节**
 * （流水恢复说明时间线回来了，后面的手写段落不该再挂到旧小节上）。
 * 防重复：机器流水行先走 FLOW_RE 并 `continue`，所以同一行绝不会被抽两次。
 */
export function parseFlowLines(content: string, opts: { date: string; chat: string }): RawLine[] {
  const out: RawLine[] = [];
  const lines = String(content ?? '').split(/\r?\n/);
  // 2026-10-30 修复（P0-#1）：当前所处的时间小节；null = 不在小节里。
  let section: { time: string; speaker: string; line: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // ① 时间小节标题：进入/切换小节（标题行本身不产出条目）
    const sm = SECTION_RE.exec(trimmed);
    if (sm) {
      section = {
        time: `${sm[1].padStart(2, '0')}:${sm[2]}:00`,
        speaker: senderFromHeading(sm[5] ?? '') || '桌宠',
        line: i + 1,
      };
      continue;
    }

    // ② 其它标题：小节作用域结束（后面通常是提炼稿/别的话题，一律不抽）
    if (HEADING_RE.test(trimmed)) {
      section = null;
      continue;
    }

    // ③ 机器流水行：行为与 2026-10-30 之前完全一致（FLOW_RE 一个字都没动）
    const m = FLOW_RE.exec(rawLine);
    if (m) {
      const time = m[1];
      const speakerOriginal = m[2];
      const speaker = speakerOriginal.trim() || '未知说话人';
      // 2026-10-31（入库缺口修复）：先剥行尾机器归属标记，再去 `：#<消息id>`（qqbot 标记）。
      // 顺序不能反：标记在正文末尾、消息 id 在开头，各自独立，但先剥标记才能保证正文干净。
      const prov = stripProv(m[3]);
      const text = prov.text.replace(MSGID_RE, '').trim();
      out.push({ time, speaker, text, line: i + 1, ...prov.prov, evidenceKind: 'raw-message',
        speakerStatus: speakerOriginal.trim() ? 'known' : 'unknown', timeStatus: 'recorded',
        ...(!speakerOriginal.trim() ? { speakerOriginal } : {}) });
      section = null; // 2026-10-30 修复（P0-#1）：流水恢复 → 结束上面的手写小节
      continue;
    }

    // ④ 时间小节里的自由行：一行一条
    if (!section) continue;
    const text = freeLineText(rawLine);
    if (!text) continue;
    out.push({ time: section.time, speaker: section.speaker, text, line: section.line,
      evidenceKind: 'authored-note', speakerStatus: 'reported', timeStatus: 'section-start', author: 'Coo' });
  }
  return out;
}

/**
 * 输入：单条正文（流水行去掉 `#<消息id>` 后的部分）。
 * 输出：是否值得当命题入库。
 * 为什么这样算：
 *  1) 长度 < 6 没有信息量，直接丢（长度按剥掉表情/图片标记后的核心文本算）；
 *  2) 剥掉 [表情]/[图片]/[blob log] 等占位块（含嵌套如 `[图片：[图片]]`）后，
 *     剩下若是纯语气（哈/嗯/6/标点）或纯符号 → 丢；
 *  3) 剩下的要命中至少一条「事实信号」才算命题：
 *     含数字 / 含日期模式 / 含省略号（专名截断）/ 命中谓词表
 *     （是/有/在/叫/开/换/加/删/给/带/做/买/卖/去/来/能/会/要/别/已经/正在/上次/明天/昨天）。
 *     数字等检查都看剥掉占位块之后的核心，否则 blob log 的文件名会被误当「含数字」。
 *  4) lenient 模式（2026-10-28 加，只给桌宠对话用）：主人当面对她说的话本身就是记忆，
 *     不再要求命中「事实信号」，只保留长度/纯语气/纯标点三条硬闸。
 *     为什么放宽：10 条真实桌宠语句里 7 条被谓词表挡掉——
 *     「我闺女今年上小学三年级了」「怎么又不理我？」「你看不见三班那个号。」
 *     谓词表只收了「是/有/在/叫…」这类单字谓词，口语陈述句的动词（上/念/管/攒）根本不在里面。
 */
/**
 * 输入：命题正文。输出：去掉评价尾巴后的正文。
 * 为什么这样算：评价尾巴（「应该…」「我觉得…」「这说明…」）是主观话，不该当事实存。
 * 两条规则：
 *  1) 整条以评价标记开头 → 整条都是评价，返回空串（「我觉得今天不用上早八」→ ''）；
 *  2) 标记出现在中间/结尾 → 从标记处截断（「你应该多学学」→「你应该」；「明天记得带伞，我觉得」→「明天记得带伞」）。
 */
export function stripEvaluation(text: string): string {
  const s = String(text ?? '');
  for (const m of EVAL_MARKERS) {
    if (s.startsWith(m)) return '';
  }
  let cut = -1;
  for (const m of EVAL_MARKERS) {
    const i = s.indexOf(m);
    if (i !== -1 && (cut === -1 || i < cut)) cut = i;
  }
  return cut === -1 ? s : s.slice(0, cut).replace(/[，。、；：！？,;:!?\s]+$/, '').trim();
}

/**
 * 输入：命题正文（已去评价尾巴）。输出：region 标签。
 * 规则（自上而下，先命中先得；写死的启发式，注释里就是判定依据）：
 *  relation    关系/互动：@/艾特/权限/规矩，找/回/问/跟/叫/帮/给 + 我/你
 *  habit       习惯规律：每次/总是/经常/平时/一直/习惯/从来/以后/如果/一…就
 *  preference  喜好：喜欢/讨厌/爱/想/希望/愿意/偏好/觉得
 *  flash       当下琐碎：疑问尾（吗/呢/嘛/吧/么/？）或 现在/正在/好了没——即时信息。
 *              排在 self 之前：带疑问尾的「你现在…？」问的是当下状态，不是自我描述
 *              （否则「你现在表情包OK了吗」会被 RE_SELF 的「在」误抓成 self）。
 *  self        关于「你」（对话里指助手）的能力/状态/身份：你 + 能/会/可以/在/有/是/没有/不能/不会/不在
 *  episode     具体事件：时点词（昨天/今天/刚才/…月…日/…号/晚上…）或完成体「了」
 *  fact        兜底：客观陈述/知识/信息
 */
/**
 * 我自己的账号（判「是不是我说的」的唯一依据，2026-10-31 晚改）。
 *
 * 为什么不用昵称：群里同一昵称至少三方撞名（不同人跑同款 bot）——
 * 共 276 条，其中一条正文写着 `C:\Users\Lneovo\.dsh\media\onebot`（本机是 Administrator），
 * 说明那是**别人在同一群里跑的同款 bot**；游戏里也有同名参赛 bot。
 * 昵称只能用来显示，**判定必须看来源 + 账号**。
 */
import { isSelfAccount as _isSelfAccountById, isSelfName as _isSelfNameById } from '../identity.ts';

/** 账号表来自 `identity.ts`（配置 `worlds.fishtools.identity`） */

/**
 * 这条记录是不是「我」说的（按来源 + 账号）。
 * 没有账号 ⇒ 一律 false（宁可不进「自我」，也不把别人的话认成自己的）。
 */
export function isSelfSender(source?: string, spk?: string): boolean {
  return _isSelfAccountById(source, spk);
}

/** @deprecated 昵称不能用来判簇（同群会重名），只保留给展示/兼容用。判簇请用 isSelfSender。 */
/** 自称白名单来自配置（`identity.selfNames`），不再写死 */
/**
 * 这句话是不是我自己说的。**「自我」区域必须先过这一关**：
 * 以前只按句式判（第一人称 / 带「你」的对话句），结果主人和群友说的
 * 「德克萨斯你这是要清场啊」全被塞进「自我」——133 条里只有 4 条真是我的话。
 * 「自我」是拿来认「我是谁」的，混进别人的话就认岔了。
 */
export function isSelfVoice(speaker?: string): boolean {
  const s = String(speaker ?? '').trim();
  if (!s) return false;
  // 2026-11-02 主人要求：改精确匹配。原 `s.includes(v)` 会把「某某的粉丝」这类昵称也算成她本人。
  // 另注：本函数当前**没有任何调用点**（判簇走 isSelfSender 的「来源+账号」），保留只为兼容。
  return _isSelfNameById(s);
}

export function guessRegion(text: string, speaker?: string, selfSender?: boolean): string {
  const s = String(text ?? '');
  if (RE_RELATION.test(s)) return 'relation';
  if (RE_HABIT.test(s)) return 'habit';
  if (RE_PREF.test(s)) return 'preference';
  if (RE_FLASH.test(s)) return 'flash';
  // 「自我」= 我自己的话。句式像自我陈述但说话人不是我 → 那是别人的话（见闻/经历），直接进 episode，
  // 不再往下落到 fact（2026-10-31 桌宠反馈：主人说的「你好像都不怎么在群里发言」被塞进了自我）。
  if (RE_SELF.test(s)) return selfSender ? 'self' : 'episode';
  if (RE_EPISODE.test(s)) return 'episode';
  return 'fact';
}

/** 命题条目：字段含义见注释；id 稳定（日期+会话+行号），同一天同一文件重跑结果一致。 */
interface MemoryEntry {
  id: string;
  text: string;
  t: string;
  region: string;
  tags: string[];
  src: {
    file: string;
    line: number;
    speaker: string;
    chat: string;
    source?: string;
    ref?: string;
    /** 说话人账号（QQ 号 / 星邮 sender id）：判「是不是我」的唯一依据 */
    senderId?: string;
    /** 说话人当时的昵称：只用于展示 */
    senderName?: string;
    evidenceKind?: 'raw-message' | 'authored-note' | 'derived-summary';
    speakerStatus?: 'known' | 'reported' | 'unknown';
    timeStatus?: 'recorded' | 'section-start' | 'document-date';
    author?: string;
    speakerOriginal?: string;
    originalText?: string;
    originalTextRedacted?: boolean;
  };
  level: number; // 记忆层级：1 = 普通流水事实
  weight: number; // 初始权重 1
  valence: number; // 情绪价 -1..1，默认 0（中性，可后续由情感分析覆盖）
  hits: number; // 命中次数：新条目 0
  lastHitAt: string; // 最近命中时间：从未命中为空串
  invalid: boolean; // 恒 false（能进数组就是有效命题；无效行在入组前已被过滤）
  vec: number[]; // 向量占位：本项目无嵌入能力，空数组
  ownerId?: string; // 预留：opts.ownerId 传了就带上
}

/** 会话名 → id 用的 slug：保留字母/数字/下划线/连字符（含中文），其余换下划线，截 24 字。 */
function slugify(s: string): string {
  const slug = s
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  return slug || 'chat';
}

/**
 * 输入：整份 md 文本 + 上下文（日期 YYYY-MM-DD、会话名、文件路径、可选主人 QQ）。
 * 输出：命题 entries 数组——每条对应一条「原始流水」里值得记的正文，流水线：
 *   parseFlowLines → stripEvaluation → isFactSentence（不过滤的丢）→ guessRegion → 组装。
 * 没有 file:line 的一律丢弃（file 为空串就整个不抽）；text 已用 stripEvaluation 处理过，
 * `#<消息id>` 前缀在 parseFlowLines 里已去掉。id = e_<YYYYMMDD>_<chatSlug>_<行号补零4位>，
 * 同一行号出现第二条起追加 `s2/s3…`（2026-10-30 修复（P0-#1）：时间小节的多行共用小节行号）。
 * 2026-10-31（入库缺口修复 #1）：`src.chat` 优先用行尾机器标记里的真实会话地址
 * （`private:<QQ号>` / `starpost.group.<uuid>`），没有标记才回落 `opts.chat`（文件名）；
 * id 里的 chatSlug **仍然取 `opts.chat`**，保证补归属不会把历史 id 整体改号。
 */
export function extractEntries(
  content: string,
  opts: { date: string; chat: string; file: string; ownerId?: string; lenient?: boolean },
): object[] {
  const file = String(opts?.file ?? '').trim();
  const date = String(opts?.date ?? '').trim();
  const chat = String(opts?.chat ?? '').trim();
  const ownerId = String(opts?.ownerId ?? '').trim();
  // 桌宠对话默认走 lenient（主人当面说的话本身就是记忆），调用方也可显式指定。
  const lenient = opts?.lenient ?? chat === '桌宠';
  const dateCompact = (date.replace(/\D/g, '') || '00000000').padStart(8, '0');
  const chatSlug = slugify(chat);
  // 明确的派生文档即使含流水排版，也不能靠外观变成独立对话证据。
  const filename = file.replace(/\\/g, '/').split('/').pop() || '';
  const derivedDocument = /交接|handoff|session[_-]?state|摘要|日结|summary|索引/i.test(filename)
    || /^skill(?:\.|$)/i.test(filename) || /(?:^|\/)skills\//i.test(file.replace(/\\/g, '/'));

  const out: MemoryEntry[] = [];
  // 2026-10-30 修复（P0-#1）：时间小节里的一行条目的 src.line 都是小节标题行号（会重复），
  // 而 id 原来只由「日期+会话+行号」拼成 → 同一小节的多条会撞成同一个 id，
  // 而 appendEntries 里「同 id 直接跳过」（store.ts:171）→ 整个小节只剩第一条能入库。
  // 所以同一行号第二次起给 id 加 `s2/s3…` 后缀；流水行一行一个行号，行为完全不变。
  const lineSeen = new Map<number, number>();
  for (const raw of parseFlowLines(content, { date, chat })) {
    if (!file || raw.line < 1) continue; // 没有 file:line 的一律丢弃
    const text = stripEvaluation(raw.text);
    if (!isFactSentence(text, { lenient })) continue; // 语气句/无事实信号的行被丢（桌宠放宽）
    const nth = (lineSeen.get(raw.line) ?? 0) + 1;
    lineSeen.set(raw.line, nth);
    const idTail = String(raw.line).padStart(4, '0') + (nth === 1 ? '' : `s${nth}`);
    /**
     * 2026-10-31（入库缺口修复 #1）：**会话归属以行尾机器标记为准，没有标记才回落文件名。**
     * 为什么必须这么做：`私聊.md` 是所有私聊共用的一个文件，文件名派生的 chat 只能是「私聊」——
     * 于是几个不同的私聊被并成一场，
     * 按号查 0 条，隐私闸也分不开（红线「私聊的话不能串到群里」靠的正是这个字段）。
     * 群聊仍然用群名（老行为，gate 有别名表能把群名归一成群号），不动 —— 免得动到现有召回口径。
     * id 仍然用**文件名派生的 chatSlug**：id 是幂等主键，不能因为补了归属就整体改号。
     */
    const lineChat = String(raw.chat ?? '').trim() || chat;
    const original = scrubSensitive(raw.text);
    const entry: MemoryEntry = {
      id: `e_${dateCompact}_${chatSlug}_${idTail}`,
      text,
      t: date ? `${date}T${raw.time}` : raw.time,
      region: guessRegion(text, raw.speaker, isSelfSender(raw.source, raw.spk)),
      tags: [...new Set([chat, lineChat, raw.speaker].filter(Boolean))],
      src: {
        file,
        line: raw.line,
        speaker: raw.speaker,
        chat: lineChat,
        evidenceKind: derivedDocument ? 'derived-summary' : raw.evidenceKind,
        speakerStatus: derivedDocument ? 'reported' : raw.speakerStatus,
        timeStatus: derivedDocument ? 'document-date' : raw.timeStatus,
        originalText: original.text,
        ...(original.hits ? { originalTextRedacted: true } : {}),
        ...(derivedDocument || raw.author ? { author: raw.author || 'Coo' } : {}),
        ...(raw.speakerOriginal !== undefined ? { speakerOriginal: raw.speakerOriginal } : {}),
        // 来源种类（qq / starpost）+ 说话人账号：星邮那边 sender 是 10xxx 的站内号，不是 QQ 号，
        // 单独留在 ref 里，避免跟 QQ 号混淆（红线：别人的话不能记成主人的）。
        ...(raw.source ? { source: raw.source } : {}),
        ...(raw.spk ? { ref: `${raw.source ? `${raw.source}:` : ''}${raw.spk}` } : {}),
        // 账号与当时的昵称分开存：账号判人、昵称只显示（同名撞车时靠账号区分）
        ...(raw.spk ? { senderId: raw.spk } : {}),
        ...(raw.name || raw.speaker ? { senderName: raw.name || raw.speaker } : {}),
      },
      level: 1,
      weight: 1,
      // 情绪价（2026-10-29）：**不再每句打分**。
      // 第一版试过逐句 valence，但"一句话的情绪"和"她现在什么心情"不是一回事，
      // 而且人味那边已有成熟的**心情状态机**（主人提醒后改成照它的结构，见 memory/emotion.ts）。
      // 这里保留字段恒 0，情绪由 emotion.ts 的状态机维护，不写进每条记忆。
      valence: 0,
      hits: 0,
      lastHitAt: '',
      invalid: false,
      vec: [],
    };
    if (ownerId) entry.ownerId = ownerId;
    out.push(entry);
  }
  return out;
}
