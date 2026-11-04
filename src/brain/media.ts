/**
 * 看视频（鱼脑 ③）—— 让 `browser.video.scene` 进记忆。
 *
 * 为什么单独一个模块：这个事件的原料**已经躺在库里 125 条**，一条都没进过记忆
 * （`entries.jsonl` 里 grep `browser.video` 是空的）。全清单里这是「投入最小、
 * 产出最直接」的一件 —— 不用新建管道，只是把已有的东西接到 W11 刚通的记忆链上。
 *
 * 事件长这样（`data/runs/<run>/events.jsonl`）：
 * ```
 * text: "[视频] 《【博德之门3】附伤机制超详解！全网最细最易懂！》 现在 1:05 / 17:13,播放中。
 *        画面 5 格(3×2,左→右、上→下):0:50、0:59、1:01、1:03、1:05(最新)
 *        检测:0:56 画面切换
 *        视频弹幕 0:50–1:05 共 3 条:0:50 360h前来摸索;0:54 博德大学习是吧？;1:00 比上课还认真"
 * ```
 * 它是**采样**（每十几秒一条），不是「一次观看」—— 所以这里要做的是**聚合**：
 * 同一标题 + 相邻事件间隔 < 10 分钟 → 同一次观看，合成一条可回忆的记忆。
 */

import { existsSync, readFileSync, readdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry, EntryLevel } from '../memory/store.ts';
import { computeGua } from '../memory/gua.ts';

export interface WatchSession {
  id: string;
  title: string;
  /** 视频总时长（`17:13`） */
  duration: string;
  /** 看到的最远位置（秒） */
  watchedSec: number;
  /** 总时长（秒） */
  totalSec: number;
  /** 看完的比例 0~1 */
  progress: number;
  startedAt: string;
  endedAt: string;
  sceneCount: number;
  /** 去重后的弹幕，最多 15 条 */
  danmaku: string[];
  /** 画面切换点 */
  cuts: string[];
  /** 采样条数 */
  samples: number;
}

export interface MediaOpts {
  /** 相邻两条事件间隔超过这个毫秒数就算「另一次观看」，默认 10 分钟 */
  gapMs?: number;
  /** 只看这个时间之后的事件（ISO），不传就全量 */
  since?: string;
}

// ── 解析 ─────────────────────────────────────────────────────

