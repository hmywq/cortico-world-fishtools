/**
 * goals.ts —— 目标簿 + 缺口(gaps) 数据层（主循环④目标簿 · 第一步）
 *
 * 目标簿记「我要做什么」，每条目标还能记「我缺什么」——缺口(gaps)。
 * 缺口的来源是复盘反推：做完 / 卡住的时候回头看，判断自己缺什么
 * （技能 / 信息 / 工具 / 人 / 其它），而不是凭空给自己打分评价。
 *
 * 本文件只做数据层 + 纯业务函数：
 *   - 读写用 node:fs 的同步 API，落盘为一个 JSON 数组；
 *   - 不碰定时器 / 网络 / 事件循环；
 *   - 业务函数不修改入参，返回新数组（纯函数风格）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

export type GapKind = 'skill' | 'info' | 'tool' | 'people' | 'other'; // 技能/信息/工具/人/其它

export interface Gap {
  kind: GapKind;
  text: string; // 缺什么（一句话）
  seenAt: string; // ISO，反推出来的时间
}

export interface Goal {
  id: string; // 'g_' + 8位小写十六进制短哈希
  text: string; // 我要做什么
  status: 'open' | 'doing' | 'done' | 'dropped'; // 未开始/进行中/完成/放弃
  gaps: Gap[]; // 缺什么（复盘反推）
  createdAt: string;
  doneAt?: string;
  outcome?: string; // 完成时填"结果/学到什么"
}

/** 缺口种类的合法取值，校验用。 */
function isGapKind(kind: string): kind is GapKind {
  return kind === 'skill' || kind === 'info' || kind === 'tool' || kind === 'people' || kind === 'other';
}

/** 目标状态的合法取值，校验用。 */
function isGoalStatus(status: unknown): status is Goal['status'] {
  return status === 'open' || status === 'doing' || status === 'done' || status === 'dropped';
}

/** 一条 Gap 是否结构完整（加载 JSON 时过滤坏条目用）。 */
function isGap(g: unknown): g is Gap {
  if (typeof g !== 'object' || g === null) return false;
  const o = g as Record<string, unknown>;
  return typeof o.text === 'string' && isGapKind(String(o.kind));
}

/** 一条 Goal 是否至少具备必要字段（加载 JSON 时过滤坏条目用）。 */
function isGoal(g: unknown): g is Goal {
  if (typeof g !== 'object' || g === null) return false;
  const o = g as Record<string, unknown>;
  return typeof o.id === 'string' && typeof o.text === 'string';
}

/** 缺口种类 → 中文标签，渲染和回执用。 */
const KIND_LABEL: Record<GapKind, string> = {
  skill: '技能',
  info: '信息',
  tool: '工具',
  people: '人',
  other: '其它',
};

/** 目标状态 → 中文标签，渲染用。 */
const STATUS_LABEL: Record<Goal['status'], string> = {
  open: '未开始',
  doing: '进行中',
  done: '完成',
  dropped: '放弃',
};

/** 状态在目标簿里的展示顺序。 */
const STATUS_ORDER: Goal['status'][] = ['open', 'doing', 'done', 'dropped'];

/**
 * 生成目标 id：'g_' + 8 位小写十六进制短哈希。
 * 哈希输入带上创建时间，同文案不同时刻建的目标也能区分。
 */
function goalId(text: string, at: string): string {
  return 'g_' + createHash('sha256').update(text + '\u0000' + at).digest('hex').slice(0, 8);
}

/** ISO 时间转「YYYY-MM-DD HH:mm」，渲染用。 */
function formatTime(iso: string): string {
  return String(iso || '').slice(0, 16).replace('T', ' ');
}

/**
 * 读 JSON 数组；文件不存在或内容坏（不是数组 / 解析失败）→ 空数组。
 * 逐条过滤结构不全的条目，并把缺失字段补齐到安全默认值。
 */
export function loadGoals(file: string): Goal[] {
  if (!existsSync(file)) return [];
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.filter(isGoal).map((g) => ({
    id: g.id,
    text: g.text,
    status: isGoalStatus(g.status) ? g.status : 'open',
    gaps: Array.isArray(g.gaps) ? g.gaps.filter(isGap) : [],
    createdAt: typeof g.createdAt === 'string' ? g.createdAt : '',
    ...(typeof g.doneAt === 'string' ? { doneAt: g.doneAt } : {}),
    ...(typeof g.outcome === 'string' ? { outcome: g.outcome } : {}),
  }));
}

