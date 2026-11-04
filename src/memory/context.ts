/**
 * context.ts —— 给召回结果「补线」：时间、说话人、前后各一句。
 *
 * 为什么要它：实战里最常被问的是「昨天谁问的附伤机制」这类**要线和人**的问题，
 * 而条目本身只有 `正文 + file:line`，她拿到后得自己 read_file 到那一行附近再拼。
 * 记忆 md 的每行本来就带时间和说话人（`- 11:55:46 **昵称**：「引用…」正文`），
 * 所以只要把 src.file/src.line 附近几行读出来解析，就能零成本给到「线」。
 *
 * 成本：单文件首次读 + mtime 缓存（最多 40 个文件），命中后每次只解析 3 行。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type CtxLine = { t: string; speaker: string; text: string; line: number };

const MAX_CACHE = 40;
const cache = new Map<string, { mtime: number; lines: string[] }>();

function readLines(file: string): string[] | null {
  try {
    const st = statSync(file);
    const c = cache.get(file);
    if (c && c.mtime === st.mtimeMs) return c.lines;
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    if (cache.size >= MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(file, { mtime: st.mtimeMs, lines });
    return lines;
  } catch {
    return null;
  }
}

/** 清缓存（测试用）。 */
export function resetContextCache(): void {
  cache.clear();
}

/**
 * 解析记忆 md 的一行。退而求其次也认「正文里带时间戳」的旧格式。
 * 认不出（标题、空行、分隔线）返回 null。
 */
export function parseMdLine(raw: string, line: number): CtxLine | null {
  const s = String(raw ?? '').replace(/^\s*[-*]\s*/, '').trim();
  if (!s || s.startsWith('#')) return null;
  const m = /^(\d{1,2}:\d{2}(?::\d{2})?)\s*\*\*(.+?)\*\*\s*[：:]\s*([\s\S]*)$/.exec(s);
  if (!m) return null;
  const text = m[3].replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return { t: m[1], speaker: m[2].trim(), text, line };
}

export type CtxAround = { at?: CtxLine; before: CtxLine[]; after: CtxLine[] };

/**
 * 读 src 指向的那一行及其前后各 N 行（默认 1/1）。
 * 读不到文件/行号越界时返回空壳，不抛错。
 */
export function readContext(
  memoryDir: string,
  src: { file?: string; line?: number } | undefined,
  opts?: { before?: number; after?: number },
): CtxAround {
  const out: CtxAround = { before: [], after: [] };
  const file = String(src?.file ?? '');
  const line = Number(src?.line ?? 0);
  if (!memoryDir || !file || !Number.isFinite(line) || line < 1) return out;
  const lines = readLines(join(memoryDir, file));
  if (!lines || line > lines.length) return out;

  const at = parseMdLine(lines[line - 1], line);
  if (at) out.at = at;

  const wantBefore = Math.max(0, Math.min(3, opts?.before ?? 1));
  const wantAfter = Math.max(0, Math.min(3, opts?.after ?? 1));
  for (let i = line - 2, n = 0; i >= 0 && n < wantBefore; i--) {
    const c = parseMdLine(lines[i], i + 1);
    if (c) {
      out.before.unshift(c);
      n++;
    }
  }
  for (let i = line, n = 0; i < lines.length && n < wantAfter; i++) {
    const c = parseMdLine(lines[i], i + 1);
    if (c) {
      out.after.push(c);
      n++;
    }
  }
  return out;
}

/** 把 ISO 时间缩成 `MM-DD HH:mm`（本地时区），失败返回原串前 16 字符。 */
export function shortWhen(iso: string | undefined): string {
  const s = String(iso ?? '').trim();
  if (!s) return '';
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) return s.slice(0, 16).replace('T', ' ');
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 「有多新」的人话标签（2026-10-29 17:5x，桌宠体验③：结果没有时间远近感）。
 *
 * 她原话：「10-27 的条目和十分钟前的条目并排摆着，全靠我自己看日期猜哪个是刚说的。」
 * 所以给：刚刚 / 今天 HH:mm / 昨天 HH:mm / N天前 / 更早的回到 MM-DD HH:mm。
 */
export function relativeWhen(iso: string | undefined, now = Date.now()): string {
  const s = String(iso ?? '').trim();
  if (!s) return '';
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const n = new Date(now);
  const p = (x: number) => String(x).padStart(2, '0');
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const diff = now - ts;
  if (diff >= 0 && diff < 10 * 60 * 1000) return '刚刚';
  const todayStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (ts >= todayStart) return `今天 ${hhmm}`;
  const days = Math.round((todayStart - dayStart) / 86400000);
  if (days === 1) return `昨天 ${hhmm}`;
  if (days <= 30) return `${days}天前`;
  return shortWhen(iso);
}
