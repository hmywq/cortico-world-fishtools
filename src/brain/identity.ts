/**
 * 身份三档（鱼脑 ②）—— 她得知道「现在在跟谁说话」。
 *
 * 为什么单独一个模块：这是「主动找谁」「用什么语气」「谁能调 DSH」三件事的共同前提。
 * 现状的三个漏洞：
 *   1. `profiles.jsonl` 只有「人 / 群友」两档，**没有「鱼」** —— 分不清同类；
 *   2. 同一个人改昵称就认不出来（Angel = 用户某账号A = Magical Angel，都是 QQ 某账号A）；
 *   3. `src.speaker` 是自由文本（`Magical Angel(QQ:某账号A)` / `主人` / 空串 219 条），
 *      没有到 QQ 的稳定映射。
 *
 * 设计三条硬规矩：
 *   A. **QQ 是唯一主键**，昵称只是别名 —— 昵称会变，QQ 不会。
 *   B. **一个 QQ 可以有很多昵称**（`names[]`），但一个昵称**不许自动绑到多个 QQ**
 *      （同名不同人必须人工裁决，否则会把两个人混成一个）。
 *   C. **只读主库，写只写 `identities.jsonl`** —— 不碰 `entries.jsonl`。
 */

import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

export type IdentityKind = 'owner' | 'peer' | 'human' | 'unknown';

export interface Person {
  /** 主键：QQ 号（纯数字字符串） */
  qq: string;
  /** 见过的所有昵称，去重保序，最新的排最后 */
  names: string[];
  kind: IdentityKind;
  /** 一句话印象（从人物卡或人工维护来） */
  note?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  source: 'config' | 'profile' | 'manual' | 'observed';
}

export interface IdentityBook {
  ownerQq: string;
  /** 已知的同类（别的 AI 机器人）QQ */
  peers: Set<string>;
  people: Map<string, Person>;
  /** 归一昵称 → QQ（只放「唯一对应」的，冲突的不放） */
  byName: Map<string, string>;
  /** 归一昵称 → 多个 QQ（冲突记录，等人工裁决） */
  conflicts: Map<string, Set<string>>;
}

export interface BookOpts {
  /** 主人 QQ */
  ownerQq?: string;
  /** 已知同类 QQ 列表 */
  peers?: string[];
}

// ── 工具 ─────────────────────────────────────────────────────

/** 昵称归一：去掉空白与标点、转小写，用来查表 */
export function normName(s: any): string {
  return String(s || '')
    .trim()
    .replace(/[\s,，。.!！?？:：、~～\-_]+/g, '')
    .toLowerCase();
}

/**
 * 代词 / 泛指黑名单 —— 「我」「你」「大家」这些不是名字。
 * 不挡的话会造出「『我』对应两个 QQ」这种假冲突（实测真的出现了：
 * 日结里她自称「我」，主人也说「我」，两个 QQ 撞在一个昵称上）。
 */
const PRONOUNS = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们', '咱们', '大家', '自己', '本人',
  '群友', '主人', '有人', '没人', '别人', '这人', '那人', '某人', '所有人', '所有人。', '?', '？',
  'coo', '小鱼', '女仆', '机器人', 'ai', 'bot',
]);

export function isPronoun(name: any): boolean {
  const n = normName(name);
  return !n || PRONOUNS.has(n);
}

/** 从一段自由文本里抽 QQ（`某人(QQ:123456789)` / `(123456789)` / `@123456`） */
export function pickQq(text: any): string {
  const s = String(text || '');
  const m = /(?:QQ[:：]?|\(|（|@)?\s*(\d{5,12})\s*\)?/.exec(s);
  return m ? m[1] : '';
}

/** 从 `private:某账号A` 这类会话地址里抽对端 QQ */
export function qqOfPrivateChat(chat: any): string {
  const m = /^private[:_.](\d{5,12})$/i.exec(String(chat || '').trim());
  return m ? m[1] : '';
}

/**
 * 从 speaker 文本里剥出「干净昵称」：
 *   `Magical Angel(QQ:某账号A)` → `Magical Angel`
 *   `某人123456789`         → `某人`（日结标题里昵称与 QQ 黏在一起）
 */
export function cleanSpeaker(speaker: any): string {
  let s = String(speaker || '').trim();
  if (!s) return '';
  s = s.replace(/\([^)]*\)/g, '').replace(/（[^）]*）/g, '').trim();
  s = s.replace(/^@/, '').trim();
  // 尾部黏着的 QQ：≥5 位数字（含前后可能的 - _ 空格）一律剥掉
  s = s.replace(/[\s\-_]*\d{5,12}$/, '').trim();
  return s;
}

