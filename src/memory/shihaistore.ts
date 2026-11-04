/**
 * shihaistore.ts —— **从识海 `store.ts` 原样搬来**（2026-10-31 Phase 1 合并，MIT，主人授权）
 *
 * 为什么搬：今晚修的 link/erase/fade 三个 bug，根子都是"数据在别人包里，我们只能自己重放 journal"，
 * 重放就会漏 op。搬过来之后 `journal.jsonl` 由这一个类统一读写，不再有第二套重放。
 *
 * 改动范围：**只有 import 路径**（`./types.ts` → `./shihaitypes.ts`）；落盘格式、op 语义、逻辑一行未动。
 */
/**
 * 识海的落盘：追加式日志 + 内存重放。
 *
 * 为什么不是直接写 JSON 快照：「原始记录只增不改」要求任何时刻都能回查这条记忆是被谁、
 * 什么时候写进来的。日志天然满足；快照只是派生物，压实时重写。
 *
 * 日志每行一条操作，全部幂等可重放：
 *   add          写入一条记忆
 *   meaning      追加意义层
 *   link/unlink  连线与撤线
 *   fade         降低唤起权重（遗忘，不删原文）
 *   erase        墓碑（删除，重放不复活）
 *   recall       想起若干条
 *   consolidate  沉淀：深度上升、与锚的连接变紧
 *   anchor       单独挂一颗锚
 *   attention    心光登记表整表快照（很小，直接覆盖）
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AnchorTie, AttentionEntry, Confidence, Link, LinkBasis, MeaningNote, Memory, MemoryKind } from './shihaitypes.ts';
import { LINK_BASIS, MEMORY_KINDS } from './shihaitypes.ts';

type Op =
  | { op: 'add'; m: Memory }
  | { op: 'meaning'; id: string; note: MeaningNote }
  | { op: 'link'; id: string; to: string; basis: LinkBasis; cred: number; weight: number; ts: string }
  | { op: 'unlink'; id: string; to: string; ts: string }
  | { op: 'fade'; id: string; factor: number; ts: string }
  | { op: 'erase'; id: string; ts: string }
  | { op: 'recall'; ids: string[]; ts: string }
  | { op: 'consolidate'; id: string; depth: number; anchors: AnchorTie[]; ts: string }
  | { op: 'anchor'; id: string; anchor: string; affinity: number; ts: string }
  | { op: 'recollect'; id: string; note: MeaningNote }
  | { op: 'mood'; id: string; mood: string; by: string; reason?: string; ts: string }
  | { op: 'anchordoc'; name: string; text: string; ts: string }
  | { op: 'attention'; entries: AttentionEntry[] };

/** 写入参数；缺省值在这里，避免调用方关心细节。 */
export interface RememberInput {
  kind: MemoryKind;
  text: string;
  gist?: string;
  /** 用户日后可能怎么称呼这件事，只进检索。 */
  aliases?: string[];
  /** 当时的感受。 */
  feeling?: string;
  /** 当时的想法。 */
  thought?: string;
  /** 年龄型时间。 */
  age?: string;
  /** 人生阶段。 */
  stage?: string;
  /** 情绪名。 */
  mood?: string;
  /** 涉及的人。 */
  people?: string[];
  ts?: string;
  source?: string;
  provenance?: string;
  confidence?: Confidence;
  emotion?: number;
  depth?: number;
  marks?: string[];
  /** 挂到哪颗锚；缺省用配置里的第一颗。 */
  anchor?: string;
}

/** 心光需要的配置视图。 */
export interface AttentionConfig {
  capacity: number;
  /** 0..1，低于它离开注意。 */
  floor: number;
  /** 原意识；第一条是默认锚。 */
  anchors: readonly string[];
  /** 衰减方式：按小时，还是按对话轮次。 */
  mode: 'time' | 'turns';
}

export type AttentionVia = AttentionEntry['via'];

const JOURNAL = 'journal.jsonl';
const COMPACT_AT = 4000;
/** 注意的半衰期（小时）：六小时后显著度减半。 */
const ATTENTION_HALF_LIFE_H = 6;

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

