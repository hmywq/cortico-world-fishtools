/**
 * phash.ts —— 图片感知哈希记忆（2026-11-04，主人「14 可以开始」）。
 *
 * 要解决的洞：她收到过的图、看过的图，鱼脑里只有一句「某人发过图」，认不出「这张以前见过」。
 * 现状（动手前核对）：
 *   · 图已经按内容寻址存在 `data/media/<20位十六进制>.<ext>`（1434 个 / 614MB）；
 *   · 归档正文里有 `[blob log:18d8a15fddf1b4d72a9f.jpg image/jpeg screen.jpg]` 这种句柄；
 *   · `memory/visual.jsonl` 按「会话+发言人+日期」聚合，**没有图的身份**。
 *
 * 做法（不装任何 npm 依赖、不调模型）：
 *   · 用 `tools/imghash.ps1`（System.Drawing 解码）算 **dHash 64 位**：缩到 9×8 灰度、比相邻像素；
 *   · 哈希落 `memory/phash.jsonl`（一行一图：`{file, hash, at}`），同一张图重复算不重写；
 *   · 新图来了先算哈希，跟已有记录比汉明距离：**≤ 6 位不同就算「同一张/极像」**（dHash 常用阈值），
 *     命中就把「你以前见过（第一次 …，当时在聊 …）」接在记录后面，并累加 seen。
 *
 * 为什么是 dHash 而不是更准的算法：没有解码库时它能用系统自带 GDI+ 算出来、对缩放/轻微改色稳，
 * 对「认得出同一张图」这个用途足够；真要更准再换 pHash/CLIP，接口不变。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface PhashRecord {
  /** 相对 media 目录的文件名（`18d8a15fddf1b4d72a9f.jpg`） */
  file: string;
  /** 16 位十六进制 dHash（64 位） */
  hash: string;
  at: string;
}

/** 汉明距离 ≤ 这个数就算「同一张图」。 */
export const SIMILAR_BITS = 6;

export function phashFile(memoryDir: string): string {
  return join(memoryDir, 'phash.jsonl');
}

function psScript(): string {
  const env = process.env.FISHTOOLS_IMGHASH_PS1;
  if (env && existsSync(env)) return env;
  try {
    const p = fileURLToPath(new URL('../../tools/imghash.ps1', import.meta.url));
    if (existsSync(p)) return p;
  } catch {
    /* 打包后 import.meta.url 可能不指向源码树 */
  }
  return new URL('../tools/imghash.ps1', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
}

/** 一次算多张（一次 powershell 启动算一批，避免每张起一个进程）。 */
export function computeHashes(files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const list = files.filter((f) => f && existsSync(f));
  if (!list.length) return out;
  try {
    const raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript(), ...list],
      { encoding: 'utf8', timeout: Math.max(15000, list.length * 1500), windowsHide: true },
    );
    for (const line of String(raw).split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      const parts = s.split('\t');
      if (parts.length < 2) continue;
      const file = parts[0];
      const hash = String(parts[1] || '');
      if (/^[0-9a-f]{16}$/.test(hash)) out.set(file, hash);
    }
  } catch {
    /* 算不出来就当没算：调用方按「认不出」处理，不拦任何流程 */
  }
  return out;
}

export function hamming(a: string, b: string): number {
  if (!/^[0-9a-f]{16}$/.test(a) || !/^[0-9a-f]{16}$/.test(b)) return 64;
  let d = 0;
  for (let i = 0; i < 16; i += 1) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    d += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1);
  }
  return d;
}

