/**
 * ingestjudge.ts —— 入库模型闸（2026-11-03；2026-11-06 P0 改成「失败不放行」）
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
 * 2026-11-06 P0 止血（主人点名）：
 *   · 旧规矩「判定失败 → 整批放行」实测把 71.4% 的台账行变成「没判就进库」，
 *     一天约 1.3 万条漏网。现在改成：**失败不放行** —— 只把这一批冻进待判队列
 *     （`ingest-judge-pending.jsonl`，见 judgequeue.ts），下一轮重判；重判到期限仍不行进隔离区。
 *   · 每次失败都记 **errorKind**（criteria_missing / timeout / http_429 / parse_error …）
 *     进台账，可查、可归因；同一批先自动重试 2 次（600ms / 1200ms 退避）。
 *   · 判据文件读不到 = 配置错误，也按失败处理（不再整批放行）。
 *
 * 三条硬规矩（2026-11-06 修订）
 * ----------------------------
 *   1. 判定失败 → **不放行**：整批延后，绝不静默入库
 *   2. 判据文件读不到 → 同上，全部延后
 *   3. 只有明确 reject 才丢；unknown / pass 一律留
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Entry } from './store.ts';

/**
 * 判据文件路径（唯一真源，每次现读）：环境变量 > 扩展根目录。
 *
 * 2026-11-06 修（P0 根因之一）：原来写的是 `new URL('../ingest-criteria.md', import.meta.url)`，
 * 本文件在 `src/memory/` 下 → 解析成 `src/ingest-criteria.md`，**这个文件不存在**。
 * 结果 `loadCriteria()` 每次 ENOENT → 旧逻辑「判据读不到 → 整批放行」→
 * 模型闸从上线起就没真正判过一条（台账 71.4% 的行 failed>0，其余是 sent=0 的文件）。
 * 现在从扩展根解析，并留 `../` 兼容 dist 布局。
 */
function resolveCriteriaFile(): string {
  const env = String(process.env.FISHTOOLS_CRITERIA_FILE || '').trim();
  if (env) return env;
  const candidates = [
    new URL('../../ingest-criteria.md', import.meta.url), // src/memory/ → 扩展根
    new URL('../ingest-criteria.md', import.meta.url), // dist/memory/ → 扩展根
  ];
  for (const u of candidates) {
    const p = fileURLToPath(u);
    if (existsSync(p)) return p;
  }
  return fileURLToPath(candidates[0]);
}

export const CRITERIA_FILE = resolveCriteriaFile();

/** 一批送多少条 */
const BATCH = 20;
/** 并发多少批（2026-11-06：默认改 1，避免和 Coo 主循环抢同一条上游通道） */
const CONCURRENCY = 1;
/** 超长直接放行（本地认为干净，不浪费调用） */
const AUTO_PASS_MIN_CHARS = 40;
/** 单次调用超时（毫秒） */
const CALL_TIMEOUT_MS = 90_000;
/** 失败重试次数（不含首次） */
const RETRIES = 2;
/** 重试退避基数（毫秒） */
const RETRY_DELAY_MS = 600;

export type Verdict = 'pass' | 'reject' | 'unknown';

export interface Judged {
  entry: Entry;
  verdict: Verdict;
  why: string;
}

/** 失败原因分类（写进台账的 errorKind；未知就 unknown，不许编）。 */
export type JudgeErrorKind =
  | 'criteria_missing'
  | 'timeout'
  | 'network'
  | 'cognition_error'
  | 'empty_response'
  | 'parse_error'
  | 'call_error'
  | 'unknown'
  | string;

export interface JudgeError {
  kind: JudgeErrorKind;
  /** 这一批多少条（不是条数累计，便于估影响面）。 */
  batch: number;
  /** 失败摘要（≤200 字；不含正文）。 */
  message: string;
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
  /** 因失败被暂缓入库、没写进 entries 的条数 */
  deferred: number;
  /** 实际重试次数（每批每次失败重试 +1） */
  retried: number;
  /** 重试后成功的批数 */
  retrySucceeded: number;
  /** errorKind → 出现次数（按批） */
  errorKinds: Record<string, number>;
}

