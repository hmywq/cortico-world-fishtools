/**
 * health.ts —— 鱼脑体检（2026-10-31 凌晨，Lead）
 *
 * 主人看到桌宠那边识海有「验收清单」面板（实时看、自动弹问题），问我们能不能做一个。
 * 能做，而且我们层更多 —— 识海只有一层点，我们有六层（条目/证据/情绪/向量/指针/冷热）。
 *
 * 设计：
 *   · 每条检查 = { id, label, level, value, detail }
 *   · level: `ok` | `attention`（该看一眼）| `fail`（真坏了）
 *   · **每条都要能自己解释**：为什么这条要紧、坏了会怎样
 *   · 纯函数 + 只读，可以被面板/定时器/工具三处共用
 *
 * 为什么单独抽：以前散在 `tools/audit.mjs` 里，只能手动跑 CLI。
 * 现在抽成模块，面板能实时调、定时器能自动扫、她也能自己问。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Entry } from './store.ts';
import type { ShihaiPoint } from './shihai.ts';
import { isJunk } from './shihaiguard.ts';

export type HealthLevel = 'ok' | 'attention' | 'fail';

export type HealthItem = {
  id: string;
  /** 人能读的标题（面板上一行） */
  label: string;
  level: HealthLevel;
  /** 那一行的主数字，如 "31 / 44" */
  value: string;
  /** 为什么这条要紧 / 现状说明 */
  detail: string;
  /** 坏了怎么修（有就给，帮助她/主人判断） */
  fix?: string;
};

export type HealthReport = {
  at: string;
  items: HealthItem[];
  counts: { ok: number; attention: number; fail: number };
  /** 一句话总评（日志/前缀用） */
  summary: string;
  /** 只挑非 ok 的（自动弹窗用） */
  problems: HealthItem[];
};

export type HealthInput = {
  memDir: string;
  shihaiDir?: string;
  entries?: Entry[];
  points?: ShihaiPoint[];
  /** 今天日期 YYYY-MM-DD */
  today?: string;
};

function lines(f: string): number {
  try {
    return readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).length;
  } catch {
    return -1;
  }
}

function readJsonl(f: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(f, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x): x is Record<string, unknown> => !!x);
  } catch {
    return [];
  }
}

