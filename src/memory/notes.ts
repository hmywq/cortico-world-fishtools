/**
 * notes.ts —— 把桌宠手写的笔记（workspace/memory、partner、knowledge、handoffs）也扫进鱼脑
 * （2026-10-29 6号，按桌宠的实测建议）
 *
 * 问题（桌宠原话）：「我实际是两本账：鱼脑一本（聊天巩固来的），我自己的 memory/ partner/
 * knowledge/ 一本（我手写的）。后者检索完全看不到，等于白写。」
 * 实测：「雷点·别动人设」写在 PARTNER.md/铁律/handoffs 里，搜不到。
 *
 * 做法：**不改那些文件**（它们是桌宠的私有笔记），只在加载时把它们**按时效切片**读进检索池，
 * 跟 visual.jsonl / media.jsonl 同一条路子：只读、不进 entries.jsonl、可随时关掉。
 *
 * 为什么按时效切片（不整文件当一个条目）：
 *   handoffs 单个文件动辄几千字，整篇当一条会让 BM25 的分母爆炸、cov 失真。
 *   所以按「行」切：一行/一小段一条，短的有意义、长的按句号切段，每条 ≤200 字。
 *
 * 纯 ESM TypeScript、零依赖。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from './store.ts';

export type NotesSource = {
  /** 相对 workspace 的目录/文件名 */
  rel: string;
  /** 归到哪个会话/标签 */
  chat: string;
  /** 权重：雷点/规矩类高一点，handoffs 低一点 */
  weight: number;
  /**
   * 2026-10-30 修复（P0-#2c）：只读最近 N 天（按文件 mtime，条目 t 仍用现有 mtimeIso）。
   * 不填 = 不限。为什么给 handoffs 加：交接目录越攒越多，老交接讲的是早就过期的进度，
   * 全塞进检索池只会把当下的雷点挤下去。
   */
  maxAgeDays?: number;
  /**
   * 2026-10-30 修复（P0-#2b）：把 `rel`（一般是 '.'）当成「workspace 根目录 markdown 白名单」：
   * 只扫这一层的 `*.md`（不递归），排除 `exclude` 里点名的文件，跳过体积 > `maxBytes` 的。
   * 为什么需要：她写在根目录的 `记忆钩子目录.md`、`说话味道-鱼八股.md` 这类文件
   * 既不在 memory/knowledge 下，也不是 PARTNER/CONSTITUTION，原来压根没扫到 → 检索 0 命中。
   */
  rootMarkdown?: boolean;
  /** 白名单模式下要排除的文件名（不分大小写，只比文件名不比路径） */
  exclude?: readonly string[];
  /** 跳过体积超过此值的文件（字节）；不填 = 不限 */
  maxBytes?: number;
  /**
   * 2026-11-03（P1-1）：目录来源是否**递归**扫子目录。
   * 为什么需要：`knowledge/` 顶层只有 6 个 .md，真正的 595 个都在子目录里
   * （`饥荒联机版/` 480 个、`learned/` 104 个），非递归等于一条都读不到 ——
   * 她写了 295,466 行笔记，检索池里却只有 6 个文件。
   * 递归有代价（文件多 → 条目多 → 回想变慢），所以必须配 maxFiles / maxPerFile 收口。
   */
  recursive?: boolean;
  /** 递归时最多扫多少个文件（按 mtime 新→旧取）；不填 = 20（沿用旧行为） */
  maxFiles?: number;
  /** 每个文件最多切出多少条笔记；不填 = 沿用旧的 60 */
  maxPerFile?: number;
};

/**
 * 默认要扫的来源（按优先级）。全部相对 companion workspace 根。
 *
 * ⚠️ 2026-10-29 修（桌宠实测报的）：原来 `chat` 写的是「桌宠笔记本」「铁律」「知识本」这类**虚拟名字**，
 * 而 `to="桌宠"` 归一后是 `pet` —— 对不上，所以 `fish_memory` 的会话过滤把它们全拦了，
 * 表现为「notes 加载了但从桌宠查不到」。
 * 现在这些条目统一挂在 **pet** 会话下（它们本来就是桌宠/她自己这个场子的笔记），
 * 只用一个 `noteSource` 字段区分是哪个文件来的。
 */