/** 一批判不了、需要整批暂缓的条目。 */
export interface JudgeDeferredBatch {
  entries: Entry[];
  errorKind: JudgeErrorKind;
  message: string;
}

export interface JudgeResult {
  kept: Entry[];
  judged: Judged[];
  /** 展平后的待重判条目（= deferredBatches.flatMap(entries)） */
  deferred: Entry[];
  /** 按批分组的待重判条目（写 pending 队列用） */
  deferredBatches: JudgeDeferredBatch[];
  stats: JudgeStats;
  errors: JudgeError[];
}

export interface JudgeOptions {
  batchSize?: number;
  concurrency?: number;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  /** 重试等待（单测可注入，免 sleep） */
  sleep?: (ms: number) => Promise<void>;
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

/** 把异常归到一个稳定的 errorKind（同因同类，台账才能按类聚合）。 */
export function classifyJudgeError(err: unknown, aborted = false): JudgeErrorKind {
  if (aborted) return 'timeout';
  const anyErr = err as { httpStatus?: unknown; message?: unknown; name?: unknown } | null;
  const status = Number(anyErr?.httpStatus ?? 0);
  if (status >= 400) return `http_${status}`;
  const msg = String(anyErr?.message ?? err ?? '');
  const m = /(?:judge\s*http|HTTP)\s*(\d{3})/i.exec(msg);
  if (m) return `http_${m[1]}`;
  if (/abort|timeout|timed? ?out/i.test(msg) || String(anyErr?.name ?? '') === 'AbortError') return 'timeout';
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg)) return 'network';
  if (/cognition|认知/i.test(msg)) return 'cognition_error';
  if (/criteria|判据/i.test(msg)) return 'criteria_missing';
  return 'call_error';
}

