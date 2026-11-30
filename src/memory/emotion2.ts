/**
 * emotion2.ts —— 给条目算「情绪值」valence / arousal（2026-10-30）
 *
 * 现状问题：生产库 2010 条有效条目里 `valence` 全是 0（从没算过），面板上按情绪分色/分区
 * 全是空白，"她记得当时的感受"没有任何数据支撑。
 *
 * 这一层只做两件事：
 *   1. **纯规则打分**（零模型调用）：正文 + tags + 关联批注（`annotations.jsonl` 的 tag）
 *      → `{valence: -1..1, arousal: 0..1, why}`
 *   2. **只写 sidecar** `memory/emotions.jsonl`，**绝不碰 `entries.jsonl`**（今天吃过教训）
 *
 * 判据（可解释，不是玄学）：
 *   · 批注 `雷点` / `我犯过的错` → 最少 **-0.6**（她自己钉的"别再犯"，情绪分量最重）
 *   · 正文里的负面词（复用 `emotion.ts` 的 `detectEmotion` + 一组记忆场景补充词：不许/别/弄丢/翻车/被拒/吵/骂…）
 *   · 正文里的正面词（夸奖 / 谢谢 / 答应 / 一起玩 / 喜欢…）
 *   · `region='fact'` 且没信号 → 0
 *   · **同一条取"最强"的那一个信号，不叠加**（叠三层会失真成 -1/1，没有区分度）
 */
import { join } from 'node:path';
import { detectEmotion } from './emotion.ts';
import type { Entry } from './store.ts';
import { isOwnerName as _idIsOwnerName } from '../identity.ts';
import { readEntriesSnapshot, snapshotFromBytes, transactEntries, withLockedFiles, revisionOf, type Snapshot } from './txn.ts';
import { withFileSetTransaction } from './file-set.ts';

/** sidecar 文件名 */
export const EMOTION_FILE = 'emotions.jsonl';

export type AnnotationLike = { entryId?: string; text?: string; tag?: string };
export type ValenceInput = {
  text: string;
  region?: string;
  tags?: readonly string[];
  /** 这条挂的批注（有 tag 就够用） */
  annotations?: readonly AnnotationLike[];
  /** 说话人（"主人的话语气最该读准"的加权用） */
  speaker?: string;
};
export type ValenceResult = { valence: number; arousal: number; why: string };

/** 批注 tag 里的负面标记（她自己钉的雷点/错题）。 */
const ANNOT_NEG = ['雷点', '我犯过的错', '犯错', '错', '别犯', '纠正', '教训'];
/** 批注 tag 里的正面标记。 */
const ANNOT_POS = ['偏好', '喜欢', '夸奖', '开心'];

/** 记忆场景的负面补充词（`detectEmotion` 的词典是"当下对话"口径，这里补"事后回看"口径）。 */
const MEM_NEG = ['不许', '不准', '别动', '禁止', '弄丢', '翻车', '被拒', '拒绝', '骂', '吵', '争执', '掉链子', '搞砸', '失误', '不行', '别再', 'emo'];
/** 记忆场景的正面补充词。 */
const MEM_POS = ['谢谢', '答应', '一起玩', '被需要', '喜欢你', '好耶', '夸', '辛苦了', '做得好', '靠谱'];

/**
 * 叹词/口语情绪词（宁缺勿滥：只收**明确**的非中性信号，判不准的一律不收、留中性）。
 * `detectEmotion` 是"当下对话"词典、MEM_* 是"事后回看"词典，这里补"口语叹词"这一档。
 */
const INTERJ_NEG = ['唉', '哎', '哼', '啧', '切', '服了', '亏了', '麻了', '绷不住', '无语', '委屈'];
const INTERJ_POS = ['哈哈', '嘻嘻', '嘿嘿', '好耶', '笑死', '绝了', '离谱', '牛啊', '耶'];