let seq = 0;
function newId(now: number): string {
  seq = (seq + 1) % 1296;
  return `m_${now.toString(36)}_${seq.toString(36).padStart(2, '0')}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** 摘要：取第一句，切到 36 个字符。细节淡下去以后就只剩它。 */
export function gistOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const cut = flat.split(/[。！？；\n]/)[0] ?? flat;
  const s = cut.length >= 8 ? cut : flat;
  return s.length > 36 ? `${s.slice(0, 35)}…` : s;
}

export class Store {
  private readonly dir: string;
  private readonly file: string;
  private readonly now: () => string;
  private readonly cfg: () => AttentionConfig;
  private memories = new Map<string, Memory>();
  private attention = new Map<string, AttentionEntry>();
  private anchorDocs = new Map<string, string>();
  private handles = new Set<string>();
  private lines = 0;

  constructor(dataDir: string, now: () => string, cfg: () => AttentionConfig, opts?: { subdir?: string }) {
    // subdir 让一个部署挂多档（一人一档一个目录），默认仍是老地方，旧数据不用搬。
    this.dir = join(dataDir, opts?.subdir ?? 'shihai');
    this.file = join(this.dir, JOURNAL);
    this.now = now;
    this.cfg = cfg;
  }

  /** 读日志重建状态；文件不存在就是空库。坏行跳过并计数。 */
  load(): { memories: number; broken: number } {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    this.memories.clear();
    this.attention.clear();
    this.anchorDocs.clear();
    this.handles.clear();
    this.lines = 0;
    if (!existsSync(this.file)) return { memories: 0, broken: 0 };
    const raw = readFileSync(this.file, 'utf8');
    let broken = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.lines += 1;
      try {
        this.replay(JSON.parse(trimmed) as Op);
      } catch {
        broken += 1;
      }
    }
    return { memories: this.memories.size, broken };
  }

  private replay(op: Op): void {
    switch (op.op) {
      case 'add': {
        const m: Memory = {
          ...op.m,
          // 旧日志没有这几个字段：补齐，保证重放后形状一致。
          handle: op.m.handle || this.claimHandle(op.m.id),
          gist: op.m.gist || gistOf(op.m.text),
          anchors: op.m.anchors?.length ? op.m.anchors : [{ anchor: this.cfg().anchors[0] ?? '原意识', affinity: 0.2 }],
          aliases: op.m.aliases ?? [],
          people: op.m.people ?? [],
          recollections: op.m.recollections ?? [],
          consolidations: op.m.consolidations ?? 0,
        };
        this.memories.set(m.id, m);
        this.handles.add(m.handle);
        return;
      }
      case 'meaning': {
        const m = this.memories.get(op.id);
        if (m) m.meaning = [...m.meaning, op.note];
        return;
      }
      case 'link': {
        const m = this.memories.get(op.id);
        if (!m) return;
        m.links = [
          ...m.links.filter((l) => l.to !== op.to),
          { to: op.to, basis: op.basis, cred: clamp01(op.cred), weight: clamp01(op.weight), ts: op.ts },
        ];
        return;
      }
      case 'unlink': {
        const m = this.memories.get(op.id);
        if (m) m.links = m.links.filter((l) => l.to !== op.to);
        return;
      }
      case 'fade': {
        const m = this.memories.get(op.id);
        if (m) m.fade = clamp01(m.fade * op.factor);
        return;
      }
      case 'erase': {
        const m = this.memories.get(op.id);
        if (m) {
          m.deleted = true;
          m.text = '';
          m.gist = '';
          m.meaning = [];
          m.links = [];
          m.anchors = [];
        }
        if (this.attention.delete(op.id)) this.persistAttention();
        return;
      }
      case 'recall': {
        for (const id of op.ids) {
          const m = this.memories.get(id);
          if (!m) continue;
          m.recalls += 1;
          m.lastRecall = op.ts;
        }
        return;
      }
      case 'consolidate': {
        const m = this.memories.get(op.id);
        if (!m) return;
        m.depth = clamp01(op.depth);
        m.anchors = op.anchors.map((a) => ({ anchor: a.anchor, affinity: clamp01(a.affinity) }));
        m.consolidations = (m.consolidations ?? 0) + 1;
        return;
      }
      case 'anchor': {
        const m = this.memories.get(op.id);
        if (!m) return;
        m.anchors = [
          ...m.anchors.filter((a) => a.anchor !== op.anchor),
          { anchor: op.anchor, affinity: clamp01(op.affinity) },
        ];
        return;
      }
      case 'recollect': {
        const m = this.memories.get(op.id);
        if (m) m.recollections = [...m.recollections, op.note];
        return;
      }
      case 'mood': {
        // 事后补标情绪：只改这一格，原文 / 感受 / 念头 / 出处一律不动。
        const m = this.memories.get(op.id);
        if (!m) return;
        m.mood = op.mood;
        m.moodAfter = { mood: op.mood, by: op.by, reason: op.reason, ts: op.ts };
        return;
      }
      case 'anchordoc': {
        this.anchorDocs.set(op.name, op.text);
        return;
      }
      case 'attention': {
        this.attention = new Map(op.entries.map((e) => [e.id, { ...e }]));
        return;
      }
      default:
        return;
    }
  }

  private append(op: Op): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(op)}\n`, 'utf8');
    this.lines += 1;
    this.replay(op);
    if (this.lines >= COMPACT_AT) this.compact();
  }

  private persistAttention(): void {
    this.append({ op: 'attention', entries: [...this.attention.values()] });
  }

  /** 把日志重写成一份等价的短日志。墓碑保留，删除不会因压实而复活。 */
  compact(): number {
    const before = this.lines;
    const ops: Op[] = [];
    for (const m of this.memories.values()) {
      if (m.deleted) {
        ops.push({ op: 'erase', id: m.id, ts: m.created });
        continue;
      }
      ops.push({ op: 'add', m });
    }
    for (const [name, text] of this.anchorDocs) ops.push({ op: 'anchordoc', name, text, ts: this.now() });
    const entries = [...this.attention.values()];
    if (entries.length) ops.push({ op: 'attention', entries });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, ops.map((o) => JSON.stringify(o)).join('\n') + (ops.length ? '\n' : ''), 'utf8');
    renameSync(tmp, this.file);
    this.lines = ops.length;
    return before - ops.length;
  }

  /** 领一个没被占用的三字符句柄；撞了就加长一位。 */
  private claimHandle(seed: string): string {
    const base = seed.replace(/[^a-z0-9]/gi, '').slice(-3).toLowerCase() || 'aaa';
    let h = base;
    let n = 3;
    while (this.handles.has(h)) {
      n += 1;
      h = (base + seed.replace(/[^a-z0-9]/gi, '').toLowerCase()).slice(-n);
      if (n > 8) { h = base + Math.floor(Math.random() * 36).toString(36); }
    }
    return h;
  }

  remember(input: RememberInput): Memory {
    const now = this.now();
    const id = newId(Date.now());
    const handle = this.claimHandle(id);
    const anchors = this.cfg().anchors;
    const memory: Memory = {
      id,
      handle,
      kind: input.kind,
      text: input.text.trim(),
      gist: (input.gist ?? '').trim() || gistOf(input.text),
      aliases: (input.aliases ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 8),
      people: (input.people ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 8),
      ts: input.ts ?? now,
      source: input.source ?? 'chat',
      confidence: input.confidence ?? 'confirmed',
      emotion: clamp01(input.emotion ?? 0),
      depth: clamp01(input.depth ?? 0.2),
      consolidations: 0,
      anchors: [{ anchor: input.anchor && anchors.includes(input.anchor) ? input.anchor : (anchors[0] ?? '原意识'), affinity: 0.3 }],
      marks: input.marks ?? [],
      meaning: [],
      links: [],
      recalls: 0,
      fade: 1,
      deleted: false,
      created: now,
      ...(input.provenance ? { provenance: input.provenance } : {}),
      recollections: [],
      ...(input.feeling ? { feeling: input.feeling.trim() } : {}),
      ...(input.thought ? { thought: input.thought.trim() } : {}),
      ...(input.age ? { age: input.age.trim() } : {}),
      ...(input.stage ? { stage: input.stage.trim() } : {}),
      ...(input.mood ? { mood: input.mood.trim() } : {}),
    };
    this.append({ op: 'add', m: memory });
    this.handles.add(handle);
    return memory;
  }

  addMeaning(id: string, text: string): Memory | null {
    const m = this.memories.get(id);
    if (!m || m.deleted) return null;
    this.append({ op: 'meaning', id, note: { ts: this.now(), text: text.trim() } });
    return this.memories.get(id) ?? null;
  }

  /** 事后补标情绪：只允许补/改「情绪」这一格，落一条可查的补标记录（谁、什么时候）。 */
  setMood(id: string, mood: string, by: string, reason?: string): Memory | null {
    const m = this.memories.get(id);
    if (!m || m.deleted) return null;
    this.append({ op: 'mood', id, mood, by, reason: reason || undefined, ts: this.now() });
    return this.memories.get(id) ?? null;
  }

  /** 我回忆起来：后来补上的细节，不动原文。 */
  addRecollection(id: string, text: string): Memory | null {
    const m = this.memories.get(id);
    if (!m || m.deleted) return null;
    this.append({ op: 'recollect', id, note: { ts: this.now(), text: text.trim() } });
    return this.memories.get(id) ?? null;
  }

  /** 底色的说明文字。默认「我多<name>的经历留下来的感觉」。 */
  anchorDoc(name: string): string {
    return this.anchorDocs.get(name) ?? `我多${name}的经历留下来的感觉`;
  }

  setAnchorDoc(name: string, text: string): void {
    this.append({ op: 'anchordoc', name, text: text.trim(), ts: this.now() });
  }

  addLink(from: string, to: string, basis: LinkBasis, cred: number, weight: number): Memory | null {
    if (from === to) return null;
    const a = this.memories.get(from);
    const b = this.memories.get(to);
    if (!a || !b || a.deleted || b.deleted) return null;
    this.append({ op: 'link', id: from, to, basis, cred, weight, ts: this.now() });
    this.append({ op: 'link', id: to, to: from, basis, cred, weight, ts: this.now() });
    return this.memories.get(from) ?? null;
  }

  removeLink(from: string, to: string): boolean {
    const a = this.memories.get(from);
    if (!a || !a.links.some((l) => l.to === to)) return false;
    this.append({ op: 'unlink', id: from, to, ts: this.now() });
    this.append({ op: 'unlink', id: to, to: from, ts: this.now() });
    return true;
  }

  /** 遗忘：只降低唤起权重。 */
  fade(id: string, factor: number): Memory | null {
    const m = this.memories.get(id);
    if (!m || m.deleted) return null;
    this.append({ op: 'fade', id, factor: clamp01(factor), ts: this.now() });
    return this.memories.get(id) ?? null;
  }

  /** 删除：写墓碑，并顺手切断其他记忆指向它的连线。 */
  erase(id: string): boolean {
    const m = this.memories.get(id);
    if (!m || m.deleted) return false;
    for (const other of this.memories.values()) {
      if (other.deleted) continue;
      if (other.links.some((l) => l.to === id)) {
        this.append({ op: 'unlink', id: other.id, to: id, ts: this.now() });
      }
    }
    this.append({ op: 'erase', id, ts: this.now() });
    return true;
  }

  attachAnchor(id: string, anchor: string, affinity: number): Memory | null {
    const m = this.memories.get(id);
    if (!m || m.deleted) return null;
    this.append({ op: 'anchor', id, anchor, affinity: clamp01(affinity), ts: this.now() });
    return this.memories.get(id) ?? null;
  }

  /**
   * 沉淀：重要的沉得更深。
   * 深度按 1-depth 的余量抬升，越深涨得越慢；与锚的连接一起变紧。
   */
  consolidate(id: string, gain: number): Memory | null {
    const m = this.memories.get(id);
    if (!m || m.deleted) return null;
    const depth = clamp01(m.depth + gain * (1 - m.depth));
    const anchors = m.anchors.map((a) => ({ anchor: a.anchor, affinity: clamp01(a.affinity + gain * 0.6 * (1 - a.affinity)) }));
    this.append({ op: 'consolidate', id, depth, anchors, ts: this.now() });
    return this.memories.get(id) ?? null;
  }

  /** 想起：记次数，并按配置顺带沉淀。 */
  markRecalled(ids: readonly string[], opts: { consolidate?: boolean } = {}): void {
    const live = ids.filter((id) => {
      const m = this.memories.get(id);
      return !!m && !m.deleted;
    });
    if (!live.length) return;
    this.append({ op: 'recall', ids: live, ts: this.now() });
    if (opts.consolidate) {
      for (const id of live) {
        const m = this.memories.get(id);
        if (!m) continue;
        this.consolidate(id, 0.04 + 0.03 * m.emotion);
      }
    }
  }

  /** 此刻的实际显著度。time 模式按经过的小时数折半；turns 模式直接用落盘值（由每轮结束时衰减）。 */
  salienceOf(entry: AttentionEntry, nowMs: number): number {
    if (this.cfg().mode === 'turns') return clamp01(entry.salience);
    const touched = new Date(entry.touched).getTime();
    const hours = Number.isFinite(touched) ? Math.max(0, (nowMs - touched) / 3_600_000) : 0;
    return clamp01(entry.salience * 0.5 ** (hours / ATTENTION_HALF_LIFE_H));
  }

  /**
   * 按轮次衰减：每轮结束时把整表乘以 factor，低于下限的移出。
   * 只在 turns 模式下由宿主调用；返回衰减后的表。
   */
  decayAttention(factor: number): AttentionEntry[] {
    if (!this.attention.size) return [];
    const { floor, capacity } = this.cfg();
    for (const [id, entry] of this.attention) {
      const next = clamp01(entry.salience * factor);
      if (next < floor) this.attention.delete(id);
      else entry.salience = next;
    }
    const kept = [...this.attention.values()].slice(0, Math.max(1, capacity));
    this.attention = new Map(kept.map((e) => [e.id, e]));
    this.persistAttention();
    return kept;
  }

  /** 心光：把若干条记忆推到注意里；超容量的挤掉最不显著的。 */
  touchAttention(ids: readonly string[], via: AttentionVia): AttentionEntry[] {
    const now = this.now();
    const nowMs = new Date(now).getTime();
    const { capacity, floor } = this.cfg();
    for (const id of ids) {
      const m = this.memories.get(id);
      if (!m || m.deleted) continue;
      const prev = this.attention.get(id);
      const base = prev ? this.salienceOf(prev, nowMs) : 0;
      // 增量乘以剩余空间：反复触碰会收敛到 1，而不是一次就顶满，几个点之间才排得出先后。
      const boost = (0.5 + 0.3 * m.emotion + 0.15 * Math.min(1, m.recalls / 5)) * (1 - base);
      this.attention.set(id, {
        id,
        salience: clamp01(base + boost),
        entered: prev?.entered ?? now,
        touched: now,
        via,
      });
    }
    // 先在注意到期的里筛掉，再按容量截断。
    for (const [id, entry] of this.attention) {
      const m = this.memories.get(id);
      if (!m || m.deleted || this.salienceOf(entry, nowMs) < floor) this.attention.delete(id);
    }
    const kept = [...this.attention.values()]
      .sort((a, b) => this.salienceOf(b, nowMs) - this.salienceOf(a, nowMs)
        || (this.memories.get(b.id)?.recalls ?? 0) - (this.memories.get(a.id)?.recalls ?? 0)
        || b.touched.localeCompare(a.touched))
      .slice(0, Math.max(1, capacity));
    this.attention = new Map(kept.map((e) => [e.id, e]));
    if (ids.length) this.persistAttention();
    return kept;
  }

  /** 当前注意表，按显著度降序，附带记忆本体。 */
  attentionList(): Array<{ entry: AttentionEntry; memory: Memory; salience: number }> {
    const nowMs = Date.now();
    const out: Array<{ entry: AttentionEntry; memory: Memory; salience: number }> = [];
    for (const entry of this.attention.values()) {
      const memory = this.memories.get(entry.id);
      if (!memory || memory.deleted) continue;
      out.push({ entry, memory, salience: this.salienceOf(entry, nowMs) });
    }
    return out.sort((a, b) => b.salience - a.salience);
  }

  /** 按 id、句柄（可带 #）或 id 前缀找一条记忆。 */
  resolve(ref: string): Memory | undefined {
    const raw = ref.trim().replace(/^#/, '');
    const direct = this.memories.get(raw);
    if (direct && !direct.deleted) return direct;
    for (const m of this.memories.values()) {
      if (m.deleted) continue;
      if (m.handle === raw) return m;
    }
    if (raw.length >= 4) {
      for (const m of this.memories.values()) {
        if (!m.deleted && m.id.includes(raw)) return m;
      }
    }
    return undefined;
  }

  get(id: string): Memory | undefined {
    const m = this.memories.get(id);
    return m && !m.deleted ? m : undefined;
  }

  /** 全部存活记忆。 */
  live(): Memory[] {
    return [...this.memories.values()].filter((m) => !m.deleted && m.text !== '');
  }

  /** 规模说明，给 WebUI 的数据页签用。 */
  /**
   * 原始日志流水（压实后的快照也在内），最后的 limit 行。
   * 工作日志页用它：它要的是「哪天做了什么」，不是重建后的状态。
   */
  recentOps(limit = 600): Op[] {
    if (!existsSync(this.file)) return [];
    const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    const out: Op[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        out.push(JSON.parse(line) as Op);
      } catch {
        /* 坏行跳过：体检里另有统计 */
      }
    }
    return out;
  }

  /** 日志文件绝对路径（导出原始日志用）。 */
  get journalPath(): string {
    return this.file;
  }

  /** 数据目录。 */
  get homeDir(): string {
    return this.dir;
  }

  /** 日志行数（压实前后的规模感）。 */
  get lineCount(): number {
    return this.lines;
  }

  /** 日志文件字节数；读不到就是 0。 */
  get bytes(): number {
    try {
      return existsSync(this.file) ? statSync(this.file).size : 0;
    } catch {
      return 0;
    }
  }

  stat(): string {
    const all = this.live();
    if (!all.length) return '空';
    const size = existsSync(this.file) ? readFileSync(this.file).byteLength : 0;
    return `${all.length} 条 · ${this.attention.size} 条在注意 · 日志 ${(size / 1024).toFixed(1)} KB`;
  }

  clear(): string {
    const n = this.live().length;
    this.memories.clear();
    this.attention.clear();
    this.anchorDocs.clear();
    this.handles.clear();
    writeFileSync(this.file, '', 'utf8');
    this.lines = 0;
    return `已清空 ${n} 条记忆`;
  }

  /** 体检用的分布统计。 */
  tally(): {
    total: number;
    byKind: Record<MemoryKind, number>;
    links: number;
    uncertain: number;
    testMarked: number;
    orphans: number;
    consolidated: number;
    attention: number;
    people: number;
  } {
    // 2026-10-31（鱼脑补丁）：漏了 renwu —— 人物类点让 byKind.renwu 是 undefined，
    // glimpse 里显示「人物 NaN」。按 MEMORY_KINDS 补齐。
    const byKind = { qinli: 0, laili: 0, renshi: 0, zhishi: 0, renwu: 0 } as Record<MemoryKind, number>;
    let links = 0;
    let uncertain = 0;
    let testMarked = 0;
    let orphans = 0;
    let consolidated = 0;
    for (const m of this.live()) {
      if (MEMORY_KINDS.includes(m.kind)) byKind[m.kind] += 1;
      links += m.links.filter((l) => l.basis !== 'emotion').length;
      if (m.confidence !== 'confirmed') uncertain += 1;
      if (m.marks.includes('测试')) testMarked += 1;
      if (!m.anchors.length) orphans += 1;
      if (m.consolidations > 0) consolidated += 1;
    }
    const people = new Set<string>();
    for (const m of this.live()) {
      if (m.kind === 'renwu') people.add(m.gist || m.text.slice(0, 20));
      for (const name of m.people) people.add(name);
    }
    return {
      total: this.live().length,
      byKind,
      links: links / 2,
      uncertain,
      testMarked,
      orphans,
      consolidated,
      attention: this.attention.size,
      people: people.size,
    };
  }
}

export function isKind(v: unknown): v is MemoryKind {
  return typeof v === 'string' && (MEMORY_KINDS as readonly string[]).includes(v);
}

export function isBasis(v: unknown): v is LinkBasis {
  return typeof v === 'string' && (LINK_BASIS as readonly string[]).includes(v);
}

export type { Link };
