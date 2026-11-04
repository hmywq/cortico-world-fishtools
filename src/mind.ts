// mind.ts —— 「动机账」数据层 + 业务函数
// 属于 Coo 桌宠「鱼脑(fishtools)」世界「主循环③动机替身」的第一步。
// 纯函数 + 数据层风格：只接收「数据数组 + 文件路径」，返回「新数组 / 结果对象」，
// 不碰定时器、网络、事件循环。文件读写用同步 API，JSON 序列化。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

/** 动机账里的一条「想做 / 该做」记录。 */
export interface MindItem {
  id: string;            // 'm_' + 8 位小写十六进制短哈希（用 node:crypto）
  text: string;          // 想做什么
  why: string;           // 为什么想
  about?: string;        // 关于谁 / 什么
  intensity: number;     // 0~1 强度（多想做），新增字段
  dueAt?: string;        // ISO 时间，到点
  createdAt: string;     // ISO 时间
  pushedCount: number;   // 已提醒次数
  lastPushedAt?: string; // 最近一次提醒时间
  doneAt?: string;       // 了结时间
  outcome?: string;      // 了结时填「结果如何」
  droppedAt?: string;    // 放弃时间
}

/** 用 node:crypto 生成 8 位小写十六进制短哈希。 */
function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

/** 生成新记录 id：对「内容 + 时间 + 随机」做哈希，避免同毫秒同文本碰撞。 */
function makeId(args: { text: string; why: string; about?: string }): string {
  const seed = [args.text, args.why, args.about ?? '', Date.now().toString(), Math.random().toString()].join('|');
  return 'm_' + shortHash(seed);
}

/** 读 JSON 数组；文件不存在 / 解析失败 → 返回空数组。 */
export function loadMind(file: string): MindItem[] {
  try {
    const raw = readFileSync(file, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as MindItem[]) : [];
  } catch {
    return [];
  }
}

/** 原子写 JSON 数组：先写 .tmp 再 rename；目录不存在先 mkdir。 */
export function saveMind(file: string, items: MindItem[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf-8');
  renameSync(tmp, file);
}

/** 新建一条「想做」；intensity 默认 0.5 并夹到 [0,1]；text/why 去首尾空白。 */
export function addWant(
  items: MindItem[],
  args: { text: string; why: string; about?: string; intensity?: number; dueAt?: string }
): { items: MindItem[]; added: MindItem; message: string } {
  const text = args.text.trim();
  const why = args.why.trim();
  const about = args.about !== undefined ? args.about.trim() : undefined;

  let intensity = args.intensity ?? 0.5;
  if (!Number.isFinite(intensity)) intensity = 0.5;
  intensity = Math.max(0, Math.min(1, intensity));

  const now = new Date().toISOString();
  const added: MindItem = {
    id: makeId({ text, why, about }),
    text,
    why,
    intensity,
    createdAt: now,
    pushedCount: 0,
  };
  if (about !== undefined) added.about = about;
  if (args.dueAt !== undefined) added.dueAt = args.dueAt;

  const next = items.slice();
  next.push(added);

  const message = `已记下「${text}」（强度 ${Math.round(intensity * 100)}%）。`;
  return { items: next, added, message };
}

/** 渲染可读文本：按「进行中(未了结) → 已了结 → 已放弃」分组。 */
export function listMind(items: MindItem[]): string {
  if (items.length === 0) return '动机账是空的。';

  const active = items.filter((it) => !it.doneAt && !it.droppedAt);
  const done = items.filter((it) => !!it.doneAt);
  const dropped = items.filter((it) => !it.doneAt && !!it.droppedAt);

  const lines: string[] = [];
  const renderGroup = (group: MindItem[], title: string): void => {
    if (group.length === 0) return;
    lines.push(title);
    for (const it of group) {
      lines.push(`- ${it.id} ${it.text}（强度 ${Math.round(it.intensity * 100)}%）`);
      lines.push(`  为什么：${it.why}`);
      lines.push(`  创建于：${it.createdAt}`);
      lines.push(`  已提醒：${it.pushedCount} 次`);
    }
  };

  renderGroup(active, '进行中');
  renderGroup(done, '已了结');
  renderGroup(dropped, '已放弃');

  return lines.join('\n');
}

/** 标记 doneAt + outcome；找不到 id → message 说明。 */
export function doneMind(
  items: MindItem[],
  id: string,
  outcome?: string
): { items: MindItem[]; message: string } {
  const index = items.findIndex((it) => it.id === id);
  if (index === -1) {
    return { items, message: `没找到 id 为「${id}」的动机。` };
  }

  const now = new Date().toISOString();
  const next = items.slice();
  const target = next[index];
  const updated: MindItem = { ...target, doneAt: now };
  if (outcome !== undefined) updated.outcome = outcome.trim();
  next[index] = updated;

  return { items: next, message: `已了结「${target.text}」。` };
}

/** 标记 droppedAt；找不到 id → message 说明。 */
export function dropMind(
  items: MindItem[],
  id: string
): { items: MindItem[]; message: string } {
  const index = items.findIndex((it) => it.id === id);
  if (index === -1) {
    return { items, message: `没找到 id 为「${id}」的动机。` };
  }

  const now = new Date().toISOString();
  const next = items.slice();
  const target = next[index];
  next[index] = { ...target, droppedAt: now };

  return { items: next, message: `已放弃「${target.text}」。` };
}
