/**
 * inject.ts —— 把召回结果拼成「去结论化」注入块（08 v1.1 §6）
 *
 * 硬规则：
 * - 只写事实 + 出处；**不写**「你应该提醒他 / 她感到好奇 / 这说明…」
 * - 每条正文 ≤120 字 + 出处 ≤30 字；总预算 ≤600 token（中文 ≈1.6 字/token）
 * - 最多展开 3 条，第 4 个名额留给「还有 N 条未展开」提示
 * - 触发条件：事实/关系/时间类问题，或 top1 final ≥0.45；闲聊不注入
 */
import type { Hit } from './search.ts';
import { readContext, shortWhen, relativeWhen, type CtxLine } from './context.ts';
// 出站号码闸（2026-10-29 6号）：注入块的正文与前后句是**最后一道门**，
// 存量里若有手机号/身份证（或旧消息绕过入库脱敏），在这里再擦一次。
import { scrubText } from './sanitize.ts';
import { poolLabel } from './pools.ts';

const MAX_BODY = 120;
const MAX_EVIDENCE = 30;
const EXPAND = 3;

/** 中文 token 估算：≈1.6 字/token。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 1.6);
}

function clip(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : t.slice(0, n - 1) + '…';
}

function evidenceOf(h: Hit): string {
  // 顺序讲究：先给「文件:行号」（可点开核对），再给时间/说话人；截断时优先保住前者。
  const f = String(h.src?.file ?? '');
  const line = h.src?.line ?? 0;
  const speaker = String(h.src?.speaker ?? '');
  const when = (h.t || '').replace('T', ' ').slice(0, 16);
  const loc = `${f}:${line}`;
  const tail = [when, speaker].filter(Boolean).join(' ');
  const full = tail ? `${loc} · ${tail}` : loc;
  return clip(full, MAX_EVIDENCE);
}

/** 是否值得注入（08 §6 触发条件）。 */
export function shouldInject(query: string, hits: Hit[]): boolean {
  if (!hits.length) return false;
  if (hits[0].final >= 0.45) return true;
  return /(谁|哪个人|什么时候|哪天|上次|多久|能不能|怎么|如何|为什么|是不是|有没有|在哪|什么)/.test(query);
}

/**
 * 生成注入块文本。maxChars 默认 900（≈560 token，留余量）。
 * 返回空串表示「不该注入 / 命中为空」。
 */
export type RichOpts = {
  maxChars?: number;
  expand?: number;
  /** 记忆目录（读 src.file 的相对根） */
  memoryDir?: string;
  /** 每条是否带前后各一句（默认带） */
  withContext?: boolean;
  /** 末尾追加的额外段（如人物表），已含表头 */
  tail?: string;
};

const MAX_BODY_RICH = 90;
const MAX_CTX = 42;

/**
 * 带「线」的注入块（2026-10-28 实战反馈后新增）：
 * 每条给 时间 + 说话人 + 正文 + 出处，再补前后各一句 —— 因为最常被问的是
 * 「昨天谁问的 X」这类**要人和上下文**的问题，只回一句原句她就得自己翻文件。
 * 与 formatMemoryBlock 并存（旧格式仍给单测/低预算场景用）。
 */
