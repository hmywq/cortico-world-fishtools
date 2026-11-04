/**
 * timeline.ts —— 按天的时间线（2026-10-30 深夜，Lead）
 *
 * 桌宠的原始需求（主人问「要不要加上时间，用一根线串起来」）：
 *   「要，但别做成长日志。每天一行摘要（那天做了什么、我心里怎么过的），像日历一格；
 *     点开一格 → 那天所有识海点 + 当天的鱼脑原话（带出处），能往下钻到原话。
 *     用途是回答『前天怎么样』『上次那件事』——现在只能按问题召回，顺时间翻不了。」
 *
 * 设计红线（按她的要求）：
 *   · **一天一行**，不把每条记忆摊在时间轴上（那就成日志本了）
 *   · 摘要用规则拼（零模型调用），分两半：**做了什么** / **心里怎么过的**
 *   · 细节留在格子里，点开才给
 *
 * 纯函数 + 只读。
 */

import type { ShihaiPoint } from './shihai.ts';
import type { Entry } from './store.ts';

export type DayCell = {
  /** YYYY-MM-DD */
  day: string;
  /** 「今天/昨天/前天」或「10-28」 */
  label: string;
  /** 识海点数量 */
  pointCount: number;
  /** 鱼脑条数 */
  entryCount: number;
  /** 情绪分布（只列出现过的） */
  moods: Array<{ mood: string; n: number }>;
  /** 那天做了什么（≤3 条，取自识海 gist；没有识海点就取鱼脑里最像"事件"的） */
  did: string[];
  /** 摘要一行（给她看的那一格） */
  line: string;
};

export type DayDetail = {
  day: string;
  label: string;
  /** 那天所有识海点（带感受/想法，是"心里怎么过的"主体） */
  points: Array<{
    handle: string;
    gist: string;
    mood: string;
    feeling: string;
    thought: string;
    ts: string;
  }>;
  /** 那天的鱼脑条目（按时间倒序，给原话和出处） */
  entries: Array<{
    id: string;
    ts: string;
    chat: string;
    speaker: string;
    text: string;
    file: string;
    line: number;
  }>;
  /** 一句总览 */
  summary: string;
};

/** 时间戳 → 本地日期 YYYY-MM-DD（按东八区，服务器就是本地） */
export function dayOf(ts: string): string {
  const s = String(ts ?? '').trim();
  if (!s) return '';
  // 已是 YYYY-MM-DD 开头
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) {
    // 若是 ISO 带 Z，转本地再取
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) {
        const y = d.getFullYear();
        const mo = String(d.getMonth() + 1).padStart(2, '0');
        const da = String(d.getDate()).padStart(2, '0');
        return `${y}-${mo}-${da}`;
      }
    }
    return m[1];
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 相对说法：今天 / 昨天 / 前天 / M-D */
export function labelOf(day: string, today = dayOf(new Date().toISOString())): string {
  if (!day) return '';
  if (day === today) return '今天';
  const t0 = new Date(`${today}T00:00:00`).getTime();
  const t1 = new Date(`${day}T00:00:00`).getTime();
  const diff = Math.round((t0 - t1) / 86400000);
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  if (diff > 2 && diff <= 6) return `${diff} 天前`;
  const mm = day.slice(5, 7);
  const dd = day.slice(8, 10);
  return `${Number(mm)}-${dd}`;
}

function clip(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
}

/**
 * 建「一天一格」的索引。
 * @param points 识海点
 * @param entries 鱼脑条目
 * @param opts.days 最多几天（默认 10）
 */
export function buildTimeline(
  points: ShihaiPoint[],
  entries: Entry[],
  opts: { days?: number; today?: string } = {},
): DayCell[] {
  const maxDays = Math.max(1, Math.min(60, Number(opts.days ?? 10)));
  const today = opts.today ?? dayOf(new Date().toISOString());
  const byDay = new Map<string, { pts: ShihaiPoint[]; es: Entry[] }>();

  const touch = (day: string) => {
    if (!byDay.has(day)) byDay.set(day, { pts: [], es: [] });
    return byDay.get(day)!;
  };

  for (const p of points) {
    const d = dayOf(String(p?.ts ?? ''));
    if (!d) continue;
    touch(d).pts.push(p);
  }
  for (const e of entries) {
    if (!e || e.invalid || e.hidden) continue;
    const d = dayOf(String(e.t ?? ''));
    if (!d) continue;
    touch(d).es.push(e);
  }

  const days = [...byDay.keys()].sort().reverse().slice(0, maxDays);
  return days.map((day) => {
    const { pts, es } = byDay.get(day)!;

    // 情绪分布
    const moodMap = new Map<string, number>();
    for (const p of pts) {
      const m = String(p?.mood ?? '').trim();
      if (m) moodMap.set(m, (moodMap.get(m) ?? 0) + 1);
    }
    const moods = [...moodMap.entries()]
      .map(([mood, n]) => ({ mood, n }))
      .sort((a, b) => b.n - a.n);

    // 「做了什么」：优先取识海点的 gist（那是她自己总结的）
    const did: string[] = [];
    for (const p of pts) {
      const g = clip(String(p?.gist ?? ''), 26);
      if (g && !did.includes(g)) did.push(g);
      if (did.length >= 3) break;
    }

    const label = labelOf(day, today);
    // 一格的样子：「昨天｜识海 3 点 · 鱼脑 1062 条 · 难过×1 心动×1 ｜做了什么」
    const bits: string[] = [];
    if (pts.length) bits.push(`识海 ${pts.length} 点`);
    if (es.length) bits.push(`鱼脑 ${es.length} 条`);
    if (moods.length) bits.push(moods.slice(0, 3).map((m) => `${m.mood}×${m.n}`).join(' '));
    const head = `${label}｜${bits.join(' · ') || '（没有记录）'}`;
    const line = did.length ? `${head}｜${did.join(' / ')}` : head;

    return {
      day,
      label,
      pointCount: pts.length,
      entryCount: es.length,
      moods,
      did,
      line,
    };
  });
}