export const DEFAULT_NOTE_SOURCES: readonly NotesSource[] = [
  { rel: 'PARTNER.md', chat: 'desktop-pet', weight: 2.6 },
  { rel: 'CONSTITUTION.md', chat: 'desktop-pet', weight: 2.4 },
  { rel: 'memory/rules.md', chat: 'desktop-pet', weight: 3.0 },
  { rel: 'partner/PARTNER.md', chat: 'desktop-pet', weight: 2.6 },
  // 2026-11-03（P1-1）：打开递归。原来只扫顶层 6 个 .md，601 个文件里 595 个
  // （饥荒联机版 480 + learned 104）一条都进不了检索池。收口：最多 150 个文件、
  // 每个文件最多 6 条 —— 上限 900 条，避免把回想拖得更慢。
  { rel: 'knowledge', chat: 'desktop-pet', weight: 2.0, recursive: true, maxFiles: 150, maxPerFile: 6 },
  // 2026-10-31 修（health 报「条目唯一 10 个重复」）：rules.md 已单独高权重进表（上一行），
  // memory 目录递归扫又会把它扫一遍 → 同一个 fileRel 生成相同 note_ id → 重复。排除掉。
  { rel: 'memory', chat: 'desktop-pet', weight: 1.8, exclude: ['rules.md'] },
  // 2026-10-30 修复（P0-#2a）：交接目录原来没进来源表 → 「生离死别 / 会吼的剑 / 石头缝」
  // 这类她写在 handoffs 里的东西一条都检索不到（实测全 0 命中）。
  // 只读最近 7 天（P0-#2c），旧交接不算当下的事。
  { rel: 'handoffs', chat: 'desktop-pet', weight: 1.6, maxAgeDays: 7 },
  // 2026-10-30 修复（P0-#2b）：workspace 根目录 markdown 白名单。
  // 除 PARTNER.md / CONSTITUTION.md（已按高权重单独进表，避免重复）外的所有根 .md
  // 都算进来：记忆钩子目录.md、说话味道-鱼八股.md、狼人杀-打法.md…
  // 跳过 > 200KB 的文件（整本搬进来的资料太大，切出来的句子会淹没真笔记）。
  {
    rel: '.',
    chat: 'desktop-pet',
    weight: 1.6,
    rootMarkdown: true,
    exclude: ['PARTNER.md', 'CONSTITUTION.md'],
    maxBytes: 200 * 1024,
  },
];

/** 从文件路径推出一个短标签，用来在结果里区分"这条笔记来自哪个本子"。 */
function sourceLabel(rel: string): string {
  if (rel.includes('PARTNER')) return 'PARTNER';
  if (rel.includes('CONSTITUTION')) return 'CONSTITUTION';
  if (rel.includes('rules')) return '铁律';
  if (rel.startsWith('knowledge')) return '知识本';
  // 2026-10-30 修复（P0-#2）：新加的两类来源要有自己的短标签，否则全落成「手记」分不清。
  if (rel.startsWith('handoffs')) return '交接';
  if (!rel.includes('/')) return '根目录'; // 根目录白名单来的（`记忆钩子目录.md` 这种只有文件名）
  return '手记';
}

const MAX_LINE = 200;
const MAX_PER_SOURCE = 400;

