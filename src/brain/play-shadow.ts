/**
 * play-shadow.ts —— ⑩ play 的 **shadow 模式接线**（2026-10-29 6号）
 *
 * 为什么 shadow：47 号万轮实测「一天只开玩 0.57 次」，而 `busy` 闸挡掉 **75.3% 的 tick**。
 * 也就是说在当前的真实消息密度下，她几乎永远"不闲"。如果直接让 ⑩ 真开玩，
 * 要么永远不玩（等于没接），要么一放开就刷屏。先 shadow 记录"她本来会不会玩、被哪道闸挡"，
 * 拿到分布再调 `minIdleMs`（47 号建议改成"她所在的那个会话安静 30 分钟"）。
 *
 * **题材源也换了**：原来读 `humanlike/learn.json`，现在用 `gamelearn.harvestGameNotes()`
 * ——从她自己的记忆里抽游戏名，每条带出处，不依赖人味。
 *
 * 输出 `memory/play-shadow.jsonl`（不进 decisions.jsonl，两类东西分开好复盘）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEFAULT_PLAY_CONFIG, EMPTY_PLAY_STATE, evaluatePlayTick, gameNotesOf,
  type GameNote, type PlayBlock, type PlayDecision, type PlayState,
} from './play.ts';

export type PlayShadowRow = {
  at: string;
  /** 会不会玩 */
  play: boolean;
  /** 不玩的话被哪道闸挡了 */
  blockedBy: PlayBlock | '';
  /** 为什么（一句话） */
  why: string;
  /** 精力 */
  energy: number;
  /** 距离上次有人说话多久（分钟） */
  idleMin: number;
  /** 手边有几个题材 */
  topics: number;
};

export function playShadowFile(memoryDir: string): string {
  return join(memoryDir, 'play-shadow.jsonl');
}

/** 涨得太大就折叠（只留最近 500 行） */
function trimIfHuge(file: string): void {
  try {
    const raw = readFileSync(file, 'utf8');
    const n = raw.split('\r\n').join('\n').split('\n').filter((l) => l.trim()).length;
    if (n > 2000) {
      const keep = raw.split('\r\n').join('\n').split('\n').filter((l) => l.trim()).slice(-500);
      writeFileSync(file, keep.join('\n') + '\n', 'utf8');
    }
  } catch {
    /* 裁剪失败不影响追加 */
  }
}

export type PlayShadowState = { play: PlayState; lastAt: number };

export function loadPlayState(memoryDir: string): PlayShadowState {
  const f = join(memoryDir, '.play-state.json');
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    return { play: { ...EMPTY_PLAY_STATE, ...(j.play || {}) }, lastAt: Number(j.lastAt) || 0 };
  } catch {
    return { play: { ...EMPTY_PLAY_STATE }, lastAt: 0 };
  }
}

/**
 * 跑一次 ⑩ 的 shadow 判定并落盘。**绝不改变任何实际行为**（不会真去玩、不会冒泡）。
 */
export function shadowPlayTick(input: {
  memoryDir: string;
  now: number;
  /** 她现在的状态（精力/手上有没有事） */
  portrait: { energy: number; activity?: string; activityUntil?: number };
  /** 题材来源 —— 用 `gamelearn.harvestGameNotes()` 的结果（替代 humanlife learn.json） */
  topics: GameNote[];
  /** 距离上一次任何对话多久（ms） */
  idleMs: number;
  /** 是否安静时段（深夜红线） */
  quiet: boolean;
  state: PlayShadowState;
}): { decision: PlayDecision; row: PlayShadowRow } {
  const now = input.now;
  const notes = gameNotesOf(input.topics as GameNote[]);
  const decision = evaluatePlayTick({
    now,
    portrait: {
      energy: Number(input.portrait.energy),
      activity: String(input.portrait.activity || ''),
      activityUntil: Number(input.portrait.activityUntil || 0),
    },
    notes,
    state: input.state.play,
    signals: { lastAnyMsgAgoMs: input.idleMs, quiet: input.quiet },
    cfg: { enabled: true },
  });

  const row: PlayShadowRow = {
    at: new Date(now).toISOString(),
    play: !!decision.play,
    blockedBy: decision.blockedBy || '',
    why: String(decision.why || '').slice(0, 60),
    energy: +Number(input.portrait.energy).toFixed(2),
    idleMin: Math.round(input.idleMs / 60000),
    topics: notes.length,
  };

  const dir = String(input.memoryDir || '');
  if (dir) {
    try {
      const f = playShadowFile(dir);
      const d = dirname(f);
      if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
      appendFileSync(f, JSON.stringify(row) + '\n', 'utf8');
      trimIfHuge(f);
    } catch {
      /* 落盘失败不影响任何行为 */
    }
  }
  return { decision, row };
}

