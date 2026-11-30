/**
 * shihai.ts —— 识海**只读**数据源（不 import 它的包，自己重放 journal）
 *
 * 为什么不用它的包：Node 24 会因 `ERR_UNSUPPORTED_NODE_TYPE_STRIPPING` 拦（且路径带版本号），
 * 所以这里直接读 `data/shihai/profiles/<profile>/journal.jsonl` 并**容错重放**。
 *
 * 三条实测教训（feed 给按这个写，不要"优化"掉）：
 *   ① **坏行跳过**：journal 里本来就可能有半截 JSON。
 *   ② `attention` 是"整表覆盖"语义 → 只认**最后一条**。
 *   ③ `fade / meaning / recollect` **不幂等** → 同一 (op, ts, id) 只 apply 一次（用行序去重），
 *      否则每次读都重复叠加。
 *   ④ **别调 `shihai_recall`**：它会写 recall+consolidate+attention（一次命中写 5 行），把库改成脏的。
 *
 * 另外：**渲染前必须 `cleanField()`** —— 实测库里 10 点有 6 个字段被 `</provenance>`/DSML 注入串污染，
 * 不洗就会把她看到的回执弄花（那正是脏数据事故的来源）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Store } from './shihaistore.ts';
import type { Memory } from './shihaitypes.ts';

export type ShihaiPoint = {
  id: string;
  handle: string;
  kind: string;
  gist: string;
  text: string;
  cleanText: string;
  aliases: string[];
  ts: string;
  provenance: string;
  /** 来历：qinli（亲历）/ zhuan（转述）/ laili（来历·设定）/ zhishi（知识）/ unknown */
  /** 五个中文字面之一（亲历/转述/来历/知识/不明）—— **按识海的 kind 判**，不是按 source */
  laili: string;
  /** 识海原始的 kind（qinli/laili/renshi/zhishi/renwu…），留档用 */
  kindRaw: string;
  emotion: number;
  depth: number;
  fade: number;
  /** 确认度（confirmed / uncertain）—— 说前核对用「未确认 → 要标清来源」 */
  confidence: string;
  mood: string;
  /** 事后补标记录（补过才有）：星图上要能看出「这是事后补的」。 */
  moodAfter?: { mood: string; by: string; reason?: string; ts: string };
  feeling: string;
  thought: string;
  meaning: string[];
  recollectionTexts: string[];
  /** 从 provenance / recollect / 正文里捞到的鱼脑指针 */
  pointers: string[];
  /**
   * 连到别的点的边（2026-10-31 补：`link` op 以前**根本没重放** →
   * 她调 shihai_link 回执"已连线"，但这里永远空 → shihai_flow 报"没有可走的连线"，
   * 「顺着想想」整条路是断的。实测 14 次 link 操作、29 个点全空。）
   */
  links: Array<{ to: string; basis?: string; weight?: number }>;
  /** `erase` 标记（删掉的点不该再出现） */
  deleted: boolean;
  degradedFields: number;
};

/**
 * 识海 `kind` → 五个中文字面（红线 1）。
 *   qinli 亲历 / laili 来历（识海语境=设定）/ renshi 亲历（沉淀自经历）/ zhishi 知识 / renwu 亲历（人物记录）/ 其它 不明
 */
export function kindToLaili(kind: string): string {
  switch (String(kind || '').trim().toLowerCase()) {
    case 'qinli':
    case 'renshi':
    case 'renwu':
      return '亲历';
    case 'laili':
      return '来历';
    case 'zhishi':
      return '知识';
    case 'zhuan':
    case 'zhuanji':
      return '转述';
    default:
      return '不明';
  }
}

const POLLUTED_RE = /<\/param>|DSML|<\/provenance>|<\s*\/?\s*[a-zA-Z][^>]*>/;

