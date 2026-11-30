/**
 * store.ts —— 命题层落盘（workspace/memory/entries.jsonl）
 *
 * 设计要点（对齐 08-记忆管理系统设计_v1.1 §3）：
 * - entries.jsonl 是**只追加**的：一行一条命题，带 src{file,line,speaker,chat} 证据链。
 * - 「合并」不删旧行：旧行打 dupOf + invalid=true，磁盘一个字都不删（G5）。
 * - 写入时就地算 gua（六爻编码）与初值 weight（惊讶度 w0 = w_base × (1+s)）。
 * - level 统一成字符串 'normal' | 'important' | 'core'（历史数据可能是数字 1/3/10，读取时归一化）。
 *
 * 纯 ESM TypeScript、零依赖，Node 24 类型剥离直接可跑。
 */
import { readFileSync, appendFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, openSync, writeSync, fsyncSync, closeSync, copyFileSync } from 'node:fs';
import { transactEntries, readEntriesSnapshot, revisionOf, TxnError, type EntryLike } from './txn.ts';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { computeGua, shouldMerge, jaccard } from './gua.ts';
import { scrubSensitive } from './sanitize.ts';
import { selfLabel, currentIdentity } from '../identity.ts';

export type EntryLevel = 'normal' | 'important' | 'core';

export type Entry = {
  id: string;
  text: string;
  t: string;
  region: string;
  tags: string[];
  gua?: number;
  level: EntryLevel | number;
  weight: number;
  valence: number;
  hits: number;
  lastHitAt: string;
  /**
   * 证据链：哪个文件第几行、谁说的、哪个场子。
   * 2026-10-31（入库缺口修复）：新增两个可选项——
   *   · `source` 来源种类（`qq` / `starpost` / `bilibili` …；见闻条目必带）
   *   · `ref`    来源引用（星邮 sender 站内号、见闻的 BV 号 / URL / 图片路径…）
   * 都是**只增不改**的可选字段，老条目没有也照常读（红线：每条都要能溯源）。
   */
  src: {
    file: string;
    line: number;
    speaker: string;
    chat: string;
    contentRevision?: string;
    archivedPath?: string;
    source?: string;
    ref?: string;
    senderId?: string;
    senderName?: string;
    evidenceKind?: 'raw-message' | 'authored-note' | 'derived-summary' | 'unknown';
    speakerStatus?: 'known' | 'reported' | 'unknown';
    timeStatus?: 'recorded' | 'section-start' | 'document-date' | 'unknown';
    author?: string;
    speakerOriginal?: string;
    /** 未经命题过滤/评价截断的原句；不得用改写命题冒充逐字引文。 */
    originalText?: string;
    originalTextRedacted?: boolean;
  };
  dupOf?: string | null;
  invalid?: boolean;
  hidden?: boolean;
  /**
   * 冷热标记（P0-A，2026-11-10）：`false` = 已下沉，不建召回索引（world.ts 的
   * `hot !== false` 口径）；`true` / `undefined` = 在热库。
   * 巩固每夜双向写：进池集合写 `undefined`（清掉历史 `true`），出池写 `false`。
   */
  hot?: boolean;
  vec?: number[] | null;
  ownerId?: string;
  batch?: string;

  // ── W10 新字段（2026-10-29，37 号报告 §5.2）────────────────────────────
  // 说明：除 lastSeenAt / recallCount 由 touch.ts 实际写入外，其余都是**预留**，
  // 迁移（entries.migrated.jsonl）之前一律不写；不写 = undefined，不影响任何现有读法。

  /** 复习回路：最近一次被「联想」命中的时间（touch.ts 写） */
  lastSeenAt?: string;
  /** 复习回路：累计被联想命中次数。与 hits 不同 —— hits 只记「真的注入进提示词」 */
  recallCount?: number;
  /** 人工置顶（迁移预留；现在库里的 `pin` 字段才是历史数据用的那个） */
  pinned?: boolean;
  pinAt?: string;
  pinBy?: string;
  /** imp 打分的可解释理由（imp.ts 已算 reasons，W10 起落库） */
  impWhy?: string[];
  /** 情绪浓度 0–24（SurfCore detectEmotionScore 口径，预留） */
  emotional?: number;
  /** 事件类型：first|owner|emotion|promise|conflict|event|fact（预留） */
  kind?: string;
  /** 合并去向：本行被并进哪一条。与 dupOf 同义，W10 迁移后二选一 */
  mergedInto?: string | null;
  mergedFrom?: string[];
};