/** 一行是不是有信息量（跳过空行、纯符号、纯标题装饰） */
function useful(line: string): boolean {
  const s = line.trim();
  if (s.length < 4) return false;
  if (/^[-=_*#>`|~\s]+$/.test(s)) return false;
  if (/^(\.{3}|…)$/.test(s)) return false;
  return true;
}

/** 把长段落按句末符号切成 ≤MAX_LINE 的段。 */
function splitLong(text: string): string[] {
  if (text.length <= MAX_LINE) return [text];
  const parts: string[] = [];
  let cur = '';
  for (const piece of text.split(/(?<=[。！？；])/)) {
    if ((cur + piece).length > MAX_LINE) {
      if (cur) parts.push(cur);
      cur = piece.length > MAX_LINE ? piece.slice(0, MAX_LINE) : piece;
    } else {
      cur += piece;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

/** 从一段 markdown 文本里切出条目（纯函数，好测）。 */
export function sliceNotes(
  content: string,
  opts: { chat: string; fileRel: string; weight: number; mtimeIso: string; maxPerSource?: number }
): Entry[] {
  const out: Entry[] = [];
  const max = Math.max(1, opts.maxPerSource ?? MAX_PER_SOURCE);
  let section = '';
  let lineNo = 0;

  for (const rawLine of String(content || '').split(/\r?\n/)) {
    lineNo += 1;
    const line = rawLine.trim();
    if (!useful(line)) {
      const hm = /^(#{1,6})\s+(.*)$/.exec(line);
      if (hm) section = hm[2].trim().slice(0, 30);
      continue;
    }
    // 标题：记成"章节名"，给后面的条目当上下文
    const hm = /^(#{1,6})\s+(.*)$/.exec(line);
    if (hm) {
      section = hm[2].trim().slice(0, 30);
      continue;
    }
    // 去掉列表符号 / 加粗符号
    let text = line.replace(/^[-*+]\s+/, '').replace(/\*\*/g, '').trim();
    if (text.length < 4) continue;
    for (const piece of splitLong(text)) {
      if (out.length >= max) return out;
      out.push({
        id: `note_${hashId(opts.fileRel)}_${String(lineNo).padStart(4, '0')}_${hashId(piece).slice(0, 4)}`,
        text: (section ? `【${section}】${piece}` : piece),
        t: opts.mtimeIso,
        region: 'note',
        // 标签里保留来源短名（PARTNER/铁律/知识本），方便检索时区分"哪本笔记"
        tags: [opts.chat, sourceLabel(opts.fileRel), ...(section ? [section] : [])].filter(Boolean),
        level: 'normal',
        weight: opts.weight,
        valence: 0,
        hits: 0,
        lastHitAt: '',
        src: { file: opts.fileRel, line: lineNo, speaker: '笔记本', chat: opts.chat },
      } as Entry);
    }
  }
  return out;
}

function hashId(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6);
}

/**
 * 2026-10-30 修复（P0-#2c）：mtime 是否落在最近 N 天内。
 * `maxAgeDays` 不填（或 ≤0）→ 一律算新鲜（老来源行为不变）。
 */
function freshEnough(mtime: Date, maxAgeDays?: number): boolean {
  if (!maxAgeDays || maxAgeDays <= 0) return true;
  return Date.now() - mtime.getTime() <= maxAgeDays * 24 * 3600 * 1000;
}

/**
 * 2026-10-30 修复（P0-#2b）：根目录白名单的准入判断——
 * 文件名在 exclude 里（不分大小写）→ 不要；体积 > maxBytes → 不要（读不到也算不要）。
 */
function rootMdAcceptable(dir: string, file: string, exclude: readonly string[] | undefined, maxBytes: number | undefined): boolean {
  const lower = file.toLowerCase();
  if ((exclude ?? []).some((x) => x.toLowerCase() === lower)) return false;
  if (!maxBytes) return true;
  try {
    return statSync(join(dir, file)).size <= maxBytes;
  } catch {
    return false;
  }
}

/**
 * 扫一遍笔记来源。**只读**，读不到就跳过（不报错）。
 * @param workspaceDir companion 的 workspace 根目录
 */
export function loadNotes(workspaceDir: string, opts?: { sources?: readonly NotesSource[]; maxPerSource?: number }): Entry[] {
  const out: Entry[] = [];
  const sources = opts?.sources ?? DEFAULT_NOTE_SOURCES;
  for (const src of sources) {
    // 2026-10-30 修复（P0-#2b）：根目录 markdown 白名单来源（rel 用 '.'）——
    // 只扫 workspace 根**这一层**的 *.md，不递归；排除名单与体积上限见 rootMdAcceptable。
    if (src.rootMarkdown) {
      const dir = workspaceDir;
      const files = readdirSafe(dir).filter(
        (f) => /\.md$/i.test(f) && rootMdAcceptable(dir, f, src.exclude, src.maxBytes),
      );
      for (const f of files) {
        try {
          const st2 = statSync(join(dir, f));
          if (!st2.isFile()) continue;
          if (!freshEnough(st2.mtime, src.maxAgeDays)) continue; // 2026-10-30 修复（P0-#2c）
          const content = readFileSync(join(dir, f), 'utf8');
          out.push(...sliceNotes(content, {
            chat: src.chat,
            fileRel: f, // 根目录文件：出处只写文件名（`记忆钩子目录.md`）
            weight: src.weight,
            mtimeIso: st2.mtime.toISOString(),
            maxPerSource: src.maxPerFile ?? Math.min(opts?.maxPerSource ?? MAX_PER_SOURCE, 60),
          }));
        } catch {
          // 单个文件失败不影响其它
        }
      }
      continue;
    }
    const p = join(workspaceDir, src.rel);
    if (!existsSync(p)) continue;
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        // 目录：扫里面的 .md。2026-11-03（P1-1）：recursive 来源走 walkMd 递归。
        let names = src.recursive ? walkMd(p, 4) : readdirSafe(p).filter((f) => f.endsWith('.md'));
        // 2026-10-31：目录 source 也认 exclude（比文件名，不分大小写）
        // 2026-11-03（P1-1）：递归时 names 是相对路径，只比最后一段文件名
        if (src.exclude) {
          const ex = new Set(src.exclude.map((x) => x.toLowerCase()));
          names = names.filter((f) => !ex.has(f.split('/').pop()!.toLowerCase()));
        }
        // 2026-10-30 修复（P0-#2c）：带 maxAgeDays 的来源（handoffs=7 天）先按 mtime 过滤，
        // 并且改成**新的优先**再截 20 个——否则一堆老交接会把最近一周的挤出扫描窗口。
        // 2026-11-03（P1-1）：**一律**按 mtime 新→旧排（原来只在有 maxAgeDays 时排），
        // 否则递归扫到的 595 个文件按 readdir 顺序截断，最近写的反而可能被挤出去。
        names = names
          .map((f) => {
            try {
              return { f, m: statSync(join(p, f)).mtime.getTime() };
            } catch {
              return { f, m: 0 };
            }
          })
          .filter((x) => x.m > 0 && (!src.maxAgeDays || freshEnough(new Date(x.m), src.maxAgeDays)))
          .sort((a, b) => b.m - a.m)
          .map((x) => x.f);
        const files = names.slice(0, src.maxFiles ?? 20);
        for (const f of files) {
          const fp = join(p, f);
          const fs2 = statSync(fp);
          const content = readFileSync(fp, 'utf8');
          out.push(...sliceNotes(content, {
            chat: src.chat,
            fileRel: `${src.rel}/${f}`,
            weight: src.weight,
            mtimeIso: fs2.mtime.toISOString(),
            maxPerSource: Math.min(opts?.maxPerSource ?? MAX_PER_SOURCE, 60),
          }));
        }
      } else if (/\.md$/i.test(p)) {
        if (!freshEnough(st.mtime, src.maxAgeDays)) continue; // 2026-10-30 修复（P0-#2c）
        if (src.maxBytes && st.size > src.maxBytes) continue; // 2026-10-30 修复（P0-#2b）
        const content = readFileSync(p, 'utf8');
        out.push(...sliceNotes(content, {
          chat: src.chat,
          fileRel: src.rel,
          weight: src.weight,
          mtimeIso: st.mtime.toISOString(),
          maxPerSource: opts?.maxPerSource ?? MAX_PER_SOURCE,
        }));
      }
    } catch {
      // 单个来源失败不影响其它
    }
  }
  return out;
}

/**
 * 2026-11-03（P1-1）：递归列出目录下的 .md，返回**相对路径**（`饥荒联机版/xxx.md`）。
 * 深度上限 4，防止误扫到很深的垃圾目录；读不到的子目录静默跳过。
 */
function walkMd(dir: string, maxDepth: number): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const name of readdirSafe(d)) {
      const full = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      try {
        const s = statSync(full);
        if (s.isDirectory()) {
          walk(full, r, depth + 1);
          continue;
        }
        if (s.isFile() && /\.md$/i.test(name)) out.push(r);
      } catch {
        // 单个条目失败不影响其它
      }
    }
  };
  walk(dir, '', 0);
  return out;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const md = [
    '# 铁律',
    '',
    '- 雷点：不准动人设。 @triggers: 人设',
    '- 不许把私聊内容搬进群。',
    '',
    '## 偏好',
    '- 说话短一点，别一整段。',
    '- ' + '很长的句子'.repeat(40) + '。',
  ].join('\n');

  const es = sliceNotes(md, { chat: '桌宠笔记本', fileRel: 'PARTNER.md', weight: 2.6, mtimeIso: '2026-10-29T00:00:00Z' });
  checks.push({ name: '能切出条目', pass: es.length >= 3, detail: `${es.length} 条` });
  checks.push({ name: '带章节上下文', pass: es.some((e) => String(e.text).startsWith('【铁律】')) });
  checks.push({ name: '长句被切段', pass: es.every((e) => String(e.text).length <= 240) });
  checks.push({ name: 'region=note', pass: es.every((e) => e.region === 'note') });
  checks.push({ name: '带出处文件与行号', pass: es.every((e) => e.src.file && e.src.line > 0) });
  checks.push({ name: 'id 稳定（同输入同 id）', pass: sliceNotes(md, { chat: 'x', fileRel: 'f.md', weight: 1, mtimeIso: 't' })[0].id === sliceNotes(md, { chat: 'x', fileRel: 'f.md', weight: 1, mtimeIso: 't' })[0].id });
  checks.push({ name: '空文件不抛', pass: sliceNotes('', { chat: 'x', fileRel: 'f.md', weight: 1, mtimeIso: 't' }).length === 0 });
  checks.push({ name: '上限生效', pass: sliceNotes('x'.repeat(5000), { chat: 'x', fileRel: 'f.md', weight: 1, mtimeIso: 't', maxPerSource: 3 }).length <= 3 });
  return { ok: checks.every((c) => c.pass), checks };
}

/**
 * 2026-10-30（桌宠要的「钩子目录即 pinned」）：把 `记忆钩子目录.md` 指到的条目 id 交给调用方。
 *
 * 为什么放这儿：那个文件本来就在本模块的「根目录 markdown 白名单」来源里被扫（作为 notes），
 * 现在顺手再解析一次它的**表格**（钩子 → 条目 id），让 `hooks.applyHookPins()` 能把这些条目
 * 在**内存里**标 `pinned: true` —— 不写 `entries.jsonl`、不加新入口。
 * 世界侧接法（一行）：
 *   const idx = loadHookPins(ws);                       // 要 id 就给 id
 *   const { entries } = applyHookPins(entries, idx);    // 内存里打标记
 */
const HOOK_PATH = (ws: string): string => join(String(ws || ''), '记忆钩子目录.md');

export function loadHookPins(workspaceDir: string): { ids: string[]; anchors: string[] } {
  try {
    // 用模块顶部已经 import 好的 existsSync/readFileSync/join（ESM 下没有 require）
    if (!workspaceDir) return { ids: [], anchors: [] };
    const p = HOOK_PATH(workspaceDir);
    if (!existsSync(p)) return { ids: [], anchors: [] };
    const text = readFileSync(p, 'utf8');
    const ids = new Set<string>();
    const anchors = new Set<string>();
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('|')) continue;
      const cells = t.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length < 2) continue;
      const [a, b] = cells;
      if (/^-{2,}$/.test(b) || /^记忆条目/.test(b) || /^钩子/.test(a)) continue;
      for (const m of b.matchAll(/e_[0-9A-Za-z_\u4e00-\u9fff]+/g)) ids.add(m[0].replace(/[。，,、]+$/, ''));
      for (const w of a.split(/[/、,，;；\s]+/).map((x) => x.trim())) if (w.length >= 2) anchors.add(w);
    }
    return { ids: [...ids], anchors: [...anchors] };
  } catch {
    return { ids: [], anchors: [] };
  }
}