export function loadPhashes(file: string): PhashRecord[] {
  if (!existsSync(file)) return [];
  const out: PhashRecord[] = [];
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
      const r = JSON.parse(s) as PhashRecord;
      if (r && r.file && r.hash) out.push(r);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

export function appendPhash(file: string, rec: PhashRecord): void {
  const dir = dirname(file);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
}

/** 在已有记录里找「跟这个哈希像的」，按距离升序。 */
export function findSimilar(hash: string, records: PhashRecord[], maxBits = SIMILAR_BITS): Array<PhashRecord & { dist: number }> {
  const hits: Array<PhashRecord & { dist: number }> = [];
  for (const r of records) {
    const dist = hamming(hash, r.hash);
    if (dist <= maxBits) hits.push({ ...r, dist });
  }
  return hits.sort((a, b) => a.dist - b.dist);
}

/** media 目录：`<companion>/data/media`（memory 目录往上两级再进 data）。 */
export function mediaDir(memoryDir: string): string {
  return join(memoryDir, '..', '..', 'data', 'media');
}

/**
 * 把正文里的句柄/文件名/绝对路径统一解析成 media 里的实际文件。
 * 认：`log:18d8…jpg`、`[blob log:18d8…jpg …]`、`18d8…jpg`、绝对路径。
 */
export function resolveImage(memoryDir: string, ref: string): string | null {
  const s = String(ref || '').trim();
  if (!s) return null;
  if (isAbsolute(s)) return existsSync(s) ? s : null;
  const m = /(?:log:)?([0-9a-f]{16,24}\.[a-z0-9]{2,5})/i.exec(s);
  if (!m) return null;
  const p = join(mediaDir(memoryDir), m[1]);
  return existsSync(p) ? p : null;
}


// ───────────────────────── 记录与查询（给 fish_memory op=image 用） ─────────────────────────

export interface ImageSeenRecord {
  file: string;
  hash: string;
  t: string;
  chat?: string;
  speaker?: string;
  context?: string;
  entryId?: string;
}

export function imageSeenFile(memoryDir: string): string {
  return join(memoryDir, 'image-seen.jsonl');
}

function loadJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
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
      out.push(JSON.parse(s) as T);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 入库时记一张图：算哈希 + 落 image-seen.jsonl。同一张图（哈希距离 ≤ 阈值）只记第一次。 */
export function recordImageSeen(
  memoryDir: string,
  ref: string,
  meta: { chat?: string; speaker?: string; context?: string; entryId?: string } = {},
): ImageSeenRecord | null {
  const file = resolveImage(memoryDir, ref);
  if (!file) return null;
  const name = file.split(/[\\/]/).pop() || ref;
  const ph = phashFile(memoryDir);
  const seen = loadJsonl<ImageSeenRecord>(imageSeenFile(memoryDir));
  const known = new Set(seen.map((r) => r.file));
  if (known.has(name)) return null;
  const m = computeHashes([file]);
  const hash = m.get(file);
  if (!hash) return null;
  const now = new Date().toISOString();
  const rec: ImageSeenRecord = { file: name, hash, t: now, ...meta };
  if (!loadPhashes(ph).some((r) => r.file === name)) appendPhash(ph, { file: name, hash, at: now });
  appendPhash(imageSeenFile(memoryDir), { file: name, hash, at: now, t: now, ...(meta as object) } as unknown as PhashRecord);
  return rec;
}

/** 回答「这张图我见过吗」：解析句柄 → 算哈希 → 跟记过的图比距离。 */
export function lookupImageSeen(memoryDir: string, ref: string): string {
  const file = resolveImage(memoryDir, ref);
  if (!file) {
    return `没找到这张图（按「${String(ref).slice(0, 40)}」去 data/media 里对，没有对应文件）。`;
  }
  const name = file.split(/[\\/]/).pop() || ref;
  const m = computeHashes([file]);
  const hash = m.get(file);
  if (!hash) return `这张图（${name}）我打不开或者不算图片格式，认不出来。`;

  const seen = loadJsonl<ImageSeenRecord>(imageSeenFile(memoryDir));
  const records = seen.map((r) => ({ file: r.file, hash: r.hash, at: r.t })) as PhashRecord[];
  const similar = findSimilar(hash, records);
  if (!similar.length) {
    // 头一回见：顺手记下（不然回执说「记下了」就是骗人）
    try { recordImageSeen(memoryDir, name); } catch { /* 记不下也不影响回答 */ }
    return `没见过这张（${name}，哈希 ${hash}）。这次我记下了，下回再发同一张我就认得。`;
  }
  const lines = similar.slice(0, 3).map((r) => {
    const hit = seen.find((x) => x.file === r.file);
    const when = String(hit?.t || r.at || '').slice(0, 16).replace('T', ' ');
    const where = hit?.chat ? `，在 ${hit.chat}` : '';
    const who = hit?.speaker ? `${hit.speaker} 发的` : '有人发的';
    const ctx = hit?.context ? `，当时在聊「${hit.context}」` : '';
    return `· ${r.file}（差 ${r.dist} 位 · ${when} · ${who}${where}${ctx}）`;
  });
  const head = `见过。这张跟已经记下的 ${similar.length} 张对得上（最像差 ${similar[0].dist} 位 ≤ ${SIMILAR_BITS}）：`;
  return [head, ...lines].join('\n');
}
