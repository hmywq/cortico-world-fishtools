/**
 * 会话身份与隐私判断的唯一真源（W1）。
 *
 * 为什么单独一个文件：`scopeKeyOf` 原来是 `gate.ts` 里的一个函数，而 gate 是
 * "闸门"不是"身份定义"。W2 的迁移脚本、W5 的命题归属、C1 的定 scope 都要回答
 * "这条属于哪个会话"，如果它们都从 gate.ts 拿规则，就会出现"迁移脚本 import
 * 检索模块"的反向依赖 —— 规则一改两处不同步，而且**不报错**。
 *
 * 命名空间（互不重叠，这是 V1 修过的坑）：
 *   g<群号>   群聊
 *   p<QQ号>   私聊 —— 不能和群号共用 g，否则"群号恰好等于 QQ 号"就串台
 *   pet       桌宠 —— 与 QQ 私聊是同一个"人"，但 key 与文件分开管理
 *   n<名字>   无名无号的其它会话
 */

import type { ChatAlias } from './chatalias.ts';

export type ConvKind = 'group' | 'private' | 'pet' | 'other';

/** 归一：去掉空白与标点，用于别名表查找 */
export function normConv(chat: string): string {
  return String(chat || '').trim().replace(/[\s,，。!！?？]+/g, '');
}

/**
 * 解析真实地址：先查别名表。
 * 别名表可能把 `私聊` 映射成 `private:1000000000` —— 这一步必须做，
 * 否则同一个会话会有"名字"和"地址"两种写法，各拿一个 key。
 */
export function resolveConv(chat: string, aliases?: ChatAlias): string {
  const s = String(chat || '').trim();
  if (!s) return '';
  const norm = normConv(s);
  return String(aliases?.get(norm) || aliases?.get(s) || s);
}

/** 判类型 —— 决定隐私矩阵走哪一条 */
export function convKind(chat: string, aliases?: ChatAlias): ConvKind {
  const s = String(chat || '').trim();
  if (!s) return 'other';
  if (s === '桌宠' || s === 'desktop-pet' || s === 'pet') return 'pet';
  const addr = resolveConv(s, aliases);
  if (/^private[:_.]\d{5,}$/i.test(addr)) return 'private';
  if (/^group[:_.]\d{5,}$/i.test(addr)) return 'group';
  // 纯数字或群名里带 6 位以上数字 → 当群处理（与历史 chatKey 行为一致）
  if (/\d{6,}/.test(addr)) return 'group';
  return 'other';
}

/** 无号无地址时的兜底 key（不导出，避免第三方脚本又分叉出一套） */
function nameKey(addr: string): string {
  const id = /(\d{6,})/.exec(addr);
  if (id) return 'g' + id[1];
  return 'n' + normConv(addr);
}

/**
 * 会话身份 key —— 全局唯一真源。
 * 桌宠两种写法归一成 `pet`；私聊走独立 `p` 命名空间；群走 `g`。
 */
export function scopeKeyOf(chat: string, aliases?: ChatAlias): string {
  const s = String(chat || '').trim();
  if (!s) return '';
  if (s === '桌宠' || s === 'desktop-pet' || s === 'pet') return 'pet';
  const addr = resolveConv(s, aliases);
  const pv = /^private[:_.](\d{5,})$/i.exec(addr);
  if (pv) return 'p' + pv[1];
  const gv = /^group[:_.](\d{5,})$/i.exec(addr);
  if (gv) return 'g' + gv[1];
  return nameKey(addr);
}

/**
 * 能否看到原句（同 key 才行）。
 * 这是硬闸：不同会话的 L1 原句一律不给。
 */
export function canSee(entryChat: string, targetChat: string, aliases?: ChatAlias): boolean {
  const a = scopeKeyOf(entryChat, aliases);
  const b = scopeKeyOf(targetChat, aliases);
  return !!a && a === b;
}

/**
 * 能否转述大意（宽松版，2026-10-28 23:28 主人拍板）。
 *
 * 规则（当前 80% 版）：
 *  - 同 key            → 可以（本来就是同一个场子）
 *  - 私聊/桌宠 之间     → 可以（都是"我跟他"的场子，主人口径"桌宠当成我们的私聊"）
 *  - 私聊/桌宠 ↔ 群     → 可以转述大意（"我主人跟我说过…"），但**不许搬原句**
 *                          —— 原句由 canSee 拦，跨场景时调用方必须只取 L2 命题
 *  - 群 ↔ 群           → 不可以（Coo 2026-10-28 口径：群与群主张不通）
 *
 * TODO(W2 之后)：别人的私聊（非 ownerId）应一律 false。
 * 现在库里还有 76 条别人的私聊混在主人名下，判不出来，等 W2 迁移完再收紧。
 */
export function canTranscribe(entryChat: string, targetChat: string, aliases?: ChatAlias): boolean {
  if (canSee(entryChat, targetChat, aliases)) return true;
  const k = convKind(entryChat, aliases);
  const t = convKind(targetChat, aliases);
  const ownerSide = (x: ConvKind) => x === 'private' || x === 'pet';
  if (ownerSide(k) && ownerSide(t)) return true;
  if (ownerSide(k) && t === 'group') return true;
  if (k === 'group' && ownerSide(t)) return true;
  return false;
}