export function formatMemoryBlockRich(hits: Hit[], opts: RichOpts = {}): string {
  if (!hits || hits.length === 0) return '';
  const maxChars = opts.maxChars ?? 1200;
  const expand = Math.min(opts.expand ?? 3, hits.length);
  const withContext = opts.withContext !== false;

  const lines: string[] = [];
  let used = 0;
  const push = (s: string) => {
    lines.push(s);
    used += s.length + 1;
  };
  const header = `【记忆 · ${hits.length} 条，按相关度】`;
  push(header);

  for (let i = 0; i < expand; i++) {
    const h = hits[i];
    // ③ 2026-10-29：时间给「有多新」的人话（刚刚 / 今天 15:30 / 昨天 / N天前），不用她按日期推
    const meta = [relativeWhen(h.t), String(h.src?.speaker ?? '').trim(), String(h.src?.chat ?? '').trim()]
      .filter(Boolean)
      .join(' · ');
    // W11（2026-10-29）：L2 命题进检索后，注入里要把两种东西分开 ——
    // 命题是「大意」，不给假出处、不给前后句（命题的 src.file 是日结 md，展开出来的
    // 是别人的流水，反而误导）；L1 碎片才是原句，照旧带出处与上下文。
    const isProp = /^[pb]_\d{8}_[^_]+_/.test(String(h.id || ''));
    // 保真度标注（2026-10-29 接 decay.ts）：只影响措辞，不改排序。
    // 主人交代过的事（pinned / imp≥70）恒为 fresh，decay.ts 里已经保证。
    const fid = h.fidelity === 'fuzzy' ? '（我记不太清，大概是）'
      : h.fidelity === 'trace' ? '（只剩模糊印象）'
        : '';
    // 跨会话命中：只给大意，不加原句出处（不许把别处原句搬过来）
    const cross = h.crossChat === true;
    // ⑤ 2026-10-29：标出这条属于哪一类（规矩/偏好 vs 经历），她一眼能分、也能只挑一类用
    const kind = poolLabel(h);
    // 🏷 2026-10-30 深夜（Lead）：每条带**短句柄** + **证据等级**。
    //   短句柄：`#K3M7` 代替 `e_20261030_桌宠_0128s10` —— 省 token、能口头引用，
    //          也能拿去 `fish_note(action="alias")` / `fish_shihai(action="link")` 当参数（不用复述长 id）。
    //   证据等级：亲历/转述/知识 —— 直接决定她能不能说成"我知道"。把转述说成亲历，
    //          正是今天翻车的那种「把别人的话当自己的」。
    const hd = (h as Hit & { handle?: string }).handle;
    const pv = (h as Hit & { prov?: string }).prov;
    const bits: string[] = [];
    if (hd) bits.push(`#${hd}`);
    if (pv === 'laili') bits.push('转述·别当亲历说');
    else if (pv === 'zhishi') bits.push('知识·来自资料');
    else if (pv === 'unknown') bits.push('来源不明');
    const tag = bits.length ? ` 〔${bits.join(' · ')}〕` : '';
    const head = isProp
      ? `${i + 1}) 【大意 · ${kind} · ${meta}】${tag}${clip(scrubText(h.text), MAX_BODY_RICH)}`
      : cross
        ? `${i + 1}) 【大意 · ${kind} · ${meta}】${tag}${fid}${clip(scrubText(h.text), MAX_BODY_RICH)}`
        : `${i + 1}) 【${kind} · ${meta}】${tag}${fid}${clip(scrubText(h.text), MAX_BODY_RICH)}`;
    if (used + head.length + 40 > maxChars) break;
    push(head);
    // ② 2026-10-29：命题是大意，措辞被磨平了 —— 能读到原话就补一句（≤50 字），
    // 让她学得会「当时他是怎么说的」。跨会话命中不补（不许搬别处原句）。
    const orig = (h as Hit & { orig?: string }).orig;
    if (isProp && !cross && orig) {
      push(`   原话：「${clip(scrubText(orig), 50)}」`);
    }
    // 命题和跨会话命中都不给 file:line 出处（前者出处是日结流水、后者会泄漏别处原文位置）
    if (isProp || cross) continue;

    const loc = `${String(h.src?.file ?? '')}:${h.src?.line ?? 0}`;
    push(`   出处 ${clip(loc, 70)}`);

    if (withContext && opts.memoryDir) {
      const ctx = readContext(opts.memoryDir, h.src, { before: 1, after: 1 });
      const fmt = (c: CtxLine, tag: string) => `   ↳ ${tag}（${c.t} ${c.speaker}）${clip(scrubText(c.text), MAX_CTX)}`;
      for (const c of ctx.before) push(fmt(c, '前一句'));
      for (const c of ctx.after) push(fmt(c, '后一句'));
    }
  }

  const rest = hits.length - Math.min(expand, hits.length);
  if (rest > 0) push(`（还有 ${rest} 条未展开，可再问细一点）`);
  if (opts.tail) push(opts.tail);
  return lines.join('\n');
}

export type InjectBudgetReport = {
  text: string;
  chars: number;
  tokens: number;
  kept: number;
  dropped: number;
  maxChars: number;
};

/**
 * 带显式预算统计的富文本注入（v0.4.1）：返回渲染正文以及字符数、估算 Token、保留/截断条数，
 * 供面板与调试诊断直接展示；不改变 `formatMemoryBlockRich` 的任何既有输出。
 */
export function formatMemoryBlockRichWithBudget(hits: Hit[], opts: RichOpts = {}): InjectBudgetReport {
  const maxChars = opts.maxChars ?? 1200;
  const text = formatMemoryBlockRich(hits, opts);
  if (!text || !hits || hits.length === 0) {
    return { text: '', chars: 0, tokens: 0, kept: 0, dropped: 0, maxChars };
  }
  const kept = (text.match(/^\d+\) /gm) || []).length;
  const dropped = Math.max(0, hits.length - kept);
  return {
    text,
    chars: text.length,
    tokens: estimateTokens(text),
    kept,
    dropped,
    maxChars,
  };
}

export function formatMemoryBlock(hits: Hit[], opts?: { maxChars?: number; expand?: number }): string {
  if (!hits || hits.length === 0) return '';
  const maxChars = opts?.maxChars ?? 900;
  const expand = Math.min(opts?.expand ?? EXPAND, hits.length);

  const lines: string[] = [];
  let used = 0;
  const header = `【记忆 · ${hits.length} 条，按相关度】`;
  used += header.length;
  lines.push(header);

  for (let i = 0; i < expand; i++) {
    const h = hits[i];
    const body = clip(scrubText(h.text), MAX_BODY);
    const ev = evidenceOf(h);
    const line = `${i + 1}) ${body}（依据 ${ev}）`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }

  const rest = hits.length - (lines.length - 1);
  if (rest > 0) {
    const tail = `（还有 ${rest} 条未展开）`;
    if (used + tail.length <= maxChars) lines.push(tail);
  }
  return lines.join('\n');
}