/** 洗掉入注串：截到第一个标签/DSML 之前，并压掉多余空白。**渲染前必须调用**。 */
export function cleanField(v: unknown, max = 400): string {
  let x = String(v ?? '');
  const cut = x.search(POLLUTED_RE);
  if (cut >= 0) x = x.slice(0, cut);
  x = x.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  return x.length > max ? `${x.slice(0, max)}…` : x;
}

/** 这条字段有没有被污染（用来统计 degraded）。 */
export function isDirty(v: unknown): boolean {
  return POLLUTED_RE.test(String(v ?? ''));
}

/** 指针提取（认 provenance / recollect / 正文都行）。 */
export function pointersIn(v: unknown): string[] {
  const out: string[] = [];
  const s = String(v ?? '');
  for (const m of s.matchAll(/fish:(e_[A-Za-z0-9_\u4e00-\u9fff]{4,})/g)) out.push(String(m[1]));
  return [...new Set(out)];
}

/** 识海根目录与各 profile 的 journal 路径。默认就在 memory 目录下的 shihai/（已并入鱼脑，不再是上跳两级去 data/shihai）。 */
export function shihaiPaths(memDir: string, override?: string): { base: string; journals: string[] } {
  const base = String(override || '').trim()
    || (memDir ? join(memDir, 'shihai') : '');
  const journals: string[] = [];
  try {
    const profiles = join(base, 'profiles');
    const root = existsSync(profiles) ? profiles : base;
    if (root && existsSync(root)) {
      for (const profile of readdirSync(root, { withFileTypes: true })) {
        if (!profile.isDirectory()) continue;
        const f = join(root, profile.name, 'journal.jsonl');
        if (existsSync(f)) journals.push(f);
      }
    }
  } catch {
    /* 读不到就当没有 */
  }
  return { base, journals };
}

type Cache = { key: string; points: ShihaiPoint[]; at: number };
let cache: Cache | null = null;

/** 读 + 重放（mtime 缓存：journal 没变就不重放）。 */
/**
 * 2026-10-31（Phase 1 合并）**改用从识海搬来的 `Store` 读活状态** —— 不再自己 walk journal 重放。
 *
 * 为什么：今晚修的 link/erase/fade 三个 bug，根子都是"数据在别人包里，我们只能重放它的 journal"；
 * 重放就会漏 op。现在 `journal.jsonl` 只有一个读写口（`shihaistore.ts`），漏 op 这类 bug 从结构上没了。
 * 保留：mtime 缓存（journal 没变就不重新 load）、`ShihaiPoint` 形状（fishrecall 依赖它）、cleanField 洗字段。
 */
let storeCache: { key: string; points: ShihaiPoint[]; degraded: number; journals: string[] } | null = null;

/**
 * 2026-11-06（P0）：journal 重放计数 —— 用来证明「剥离未引用前缀块」之后，
 * 前缀不再因 lifeBlock() 每轮重放 510KB 的识海 journal。
 * 只读计数，不影响行为。
 */
export const shihaiLoadStats = {
  /** 真正重放（Store.load）次数 */
  replays: 0,
  /** 命中 mtime 缓存次数 */
  cacheHits: 0,
  /** 重放过的 journal 字节数合计 */
  bytes: 0,
  /** 最近一次重放的时点（ISO） */
  lastReplayAt: '',
};

export function getShihaiLoadStats(): typeof shihaiLoadStats {
  return { ...shihaiLoadStats };
}

export function resetShihaiLoadStats(): void {
  shihaiLoadStats.replays = 0;
  shihaiLoadStats.cacheHits = 0;
  shihaiLoadStats.bytes = 0;
  shihaiLoadStats.lastReplayAt = '';
}

