/**
 * shihaicheck.ts —— 识海「说前核对」：给一句话，看识海支不支持它。
 *
 * 从 cortico-world-shihai 的 `World#checkPayload()`（world.ts 约 1131 行）搬来的判定，
 * 含 2026-10-31 凌晨修的「3-gram 具体成分门槛」。只读、纯本地、零模型调用，不 markRecalled。
 *
 * 判定四档：
 *   ok    —— 可以照着说
 *   weak  —— 只能说大概（最相关那条细节衰减低于 detailFade）
 *   risky —— 要标清来源（命中全是「来历/设定」，或有「未确认」）
 *   none  —— 没有记忆支撑（默认档）
 *
 * 硬规矩（今晚修「瞎凑」的根，别退回默认 ok）：
 *   默认 none，宁可空手 —— 只有句子里有 ≥3 字连续中文片段（3-gram）且某条命中的
 *   原文/摘要真的包含它，才允许从 none 升级。光靠「今天/早上/在/了」这类泛词撞上，
 *   一律判没有记忆支撑。
 *
 * ⚠️ 数据缺口（给接线方看）：
 *   ShihaiPoint 目前**没有 `confidence` 字段**（shihai.ts 的 toPoint 没映射 m.confidence），
 *   所以「未确认 → risky」这条在现有数据下永远不触发。要让这条生效，需在 shihai.ts 的
 *   toPoint 里补 `confidence: m.confidence`（本文件已按可选字段读，补上即自动生效）。
 *   同理 `people` / `marks` 也未映射，本文件不依赖它们（people 那行理由就不拼了）。
 */
import type { ShihaiPoint } from './shihai.ts';

export type Verdict = 'ok' | 'weak' | 'risky' | 'none';

export type CheckHit = {
  handle: string;
  gist: string;
  text: string;
  ts: string;
  provenance: string;
};

export type CheckResult = {
  verdict: Verdict;
  reasons: string[];
  hits: CheckHit[];
};

/** 与识海一致的默认参数（见 shihaitypes.ts SHIHAI_DEFAULTS / world.ts limits）。 */
const HALF_LIFE_DAYS = 30;
const EMOTION_BOOST = 50; // 0..100
const DETAIL_FADE = 0.55; // 细节衰减低于它 → 只给摘要
const RECALL_LIMIT = 5;

const normText = (t: unknown): string => String(t ?? '').toLowerCase().replace(/\s+/g, '');

/** 2-gram：连续两字。词面召回用（简单中文 bigram，不做 BM25）。 */
function grams2(t: string): Set<string> {
  const out = new Set<string>();
  const x = normText(t);
  for (let i = 0; i + 2 <= x.length; i += 1) out.add(x.slice(i, i + 2));
  return out;
}

/** 3-gram：连续三字，**必须纯中文**。这就是「具体成分」门槛。 */
function grams3CJK(t: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i += 1) {
    const g = t.slice(i, i + 3);
    if (/^[一-鿿]{3}$/.test(g)) out.add(g);
  }
  return out;
}

/** 时序衰减（搬 decayOf）：带情绪、沉淀深的淡得更慢。 */
function decayOf(p: ShihaiPoint, nowMs: number): number {
  const boost = Math.max(0, Math.min(1, EMOTION_BOOST / 100));
  const halfLife = HALF_LIFE_DAYS * (1 + 0.6 * p.emotion * boost + 0.8 * p.depth);
  const age = Math.max(0, (nowMs - (Date.parse(p.ts) || nowMs)) / 86_400_000);
  const base = halfLife > 0 ? 0.5 ** (age / halfLife) : 1;
  return Math.max(0, Math.min(1, base * (p.deleted ? 0 : p.fade)));
}

/** 种类 → 五个中文字面（对齐 shihai.ts kindToLaili，渲染用）。 */
function kindLabel(p: ShihaiPoint): string {
  return String(p.laili || '').trim() || '不明';
}

/**
 * confidence：ShihaiPoint 暂缺该字段，按可选读，缺省「已确认」。
 * 接线方在 shihai.ts 的 toPoint 补上 `confidence: m.confidence` 后，这里自动生效。
 */
type WithConfidence = ShihaiPoint & { confidence?: string; people?: string[] };
const confidenceOf = (p: WithConfidence): string => String(p.confidence ?? 'confirmed');

/** 简单中文 bigram 召回（纯本地，零模型）。 */
function recallByBigram(
  points: ShihaiPoint[],
  q: string,
  now: number,
): Array<{ point: ShihaiPoint; decay: number }> {
  const qn = normText(q);
  if (!qn) return [];
  const qg = grams2(qn);
  const out: Array<{ point: ShihaiPoint; decay: number; s: number }> = [];
  for (const p of points) {
    if (p.deleted || !p.text) continue;
    if (confidenceOf(p) === 'withdrawn') continue;
    const hay = normText(`${p.text} ${p.gist} ${p.aliases.join(' ')}`);
    if (!hay) continue;
    const hg = grams2(hay);
    let hit = 0;
    for (const g of qg) if (hg.has(g)) hit += 1;
    if (hit === 0) continue;
    const decay = decayOf(p, now);
    const cov = qg.size ? hit / qg.size : 0;
    const importance = 0.15 * p.depth + 0.08 * p.emotion;
    out.push({ point: p, decay, s: cov * (0.5 + 0.5 * decay) + importance });
  }
  out.sort((a, b) => b.s - a.s);
  return out.slice(0, RECALL_LIMIT).map(({ point, decay }) => ({ point, decay }));
}

