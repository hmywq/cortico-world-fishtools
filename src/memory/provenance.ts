/**
 * provenance.ts —— 证据分层（2026-10-30 深夜，Lead）
 *
 * 她最容易被坑的一件事：**把"听来的话"当成"自己亲历的事实"说出去**。
 * 今天真实翻车例子：群里有人提到某模组，她记成事实，后来当成"我知道"去答。
 *
 * 所以每条记忆要能回答：这句话我是怎么知道的？
 *   · 亲历 qinli   —— 当时我在场，我自己看到的（同一会话、她或主人说的）
 *   · 转述 laili   —— 别人说的、引用的（正文里有「引用 xxx：」、或 src.quoted）
 *   · 知识 zhishi  —— 从设定/资料/网上来的（notes 层、hook 目录、识别为"设定"）
 *   · 不明 unknown —— 判断不了就明说，不许默认成"亲历"
 *
 * 红线：纯函数、只读 entries；**绝不改 entries.jsonl**（落 sidecar `provenance.jsonl`）。
 * 判不准的一律 unknown —— 宁可她答"我记不准"，也不要她编一个亲历出来。
 */

import type { Entry } from './store.ts';
import { currentIdentity } from '../identity.ts';

export type ProvKind = 'qinli' | 'laili' | 'zhishi' | 'unknown';

export type ProvRecord = {
  id: string;
  kind: ProvKind;
  /** 判定依据（人能读懂的一句话，出问题时能复盘） */
  why: string;
  at: string;
};

/** 引用别人话的形状：`「引用 某人：…」`、`[reply]`、`xx 说：` */
const QUOTE_RE = /引用\s*[^\s：:]{1,20}\s*[：:]|\[reply\]|^[^：:\n]{1,12}(?:说|问|讲)[：:]/;
/** 设定/资料类来源（notes 层文件、钩子目录、身份册） */
const KNOW_SRC_RE = /(?:^|\/)(?:handoffs?|notes|记忆钩子目录|identities|PARTNER|CONSTITUTION)/;

function looksLikeSetting(e: Entry): boolean {
  const f = String(e.src?.file ?? '');
  if (KNOW_SRC_RE.test(f)) return true;
  return false;
}

/**
 * 判定一条记忆的证据等级。
 * @param e 条目
 * @param opts.selfNames 她自己的名字/昵称（用于判断"是我亲历还是别人说的"）
 */
export function provOf(
  e: Entry,
  opts: { selfNames?: string[]; ownerNames?: string[] } = {},
): { kind: ProvKind; why: string } {
  const text = String(e.text ?? '');
  const file = String(e.src?.file ?? '');
  const chat = String((e.src as { chat?: string } | undefined)?.chat ?? '');
  const speaker = String((e.src as { speaker?: string } | undefined)?.speaker ?? '');

  // ① 设定/资料类 → 知识（不是她亲历的事）
  if (looksLikeSetting(e)) {
    return { kind: 'zhishi', why: `来自资料层（${file || '未知文件'}）` };
  }

  // ② 引用别人的话 → 转述
  if (QUOTE_RE.test(text)) {
    return { kind: 'laili', why: '正文含引用形状（「引用 xxx：」/ [reply] / xx 说：）' };
  }
  if ((e.src as { quoted?: boolean } | undefined)?.quoted === true) {
    return { kind: 'laili', why: 'src.quoted = true' };
  }

  // ③ 她自己说/做的事 → 亲历
  //    注意：/ 是**主人**的昵称，不是她 —— 把主人的话当她的亲身经历，
  //    正是拿别人的话当自己的那种翻车。所以这里必须用**真正的自称**白名单。
  const selfNames = opts.selfNames ?? [];
  const ownerNames = opts.ownerNames ?? (currentIdentity().ownerNames.length ? currentIdentity().ownerNames : ['主人']);
  if (speaker && ownerNames.some((n) => n && (speaker === n || speaker.includes(n)))) {
    return { kind: 'qinli', why: `主人在场说的（${speaker}）——她在场听到，算亲历` };
  }
  if (speaker && selfNames.some((n) => n && (speaker === n || speaker.includes(n)))) {
    return { kind: 'qinli', why: `说话人就是她（${speaker}）` };
  }

  // ④ 有明确会话与说话人、且不是引用 → 亲历（她在场听到的）
  if (chat || speaker) {
    return { kind: 'qinli', why: `有来源会话（${chat || '-'}）与说话人（${speaker || '-'}）` };
  }

  // ⑤ 判断不了 → unknowns，绝不默认亲历
  return { kind: 'unknown', why: '没有足够来源信息，判不准' };
}

/** 批量算（给回填工具用）。 */
export function provBatch(
  entries: Entry[],
  opts: { selfNames?: string[]; ownerNames?: string[] } = {},
): ProvRecord[] {
  const now = new Date().toISOString();
  const out: ProvRecord[] = [];
  for (const e of entries) {
    if (!e || !e.id) continue;
    if (e.invalid || e.hidden) continue;
    const { kind, why } = provOf(e, opts);
    out.push({ id: String(e.id), kind, why, at: now });
  }
  return out;
}

/** 统计（面板/报告用）。 */
export function provStats(recs: ProvRecord[]): Record<ProvKind, number> {
  const s: Record<ProvKind, number> = { qinli: 0, laili: 0, zhishi: 0, unknown: 0 };
  for (const r of recs) s[r.kind] = (s[r.kind] ?? 0) + 1;
  return s;
}

/** 中文标签（回执/面板用）。 */
export const PROV_LABEL: Record<ProvKind, string> = {
  qinli: '亲历',
  laili: '转述',
  zhishi: '知识',
  unknown: '不明',
};
