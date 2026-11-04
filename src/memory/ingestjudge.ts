/**
 * ingestjudge.ts —— 入库模型闸（2026-11-03）
 *
 * 为什么要有这一层
 * ----------------
 * `ingestgate.ts` 那套本地规则只能拦 2–4%（工具回执 / 系统噪音 / 极短碎片 / 纯符号 / 批内重复），
 * 而沙盒里用判据 + 模型实测能 reject 67%。真正该拦的「别人无关闲聊、游戏攻略、过程旁白、
 * 单局临时状态、很快过期的版本号」这些，本地规则一个都识别不了。
 *
 * 分工（主人 2026-11-03 定）
 * --------------------------
 *   · 本地闸：明确垃圾直接拦，明确干净的直接放（长句 + 不含工具模式）
 *   · 模型闸：只判「本地拿不准」的那批，约 60%
 *   · 判据必须来自文件（`ingest-criteria.md`），判的模型每次现读，每条留 why 可审计
 *
 * 三条硬规矩
 * ----------
 *   1. 判定失败 → 整批放行（宁可进脏数据，也不许卡住入库）
 *   2. 判据文件读不到 → 整批放行
 *   3. 只有明确 reject 才丢；unknown / pass 一律留
 */

import { readFileSync } from 'node:fs';
import type { Entry } from './store.ts';

