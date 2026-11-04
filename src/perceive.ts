/**
 * perceive.ts —— 「感知摘要」数据层 + prompt 模板（主循环①感知摘要 · 第一步）
 *
 * 干什么：把一段时间内的对话/事件「压成一句话摘要」，并回指原话（带指针）。
 * 边界：本模块**只做数据层 + 生成给模型看的 prompt 文本**，不真的调大模型 ——
 *       模型调用由 world.ts 接线时负责。
 * 硬约束：纯函数 + 数据层，无定时器/网络/事件循环；只 import Node 内建模块。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface PerceptEvent {
  /** 时间戳（毫秒） */
  at: number;
  /** 谁说的（'主人' / '她' / '群友' 等） */
  speaker: string;
  /** 原文 */
  text: string;
  /** 回指指针（如 'fish:e_xxx' 或识海 '#xxx'），没有则空 */
  ref?: string;
}

export interface PerceptSummary {
  /** 稳定 id：'p_' + 时间戳 */
  id: string;
  /** 窗口起点（毫秒） */
  fromAt: number;
  /** 窗口终点（毫秒） */
  toAt: number;
  /** 压成的 1~2 句话摘要（由模型填，本模块只存不填） */
  text: string;
  /** 回指的原话指针（去重） */
  refs: string[];
  /** ISO 时间 */
  createdAt: string;
}

/** 时间戳 → 可读钟点（MM-DD HH:mm），本地时区，只给 prompt 排版用。 */
function fmtClock(at: number): string {
  const d = new Date(at);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

/** 结构校验：只认「有 id 且有 text」的对象，坏条目整条丢弃（数据层宁缺毋滥）。 */
function isSummary(x: unknown): x is PerceptSummary {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o.id === 'string' && typeof o.text === 'string';
}

/**
 * 读 JSON 数组；文件不存在 / 内容坏 → []。
 * 只返回结构合法的条目，其余丢弃。
 */
export function loadSummaries(file: string): PerceptSummary[] {
  if (!existsSync(file)) return [];
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSummary);
  } catch {
    return [];
  }
}

/**
 * 原子写：先 mkdir -p 到父目录，写 .tmp 再 rename 覆盖目标。
 * rename 是原子替换，失败时目标保持旧值，不会写出一半。
 */
export function saveSummaries(file: string, list: PerceptSummary[]): void {
  const arr = Array.isArray(list) ? list : [];
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(arr, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

/**
 * 把一组事件拼成给模型看的 prompt。
 * 要求模型用 1~2 句中文概括「这段时间发生了什么、主人的意图/情绪」，并尽量引用原文指针。
 * 事件为空 → 返回空串 ''（不产生无意义的 prompt）。
 */
export function buildSummaryPrompt(events: PerceptEvent[]): string {
  const list = (events || []).filter((e) => e && typeof e.text === 'string' && String(e.text).trim());
  if (!list.length) return '';
  const lines = list.map((e) => {
    const clock = fmtClock(e.at);
    const ref = e.ref && String(e.ref).trim() ? `（${String(e.ref).trim()}）` : '';
    const text = String(e.text).trim();
    return `- [${clock} ${e.speaker}]${ref} ${text}`;
  });
  return [
    '你是「感知摘要」：把下面这段时间的对话/事件压成 1~2 句中文摘要。',
    '',
    '要求：',
    '1. 用 1~2 句话概括：这段时间发生了什么、主人的意图和情绪是什么。',
    '2. 尽量回指原文：能对上的话，在摘要里保留事件后面括号里的指针（如 fish:e_xxx），不要编造新指针。',
    '3. 只输出摘要本身，不要解释、不要编号、不要复述整段。',
    '',
    '【事件】',
    ...lines,
  ].join('\n');
}

/**
 * 收集所有非空 ref，去重，保持首次出现顺序。
 */
export function collectRefs(events: PerceptEvent[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const e of events || []) {
    const ref = e && e.ref ? String(e.ref).trim() : '';
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}
