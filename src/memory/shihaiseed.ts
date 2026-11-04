/**
 * shihaiseed.ts —— 批量回填识海点的「草稿」（2026-10-30 深夜，Lead）
 *
 * 桌宠原话：「现在只有 12 个点，我一天经历的事远多于这个数。能不能从旧鱼脑里挑出
 *   「明显带情绪/带判断」的条目，批量生成识海点草稿给我过一遍，而不是全靠我一条条主动写。」
 *
 * 设计原则（重要，别越界）：
 *   · **只给她脚手架，不替她写内心**。text / gist / aliases / mood建议 由我们准备，
 *     `feeling` 和 `thought` **一律留空** —— 那是她的东西，我们编就等于替她感受。
 *     （PARTNER.md 里她说过：模板替我写「她有点烦」我受不了。）
 *   · 草稿**不直接写识海**（我们 import 不了识海，也不该绕开她的确认）。
 *     我们出草稿 → 她看过 → 她自己调 `fish_note(action="remember")`。
 *   · 只从**亲历 + 有情绪**的条目里挑，别把别人的话、流水账塞进去。
 *
 * 纯函数 + 只读，零模型调用。
 */

import type { Entry } from './store.ts';
import type { ProvKind } from './provenance.ts';
import { fpOfEntry } from './fingerprint.ts';

export type SeedDraft = {
  /** 草稿 id（稳定，用于去重/回填进度） */
  key: string;
  /** 来源鱼脑条目 */
  entryId: string;
  /** 时间 */
  ts: string;
  /** 场子 */
  chat: string;
  /** 建议正文（原话摘录，最多 220 字） */
  text: string;
  /** 建议摘要（≤36 字，一行能读完） */
  gist: string;
  /** 建议情绪（只给建议，她可改） */
  moodHint: string;
  /** 建议别名（3~5 个，她只挑不写） */
  aliasHints: string[];
  /** 为什么挑它（给她一个判断依据） */
  why: string;
  /** 打分（内部排序用，不给她看） */
  score: number;
};

/** 判断词/情绪词的粗筛（不含贬义判断，避免代替她评价别人） */
const EMOTION_WORDS = [
  '难受', '生气', '气死', '委屈', '开心', '高兴', '喜欢', '怕', '担心', '慌',
  '舒服', '踏实', '慌', '后悔', '丢脸', '烫脸', '松了口气', '不忍', '心疼',
];
const JUDGE_WORDS = [
  '不该', '应该', '以后', '下次', '记住', '教训', '原则', '底线', '不再',
  '不能', '不许', '宁可', '宁愿', '看清', '想通', '明白',
];

/**
 * 两条正文是否共享一段连续 ≥n 字的原文。
 * 同一件事被抽成多条 entry 时措辞会变，但总有几句是原样重复的（实测「拿我的样子画这种东西」两处都有）。
 */