/**
 * 原子写 JSON 数组：先写 .tmp 再 rename 覆盖，避免写一半留下坏文件。
 * 目录不存在先 mkdir -p。
 */
export function saveGoals(file: string, goals: Goal[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(goals, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** 新建一条目标（status 'open'）；text 去首尾空白；返回新数组 + 中文回执。 */
export function addGoal(goals: Goal[], args: { text: string }): { goals: Goal[]; added: Goal; message: string } {
  const text = String(args.text || '').trim();
  const now = new Date().toISOString();
  const added: Goal = { id: goalId(text, now), text, status: 'open', gaps: [], createdAt: now };
  return { goals: [...goals, added], added, message: '已记下目标「' + text + '」（未开始）。' };
}

/** 给目标加一条缺口（复盘反推）；kind 不在枚举内归 'other'；找不到 id → 回执说明。 */
export function addGap(goals: Goal[], id: string, gap: { kind: GapKind; text: string }): { goals: Goal[]; message: string } {
  const rawKind = String(gap.kind);
  const kind: GapKind = isGapKind(rawKind) ? rawKind : 'other';
  const text = String(gap.text || '').trim();
  if (!text) return { goals, message: '缺口内容为空，没记上。' };
  const idx = goals.findIndex((g) => g.id === id);
  if (idx < 0) return { goals, message: '找不到目标 ' + id + '，缺口没记上。' };
  const target = goals[idx];
  const newGap: Gap = { kind, text, seenAt: new Date().toISOString() };
  const next = goals.slice();
  next[idx] = { ...target, gaps: [...target.gaps, newGap] };
  return { goals: next, message: '已给目标「' + target.text + '」记下缺口（' + KIND_LABEL[kind] + '）：' + text + '。' };
}

/** 改状态；done 时填 doneAt + outcome；找不到 id → 回执说明。 */
export function markGoal(
  goals: Goal[],
  id: string,
  status: 'doing' | 'done' | 'dropped',
  outcome?: string
): { goals: Goal[]; message: string } {
  const idx = goals.findIndex((g) => g.id === id);
  if (idx < 0) return { goals, message: '找不到目标 ' + id + '，状态没改。' };
  const target = goals[idx];
  const now = new Date().toISOString();
  const patch: Partial<Goal> = { status };
  let message: string;
  if (status === 'done') {
    patch.doneAt = now;
    const oc = outcome === undefined ? '' : String(outcome).trim();
    if (oc) patch.outcome = oc;
    message = '目标「' + target.text + '」已完成' + (oc ? '：' + oc : '') + '。';
  } else if (status === 'doing') {
    message = '目标「' + target.text + '」已标为进行中。';
  } else {
    message = '目标「' + target.text + '」已放弃。';
  }
  const next = goals.slice();
  next[idx] = { ...target, ...patch };
  return { goals: next, message };
}

/**
 * 渲染可读文本：按 status 分组（open/doing/done/dropped）。
 * 每条含 text、gaps（「缺：技能-xxx / 信息-yyy」）、创建时间；
 * gaps 为空标「（还没复盘出缺口）」。
 */
export function listGoals(goals: Goal[]): string {
  if (!goals.length) return '【目标簿】还是空的，先记一条「我要做什么」吧。';
  const lines: string[] = ['【目标簿】共 ' + goals.length + ' 条'];
  for (const st of STATUS_ORDER) {
    const group = goals.filter((g) => g.status === st);
    if (!group.length) continue;
    lines.push('· ' + STATUS_LABEL[st] + '（' + group.length + '）');
    for (const g of group) {
      lines.push('  - [' + g.id + '] ' + g.text);
      lines.push('    ' + renderGaps(g.gaps));
      lines.push('    创建：' + formatTime(g.createdAt) + (g.doneAt ? ' · 完成：' + formatTime(g.doneAt) : ''));
    }
  }
  return lines.join('\n');
}

/** 把一条目标的 gaps 渲染成「缺：技能-xxx / 信息-yyy」；空则返回占位提示。 */
function renderGaps(gaps: Gap[]): string {
  if (!gaps.length) return '（还没复盘出缺口）';
  return '缺：' + gaps.map((g) => KIND_LABEL[g.kind] + '-' + g.text).join(' / ');
}