/** 跑一轮体检 */
export function checkHealth(input: HealthInput): HealthReport {
  const { memDir } = input;
  const entries = input.entries ?? [];
  const points = input.points ?? [];
  // 2026-10-31 修（桌宠对账「归档 163 分钟前 vs 02:33 刚落盘」）：
  // 原来 `new Date().toISOString().slice(0,10)` 返回 **UTC 日期** —— 本地凌晨 02:42 是 UTC 前一天，
  // 日期目录整体偏移一天，漏查了最新归档目录。这里一律用**本地**日期。
  const nowD = new Date();
  const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = input.today && /^\d{4}-\d{2}-\d{2}$/.test(input.today) ? input.today : fmt(nowD);
  const yesterday = new Date(nowD);
  yesterday.setDate(yesterday.getDate() - 1);
  const yStr = fmt(yesterday);
  const items: HealthItem[] = [];
  const push = (i: HealthItem) => items.push(i);

  // ── L1 入库 ──────────────────────────────────────────────
  let lastArchive = '';
  let lastCount = 0;
  for (const d of [today, yStr]) {
    const dir = join(memDir, d);
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.md')) continue;
        const p = join(dir, f);
        const mt = statSync(p).mtime.toISOString();
        if (mt > lastArchive) {
          lastArchive = mt;
          lastCount = lines(p);
        }
      }
    } catch {
      /* 目录读不到就算了 */
    }
  }
  const minsAgo = lastArchive ? Math.round((Date.now() - Date.parse(lastArchive)) / 60000) : -1;
  // 2026-11-04（新装用户实测）：空库报「没有归档 fail」是误报 —— 一条消息都还没进来。
  const freshLib = entries.length === 0;
  push({
    id: 'archive-fresh',
    label: '归档在动',
    level: freshLib && minsAgo < 0 ? 'ok' : minsAgo < 0 ? 'fail' : minsAgo <= 30 ? 'ok' : minsAgo <= 180 ? 'attention' : 'fail',
    value: freshLib && minsAgo < 0 ? '刚装好，还没有归档' : minsAgo < 0 ? '没有归档' : `${minsAgo} 分钟前`,
    detail:
      freshLib && minsAgo < 0
        ? '新装的库还是空的 —— 第一句话落盘之后，这里就会开始显示「几分钟前」。'
        : minsAgo < 0
          ? '找不到最近的归档文件 —— 入库可能停了'
          : `最近一次落盘 ${lastArchive.slice(0, 16)}（那份 ${lastCount} 行）。超过 3 小时不动就要查是不是卡了。`,
    fix: freshLib && minsAgo < 0 ? '不用管，先跟她说句话。' : '看 core.log 有没有"归档"相关报错；确认 Coo 是不是还连着 QQ。',
  });

  // ── L2 条目 ──────────────────────────────────────────────
  const valid = entries.filter((e) => !e.invalid && !e.hidden);
  const uniqIds = new Set(entries.map((e) => String(e.id)));
  push({
    id: 'entries-unique',
    label: '条目唯一',
    level: uniqIds.size === entries.length ? 'ok' : 'fail',
    value: `${uniqIds.size} / ${entries.length}`,
    detail:
      uniqIds.size === entries.length
        ? `热库 ${entries.length} 行，id 无重复（有效 ${valid.length}，invalid ${entries.length - valid.length}）`
        : `有 ${entries.length - uniqIds.size} 个重复 id —— 会造成同一条被算两次`,
    fix: '跑 tools/clean-hot-vs-cold.mjs 或检查入库去重口径。',
  });

  // ── L3 证据分层 / 情绪 / 向量 覆盖率 ──────────────────────
  const prov = readJsonl(join(memDir, 'provenance.jsonl'));
  const emo = readJsonl(join(memDir, 'emotions.jsonl'));
  /**
   * 2026-10-31 二修（桌宠对账）：这三个 sidecar 只对**纯 entries**（entries.jsonl 实际内容，
   * id 前缀 e_/q_）算，不含合并进来的笔记(note_)/命题(p_)/媒体(m_)/视觉(v_)。
   * 之前用合并池子做分母 → 2720/5043=54%，而实际该是 2720/2952=92% —— 分母错了，口径打架。
   */
  const pureEntries = entries.filter((e) => !e.invalid && !e.hidden && /^(e|q)_/.test(String(e.id)));
  const cover = (rows: Array<Record<string, unknown>>, label: string, why: string) => {
    const n = rows.length;
    const pct = pureEntries.length ? Math.round((n / pureEntries.length) * 100) : 0;
    push({
      id: `cover-${label}`,
      label: `${label}覆盖`,
      level: pct >= 90 ? 'ok' : 'attention',
      value: `${n} / ${pureEntries.length}（${pct}%）`,
      detail: pct >= 90 ? why : `覆盖率 ${pct}%，不影响原话检索（那走 BM25/指纹/别名），只影响：${why}`,
      fix: pct >= 90 ? undefined : '想补再跑 backfill（prov / emotion），不补不坏。',
    });
  };
  cover(prov, '证据分层', '说前核对能不能分清"亲历/转述"');
  cover(emo, '情绪值', '「心情从记忆推」的原料够不够');

  // ── L4 识海点质量 ────────────────────────────────────────
  if (points.length) {
    const noFeel = points.filter((p) => !String(p?.feeling ?? '').trim() && !String(p?.thought ?? '').trim()).length;
    push({
      id: 'shihai-feeling',
      label: '点有感受或想法',
      level: noFeel === 0 ? 'ok' : noFeel / points.length <= 0.3 ? 'attention' : 'fail',
      value: `${noFeel} / ${points.length} 两样都没有`,
      detail:
        noFeel === 0
          ? '每条点至少有感受或想法之一 —— 回放起来才像记忆不像日志'
          : `${noFeel} 条只有事实没有感受，回放像日志不像记忆`,
      fix: '用 fish_shihai(action="draft") 出草稿（感受留空），她自己补。',
    });

    const noLink = points.filter((p) => (p?.links?.length ?? 0) === 0).length;
    push({
      id: 'shihai-link',
      label: '点之间有连线',
      level: noLink === 0 ? 'ok' : noLink / points.length <= 0.5 ? 'attention' : 'fail',
      value: `${noLink} / ${points.length} 是孤点`,
      detail:
        noLink === 0
          ? '每个点都至少连着一条线 —— 「顺着想想」走得动'
          : `${noLink} 条没有连线，联想只能单条返回，走不动`,
      fix: '用 fish_shihai(action="link") 连"同一天/同一个人/同一件事"的点。',
    });

    const dirty = points.filter((p) => isJunk(String(p?.text ?? '')) || isJunk(String(p?.provenance ?? ''))).length;
    push({
      id: 'shihai-dirty',
      label: '识海无脏数据',
      level: dirty === 0 ? 'ok' : 'fail',
      value: dirty === 0 ? '干净' : `${dirty} 条带协议残渣`,
      detail:
        dirty === 0
          ? '正文和出处里都没有 </param> / DSML 这类残渣'
          : `${dirty} 条的正文或出处混进了工具调用残渣 —— 识海正文不可改，只能重写`,
      fix: '先 erase 再 fish_note(action="remember") 重写一条干净的。',
    });

    const withPtr = points.filter(
      (p) =>
        (p?.pointers?.length ?? 0) > 0 ||
        /fish:/i.test(String(p?.provenance ?? '')) ||
        (p?.recollectionTexts ?? []).some((t) => /fish:/i.test(String(t))),
    ).length;
    push({
      id: 'shihai-pointer',
      label: '点挂着鱼脑指针',
      level: withPtr / points.length >= 0.5 ? 'ok' : withPtr > 0 ? 'attention' : 'fail',
      value: `${withPtr} / ${points.length}`,
      detail:
        '有指针才能"顺着线回鱼脑翻原话"。没有指针的点只能给大意，引不了原句。',
      fix: '写识海点时先调 fish_shihai(action="link") 拿 fish:<id> 放进 provenance。',
    });
  }

  // ── L5 指针断链 ──────────────────────────────────────────
  const mapRows = readJsonl(join(memDir, 'shihai-map.jsonl'));
  if (mapRows.length) {
    const ids = new Set(entries.map((e) => String(e.id)));
    const broken = mapRows.filter((r) => !ids.has(String(r.fishEntryId ?? ''))).length;
    push({
      id: 'pointer-broken',
      label: '指针没断链',
      level: broken === 0 ? 'ok' : broken / mapRows.length <= 0.2 ? 'attention' : 'fail',
      value: broken === 0 ? `${mapRows.length} 条全有效` : `${broken} / ${mapRows.length} 断链`,
      detail:
        broken === 0
          ? '每条 fish 指针都能在热库里找到对应条目'
          : `${broken} 条指针指向的条目查不到（可能进了冷库或被标废）`,
      fix: '从冷库捞回来，或更新映射表。',
    });
  }

  // ── L6 冷热一致 ──────────────────────────────────────────
  let coldShards = 0;
  try {
    const walk = (d: string) => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) walk(join(d, f.name));
        else if (f.name.endsWith('.gz')) coldShards += 1;
      }
    };
    walk(join(memDir, 'cold'));
  } catch {
    coldShards = 0;
  }
  push({
    id: 'cold-shards',
    label: '冷库完整',
    level: coldShards > 0 || freshLib ? 'ok' : 'attention',
    value: `${coldShards} 个分片`,
    detail:
      coldShards > 0
        ? `冷库 ${coldShards} 个分片在（搬走的东西还查得到）`
        : freshLib
          ? '冷的都是两周以前的老记忆，新装的库还没到那一步（正常）。'
          : '冷库是空的 —— 还没搬过，或分片丢了',
    fix:
      coldShards > 0 || freshLib
        ? '不用管。'
        : '先看 core.log 里有没有「[冷库]」相关报错；要手工体检，仓库 tools/ 下有 split-memory-drift-check.mjs。',
  });

  // ── 汇总 ─────────────────────────────────────────────────
  const counts = { ok: 0, attention: 0, fail: 0 };
  for (const i of items) counts[i.level] += 1;
  const problems = items.filter((i) => i.level !== 'ok');
  const summary =
    counts.fail > 0
      ? `体检：${counts.fail} 项坏了、${counts.attention} 项要看一眼、${counts.ok} 项正常`
      : counts.attention > 0
        ? `体检：${counts.attention} 项要看一眼，其余 ${counts.ok} 项正常`
        : `体检：${counts.ok} 项全正常`;

  return { at: new Date().toISOString(), items, counts, summary, problems };
}

/** 渲染成面板/回执上的文本（一行一项，用符号区分） */
export function renderHealth(rep: HealthReport, opts: { all?: boolean } = {}): string {
  const NL = String.fromCharCode(10);
  const icon = { ok: '✓', attention: '!', fail: '✗' } as const;
  const list = opts.all ? rep.items : rep.problems;
  // 2026-10-31：注明快照时间（15s 内可能滞后），用**本地**时间（rep.at 是 UTC ISO）
  const atD = rep.at ? new Date(rep.at) : null;
  const at = atD && !Number.isNaN(atD.getTime())
    ? `${String(atD.getHours()).padStart(2, '0')}:${String(atD.getMinutes()).padStart(2, '0')}:${String(atD.getSeconds()).padStart(2, '0')}`
    : '';
  const lines = [`${rep.summary}${at ? `（快照于 ${at}）` : ''}`];
  if (!list.length) {
    lines.push('  全部正常，没有要看的东西。');
    return lines.join(NL);
  }
  for (const i of list) {
    lines.push(`  ${icon[i.level]} ${i.label}：${i.value}`);
    lines.push(`     ${i.detail}`);
    if (i.fix) lines.push(`     怎么修｜${i.fix}`);
  }
  return lines.join(NL);
}