function hits(text: string, list: readonly string[]): string[] {
  const s = String(text || '');
  // 纯 ASCII 的词要按**词边界**匹配：否则 `emo` 会命中 `DSH 106 轮挖到根…emo…` 里的片段，
  // 把一条纯技术复盘判成强负面（干跑时真踩到了）。
  return list.filter((w) => (/^[a-z]+$/i.test(w) ? new RegExp(`(?<![a-z])${w}(?![a-z])`, 'i').test(s) : s.includes(w)));
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number(x) || 0));
const r2 = (x: number) => Number(clamp(x, -1, 1).toFixed(2));

/**
 * 给一条记忆算情绪值与唤醒度。**纯函数**：同输入同输出。
 *
 * `why` 会写清楚是哪条信号胜出，便于事后核对判据有没有偏。
 */
export function scoreValence(input: ValenceInput): ValenceResult {
  const text = String(input?.text ?? '');
  const region = String(input?.region ?? '');
  const tags = (input?.tags ?? []).map(String);
  const anns = input?.annotations ?? [];
  const speaker = String(input?.speaker ?? '');

  type Cand = { valence: number; arousal: number; why: string };
  const cands: Cand[] = [];

  // ① 批注（最强的一类：她自己钉的）
  for (const a of anns) {
    const tag = String(a?.tag ?? '');
    const hitNeg = ANNOT_NEG.find((w) => tag.includes(w));
    if (hitNeg) cands.push({ valence: -0.6, arousal: 0.7, why: `批注「${tag}」→ 负面` });
    const hitPos = ANNOT_POS.find((w) => tag.includes(w));
    if (hitPos) cands.push({ valence: 0.4, arousal: 0.5, why: `批注「${tag}」→ 正面` });
  }

  // ② tags 里的情绪标记
  for (const t of tags) {
    if (ANNOT_NEG.some((w) => t.includes(w))) cands.push({ valence: -0.5, arousal: 0.6, why: `标签「${t}」→ 负面` });
    if (ANNOT_POS.some((w) => t.includes(w))) cands.push({ valence: 0.35, arousal: 0.45, why: `标签「${t}」→ 正面` });
  }

  // ③ 正文：先走现成的 detectEmotion（对话情绪），再补记忆场景词
  //    注意：detectEmotion 内部是 `includes()` 匹配，ASCII 词（如 `emo`）会误命中
  //    `DSH 106 轮…` 这种长串里的片段 → 这里**先把 ASCII 字母抠掉**再交给它，
  //    中文情绪词照旧；ASCII 词我们自己在 MEM_NEG/MEM_POS 里按词边界补（干跑真踩过这个坑）。
  const emo = detectEmotion(text.replace(/[a-z]+/gi, ' '));
  if (emo.kind === 'negative') {
    const v = emo.strong ? -0.65 : -0.45;
    cands.push({ valence: v, arousal: emo.strong ? 0.8 : 0.55, why: `负面词 ${emo.signals.slice(0, 3).join('/')}${emo.strong ? '（强）' : ''}` });
  } else if (emo.kind === 'positive') {
    const v = emo.strong ? 0.6 : 0.45;
    cands.push({ valence: v, arousal: emo.strong ? 0.7 : 0.5, why: `正面词 ${emo.signals.slice(0, 3).join('/')}${emo.strong ? '（强）' : ''}` });
  }
  const memNeg = hits(text, MEM_NEG);
  if (memNeg.length) cands.push({ valence: -0.5, arousal: 0.6, why: `记忆负面词 ${memNeg.slice(0, 3).join('/')}` });
  const memPos = hits(text, MEM_POS);
  if (memPos.length) cands.push({ valence: 0.45, arousal: 0.5, why: `记忆正面词 ${memPos.slice(0, 3).join('/')}` });
  // ④ 叹词/口语情绪词（补充前面两档词典之外的口语信号）
  const interjNeg = hits(text, INTERJ_NEG);
  if (interjNeg.length) cands.push({ valence: -0.45, arousal: 0.55, why: `叹词/口语 ${interjNeg.slice(0, 3).join('/')}` });
  const interjPos = hits(text, INTERJ_POS);
  if (interjPos.length) cands.push({ valence: 0.45, arousal: 0.55, why: `叹词/口语 ${interjPos.slice(0, 3).join('/')}` });

  /**
   * 2026-10-30（Lead 批的两条降权，治"正面偏字面"）：
   *   ① **疑问句降权 ×0.5**：「你觉得他们会喜欢吗？」/「喜不喜欢这个小脑袋」——
   *      问的是"会不会喜欢"，不是她此刻的感受，不该算成她的正面情绪。
   *   ② **第三人称降权 ×0.5**：句子里出现「你/他/她/他们/你们」做主语时，情绪词往往在说别人
   *      （"他们会喜欢吗""你做得很好"）——那是转述/询问，不是她自己的感受。
   * 两条**只生效一次**（×0.5，不叠成 ×0.25），并且**只作用于正文信号**：
   * 批注（雷点/我犯过的错）是她亲手钉的，**永远不降权**（验收里"雷点仍必须是负"就靠这条）。
   */
  const isQuestion = /[？?]\s*$/.test(text) || /[吗呢嘛么]\s*$/u.test(text);
  const thirdPerson = /(你|他|她|他们|她们|你们)/.test(text);
  const dampReason = isQuestion ? '疑问句降权×0.5' : thirdPerson ? '第三人称降权×0.5' : '';
  const textCands: Cand[] = [];
  // 上面 push 进 cands 的都是"正文派生"的（批注/标签的是另外 push 的），这里按来源分层更稳：
  // 用标记位的方式区分太啰嗦，改为：先把正文派生的挑出来降权，再整体比强弱。
  for (const c of cands) {
    if (dampReason && /词/.test(c.why) && !/批注|标签/.test(c.why)) {
      textCands.push({
        valence: r2(c.valence * 0.5),
        arousal: Math.max(0.3, r2(c.arousal * 0.8)),
        why: `${c.why}（${dampReason}）`,
      });
    } else {
      textCands.push(c);
    }
  }
  cands.length = 0;
  cands.push(...textCands);

  // ⑤ 语气标点/拖长音：没抓到明确情绪词、但标点强烈 → 给"起劲但正负不明"的中性唤醒（不硬判正负）
  if (!cands.length) {
    const bangCount = (text.match(/[！!]/g) ?? []).length;
    const hasDrag = /(.)\1{2,}/.test(text.replace(/\s+/g, ''));
    if (bangCount >= 2 || hasDrag) {
      cands.push({ valence: 0, arousal: 0.4, why: '语气强（连续感叹号/拖长音）→ 起劲但正负不明' });
    }
  }

  // ⑥ 取"最强"的那一个（|valence| 最大；同强度取 arousal 大的；再同取先出现的）
  if (!cands.length) {
    return { valence: 0, arousal: 0.1, why: region === 'fact' ? '事实陈述/知识类 → 中性' : '没有情绪信号 → 中性' };
  }
  cands.sort((a, b) => Math.abs(b.valence) - Math.abs(a.valence) || b.arousal - a.arousal);
  const win = cands[0];
  // 主人的话语气最该读准：小幅上浮唤醒度、不改正负（宁缺勿滥，只 +0.1）
  const ownerBoost = _idIsOwnerName(speaker) ? 0.1 : 0;
  return {
    valence: r2(win.valence),
    arousal: r2(Math.min(1, win.arousal + ownerBoost)),
    why: ownerBoost ? `${win.why}（主人的话，唤醒度+0.1）` : win.why,
  };
}

