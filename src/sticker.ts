/**
 * 表情包挑选：读 qqbot 扩展自己维护的 `sticker-index.json`，按情绪/用法/标签打一分，
 * 挑一张最合适的，把**文件名**交回给模型 —— 发送仍然走 qq_send 的 `[表情包:文件名]`，
 * 这样不用重复实现发送、也不会和 qqbot 的图片库打架。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 表情包使用计数（2026-10-31 主人「鱼脑记这种账」）：
 * 独立文件 `companion/data/fish/sticker-counts.json`，由 fishtools 自己读写，
 * 不进记忆库、不进 humanlike —— humanlike 卸掉以后这行还在。
 *
 * 语义（桌宠定的，别做成 KPI）：
 *   · pick 只是候选，**不算发**；qq_send 正文带 [表情包:…] 真发出去才算 sent+1。
 *   · 按 purpose（吐槽/逮梗/道晚安/被夸）分组计数，比笼统总数更能戳到她。
 *   · 只提示两种情形：「今天 0 张」和「这张跟上一张重复」，发多了不批评。
 */
export interface StickerCounts {
  date: string;
  sent: number;
  lastAt: string | null;
  lastFile: string | null;
  byPurpose: Record<string, number>;
  /** 最近 5 张（file + 当时的 purpose），和 pick 避重共用同一份数据 */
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

/** pick 成功时记一笔「候选 + purpose」，供真发送时按场景归账。 */
export function recordStickerPick(c: StickerCounts, file: string, purpose: string): void {
  rollIfNeeded(c);
  c.recent = [{ file, purpose: purpose || '', at: new Date().toISOString() }, ...c.recent.filter((r) => r.file !== file)].slice(0, 5);
}

/** qq_send 真发出 [表情包:…] 时 +1。purpose 从 recent 里匹配（pick 时记过），匹配不到记「未标场景」。 */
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
    await writeFile(file, JSON.stringify(c, null, 1), 'utf8');
  } catch {
    /* 计数写失败不影响发图 */
  }
}

/** 计数行（不带轻推）：今天几张 / 上一张多久前 / 各场景各几张。给 pick/stats 回执用。 */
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

/** 前缀那一行 = 计数行 + 只在「今天 0 张」时轻推一句。别做成 KPI，发多了不批评。 */
export function stickerSenseLine(c: StickerCounts): string {
  const line = `表情包·${stickerCountsLine(c)}`;
  return c.sent === 0 ? `${line}｜今天还没发，逮着梗就配一张` : line;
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

export interface PickResult {
  ok: boolean;
  message: string;
  file?: string;
  why?: string;
}

/** 情绪词 → 索引里可能出现的字样（emotion / tag / label 任一命中即加分）。 */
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

/** 挑一张：情绪命中优先，其次用得少的（更耐看），最后随机兜底。 */
/**
 * 挑一张：情绪命中优先，其次用得少的（更耐看），最后随机兜底。
 *
 * ⚠️ 2026-10-29 修（主人实测报「图片都发错了」）：
 *   原逻辑：mood 词命中 +3，没命中就只剩「用得少」加分 + 随机数 0.9 ——
 *   **于是 mood 完全对不上时，等于随机抽一张**，而且还回「挑中了 xxx」让她以为挑对了。
 *   实测：她要「抱抱」，库里 36 张**没有一张**是抱抱，结果随机抽了张 PNG 发过去。
 *
 * 本次又修一处（写测试时才发现的真 bug）：
 *   mood 传进来可能是**多词串**（她实际传过「安慰 抱抱」「抱抱 安慰」），
 *   原来拿**整串**去 `haystack.includes(整串)` → 当然对不上。
 *   现在把 mood 拆成词（空格/顿号/逗号分隔），任一命中就算对得上。
 *
 * 纪律：**对不上就不发** —— 宁可这次不配图，也不能发错图。
 */
export function pickSticker(entries: StickerEntry[], mood: string, usedRecently: Set<string>): PickResult {
  if (!entries.length) return { ok: false, message: '表情库现在是空的（还没收到过表情包），先别发图' };

  const rawMood = String(mood || '').trim();
  if (!rawMood) {
    return { ok: false, message: 'mood 是空的 —— 想配图就把当时的心情写清楚（比如「开心」「无语」「委屈」），别留空瞎挑。' };
  }

  // ① mood 拆词：先查同义词表，再补上原始拆词（多词串要拆开）
  const tokens = new Set<string>();
  for (const w of MOOD_WORDS[rawMood] ?? []) tokens.add(String(w).toLowerCase());
  for (const part of rawMood.split(/[\s、,，/|]+/)) {
    const p = part.trim();
    if (!p) continue;
    // 每个词再展开一次同义词（比如「安慰」可能映射到多个说法）
    for (const w of MOOD_WORDS[p] ?? [p]) tokens.add(String(w).toLowerCase());
  }
  const words = [...tokens].filter(Boolean);
  if (!words.length) {
    return { ok: false, message: 'mood 认不出 — 写个情绪词，比如「开心」「无语」「委屈」。' };
  }

  // ② 先只留真正对得上的（这一步不掺随机数）
  const matched = entries.filter((e) => {
    const hay = haystack(e);
    return words.some((w) => w && hay.includes(w));
  });

  if (!matched.length) {
    // 一个都对不上：明确报"没有"，并给出库里**实际有什么**，让她自己换词或改发文字。
    const pool = [...new Set(entries.map((e) => String(e.emotion || e.tag || '未标注')).filter(Boolean))].slice(0, 10);
    return {
      ok: false,
      message:
        `表情库里没有能表达「${rawMood}」的图（我按「${words.slice(0, 4).join('/')}」找过，一张都没对上）。` +
        `\n库里现有的情绪是：${pool.join('、')}。` +
        `\n怎么办：① 换成上面某个词再调一次；② 或者这次就用文字表达，别发图 —— **发错图比不发图更糟**。`,
    };
  }

  // ③ 在真正对得上的里面挑（错开最近用过的、偏好用得少的、随机打散同分）
  const scored = matched.map((e) => {
    let score = 3; // 已经确认命中情绪
    if (usedRecently.has(e.file)) score -= 5;
    score -= Math.min(3, Number((e as { uses?: number }).uses ?? 0));
    score += Math.random() * 0.9;
    return { e, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const why = `情绪对上了「${rawMood}」（库里有 ${matched.length} 张可选）`;
  return {
    ok: true,
    file: top.e.file,
    why,
    message: `挑中 ${top.e.file}（${why}）；发的时候用 qq_send 正文里的 [表情包:${top.e.file}]`,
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