export function loadPoints(memDir: string, opts: { shihaiDir?: string } = {}): {
  points: ShihaiPoint[];
  journals: string[];
  degraded: number;
  fromCache: boolean;
} {
  const { journals } = shihaiPaths(memDir, opts.shihaiDir);
  if (!journals.length) return { points: [], journals: [], degraded: 0, fromCache: false };
  const key = journals.map((f) => {
    try {
      const st = statSync(f);
      return `${f}@${st.mtimeMs}:${st.size}`;
    } catch {
      return `${f}@0`;
    }
  }).join('|');
  if (storeCache && storeCache.key === key) {
    shihaiLoadStats.cacheHits += 1;
    return { points: storeCache.points, journals: storeCache.journals, degraded: storeCache.degraded, fromCache: true };
  }

  const points: ShihaiPoint[] = [];
  let degraded = 0;
  let replayBytes = 0;
  for (const f of journals) {
    try {
      replayBytes += statSync(f).size;
    } catch {
      /* 取不到大小就只计次数 */
    }
  }
  shihaiLoadStats.replays += 1;
  shihaiLoadStats.bytes += replayBytes;
  shihaiLoadStats.lastReplayAt = new Date().toISOString();
  for (const f of journals) {
    try {
      const profileDir = dirname(f);   // <...>/profiles/<profile>
      const dataDir = dirname(profileDir); // <...>/profiles
      const subdir = basename(profileDir);
      const store = new Store(dataDir, () => new Date().toISOString(), () => ({}) as never, { subdir });
      store.load();
      for (const m of store.live()) {
        const p = toPoint(m);
        if (p.degradedFields > 0) degraded += 1;
        points.push(p);
      }
    } catch {
      /* 单个 profile 读不了就跳过（不静默：degraded 计数照样返回） */
    }
  }
  points.sort((a, b) => (b.ts > a.ts ? 1 : -1));
  storeCache = { key, points, degraded, journals };
  return { points, journals, degraded, fromCache: false };
}

/** 识海的 `Memory` → 我们渲染用的 `ShihaiPoint`（字段洗过；指针从 provenance/正文/recollect 里捞）。 */
function toPoint(m: Memory): ShihaiPoint {
  const recs = (m.recollections ?? []).map((r) => cleanField(r.text, 200)).filter(Boolean);
  const mean = (m.meaning ?? []).map((x) => cleanField(x.text, 160)).filter(Boolean);
  const pointers = [
    ...new Set([
      ...pointersIn(m.provenance ?? ''),
      ...pointersIn(m.text),
      ...recs.flatMap((t) => pointersIn(t)),
    ]),
  ];
  const dirty = [m.text, m.gist, m.provenance, m.feeling, m.thought].filter(isDirty).length;
  return {
    id: m.id,
    handle: m.handle,
    kind: m.kind,
    kindRaw: m.kind,
    gist: cleanField(m.gist, 80),
    text: cleanField(m.text, 600),
    cleanText: cleanField(m.text, 600),
    aliases: (m.aliases ?? []).map((a) => cleanField(a, 24)).filter(Boolean),
    ts: m.ts,
    provenance: cleanField(m.provenance ?? '', 200),
    laili: kindToLaili(m.kind),
    mood: cleanField(m.mood ?? '', 20),
    moodAfter: m.moodAfter
      ? {
          mood: cleanField(m.moodAfter.mood, 20),
          by: cleanField(m.moodAfter.by ?? '', 40),
          reason: cleanField(m.moodAfter.reason ?? '', 120),
          ts: m.moodAfter.ts,
        }
      : undefined,
    feeling: cleanField(m.feeling ?? '', 200),
    thought: cleanField(m.thought ?? '', 200),
    meaning: mean,
    recollectionTexts: recs,
    pointers,
    /**
     * 2026-10-31 修（Phase 1 回归）：搬 store 时 `toPoint` **漏了 links 映射**，
     * 导致我们这边读到 0 条连线，而识海自己的 shihai_flow 走得好好的。
     * 数据没丢，是映射漏了。Link 形状：{ to, basis, cred, weight, ts }。
     */
    links: (m.links ?? []).map((l) => ({
      to: String(l?.to ?? ''),
      basis: String(l?.basis ?? ''),
      weight: Number(l?.weight ?? 1) || 1,
    })).filter((l) => l.to),
    degradedFields: dirty,
    emotion: Number(m.emotion ?? 0) || 0,
    depth: Number(m.depth ?? 0) || 0,
    fade: Number((m as { fade?: number }).fade ?? 1) || 1,
    // 2026-10-31 补（子代理 shihaicheck 报的坑）：说前核对要判「未确认→要标清来源」，
    // 但 toPoint 漏了 confidence 映射，导致这条永远不触发。Memory.confidence = confirmed/uncertain。
    confidence: String((m as { confidence?: string }).confidence ?? 'confirmed'),
  };
}