// ─────────────────────────── sidecar 读写 ───────────────────────────

export type EmotionRecord = { id: string; valence: number; arousal: number; why: string; at: string };

function emoPath(memDir: string): string {
  return join(String(memDir || ''), EMOTION_FILE);
}

const loadCache = new Map<string, { revision: string; byId: Map<string, EmotionRecord> }>();

/** Read through committed recovery and compare actual content, not mtime. */
export function loadEmotions(memDir: string): Map<string, EmotionRecord> {
  if (!memDir) return new Map();
  const file = emoPath(memDir), snapshot = readEntriesSnapshot<EmotionRecord>(file);
  let cached = loadCache.get(file);
  if (!cached || cached.revision !== snapshot.revision) {
    const byId = new Map<string, EmotionRecord>();
    for (const rec of snapshot.entries) if (typeof rec.id === 'string' && rec.id) byId.set(rec.id, rec);
    cached = { revision: snapshot.revision, byId };
    loadCache.set(file, cached);
  }
  return structuredClone(cached.byId);
}

export function invalidateEmotionCache(memDir?: string): void {
  if (!memDir) loadCache.clear();
  else loadCache.delete(emoPath(memDir));
}

/** Preserve every original span; only identified records are eligible for edits. */
export function emotionSpans(bytes: Buffer) {
  const spans: Array<{ bytes: Buffer; record?: Record<string, unknown>; id?: string; nonblank: boolean }> = [];
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start), end = newline < 0 ? bytes.length : newline + 1;
    const span = bytes.subarray(start, end); start = end;
    const parsed = snapshotFromBytes('', span), record = parsed.entries[0];
    const id = typeof record?.id === 'string' && record.id ? record.id : undefined;
    spans.push({ bytes: span, record, id, nonblank: !!parsed.entries.length || !!parsed.badLineBytes.length });
  }
  return spans;
}