/** `17:13` / `1:02:33` → 秒 */
export function clockToSec(s: string): number {
  const parts = String(s || '')
    .trim()
    .split(':')
    .map((x) => Number(x) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

export function secToClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

const TITLE_RE = /《([^》]+)》/;
const PROGRESS_RE = /现在\s*([\d:]+)\s*\/\s*([\d:]+)/;
const SCENE_RE = /画面\s*(\d+)\s*格/;
const CUT_RE = /检测[:：]([\d:]+)\s*画面切换/g;

/**
 * 抽弹幕。
 *
 * 原始文本是 `视频弹幕 0:00–0:15 共 4 条:0:00 开幕雷击;0:02 好久不见;…` ——
 * 头部那段 `0:00–0:15 共 4 条` 本身带冒号，直接用正则匹配「视频弹幕xxx:」会把头
 * 也吃成一条弹幕（实测出现过 `「00–0:15 共 4 条:0:00 开幕雷击」` 这种脏数据）。
 * 所以先定位 `视频弹幕`，再找它后面第一个 `条:`，从那里切。
 */
function extractDanmaku(t: string): string[] {
  const i = t.indexOf('视频弹幕');
  if (i < 0) return [];
  const rest = t.slice(i);
  const m = /条\s*[:：]\s*([^\n]*)/.exec(rest);
  const body = m ? m[1] : '';
  const out: string[] = [];
  for (const seg of body.split(/[;；]/)) {
    const s = seg.trim();
    if (!s) continue;
    const mm = /^([\d:]+)\s+(.+)$/.exec(s);
    if (mm) out.push(`${mm[1]} ${mm[2].trim()}`);
    else if (s.length > 1) out.push(s);
  }
  return out;
}

/** 从一条事件的 text 里抽出结构化字段 */
export function parseSceneText(text: string): {
  title: string;
  cur: number;
  total: number;
  scenes: number;
  danmaku: string[];
  cuts: string[];
} | null {
  const t = String(text || '');
  if (!t.includes('[视频]') && !t.includes('视频弹幕')) return null;
  const title = TITLE_RE.exec(t)?.[1]?.trim() ?? '';
  const pm = PROGRESS_RE.exec(t);
  if (!title && !pm) return null;
  const cur = pm ? clockToSec(pm[1]) : 0;
  const total = pm ? clockToSec(pm[2]) : 0;
  const scenes = Number(SCENE_RE.exec(t)?.[1] ?? 0) || 0;

  // 弹幕：`0:00 开幕雷击;0:02 好久不见;…` —— 分号分隔，每段「时间 内容」
  const danmaku: string[] = extractDanmaku(t);

  const cuts: string[] = [];
  let cm: RegExpExecArray | null;
  CUT_RE.lastIndex = 0;
  while ((cm = CUT_RE.exec(t))) cuts.push(cm[1]);

  return { title, cur, total, scenes, danmaku, cuts };
}

// ── 聚合 ─────────────────────────────────────────────────────

interface RawScene {
  at: string;
  title: string;
  cur: number;
  total: number;
  scenes: number;
  danmaku: string[];
  cuts: string[];
  cursor: number;
  chat: string;
}

/** 从 runs 里读出全部视频采样事件（只看需要的字段） */
export function readSceneEvents(runsDir: string, opts: MediaOpts = {}): RawScene[] {
  const gapMs = opts.gapMs ?? 10 * 60 * 1000;
  void gapMs;
  const sinceMs = opts.since ? Date.parse(opts.since) : 0;
  if (!existsSync(runsDir)) return [];
  const out: RawScene[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(runsDir).filter((d) => d.startsWith('r-'));
  } catch {
    return [];
  }
  for (const d of dirs) {
    const f = join(runsDir, d, 'events.jsonl');
    if (!existsSync(f)) continue;
    let raw = '';
    try {
      raw = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim() || !line.includes('video')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type !== 'browser.video.scene') continue;
        const parsed = parseSceneText(String(e.text || ''));
        if (!parsed) continue;
        const at = String(e.at || e.ts || '');
        if (sinceMs && at && Date.parse(at) < sinceMs) continue;
        out.push({
          at,
          title: parsed.title,
          cur: parsed.cur,
          total: parsed.total,
          scenes: parsed.scenes,
          danmaku: parsed.danmaku,
          cuts: parsed.cuts,
          cursor: Number(e.cursor) || 0,
          chat: String(e.meta?.conv || e.senderKey || 'browser'),
        });
      } catch {
        /* 坏行跳过 */
      }
    }
  }
  out.sort((a, b) => a.cursor - b.cursor || Date.parse(a.at) - Date.parse(b.at));
  return out;
}

/**
 * 聚合成「一次观看」。
 *
 * 判据：**同标题** 且 **相邻采样间隔 < gapMs**（默认 10 分钟）。
 * 不用 cursor 差 —— 因为中间可能插了别的会话的事件，cursor 不连续很正常。
 */
export function groupSessions(scenes: RawScene[], opts: MediaOpts = {}): WatchSession[] {
  const gapMs = opts.gapMs ?? 10 * 60 * 1000;
  const sessions: WatchSession[] = [];
  let cur: WatchSession | null = null;
  let lastMs = 0;
  let seen = new Set<string>();
  let cutSet = new Set<string>();

  const flush = () => {
    if (!cur) return;
    cur.danmaku = [...new Set(cur.danmaku)].slice(0, 15);
    cur.cuts = [...cutSet].slice(0, 8);
    cur.progress = cur.totalSec > 0 ? Math.min(1, Number((cur.watchedSec / cur.totalSec).toFixed(3))) : 0;
    cur.id = `m_${String(cur.startedAt || '').slice(0, 10).replace(/-/g, '')}_${String(sessions.length + 1).padStart(3, '0')}`;
    sessions.push(cur);
    cur = null;
    seen = new Set();
    cutSet = new Set();
  };

  for (const s of scenes) {
    const ms = Date.parse(s.at) || 0;
    const nextWatch = !cur || cur.title !== s.title || (lastMs && ms && ms - lastMs > gapMs);
    if (nextWatch) {
      flush();
      cur = {
        id: '',
        title: s.title || '（未知视频）',
        duration: secToClock(s.total),
        watchedSec: s.cur,
        totalSec: s.total,
        progress: 0,
        startedAt: s.at,
        endedAt: s.at,
        sceneCount: 0,
        danmaku: [],
        cuts: [],
        samples: 0,
      };
      lastMs = ms;
    }
    if (!cur) continue;
    cur.endedAt = s.at;
    cur.samples += 1;
    cur.watchedSec = Math.max(cur.watchedSec, s.cur);
    cur.totalSec = Math.max(cur.totalSec, s.total);
    cur.duration = secToClock(cur.totalSec);
    cur.sceneCount = Math.max(cur.sceneCount, s.scenes);
    for (const d of s.danmaku) if (!seen.has(d)) { seen.add(d); cur.danmaku.push(d); }
    for (const c of s.cuts) {
      if (!cutSet.has(c)) { cutSet.add(c); }
    }
    lastMs = ms || lastMs;
  }
  flush();
  return sessions;
}

