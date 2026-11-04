/**
 * fingerprint.ts —— 内容指纹（补录/导入前的"这句话是不是已经在库里了"）
 * （2026-10-30，主人硬前提：入库前去重必须用**内容指纹**，不许靠 `src.file`）
 *
 * 为什么不能靠 src.file：
 *   同一段对话可能同时存在两处 —— `memory/2026-10-27/私聊.md` 与
 *   `workspace/archive/2026-10-27-九鱼城寨-原始流水.md` 各一份，`src.file` 不同 → id 不同 →
 *   `appendEntries` 的 id 去重根本拦不住，结果就是「同一句话在库里两份」。
 *   主人原话：「这样 1983 行不会变第二份，我这边也不会出现『同一句话十年前说过两遍』。」
 *
 * 指纹怎么算（归一化后 sha256 前 16 位）：
 *   ① 去掉 `- HH:MM:SS` / `HH:MM` 时间前缀与 `**昵称**：` 说话人前缀（说话人单独归一，见 ③）
 *   ② 正文归一：全角 ASCII → 半角、全角空格 → 空格、各类标点统一到半角、连续空白压成一个、
 *      去首尾空白、去末尾标点、ASCII 转小写
 *   ③ 说话人归一：把主人的多个昵称映射到同一个身份 key（昵称表见配置 identity.ownerNames）。
 *      **拿不准的一律保留原名**（例如「他」—— 可能指任何人，猜错就是误杀），报告里单独说明。
 *   ④ fp      = sha256(`speakerKey|normText`).slice(0,16)   ← 去重主键
 *      fpText  = sha256(`normText`).slice(0,16)            ← 只用于碰撞分析（同话不同人）
 *      raw     = 只压空白、保留标点大小写的那一份           ← 用来区分「真重复」与「疑似误杀」
 *
 * 纯 ESM TypeScript、零依赖（node:crypto）。
 */
import { createHash } from 'node:crypto';
import type { Entry } from './store.ts';

