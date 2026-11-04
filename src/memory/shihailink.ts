/**
 * shihailink.ts —— 识海点「补连 / 补指针」建议（2026-10-31，桌宠自修第 3、4 条）
 *
 * 桌宠原话：
 *   第 3 条「孤点 19/37 —— 要么给一个扫同一天/同一个人自动建议连线的入口，要么你批量补」
 *   第 4 条「鱼脑指针只有 7/37 —— 写识海点时没带 provenance 的，事后要能补挂 fish: 指针」
 *
 * 这里只做**建议**（纯读、不写），把候选列出来让桌宠/她自己挑，
 * 不替她动手连 —— 连线是她对"我和谁是一件事"的判断，我们只把明显该连的摆到眼前。
 *
 * 纯函数 + 只读，零模型调用。
 */

import { currentIdentity } from '../identity.ts';
import type { ShihaiPoint } from './shihai.ts';
import type { Entry } from './store.ts';

export type LinkSuggest = {
  orphan: string;
  gist: string;
  candidates: Array<{ handle: string; gist: string; why: string; score: number }>;
};

/** 时间戳 → 当天日期 YYYY-MM-DD（东八区本地时间） */
function dayOf(ts: string): string {
  const s = String(ts ?? '');
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  const d = Date.parse(s);
  if (!Number.isFinite(d)) return '';
  const t = new Date(d);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

/** 两个点共享的 3-gram（连续 3 字）数量，判断"说的是不是一回事" */
function sharedTrigrams(a: string, b: string): number {
  const grams = (t: string): Set<string> => {
    const s = String(t ?? '').replace(/\s+/g, '');
    const out = new Set<string>();
    for (let i = 0; i + 2 < s.length; i += 1) {
      const g = s.slice(i, i + 3);
      if (/^[\u4e00-\u9fff]{3}$/.test(g)) out.add(g);
    }
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  let n = 0;
  for (const g of A) if (B.has(g)) n += 1;
  return n;
}

/**
 * 给孤点（没有连线的点）找候选连线。
 * 打分：同一天 +2 ｜ 别名重叠 +3 ｜ gist 共享 3-gram +2（每个）。
 * 只返回 score ≥ 2 的候选（太弱的建议没意义）。
 */
export function suggestLinks(points: ShihaiPoint[], maxCandidates = 3): LinkSuggest[] {
  const orphans = points.filter((p) => (p?.links?.length ?? 0) === 0);
  const others = points.filter((p) => (p?.links?.length ?? 0) > 0);
  const out: LinkSuggest[] = [];

  for (const o of orphans) {
    const oDay = dayOf(String(o?.ts ?? ''));
    const oAlias = new Set((o?.aliases ?? []).map((a) => String(a).toLowerCase()));
    const cands: LinkSuggest['candidates'] = [];

    for (const c of others) {
      if (c.id === o.id) continue;
      let score = 0;
      const why: string[] = [];

      // 同一天
      if (oDay && dayOf(String(c?.ts ?? '')) === oDay) {
        score += 2;
        why.push(`同一天 ${oDay}`);
      }
      // 别名重叠（别人怎么问的相近）
      const cAlias = new Set((c?.aliases ?? []).map((a) => String(a).toLowerCase()));
      const sharedAlias = [...oAlias].filter((a) => cAlias.has(a) || [...cAlias].some((ca) => ca.includes(a) || a.includes(ca)));
      if (sharedAlias.length) {
        score += 3;
        why.push(`别名相近（${sharedAlias.slice(0, 2).join('/')}）`);
      }
      // gist 共享 3-gram
      const tri = sharedTrigrams(String(o?.gist ?? ''), String(c?.gist ?? ''));
      if (tri > 0) {
        score += 2 * Math.min(2, tri);
        why.push(`内容相关（${tri} 处连续重合）`);
      }

      if (score >= 2) {
        cands.push({ handle: String(c?.handle ?? '?'), gist: String(c?.gist ?? '').slice(0, 28), why: why.join(' + '), score });
      }
    }

    cands.sort((a, b) => b.score - a.score);
    if (cands.length) {
      out.push({
        orphan: String(o?.handle ?? '?'),
        gist: String(o?.gist ?? '').slice(0, 28),
        candidates: cands.slice(0, maxCandidates),
      });
    }
  }
  return out;
}

export type PointerSuggest = {
  point: string;
  gist: string;
  candidates: Array<{ entryId: string; text: string; score: number }>;
};

/**
 * 桌宠自己的名字——指针不该指向自己复述的日志。
 * 桌宠在对话里会说「识海新增 #xxx（…）」这种复盘，正文里原文抄了点的 gist，
 * 3-gram 会撞出虚高分，把"日志"误当成"他当时是这么说的"原话。指针要指回**别人的原话**。
 */
const SELF_NAMES = (): string[] => [...(currentIdentity().selfNames || []), '桌宠'];

/**
 * 给没有 fish: 指针的识海点找候选鱼脑条目（补指针建议）。
 * 用 gist 的 3-gram 和条目正文比，共享越多分越高。
 */
export function suggestPointers(points: ShihaiPoint[], entries: Entry[], maxCandidates = 3): PointerSuggest[] {
  const needPtr = points.filter((p) => (p?.pointers?.length ?? 0) === 0 && !/fish:/i.test(String(p?.provenance ?? '')));
  const out: PointerSuggest[] = [];

  for (const p of needPtr) {
    const gist = String(p?.gist ?? p?.text ?? '');
    const cands: PointerSuggest['candidates'] = [];
    for (const e of entries) {
      if (!e || e.invalid || e.hidden) continue;
      // 2026-10-31：只匹配**纯原话**（e_/q_ 前缀，entries.jsonl 的条目），
      // 排除笔记 note_/命题 p_/媒体 m_/视觉 v_ —— 笔记里复述了识海点 gist 会 3-gram 高分，
      // 但指针要指回「他当时是这么说的」的原话，不是笔记复述。
      if (!/^(e|q)_/.test(String(e.id ?? ''))) continue;
      // 排除桌宠自己的复盘日志（"识海新增 #xxx"这类）：指针要指回别人的原话。
      if (SELF_NAMES().includes(String(e.src?.speaker ?? ''))) continue;
      const tri = sharedTrigrams(gist, String(e.text ?? ''));
      if (tri >= 2) {
        cands.push({ entryId: String(e.id ?? ''), text: String(e.text ?? '').slice(0, 40), score: tri });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    if (cands.length) {
      out.push({ point: String(p?.handle ?? '?'), gist: gist.slice(0, 28), candidates: cands.slice(0, maxCandidates) });
    }
  }
  return out;
}

/** 渲染连线建议（给工具回执） */
export function renderLinkSuggest(list: LinkSuggest[]): string {
  if (!list.length) return '没有需要连的孤点 —— 或者孤点之间都没有明显可连的（那就保持孤立，别硬连）。';
  const NL = String.fromCharCode(10);
  const lines: string[] = [`${list.length} 个孤点有连线建议：`];
  for (const s of list) {
    lines.push('');
    lines.push(`#${s.orphan}「${s.gist}」可连：`);
    for (const c of s.candidates) {
      lines.push(`  → #${c.handle}「${c.gist}」—— ${c.why}`);
    }
  }
  lines.push('');
  lines.push('要连哪条就调 fish_link（basis 用 event / similar / day / person / cause 之类，见工具参数），别全自动连。');
  return lines.join(NL);
}

/** 渲染指针补挂建议 */
export function renderPointerSuggest(list: PointerSuggest[]): string {
  if (!list.length) return '没有缺指针的点了 —— 或者缺指针的点的正文在鱼脑里找不到对应条目（那就保持无指针）。';
  const NL = String.fromCharCode(10);
  const lines: string[] = [`${list.length} 个点缺 fish: 指针，候选如下：`];
  for (const s of list) {
    lines.push('');
    lines.push(`#${s.point}「${s.gist}」可能是：`);
    for (const c of s.candidates) {
      lines.push(`  → ${c.entryId}「${c.text}」（${c.score} 处重合）`);
    }
  }
  lines.push('');
  lines.push('确认哪个对得上，调 fish_shihai(action="link")（entryId=鱼脑条目 + point=这个点的 #句柄，两个都传）补挂指针；对不上就别挂。');
  return lines.join(NL);
}

/**
 * 给「正在写的识海点正文」找候选鱼脑原句（写点时刻选原话用，2026-10-31 桌宠收口）。
 * 只用 3-gram 和纯原话（e_/q_ 前缀）正文比，共享越多分越高。
 */
export function suggestSourcesForText(
  text: string,
  entries: Entry[],
  maxCandidates = 3,
): Array<{ entryId: string; text: string; score: number }> {
  const cands: Array<{ entryId: string; text: string; score: number }> = [];
  for (const e of entries) {
    if (!e || e.invalid || e.hidden) continue;
    if (!/^(e|q)_/.test(String(e.id ?? ''))) continue;
    const tri = sharedTrigrams(String(text ?? ''), String(e.text ?? ''));
    if (tri >= 2) {
      cands.push({ entryId: String(e.id ?? ''), text: String(e.text ?? '').slice(0, 40), score: tri });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  return cands.slice(0, maxCandidates);
}
