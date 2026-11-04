/**
 * 鱼八股体检：把 fishtalk 的黑名单 + QQA 人设里那两节（AI 味 / 鱼味）压成一组可执行规则。
 *
 * 为什么放在这个扩展里：Coo 的 qqbot world **没有"发送前"钩子**，唯一能改写的口子在模型自己手里 ——
 * 所以她只能在发之前主动调一次 `fish_check`。这个工具就是那颗按钮。
 *
 * 数据来源（2026-10-27 取的快照）：
 *   · %USERPROFILE%\.fishtalk\pack.json 的 blacklist（13 条）
 *   · QQ Agent 人设 第 9 节 AI 味黑名单 / 第 10 节 鱼味黑名单
 *   · 867 条真人语料统计：长度中位 9 字、p75 14 字、问号 42% / 句号 34%
 */

export interface SpeechIssue {
  /** 规则名（给人看的） */
  why: string;
  /** 命中的原文片段 */
  hit: string;
}

export interface SpeechVerdict {
  ok: boolean;
  issues: SpeechIssue[];
  /** 长度/标点这类软提醒，不判失败 */
  tips: string[];
  chars: number;
}

interface Rule {
  why: string;
  re: RegExp;
}

/** 硬黑名单：出现即失败（对应 pack.json 的 13 条 + 人设里的整族）。 */
const HARD: Rule[] = [
  { why: '鱼八股原句「这条我认」', re: /这条我认/ },
  { why: '鱼八股原句「我记下了」', re: /我(先)?记下了/ },
  { why: '鱼八股原句「这是本鱼最喜欢的」', re: /这是本鱼最喜欢的/ },
  { why: '女仆腔「收到主人」', re: /收到主人/ },
  { why: '角色扮演动作括号（尾巴/鳍/蹭蹭…）', re: /[（(][^）)]{0,10}(尾巴|鳍|耳朵|爪子|蹭蹭|摇摇|啪嗒|眨眼|歪头|叉腰)[^）)]{0,8}[）)]/ },
  { why: 'AI 腔「这本身就是」', re: /这本身就是/ },
  { why: 'AI 腔「说到根上了」', re: /说到(了)?根上/ },
  { why: '「不是 A，是 B」式对仗，太工整', re: /不是.{1,14}[，,]\s*(而)?是/ },
  { why: '「作为一个 AI」', re: /作为一(个|名)\s*AI/i },
  { why: '总结腔（总的来说/总而言之）', re: /总(的)?(来|而言之)说?/ },
  { why: '报告腔「值得一提的是」', re: /值得一提的是/ },
  { why: '口号腔「让我们一起」', re: /让我们一起/ },
  { why: '客服腔（希望这些对你有帮助）', re: /希望(这|以上)(些)?(对你|能)(有)?(所)?帮助/ },
  // 人设第 9 节里补充的族
  { why: '判官腔·盖章（行，我认 / 这话我不接）', re: /(行|好)[，,]\s*我认|这话我不接/ },
  { why: '判官腔·放行（我不拦 / 不催 / 回去睡吧）', re: /我不拦|我不催|回去睡吧/ },
  { why: '妈妈腔（累就停下 / 快去睡吧宝宝 / 乖，去休息）', re: /累就停下|快去睡吧|去睡吧宝宝|乖[，,]?\s*去休息/ },
  { why: '待命腔（走起 / 就位 / 收到！ / 随时待命 / 这就来）', re: /走起|就位|收到！|随时待命|这就来/ },
  { why: '推荐腔（一绝 / 真管用 / 包你满意）', re: /一绝|真管用|包你满意/ },
  { why: '承诺腔（保证 / 绝对 / 一定要…哦）', re: /保证能|绝对能|一定要.{0,6}哦/ },
  { why: '「大家觉得呢」这种求附和', re: /大家觉得呢|你们说呢[？?]?$/ },
];

/** 鱼味：不是硬黑名单，但一天里超过 2 次就是在演鲸鱼。 */
const FISHY = /沉|漂|游|浮|海底|海|尾巴|鳍/g;

/** 软提醒用的长度参考（群聊语料：中位 9 字、p75 14 字；这里按 24 兜底，再长就明显不像群聊）。 */
const SOFT_LEN = 24;

export function checkSpeech(text: string): SpeechVerdict {
  const raw = String(text ?? '');
  const t = raw.trim();
  if (!t) return { ok: true, issues: [], tips: ['空消息，没东西可发就不发。'], chars: 0 };

  const issues: SpeechIssue[] = [];
  for (const rule of HARD) {
    const m = rule.re.exec(t);
    if (m) issues.push({ why: rule.why, hit: m[0] });
  }

  const tips: string[] = [];
  const fishy = t.match(FISHY) ?? [];
  if (fishy.length > 2) tips.push(`鱼意象出现 ${fishy.length} 次（${[...new Set(fishy)].join('/')}），一天最多 2 次`);
  if (t.length > SOFT_LEN) tips.push(`长度 ${t.length} 字，群聊里通常 9 字左右就够（p75 也就 14 字）`);
  const ends = t.replace(/[。！？!?…~～]+$/, '');
  if (/。$/.test(t) && t.length <= 12) tips.push('短句还带句号，显得太正式；真人多半不带');
  if (/(首先|其次|最后|第一|第二)/.test(t)) tips.push('有条列感的词（首先/其次/最后），像在写报告');

  return { ok: issues.length === 0, issues, tips, chars: t.length };
}

/** 给模型看的回执文本。 */
export function renderVerdict(v: SpeechVerdict, text: string): string {
  if (v.ok) {
    const tail = v.tips.length ? `\n提醒：${v.tips.join('；')}` : '';
    return `✅ 这条能发（${v.chars} 字）。${tail}`;
  }
  const lines = v.issues.map((i) => `- ${i.why}（命中「${i.hit}」）`);
  const tips = v.tips.length ? `\n另外：${v.tips.join('；')}` : '';
  return [
    `❌ 撞了 ${v.issues.length} 条鱼八股，先改再发：`,
    ...lines,
    tips,
    '',
    `原文：${text}`,
    '改法：删掉对仗/升华/语气填充，把一句话说成一句。改完再调一次 fish_check；两次不过就别发了。',
  ].join('\n');
}
