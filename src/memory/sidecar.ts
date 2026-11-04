import {
  existsSync,
  readFileSync,
  appendFileSync,
  writeFileSync,
  copyFileSync,
  readdirSync,
  unlinkSync,
  mkdirSync,
  statSync,
  renameSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/** 只保留最近 keep 份 `.bak-*`，其余删除（防备份无限增长）。失败静默。 */
function pruneBackups(file: string, keep = 3): void {
  try {
    // 2026-11-03 修：Windows 路径是反斜杠，原来只找 '/' -> lastIndexOf 返回 -1 ->
    // dir 变成 '.'、base 变成整条路径 -> startsWith 永远不命中 -> 备份从不清。
    const sep = Math.max(file.lastIndexOf('/'), file.lastIndexOf(String.fromCharCode(92)));
    const dir = file.slice(0, sep + 1) || '.';
    const base = file.slice(sep + 1);
    const cands = readdirSync(dir).filter((n) => n.startsWith(base + '.bak-')).sort();
    for (const n of cands.slice(0, Math.max(0, cands.length - keep))) {
      try { unlinkSync(dir + n); } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
}


/**
 * sidecar.ts —— 统一的小型旁路数据文件读写（2026-10-30 深夜，Lead）
 *
 * 为什么单独抽出来：
 *   今天新增了三个 sidecar（`emotions.jsonl` / `vectors.jsonl` / `provenance.jsonl`），
 *   每个都自己写一套「读+缓存+备份+原子写」，迟早漂成三份不一致的实现。
 *   这里给一套最小的、带备份的、带 mtime 缓存的实现，所有 sidecar 共用。
 *
 * 红线：
 *   · **只碰 sidecar 文件，绝不写 entries.jsonl**（今天吃过"入库口径不一致"的亏）
 *   · 写之前先备份（`.bak-<时间戳>`）；追加是安全的（不覆盖旧行）
 *   · 读失败/文件不存在 → 返回空，不抛错（旁路数据坏了不能影响主流程）
 */

export type SidecarRow = Record<string, unknown> & { id?: string };

const cache = new Map<string, { mtimeMs: number; rows: SidecarRow[] }>();

/** 读 sidecar（带 mtime 缓存）。文件不存在/坏行一律跳过，不抛错。 */
export function readSidecar(file: string): SidecarRow[] {
  try {
    if (!existsSync(file)) return [];
    const mtimeMs = statSync(file).mtimeMs;
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.rows;
    const rows: SidecarRow[] = [];
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const v = JSON.parse(t) as SidecarRow;
        if (v && typeof v === 'object') rows.push(v);
      } catch {
        /* 坏行跳过 */
      }
    }
    cache.set(file, { mtimeMs, rows });
    return rows;
  } catch {
    return [];
  }
}

/** 按 id 建索引。 */
export function sidecarById(file: string): Map<string, SidecarRow> {
  const m = new Map<string, SidecarRow>();
  for (const r of readSidecar(file)) {
    if (r && typeof r.id === 'string') m.set(r.id, r);
  }
  return m;
}

/**
 * 追加写（同 id 去重：已有 id 不重复写）。追加不覆盖旧行，所以是安全操作。
 * @returns 实际写入条数
 */
export function appendSidecar(file: string, rows: SidecarRow[]): number {
  if (!rows.length) return 0;
  const have = new Set(readSidecar(file).map((r) => String(r.id ?? '')).filter(Boolean));
  const fresh = rows.filter((r) => r && r.id && !have.has(String(r.id)));
  if (!fresh.length) return 0;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, fresh.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  cache.delete(file);
  return fresh.length;
}

/** 整表重写（先备份；备份失败就抛错，宁可不写）。 */
export function rewriteSidecar(file: string, rows: SidecarRow[]): void {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) {
    const bak = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    copyFileSync(file, bak);
    pruneBackups(file);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, readFileSync(tmp, 'utf8'), 'utf8');
  }
  cache.delete(file);
}

/** 清缓存（测试/迁移后用）。 */
export function invalidateSidecar(file?: string): void {
  if (file) cache.delete(file);
  else cache.clear();
}

/** 给某个 sidecar 在记忆目录下算路径。 */
export function sidecarPath(memDir: string, name: string): string {
  return join(memDir, name);
}