/** 汇总：会不会玩 / 被什么挡（给报告和面板用） */
export function summarizePlay(rows: PlayShadowRow[]): { total: number; playRate: number; byBlock: Record<string, number> } {
  const byBlock: Record<string, number> = {};
  let playable = 0;
  for (const r of rows) {
    if (r.play) playable++;
    else if (r.blockedBy) byBlock[r.blockedBy] = (byBlock[r.blockedBy] || 0) + 1;
  }
  const total = rows.length;
  return { total, playRate: total ? +(playable / total).toFixed(3) : 0, byBlock };
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const now = Date.parse('2026-10-29T14:00:00+08:00');
  const st: PlayShadowState = { play: { ...EMPTY_PLAY_STATE }, lastAt: 0 };

  // 刚聊完 → busy
  const r1 = shadowPlayTick({ memoryDir: '', now, portrait: { energy: 0.8 }, topics: [{ kind: 'game', key: '博德之门' } as GameNote], idleMs: 5 * 60000, quiet: false, state: st });
  checks.push({ name: '刚聊完 → busy', pass: r1.row.blockedBy === 'busy', detail: r1.row.blockedBy });

  // 深夜 → quiet
  const r2 = shadowPlayTick({ memoryDir: '', now, portrait: { energy: 0.8 }, topics: [], idleMs: 60 * 60000, quiet: true, state: st });
  checks.push({ name: '深夜 → quiet（红线优先）', pass: r2.row.blockedBy === 'quiet' });

  // 累了 → tired
  const r3 = shadowPlayTick({ memoryDir: '', now, portrait: { energy: 0.2 }, topics: [], idleMs: 60 * 60000, quiet: false, state: st });
  checks.push({ name: '精力不够 → tired', pass: r3.row.blockedBy === 'tired' });

  // 没题材 → no-topic
  const r4 = shadowPlayTick({ memoryDir: '', now, portrait: { energy: 0.8 }, topics: [], idleMs: 60 * 60000, quiet: false, state: st });
  checks.push({ name: '没题材 → no-topic', pass: r4.row.blockedBy === 'no-topic', detail: r4.row.blockedBy });

  // 有题材且闲 → 应该会玩
  const r5 = shadowPlayTick({ memoryDir: '', now, portrait: { energy: 0.8 }, topics: [{ kind: 'game', key: '博德之门' } as GameNote], idleMs: 60 * 60000, quiet: false, state: st });
  checks.push({ name: '有题材 + 闲 + 有劲 → 会玩', pass: r5.row.play === true, detail: r5.row.why });

  checks.push({ name: '行字段齐全', pass: !!r5.row.at && typeof r5.row.energy === 'number' && r5.row.topics >= 1 });

  const sum = summarizePlay([r1.row, r2.row, r3.row, r5.row]);
  checks.push({ name: '汇总 total', pass: sum.total === 4 });
  checks.push({ name: '汇总按闸计数', pass: (sum.byBlock.busy || 0) >= 1 && (sum.byBlock.quiet || 0) >= 1, detail: JSON.stringify(sum.byBlock) });
  return { ok: checks.every((c) => c.pass), checks };
}
