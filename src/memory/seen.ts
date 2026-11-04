/**
 * seen.ts —— 见闻层（2026-10-31 主人「要有个统一的地方把数据汇起来」）
 *
 * B站/星邮/浏览器图片/生态箱/桌宠屏幕看到的东西，现在全撒了看完不留，只有 QQ 原话进鱼脑。
 * 见闻层把它们汇起来：一行一条 {ts, source, ref, what, mine}。
 *
 *   ts     时间（ISO）
 *   source qq / starpost / bilibili / douyin / browser / terrarium / desktop
 *   ref    引用（B站 BV 号、帖子 id、图片路径、网页 URL…）
 *   what   一行摘要（看见了什么，不是原文摘抄）
 *   mine   她当时的反应原话（可附识海指针 fish:<id>，别只存链接）
 *   pointer 可选的识海指针（她写识海点后拿到的 fish:<id>，戳到她的那笔）
 *
 * 分寸（桌宠定）：不全量录音。逛完一段她自己写一笔，没意思就不写。
 * 纯本地零模型、前缀不增加、全按需查。
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Entry } from './store.ts';

export type SeenRow = {
  ts: string;
  source: string;
  ref: string;
  what: string;
  mine: string;
  pointer?: string;
};

const SOURCES = ['qq', 'starpost', 'bilibili', 'douyin', 'browser', 'terrarium', 'desktop'];

export function seenFile(memDir: string): string {
  return join(memDir, 'seen.jsonl');
}

/** 追加一行（append-only，不修改已有行）。 */
export function appendSeen(memDir: string, row: SeenRow): { ok: boolean; error?: string } {
  if (!SOURCES.includes(String(row.source ?? ''))) {
    return { ok: false, error: `source 必须是 ${SOURCES.join('/')} 之一` };
  }
  if (!String(row.what ?? '').trim()) return { ok: false, error: 'what 不能为空（一句话说看见了什么）' };
  try {
    const line = JSON.stringify({
      ts: row.ts || new Date().toISOString(),
      source: String(row.source),
      ref: String(row.ref ?? '').trim(),
      what: String(row.what).trim(),
      mine: String(row.mine ?? '').trim(),
      ...(row.pointer ? { pointer: String(row.pointer).trim() } : {}),
    });
    appendFileSync(seenFile(memDir), line + '\n', 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `写入失败：${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 读全部（坏行跳过）。 */
export function loadSeen(memDir: string): SeenRow[] {
  try {
    if (!existsSync(seenFile(memDir))) return [];
    return readFileSync(seenFile(memDir), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l) as SeenRow;
        } catch {
          return null;
        }
      })
      .filter((x): x is SeenRow => !!x && typeof x.what === 'string');
  } catch {
    return [];
  }
}

/** 按 source / 某一天 列出（倒序，最新在前）。 */
export function listSeen(memDir: string, opts: { source?: string; day?: string } = {}): SeenRow[] {
  const rows = loadSeen(memDir).reverse();
  return rows.filter((r) => {
    if (opts.source && String(r.source) !== opts.source) return false;
    if (opts.day && String(r.ts ?? '').slice(0, 10) !== opts.day) return false;
    return true;
  });
}

/** 按关键词搜（what/mine/ref 任一命中）。 */
export function searchSeen(memDir: string, q: string): SeenRow[] {
  const words = String(q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return loadSeen(memDir).reverse().filter((r) => {
    const hay = [r.what, r.mine, r.ref].join(' ').toLowerCase();
    return words.some((w) => w && hay.includes(w));
  });
}

function localDay(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 渲染（工具回执）。 */
export function renderSeen(rows: SeenRow[], head: string): string {
  if (!rows.length) return `${head}：没有记录。`;
  const NL = String.fromCharCode(10);
  const lines = [`${head}（${rows.length} 条，倒序）：`];
  for (const r of rows.slice(0, 30)) {
    const day = String(r.ts ?? '').slice(5, 16);
    const mine = r.mine ? `｜我的反应：${r.mine}` : '';
    const ptr = r.pointer ? `（${r.pointer}）` : '';
    lines.push(`  ${day} [${r.source}] ${r.what}${mine}${ptr}`);
    if (r.ref) lines.push(`      出处｜${r.ref}`);
  }
  if (rows.length > 30) lines.push(`  …还有 ${rows.length - 30} 条`);
  return lines.join(NL);
}

/** 今天看了几件（供节拍提醒扫「读过但见闻层没有」判据用）。 */
export function seenTodayCount(memDir: string): number {
  return listSeen(memDir, { day: localDay() }).length;
}

/**
 * 自动灌（只读工具跑完后自动落一行）：同 source+ref 已存在就跳过，不重复灌。
 * mine 一律留空 —— 感受只能她自己写，不许替写（主人认这条）。
 */
export function appendSeenAuto(
  memDir: string,
  row: { source: string; ref: string; what: string },
): { ok: boolean; added: boolean; error?: string } {
  const ref = String(row.ref ?? '').trim();
  const what = String(row.what ?? '').trim();
  if (!SOURCES.includes(String(row.source ?? ''))) {
    return { ok: false, added: false, error: `source 必须是 ${SOURCES.join('/')} 之一` };
  }
  if (!what) return { ok: false, added: false, error: 'what 不能为空' };
  const dup = loadSeen(memDir).some((r) => r.source === row.source && String(r.ref ?? '') === ref);
  if (dup) return { ok: true, added: false };
  const r = appendSeen(memDir, { ts: new Date().toISOString(), source: row.source, ref, what, mine: '' });
  return { ...r, added: r.ok };
}

/**
 * 找「还没补感受」的行（自动灌了、mine 还空着的），供节拍提醒带线索。
 * 判据：mine 空，且同一 source+ref 没有任何一行已经补过 mine（补 = 再 write 一次带 mine）。
 */
export function unfilledSeen(memDir: string): SeenRow[] {
  const rows = loadSeen(memDir);
  const filled = new Set(rows.filter((r) => String(r.mine ?? '').trim()).map((r) => `${r.source}|${String(r.ref ?? '')}`));
  return rows.reverse().filter((r) => !String(r.mine ?? '').trim() && !filled.has(`${r.source}|${String(r.ref ?? '')}`));
}

/** 反向查：见闻里哪些行挂了某识海指针（pointer 接受 fish:<id> 或 #短码）。 */
export function seenByPointer(memDir: string, pointer: string): SeenRow[] {
  const p = String(pointer ?? '').trim();
  if (!p) return [];
  const norm = (x: string) => x.replace(/^fish:/i, '').toLowerCase();
  return loadSeen(memDir).reverse().filter((r) => r.pointer && norm(String(r.pointer)) === norm(p));
}

/**
 * 按 source 计数（供 fish_shihai(action="seen") stats 用，也方便看哪一路一直空着）。
 * bySource 里所有合法 source 都占一个键（0 也列出）。
 */
export function seenStats(memDir: string): { total: number; bySource: Record<string, number> } {
  const rows = loadSeen(memDir);
  const bySource: Record<string, number> = {};
  for (const s of SOURCES) bySource[s] = 0;
  for (const r of rows) {
    const s = String(r.source ?? '');
    if (SOURCES.includes(s)) bySource[s] = (bySource[s] || 0) + 1;
  }
  return { total: rows.length, bySource };
}

/**
 * 见闻 → 长期记忆条目（2026-10-31 主人第四个需求：见闻层也要入 entries）。
 *
 * 主人的原话是「见闻也要入 entries，每条必须带来源 source + ref，而且和『谁说了什么』
 * 这条线严格区分（见闻不是谁说的，不能混成 speaker 的话）」。所以这里**不借用任何人的身份**：
 *
 *   region   = 'seen'            —— 新归属，不落 fact/episode，免得跟「谁说了什么」混在同一池
 *   src.chat = `seen:<source>`   —— 场子键是「见闻这一路」，与 private:/group: 完全不同命名空间，
 *                                   privacy.ts 的 scopeKeyOf 会当成一个命名空间名，
 *                                   ⇒ 见闻**永远**不会以某个人的原话身份出现在群里/私聊里
 *   src.spk  → src.speaker = '见闻'（固定串，不是人）+ src.source + src.ref（必带）
 *   text     = `【见闻·<source>】<what>｜我当时：<mine>｜指针：<fish:…>`
 *
 * 幂等：id 用**内容哈希**（source|ref|what|mine），重复扫同一行只会得到同一个 id，
 * appendEntries 见到同 id 直接跳过；她后来补写 mine 会是一行新记录、得到新 id，
 * 那条「补了感受」的**新内容**因此不会被她自己早先那条吞掉（不硬丢，只增）。
 * 行尾 `src.file='seen.jsonl'` + `line=<物理行号>` 保证能回到原文。
 *
 * @param memDir 记忆目录（`.../workspace/memory`）
 * @param opts.fromRow 只看物理行号 > 这个值的行（水位，调用方用返回值 `maxLine` 推进）
 * @param opts.batch   batch 标签（默认 `seen-ingest`）
 * @returns entries 新条目；maxLine 这次扫到的最大物理行号；scanned 有效行数
 */
export function entriesFromSeen(
  memDir: string,
  opts: { fromRow?: number; batch?: string } = {},
): { entries: Entry[]; maxLine: number; scanned: number } {
  const fromRow = Math.max(0, Number(opts.fromRow ?? 0) || 0);
  const file = seenFile(memDir);
  const empty = { entries: [] as Entry[], maxLine: fromRow, scanned: 0 };
  if (!existsSync(file)) return empty;
  let lines: string[] = [];
  try {
    lines = readFileSync(file, 'utf8').split(/\r?\n/);
  } catch {
    return empty;
  }
  const batch = String(opts.batch ?? '').trim() || 'seen-ingest';
  // id → 条目：同 id 的后一行**覆盖**前一行（取最后写的那版：她后来补了 mine / 挂了指针，以新为准）。
  // 自动灌（appendSeenAuto）偶尔会把同一件见闻隔几分钟再写一次，这里并成一条，不造重复行。
  const byId = new Map<string, Entry>();
  let maxLine = fromRow;
  let scanned = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    if (!rawLine || !rawLine.trim()) continue;
    if (lineNo <= fromRow) continue;
    maxLine = Math.max(maxLine, lineNo);
    let row: SeenRow;
    try {
      row = JSON.parse(rawLine) as SeenRow;
    } catch {
      continue; // 坏行跳过（不回写、不改文件）
    }
    const source = String(row.source ?? '').trim();
    const what = String(row.what ?? '').trim();
    if (!what) continue; // 没写看见什么 = 没内容可记
    const mine = String(row.mine ?? '').trim();
    const pointer = String(row.pointer ?? '').trim();
    // ref 必须带：她没填就落到「文件#行号」，至少能回到那一笔
    const ref = String(row.ref ?? '').trim() || `seen.jsonl#${lineNo}`;
    const tsRaw = String(row.ts ?? '').trim();
    const dayCompact = (/^\d{4}-\d{2}-\d{2}/.test(tsRaw) ? tsRaw.slice(0, 10) : localDay()).replace(/-/g, '');
    const sourceSlug = (source || 'unknown').replace(/[^\w-]+/g, '_').slice(0, 12);
    const hash = createHash('sha1').update(`${source}|${ref}|${what}|${mine}`).digest('hex').slice(0, 10);
    const id = `s_${dayCompact}_${sourceSlug}_${hash}`;
    scanned += 1;
    const parts = [`【见闻·${source || 'unknown'}】${what.slice(0, 300)}`];
    if (mine) parts.push(`我当时：${mine.slice(0, 200)}`);
    if (pointer) parts.push(`指针：${pointer}`);
    byId.set(id, {
      id,
      text: parts.join('｜'),
      t: tsRaw || new Date().toISOString(),
      region: 'seen',
      tags: ['见闻', source || 'unknown'],
      level: 'normal',
      weight: 1,
      valence: 0,
      hits: 0,
      lastHitAt: '',
      invalid: false,
      vec: [],
      batch,
      src: {
        file: 'seen.jsonl',
        line: lineNo,
        speaker: '见闻',
        chat: `seen:${source || 'unknown'}`,
        source: source || 'unknown',
        ref,
      },
    });
  }
  return { entries: [...byId.values()], maxLine, scanned };
}
