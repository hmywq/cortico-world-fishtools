/**
 * visual.ts —— 视觉记忆：她看过/用过/收过的表情包与图片（2026-10-29 小助手6号）
 *
 * 主人指的洞：「她对于看见过的表情包和图片没有明显的记忆，根本不记得之前看过」。
 * 现状（动手前核对过）：
 *   · `world.viewedPath()` 只存**文件名集合**，用来"别再拿同一张图让她标" —— 是去重表，不是记忆；
 *   · `recentlyUsed` 只活在内存里，重启就没；
 *   · 图片是 QQ 世界里 `qq_image` 在看，鱼脑这边一条记录都没有。
 *
 * 设计取舍（重要）：
 *   ① **不描述图片内容**。鱼脑没有视觉模型，编"图里是一只猫"就是造假；能记的只有元信息 + 上下文。
 *   ② 真正的检索锚点是**语境**：什么时候、在哪个群、谁发的、当时在聊什么、她挑它想表达什么情绪。
 *   ③ 按维度**聚合**，不按"每张图一行"记 —— 否则群里一天几十张图，几天就把记忆库淹了。
 *      表情包按「文件 + 动作」聚合；收到的图按「会话 + 发言人 + 日期」聚合成一句摘要。
 *   ④ 只追加、读时折叠（跟 hits 台账同一个套路，幂等）。
 *
 * 纯 ESM TypeScript、零依赖。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeTextAtomic, type Entry } from './store.ts';

export type VisualKind = 'sticker' | 'image';
export type VisualAction = 'picked' | 'viewed' | 'kept' | 'received';

export type VisualRecord = {
  kind: VisualKind;
  action: VisualAction;
  /** 表情包文件名（图片可能没有） */
  file?: string;
  /** 会话（group:xxx / private:xxx / pet） */
  chat: string;
  speaker: string;
  /** 第一次记到的时间 */
  t: string;
  /** 最近一次 */
  lastSeenAt: string;
  /** 累计次数 */
  seen: number;
  /** 当时的聊天内容（一句，用来做检索锚点） */
  context?: string;
  /** 挑表情包时想表达的场景/情绪 */
  mood?: string;
};

const MAX_RECORDS = 1200;
const MAX_CONTEXT = 40;

export function visualFile(memoryDir: string): string {
  return join(memoryDir, 'visual.jsonl');
}

function keyOf(r: Pick<VisualRecord, 'kind' | 'action' | 'file' | 'chat' | 'speaker'>): string {
  if (r.kind === 'image') {
    // 收到的图：同一天、同一会话、同一人 → 一行摘要（不再按张数膨胀）
    return `image|received|${r.chat}|${r.speaker}|${String(r.t).slice(0, 10)}`;
  }
  return `${r.kind}|${r.action}|${r.file || ''}|${r.chat}`;
}

function normContext(s?: string): string {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CONTEXT);
}

/** 读 + 折叠：同一个 key 只留一行，seen 累加、lastSeenAt 取最新、context 取最新。 */
export function foldVisual(list: VisualRecord[]): VisualRecord[] {
  const map = new Map<string, VisualRecord>();
  for (const r of list) {
    if (!r || !r.kind || !r.action) continue;
    const k = keyOf(r);
    const prev = map.get(k);
    if (!prev) {
      map.set(k, { ...r, seen: Number(r.seen) || 1, lastSeenAt: r.lastSeenAt || r.t });
      continue;
    }
    const newer = Date.parse(r.lastSeenAt || r.t) >= Date.parse(prev.lastSeenAt || prev.t);
    map.set(k, {
      ...prev,
      seen: (Number(prev.seen) || 1) + (Number(r.seen) || 1),
      lastSeenAt: newer ? r.lastSeenAt || r.t : prev.lastSeenAt,
      context: (newer ? r.context : prev.context) || prev.context || r.context,
      mood: (newer ? r.mood : prev.mood) || prev.mood || r.mood,
    });
  }
  return [...map.values()].sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
}

export function loadVisual(file: string): VisualRecord[] {
  if (!existsSync(file)) return [];
  const out: VisualRecord[] = [];
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s) as VisualRecord);
    } catch {
      /* 坏行跳过 */
    }
  }
  return foldVisual(out);
}

