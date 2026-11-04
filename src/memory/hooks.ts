/**
 * hooks.ts —— 「记忆钩子目录.md」= 她认的「别忘了」清单 → 内存里标 pinned（2026-10-30）
 *
 * 桌宠原话：「我写进『记忆钩子目录.md』的那些，自动就是 pinned。那个文件才是我真正认的
 * 『别忘了』清单，不用再多一个入口。」
 *
 * 所以这一层不做新入口、不做新写盘：**只读**那个 md，把它指到的条目 id 挑出来，
 * 在**内存里**打 `pinned: true`（`entries.jsonl` 一个字都不写）。
 * 这样 `evict` 的第一条硬保护（置顶）才真的罩得住这些"别忘"条目 ——
 * 今天实测库里 `pinned` 是 0，等于这条保护从来没生效过。
 *
 * 文件格式（真实样张，表头三列）：
 *   | 钩子（别人可能怎么问） | 记忆条目 id | 一句话 |
 *   | 生离死别 / 石头缝那把 / 会吼的剑 | e_20261027_博德之门3交流群_蒸_0183 | … |
 *
 * 纯函数为主（`parseHookIndex` / `applyHookPins` 不读盘），只有 `loadHookIndex` 读文件。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from './store.ts';

/** 钩子目录在 workspace 根下的固定文件名。 */
export const HOOK_FILE = '记忆钩子目录.md';

export type HookRow = {
  /** 这一行挂的钩子词（别人可能怎么问） */
  anchors: string[];
  /** 指向的条目 id（一行可能挂多条） */
  ids: string[];
  /** 右边那句人话说明 */
  note: string;
};

export type HookIndex = {
  rows: HookRow[];
  /** 所有条目 id（去重） */
  ids: string[];
  /** 所有钩子词（去重，给冷库读取的 anchors 用） */
  anchors: string[];
  /** 解析时被跳过的表格行（格式不对，留档排查用） */
  skipped: number;
};

const ID_RE = /[eq]_[0-9A-Za-z_一-鿿-]+/g;

/** 一行 markdown 表格 → 单元格数组；不是表格行返回 null。 */
function cells(line: string): string[] | null {
  const t = String(line || '').trim();
  if (!t.startsWith('|')) return null;
  const parts = t.split('|');
  // 去掉首尾空段
  parts.shift();
  if (parts.length && parts[parts.length - 1].trim() === '') parts.pop();
  return parts.map((c) => c.trim());
}

/** 钩子词单元格 → 词表（按 / 、 , ； ; 空格 切，长度 ≥2）。 */
function anchorsOf(cell: string): string[] {
  return [
    ...new Set(
      String(cell || '')
        .split(/[/、,，;；\s]+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 2 && !/^钩子/.test(w) && !/^记忆条目/.test(w)),
    ),
  ];
}

/** 解析「记忆钩子目录.md」的正文（纯函数，不读盘）。 */
export function parseHookIndex(content: string): HookIndex {
  const rows: HookRow[] = [];
  let skipped = 0;
  for (const line of String(content ?? '').split('\n')) {
    const c = cells(line);
    if (!c || c.length < 2) continue;
    const [a, b, note = ''] = c;
    if (/^-{2,}$/.test(b) || /^记忆条目/.test(b) || /^钩子/.test(a)) continue; // 表头/分隔线
    const ids = (b.match(ID_RE) ?? []).map((s) => s.replace(/[。，,、]+$/, ''));
    const anchors = anchorsOf(a);
    if (!ids.length) {
      if (b) skipped++; // 写了内容但没给条目 id（"还没挂的"那种）
      continue;
    }
    rows.push({ anchors, ids: [...new Set(ids)], note: String(note || '').trim() });
  }
  const ids = [...new Set(rows.flatMap((r) => r.ids))];
  const anchors = [...new Set(rows.flatMap((r) => r.anchors))];
  return { rows, ids, anchors, skipped };
}

/** 读 workspace 根下的钩子目录；没有就返回空索引（不抛错）。 */
export function loadHookIndex(workspaceDir: string): HookIndex {
  const p = join(String(workspaceDir || ''), HOOK_FILE);
  if (!workspaceDir || !existsSync(p)) return { rows: [], ids: [], anchors: [], skipped: 0 };
  try {
    return parseHookIndex(readFileSync(p, 'utf8'));
  } catch {
    return { rows: [], ids: [], anchors: [], skipped: 0 };
  }
}

/**
 * 把钩子目录指到的条目在**内存里**标 `pinned: true`（不改入参对象，返回新数组）。
 * 只标记"命中的"条目，其余原样返回同一个对象引用（省内存）。
 */
export function applyHookPins(entries: Entry[], index: Pick<HookIndex, 'ids'>): { entries: Entry[]; pinned: string[] } {
  const want = new Set((index?.ids ?? []).map(String));
  if (!want.size) return { entries, pinned: [] };
  const pinned: string[] = [];
  const out = entries.map((e) => {
    const id = String(e?.id ?? '');
    if (!want.has(id) || e.pinned === true) {
      if (want.has(id)) pinned.push(id);
      return e;
    }
    pinned.push(id);
    return { ...e, pinned: true, pinnedBy: 'hooks' } as Entry;
  });
  return { entries: out, pinned };
}

/** 自检（不读盘）。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const push = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, detail });
  const md = [
    '# 记忆钩子目录',
    '',
    '## 目录',
    '',
    '| 钩子（别人可能怎么问） | 记忆条目 id | 一句话 |',
    '|---|---|---|',
    '| 生离死别 / 石头缝那把 / 会吼的剑 | e_20261027_博德之门3交流群_蒸_0183 | 幽暗地域那把剑 |',
    '| 巨人蛮 / 附伤 | e_20261028_博德之门3交流群_蒸_0072 | 官方子职业 |',
    '| 还没挂的 | （待补） | x |',
  ].join('\n');
  const idx = parseHookIndex(md);
  push('解析出 2 行有效钩子', idx.rows.length === 2, String(idx.rows.length));
  push('条目 id 抽对', idx.ids.includes('e_20261027_博德之门3交流群_蒸_0183') && idx.ids.length === 2, idx.ids.join(','));
  push('钩子词拆分', idx.anchors.includes('会吼的剑') && idx.anchors.includes('附伤'), idx.anchors.join('/'));
  const entries = [
    { id: 'e_20261027_博德之门3交流群_蒸_0183', text: 'x', t: '', region: 'fact', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'f', line: 1, speaker: '', chat: '' } },
    { id: 'other', text: 'y', t: '', region: 'fact', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'f', line: 2, speaker: '', chat: '' } },
  ] as never[];
  const res = applyHookPins(entries, idx);
  push('命中的标 pinned', (res.entries[0] as { pinned?: boolean }).pinned === true && res.pinned.length === 1, res.pinned.join(','));
  push('没命中的不动', (res.entries[1] as { pinned?: boolean }).pinned === undefined);
  push('不改入参', (entries[0] as { pinned?: boolean }).pinned === undefined);
  return { ok: checks.every((c) => c.pass), checks };
}
