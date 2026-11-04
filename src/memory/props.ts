/**
 * L2 命题 → 检索条目（W11，2026-10-29）
 *
 * 为什么需要这一步：L2a（69 条）+ L2b（145 条）两批命题此前**只写不读** ——
 * `world.ts` 里 grep "propositions" 一条都搜不到（41 号报告核实），等于整层白做。
 * 这里把命题转成 `Entry` 形状、**只读不写回** `entries.jsonl`，让它们和 L1 碎片
 * 一起参与同一套检索、同一套隐私闸、同一套打分。
 *
 * 两个必须做对的点：
 *
 * 1. **scope 要先还原成原始地址**。命题的 `scope` 存的是归一后的 key
 *    （`g96631545` / `p1000000000` / `pet`），而 `scopeKeyOf()` 对 `p<QQ>`
 *    这种形态会走 `nameKey` 抓数字，误判成 `g<QQ>`（priv/群撞命名空间）。
 *    所以这里必须先还原成 `group:` / `private:` / `桌宠` 再交给闸门。
 *
 * 2. **不写回主库**。命题是派生层，写回会让 `saveEntries()` 的整库重写
 *    把 1734 条变成 1950 条、并破坏 id 稳定性（PITFALLS C1）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeGua } from './gua.ts';
import type { Entry, EntryLevel } from './store.ts';
import type { ChatAlias } from './chatalias.ts';

/** 每类命题走哪个 region（region 影响检索分区与衰减口径） */
const REGION_OF_KIND: Record<string, string> = {
  fact: 'fact',
  rule: 'fact',
  identity: 'relation',
  relation: 'relation',
  event: 'episode',
  task: 'episode',
  episode: 'episode',
  preference: 'preference',
  habit: 'habit',
  self: 'self',
};

/** rule 类命题是「她必须照办的事」，抬成 important；其余保持 normal 让 imp 去算 */
function levelOfKind(kind: string): EntryLevel {
  return kind === 'rule' ? 'important' : 'normal';
}

/**
 * 把归一后的 key 还原成原始会话地址。
 * `g123` → `group:123`；`p123` → `private:123`；`pet` → `桌宠`；其余原样。
 */
export function chatOfScopeKey(scopeKey: string): string {
  const s = String(scopeKey || '').trim();
  if (!s) return '';
  if (s === 'pet') return '桌宠';
  const p = /^p(\d{5,})$/.exec(s);
  if (p) return `private:${p[1]}`;
  const g = /^g(\d{5,})$/.exec(s);
  if (g) return `group:${g[1]}`;
  return s;
}

/** 日期（`YYYY-MM-DD` 或 ISO）→ 中午的 ISO，避免时区边界把当天算成昨天 */
function whenIso(v: any, fallback: string): string {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T12:00:00+08:00`;
  if (s.length >= 10) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback;
}

function readJsonl(file: string): any[] {
  if (!existsSync(file)) return [];
  const out: any[] = [];
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* 单行坏了跳过，不影响其它命题 */
    }
  }
  return out;
}

function baseWeightOf(chat: string, ownerQq: string): number {
  // 与 store.ts 同口径：主人 4.0 / 其他人 1.5
  const m = /private[:_.](\d{5,})/i.exec(chat);
  if (m && ownerQq && m[1] === ownerQq) return 4.0;
  if (chat === '桌宠') return 4.0;
  return 1.5;
}

/**
 * 读两种命题文件，转成 Entry 数组。
 *
 * @param dir       记忆目录（`memory/`）
 * @param ownerQq   主人 QQ（决定 weight 基数；不传就按 1.5）
 */
export function loadPropositionEntries(dir: string, ownerQq = ''): Entry[] {
  const now = new Date().toISOString();
  const out: Entry[] = [];

  // ── L2a：日结解析出来的命题（一条一行）──────────────────────────
  for (const p of readJsonl(join(dir, 'propositions.jsonl'))) {
    if (!p || !p.id || !p.text) continue;
    if (p.status && p.status !== 'active') continue;
    const kind = String(p.kind || 'fact');
    const chat = chatOfScopeKey(p.scope?.chatKey || p.subject?.id || '');
    const t = whenIso(p.when?.from, now);
    const conf = Number(p.confidence) || 0.5;
    const sal = Number(p.salience) || 0.5;
    const ev = Array.isArray(p.evidence) && p.evidence.length ? p.evidence[0] : {};
    const text = String(p.text).trim();
    out.push({
      id: String(p.id),
      text,
      t,
      region: REGION_OF_KIND[kind] || 'fact',
      tags: [p.scope?.chatKey || '', kind].filter(Boolean),
      gua: computeGua(text, Number(p.valence) || 0, baseWeightOf(chat, ownerQq) * conf, t),
      level: levelOfKind(kind),
      // confidence × salience 让「笃定的、显眼的」命题天然排在前面，不靠 hits
      weight: Number((baseWeightOf(chat, ownerQq) * conf * (0.6 + 0.8 * sal)).toFixed(3)),
      valence: Number(p.valence) || 0,
      hits: 0,
      lastHitAt: '',
      src: {
        file: String(ev.file || p.srcWindow?.day || ''),
        line: Number(ev.line) || 0,
        speaker: String(ev.speaker || ''),
        chat,
      },
      batch: 'l2a',
    });
  }

  // ── L2b：LLM 精炼出来的命题（一块一行，items 里多条）────────────
  for (const block of readJsonl(join(dir, 'l2b-props.jsonl'))) {
    const items: any[] = Array.isArray(block?.items) ? block.items : [];
    const day = String(block?.day || '');
    const source = String(block?.source || '');
    for (const it of items) {
      if (!it || !it.id || !it.text) continue;
      const kind = String(it.kind || 'fact');
      const chat = chatOfScopeKey(it.scope || '');
      if (!chat) continue; // 没定 scope 的命题一律不召回（fail-closed）
      const t = whenIso(it.when || day, now);
      const text = String(it.text).trim();
      const lines: number[] = Array.isArray(it.lines) ? it.lines : [];
      out.push({
        id: String(it.id),
        text,
        t,
        region: REGION_OF_KIND[kind] || 'fact',
        tags: [it.scope || '', kind].filter(Boolean),
        gua: computeGua(text, 0, baseWeightOf(chat, ownerQq), t),
        level: levelOfKind(kind),
        // L2b 是 LLM 概括，可信度略低于原话，给 0.8 的折算
        weight: Number((baseWeightOf(chat, ownerQq) * 0.8).toFixed(3)),
        valence: 0,
        hits: 0,
        lastHitAt: '',
        src: { file: source, line: lines[0] ?? 0, speaker: '', chat },
        batch: 'l2b',
      });
    }
  }

  return out;
}