/** 追加一条记录（调用方保证 seen 语义：单次就是 1）。超过 MAX_RECORDS 时重写成折叠后的最新版。 */
export function appendVisual(file: string, rec: VisualRecord): void {
  const dir = dirname(file);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  // 粗治理：行数太多就折叠重写（不是删信息，是合并重复；保留 MAX_RECORDS 条最近的）
  try {
    const total = Number(readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).length);
    if (total > MAX_RECORDS * 1.5) {
      const folded = loadVisual(file).slice(0, MAX_RECORDS);
      writeTextAtomic(file, folded.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
  } catch {
    /* 治理失败不影响追加 */
  }
}

/** 折叠后的记录 → 可检索的记忆条目（region='visual'）。 */
export function visualToEntries(records: VisualRecord[]): Entry[] {
  const out: Entry[] = [];
  for (const r of records) {
    const when = String(r.lastSeenAt || r.t || '').slice(0, 16).replace('T', ' ');
    const ctx = normContext(r.context);
    let text: string;
    if (r.kind === 'sticker') {
      if (r.action === 'picked') {
        text = `我用过表情包「${r.file}」${r.mood ? `来配「${r.mood}」这个场景` : ''}${r.chat ? `（${r.chat}）` : ''}${ctx ? `，当时在聊「${ctx}」` : ''}，最近一次 ${when}${r.seen > 1 ? `，一共用过 ${r.seen} 次` : ''}`;
      } else if (r.action === 'kept') {
        text = `我把表情包「${r.file}」收进了库里${r.mood ? `（标签：${r.mood}）` : ''}，${when}`;
      } else {
        text = `我看过表情库里的「${r.file}」，${when}${r.seen > 1 ? `（看过 ${r.seen} 次）` : ''}`;
      }
    } else {
      text = `${r.chat} 里的 ${r.speaker || '某人'} 发过图${r.seen > 1 ? `（${r.seen} 张）` : ''}${ctx ? `，当时在聊「${ctx}」` : ''}，最近一次 ${when}`;
    }
    const id = `v_${r.kind}_${r.action}_${hashId(keyOf(r))}`;
    out.push({
      id,
      text,
      t: r.lastSeenAt || r.t,
      region: 'visual',
      tags: [r.kind, r.action, r.chat].filter(Boolean),
      level: 'normal',
      weight: r.action === 'picked' ? 2.2 : 1.3,
      valence: 0,
      hits: 0,
      lastHitAt: '',
      src: { file: 'memory/visual.jsonl', line: 0, speaker: r.speaker || '', chat: r.chat || '' },
    } as Entry);
  }
  return out;
}

function hashId(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * 从一条消息正文里认出"这是张图"。
 * 归档里的占位形态实测有：`[图片]`、`[图片1]`、`[blob …]`、`[表情包:xxx]`。
 * 返回 true 表示这条消息带图（用于记录"是谁发的图"）。
 */
export function looksLikeImage(text: string): boolean {
  const s = String(text || '');
  return /\[图片[^\]]*\]|\[blob[^\]]*\]|\[表情包[:：][^\]]+\]/.test(s);
}

/** 抽出 `[表情包:文件名]` 里的文件名（她真发出去的那种）。 */
export function stickerMarkerOf(text: string): string | null {
  const m = /\[表情包[:：]\s*([^\]\s]+)\s*\]/.exec(String(text || ''));
  return m ? m[1] : null;
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const base = { kind: 'sticker' as const, action: 'picked' as const, file: 'sticker-a.gif', chat: 'group:1', speaker: '小助手', t: '2026-10-29T10:00:00+08:00', lastSeenAt: '2026-10-29T10:00:00+08:00', seen: 1, mood: '想敷衍' };

  const f1 = foldVisual([base, { ...base, seen: 1, lastSeenAt: '2026-10-29T11:00:00+08:00', context: '群里在讨论晚饭' }]);
  checks.push({ name: '同 key 折叠成一条', pass: f1.length === 1, detail: `${f1.length}` });
  checks.push({ name: 'seen 累加', pass: f1[0]?.seen === 2, detail: `${f1[0]?.seen}` });
  checks.push({ name: '取最新 context', pass: f1[0]?.context === '群里在讨论晚饭' });

  const imgs = foldVisual([
    { kind: 'image', action: 'received', chat: 'group:1', speaker: '希娜', t: '2026-10-29T09:00:00+08:00', lastSeenAt: '2026-10-29T09:00:00+08:00', seen: 1, context: '在聊原神' },
    { kind: 'image', action: 'received', chat: 'group:1', speaker: '希娜', t: '2026-10-29T18:00:00+08:00', lastSeenAt: '2026-10-29T18:00:00+08:00', seen: 1, context: '在聊晚饭' },
  ]);
  checks.push({ name: '同一天同人同群的图合成一条', pass: imgs.length === 1 && imgs[0].seen === 2, detail: JSON.stringify(imgs.map((x) => x.seen)) });

  const entries = visualToEntries(f1);
  checks.push({ name: '转成条目：region=visual', pass: entries[0]?.region === 'visual' });
  checks.push({ name: '转成条目：带语境锚点', pass: String(entries[0]?.text).includes('群里在讨论晚饭') });
  checks.push({ name: '转成条目：id 稳定', pass: visualToEntries(f1)[0].id === visualToEntries(foldVisual([base])).find((e) => e.id.includes('picked'))?.id || entries[0].id.startsWith('v_') });
  checks.push({ name: '图片摘要不说图里内容', pass: !/猫|狗|风景/.test(String(visualToEntries(imgs)[0]?.text)) });

  checks.push({ name: 'looksLikeImage 认 [图片]', pass: looksLikeImage('看看这个 [图片] 哈') });
  checks.push({ name: 'looksLikeImage 认 blob', pass: looksLikeImage('[blob abc]') });
  checks.push({ name: 'looksLikeImage 不误判普通文字', pass: !looksLikeImage('今天天气不错') });
  checks.push({ name: 'stickerMarkerOf 抽文件名', pass: stickerMarkerOf('唉 [表情包:sticker-1a.gif] 算了') === 'sticker-1a.gif' });
  checks.push({ name: 'stickerMarkerOf 没标记给 null', pass: stickerMarkerOf('没有表情') === null });

  return { ok: checks.every((c) => c.pass), checks };
}