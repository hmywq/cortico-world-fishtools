/**
 * import-qqa.ts —— 把 QQA（QQ Agent）的记忆资产导入 Coo 的新记忆层（08 v1.1 §9）
 *
 * 只读 QQA 归档，不写、不删源文件；产出的每条命题都带 src（file/line/speaker/chat），
 * 其中 file 指向 `qqagent资产/...` 归档相对路径，archivedPath 记绝对路径，方便 QQA 清理后回溯。
 *
 * 三路来源：
 *   1) memory-v2/chunks/*.json   → 每个小时块 1~3 条命题（话题 / 发言事实 / 时段行为）
 *   2) memory/<chatKey>/<uid>.json → 每人每会话 1 条 relation 命题（印象合并成一句）
 *   3) affinity.json              → 不进命题，只当**权重先验**（好感 ≥6 ×1.5，≤0 ×0.6）
 *
 * 纯 ESM TypeScript、零依赖，Node 24 类型剥离可跑。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from './store.ts';

const AFFINITY_BOOST_HIGH = 1.5;
const AFFINITY_BOOST_LOW = 0.6;

function readJson<T>(p: string): T | null {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return null;
  }
}

type Chunk = {
  id: string;
  chatKey?: string;
  dayKey?: string;
  hourKey?: string;
  timeOfDay?: string;
  when?: number;
  title?: string;
  summary?: string;
  keywords?: string[];
  snippets?: { ts?: number; who?: string; self?: boolean; text?: string; w?: number }[];
  msgCount?: number;
};

type PersonCard = { userId?: string; name?: string; impressions?: { content?: string; createdAt?: number }[]; updatedAt?: number };

type Affinity = { entries?: Record<string, { value?: number }> };

function isoOf(ms: number | undefined, dayKey?: string): string {
  if (ms && Number.isFinite(ms)) return new Date(ms).toISOString();
  if (dayKey) return dayKey + 'T00:00:00.000Z';
  return new Date(0).toISOString();
}

function boostOf(affinity: Affinity | null, uid: string): number {
  const v = affinity?.entries?.[uid]?.value;
  if (typeof v !== 'number') return 1;
  if (v >= 6) return AFFINITY_BOOST_HIGH;
  if (v <= 0) return AFFINITY_BOOST_LOW;
  return 1;
}

/** 导入选项：dirs 指向归档目录，batch 用于整批回滚。 */
export type ImportOpts = {
  memoryDir: string; // …/qqagent资产/memory-v2
  impressionDir: string; // …/qqagent资产/memory
  affinityFile: string; // …/qqagent资产/affinity.json
  absoluteRoot?: string; // 归档绝对根，写进 archivedPath
  batch?: string;
  /** 每小时块最多抽几条（默认 3），人物卡印象合并上限（默认 120 字） */
  maxPerChunk?: number;
};

export function importQqa(opts: ImportOpts): Entry[] {
  const batch = opts.batch ?? 'qqa';
  const maxPerChunk = opts.maxPerChunk ?? 3;
  const abs = opts.absoluteRoot ?? '';
  const affinity = readJson<Affinity>(opts.affinityFile);
  const out: Entry[] = [];

  // ── 1) 小时块 ─────────────────────────────────────────────
  const chunksDir = join(opts.memoryDir, 'chunks');
  if (existsSync(chunksDir)) {
    for (const file of readdirSync(chunksDir).filter((f) => f.endsWith('.json'))) {
      const c = readJson<Chunk>(join(chunksDir, file));
      if (!c || !c.id) continue;
      const chat = c.chatKey ?? 'unknown';
      const rel = 'qqagent资产/memory-v2/chunks/' + file;
      const absFile = abs ? abs + '/memory-v2/chunks/' + file : rel;
      const when = isoOf(c.when, c.dayKey);

      // a) 话题命题（summary + keywords）
      const topicText = [c.title, c.summary].filter(Boolean).join('；').slice(0, 160);
      if (topicText.length >= 6) {
        out.push({
          id: `q_${c.id}_topic`,
          text: topicText,
          t: when,
          region: 'episode',
          tags: ['QQA', chat, ...(c.keywords || []).slice(0, 3)],
          level: 'normal',
          weight: 1.5,
          valence: 0,
          hits: 0,
          lastHitAt: '',
          src: { file: rel, line: 1, speaker: '', chat, archivedPath: absFile },
          invalid: false,
          vec: null,
          batch,
        });
      }

      // b) 发言事实（取 snippets 里权重最高的 1~2 条）
      const snips = (c.snippets || [])
        .filter((s) => s && s.text && String(s.text).trim().length >= 6)
        .sort((a, b) => (b.w ?? 0) - (a.w ?? 0))
        .slice(0, Math.max(0, maxPerChunk - 1));
      snips.forEach((s, idx) => {
        const who = s.self ? '我' : String(s.who ?? '');
        out.push({
          id: `q_${c.id}_s${idx}`,
          text: String(s.text).replace(/\s+/g, ' ').slice(0, 140),
          t: isoOf(s.ts ?? c.when, c.dayKey),
          region: who && who !== '我' ? 'relation' : 'episode',
          tags: ['QQA', chat, who].filter(Boolean),
          level: 'normal',
          weight: (1.5) * (who && who !== '我' ? boostOf(affinity, String(s.who)) : 1),
          valence: 0,
          hits: 0,
          lastHitAt: '',
          src: { file: rel, line: 10 + idx, speaker: who, chat, archivedPath: absFile },
          invalid: false,
          vec: null,
          batch,
        });
      });
    }
  }

  // ── 2) 人物印象卡 ─────────────────────────────────────────
  if (existsSync(opts.impressionDir)) {
    for (const dir of readdirSync(opts.impressionDir)) {
      const chatDir = join(opts.impressionDir, dir);
      let files: string[] = [];
      try {
        files = readdirSync(chatDir).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of files) {
        const card = readJson<PersonCard>(join(chatDir, f));
        if (!card || !card.impressions || card.impressions.length === 0) continue;
        const text = card.impressions
          .map((i) => String(i.content ?? '').trim())
          .filter(Boolean)
          .join('；')
          .slice(0, 200);
        if (text.length < 6) continue;
        const rel = 'qqagent资产/memory/' + dir + '/' + f;
        out.push({
          id: `q_card_${dir}_${f.replace(/\.json$/, '')}`,
          text,
          t: isoOf(card.updatedAt),
          region: 'relation',
          tags: ['QQA', dir, String(card.name ?? '')].filter(Boolean),
          level: 'important',
          weight: 3.0 * boostOf(affinity, String(card.userId ?? '')),
          valence: 0,
          hits: 0,
          lastHitAt: '',
          src: { file: rel, line: 1, speaker: String(card.name ?? ''), chat: dir, archivedPath: abs ? abs + '/memory/' + dir + '/' + f : rel },
          invalid: false,
          vec: null,
          batch,
        });
      }
    }
  }

  return out;
}

/** 导入汇总：给日志/面板用。 */
export function summarizeImport(entries: Entry[]): { total: number; byRegion: Record<string, number>; chats: number } {
  const byRegion: Record<string, number> = {};
  const chats = new Set<string>();
  for (const e of entries) {
    byRegion[e.region] = (byRegion[e.region] ?? 0) + 1;
    if (e.src?.chat) chats.add(e.src.chat);
  }
  return { total: entries.length, byRegion, chats: chats.size };
}
