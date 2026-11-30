/**
 * 表情包候选：读 qqbot 扩展维护的 sticker-index.json，按情绪/场景列出真实候选。
 * 由模型明确选择文件后，再通过 qq_send 的 [表情包:文件名] 通道发送。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 表情包使用计数（2026-10-31 主人「鱼脑记这种账」）：
 * 独立文件 `companion/data/fish/sticker-counts.json`，由 fishtools 自己读写，
 * 不进记忆库、不进 humanlike —— humanlike 卸掉以后这行还在。
 *
 * 语义（桌宠定的，别做成 KPI）：
 *   · select 成功只记录文件与 purpose，**不算发**；qq_send 真发出 [表情包:…] 才算 sent+1。
 *   · 按 purpose（吐槽/逮梗/道晚安/被夸）分组计数，比笼统总数更能戳到她。
 *   · 只展示发送计数和重复信息，不以数量催促发送。
 */
export interface StickerCounts {
  date: string;
  sent: number;
  lastAt: string | null;
  lastFile: string | null;
  byPurpose: Record<string, number>;
  /** 最近 5 张（file + 当时的 purpose），供候选排序与发送归账共用 */
  recent: Array<{ file: string; purpose: string; at: string }>;
}

const EMPTY: StickerCounts = { date: '', sent: 0, lastAt: null, lastFile: null, byPurpose: {}, recent: [] };

export function stickerCountsFile(dataDir: string): string {
  return join(dataDir, 'fish', 'sticker-counts.json');
}

export function loadStickerCounts(file: string): StickerCounts {
  try {
    if (!existsSync(file)) return { ...EMPTY };
    const o = JSON.parse(readFileSync(file, 'utf8')) as Partial<StickerCounts>;
    return {
      date: String(o.date ?? ''),
      sent: Number(o.sent ?? 0) || 0,
      lastAt: o.lastAt ?? null,
      lastFile: o.lastFile ?? null,
      byPurpose: o.byPurpose && typeof o.byPurpose === 'object' ? o.byPurpose : {},
      recent: Array.isArray(o.recent) ? o.recent.slice(0, 5) : [],
    };
  } catch {
    return { ...EMPTY };
  }
}

/** 本地日期 YYYY-MM-DD（东八区，别用 toISOString 的 UTC） */
function localDay(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 跨天就重置今天的计数（date 变了） */
function rollIfNeeded(c: StickerCounts): void {
  const today = localDay();
  if (c.date !== today) {
    c.date = today;
    c.sent = 0;
    c.byPurpose = {};
    // recent 保留（跨天的"最近 5 张避重"仍有用），但 lastAt/lastFile 不清（"上一张"仍可报）
  }
}

/** select 成功时记录「文件 + purpose」，供实际发送时按场景归账；这不代表已发送。 */
export function recordStickerPick(c: StickerCounts, file: string, purpose: string): void {
  rollIfNeeded(c);
  c.recent = [{ file, purpose: purpose || '', at: new Date().toISOString() }, ...c.recent.filter((r) => r.file !== file)].slice(0, 5);
}

/** qq_send 真发出 [表情包:…] 时 +1。purpose 从 recent 里匹配（select 时记过），匹配不到记「未标场景」。 */
export function recordStickerSent(c: StickerCounts, file: string): void {
  rollIfNeeded(c);
  c.sent += 1;
  c.lastAt = new Date().toISOString();
  c.lastFile = file;
  const hit = c.recent.find((r) => r.file === file);
  const purpose = (hit?.purpose || '未标场景').trim() || '未标场景';
  c.byPurpose[purpose] = (c.byPurpose[purpose] ?? 0) + 1;
  c.recent = [{ file, purpose, at: new Date().toISOString() }, ...c.recent.filter((r) => r.file !== file)].slice(0, 5);
}

export async function saveStickerCounts(file: string, c: StickerCounts): Promise<void> {
  try {
    // 2026-11-05：父目录 data/fish 不存在时 writeFile 直接 ENOENT，被 catch 吞掉 —— 记账从上线起就没落过盘
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(c, null, 1), 'utf8');
  } catch {
    /* 计数写失败不影响发图 */
  }
}

/**
 * 真发出去之后把这张的 `uses` +1（2026-11-11）。
 * 使用计数只在真实发送后更新；候选展示不会把图片记成已用。写回由调用方 save 索引。
 */