function sharesLongRun(a: string, b: string, n = 8): boolean {
  const norm = (t: string) => String(t ?? '').replace(/[\s，。！？、；：,.!?;:「」『』"“”'']/g, '');
  const A = norm(a);
  const B = norm(b);
  if (A.length < n || B.length < n) return false;
  for (let i = 0; i + n <= A.length; i++) {
    if (B.includes(A.slice(i, i + n))) return true;
  }
  return false;
}

/** 3-gram Jaccard（去空白标点后），用来判"两条说的是不是同一件事" */
function jaccard3(a: string, b: string): number {
  const norm = (t: string) => String(t ?? '').replace(/[\s，。！？、；：,.!?;:「」『』"“”'']/g, '');
  const grams = (t: string): Set<string> => {
    const n = norm(t);
    const out = new Set<string>();
    for (let i = 0; i + 3 <= n.length; i++) out.add(n.slice(i, i + 3));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

function clampText(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  // 优先在句号/问号/感叹号处断
  const head = t.slice(0, n);
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('？'), head.lastIndexOf('！'), head.lastIndexOf('，'));
  return cut > n * 0.6 ? head.slice(0, cut + 1) : head;
}

/** 一句话摘要：取第一句，最多 36 字（与识海 gistOf 口径一致） */
export function gistOf(text: string, max = 36): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const m = /^(.{2,}?[。！？!?])/.exec(t);
  const first = m ? m[1] : t;
  return first.length <= max ? first : clampText(first, max);
}

/**
 * 从正文里抽「别人以后可能怎么问」的候选别名。
 * 来源：①引号里的短词 ②数字/局号 ③4~8 字的名词短语（去掉虚词开头）
 */
export function aliasCandidates(text: string, tags: string[] = [], max = 5): string[] {
  const out: string[] = [];
  /** 场子名/泛词不当别名（「桌宠」「QQ」「群里」这类以后没法用来问） */
  const BORING = ['桌宠', '主人', '群里', '私聊', '星邮', '群里说', '记忆', '鱼脑', '识海'];
  const push = (w: string) => {
    const t = String(w ?? '').trim().replace(/^[的地得了着过和跟与及，。、]/, '');
    if (t.length < 2 || t.length > 12) return;
    if (out.includes(t)) return;
    if (/^[\d\s]+$/.test(t)) return;
    if (BORING.includes(t)) return;
    // 断句碎片：以虚词结尾的多半是切歪的（「最后一张是把我的」）
    if (/[的着过和跟与及是把我你他她它]$/.test(t)) return;
    // 以代词开头的多半是句子片段（「我当场划线」「你也说过」），不是"别人会怎么问"的名字
    if (/^[我你他她它咱]/.test(t)) return;
    out.push(t);
  };
  const s = String(text ?? '');

  // ① 引号/书名号里的短词（她写东西爱用「」强调）
  for (const m of s.matchAll(/[「『"“]([^「」『』"”]{2,12})[」』"”]/g)) push(m[1]);

  // ② 局号/编号（形如 adc29675、10315、fe50dd39）
  for (const m of s.matchAll(/\b([a-z]{0,3}[0-9a-f]{5,10})\b/gi)) push(m[1]);
  for (const m of s.matchAll(/(?:局号|编号|房间|gameId)\s*[:：]?\s*([A-Za-z0-9-]{4,20})/g)) push(m[1]);

  // ③ tag 里的场子/人名（已经是我们筛过的专有名词）
  for (const t of tags) push(String(t));

  // ④ 关键名词短语：连续汉字 4~8 字，跳过虚词开头
  for (const m of s.matchAll(/[\u4e00-\u9fff]{4,8}/g)) {
    const w = m[0];
    if (/^[的地得了着过和跟与及就是在把被从对向为以把什怎吗呢吧啊]/.test(w)) continue;
    if (EMOTION_WORDS.some((e) => w.includes(e))) continue; // 情绪词不当别名
    push(w);
    if (out.length >= max * 2) break;
  }
  return out.slice(0, max);
}

/**
 * 从情绪值推一个「建议 mood」。
 *
 * ⚠️ 2026-10-30 深夜修正（实测踩到）：原来只要 valence ≤ -0.2 就给「委屈/难过」，
 * 结果**技术笔记被标成"难过"**（emotion2 对工作类文本会算成弱负面）。
 * 她要是照着填，就是被我们带偏 —— 宁可这条不如实，也不能瞎猜她的心情。
 *
 * 新口径：**只有正文里真的出现情绪词**才给建议（那时 mood 是从她自己的话来的，不是我猜的）；
 * 纯 valence 不单独决定 mood。
 */
export function moodHintOf(valence: number, text = ''): string {
  const t = String(text ?? '');
  const hit = EMOTION_WORDS.find((w) => t.includes(w));
  if (!hit) return ''; // 正文没有情绪词 → 不给建议（让她自己填）
  const neg = /难受|生气|气死|委屈|怕|担心|慌|后悔|丢脸|心疼|不忍/.test(hit);
  const pos = /开心|高兴|喜欢|舒服|踏实|松了口气/.test(hit);
  if (neg) return valence <= -0.5 ? '难过' : '委屈';
  if (pos) return valence >= 0.4 ? '开心' : '安心';
  return '';
}

export type SeedOpts = {
  /** 情绪表：entryId → {valence, arousal} */
  emotions?: Map<string, { valence: number; arousal: number }>;
  /** 证据分层表：entryId → kind */
  prov?: Map<string, ProvKind>;
  /** 已经在识海里挂过的 entryId（避免重复挖） */
  alreadyLinked?: Set<string>;
  /** 已经在识海里挂过的内容指纹（同文不同 id 也要挡住） */
  alreadyFps?: Set<string>;
  /** 最多几条（默认 8） */
  limit?: number;
  /** 最低分（默认 0.5） */
  minScore?: number;
};

/**
 * 从鱼脑条目里挖「值得记进识海」的候选，生成草稿。
 *
 * 打分（越像"该记住的事"越高）：
 *   情绪强度 ×2.0 + 判断词 ×1.2 + 正文长度（30~200 字最佳）+ 亲历加分
 *   —— 转述/知识类**降权**（那是别人的话，不该当她的经历）
 */
export function seedDrafts(entries: Entry[], opts: SeedOpts = {}): SeedDraft[] {
  const limit = Math.max(1, Math.min(50, Number(opts.limit ?? 8)));
  const minScore = Number(opts.minScore ?? 0.5);
  const emo = opts.emotions ?? new Map();
  const prov = opts.prov ?? new Map();
  const linked = opts.alreadyLinked ?? new Set();
  const linkedFps = opts.alreadyFps ?? new Set();
  const seenFp = new Set<string>(); // 本批内部去重（同一件事可能有多条 entry）
  const seenTexts: string[] = []; // 已收草稿的正文，做 3-gram 模糊去重
  const out: SeedDraft[] = [];

  for (const e of entries) {
    if (!e || !e.id) continue;
    if (e.invalid || e.hidden) continue;
    const id = String(e.id);
    if (linked.has(id)) continue;
    const text = String(e.text ?? '').trim();
    if (text.length < 24) continue; // 太短的多半是应答，不是经历

    // 内容指纹去重：同一条消息被抽成多条 entry 时只留一条；
    // 已挂过识海的内容（无论 id 变没变）也不再挖。
    let fp = '';
    try {
      fp = String(fpOfEntry(e)?.fp ?? '');
    } catch {
      fp = '';
    }
    if (fp) {
      if (linkedFps.has(fp)) continue;
      if (seenFp.has(fp)) continue;
    }
    // 模糊去重：同一件事被抽成多条 entry 时正文会略有差异（指纹不同、前缀也不同），
    // 用 3-gram Jaccard 判"说的是不是同一件事"。
    // ⚠️ 2026-10-31 修性能：原来是 `seenTexts.some(...)` 全量两两比对 → O(n²)，
    //    实测 750 条可用条目要 2.6~3.1 秒（audit 查出）。改成**只跟最近 60 条比**：
    //    同一件事的重复条目在排序后基本相邻，没必要跟全部历史比。
    const recent = seenTexts.length > 60 ? seenTexts.slice(-60) : seenTexts;
    if (recent.some((t) => sharesLongRun(t, text, 8) || jaccard3(t, text) >= 0.6)) continue;
    seenTexts.push(text);
    if (fp) seenFp.add(fp);

    // 证据等级：转述/知识不当她的经历
    const kind = prov.get(id);
    if (kind === 'laili' || kind === 'zhishi') continue;

    const ev = emo.get(id);
    const valenceAbs = ev ? Math.abs(Number(ev.valence) || 0) : 0;
    const hasEmoWord = EMOTION_WORDS.some((w) => text.includes(w));
    const judgeHits = JUDGE_WORDS.filter((w) => text.includes(w)).length;

    // 没情绪也没判断 → 那是流水账，不进草稿
    if (valenceAbs < 0.15 && !hasEmoWord && judgeHits === 0) continue;

    let score = 0;
    score += valenceAbs * 2.0;
    score += Math.min(2, judgeHits) * 0.6;
    if (hasEmoWord) score += 0.5;
    if (kind === 'qinli') score += 0.4;
    const len = text.length;
    if (len >= 30 && len <= 220) score += 0.5;
    else if (len > 220) score += 0.2;

    if (score < minScore) continue;

    const whyBits: string[] = [];
    // 情绪理由只在「正文真有情绪词」或「情绪很强」时报 ——
    // 否则技术笔记会被写成"情绪偏负(-0.50)"，那是 emotion2 的误判，拿来当理由会误导她。
    if (hasEmoWord || valenceAbs >= 0.6) {
      whyBits.push(`情绪${Number(ev?.valence ?? 0) < 0 ? '偏负' : '偏正'}(${Number(ev?.valence ?? 0).toFixed(2)})`);
    }
    if (hasEmoWord) whyBits.push('正文里有情绪词');
    if (judgeHits) whyBits.push(`有${judgeHits}处判断/教训`);
    if (kind === 'qinli') whyBits.push('亲历');

    out.push({
      // 2026-10-31 修（Phase 2 bug5）：原来 `id.slice(-12)` 把 id 截残了，draft 的「来源」显示成 `261030_私聊_0058`。用完整 id。
      key: `seed_${id}`,
      entryId: id,
      ts: String(e.t ?? ''),
      chat: String((e.src as { chat?: string } | undefined)?.chat ?? ''),
      text: clampText(text, 220),
      gist: gistOf(text, 36),
      moodHint: moodHintOf(Number(ev?.valence ?? 0), text),
      aliasHints: aliasCandidates(text, (e.tags as string[]) ?? [], 5),
      why: whyBits.join(' · ') || '有内容',
      score: Number(score.toFixed(3)),
    });
  }

  out.sort((a, b) => b.score - a.score || (a.ts < b.ts ? 1 : -1));
  return out.slice(0, limit);
}

/** 渲染成给她看的一段（她照着就能调 fish_note(action="remember")） */
export function renderDrafts(drafts: SeedDraft[]): string {
  if (!drafts.length) return '暂时没有值得回填的条目 —— 也可能都已经挂过了。';
  const NL = String.fromCharCode(10);
  const lines: string[] = [`给你 ${drafts.length} 条草稿（感受和想法留空，那部分得你自己填）：`];
  drafts.forEach((d, i) => {
    lines.push('');
    lines.push(`${i + 1}) ${d.gist}`);
    lines.push(`   正文｜${d.text}`);
    if (d.aliasHints.length) lines.push(`   别名候选｜${d.aliasHints.join(' / ')}`);
    if (d.moodHint) lines.push(`   情绪建议｜${d.moodHint}（可以改）`);
    lines.push(`   挑了它因为｜${d.why}`);
    // 2026-10-31 修（桌宠实测第 7 条）：原来 slice(-14) 把 id 切残（261030_私聊_0058 指不回原条目），给完整的
    lines.push(`   来源｜${d.entryId}`);
  });
  lines.push('');
  lines.push('要哪条就调 fish_note(action="remember")（kind=qinli，text 用上面的正文，aliases 从候选里挑，');
  lines.push('然后补上你当时的感受和想法——那两样我不能替你写）。');
  return lines.join(NL);
}