export function isRecallableEntry(entry: Entry): boolean {
  return !!entry.id && typeof entry.text === 'string' && !!entry.text.trim()
    && !entry.invalid && !entry.hidden && !entry.dupOf && !entry.mergedInto;
}

/** Resolve duplicate IDs before inspecting visibility. A conflicting copy
 * must not revive an older row, including one with a different source. */
export function uniqueRecallEntries(entries: Iterable<Entry>): Entry[] {
  const first = new Map<string, Entry>();
  const conflicts = new Set<string>();
  for (const entry of entries) {
    if (!entry.id) continue;
    const prior = first.get(entry.id);
    if (!prior) first.set(entry.id, entry);
    else if (!isDeepStrictEqual(prior, entry)) conflicts.add(entry.id);
  }
  return [...first.values()].filter(entry => !conflicts.has(entry.id) && isRecallableEntry(entry));
}

/** 数字 level 归一化：10→core、3→important、其它→normal（W_LEVEL 口径）。 */
export function normalizeLevel(level: EntryLevel | number | undefined): EntryLevel {
  if (level === 'core' || level === 'important' || level === 'normal') return level;
  const n = Number(level ?? 1);
  if (n >= 10) return 'core';
  if (n >= 3) return 'important';
  return 'normal';
}

/** 权重基数：主人 4.0 / 其他人 1.5（08 §4）。 */
export function baseWeight(ownerId: string | undefined, speakerId: string | undefined): number {
  return ownerId && speakerId && String(ownerId) === String(speakerId) ? 4.0 : 1.5;
}

/** 惊讶度：1 - 与已有记忆的最大 Jaccard（取最近 200 条比较，避免 O(n²) 拖慢写入）。 */
export function surpriseOf(text: string, existing: Entry[]): number {
  let maxSim = 0;
  const tail = existing.slice(-200);
  for (const e of tail) {
    const sim = jaccard(text, e.text);
    if (sim > maxSim) maxSim = sim;
    if (maxSim >= 1) break;
  }
  return Math.max(0, 1 - maxSim);
}

const observedSnapshots = new WeakMap<Entry[], { file: string; revision: string }>();
const storePath = (file: string): string => process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);

/**
 * 故障现场保留（v0.4.1）：遇到损坏的 entries.jsonl 时，先另存一份 .corrupt-<ts> 保留现场，
 * 避免直接覆盖或进程崩溃导致全库无法排查。
 */