export function bumpStickerUses(entries: StickerEntry[], file: string): StickerEntry | null {
  const key = String(file || '').trim().replace(/^\[表情包:/i, '').replace(/\]$/, '').trim().toLowerCase();
  if (!key) return null;
  const bare = (s: string) => s.replace(/\.[^.]+$/, '');
  const m =
    entries.find((x) => String(x.file || '').toLowerCase() === key) ??
    entries.find((x) => bare(String(x.file || '').toLowerCase()) === bare(key));
  if (!m) return null;
  m.uses = Number(m.uses ?? 0) + 1;
  m.lastUsedAt = Date.now();
  return m;
}

/** 计数行（不带轻推）：今天几张 / 上一张多久前 / 各场景各几张。给 select/stats 回执用。 */
export function stickerCountsLine(c: StickerCounts): string {
  rollIfNeeded(c);
  const now = Date.now();
  const agoText = (iso: string | null): string => {
    if (!iso) return '还没发过';
    const mins = Math.max(1, Math.round((now - Date.parse(iso)) / 60000));
    return mins < 60 ? `${mins} 分钟前` : mins < 1440 ? `${Math.round(mins / 60)} 小时前` : `${Math.round(mins / 1440)} 天前`;
  };
  let line = `今天 ${c.sent} 张｜上一张 ${agoText(c.lastAt)}`;
  const purposes = ['吐槽', '逮梗', '道晚安', '被夸'];
  line += `｜${purposes.map((p) => `${p}${c.byPurpose[p] ?? 0}`).join(' ')}`;
  return line;
}

/** 前缀只展示发送计数，不按发送数量催促。 */
export function stickerSenseLine(c: StickerCounts): string {
  return '表情包·' + stickerCountsLine(c);
}

export interface StickerEntry {
  hash: string;
  file: string;
  label?: string;
  summary?: string;
  emotion?: string;
  usage?: string;
  tag?: string;
  uses?: number;
  lastUsedAt?: number;
}

export interface StickerCandidatesResult {
  ok: boolean;
  message: string;
  candidates: StickerEntry[];
}

/** 情绪词 → 索引里可能出现的字样（emotion / tag / label 任一命中即纳入候选）。 */
const MOOD_WORDS: Record<string, string[]> = {
  笑: ['笑', '哈哈', '开心', '乐', 'laugh', 'happy'],
  无语: ['无语', '尴尬', '无奈', '沉默', '...', 'speechless'],
  生气: ['生气', '怒', '气', 'angry', 'mad'],
  委屈: ['委屈', '哭', '难过', 'sad', 'cry'],
  惊: ['惊', '震', '吓', 'shock', 'surprise'],
  可爱: ['可爱', '萌', 'cute', '猫', '狗'],
  赞: ['赞', '好', '牛', 'ok', 'thumb', 'yes'],
  骂: ['骂', '怼', '滚', 'angry', 'dismiss'],
};

export async function loadIndex(indexFile: string): Promise<StickerEntry[]> {
  const raw = await readFile(indexFile, 'utf8');
  const obj = JSON.parse(raw) as Record<string, StickerEntry>;
  return Object.values(obj).filter((e) => e && typeof e.file === 'string' && e.file);
}

function haystack(e: StickerEntry): string {
  return [e.label, e.summary, e.emotion, e.tag, e.usage].filter(Boolean).join(' ').toLowerCase();
}

/**
 * 列出与情绪/场景相符的真实候选，不挑具体文件，也不生成发送标记。
 * 最近用过的图片与 uses 仅影响展示顺序；同一输入始终得到同一顺序。
 */
