/**
 * metatalk.ts —— 「这句是元对话」的纯函数判据（2026-10-30 从 world.ts 下沉）
 *
 * 为什么下沉：这三条判据原来只写在 `world.ts` 的展示前纠正里，于是**只有 recall() 之后
 * 的展示层吃得到**。工具路（fish_memory）、自动回想、注入、别处直接调 `search()` 的通道
 * 全都绕过了它 —— 结果就是"自己讨论 bug 的消息"能把真答案挤掉（Lead 用真实库复现过：
 * 原句照抄了 query，lex 恒 1.00，任何测试都先命中它）。
 *
 * 现在：纯函数放这里，`rerank.ts` 的 `applyRecallCorrections()` 直接调它。
 * `world.ts` 那份应改成 `import { isMetaTalk } from './memory/metatalk.ts'`（fix-world 配合改一行），
 * 两边**不许各写一份** —— 判据一漂，压谁不压谁就成了玄学。
 *
 * 三条判据（照 2026-10-30 二次修后的口径；第一版"≥2 个引号就判复述"误伤过真答案，已废弃）：
 *   ① **长引文**：某个引号片段 ≥10 字（把一整句问题原样引起来）—— 不按引号个数判；
 *   ② **长原句照抄**：query 的 ≥60% 以**连续片段**（≥8 字）出现在正文里；
 *   ③ **元话语词** / `[调用]` 工具日志（我们自己讨论实现/复测/工具返回时说的话）。
 *
 * 零依赖、纯函数（不用 Date，不读盘）。
 */

/** 长引文阈值：引号里 ≥ 这么多字才算"复述整句"。 */
export const META_LONG_QUOTE = 10;
/** 长原句照抄：正文里能找到的连续片段最短长度。 */
export const META_MIN_SPAN = 8;
/** 长原句照抄：这个片段至少占 query 的比例。 */
export const META_SPAN_RATIO = 0.6;
/**
 * 长原句照抄：**query 本身至少这么长**才算"整句"。
 *
 * 为什么加这条门槛（2026-10-30 下沉时实测到的事故）：
 * 判据原本是"query 的 ≥60% 以 ≥8 字连续片段出现在正文里"，可当 query 只有 11 个字
 * （「博德之门3那个boss」）时，**真答案**（「博德之门3那个boss打不动」）必然整句包含 query
 * → 被判成元对话 ×0.35 → 掉到地板下被滤掉。也就是"答案越准越容易被误杀"。
 * 12 字以下是短查询，本来就不该用"整句照抄"判元对话（那种多半是命中了答案本身）；
 * 长句（真的把一整句问题抄进正文）才用这条，短查询靠 ①长引文 / ③元话语词 兜。
 */
export const META_MIN_QUERY_FOR_SPAN = 12;

/** 元话语词：我们自己讨论实现/复测/排名的说法。 */
const META_WORD_RE = /(问「|实测|复测|答案在|修好了|验过了|复核|排第|空手率|根因|这次的 bug|体检)/;
const META_WORD_RE2 = /(修透|没修透|空结果|半好|长问句|命中率|返回仍|返回的是|实锤|乱入|抢了第一|被压)/;
/** 代码/日志形态：`query=` + 反引号长片段 + 返回/命中/排序/结果 这类词。 */
const META_CODE_RE = /(query=|`[^`]{6,}`)/;
const META_CODE_TAIL_RE = /(返回|命中|排序|查到|结果)/;
/** 工具调用日志：`[调用] xxx {...}`。 */
const META_TOOL_RE = /^\[调用\]|\[调用\]\s*\w+\s*\{/;

/**
 * 这条正文是不是"元对话"（我们自己讨论/复测/工具日志，不是当时真的说了什么）。
 * @param text 条目正文
 * @param query 当前查询（用来判"原句照抄"）；不传就只走 ①③ 两条
 */
export function isMetaTalk(text: string, query = ''): boolean {
  const t = String(text ?? '');
  if (!t) return false;

  // ① 长引文（≥10 字）
  const quotes = [...t.matchAll(/[「『"]([^」』"]*)[」』"]/g)].map((m) => m[1]);
  if (quotes.some((x) => String(x).length >= META_LONG_QUOTE)) return true;

  // ③ 元话语词 / 工具日志
  if (META_WORD_RE.test(t)) return true;
  if (META_CODE_RE.test(t) && META_CODE_TAIL_RE.test(t)) return true;
  if (META_WORD_RE2.test(t)) return true;
  if (META_TOOL_RE.test(t)) return true;

  // ② 长原句照抄：query 里最长的"能在正文原样找到"的连续片段 ≥8 字且占比 ≥60%
  const q = String(query ?? '').trim();
  if (q.length >= META_MIN_QUERY_FOR_SPAN) {
    for (let len = q.length; len >= META_MIN_SPAN; len -= 1) {
      let found = false;
      for (let i = 0; i + len <= q.length; i += 1) {
        if (t.includes(q.slice(i, i + len))) {
          found = true;
          break;
        }
      }
      if (found) {
        if (len / q.length >= META_SPAN_RATIO) return true;
        break;
      }
    }
  }
  return false;
}

/** 自检（不读盘、不依赖时间）。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const push = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, detail });

  push('长引文算元对话', isMetaTalk('Lead 复现原话是「海星为什么戴眼镜去开会」这一整句，于是压掉了'));
  push('短引号不算（她的强调用法）', !isMetaTalk('她说「心情/意图」不一样'));
  push('元话语词算', isMetaTalk('这条我复测过了，根因是短消息被顶到前面'));
  push('工具日志算', isMetaTalk('[调用] append_file {"path":"a.md"}'));
  push('普通聊天不算', !isMetaTalk('今天中午吃了两碗米饭'));
  const qLong = '海星为什么总是戴眼镜去开会这件事';
  push('长句原句照抄算', isMetaTalk(`他问我${qLong}，我说不知道`, qLong));
  push('只沾一小段不算', !isMetaTalk('海星为什么在南边那片海域', qLong));
  // 短查询（<12 字）不许用"整句照抄"判 —— 否则"答案越准越容易被误杀"（实测事故）
  push('短查询不误杀答案', !isMetaTalk('博德之门3那个boss打不动', '博德之门3那个boss'));
  push('空文本不算', !isMetaTalk(''));

  return { ok: checks.every((c) => c.pass), checks };
}