/** 点开某一格：那天所有识海点 + 鱼脑条目（带出处） */
export function dayDetail(
  day: string,
  points: ShihaiPoint[],
  entries: Entry[],
  opts: { maxEntries?: number; today?: string } = {},
): DayDetail {
  const maxEntries = Math.max(1, Math.min(80, Number(opts.maxEntries ?? 25)));
  const today = opts.today ?? dayOf(new Date().toISOString());
  const pts = points.filter((p) => dayOf(String(p?.ts ?? '')) === day);
  const es = entries.filter((e) => e && !e.invalid && !e.hidden && dayOf(String(e.t ?? '')) === day);

  // 条目按时间倒序
  es.sort((a, b) => (String(a.t) < String(b.t) ? 1 : -1));

  return {
    day,
    label: labelOf(day, today),
    points: pts.map((p) => ({
      handle: String(p?.handle ?? ''),
      gist: String(p?.gist ?? ''),
      mood: String(p?.mood ?? ''),
      feeling: String(p?.feeling ?? ''),
      thought: String(p?.thought ?? ''),
      ts: String(p?.ts ?? ''),
    })),
    entries: es.slice(0, maxEntries).map((e) => ({
      id: String(e.id ?? ''),
      ts: String(e.t ?? ''),
      chat: String((e.src as { chat?: string } | undefined)?.chat ?? ''),
      speaker: String((e.src as { speaker?: string } | undefined)?.speaker ?? ''),
      text: String(e.text ?? ''),
      file: String((e.src as { file?: string } | undefined)?.file ?? ''),
      line: Number((e.src as { line?: number } | undefined)?.line ?? 0),
    })),
    summary:
      `那天识海记了 ${pts.length} 条，鱼脑有 ${es.length} 条流水` +
      (pts.length ? `；情绪：${[...new Set(pts.map((p) => p?.mood).filter(Boolean))].join(' / ') || '没标'}` : ''),
  };
}

/** 渲染「一根线」—— 只给一行的日期列表 */
export function renderTimelineLine(cells: DayCell[]): string {
  if (!cells.length) return '时间线上还没有记录。';
  const NL = String.fromCharCode(10);
  return [`时间线（最近 ${cells.length} 天，一天一行）：`, ...cells.map((c) => `  ${c.line}`)].join(NL);
}

/** 渲染某一天的详情 */
export function renderDayDetail(d: DayDetail): string {
  const NL = String.fromCharCode(10);
  const out: string[] = [`【${d.label} ${d.day}】${d.summary}`];

  if (d.points.length) {
    out.push('');
    out.push('那天心里怎么过的：');
    const _h0 = String(d.points[0]?.handle ?? '').trim();
    out.push(
      '  （下面识海原话截到 80/70 字；要看全：' +
        (_h0 ? `用 fish_memory(action="origin")(ref="${_h0}")——就是你上面看到的 #${_h0}，去掉 # 再传` : '用 fish_memory(action="origin")(ref="<上面那个句柄，去掉 #>")') +
        '；若那个点没挂鱼脑指针，它会直接说「没挂指针，查不到原话」，那就改用 fish_memory(action="recall") 问那件事，或 fish_memory(action="timeline")(day=YYYY-MM-DD) 只看这一天）',
    );
    for (const p of d.points) {
      out.push(`  #${p.handle}${p.mood ? `〔${p.mood}〕` : ''} ${clip(p.gist, 80)}`);
      if (p.feeling) out.push(`    感受｜${clip(p.feeling, 70)}`);
      if (p.thought) out.push(`    想法｜${clip(p.thought, 70)}`);
    }
  }

  if (d.entries.length) {
    out.push('');
    out.push(`那天说过的话（${d.entries.length} 条，倒序）：`);
    for (const e of d.entries.slice(0, 12)) {
      const when = e.ts.slice(11, 16);
      out.push(`  ${when} ${e.speaker || '?'}｜${clip(e.text, 46)}`);
      if (e.file) out.push(`      出处｜${e.file}:${e.line}`);
    }
    if (d.entries.length > 12) out.push(`  …还有 ${d.entries.length - 12} 条`);
  }

  if (!d.points.length && !d.entries.length) out.push('这天没有任何记录。');
  return out.join(NL);
}