function errorMessage(err: unknown): string {
  const s = String((err as Error)?.message ?? err ?? '');
  return s.replace(/\s+/g, ' ').trim().slice(0, 200) || '(无错误信息)';
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 模型闸主入口。
 *
 * @param incoming 已经过本地闸的条目
 * @param call     模型调用函数（由 world.ts 提供：有 host.cognition 就用它，否则直连本地代理）
 * @param opts     批量/并发/重试/超时（单测用）
 */
export async function judgeEntries(
  incoming: Entry[],
  call: (prompt: string, opts?: { signal?: AbortSignal }) => Promise<string>,
  opts: JudgeOptions = {},
): Promise<JudgeResult> {
  const batchSize = Math.max(1, Number(opts.batchSize) || BATCH);
  const concurrency = Math.max(1, Number(opts.concurrency) || CONCURRENCY);
  const retries = Math.max(0, Number(opts.retries ?? RETRIES));
  const retryDelayMs = Math.max(0, Number(opts.retryDelayMs ?? RETRY_DELAY_MS));
  const timeoutMs = Math.max(1_000, Number(opts.timeoutMs) || CALL_TIMEOUT_MS);
  const sleep = opts.sleep ?? defaultSleep;

  const stats: JudgeStats = {
    sent: 0, autoPassed: 0, kept: 0, rejected: 0, failed: 0,
    deferred: 0, retried: 0, retrySucceeded: 0, errorKinds: {},
  };
  const judged: Judged[] = [];
  const kept: Entry[] = [];
  const deferredBatches: JudgeDeferredBatch[] = [];
  const errors: JudgeError[] = [];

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
    return { kept, judged, deferred: [], deferredBatches, stats, errors };
  }

  let criteria: string;
  try {
    criteria = loadCriteria();
  } catch (err) {
    // 判据读不到 → 全部延后（旧行为是整批放行；2026-11-06 P0 改成不放行）
    const kind: JudgeErrorKind = 'criteria_missing';
    const message = `判据文件读不到：${errorMessage(err)}`;
    stats.failed = 1;
    stats.errorKinds[kind] = (stats.errorKinds[kind] ?? 0) + 1;
    stats.deferred = toJudge.length;
    errors.push({ kind, batch: toJudge.length, message });
    const batches: Entry[][] = [];
    for (let i = 0; i < toJudge.length; i += batchSize) batches.push(toJudge.slice(i, i + batchSize));
    for (const b of batches) deferredBatches.push({ entries: b, errorKind: kind, message });
    stats.kept = kept.length;
    return { kept, judged, deferred: toJudge, deferredBatches, stats, errors };
  }

  const batches: Entry[][] = [];
  for (let i = 0; i < toJudge.length; i += batchSize) batches.push(toJudge.slice(i, i + batchSize));

  interface BatchOutcome {
    batch: Entry[];
    verdicts: Array<{ i: number; verdict: Verdict; why: string }> | null;
    kind?: JudgeErrorKind;
    message?: string;
  }

  const runOne = async (batch: Entry[]): Promise<BatchOutcome> => {
    let kind: JudgeErrorKind = 'unknown';
    let message = '';
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        stats.retried += 1;
        await sleep(retryDelayMs * attempt);
      }
      const ac = new AbortController();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        // 用 Promise.race 兜底：即使 call 不认 signal（比如 cognition 通道）也不会把入库挂死
        const text = await new Promise<string>((resolve, reject) => {
          let settled = false;
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            timedOut = true;
            ac.abort();
            reject(Object.assign(new Error('judge timeout'), { name: 'AbortError' }));
          }, timeoutMs);
          call(buildPrompt(criteria, batch), { signal: ac.signal }).then(
            (v) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              resolve(v);
            },
            (e) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              reject(e);
            },
          );
        });
        if (timer) clearTimeout(timer);
        const out = String(text ?? '').trim();
        if (!out) {
          kind = 'empty_response';
          message = '模型返回空文本';
          continue;
        }
        const verdicts = parseVerdicts(out, batch.length);
        if (!verdicts) {
          kind = 'parse_error';
          message = `不是可解析的 JSON 数组：${out.replace(/\s+/g, ' ').slice(0, 120)}`;
          continue;
        }
        if (attempt > 0) stats.retrySucceeded += 1;
        return { batch, verdicts };
      } catch (err) {
        if (timer) clearTimeout(timer);
        kind = classifyJudgeError(err, timedOut || ac.signal.aborted);
        message = errorMessage(err);
      }
    }
    return { batch, verdicts: null, kind, message };
  };

  const results: BatchOutcome[] = [];
  for (let i = 0; i < batches.length; i += concurrency) {
    const wave = batches.slice(i, i + concurrency);
    results.push(...(await Promise.all(wave.map((b) => runOne(b)))));
  }

  for (const r of results) {
    if (!r.verdicts) {
      // 这批判不出来（重试完仍失败）→ 整批延后，不进 entries
      const kind = r.kind ?? 'unknown';
      const message = r.message ?? '';
      stats.failed += 1;
      stats.errorKinds[kind] = (stats.errorKinds[kind] ?? 0) + 1;
      stats.deferred += r.batch.length;
      errors.push({ kind, batch: r.batch.length, message });
      deferredBatches.push({ entries: r.batch, errorKind: kind, message });
      continue;
    }
    const byI = new Map(r.verdicts.map((v) => [v.i, v]));
    for (let i = 0; i < r.batch.length; i++) {
      const e = r.batch[i];
      const v = byI.get(i);
      const verdict: Verdict = v?.verdict ?? 'unknown';
      const why = v?.why ?? '未判出，按 unknown 放行';
      judged.push({ entry: e, verdict, why });
      if (verdict === 'reject') stats.rejected++;
      else kept.push(e);
    }
  }

  stats.kept = kept.length;
  const deferred = deferredBatches.flatMap((b) => b.entries);
  return { kept, judged, deferred, deferredBatches, stats, errors };
}