/**
 * 说前核对：按识海的判定逻辑给一句话下结论。
 * 默认 none；只有句子里有「具体成分」且某条命中的原文真的包含它，才升级。
 */
export function checkSentence(points: ShihaiPoint[], sentence: string): CheckResult {
  const q = String(sentence ?? '').trim();
  if (!q) return { verdict: 'none', reasons: ['没有可核对的句子。'], hits: [] };

  const now = Date.now();
  const recalled = recallByBigram(points ?? [], q, now);
  const hits: CheckHit[] = recalled.map(({ point }) => ({
    handle: point.handle,
    gist: point.gist,
    text: point.text,
    ts: point.ts,
    provenance: point.provenance,
  }));

  const reasons: string[] = [];
  let verdict: Verdict = 'none';

  // 3-gram 具体成分门槛（2026-10-31 修的「瞎凑」根）。
  const tri = grams3CJK(q);
  const hasSpecific = tri.size > 0 && recalled.some(({ point }) =>
    [...tri].some((g) => point.text.includes(g) || point.gist.includes(g)),
  );

  if (!recalled.length) {
    verdict = 'none';
    reasons.push('词面上没有召回到任何点。');
  } else if (tri.size > 0 && !hasSpecific) {
    // 句子里有具体成分（≥3 字连续内容），但命中的点一条都没对上 → 是 1-2 字泛词瞎撞
    verdict = 'none';
    reasons.push('没有一条命中的原文真的包含这句话里的内容 —— 命中的只是「今天/早上/在/了」这类泛词，判没有记忆支撑。');
  } else {
    const top = recalled[0]!;
    let ok = true;
    if (recalled.every(({ point }) => point.kind === 'laili')) {
      verdict = 'risky';
      ok = false;
      reasons.push('命中的全部是「来历」（设定给她的过去），不能当成真发生过的事讲。');
    }
    const uncertain = recalled.filter(({ point }) => confidenceOf(point) === 'uncertain');
    if (uncertain.length) {
      verdict = 'risky';
      ok = false;
      reasons.push(`${uncertain.length} 条命中是「未确认」，要说就先说明这一点。`);
    }
    if (top.decay < DETAIL_FADE) {
      if (ok) verdict = 'weak';
      // 修正：识海原实现这里漏了 `ok = false`，导致 weak 刚赋值就被下面的 ok 分支覆盖回 'ok'，
      // weak 永远不可达。按任务规格「衰减太低 → weak」补上，让 weak 真正生效。
      ok = false;
      reasons.push(`最相关那条细节只剩 ${Math.round(top.decay * 100)}%，别复述具体经过，只能给摘要。`);
    }
    if (ok) {
      verdict = 'ok';
      reasons.push(`最相关的是 #${top.point.handle}（${kindLabel(top.point)}，细节 ${Math.round(top.decay * 100)}%），可以照着说。`);
    }
  }

  return { verdict, reasons, hits };
}

function suggest(v: Verdict): string {
  switch (v) {
    case 'none':
      return '按不知道处理，或者先问她一句再回答 —— 不要用别的记忆凑。';
    case 'risky':
      return '可以说，但要标清来源：哪些是听来的、哪些是设定的。';
    case 'weak':
      return '只能说个大概。要具体细节，先 shihai_recall 加 full 把原文取回来。';
    default:
      return '可以照着说。';
  }
}

function clip(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function fmtTs(ts: string): string {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return String(ts || '').trim() || '无时间';
  const d = new Date(t);
  const p = (x: number): string => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 渲染成人话：判定 + 每条命中的 #句柄/原话/时间/出处 + 建议。 */
export function renderCheck(result: CheckResult, sentence: string): string {
  const r = result ?? { verdict: 'none' as Verdict, reasons: [] as string[], hits: [] as CheckHit[] };
  const q = String(sentence ?? '').trim();
  const label: Record<Verdict, string> = {
    ok: '可以照着说',
    weak: '只能说大概',
    risky: '要标清来源',
    none: '没有记忆支撑',
  };
  const mark: Record<Verdict, string> = { ok: '✅', weak: '⚠️', risky: '⚠️', none: '🚫' };
  const lines: string[] = [];
  lines.push(`【说前核对】${label[r.verdict]} ${mark[r.verdict]}`);
  if (q) lines.push(`原句：${clip(q, 80)}`);
  if (r.reasons.length) lines.push(`理由：${r.reasons.join('；')}`);
  // none 档的 hits 只是「泛词瞎撞」的假命中，不是依据 —— 别当证据甩给她。
  if (r.verdict !== 'none' && r.hits.length) {
    lines.push(`依据 ${r.hits.length} 条：`);
    r.hits.forEach((h, i) => {
      const prov = h.provenance ? h.provenance : '（无出处）';
      lines.push(`${i + 1}. #${h.handle} · ${fmtTs(h.ts)} · 出处 ${prov}`);
      lines.push(`   原话：${clip(h.text || h.gist, 140)}`);
    });
  }
  lines.push(`建议：${suggest(r.verdict)}`);
  return lines.join('\n');
}
