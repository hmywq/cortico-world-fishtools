/**
 * shihaiguard.ts —— 识海写入后的「事后体检」（2026-10-30 深夜，Lead）
 *
 * 为什么是「事后」而不是「事前拦」：
 *   主人 2026-10-30 定：**不改别人的包**（识海是 npm 包，改了下一次升级就没了，
 *   而且那不是我们的作品）。所以做 B 方案：
 *     **她写完 → 我们扫一遍 → 发现脏点记日志 + 面板显示**，不硬拦。
 *
 * 体检四类缺陷（都是实测真的发生过）：
 *   ① text 污染      —— 正文里混进 </param> / DSML 参数块（识海正文永久不可改，救不回来）
 *   ② provenance 污染 —— 出处字段里混进协议残渣
 *   ③ provenance 缺失 —— 她没填（不知道要填，或用了 recollect 补）
 *   ④ 别名冲突        —— 两个点用了同一批别名 → 搜这个别名会同时命中两条（假命中）
 *
 * 纯函数 + 只读。不含 IO，输入是重放出来的点数组。
 */

import type { ShihaiPoint } from './shihai.ts';

/** 协议残渣：模型工具调用被解析坏时漏进正文的标签 */
const PROTO_JUNK = /<\/?(?:text|parameter|invoke|antml|DSML)[^>]*>?/i;
const DSML_MARK = /DSML|antml:|<｜/;

export type GuardIssue = {
  kind: 'text-junk' | 'prov-junk' | 'prov-missing' | 'alias-clash';
  handle: string;
  id: string;
  /** 人能读的一句（面板/日志用） */
  detail: string;
  /** 可修吗（text 污染永久不可改，只能她重写） */
  fixable: boolean;
};

export type GuardReport = {
  total: number;
  clean: number;
  issues: GuardIssue[];
  byKind: Record<GuardIssue['kind'], number>;
  /** 一句话总结（日志用） */
  summary: string;
};

/** 单点的协议残渣检测 */
export function isJunk(s: string): boolean {
  const t = String(s ?? '');
  if (!t) return false;
  return PROTO_JUNK.test(t) || DSML_MARK.test(t);
}

/**
 * 扫一遍所有点，返回体检报告。
 * @param points 重放出来的识海点
 */
export function guardPoints(points: ShihaiPoint[]): GuardReport {
  const issues: GuardIssue[] = [];
  const byKind: Record<GuardIssue['kind'], number> = {
    'text-junk': 0,
    'prov-junk': 0,
    'prov-missing': 0,
    'alias-clash': 0,
  };

  // 别名 → 挂了哪些点（≥2 个就算冲突）
  const aliasOwners = new Map<string, Set<string>>();

  for (const p of points) {
    const handle = String(p?.handle ?? '?');
    const id = String(p?.id ?? '');
    if (!id) continue;

    // ① 正文污染
    const text = String(p?.text ?? '');
    if (isJunk(text)) {
      byKind['text-junk'] += 1;
      issues.push({
        kind: 'text-junk',
        handle,
        id,
        detail: `正文里混进了协议残渣（识海正文永久不可改，只能重写一条）`,
        fixable: false,
      });
    }

    // ②③ 出处
    const prov = String(p?.provenance ?? '');
    if (prov) {
      if (isJunk(prov)) {
        byKind['prov-junk'] += 1;
        issues.push({
          kind: 'prov-junk',
          handle,
          id,
          detail: `出处字段里有协议残渣：${prov.slice(0, 40)}`,
          fixable: true,
        });
      }
    } else {
      // 没有 provenance，但 recollectionTexts 里可能有 fish: 指针（她常用 recollect 补）—— 那也算有
      const hasPointer =
        (p?.pointers?.length ?? 0) > 0 ||
        (p?.recollectionTexts ?? []).some((t) => /fish:/i.test(String(t)));
      if (!hasPointer) {
        byKind['prov-missing'] += 1;
        issues.push({
          kind: 'prov-missing',
          handle,
          id,
          detail: '没挂鱼脑指针 —— 以后想引原话会找不到出处',
          fixable: true,
        });
      }
    }

    // ④ 别名归属
    for (const a of p?.aliases ?? []) {
      const key = String(a ?? '').trim();
      if (key.length < 2) continue;
      if (!aliasOwners.has(key)) aliasOwners.set(key, new Set());
      aliasOwners.get(key)!.add(handle);
    }
  }

  for (const [alias, owners] of aliasOwners) {
    if (owners.size < 2) continue;
    byKind['alias-clash'] += 1;
    issues.push({
      kind: 'alias-clash',
      handle: [...owners].join('/'),
      id: '',
      detail: `别名「${alias}」被 ${owners.size} 个点共用（#${[...owners].join(' #')}）→ 搜它会同时命中，属假命中`,
      fixable: true,
    });
  }

  const clean = points.length - new Set(issues.filter((i) => i.kind !== 'alias-clash').map((i) => i.id)).size;
  const bad = points.length - clean;
  const summary =
    bad === 0
      ? `识海 ${points.length} 个点全部干净`
      : `识海 ${points.length} 个点，${bad} 个有缺陷（正文污染 ${byKind['text-junk']} / 出处污染 ${byKind['prov-junk']} / 缺指针 ${byKind['prov-missing']} / 别名冲突 ${byKind['alias-clash']} 组）`;

  return { total: points.length, clean, issues, byKind, summary };
}

