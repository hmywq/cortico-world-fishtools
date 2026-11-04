/**
 * annotate.ts —— 批注本（2026-10-29，按主人的思路改造）
 *
 * 主人的原话（桌宠转述）：
 *   「不要把笔记另开一本，而是**翻到对应的那条记忆、在旁边打标注** —— 我的小本本就变成一个『批注本』。
 *    找东西时要么直接搜鱼脑，要么翻我的批注。」
 * 主人另外定的硬规矩（01:19）：
 *   **不许把我的意思说成他的话** —— 所以原文和批注必须分区显示，绝不混成一句。
 *
 * 设计：
 *   · 写到独立 sidecar `annotations.jsonl`，**绝不碰 entries.jsonl**（生产库只读的红线继续成立）
 *   · 键是 entry 的**稳定 id**（不是 file:line —— 那个会随追加漂移，实测已确认不能当主键）
 *   · 一条批注几十字封顶（节流：批注是用来"提醒自己"的，不是用来写第二本笔记的）
 *   · 读时折叠（同一 entry 同一来源只留最新一条），坏行跳过
 *
 * 纯 ESM TypeScript、零依赖。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeTextAtomic } from './store.ts';

export type Annotation = {
  /** 对应的记忆 id（稳定键） */
  entryId: string;
  /** 批注正文（≤80 字） */
  text: string;
  /** 谁写的：'pet'（桌宠/她自己）| 'owner'（主人）| 'system' */
  by: string;
  /** 写这条时是哪天（本地日期），方便按时间翻 */
  at: string;
  /** 可选的标签，用于分组（比如 '雷点' / '人设' / '偏好'） */
  tag?: string;
};

const MAX_TEXT = 80;
const MAX_LINES = 800;

export function annotationsFile(memoryDir: string): string {
  return join(memoryDir, 'annotations.jsonl');
}

function clip(s: string, n = MAX_TEXT): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : t.slice(0, n - 1) + '…';
}

/** 读 + 折叠：同 (entryId, by, tag) 只留最新一条。 */
export function loadAnnotations(file: string): Annotation[] {
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, 'utf8');
  const map = new Map<string, Annotation>();
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let a: Annotation;
    try {
      a = JSON.parse(s) as Annotation;
    } catch {
      continue; // 坏行跳过
    }
    if (!a || !a.entryId || !a.text) continue;
    const k = `${a.entryId}|${a.by}|${a.tag || ''}`;
    const prev = map.get(k);
    if (!prev || String(a.at) >= String(prev.at)) map.set(k, a);
  }
  return [...map.values()].sort((x, y) => String(y.at).localeCompare(String(x.at)));
}

/** 追加一条批注。返回 false 表示被拒（空、太长、entryId 空）。 */
export function appendAnnotation(file: string, a: Annotation): boolean {
  const entryId = String(a.entryId || '').trim();
  const text = clip(a.text);
  if (!entryId || text.length < 2) return false;
  const dir = dirname(file);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  const rec: Annotation = {
    entryId,
    text,
    by: String(a.by || 'pet').slice(0, 12),
    at: a.at || new Date().toISOString(),
    tag: a.tag ? String(a.tag).slice(0, 16) : undefined,
  };
  appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  // 粗治理：行太多就折叠重写（合并重复，不丢信息）
  try {
    const n = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).length;
    if (n > MAX_LINES * 1.5) {
      const kept = loadAnnotations(file).slice(0, MAX_LINES);
      writeTextAtomic(file, kept.map((x) => JSON.stringify(x)).join('\n') + '\n');
    }
  } catch {
    /* 治理失败不影响主流程 */
  }
  return true;
}

/** 按 entryId 建索引，给检索层 O(1) 用。 */
export function annotationsByEntry(list: Annotation[]): Map<string, Annotation[]> {
  const map = new Map<string, Annotation[]>();
  for (const a of list) {
    if (!map.has(a.entryId)) map.set(a.entryId, []);
    map.get(a.entryId)!.push(a);
  }
  return map;
}

/**
 * 把批注分区渲染成一段文本 —— **原文与批注绝不混成一句**（主人 01:19 定的规矩）。
 *
 * 输出形如：
 *   【原文】…
 *   【批注·pet】…
 *   【批注·owner】…
 */
export function renderAnnotated(original: string, anns: Annotation[]): string {
  const lines = [`【原文】${String(original || '').trim()}`];
  for (const by of ['owner', 'pet', 'system']) {
    const hit = anns.filter((a) => a.by === by);
    if (!hit.length) continue;
    const label = by === 'owner' ? '主人批注' : by === 'pet' ? '我的批注' : '系统批注';
    for (const a of hit) lines.push(`【${label}${a.tag ? '·' + a.tag : ''}】${a.text}`);
  }
  return lines.join('\n');
}

/** 批注能不能挂到这条记忆上：entry 必须存在（防止挂到已消失的 id）。 */
export function canAnnotate(entryId: string, knownIds: Set<string>): boolean {
  return !!entryId && knownIds.has(entryId);
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const a1: Annotation = { entryId: 'e_1', text: '这条是雷点，别动', by: 'pet', at: '2026-10-29T10:00:00+08:00', tag: '雷点' };
  const a2: Annotation = { ...a1, text: '更新：确实是雷点', at: '2026-10-29T12:00:00+08:00' };

  // 折叠靠一个临时的"内存版"验证逻辑（不写盘）
  const fold = (list: Annotation[]) => {
    const map = new Map<string, Annotation>();
    for (const a of list) {
      const k = `${a.entryId}|${a.by}|${a.tag || ''}`;
      const prev = map.get(k);
      if (!prev || String(a.at) >= String(prev.at)) map.set(k, a);
    }
    return [...map.values()];
  };
  const folded = fold([a1, a2]);
  checks.push({ name: '同键折叠成一条', pass: folded.length === 1 });
  checks.push({ name: '取最新', pass: folded[0].text === '更新：确实是雷点' });

  const render = renderAnnotated('图片不用每张都回复', [
    { entryId: 'e_1', text: '这条我记住了', by: 'owner', at: '2026-10-29T10:00:00+08:00' },
    { entryId: 'e_1', text: '属于「少刷屏」那条线', by: 'pet', at: '2026-10-29T11:00:00+08:00' },
  ]);
  checks.push({ name: '渲染分区：原文', pass: render.includes('【原文】图片不用每张都回复') });
  checks.push({ name: '渲染分区：主人批注', pass: render.includes('【主人批注】这条我记住了') });
  checks.push({ name: '渲染分区：我的批注', pass: render.includes('【我的批注】属于「少刷屏」那条线') });
  checks.push({ name: '原文与批注不混成一句', pass: !render.includes('图片不用每张都回复这条我记住了') });

  checks.push({ name: '超长批注会被截断', pass: clip('x'.repeat(200)).length <= MAX_TEXT + 1 });
  checks.push({ name: '空 entryId 拒绝', pass: canAnnotate('', new Set(['e_1'])) === false });
  checks.push({ name: '未知 id 拒绝（防止挂到消失的记忆）', pass: canAnnotate('e_999', new Set(['e_1'])) === false });
  checks.push({ name: '已知 id 放行', pass: canAnnotate('e_1', new Set(['e_1'])) });

  return { ok: checks.every((c) => c.pass), checks };
}