/** 打分用的权重表（kind → 倍率）。 */
const KIND_W: Record<string, number> = { qinli: 1.15, renshi: 1.05, renwu: 1.05, laili: 1.0, zhishi: 1.0 };

const normText = (t: unknown): string => String(t ?? '').toLowerCase().replace(/\s+/g, '');

/** 2-gram 集合（idf 加权覆盖要用）。 */
function grams2(t: string): Set<string> {
  const out = new Set<string>();
  const x = normText(t);
  for (let i = 0; i + 2 <= x.length; i += 1) out.add(x.slice(i, i + 2));
  return out;
}

/** 实体锚定：哈希 / 字母+数字 / 5 位以上数字。 */
function entitiesOf(s: string): string[] {
  return [...new Set(String(s || '').toLowerCase().match(/[a-f0-9]{8}|[a-z]{2,}\d{3,}|\d{5,}/g) || [])];
}

export function matchPoints(points: ShihaiPoint[], query: string, limit = 4, now = Date.now()): ShihaiPoint[] {
  const q = String(query || '').trim();
  if (!q || !points.length) return [];
  const qn = normText(q);
  const qg = grams2(q);
  const tfs = points.map((p) => grams2(`${p.text} ${p.gist} ${p.aliases.join(' ')}`));
  const N = points.length;
  const idf = (g: string): number => Math.log(1 + N / Math.max(1, tfs.filter((st) => st.has(g)).length));
  const ents = entitiesOf(q);
  const scored = points.map((p, idx) => {
    // ① 别名：整串 or ≥3 字片段
    let aliasHit = 0;
    for (const a of p.aliases) {
      const an = normText(a);
      if (an.length < 2) continue;
      if (qn.includes(an) || an.includes(qn)) { aliasHit = Math.max(aliasHit, 1); continue; }
      for (let len = an.length; len >= 3 && aliasHit < 0.8; len -= 1) {
        for (let i = 0; i + len <= an.length; i += 1) {
          if (qn.includes(an.slice(i, i + len))) { aliasHit = Math.max(aliasHit, 0.8); break; }
        }
      }
    }
    // ② 实体
    const hay = normText(`${p.text} ${p.gist} ${p.aliases.join(' ')} ${p.provenance}`);
    let entHit = 0;
    for (const e of ents) if (hay.includes(normText(e))) entHit = 1;
    // ③ idf 加权覆盖
    const mg = tfs[idx];
    let inter = 0;
    let total = 0;
    for (const g of qg) {
      const w = idf(g);
      total += w;
      if (mg.has(g)) inter += w;
    }
    const cov = total > 0 ? inter / total : 0;
    const base = Math.max(aliasHit, entHit * 0.9, cov * 0.8);
    if (base <= 0) return { p, s: 0 };
    const age = Math.max(0, (now - (Date.parse(p.ts) || now)) / 86400000);
    const hl = 30 * (1 + 0.3 * p.emotion + 0.8 * p.depth);
    const decay = Math.max(0, Math.min(1, 0.5 ** (age / Math.max(1, hl)) * p.fade));
    const score = base * (KIND_W[p.kindRaw] ?? 1) * (0.5 + 0.5 * decay) + 0.15 * p.depth + 0.08 * p.emotion;
    return { p, s: score };
  });
  return scored.filter((x) => x.s > 0.12).sort((a, b) => b.s - a.s).slice(0, Math.max(1, limit)).map((x) => x.p);
}

/** 测试用：清缓存。 */
export function clearShihaiCache(): void {
  cache = null;
}
