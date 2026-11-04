/**
 * 鱼脑 · 3D 星图的外部网页：一个只听 127.0.0.1 的小服务。
 *
 * 为什么要有它：Coo 的 World 只能往页里塞「面板」，面板永远被应用外壳包着
 * （左边导航、顶上页签）。要一张干净的 3D 图，就得自己发页面。
 *
 * 这个服务只做四件事：
 *   1. 发 HTML（`/`，深色外壳 + #root + <script src=/star.js>）
 *   2. 发前端产物（`/star.js`，dist 里那份 esbuild 打包的 three 星图）
 *   3. 回数据（`/api/graph` 识海点+连线，`/api/status` 惦记/目标/记忆统计）——直接读数据文件，不经 Core 接口
 *   4. 只绑 127.0.0.1；端口被占向后顺延，最多试 20 个
 *
 * 零假动画原则：所有返回的都是真实数据；前端只做一次性布局 + 用户交互旋转，
 * 不跑 requestAnimationFrame 持续动画，不做神经/星系波动假动效。
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { loadPoints } from './memory/shihai.ts';
import { loadEntries } from './memory/store.ts';
import { readRuntime, readDelta } from './runtime-status.ts';

export interface StarServerOptions {
  /** 想用的端口；被占就往后顺延。 */
  port: number;
  /** 记忆工作区目录（含 entries.jsonl / shihai/）。 */
  memDir: string;
  /** 前端产物（dist/star.js）的绝对路径。 */
  bundlePath: string;
  /** 起了或错了都说一句，便于在扩展日志里看见。 */
  log?: (message: string) => void;
  /**
   * 世界自己的实时状态（节拍器/复盘上次执行时间等，只在内存里）。
   * 面板把它和文件级统计一起显示，避免"看着像没在跑"。
   */
  runtime?: () => Record<string, unknown>;
  /** 「鱼脑 · 现状」网页版的 HTML（世界自己渲染；拿不到就返回 null）。 */
  statusHtml?: () => Promise<string | null>;
}

/** 页面外壳。CSS 变量按深色主题补齐，星图自己全 canvas，外壳只提供一个干净底。 */
const SHELL = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>鱼脑 · 星图</title>
<style>
html,body{margin:0;height:100%;background:#060a12;color:#e8ecf4;overflow:hidden;
  font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;}