/** 面板/回执用：最多列几条 */
export function renderGuardShort(rep: GuardReport, max = 5): string {
  if (!rep.issues.length) return rep.summary;
  const NL = String.fromCharCode(10);
  const lines = [rep.summary];
  for (const i of rep.issues.slice(0, max)) {
    lines.push(`  · #${i.handle} ${i.detail}${i.fixable ? '' : '（这条改不了）'}`);
  }
  if (rep.issues.length > max) lines.push(`  …还有 ${rep.issues.length - max} 条`);
  return lines.join(NL);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-31（Lead：接线死代码）—— 把"重放识海 journal 再体检"这段 IO 也收到这里。
//
// 背景：`world.ts` 里原来手抄了一遍同样的逻辑（自己 walk journal、自己写正则、自己判 provState），
// 和本文件成了两份实现。现在只留这一份：world 的 `shihaiGuard()` 退化成一行委托。
//
// 返回结构保持与手抄版**逐字段一致**（三个调用点都依赖它，不能改形状）。
// ─────────────────────────────────────────────────────────────────────────────
export type GuardScanPoint = {
  id: string;
  gist: string;
  textPolluted: boolean;
  provState: 'ok' | 'missing' | 'polluted';
  aliases: string[];
  cleanText: string;
  /** 只在 provenance 里找到的指针 */
  pointer: string;
  /** prov / 正文 / recollect 任何地方找到的指针 */
  pointerAny: string;
};

export type GuardScan = {
  journals: string[];
  points: GuardScanPoint[];
  textPolluted: string[];
  provPolluted: string[];
  provMissing: string[];
  aliasConflicts: Array<{ alias: string; ids: string[] }>;
};

/** 正文/出处里算"污染"的协议残渣（与手抄版同一套正则）。 */
const POLLUTED_RE = /<\/param>|DSML|<\/provenance>/i;
/** 指针：`fish:e_xxx`（识海那边用它指回鱼脑条目）。 */
const FISH_PTR_RE = /fish:(e_[A-Za-z0-9_\u4e00-\u9fff]{4,})/;

/** 把正文裁到第一个协议残渣之前（给"清理版摘要"用）。 */
export function cleanOf(text: string): string {
  const x = String(text || '');
  const cut = x.search(/<\/param>|DSML|<\/provenance>|<\/?[a-z][a-z0-9_-]*\s*[^>]*>/i);
  return (cut > 0 ? x.slice(0, cut) : x).trim();
}

/**
 * 扫一遍识海档案目录（`<base>/profiles/<档>/journal.jsonl`），重放出点并体检。
 * @param base 识海的 data 目录（`…/data/shihai`）
 */
export function guardScan(base: string, opts: { readFile?: (f: string) => string; listDir?: (d: string) => string[]; exists?: (p: string) => boolean; joinPath?: (...p: string[]) => string } = {}): GuardScan {
  const out: GuardScan = { journals: [], points: [], textPolluted: [], provPolluted: [], provMissing: [], aliasConflicts: [] };
  if (!base) return out;
  const exists = opts.exists ?? ((p: string) => existsRaw(p));
  const listDir = opts.listDir ?? ((d: string) => readdirRaw(d));
  const readFile = opts.readFile ?? ((f: string) => readRaw(f, "utf8"));
  const joinPath = opts.joinPath ?? ((...p: string[]) => join(...p));
  const profiles = joinPath(base, 'profiles');
  if (!exists(profiles)) return out;
  for (const pdir of listDir(profiles)) {
    const jf = joinPath(profiles, pdir, 'journal.jsonl');
    if (!exists(jf)) continue;
    out.journals.push(jf);
    for (const line of readFile(jf).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row: { op?: string; m?: Record<string, unknown> } | null = null;
      try {
        row = JSON.parse(line) as { op?: string; m?: Record<string, unknown> };
      } catch {
        continue;
      }
      if (String(row?.op ?? '') !== 'add') continue;
      const m = (row?.m ?? {}) as Record<string, unknown>;
      const text = String(m.text ?? '');
      const provStr = m.provenance == null ? '' : String(m.provenance);
      const provState: 'ok' | 'missing' | 'polluted' = !provStr.trim() ? 'missing' : /[<>]|DSML/.test(provStr) ? 'polluted' : 'ok';
      out.points.push({
        id: String(m.id ?? ''),
        gist: String(m.gist ?? '').slice(0, 40),
        textPolluted: POLLUTED_RE.test(text),
        provState,
        aliases: Array.isArray(m.aliases) ? (m.aliases as unknown[]).map(String) : [],
        cleanText: cleanOf(text),
        pointer: (provStr.match(FISH_PTR_RE) || [])[1] ?? '',
        pointerAny: (line.match(FISH_PTR_RE) || [])[1] ?? '',
      });
    }
  }
  out.textPolluted = out.points.filter((p) => p.textPolluted).map((p) => p.id);
  out.provPolluted = out.points.filter((p) => p.provState === 'polluted').map((p) => p.id);
  out.provMissing = out.points.filter((p) => p.provState === 'missing').map((p) => p.id);
  const byAlias = new Map<string, string[]>();
  for (const p of out.points) {
    for (const a of p.aliases) {
      const k = String(a || '').trim();
      if (!k) continue;
      const arr = byAlias.get(k) ?? [];
      arr.push(p.id);
      byAlias.set(k, arr);
    }
  }
  out.aliasConflicts = [...byAlias.entries()]
    .filter(([, ids]) => new Set(ids).size > 1)
    .map(([alias, ids]) => ({ alias, ids: [...new Set(ids)] }));
  return out;
}

// 默认 IO（放最后，保持上面的纯逻辑可注入测试）
import { existsSync as existsRaw, readdirSync as readdirRaw, readFileSync as readRaw } from 'node:fs';
import { join } from 'node:path';