/** The single managed preimage is verified before replacing the sidecar.
 * Backup errors propagate. Old timestamped backups are never pruned here. */
export function mutateEmotions<T>(memDir: string, mutate: (snapshot: Snapshot) => { raw: Buffer; value: T }, backupDir?: string): { value: T; backedUp: string } {
  return withFileSetTransaction(memDir, () => {
    const file = emoPath(memDir), backup = backupDir ? join(backupDir, EMOTION_FILE + '.bak-current') : file + '.bak-current';
    let backedUp = '';
    const result = transactEntries(file, snapshot => {
      const before = Buffer.from(snapshot.rawBytes), out = mutate(snapshot);
      if (!before.equals(out.raw) && revisionOf(file) !== 'missing') {
        withLockedFiles([backup], port => {
          port.replace(backup, before, revisionOf(backup));
          if (!port.read(backup).rawBytes.equals(before)) throw Error('EMOTION_PREIMAGE_VERIFY_FAILED');
        });
        backedUp = backup;
      }
      return out;
    });
    invalidateEmotionCache(memDir);
    return { value: result.value as T, backedUp };
  });
}

/** Merge within the fresh writer lock; retain unknown fields and raw spans. */
export function appendEmotions(
  memDir: string,
  items: ReadonlyArray<{ id: string; valence: number; arousal: number; why: string }>,
  opts?: { now?: number },
): { added: number; updated: number; backedUp: string | null } {
  if (!memDir || !items.length) return { added: 0, updated: 0, backedUp: null };
  const at = new Date(opts?.now ?? Date.now()).toISOString();
  const result = mutateEmotions(memDir, snapshot => {
    const spans = emotionSpans(snapshot.rawBytes), last = new Map<string, number>();
    spans.forEach((span, index) => { if (span.id) last.set(span.id, index); });
    const changes = new Map<string, EmotionRecord>(); let added = 0, updated = 0;
    for (const it of items) {
      const id = String(it?.id ?? ''); if (!id) continue;
      if (last.has(id) || changes.has(id)) updated++; else added++;
      changes.set(id, { id, valence: r2(it.valence), arousal: r2(it.arousal), why: String(it.why ?? ''), at });
    }
    const output = spans.map((span, index) => {
      const change = span.id && last.get(span.id) === index ? changes.get(span.id) : undefined;
      return change ? Buffer.from(JSON.stringify({ ...span.record, ...change }) + '\n') : span.bytes;
    });
    let raw = Buffer.concat(output);
    const extra = [...changes.values()].filter(item => !last.has(item.id));
    if (extra.length) raw = Buffer.concat([raw, Buffer.from((raw.length && raw.at(-1) !== 10 ? '\n' : '') + extra.map(item => JSON.stringify(item)).join('\n') + '\n')]);
    return { raw, value: { added, updated } };
  });
  return { ...result.value, backedUp: result.backedUp };
}