function readJsonl(file: string): any[] {
  if (!existsSync(file)) return [];
  const out: any[] = [];
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

// ── 建册 ─────────────────────────────────────────────────────

function upsert(book: IdentityBook, qq: string, name: string, kind: IdentityKind, src: Person['source'], note?: string): Person {
  let p = book.people.get(qq);
  if (!p) {
    p = { qq, names: [], kind, source: src, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() };
    book.people.set(qq, p);
  }
  if (note && !p.note) p.note = note;
  // 主人的身份最高，其次同类，再人 —— 只允许「升级」，不允许被低优先级覆盖
  const rank: Record<IdentityKind, number> = { owner: 3, peer: 2, human: 1, unknown: 0 };
  if (rank[kind] > rank[p.kind]) p.kind = kind;
  p.lastSeenAt = new Date().toISOString();
  const n = cleanSpeaker(name);
  if (n && !p.names.includes(n) && !isPronoun(n)) p.names.push(n);
  return p;
}

function indexName(book: IdentityBook, norm: string, qq: string): void {
  if (!norm || isPronoun(norm)) return; // 代词不进昵称索引，避免「我」撞成假冲突
  const cur = book.byName.get(norm);
  if (!cur) {
    book.byName.set(norm, qq);
  } else if (cur !== qq) {
    // 同名不同人：撤出唯一索引，转进冲突表，等人工裁决
    book.byName.delete(norm);
    if (!book.conflicts.has(norm)) book.conflicts.set(norm, new Set([cur]));
    book.conflicts.get(norm)!.add(qq);
  }
}

/**
 * 建身份册。数据源三层，后者补前者（不覆盖已有判定）：
 *   1. 配置（主人 QQ / peers）
 *   2. `identities.jsonl`（人工维护 + 以往学习到的）
 *   3. `profiles.jsonl`（日结里抽出的人物卡，section 是「人 / 群友」）
 *   4. `entries.jsonl` 的 `src.speaker` + `src.chat`（反推 QQ，覆盖所有说过话的人）
 */
export function loadIdentityBook(dir: string, opts: BookOpts = {}): IdentityBook {
  const book: IdentityBook = {
    ownerQq: String(opts.ownerQq || '').trim(),
    peers: new Set((opts.peers || []).map((s) => String(s).trim()).filter(Boolean)),
    people: new Map(),
    byName: new Map(),
    conflicts: new Map(),
  };

  // 1) 配置
  if (book.ownerQq) upsert(book, book.ownerQq, '主人', 'owner', 'config', '主人本人');
  for (const q of book.peers) upsert(book, q, '', 'peer', 'config');

  // 2) 自己维护的 identities.jsonl
  for (const r of readJsonl(join(dir, 'identities.jsonl'))) {
    const qq = String(r?.qq || '').trim();
    if (!/^\d{5,12}$/.test(qq)) continue;
    const p = upsert(book, qq, '', (r.kind as IdentityKind) || 'unknown', 'manual', r.note);
    for (const n of Array.isArray(r.names) ? r.names : []) {
      const c = cleanSpeaker(n);
      if (c && !p.names.includes(c)) p.names.push(c);
    }
    if (r.kind === 'peer') book.peers.add(qq);
  }

  // 3) profiles.jsonl（日结人物卡）
  for (const r of readJsonl(join(dir, 'profiles.jsonl'))) {
    const kind: IdentityKind = String(r?.section || '') === '人' ? 'human' : 'unknown';
    const qqs: string[] = Array.isArray(r?.qqs) ? r.qqs : [];
    const title = String(r?.title || '').trim();
    const note = String(r?.text || '').trim().slice(0, 120);
    for (const qq of qqs) {
      if (!/^\d{5,12}$/.test(String(qq))) continue;
      upsert(book, String(qq), title, kind, 'profile', note);
    }
  }

  // 4) entries.jsonl 反推（见下方长注释：认人只认 QQ，昵称只做显示，不拿来反推身份）
  const seenNames = new Set<string>();
  for (const e of readJsonl(join(dir, 'entries.jsonl'))) {
    const chat = String(e?.src?.chat || '');
    const sp = String(e?.src?.speaker || '').trim();
    const name = cleanSpeaker(sp);
    // ① 优先：speaker 里显式带 QQ（`某人(QQ:123)` / `@123` 这种，可信）
    let qq = pickQq(sp);
    // ② 兜底：speaker **完全为空**时，才用私聊对端号（这时"对端=说话人"才成立）
    if (!qq && !sp) qq = qqOfPrivateChat(chat);
    // ③ speaker 有名字但没号 → **不猜 QQ**：只当"见过这个名字"，不挂到任何 QQ 上
    if (!qq) {
      const n = normName(name);
      if (n && !isPronoun(name)) seenNames.add(n);
      continue;
    }
    if (!/^\d{5,12}$/.test(qq)) continue;
    // ④ 主人条目**只认带 QQ 的证据，不吸"私聊对端推断来的名字"**（主人 2026-10-29 亲自纠正）：
    //    私聊里混着别人的话，把那些名字吸进主人名下，会造成「主人叫过某个他根本没叫过的名字」。
    //    允许的情况只有一种：speaker 字段里**明确写着这个 QQ**（即 `pickQq(sp)` 命中），
    //    那才是"这个人自称/被标注成这个号"，可以采信。
    const byExplicitQq = !!pickQq(sp);
    if (qq === book.ownerQq && !byExplicitQq) continue;
    const kind: IdentityKind = qq === book.ownerQq ? 'owner' : book.peers.has(qq) ? 'peer' : 'human';
    upsert(book, qq, name, kind, 'observed');
  }

  // 建昵称索引
  for (const p of book.people.values()) {
    for (const n of p.names) indexName(book, normName(n), p.qq);
    const q = normName(p.qq);
    if (q) indexName(book, q, p.qq);
  }

  return book;
}

// ── 查询 ─────────────────────────────────────────────────────

/** 按 QQ 或昵称找人 */
export function resolve(book: IdentityBook, who: any): Person | null {
  const s = String(who || '').trim();
  if (!s) return null;
  const direct = book.people.get(s);
  if (direct) return direct;
  const byQq = pickQq(s);
  if (byQq && book.people.has(byQq)) return book.people.get(byQq)!;
  const qq = book.byName.get(normName(s));
  if (qq) return book.people.get(qq) ?? null;
  return null;
}

/** 判断一条消息是谁说的、属于哪一档 */
export function classify(book: IdentityBook, speaker: any, chat?: any): { kind: IdentityKind; person: Person | null; qq: string } {
  const p = resolve(book, speaker) ?? resolve(book, qqOfPrivateChat(chat));
  if (p) return { kind: p.kind, person: p, qq: p.qq };
  // 私聊对端：如果它是主人 QQ
  const peerQq = qqOfPrivateChat(chat);
  if (peerQq) {
    if (peerQq === book.ownerQq) return { kind: 'owner', person: book.people.get(peerQq) ?? null, qq: peerQq };
    if (book.peers.has(peerQq)) return { kind: 'peer', person: book.people.get(peerQq) ?? null, qq: peerQq };
    return { kind: 'human', person: null, qq: peerQq };
  }
  return { kind: 'unknown', person: null, qq: '' };
}

/** 遇到新人就记一笔（只写自己的文件，不碰主库） */
export function learn(dir: string, qq: string, name: string, kind: IdentityKind = 'human', note?: string): void {
  const q = String(qq || '').trim();
  if (!/^\d{5,12}$/.test(q)) return;
  const row = { qq: q, name: cleanSpeaker(name), kind, note: note ?? '', at: new Date().toISOString() };
  try {
    appendFileSync(join(dir, 'identities.jsonl'), JSON.stringify(row) + '\n', 'utf8');
  } catch {
    /* 落盘失败不影响运行时判断 */
  }
}

/** 落盘一份快照（人看的，方便手工改） */
export function saveSnapshot(dir: string, book: IdentityBook): number {
  const rows = [...book.people.values()]
    .sort((a, b) => ({ owner: 0, peer: 1, human: 2, unknown: 3 })[a.kind] - ({ owner: 0, peer: 1, human: 2, unknown: 3 })[b.kind] || a.qq.localeCompare(b.qq))
    .map((p) => ({ qq: p.qq, kind: p.kind, names: p.names, note: p.note ?? '', lastSeenAt: p.lastSeenAt }));
  try {
    writeFileSync(join(dir, 'identities.snapshot.json'), JSON.stringify(rows, null, 1), 'utf8');
  } catch {
    return 0;
  }
  return rows.length;
}

/** 自检：不需要 Coo 运行时就能跑 */
export function probe(dir: string, opts: BookOpts = {}) {
  const book = loadIdentityBook(dir, opts);
  const byKind: Record<string, number> = {};
  for (const p of book.people.values()) byKind[p.kind] = (byKind[p.kind] || 0) + 1;
  return {
    people: book.people.size,
    byKind,
    names: book.byName.size,
    conflicts: [...book.conflicts.entries()].map(([n, s]) => ({ name: n, qqs: [...s] })),
    ownerQq: book.ownerQq,
    peers: [...book.peers],
    samples: [...book.people.values()].slice(0, 8).map((p) => ({ qq: p.qq, kind: p.kind, names: p.names.slice(0, 3) })),
  };
}
