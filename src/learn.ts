/**
 * learn.ts —— 学习笔记库（数据层 + 业务函数）
 *
 * 「主循环⑥学习替身」的第一步：把 humanlike 的 learn 能力搬进鱼脑世界，
 * 但换成「缺口逼着查」的路子——缺什么才去学什么，学完落成一条笔记。
 *
 * 笔记按四类归档：
 *   - term   词（黑话 / 梗 / 术语）
 *   - person 人（谁是谁、什么脾气）
 *   - game   游戏（这群人怎么玩它）
 *   - howto  招式（「怎么做」的步骤，比如「怎么改 DST 模组」）
 *
 * 本文件只做数据层：纯函数 + 文件读写，不做定时器 / 网络 / 事件循环。
 * 数据落 <file> 指定的 JSON 数组，读写走 readFileSync / writeFileSync。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

export type NoteKind = 'term' | 'person' | 'game' | 'howto'; // 词 / 人 / 游戏 / 招式(怎么做)

export interface LearnNote {
  /** 'n_' + 8 位小写十六进制短哈希（按 kind+term 生成，同一条笔记 id 稳定） */
  id: string;
  kind: NoteKind;
  /** 主题词（检索键） */
  term: string;
  /** 笔记内容；howto 类 = 「怎么做」的步骤 */
  text: string;
  /** 从哪学的（缺口 gap 或 "兴起"） */
  from?: string;
  /** 命中次数 */
  hits: number;
  lastHitAt?: string;
  createdAt: string;
}

/** 四类的中文标签，渲染用。 */
const KIND_LABEL: Record<NoteKind, string> = {
  term: '词',
  person: '人',
  game: '游戏',
  howto: '招式',
};

/** 生成 'n_' + 8 位小写十六进制短哈希（sha256 前 8 位，只做 id，不做安全用途）。 */
function shortId(kind: NoteKind, term: string): string {
  return createHash('sha256').update(kind + '\u0000' + term).digest('hex').slice(0, 8);
}

/** 判定一条数据是不是合法 LearnNote（读盘后过滤脏数据）。 */
function isLearnNote(x: unknown): x is LearnNote {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o.id === 'string'
    && typeof o.term === 'string'
    && typeof o.text === 'string'
    && typeof o.hits === 'number'
    && (o.kind === 'term' || o.kind === 'person' || o.kind === 'game' || o.kind === 'howto');
}

/** 读 JSON 数组；文件不存在 / 坏 → []。 */
export function loadNotes(file: string): LearnNote[] {
  if (!existsSync(file)) return [];
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return (raw as unknown[]).filter(isLearnNote);
  } catch {
    return [];
  }
}

/** 原子写（先写 .tmp 再 rename，mkdir -p），避免写一半留下坏文件。 */
export function saveNotes(file: string, notes: LearnNote[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(notes, null, 2), 'utf8');
  renameSync(tmp, file);
}

/**
 * 记一条笔记。同 kind+term 已存在 → 覆盖 text、hits+1、更新 lastHitAt；
 * 否则新建（hits 0）。不改传入的数组，返回新数组。
 */
export function addNote(
  notes: LearnNote[],
  args: { kind: NoteKind; term: string; text: string; from?: string },
): { notes: LearnNote[]; added: LearnNote; message: string } {
  const kind: NoteKind = args.kind;
  const term = String(args.term ?? '').trim();
  const text = String(args.text ?? '').trim();
  const from = args.from ? String(args.from).trim() || undefined : undefined;
  const now = new Date().toISOString();

  const idx = notes.findIndex((n) => n.kind === kind && n.term === term);
  if (idx >= 0) {
    const prev = notes[idx];
    const updated: LearnNote = {
      ...prev,
      text,
      hits: (Number.isFinite(prev.hits) ? prev.hits : 0) + 1,
      lastHitAt: now,
      ...(from ? { from } : {}),
    };
    const next = notes.slice();
    next[idx] = updated;
    return {
      notes: next,
      added: updated,
      message: `更新了已有笔记【${KIND_LABEL[kind]}】「${term}」（命中 ${updated.hits} 次）。`,
    };
  }

  const added: LearnNote = {
    id: 'n_' + shortId(kind, term),
    kind,
    term,
    text,
    hits: 0,
    createdAt: now,
    ...(from ? { from } : {}),
  };
  return {
    notes: notes.concat(added),
    added,
    message: `记住了【${KIND_LABEL[kind]}】「${term}」。`,
  };
}

/**
 * 按 term 子串 / 关键词匹配（大小写不敏感），命中按 hits 降序。
 * 渲染每条 kind+term+text；无结果返回「没查到」。
 */
export function searchNotes(notes: LearnNote[], q: string): string {
  const query = String(q ?? '').trim().toLowerCase();
  if (!query) return '没查到';
  const hits = notes
    .filter((n) => n.term.toLowerCase().includes(query) || n.text.toLowerCase().includes(query))
    .sort((a, b) => {
      // 2026-10-31 修复：term 命中优先于仅正文命中；同档按 hits 降序。
      const at = a.term.toLowerCase().includes(query) ? 0 : 1;
      const bt = b.term.toLowerCase().includes(query) ? 0 : 1;
      if (at !== bt) return at - bt;
      return (b.hits || 0) - (a.hits || 0);
    });
  if (!hits.length) return '没查到';
  const head = `查到了 ${hits.length} 条与「${q.trim()}」相关的笔记（命中降序）：`;
  const body = hits.map((n) => {
    const hit = n.hits > 0 ? ` · 命中 ${n.hits} 次` : '';
    return `- 【${KIND_LABEL[n.kind]}】「${n.term}」${n.text}${hit}`;
  });
  return [head, ...body].join('\n');
}

/** 删除该 id；找不到 → message 说明。不改传入的数组，返回新数组。 */
export function forgetNote(notes: LearnNote[], id: string): { notes: LearnNote[]; message: string } {
  const idx = notes.findIndex((n) => n.id === id);
  if (idx < 0) {
    return { notes, message: `没找到这条笔记（${id}），没什么可删的。` };
  }
  const removed = notes[idx];
  const next = notes.slice(0, idx).concat(notes.slice(idx + 1));
  return {
    notes: next,
    message: `删掉了【${KIND_LABEL[removed.kind]}】「${removed.term}」。`,
  };
}
