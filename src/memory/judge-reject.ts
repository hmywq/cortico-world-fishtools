/**
 * 2026-11-11（P0-4）：**已判过、明确被拒**的条目，多久可以再送模型判一次。
 *
 * 背景（实测，2026-11-11）：
 *   `ingestNewArchiveInner` 里 2026-10-30 的「R3b 中间插入补救」会把 `src.line <= 水位`
 *   但正文不在 `knownTexts`/冷库里的条目当成新内容。被模型闸拒掉的条目**永远不入库**，
 *   于是正文永远不在库里 → 每个 ingest 周期（5 分钟）原样再送一次模型，判完又拒、无限循环。
 *   单条 id 一天被判 313 次；当天 2884 次拒绝里 94.4% 是同一批 id 反复判。
 *
 * 这里不搞「永久不再判」（主人 2026-11-11 要求「还是得考虑复判」），而是：
 *   · 同一 id 间隔 ≥ `JUDGE_REJECT_COOLDOWN_MS`（默认 24 小时）才允许再判一次；
 *   · 同一 id 累计被判满 `JUDGE_REJECT_MAX_TRIES`（默认 3 次）后不再自动复判；
 *   · 判定策略版本 `JUDGE_REJECT_POLICY_VERSION` 一变（规则/口径改了）→ 立刻放行复判一次。
 * 想整体清账（全部重新判）：删掉 `data/fishtools/judge-rejects.jsonl` 即可。
 */
import {existsSync,statSync} from 'node:fs';
import {readEntriesSnapshot,transactEntries} from './txn.ts';

/** 判定口径版本：改了拒绝规则就把它改一版，所有条目会获得一次复判机会。 */
export const JUDGE_REJECT_POLICY_VERSION = 'judge-reject/2026-11-11.1';
/** 同一 id 两次判定之间的最短间隔（默认 24 小时）。 */
export const JUDGE_REJECT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** 同一 id 最多自动判几次（含首次）。 */
export const JUDGE_REJECT_MAX_TRIES = 3;
/** 台账超过这个体积停止本轮；不能因无法读取而重新收费判断。 */
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;

export interface JudgeRejectRec {
  id: string;
  /** 最近一次被判的时间（毫秒时间戳，解析不出来就是 0）。 */
  lastAt: number;
  /** 累计被判次数（台账里出现几次就是几次）。 */
  tries: number;
  /** 最后一次判定时的策略版本。 */
  ver: string;
  /** 最近一次的拒绝理由（只用于日志/排查）。 */
  why: string;
}

export interface JudgeRejectRow {
  id: string;
  line?: number;
  why?: string;
  file?: string;
  at?: string;
  ver?: string;
}

/**
 * 读复判台账 → `id → 记录`。坏行保留，读取失败不能冒充首次判断。
 */
export function loadJudgeRejects(file: string): Map<string, JudgeRejectRec> {
  const out = new Map<string, JudgeRejectRec>();
  if(existsSync(file)&&statSync(file).size>MAX_LEDGER_BYTES)throw Error('JUDGE_REJECT_LEDGER_CAPACITY');
  const snapshot=readEntriesSnapshot(file);if(snapshot.bytes>MAX_LEDGER_BYTES)throw Error('JUDGE_REJECT_LEDGER_CAPACITY');
  for (const r of snapshot.entries as JudgeRejectRow[]) {
        const id = String(r.id || '');
        if (!id) continue;
        const at = Date.parse(String(r.at || ''));
        const prev = out.get(id);
        out.set(id, {
          id,
          lastAt: Number.isFinite(at) ? Math.max(prev?.lastAt ?? 0, at) : (prev?.lastAt ?? 0),
          tries: (prev?.tries ?? 0) + 1,
          ver: String(r.ver || prev?.ver || ''),
          why: String(r.why || prev?.why || ''),
        });
  }
  return out;
}

/**
 * 这一条现在该不该再送模型判？
 *   · 没记录 → 该判（首次）
 *   · 版本变了（规则改过）→ 该判（给一次机会）
 *   · 判满上限 → 不判
 *   · 冷却期没到 → 不判
 *   · 其余 → 该判（隔了 ≥ 冷却期）
 */
export function shouldRejudge(
  rec: JudgeRejectRec | undefined,
  now: number,
  opts: { cooldownMs?: number; maxTries?: number; version?: string } = {},
): boolean {
  if (!rec) return true;
  const cooldownMs = Number(opts.cooldownMs ?? JUDGE_REJECT_COOLDOWN_MS);
  const maxTries = Math.max(1, Number(opts.maxTries ?? JUDGE_REJECT_MAX_TRIES));
  const version = String(opts.version ?? JUDGE_REJECT_POLICY_VERSION);
  if (rec.ver && rec.ver !== version) return true;
  if (rec.tries >= maxTries) return false;
  if (now - rec.lastAt < cooldownMs) return false;
  return true;
}

/**
 * 追加一批拒绝记录（放在 `recordJudgeStats()` 里调用）。写不进去不影响入库。
 */
export function appendJudgeRejectRows(file: string, rows: JudgeRejectRow[]): number {
  if (!rows.length) return 0;
  let text = '';
  for (const r of rows) {
    if (!r?.id) continue;
    text +=
      JSON.stringify({
        id: String(r.id),
        line: Number(r.line || 0),
        why: String(r.why || '').slice(0, 40),
        file: String(r.file || ''),
        at: String(r.at || new Date().toISOString()),
        ver: String(r.ver || JUDGE_REJECT_POLICY_VERSION),
      }) + String.fromCharCode(10);
  }
  if (!text) return 0;
  const bytes=Buffer.from(text);
  transactEntries(file,snapshot=>({raw:Buffer.concat([snapshot.rawBytes,snapshot.bytes&&snapshot.rawBytes.at(-1)!==10?Buffer.from('\n'):Buffer.alloc(0),bytes])}));
  return text.split(String.fromCharCode(10)).filter(Boolean).length;
}
