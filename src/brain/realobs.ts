/**
 * realobs.ts —— 「看得见的事」（2026-10-29 小助手6号，替代人味 `real` 模块）
 *
 * 看什么：她自己花掉的 token / 调用次数 / 前缀状态。这些是**客观事实**，不是猜她心情。
 * 数据源：
 *   · `data/home/companion/data/usage.jsonl`（Coo 自己写的每次调用流水，v2 格式）
 *   · `GET http://127.0.0.1:17788/api/prompts/prefix`（前缀状态）
 *
 * 铁律：**任何失败都静默**（返回 null）—— 观察失败不该影响她说话。
 *   网络挂了 / 文件没有 / 字段变了 / 超时 → 一律 null，让上层显示「看不到」，
 *   而不是抛错，更不是编一个数出来。
 *
 * 纯 ESM TypeScript、只依赖 node:fs。
 */
import { openSync, readSync, closeSync, fstatSync, existsSync } from 'node:fs';

export type ObsUsage = {
  /** 今日调用次数 */
  calls: number;
  /** 今日 token 合计（输入含缓存 + 输出） */
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  /** 只统计到今天就够，不做跨天聚合 */
  day: string;
  byModel: Array<{ model: string; calls: number; promptTokens: number; completionTokens: number }>;
  /** 有价目表时才给；没有就是 null（**不编单价**） */
  yuan: number | null;
};

export type ObsPrefix = { chars: number | null; drifted: boolean | null; hash: string | null };

export type ObsResult = { usage: ObsUsage | null; prefix: ObsPrefix | null; at: string };

export type PriceTable = Record<string, { inMiss: number; inHit: number; out: number }>;