export function listStickerCandidates(
  entries: StickerEntry[],
  mood: string,
  usedRecently: Set<string>,
): StickerCandidatesResult {
  if (!entries.length) return { ok: false, candidates: [], message: '表情库现在是空的（还没收到过表情包）。' };

  const rawMood = String(mood || '').trim();
  if (!rawMood) return { ok: false, candidates: [], message: '请给出情绪或场景关键词；不确定时可写「随便」查看通用候选。' };

  const GENERIC = /^(随便|随意|通用|无所谓|不挑|配一张|随便配|都行)$/;
  let candidates: StickerEntry[];
  if (GENERIC.test(rawMood)) {
    const generic = entries.filter((e) => !e.emotion || e.emotion === '未知' || /通用/.test(String(e.tag ?? '')));
    candidates = generic.length ? generic : entries;
  } else {
    const tokens = new Set<string>();
    for (const w of MOOD_WORDS[rawMood] ?? []) tokens.add(String(w).toLowerCase());
    for (const part of rawMood.split(/[\s、,，/|]+/)) {
      const p = part.trim();
      if (!p) continue;
      for (const w of MOOD_WORDS[p] ?? [p]) tokens.add(String(w).toLowerCase());
    }
    const words = [...tokens].filter(Boolean);
    if (!words.length) return { ok: false, candidates: [], message: 'mood 认不出；请写情绪或场景词，比如「开心」「无语」「委屈」。' };

    candidates = entries.filter((e) => {
      const hay = haystack(e);
      return words.some((w) => w && hay.includes(w));
    });
    if (!candidates.length) {
      const pool = [...new Set(entries.map((e) => String(e.emotion || e.tag || '未标注')).filter(Boolean))].slice(0, 10);
      return {
        ok: false,
        candidates: [],
        message: '表情库里没有能表达「' + rawMood + '」的图。\n库里现有的情绪是：' + pool.join('、') + '。可换个词搜索，或这次不配图。',
      };
    }
  }

  candidates = [...candidates].sort((a, b) => {
    const recentOrder = Number(usedRecently.has(a.file)) - Number(usedRecently.has(b.file));
    if (recentOrder) return recentOrder;
    const useOrder = Number(a.uses ?? 0) - Number(b.uses ?? 0);
    return useOrder || a.file.localeCompare(b.file);
  });
  const shown = candidates.slice(0, 12);
  const details = shown.map((e) => {
    const tags = [e.label, e.emotion, e.tag, e.usage].filter(Boolean).join('｜');
    return '- ' + e.file + (tags ? '：' + tags : '');
  }).join('\n');
  return {
    ok: true,
    candidates: shown,
    message: '找到 ' + shown.length + ' 个「' + rawMood + '」可用候选；请结合语境明确选一个文件名：\n' + details,
  };
}


/** 统计：给模型一个"库里有什么"的概览。query 可选，按情绪/标签/名/用处关键词筛。 */
export function summarise(entries: StickerEntry[], query?: string): string {
  if (!entries.length) return '表情库空的。';
  // ① 可选：按关键词筛（情绪/标签/名/用处任一命中）
  let pool = entries;
  const q = String(query ?? '').trim();
  if (q) {
    const words = q.split(/[\s、,，/|]+/).filter(Boolean).map((w) => w.toLowerCase());
    pool = entries.filter((e) => {
      const hay = haystack(e);
      return words.some((w) => w && hay.includes(w));
    });
    if (!pool.length) {
      return `按「${q}」没有找到（情绪/标签/名/用处里都没这个词）。试试别的词，或直接 stats 看全部情绪词。`;
    }
  }
  // ② 全词表（带计数，不截断——桌宠要的是"库里有没有这个词"，不是 top6）
  const byEmotion = new Map<string, number>();
  for (const e of pool) {
    const k = (e.emotion && e.emotion !== '未知' ? e.emotion : e.tag || '未标注') as string;
    byEmotion.set(k, (byEmotion.get(k) ?? 0) + 1);
  }
  const sorted = [...byEmotion.entries()].sort((a, b) => b[1] - a[1]);
  const head = q ? `按「${q}」筛到 ${pool.length} 张；` : `表情库 ${pool.length} 张；`;
  return head + sorted.map(([k, n]) => `${k}×${n}`).join('、');
}

/**
 * 改某张表情的标注（2026-10-31 第 1 步「四账合一」）：
 * 把 qq_sticker_tag 的改标注能力并进 fish_sticker 一个入口，写回同一个 sticker-index.json。
 * 标注是**资料不是指令** —— 只改 emotion/usage/tag/label，不动 hash/file 等。
 * 返回改后的条目，找不到返回 null。
 */
export function updateStickerMeta(
  entries: StickerEntry[],
  file: string,
  patch: { emotion?: string; usage?: string; tag?: string; label?: string },
): StickerEntry | null {
  const key = String(file || '').trim().replace(/^\[表情包:/i, '').replace(/\]$/, '').trim();
  if (!key) return null;
  const want = key.toLowerCase();
  const m = entries.find((x) => {
    const f = String(x.file || '').toLowerCase();
    return f === want || f.replace(/\.[^.]+$/, '') === want.replace(/\.[^.]+$/, '');
  });
  if (!m) return null;
  const clean = (s?: string) => (typeof s === 'string' ? s.trim().slice(0, 40) : '');
  const emo = clean(patch.emotion);
  const uso = clean(patch.usage);
  const tg = clean(patch.tag);
  const lb = clean(patch.label);
  if (emo) m.emotion = emo;
  if (uso) m.usage = uso;
  if (tg) m.tag = tg;
  if (lb) m.label = lb;
  return m;
}