#root{position:fixed;inset:0;}
</style>
</head>
<body>
<div id="root"></div>
<script type="module" src="/star.js"></script>
</body>
</html>
`;

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function text(res: ServerResponse, code: number, body: string, type = 'text/html; charset=utf-8'): void {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

/** 解析条目时间：库里有两种格式（19 字符本地、24 字符带 Z 的 UTC），统一成毫秒数。 */
function parseT(value: unknown): number {
  const s = String(value ?? '').trim();
  if (!s) return 0;
  const v = Date.parse(s);
  return Number.isNaN(v) ? 0 : v;
}

function readGraphData(memDir: string): Record<string, unknown> {
  const { points, degraded } = loadPoints(memDir);

  // 展平连线（点里的 links[] 是 {to,basis,weight}，前端要 from/to 两端）
  // 识海点连线：库里两端各记一次（正反各一条），这里按「无序对」去重，权重取大；
  // 不去重的话同一根线会被画两遍，additive 叠加后亮度翻倍，就是「白线扎眼」的元凶。
  // 注意：p.links[].to 存的是内部 id（m_xxx），不是 handle。
  // 以前当 handle 用，前端 posByHandle 全部 miss → 132 条点对点线一条都画不出来。
  const idToHandle = new Map<string, string>();
  for (const p of points) idToHandle.set(String(p.id), p.handle);
  const linkMap = new Map<string, { fromHandle: string; toHandle: string; basis: string; weight: number }>();
  const handleSet = new Set<string>();
  let linksDropped = 0;
  for (const p of points) {
    handleSet.add(p.handle);
    for (const l of p.links ?? []) {
      const rawTo = String(l.to ?? '');
      if (!rawTo) continue;
      const toHandle = idToHandle.get(rawTo) ?? (handleSet.has(rawTo) ? rawTo : '');
      if (!toHandle) { linksDropped += 1; continue; }
      if (toHandle === p.handle) continue;
      const weight = Number(l.weight) || 1;
      const basis = String(l.basis ?? '');
      const key = p.handle < toHandle ? `${p.handle}|${toHandle}` : `${toHandle}|${p.handle}`;
      const prev = linkMap.get(key);
      if (!prev || weight > prev.weight) linkMap.set(key, { fromHandle: p.handle, toHandle, basis, weight });
    }
  }
  const linkList = [...linkMap.values()];
  const linkRawCount = points.reduce((n, p) => n + (p.links ?? []).length, 0);

  // 情绪统计（mood → 数量）
  const moodCount = new Map<string, number>();
  // 来历统计（亲历 / 来历）
  const lailiCount = new Map<string, number>();
  // 种类统计
  const kindCount = new Map<string, number>();
  let mooded = 0;
  let linked = 0;
  for (const p of points) {
    if (p.mood) { moodCount.set(p.mood, (moodCount.get(p.mood) ?? 0) + 1); mooded += 1; }
    if (p.laili) lailiCount.set(p.laili, (lailiCount.get(p.laili) ?? 0) + 1);
    if (p.kind) kindCount.set(p.kind, (kindCount.get(p.kind) ?? 0) + 1);
    if ((p.links ?? []).length > 0) linked += 1;
  }

  // 记忆条目：region 计数 + 点样本（前端画成外圈暗星云，让「整个鱼脑」都有对应）
  const entries = loadEntries(`${memDir}/entries.jsonl`);
  const regionCount = new Map<string, number>();
  const memPoints: Array<{ id: string; t: string; region: string; level: string; text: string; weight: number; hits: number; important: boolean }> = [];
  let entryTotal = 0;
  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    entryTotal += 1;
    const r = e.region ?? '未分类';
    regionCount.set(r, (regionCount.get(r) ?? 0) + 1);
    if (memPoints.length < 6000) {
      memPoints.push({
        id: e.id,
        t: e.t,
        region: r,
        level: e.level ?? 'normal',
        text: String(e.text ?? '').replace(/\s+/g, ' ').slice(0, 90),
        weight: Number(e.weight ?? 1),
        hits: Number(e.hits ?? 0),
        important: (e.level ?? 'normal') === 'important',
      });
    }
  }

  // 星系之间的真实连线：edges.jsonl 的 temporal 边按 region 聚合（不是画的假线）
  const idRegion = new Map<string, string>();
  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    idRegion.set(e.id, e.region ?? '未分类');
  }
  const pairCount = new Map<string, number>();
  const edgesPath = `${memDir}/edges.jsonl`;
  if (existsSync(edgesPath)) {
    try {
      for (const line of readFileSync(edgesPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let o: { a?: string; b?: string };
        try { o = JSON.parse(line) as { a?: string; b?: string }; } catch { continue; }
        const ra = o.a ? idRegion.get(o.a) : undefined;
        const rb = o.b ? idRegion.get(o.b) : undefined;
        if (!ra || !rb || ra === rb) continue;
        const key = ra < rb ? `${ra}\u0000${rb}` : `${rb}\u0000${ra}`;
        pairCount.set(key, (pairCount.get(key) ?? 0) + 1);
      }
    } catch { /* 边文件读不了就当没有，不影响星图 */ }
  }
  const clusterLinks = [...pairCount.entries()]
    .map(([k, count]) => {
      const [a, b] = k.split('\u0000');
      return { a, b, count };
    })
    .filter((x) => x.count >= 8)
    .sort((x, y) => y.count - x.count)
    .slice(0, 40);

  // 核心（识海）→ 星系：识海点的 provenance 里 fish:e_xxx 落在哪个 region
  const coreCount = new Map<string, number>();
  for (const p of points) {
    const raw = String((p as { provenance?: string }).provenance ?? '');
    for (const m of raw.matchAll(/fish:(e_[A-Za-z0-9_\u4e00-\u9fff]+)/g)) {
      const r = idRegion.get(m[1]);
      if (r) coreCount.set(r, (coreCount.get(r) ?? 0) + 1);
    }
  }
  const coreLinks = [...coreCount.entries()].map(([region, count]) => ({ region, count }));

  // 每簇的真实统计（右栏要跟数据一一对应，不能估）
  const stats = new Map<string, { count: number; important: number; hits: number; weightSum: number; first: number; last: number; speakers: Map<string, number> }>();
  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    const r = e.region ?? '未分类';
    let x = stats.get(r);
    if (!x) { x = { count: 0, important: 0, hits: 0, weightSum: 0, first: 0, last: 0, speakers: new Map() }; stats.set(r, x); }
    x.count += 1;
    if ((e.level ?? 'normal') === 'important') x.important += 1;
    x.hits += Number(e.hits ?? 0);
    x.weightSum += Number(e.weight ?? 1);
    const tt = parseT(e.t);
    if (tt > 0 && (x.first === 0 || tt < x.first)) x.first = tt;
    if (tt > x.last) x.last = tt;
    const sp = String((e.src ?? {} as { speaker?: string }).speaker ?? '').trim();
    if (sp) x.speakers.set(sp, (x.speakers.get(sp) ?? 0) + 1);
  }
  const clusterStats = [...stats.entries()].map(([region, x]) => ({
    region,
    count: x.count,
    important: x.important,
    hits: x.hits,
    weightAvg: x.count ? Math.round((x.weightSum / x.count) * 100) / 100 : 0,
    first: x.first ? new Date(x.first).toISOString() : '',
    last: x.last ? new Date(x.last).toISOString() : '',
    speakers: [...x.speakers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, n]) => ({ name, n })),
  }));

  // 条目级真实边（temporal 链）：同簇全给（上限 1200 条），跨簇均匀抽样（上限 400 条）。
  // 每条边两端都是真实条目 id，前端按同一套确定性布局换算坐标 → 线是真接上的，不是凭空画的。
  const sameEdges: Array<{ a: string; b: string }> = [];
  const crossEdges: Array<{ a: string; b: string }> = [];
  if (existsSync(edgesPath)) {
    try {
      for (const line of readFileSync(edgesPath, 'utf8').split(String.fromCharCode(10))) {
        if (!line.trim()) continue;
        let o: { a?: string; b?: string };
        try { o = JSON.parse(line) as { a?: string; b?: string }; } catch { continue; }
        const a = o.a; const b = o.b;
        if (!a || !b) continue;
        const ra = idRegion.get(a); const rb = idRegion.get(b);
        if (!ra || !rb) continue;
        if (ra === rb) { if (sameEdges.length < 1200) sameEdges.push({ a, b }); }
        else crossEdges.push({ a, b });
      }
    } catch { /* 边文件读不了就当没有 */ }
  }
  const crossStep = Math.max(1, Math.ceil(crossEdges.length / 400));
  const crossPicked = crossEdges.filter((_, i) => i % crossStep === 0).slice(0, 400);

  return {
    points: points.map((p) => ({
      id: p.id,
      handle: p.handle,
      kind: p.kind,
      laili: p.laili,
      moodAfter: p.moodAfter ?? null,
      gist: p.gist,
      mood: p.mood,
      emotion: p.emotion,
      depth: p.depth,
      fade: p.fade,
      ts: p.ts,
      aliases: p.aliases ?? [],
      pointers: p.pointers ?? [],
      feeling: p.feeling,
      thought: p.thought,
      linkCount: (p.links ?? []).length,
    })),
    links: linkList,
    linkStats: { unique: linkList.length, raw: linkRawCount, dropped: linksDropped },
    clusterLinks,
    coreLinks,
    clusterStats,
    memoryEdges: { same: sameEdges, cross: crossPicked, sameTotal: sameEdges.length, crossTotal: crossEdges.length },
    stats: {
      points: points.length,
      degraded,
      mooded,
      linked,
      moods: Object.fromEntries(moodCount),
      laili: Object.fromEntries(lailiCount),
      kinds: Object.fromEntries(kindCount),
    },
    memory: {
      total: entryTotal,
      regions: Object.fromEntries(regionCount),
      points: memPoints,
    },
  };
}

function readStatusData(memDir: string): Record<string, unknown> {
  // 惦记 / 目标 / 学习笔记（读 data/fishtools/，若不存在则空）
  const dataDir = `${memDir}/../../data/fishtools`;
  const readJson = (name: string): unknown => {
    try {
      const f = `${dataDir}/${name}`;
      if (!existsSync(f)) return [];
      return JSON.parse(readFileSync(f, 'utf8'));
    } catch {
      return [];
    }
  };
  const mind = readJson('mind.json');
  const goals = readJson('goals.json');
  const notes = readJson('notes.json');

  const entries = loadEntries(`${memDir}/entries.jsonl`);
  let merged = 0, hidden = 0, visible = 0;
  for (const e of entries) {
    if (e.invalid) merged += 1;
    if (e.hidden) hidden += 1;
    if (!e.invalid && !e.hidden) visible += 1;
  }

  return {
    mind: Array.isArray(mind) ? mind.filter((m: any) => !m.doneAt && !m.droppedAt) : [],
    goals: Array.isArray(goals) ? goals.filter((g: any) => g.status === 'open' || g.status === 'doing') : [],
    notes: Array.isArray(notes) ? notes : [],
    memory: { rows: entries.length, visible, merged, hidden },
  };
}

/**
 * 记忆条目分页（右侧「记忆数据」栏用）：可按 region 过滤、按正文搜索。
 * 返回**带正文**，因为主人要「完整的把鱼脑的记忆数据展示出来」。
 */
function readMemoryPage(memDir: string, params: URLSearchParams): Record<string, unknown> {
  const region = (params.get('region') ?? '').trim();
  const q = (params.get('q') ?? '').trim().toLowerCase();
  const offset = Math.max(0, Number(params.get('offset') ?? 0) || 0);
  const limit = Math.min(400, Math.max(1, Number(params.get('limit') ?? 120) || 120));

  const entries = loadEntries(`${memDir}/entries.jsonl`);
  const regionCount = new Map<string, number>();
  const rows: Array<{
    id: string; t: string; region: string; level: string; text: string;
    weight: number; hits: number; invalid: boolean; hidden: boolean;
    src: { file?: string; line?: number; speaker?: string; chat?: string } | null;
  }> = [];

  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    const r = e.region ?? '未分类';
    regionCount.set(r, (regionCount.get(r) ?? 0) + 1);
    if (region && r !== region) continue;
    const body = String(e.text ?? '');
    if (q && !body.toLowerCase().includes(q)) continue;
    rows.push({
      id: e.id,
      t: e.t,
      region: r,
      level: e.level ?? 'normal',
      text: body,
      weight: Number(e.weight ?? 1),
      hits: Number(e.hits ?? 0),
      invalid: !!e.invalid,
      hidden: !!e.hidden,
      // 账号与昵称分开给前端：昵称会重名（不同群里同名昵称），账号才是判人的依据
      selfUnverified: !!(e as { selfUnverified?: boolean }).selfUnverified,
      src: (e.src ?? null) as {
        file?: string;
        line?: number;
        speaker?: string;
        chat?: string;
        senderId?: string;
        senderName?: string;
      } | null,
    });
  }
  rows.sort((a, b) => (parseT(b.t) - parseT(a.t)) || String(b.id).localeCompare(String(a.id)));

  return {
    total: rows.length,
    all: [...regionCount.values()].reduce((x, y) => x + y, 0),
    offset,
    limit,
    regions: Object.fromEntries(regionCount),
    items: rows.slice(offset, offset + limit),
  };
}

function readOneEntry(memDir: string, params: URLSearchParams): Record<string, unknown> {
  const id = (params.get('id') ?? '').trim();
  if (!id) return { error: '缺少 id' };
  const entries = loadEntries(`${memDir}/entries.jsonl`);
  const e = entries.find((x) => x.id === id);
  if (!e) return { error: `没有这条：${id}` };
  return {
    id: e.id,
    t: e.t,
    tMs: parseT(e.t),
    region: e.region ?? '未分类',
    level: e.level ?? 'normal',
    text: String(e.text ?? ''),
    weight: Number(e.weight ?? 1),
    hits: Number(e.hits ?? 0),
    invalid: !!e.invalid,
    hidden: !!e.hidden,
    tags: e.tags ?? [],
    src: e.src ?? null,
    valence: e.valence ?? null,
    hot: e.hot ?? null,
    imp: e.imp ?? null,
    textLen: String(e.text ?? '').length,
    truncated: String(e.text ?? '').length >= 299,
    srcLine: readSourceLine(memDir, e.src),
    links: Array.isArray(e.links) ? e.links : [],
  };
}

/** 读条目对应的源行原文，让「和实际对得上」可以当场核对。 */
function readSourceLine(memDir: string, src: unknown): { raw: string; ts?: string; body?: string } | null {
  const o = (src ?? {}) as { file?: string; line?: number };
  if (!o.file || !o.line) return null;
  try {
    const file = memDir + '/' + String(o.file).split('\\').join('/');
    if (!existsSync(file)) return null;
    const lines = readFileSync(file, 'utf8').split(String.fromCharCode(10));
    const raw = String(lines[Number(o.line) - 1] ?? '').trim();
    if (!raw) return null;
    const m = raw.match(/^-\s*(\d{1,2}:\d{2}(?::\d{2})?)\s+\*\*(.+?)\*\*[:：]\s*(.*)$/);
    if (m) return { raw, ts: m[1], body: m[3] };
    return { raw };
  } catch {
    return null;
  }
}

/** 库文件元信息：行数 / mtime / 口径计数（右栏「数据自检条」用）。 */
function readMetaData(memDir: string): Record<string, unknown> {
  const stat = (name: string): { lines: number; mtime: string } => {
    const file = memDir + '/' + name;
    try {
      if (!existsSync(file)) return { lines: 0, mtime: '' };
      const body = readFileSync(file, 'utf8');
      const lines = body.split(String.fromCharCode(10)).filter((x) => x.trim()).length;
      return { lines, mtime: new Date(statSync(file).mtimeMs).toISOString() };
    } catch {
      return { lines: 0, mtime: '' };
    }
  };
  const entries = loadEntries(`${memDir}/entries.jsonl`);
  let merged = 0, hidden = 0, visible = 0;
  for (const e of entries) {
    if (e.invalid) merged += 1;
    if (e.hidden) hidden += 1;
    if (!e.invalid && !e.hidden) visible += 1;
  }
  const { degraded } = loadPoints(memDir);
  return {
    files: { entries: stat('entries.jsonl'), edges: stat('edges.jsonl'), journal: stat('shihai/profiles/default/journal.jsonl') },
    counts: { rows: entries.length, visible, merged, hidden, degraded },
    builtAt: new Date().toISOString(),
  };
}

/** 单簇真实统计 + 分页条目（点进星系后右栏用）。 */
function readCluster(memDir: string, params: URLSearchParams): Record<string, unknown> {
  const region = (params.get('region') ?? '').trim();
  const offset = Math.max(0, Number(params.get('offset') ?? 0) || 0);
  const limit = Math.min(400, Math.max(1, Number(params.get('limit') ?? 120) || 120));
  const rows = loadEntries(`${memDir}/entries.jsonl`).filter((e) => !e.invalid && !e.hidden && (e.region ?? '未知') === region);
  const levels: Record<string, number> = {};
  const weightHist: Record<string, number> = {};
  const speakers = new Map<string, number>();
  let weightSum = 0, hitsSum = 0, hitsNonzero = 0, first = 0, last = 0;
  for (const e of rows) {
    const lv = e.level ?? 'normal';
    levels[lv] = (levels[lv] ?? 0) + 1;
    const w = Number(e.weight ?? 1);
    weightSum += w;
    weightHist[String(w)] = (weightHist[String(w)] ?? 0) + 1;
    const hits = Number(e.hits ?? 0);
    hitsSum += hits;
    if (hits > 0) hitsNonzero += 1;
    const tt = parseT(e.t);
    if (tt > 0 && (first === 0 || tt < first)) first = tt;
    if (tt > last) last = tt;
    const sp = String(((e.src ?? {}) as { speaker?: string }).speaker ?? '').trim();
    if (sp) speakers.set(sp, (speakers.get(sp) ?? 0) + 1);
  }
  rows.sort((a, b) => (parseT(b.t) - parseT(a.t)) || String(b.id).localeCompare(String(a.id)));
  const items = rows.slice(offset, offset + limit).map((e) => ({
    id: e.id, t: e.t, tMs: parseT(e.t), level: e.level ?? 'normal', weight: Number(e.weight ?? 1),
    hits: Number(e.hits ?? 0), text: String(e.text ?? ''), textLen: String(e.text ?? '').length,
    src: (e.src ?? null) as unknown,
  }));
  return {
    region,
    count: rows.length,
    timeSpan: { first: first ? new Date(first).toISOString() : '', last: last ? new Date(last).toISOString() : '', spanMs: last - first },
    levels,
    weight: { avg: rows.length ? Math.round((weightSum / rows.length) * 100) / 100 : 0, nonDefault: rows.filter((e) => Number(e.weight ?? 1) !== 1).length, hist: weightHist },
    hits: { sum: hitsSum, nonzero: hitsNonzero },
    speakers: [...speakers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, n]) => ({ name, n })),
    offset, limit, items,
  };
}

/** 起服务。返回 { server, port }；port 是实际监听端口（可能顺延了）。 */
export async function startStarServer(
  opts: StarServerOptions,
): Promise<{ server: Server; port: number } | null> {
  for (let i = 0; i < 20; i++) {
    const tryPort = opts.port + i;
    try {
      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        try {
          const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          const url = reqUrl.pathname;
          if (url === '/' || url === '/index.html') {
            text(res, 200, SHELL);
          } else if (url === '/panel') {
            const body = opts.statusHtml ? await opts.statusHtml() : null;
            text(
              res,
              200,
              body ??
                '<!doctype html><meta charset=utf-8><body style="background:#0b0d10;color:#e6e8eb;font:14px/1.6 sans-serif;padding:24px">现状页暂时拿不到数据（去看扩展日志）。</body>',
              'text/html; charset=utf-8',
            );
          } else if (url === '/star.js') {
            if (!existsSync(opts.bundlePath)) {
              text(res, 404, '/* star.js 未构建：请先跑 build:webui */', 'text/javascript; charset=utf-8');
              return;
            }
            text(res, 200, readFileSync(opts.bundlePath, 'utf8'), 'text/javascript; charset=utf-8');
          } else if (url === '/api/graph') {
            json(res, 200, readGraphData(opts.memDir));
          } else if (url === '/api/status') {
            json(res, 200, readStatusData(opts.memDir));
          } else if (url === '/api/memory') {
            json(res, 200, readMemoryPage(opts.memDir, reqUrl.searchParams));
          } else if (url === '/api/entry') {
            json(res, 200, readOneEntry(opts.memDir, reqUrl.searchParams));
          } else if (url === '/api/meta') {
            json(res, 200, readMetaData(opts.memDir));
          } else if (url === '/api/cluster') {
            json(res, 200, readCluster(opts.memDir, reqUrl.searchParams));
          } else if (url === '/api/runtime') {
            const snapshot = readRuntime(opts.memDir, `${opts.memDir}/../../data`) as Record<string, unknown>;
            let world: Record<string, unknown> | null = null;
            try {
              world = opts.runtime ? opts.runtime() : null;
            } catch {
              world = null;
            }
            json(res, 200, { ...snapshot, world });
          } else if (url === '/api/delta') {
            const since = Number(reqUrl.searchParams.get('since') ?? '0') || 0;
            json(res, 200, readDelta(opts.memDir, since, Number(reqUrl.searchParams.get('limit') ?? '200') || 200));
          } else {
            text(res, 404, 'not found');
          }
        } catch (err) {
          json(res, 500, { error: String((err as Error)?.message ?? err) });
        }
      });
      // listen 是异步的：必须等到 listening 才认为成功，
      // 否则端口被占时这里会返回"成功"，前端就会连到别人的服务上（world 快照会变 null）。
      const bound = await new Promise<boolean>((resolve) => {
        const onError = (): void => {
          server.removeListener('listening', onListening);
          resolve(false);
        };
        const onListening = (): void => {
          server.removeListener('error', onError);
          resolve(true);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(tryPort, '127.0.0.1');
      });
      if (bound) {
        opts.log?.(`[鱼脑·星图] http://127.0.0.1:${tryPort}/ 已起`);
        return { server, port: tryPort };
      }
      try {
        server.close();
      } catch {
        /* 已经关掉了 */
      }
    } catch {
      /* 继续试下一个端口 */
    }
  }
  opts.log?.('[鱼脑·星图] 起服务失败（端口 20 个都被占）');
  return null;
}