/** 只读文件尾部若干字节 —— usage.jsonl 会长到十几 MB，每次整读会拖慢轮询。 */
function readTail(file: string, maxBytes = 1024 * 1024): string | null {
  if (!existsSync(file)) return null;
  let fd = -1;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function localDay(now: number): string {
  const d = new Date(now);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 解析 usage.jsonl（v2）。坏行跳过；字段缺失按 0 计（**不猜**）。 */
export function parseUsage(tailText: string | null, now: number, prices?: PriceTable): ObsUsage | null {
  if (!tailText) return null;
  const day = localDay(now);
  const byModel = new Map<string, { calls: number; promptTokens: number; completionTokens: number; hit: number; miss: number; out: number }>();
  let calls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheHitTokens = 0;
  let sawAny = false;

  for (const line of tailText.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(s) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = String(j.ts ?? (j.attempt as Record<string, unknown> | undefined)?.startedAt ?? '');
    // ts 是带 +08:00 的本地时间；只按本地日期字符串比。拿不到日期就跳过（宁可少统计，不乱算）
    if (!ts || !ts.startsWith(day)) continue;
    sawAny = true;
    const model = String(j.model ?? (j.attempt as Record<string, unknown> | undefined)?.origin?.['model' as never] ?? '?');
    const pt = Number(j.promptTokens ?? 0) || 0;
    const ct = Number(j.completionTokens ?? 0) || 0;
    const hit = Number(j.cacheHitTokens ?? 0) || 0;
    const miss = Number(j.cacheMissTokens ?? 0) || 0;
    calls++;
    promptTokens += pt;
    completionTokens += ct;
    cacheHitTokens += hit;
    const rec = byModel.get(model) || { calls: 0, promptTokens: 0, completionTokens: 0, hit: 0, miss: 0, out: 0 };
    rec.calls++;
    rec.promptTokens += pt;
    rec.completionTokens += ct;
    rec.hit += hit;
    rec.miss += miss;
    rec.out += ct;
    byModel.set(model, rec);
  }
  if (!sawAny) return null;

  let yuan: number | null = null;
  if (prices && Object.keys(prices).length) {
    let sum = 0;
    let allKnown = true;
    for (const [model, r] of byModel) {
      const p = prices[model];
      if (!p) {
        allKnown = false;
        continue;
      }
      sum += (r.miss / 1e6) * p.inMiss + (r.hit / 1e6) * p.inHit + (r.out / 1e6) * p.out;
    }
    // 只有**每个模型都有单价**时才给钱数 —— 部分模型没单价就报 null，别给个半截数字骗人
    yuan = allKnown ? +sum.toFixed(4) : null;
  }

  return {
    calls,
    promptTokens,
    completionTokens,
    cacheHitTokens,
    day,
    byModel: [...byModel.entries()]
      .map(([model, r]) => ({ model, calls: r.calls, promptTokens: r.promptTokens, completionTokens: r.completionTokens }))
      .sort((a, b) => b.calls - a.calls),
    yuan,
  };
}

/** 前缀状态：字段名不保证（Coo 可能改），所以只挑看得懂的，挑不到就给 null。 */
export function parsePrefix(j: unknown): ObsPrefix | null {
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  const chars = Number(o.chars ?? o.length ?? (o.prefix as Record<string, unknown> | undefined)?.length);
  const drifted = typeof o.drifted === 'boolean' ? o.drifted : typeof o.prefixDrifted === 'boolean' ? o.prefixDrifted : null;
  const hash = typeof o.hash === 'string' ? o.hash : typeof o.prefixHash === 'string' ? o.prefixHash : null;
  if (!Number.isFinite(chars) && drifted === null && hash === null) return null;
  return { chars: Number.isFinite(chars) ? chars : null, drifted, hash };
}

/**
 * 观察一次。**永不抛**：任何异常都折成 null。
 * @param baseUrl Coo 的 WebUI 地址（默认 127.0.0.1:17788）
 */
export async function observe(input: {
  companionDataDir: string;
  baseUrl?: string;
  now?: number;
  timeoutMs?: number;
  prices?: PriceTable;
}): Promise<ObsResult> {
  const now = input.now ?? Date.now();
  const at = new Date(now).toISOString();
  let usage: ObsUsage | null = null;
  let prefix: ObsPrefix | null = null;

  try {
    const file = `${String(input.companionDataDir).replace(/[\\/]+$/, '')}/data/usage.jsonl`;
    usage = parseUsage(readTail(file), now, input.prices);
  } catch {
    usage = null;
  }

  try {
    const base = String(input.baseUrl || 'http://127.0.0.1:17788').replace(/\/+$/, '');
    const res = await fetch(base + '/api/prompts/prefix', { signal: AbortSignal.timeout(Math.max(500, input.timeoutMs ?? 4000)) });
    if (res.ok) prefix = parsePrefix(await res.json());
  } catch {
    prefix = null;
  }

  return { usage, prefix, at };
}

/** 一句人话。没数据就说看不到 —— 不美化、不填补。 */
export function describeObs(o: ObsResult | null): string {
  if (!o) return '看不到自己的状态（观察失败）';
  const parts: string[] = [];
  if (o.usage) {
    const u = o.usage;
    const n = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : String(x));
    // 注意：promptTokens 是**输入总量**，cacheHitTokens 是其中的缓存命中部分（子集，不再相加）
    parts.push(
      `今天 ${u.calls} 次调用，输入 ${n(u.promptTokens)}（其中缓存命中 ${n(u.cacheHitTokens)}）、输出 ${n(u.completionTokens)} token`
    );
    parts.push(u.yuan === null ? '费用：没有单价，算不出来（不给假数字）' : `费用约 ¥${u.yuan.toFixed(2)}`);
  } else {
    parts.push('用量：看不到（usage.jsonl 没读到今天的记录）');
  }
  if (o.prefix) {
    const bits = [o.prefix.chars !== null ? `${o.prefix.chars} 字` : '字数未知', o.prefix.drifted === true ? '前缀已漂移' : o.prefix.drifted === false ? '前缀稳定' : '漂移未知'];
    parts.push(`前缀：${bits.join(' · ')}`);
  } else {
    parts.push('前缀：看不到');
  }
  return parts.join('；');
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  checks.push({ name: '空文本不抛', pass: parseUsage(null, Date.now()) === null });
  checks.push({ name: '无今日记录返回 null', pass: parseUsage('{"ts":"2020-01-01T00:00:00+08:00"}', Date.parse('2026-10-29T12:00:00+08:00')) === null });
  const now = Date.parse('2026-10-29T12:00:00+08:00');
  const ok = parseUsage(
    JSON.stringify({ ts: '2026-10-29T10:00:00+08:00', model: 'deepseek-flash', promptTokens: 100, completionTokens: 20, cacheHitTokens: 60 }) +
      '\n' + JSON.stringify({ ts: '2026-10-29T11:00:00+08:00', model: 'deepseek-flash', promptTokens: 50, completionTokens: 10, cacheHitTokens: 0 }),
    now
  );
  checks.push({ name: '两笔同模型聚合', pass: ok?.calls === 2 && ok?.promptTokens === 150 && ok?.completionTokens === 30, detail: JSON.stringify(ok) });
  const noPrice = parseUsage(JSON.stringify({ ts: '2026-10-29T10:00:00+08:00', model: 'x', promptTokens: 1e6 }), now);
  checks.push({ name: '没价目表 → yuan=null（不编）', pass: noPrice?.yuan === null });
  const withPrice = parseUsage(
    JSON.stringify({ ts: '2026-10-29T10:00:00+08:00', model: 'm', promptTokens: 1e6, cacheMissTokens: 1e6 }),
    now,
    { m: { inMiss: 2, inHit: 0.2, out: 8 } }
  );
  checks.push({ name: '有价目表才给钱数', pass: withPrice?.yuan === 2 });
  const partial = parseUsage(
    JSON.stringify({ ts: '2026-10-29T10:00:00+08:00', model: 'm2', promptTokens: 1e6, cacheMissTokens: 1e6 }),
    now,
    { m: { inMiss: 2, inHit: 0.2, out: 8 } }
  );
  checks.push({ name: '模型没单价 → 仍给 null', pass: partial?.yuan === null });
  checks.push({ name: '坏行跳过', pass: parseUsage('not json\n' + JSON.stringify({ ts: '2026-10-29T10:00:00+08:00', model: 'm' }), now)?.calls === 1 });
  checks.push({ name: 'parsePrefix 容错', pass: parsePrefix({}) === null && parsePrefix({ chars: 240, drifted: false })?.chars === 240 });
  checks.push({ name: 'describeObs 空数据说人话', pass: describeObs(null).includes('看不到') });
  return { ok: checks.every((c) => c.pass), checks };
}