export function quarantineCorruptFile(file: string): string | null {
  if (!existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.corrupt-${stamp}`;
  try {
    copyFileSync(file, dest);
    return dest;
  } catch {
    return null;
  }
}

const quarantinedRevisions = new Set<string>();

export function loadEntries(file: string): Entry[] {
  let snapshot: ReturnType<typeof readEntriesSnapshot<Entry>>;
  try {
    snapshot = readEntriesSnapshot<Entry>(file);
  } catch (err) {
    quarantineCorruptFile(file);
    throw err;
  }
  if (Array.isArray(snapshot.badLines) && snapshot.badLines.length > 0) {
    const key = storePath(file) + "::" + snapshot.revision;
    if (!quarantinedRevisions.has(key)) {
      quarantinedRevisions.add(key);
      quarantineCorruptFile(file);
    }
  }
  const out = snapshot.entries.filter((e) => e && typeof e === 'object' && !Array.isArray(e)).map((e) => ({ ...e, level: normalizeLevel(e.level) }));
  observedSnapshots.set(out, { file: storePath(file), revision: snapshot.revision });
  return out;
}

function ensureDir(file: string): void {
  const d = dirname(file);
  if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
}

/**
 * 原子写：同目录写临时文件 → rename 覆盖。搬自 SurfCore `src/memory-card.js:1924-1934`。
 *
 * 为什么必须这么做：`saveEntries` 原来直接 `writeFileSync`，那是「先截断再写」——
 * 1733 行 × 约 200 字节 ≈ 350KB，巩固每晚都要整库重写；中途断电 / 抛错 / 进程被杀
 * 就是**全库归零**且没有第二份（entries.jsonl 是唯一真相源，没有 .bak）。
 * rename 在同分区上是原子的：在它成功之前，旧文件一直完整可读。
 *
 * 临时文件用 pid + 时间戳命名，避免两个进程同时写时互相踩。
 */
export function writeTextAtomic(file: string, text: string): void {
  ensureDir(file);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'w');
    writeSync(fd, text, 0, 'utf8');
    try { fsyncSync(fd); } catch { /* 虚拟文件系统不支持 fsync 时降级放行 */ }
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * 追加一批命题：写前做三件事——
 * ① 补 gua（用 computeGua）；
 * ② 初值 weight（w_base × (1 + 惊讶度)）；
 * ③ 去重：与已有条目 shouldMerge 命中 → 新条打 dupOf + invalid（旧条保留，hits 累加到新条上由调用方决定）。
 */
/**
 * 入库打包（2026-11-03 23:3x 主人定：以她的话为锚，抓上下 3 句打包成一串）。
 * 目的：库不再"一句一行"，而是"她说的那一句 + 前后现场"。
 * 规则与 23:11 那次重建完全一致：同一文件内相邻、15 分钟内、每侧最多 3 条。
 * 被她的话并入的邻句**不单独入库**（标 invalid + dupOf 指到锚点），避免同一句进库两遍。
 */
export function packAnchored(entries: Entry[]): Entry[] {
  const HER = selfLabel();
  const BOT = currentIdentity().selfQQ;
  const WINDOW = 900;
  const MAXCTX = 3;
  const byFile = new Map<string, Entry[]>();
  const rest: Entry[] = [];
  for (const e of entries) {
    const f = e.src?.file;
    if (!f || !e.src?.line) { rest.push(e); continue; }
    const arr = byFile.get(f) || [];
    arr.push(e);
    byFile.set(f, arr);
  }
  const tsOf = (e: Entry): number => {
    const t = Date.parse(String(e.t || ''));
    return Number.isFinite(t) ? t / 1000 : 0;
  };
  const isHer = (e: Entry): boolean => e.src?.speaker === HER || String((e.src as { senderId?: string } | undefined)?.senderId || '') === BOT;
  const out: Entry[] = [];
  for (const arr of byFile.values()) {
    arr.sort((a, b) => (a.src?.line || 0) - (b.src?.line || 0));
    const used = new Set<number>();
    for (let i = 0; i < arr.length; i++) {
      if (used.has(i)) continue;
      const a = arr[i];
      if (!isHer(a)) continue;
      const parts = [String(a.text || '').trim()];
      for (let j = Math.max(0, i - MAXCTX); j < i; j++) {
        if (used.has(j)) continue;
        const n = arr[j];
        if (isHer(n)) continue;
        if (Math.abs(tsOf(n) - tsOf(a)) > WINDOW) continue;
        const t = String(n.text || '').trim();
        if (!t) continue;
        parts.push(`〔前〕${n.src?.speaker || '人'}「${t}」`);
        used.add(j);
      }
      for (let j = i + 1; j < Math.min(arr.length, i + 1 + MAXCTX); j++) {
        if (used.has(j)) continue;
        const n = arr[j];
        if (isHer(n)) continue;
        if (Math.abs(tsOf(n) - tsOf(a)) > WINDOW) continue;
        const t = String(n.text || '').trim();
        if (!t) continue;
        parts.push(`〔后〕${n.src?.speaker || '人'}「${t}」`);
        used.add(j);
      }
      used.add(i);
      const packed = parts.join('\n').slice(0, 600);
      if (packed !== String(a.text || '').trim()) {
        const tags = Array.isArray(a.tags) ? a.tags : [];
        out.push({ ...a, text: packed, tags: tags.includes('含上下文') ? tags : [...tags, '锚定', '含上下文'] });
      } else {
        out.push(a);
      }
    }
  }
  return out.concat(rest);
}

export function appendEntries(file: string, incoming: Entry[], opts?: { ownerId?: string; batch?: string }): { added: number; merged: number; entries: Entry[]; scrubbed: number } {
  const result = transactEntries<Entry>(file, (snap) => {
    const existing = snap.entries as Entry[];
    const added: Entry[] = [];
    let merged = 0;
    let scrubbed = 0;

    for (const raw of incoming) {
      const e: Entry = { ...raw, level: normalizeLevel(raw.level) };
      if (typeof e.text === 'string' && e.text) {
        const sc = scrubSensitive(e.text);
        if (sc.hits > 0) {
          e.text = sc.text;
          scrubbed++;
        }
      }
      if (Array.isArray(e.vec) && e.vec.length === 0) delete (e as { vec?: unknown }).vec;
      if (!e.tags) e.tags = [];
      if (!e.hits) e.hits = 0;
      if (!e.lastHitAt) e.lastHitAt = '';
      if (e.valence === undefined) e.valence = 0;
      e.weight = Number(e.weight) > 0 ? Number(e.weight) : baseWeight(opts?.ownerId, e.src?.speaker);
      if (opts?.batch) e.batch = opts.batch;

      if (existing.some((x) => x.id === e.id)) {
        merged++;
        continue;
      }

      const dup = existing.find((x) => !x.invalid && shouldMerge(e, x));
      if (dup) {
        e.dupOf = dup.id;
        e.invalid = true;
        merged++;
      }

      e.gua = computeGua({
        valence: e.valence,
        weight: e.weight,
        lastHitAt: e.lastHitAt || null,
        t: e.t,
        region: e.region,
        speakerId: e.src?.speaker ?? null,
        text: e.text,
        ownerId: opts?.ownerId,
      });
      added.push(e);
    }

    const base = snap.rawBytes.length && snap.rawBytes.at(-1) !== 10
      ? Buffer.concat([snap.rawBytes, Buffer.from('\n')]) : snap.rawBytes;
    const raw = added.length ? Buffer.concat([base, Buffer.from(added.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')]) : base;
    return { raw, entries: existing.concat(added), value: { added: added.length, merged, scrubbed } };
  });
  const v = (result.value ?? {}) as { added: number; merged: number; scrubbed: number };
  return { added: v.added ?? 0, merged: v.merged ?? 0, entries: result.entries, scrubbed: v.scrubbed ?? 0 };
}

/**
 * 整库重写（巩固/晋升/衰减用；行数只增不删，只是字段更新）。
 *
 * 2026-10-29 W10：改用 writeTextAtomic。原来是裸 writeFileSync，
 * 一次断电就能把 1733 条唯一真相源清空（37 号报告 §3.1）。
 */
export function saveEntries(file: string, entries: Entry[], opts?: { expectRevision?: string }): void {
  const observed = observedSnapshots.get(entries);
  const explicit = opts?.expectRevision;
  if (explicit === undefined && observed && observed.file !== storePath(file)) {
    throw new TxnError('BAD_SNAPSHOT', '快照来自另一文件；替换须提供目标的当前修订', { file });
  }
  const expected = explicit ?? observed?.revision;
  const result = transactEntries<Entry>(file, (snapshot) => {
    if (expected === undefined && snapshot.bytes !== 0) {
      throw new TxnError('BAD_SNAPSHOT', '整库替换必须带读取时修订；禁止无版本覆盖既有数据', { file });
    }
    return { entries };
  }, { expectRevision: expected });
  observedSnapshots.set(entries, { file: storePath(file), revision: result.revision });
}

/** COO-DATA-001：给外部维护/缓存用的只读快照与修订。 */
export function readEntriesWithRevision(file: string): { entries: Entry[]; revision: string; raw: string; badLines: string[] } {
  const s = readEntriesSnapshot<Entry>(file);
  observedSnapshots.set(s.entries, { file: storePath(file), revision: s.revision });
  return { entries: s.entries as Entry[], revision: s.revision, raw: s.raw, badLines: s.badLines };
}

export function entriesRevision(file: string): string {
  return revisionOf(file);
}

/** 简单统计，给面板/日志用。 */
export function statsOf(entries: Entry[]): { total: number; valid: number; invalid: number; byRegion: Record<string, number>; byLevel: Record<string, number> } {
  const byRegion: Record<string, number> = {};
  const byLevel: Record<string, number> = {};
  let invalid = 0;
  for (const e of entries) {
    if (e.invalid) invalid++;
    byRegion[e.region] = (byRegion[e.region] ?? 0) + 1;
    const lv = normalizeLevel(e.level);
    byLevel[lv] = (byLevel[lv] ?? 0) + 1;
  }
  return { total: entries.length, valid: entries.length - invalid, invalid, byRegion, byLevel };
}