/** 去掉行首的时间前缀：`- 12:34:56 ` / `* 12:34 ` / `12:34:56 ` 都认（捕获组 1 = 时间本身）。 */
const TIME_PREFIX_RE = /^\s*(?:[-*+]\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\s+/;

/** 说话人前缀：`**昵称**：` / `**昵称**:` */
import { isOwnerName as _idIsOwnerName } from '../identity.ts';

const SPEAKER_PREFIX_RE = /^\*\*([^*]{1,24})\*\*\s*[：:]\s*/;

/** qqbot 写的消息 id 残留：`#-983419053 ` / `：#265787792 ` */
const MSGID_PREFIX_RE = /^[：:]?\s*#-?\d+\s*/;

/**
 * 说话人别名表（2026-10-30）：只放**确凿是同一个人**的写法。
 * 主人在各平台的昵称都归一到同一个身份 key，`主人` 是她在记忆里对他的称呼。
 * 故意**不**把「他/她」映射进来：那两个字在不同句子里可能指任何人，映射了就会把
 * 两个人的话合并成一条（误杀），比漏合并更糟。要加新的别名，必须能拿出 QQ 号这一级的证据。
 */
const PERSON_ALIAS: Readonly<Record<string, string>> = {
  主人: '主人',
};

/** 主人在其它平台的昵称也归一到 `主人`（昵称表来自配置 identity.ownerNames，不写死在代码里） */
function aliasOf(speaker: string): string {
  if (PERSON_ALIAS[speaker]) return PERSON_ALIAS[speaker];
  if (_idIsOwnerName(speaker)) return '主人';
  return '';
}

/** 全角 ASCII（！~）→ 半角：`！`(FF01)…`～`(FF5E) 与半角差 0xFEE0。 */
function toHalfWidth(s: string): string {
  return s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** 把一行归档/流水拆成 {time, speaker, body}；不是流水行返回 null。 */
export function splitArchiveLine(line: string): { time: string; speaker: string; body: string } | null {
  const raw = String(line ?? '').trim();
  if (!raw || !raw.startsWith('-')) return null;
  const noTime = raw.replace(TIME_PREFIX_RE, '');
  if (noTime === raw) {
    // 也可能是没有 `- ` 但带 `**昵称**：` 的行（手写稿里常见），这里只认标准流水
    const m0 = /^(?:\*\*([^*]{1,24})\*\*\s*[：:]\s*)(.+)$/.exec(raw);
    if (!m0) return null;
    return { time: '', speaker: m0[1].trim(), body: m0[2] };
  }
  const m = SPEAKER_PREFIX_RE.exec(noTime);
  // time 只留 `HH:MM:SS`（原始前缀里带 `- ` 列表符号，别让它混进时间字段）
  const time = (TIME_PREFIX_RE.exec(raw)?.[1] ?? '') || '';
  if (!m) return { time, speaker: '', body: noTime.trim() };
  return { time, speaker: m[1].trim(), body: noTime.slice(m[0].length) };
}

/** 说话人归一：命中别名表 → 身份 key；否则保留原名（去掉 `(QQ:123)` 尾巴与空白）。 */
export function personKeyOf(speaker: string): string {
  const s = String(speaker ?? '').trim();
  if (!s) return '';
  const bare = s.replace(/[（(]\s*QQ\s*[:：]?\s*\d{4,12}\s*[)）]/gi, '').replace(/\s+/g, ' ').trim();
  const a1 = aliasOf(s);
  if (a1) return a1;
  const a2 = aliasOf(bare);
  if (a2) return a2;
  return bare;
}

/** 只压空白（保留标点/大小写）—— 用来判定"撞上的是真重复还是疑似误杀"。 */
function collapseWs(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 正文归一（指纹用）：
 *   去 `#<消息id>` 残留 → 全角转半角 → 标点统一 → 压空白 → 去首尾空白 → 去末尾标点 → 小写
 * 为什么把标点也统一：同一句话在两种写法里可能是 `，` vs `,`、`！` vs `!`，
 * 那不是两条记忆，是一条。
 */
export function normalizeText(body: string): string {
  let s = String(body ?? '');
  s = s.replace(MSGID_PREFIX_RE, '');
  s = toHalfWidth(s);
  s = s
    .replace(/[\u3000\u00A0]/g, ' ')
    .replace(/[，、]/g, ',')
    .replace(/[。]/g, '.')
    .replace(/[；]/g, ';')
    .replace(/[：]/g, ':')
    .replace(/[！]/g, '!')
    .replace(/[？]/g, '?')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…/g, '...')
    .replace(/[\u200b-\u200d\ufeff]/g, ''); // 零宽字符
  s = collapseWs(s);
  /**
   * 中日韩字符旁边的空格一律删掉：`石头缝那把剑，  会吼` 与 `石头缝那把剑，会吼` 是同一句话
   * （中文排版里的空格是排版噪声，不是内容）。英文单词之间的空格要保留 —— `hello world` 不能变 `helloworld`。
   */
  s = s.replace(/\s+(?=[\u3400-\u9fff\uf900-\ufaff])/g, '').replace(/(?<=[\u3400-\u9fff\uf900-\ufaff])\s+/g, '');
  s = s.replace(/[.,;:!?\s]+$/g, ''); // 末尾标点不计
  return s.toLowerCase();
}

export type FpInfo = {
  /** 去重主键：hex 前 16 位 */
  fp: string;
  /** 同话不同人也能对上（只用于碰撞分析） */
  fpText: string;
  speakerKey: string;
  /** 归一后的正文（指纹真正吃的就是它） */
  norm: string;
  /** 只压空白的原文（判"真重复/疑似误杀"） */
  raw: string;
};

const short = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);

/** 给一条（说话人 + 正文）算指纹。 */
export function fpOf(speaker: string, body: string): FpInfo {
  const speakerKey = personKeyOf(speaker);
  const norm = normalizeText(body);
  const raw = collapseWs(String(body ?? '').replace(MSGID_PREFIX_RE, ''));
  return { fp: short(`${speakerKey}|${norm}`), fpText: short(norm), speakerKey, norm, raw };
}

/** 给一条已入库命题算指纹（用它的 src.speaker + text）。 */
export function fpOfEntry(e: Entry): FpInfo {
  return fpOf(String(e.src?.speaker ?? ''), String(e.text ?? ''));
}

/** 一条归档行（`- HH:MM:SS **昵称**：正文`）→ 指纹；不是流水行返回 null。 */
export function fpOfLine(line: string): (FpInfo & { time: string }) | null {
  const parts = splitArchiveLine(line);
  if (!parts) return null;
  const info = fpOf(parts.speaker, parts.body);
  if (!info.norm) return null;
  return { ...info, time: parts.time };
}

export type FpIndex = {
  /** fp → 已入库条目 id 列表（同 fp 可能有多条历史重复） */
  byFp: Map<string, string[]>;
  /** fpText → id 列表（碰撞分析：同一句话不同说话人） */
  byFpText: Map<string, string[]>;
  /** 条目 id → fp（回溯用） */
  byId: Map<string, string>;
};

/** 对已入库 entries 建指纹索引。 */
export function buildFpIndex(entries: Entry[]): FpIndex {
  const byFp = new Map<string, string[]>();
  const byFpText = new Map<string, string[]>();
  const byId = new Map<string, string>();
  for (const e of entries) {
    const info = fpOfEntry(e);
    if (!info.norm) continue;
    const id = String(e.id);
    const a = byFp.get(info.fp);
    if (a) a.push(id);
    else byFp.set(info.fp, [id]);
    const b = byFpText.get(info.fpText);
    if (b) b.push(id);
    else byFpText.set(info.fpText, [id]);
    byId.set(id, info.fp);
  }
  return { byFp, byFpText, byId };
}

/** 指纹库落盘格式（一行一条，`fp<TAB>id`）——紧凑、可 diff、可增量重建。 */
export function fpStoreLine(e: Entry): string {
  const info = fpOfEntry(e);
  if (!info.norm) return '';
  return `${info.fp}\t${String(e.id)}`;
}

/** 预估指纹库体积（字节），不写盘。 */
export function estimateFpStoreBytes(entries: Entry[]): { lines: number; bytes: number } {
  let bytes = 0;
  let lines = 0;
  for (const e of entries) {
    const l = fpStoreLine(e);
    if (!l) continue;
    lines += 1;
    bytes += Buffer.byteLength(l, 'utf8') + 1; // + '\n'
  }
  return { lines, bytes };
}

/**
 * 碰撞判定（给人看的"真重复 / 疑似误杀"）：
 *   · 指纹撞了，且只压空白后的原文**完全相同**（或只差标点/全半角）→ 'true-dup' 真重复
 *   · 指纹撞了，但原文有实质差异（字数/字符集不同）→ 'maybe-false-kill' 疑似误杀，要人眼复核
 * 只用 fp 与 raw 两个输入，纯函数好测。
 */
export function classifyCollision(a: { fp: string; raw: string }, b: { fp: string; raw: string }): 'true-dup' | 'maybe-false-kill' | 'no-collision' {
  if (!a.fp || a.fp !== b.fp) return 'no-collision';
  if (collapseWs(a.raw) === collapseWs(b.raw)) return 'true-dup';
  // 只差标点/全半角/大小写也算真重复：把这些都剥掉再比
  const strict = (s: string) => toHalfWidth(collapseWs(s)).replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
  return strict(a.raw) === strict(b.raw) ? 'true-dup' : 'maybe-false-kill';
}

// ─────────────────────────────────────────────────────────────────────────────
// 同源判定（2026-10-30，桌宠要的"2 条不同的，不要 2 条同源的"）
//
// 场景：命中 2 条经常是同一件事的两份记录 —— `2026-10-30/桌宠.md:128` 和它的 notes 版本
// （`note_*`，正文多了 `【小节】` 前缀）。给她看两条一模一样的记忆比只给一条更糟：
// 她会当成"两件事"。判据放这里、纯函数，world 侧挑"两条不同"时调它。
// ─────────────────────────────────────────────────────────────────────────────

/** 同源判定的最小输入（Entry 结构天然满足，只取用到的字段）。 */
export type SrcLike = {
  src?: { file?: string; line?: number };
  text?: string;
  region?: string;
};

/** 行号容差：同一段对话里相邻几行算同一件事。 */
export const SAME_LINE_TOLERANCE = 3;
/** 3-gram Jaccard 阈值。 */
export const SAME_TEXT_SIM = 0.8;

/** 文本的 n-gram 集合（先走本文件的归一化：全半角/标点/空白统一）。 */
export function ngrams(s: string, n = 3): Set<string> {
  const t = normalizeText(String(s ?? ''));
  const out = new Set<string>();
  if (!t) return out;
  if (t.length <= n) {
    out.add(t);
    return out;
  }
  for (let i = 0; i + n <= t.length; i += 1) out.add(t.slice(i, i + n));
  return out;
}

/** n-gram Jaccard 相似度（0~1）。 */
export function ngramJaccard(a: string, b: string, n = 3): number {
  const A = ngrams(a, n);
  const B = ngrams(b, n);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** 去掉 notes 的 `【小节】` 前缀（同源判定时那段是包装，不是内容）。 */
function coreText(s: string): string {
  return String(s ?? '').replace(/^\s*(?:【[^】]{0,40}】\s*)+/, '');
}

/**
 * 两条命中是不是"同一件事的两份记录"。判据（任一成立即同源）：
 *   ① 同一个 `src.file` 且行号差 ≤3（同一次归档里相邻的几句）
 *   ② 归一正文相同
 *   ③ 归一后短的那条被长的完整包含（且短的 ≥12 字）
 *   ④ 归一 3-gram Jaccard ≥0.8（改几个字、加个前缀也算）
 * notes 版（`note_*` / region='note'）会先剥 `【小节】` 再比，所以「正文版 ↔ notes 版」判为同源。
 */
export function sameSource(a: SrcLike, b: SrcLike): boolean {
  if (!a || !b) return false;
  const fa = String(a.src?.file ?? '');
  const fb = String(b.src?.file ?? '');
  if (fa && fa === fb) {
    const la = Number(a.src?.line ?? 0);
    const lb = Number(b.src?.line ?? 0);
    if (la > 0 && lb > 0 && Math.abs(la - lb) <= SAME_LINE_TOLERANCE) return true;
  }
  const na = normalizeText(coreText(String(a.text ?? '')));
  const nb = normalizeText(coreText(String(b.text ?? '')));
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (short.length >= 12 && long.includes(short)) return true;
  return ngramJaccard(na, nb, 3) >= SAME_TEXT_SIM;
}