/** 一次观看 → 一条可检索的记忆 */
export function sessionToEntry(s: WatchSession, chat = 'browser'): Entry {
  const pct = Math.round((s.progress || 0) * 100);
  const dm = s.danmaku.slice(0, 6).map((d) => `「${d}」`).join('、');
  const parts = [`看了《${s.title}》（${s.duration}），看到 ${secToClock(s.watchedSec)}，约 ${pct}%`];
  if (dm) parts.push(`弹幕在聊：${dm}`);
  if (s.cuts.length) parts.push(`画面在第 ${s.cuts.length} 处切换（${s.cuts.slice(0, 3).join(' / ')}）`);
  const text = parts.join('；') + '。';
  const t = s.startedAt || new Date().toISOString();
  return {
    id: s.id,
    text,
    t,
    region: 'episode',
    tags: ['browser', 'video', s.title.slice(0, 12)],
    gua: computeGua(text, 0.2, 1.5, t),
    level: 'normal' as EntryLevel,
    weight: 1.8,
    valence: 0.2,
    hits: 0,
    lastHitAt: '',
    src: { file: `browser/video`, line: 0, speaker: '', chat },
    batch: 'media',
  };
}

/** 落盘（append-only，人可读） */
export function appendSessions(file: string, list: WatchSession[]): number {
  if (!list.length) return 0;
  const lines = list.map((s) => JSON.stringify(s)).join('\n') + '\n';
  try {
    appendFileSync(file, lines, 'utf8');
    return list.length;
  } catch {
    return 0;
  }
}

/** 读回已落盘的观看记录，转成可检索的条目 */
export function loadMediaEntries(file: string, chat = 'browser'): Entry[] {
  if (!existsSync(file)) return [];
  const out: Entry[] = [];
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const seen = new Set<string>();
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const s = JSON.parse(t) as WatchSession;
      if (!s?.id || seen.has(s.id)) continue; // 同一个 id 只取最后一次落盘的（去重）
      seen.add(s.id);
      out.push(sessionToEntry(s, chat));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/**
 * 增量跑一次：扫事件库 → 聚合 → 只把**新的**观看追加进 `media.jsonl`。
 * 返回本次新增条数。设计成可反复调用（幂等），因为它挂在每次 archiveTick 上。
 */
export function syncOnce(runsDir: string, mediaFile: string, opts: MediaOpts = {}): { added: number; total: number } {
  const all = groupSessions(readSceneEvents(runsDir, opts), opts);
  const known = new Set<string>();
  if (existsSync(mediaFile)) {
    try {
      for (const line of readFileSync(mediaFile, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          known.add(String(JSON.parse(t)?.id || ''));
        } catch {
          /* 坏行跳过 */
        }
      }
    } catch {
      /* 读不了就当全空，最多重复写一次 */
    }
  }
  const fresh = all.filter((s) => !known.has(s.id));
  const added = appendSessions(mediaFile, fresh);
  return { added, total: all.length };
}

/** 自检：不需要 Coo 运行时 */
export function probe(runsDir: string, opts: MediaOpts = {}) {
  const scenes = readSceneEvents(runsDir, opts);
  const sessions = groupSessions(scenes, opts);
  return {
    scenes: scenes.length,
    sessions: sessions.length,
    titles: [...new Set(sessions.map((s) => s.title))].slice(0, 8),
    samples: sessions.slice(0, 3).map((s) => ({
      id: s.id,
      title: s.title,
      duration: s.duration,
      watched: secToClock(s.watchedSec),
      progress: s.progress,
      danmaku: s.danmaku.slice(0, 3),
      entry: sessionToEntry(s).text.slice(0, 120),
    })),
  };
}