/** 把批注按 entryId 归组（给 `scoreValence` 用）。 */
export function annotationsByEntry(anns: readonly AnnotationLike[]): Map<string, AnnotationLike[]> {
  const m = new Map<string, AnnotationLike[]>();
  for (const a of anns ?? []) {
    const id = String(a?.entryId ?? '');
    if (!id) continue;
    const list = m.get(id) ?? [];
    list.push(a);
    m.set(id, list);
  }
  return m;
}

/** 读 annotations.jsonl（只读；坏行跳过）。 */
export function loadAnnotations(file: string): AnnotationLike[] {
  if (!file) return [];
  return readEntriesSnapshot(file).entries.filter(rec => typeof rec.entryId === 'string' && rec.entryId) as AnnotationLike[];
}

/** 批量算（不改盘）：给 backfill 用。 */
export function scoreEntries(entries: readonly Entry[], anns: readonly AnnotationLike[]): Array<{ id: string; valence: number; arousal: number; why: string }> {
  const byEntry = annotationsByEntry(anns);
  const out: Array<{ id: string; valence: number; arousal: number; why: string }> = [];
  for (const e of entries) {
    if (!e || e.invalid || e.hidden) continue;
    const id = String(e.id);
    /**
     * 群友画像卡（`q_card_*`，qqagent 资产导入的"这个人什么样"）**不是她的感受**。
     * 它们的正文里常有"喜欢/爱用"这类词，按字面会成片判成正面（干跑时 60+ 条全是这种），
     * 那会把面板的"正面"染成全是对别人的画像。统一给中性并写清理由。
     */
    if (/^q_card_/.test(id)) {
      out.push({ id, valence: 0, arousal: 0.1, why: '群友画像卡（不是她的感受）→ 中性' });
      continue;
    }
    const r = scoreValence({
      text: String(e.text ?? ''),
      region: String(e.region ?? ''),
      tags: e.tags ?? [],
      annotations: byEntry.get(id) ?? [],
      speaker: String(e.src?.speaker ?? ''),
    });
    out.push({ id, ...r });
  }
  return out;
}

/** 自检（纯函数，不读盘）。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const push = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass, detail });
  const ann = scoreValence({ text: '刷图连发时一句都别接', annotations: [{ tag: '雷点' }] });
  push('批注雷点 → 负（≤-0.5）', ann.valence <= -0.5, `${ann.valence} ${ann.why}`);
  const praise = scoreValence({ text: '主人夸你这次做得很好，谢谢' });
  push('夸奖/谢谢 → 正', praise.valence > 0, `${praise.valence} ${praise.why}`);
  const fact = scoreValence({ text: '博德之门3 的 1.5 版补丁把附伤改了', region: 'fact' });
  push('事实陈述 → 0', fact.valence === 0, `${fact.valence} ${fact.why}`);
  const multi = scoreValence({ text: '有点烦，但谢谢你来', annotations: [{ tag: '雷点' }] });
  push('多信号取最强（-0.6 而非叠加）', multi.valence === -0.6, `${multi.valence} ${multi.why}`);
  return { ok: checks.every((c) => c.pass), checks };
}