/** 判据文件路径（唯一真源，每次现读）：环境变量 > 本模块所在扩展目录 */
export const CRITERIA_FILE = String(process.env.FISHTOOLS_CRITERIA_FILE || '').trim()
  || new URL('../ingest-criteria.md', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** 一批送多少条 */
const BATCH = 20;
/** 并发多少批 */
const CONCURRENCY = 3;
/** 超长直接放行（本地认为干净，不浪费调用） */
const AUTO_PASS_MIN_CHARS = 40;

export type Verdict = 'pass' | 'reject' | 'unknown';

export interface Judged {
  entry: Entry;
  verdict: Verdict;
  why: string;
}

export interface JudgeStats {
  /** 送进模型闸的条数 */
  sent: number;
  /** 本地直接放行、没送模型的条数 */
  autoPassed: number;
  kept: number;
  rejected: number;
  /** 模型调用失败的批次数 */
  failed: number;
}

export interface JudgeResult {
  kept: Entry[];
  judged: Judged[];
  stats: JudgeStats;
}

/** 读判据（带 60 秒缓存，避免每批都读盘） */
let _criteriaCache: { text: string; at: number } | null = null;
export function loadCriteria(): string {
  const now = Date.now();
  if (_criteriaCache && now - _criteriaCache.at < 60_000) return _criteriaCache.text;
  const text = readFileSync(CRITERIA_FILE, 'utf8');
  _criteriaCache = { text, at: now };
  return text;
}

/** 判据指纹（前 8 位 md5 风格哈希，写进台账方便追责） */
export function criteriaVer(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 本地认为「明确干净」的：够长、不像工具回执、不像系统噪音 */
function looksClean(e: Entry): boolean {
  const t = String(e.text ?? '').trim();
  if (t.length < AUTO_PASS_MIN_CHARS) return false;
  if (/^(做了|调用|执行|工具)[：:]/.test(t)) return false;
  if (/^(system\]|【?见闻|【铁律提醒|【主循环节拍器|【想起来了|【该写识海了|\[归档\]|\[鱼脑)/.test(t)) return false;
  return true;
}

function buildPrompt(criteria: string, items: Entry[]): string {
  const list = items
    .map((e, i) => {
      const who = String((e.src as { speaker?: string } | undefined)?.speaker ?? '');
      const chat = String((e.src as { chat?: string } | undefined)?.chat ?? '');
      return `[${i}] 说话人=${who || '未知'} 场景=${chat || '未知'}\n${String(e.text ?? '').slice(0, 300)}`;
    })
    .join('\n\n');
  return [
    '你是记忆入库判定器。下面是一批要从对话流水里进入「长期记忆主库」的候选条目。',
    '',
    '判据（唯一标准，逐条照做）：',
    criteria,
    '',
    '待判条目：',
    list,
    '',
    '输出要求：只输出一个 JSON 数组，不要任何解释、不要代码块标记。每个元素形如',
    '{"i":0,"verdict":"pass","why":"简短理由"}',
    'verdict 只能是 pass / reject / unknown 三者之一。',
    `必须给出全部 ${items.length} 条，i 从 0 到 ${items.length - 1}。`,
  ].join('\n');
}

function parseVerdicts(text: string, n: number): Array<{ i: number; verdict: Verdict; why: string }> | null {
  const m = /\[[\s\S]*\]/.exec(text);
  if (!m) return null;
  let arr: unknown;
  try {
    arr = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(arr)) return null;
  const out: Array<{ i: number; verdict: Verdict; why: string }> = [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const i = Number(o.i);
    if (!Number.isInteger(i) || i < 0 || i >= n) continue;
    const v = String(o.verdict ?? '').toLowerCase();
    const verdict: Verdict = v === 'pass' ? 'pass' : v === 'reject' ? 'reject' : 'unknown';
    out.push({ i, verdict, why: String(o.why ?? '').slice(0, 80) });
  }
  return out.length > 0 ? out : null;
}

/**
 * 模型闸主入口。
 *
 * @param incoming 已经过本地闸的条目
 * @param call     模型调用函数（由 world.ts 提供：有 host.cognition 就用它，否则直连本地代理）
 */
export async function judgeEntries(
  incoming: Entry[],
  call: (prompt: string) => Promise<string>,
): Promise<JudgeResult> {
  const stats: JudgeStats = { sent: 0, autoPassed: 0, kept: 0, rejected: 0, failed: 0 };
  const judged: Judged[] = [];
  const kept: Entry[] = [];

  // 先分流：明确干净的直接放
  const toJudge: Entry[] = [];
  for (const e of incoming) {
    if (looksClean(e)) {
      kept.push(e);
      stats.autoPassed++;
    } else {
      toJudge.push(e);
    }
  }
  stats.sent = toJudge.length;
  if (toJudge.length === 0) {
    stats.kept = kept.length;
    return { kept, judged, stats };
  }

  let criteria: string;
  try {
    criteria = loadCriteria();
  } catch {
    // 判据读不到 → 整批放行
    return { kept: incoming, judged, stats: { ...stats, kept: incoming.length, failed: 1 } };
  }

  const batches: Entry[][] = [];
  for (let i = 0; i < toJudge.length; i += BATCH) batches.push(toJudge.slice(i, i + BATCH));

  const results: Array<{ batch: Entry[]; verdicts: Array<{ i: number; verdict: Verdict; why: string }> | null }> = [];
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const wave = batches.slice(i, i + CONCURRENCY);
    const done = await Promise.all(
      wave.map(async (batch) => {
        try {
          const text = await call(buildPrompt(criteria, batch));
          return { batch, verdicts: parseVerdicts(text, batch.length) };
        } catch {
          return { batch, verdicts: null };
        }
      }),
    );
    results.push(...done);
  }

  for (const { batch, verdicts } of results) {
    if (!verdicts) {
      // 这批判不出来 → 整批放行
      stats.failed++;
      for (const e of batch) kept.push(e);
      continue;
    }
    const byI = new Map(verdicts.map((v) => [v.i, v]));
    for (let i = 0; i < batch.length; i++) {
      const e = batch[i];
      const v = byI.get(i);
      const verdict: Verdict = v?.verdict ?? 'unknown';
      const why = v?.why ?? '未判出，按 unknown 放行';
      judged.push({ entry: e, verdict, why });
      if (verdict === 'reject') stats.rejected++;
      else kept.push(e);
    }
  }

  stats.kept = kept.length;
  return { kept, judged, stats };
}
