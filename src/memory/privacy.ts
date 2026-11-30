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
 * 桌宠的三种写法：事件/配置里的 `desktop-pet`、老库里的 `桌宠`、
 * **归档文件名 `桌宠-local.md`（world.ts:2801 写的就是这个名字，会进 `src.chat`）**。
 *
 * 2026-11-09 修：原来只认前两种，`桌宠-local` 掉进 `n<名字>` 命名空间 ——
 * 库里 4,779 条（占全部 47%，且是最新的）在桌宠通道永远召回不到自己说过的话，
 * 主人私聊也互相看不见。桌宠通道不能只靠"名字恰好等于字面量"来认。
 */
export function isPetConv(chat: string): boolean {
  const s = String(chat || '').trim();
  return /^(?:桌宠|desktop-pet|pet)(?:[-_].*)?$/i.test(s);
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
  const mapped = String(aliases?.get(norm) || aliases?.get(s) || s);
  // 桌宠的各种写法统一成 `pet`（见 isPetConv 的注释：归档文件名是 `桌宠-local`）
  if (isPetConv(mapped)) return 'pet';
  /**
   * 归档文件名的口径（world.ts:2319 `sceneFileOf`）：`私聊-1476831728` / `群-915679169`
   * 会原样进 `src.chat`。`私聊-<号>` 不带前缀时会被 `\d{6,}` 按群处理 —— 于是
   * `isOwnerNumberedGroup()` 把主人自己的私聊硬拦成「群号=QQ号」，25 条永远查不回来。
   */
  const pm = /^(?:私聊|私信)[-_](\d{5,12})$/.exec(mapped);
  if (pm) return `private:${pm[1]}`;
  const gm = /^群[-_](\d{5,12})$/.exec(mapped);
  if (gm) return `group:${gm[1]}`;
  return mapped;
}

/** 判类型 —— 决定隐私矩阵走哪一条 */
export function convKind(chat: string, aliases?: ChatAlias): ConvKind {
  const s = String(chat || '').trim();
  if (!s) return 'other';
  if (isPetConv(s)) return 'pet';
  const addr = resolveConv(s, aliases);
  if (addr === 'pet') return 'pet';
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
  if (isPetConv(s)) return 'pet';
  const addr = resolveConv(s, aliases);
  if (addr === 'pet') return 'pet';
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
 * W2 前置收紧（2026-11-10，ownerId 回填前必须落地）：
 *  - **别人的私聊一律 false**（任一侧主体是 `other` 都不许转述），判据只认
 *    `subjectOf(chat, ownerQq)`。**不要用 `entries.ownerId` 判主体** —— 回填之后
 *    这个字段是常量（= ownerQq），拿它判会把库里 478 条别人的私聊当场合法化
 *    （设计 R-a：private:368941037 363 条 + private:3812161989 115 条）。
 *  - ownerQq 推不出来时私聊主体是 `unknown` → 同样 false（fail-closed，宁可少放行）。
 */
export function canTranscribe(entryChat: string, targetChat: string, ownerQq: string, aliases?: ChatAlias): boolean {
  if (canSee(entryChat, targetChat, aliases)) return true;
  const es = subjectOf(entryChat, ownerQq, aliases);
  const ts = subjectOf(targetChat, ownerQq, aliases);
  if (es === 'other' || ts === 'other') return false;
  const k = convKind(entryChat, aliases);
  const t = convKind(targetChat, aliases);
  const ownerSide = (x: ConvKind) => x === 'private' || x === 'pet';
  // 私聊但主体解不出（ownerQq 空 / 无号）→ 别当主人私聊放行
  if (es === 'unknown' && ownerSide(k)) return false;
  if (ts === 'unknown' && ownerSide(t)) return false;
  if (ownerSide(k) && ownerSide(t)) return true;
  if (ownerSide(k) && t === 'group') return true;
  if (k === 'group' && ownerSide(t)) return true;
  return false;
}

/* ============================================================================
 * W2（2026-11-10，P0-1）：主体分类 + 形态分层 + 流动矩阵，全部是"纯函数、无 IO"，
 * 唯一真源仍然只在这个文件里 —— shadow 投影、召回闸、迁移脚本都从这里取规则。
 *
 * 为什么不再用 `convKind` 判权：`convKind` 只回答"这是哪种会话"，回答不了
 * "这条属不属于主人"。库里 ownerId 大面积缺失（审计：1,734 条快照里缺 695 条），
 * 而 `ownerQq` 在生产配置里是空串、要靠推断 —— 一旦推断不出，
 * 旧代码会把"别人的私聊"当成"主人的私聊"放行（就是审计说的 76 条混入）。
 * 所以这里把"判不出来"做成一个**显式状态**（unknown），并且它只能拿 L3。
 * ========================================================================== */

/**
 * 主体分类（29 号文档 §2 的口径）：
 *  - owner    主人本人场景：`private:<ownerQq>` 与 `desktop-pet`（主人拍板"桌宠当我们的私聊"）
 *  - group    任何群
 *  - other    别人的私聊（`private:<QQ>` 且 QQ ≠ ownerQq）
 *  - unknown  解不出主体：空 chat、无号无名、或 ownerQq 本身推不出来 → **fail-closed**
 */
export type Subject = 'owner' | 'group' | 'other' | 'unknown';

/** 条目形态分层：L1 原句 / L2 命题（可跨场景"转述大意"）/ L3 公共知识 */
export type MemoryLayer = 'L1' | 'L2' | 'L3';

/**
 * 判主体。`ownerQq` 必须是**已经归一过的**主人号；
 * 传空串时所有私聊一律 unknown（宁可少放行，不可泄漏 —— 这是 W2 的红线）。
 */
export function subjectOf(chat: string, ownerQq: string, aliases?: ChatAlias): Subject {
  const s = String(chat || '').trim();
  if (!s) return 'unknown';
  if (isPetConv(s)) return 'owner';
  const addr = resolveConv(s, aliases);
  if (addr === 'pet') return 'owner';
  const pv = /^private[:_.](\d{5,12})$/i.exec(addr);
  if (pv) {
    const owner = String(ownerQq || '').trim();
    if (!/^\d{5,12}$/.test(owner)) return 'unknown';
    return pv[1] === owner ? 'owner' : 'other';
  }
  if (/^group[:_.]\d{5,}$/i.test(addr)) return 'group';
  if (/\d{6,}/.test(addr)) return 'group';
  // 无号无地址（`n<名字>`、`browser`、归档标题名）→ 解不出主体
  return 'unknown';
}

/**
 * 判形态。条目侧证据：
 *  - `batch` 是 `l2a` / `l2b` → L2 命题（props.ts 打的标）
 *  - `level` 是 `l2` → L2；`l3` → L3（命题层自带）
 *  - 其余（含 level 缺失的 1,015 条历史条目）→ L1 原句
 *
 * 注意：**level 缺失不等于 L3**。审计里"type 字段全缺失"那批是历史 L1，
 * 把缺字段当公共知识放行就是最典型的越权。
 */
export function layerOf(entry: { level?: unknown; batch?: unknown; kind?: unknown } | null | undefined): MemoryLayer {
  const batch = String((entry as any)?.batch || '').toLowerCase();
  if (batch === 'l2a' || batch === 'l2b') return 'L2';
  const level = String((entry as any)?.level || '').toLowerCase();
  if (level === 'l3') return 'L3';
  if (level === 'l2') return 'L2';
  const kind = String((entry as any)?.kind || '').toLowerCase();
  if (kind === 'common' || kind === 'public') return 'L3';
  return 'L1';
}

/** 一个召回目标：会话地址 + 主体（由 subjectOf 预先算好，避免矩阵里重复解析） */
export type FlowTarget = { chat: string; subject: Subject; key: string };

/** 把一批 chat 地址去重成目标集合（同一 scopeKey 只留一个） */
export function targetsOf(chats: readonly string[], ownerQq: string, aliases?: ChatAlias): FlowTarget[] {
  const out: FlowTarget[] = [];
  const seen = new Set<string>();
  for (const chat of chats) {
    const key = scopeKeyOf(chat, aliases);
    if (key && seen.has(key)) continue;
    const subject = subjectOf(chat, ownerQq, aliases);
    // 同一 key 不同主体（例如 owner 号没配时的推测）→ 保守取 unknown
    if (key && seen.has(key) && subject === 'unknown') continue;
    if (key) seen.add(key);
    out.push({ chat, subject, key });
  }
  return out;
}

export type FlowVerdict = { ok: boolean; why: string };

/**
 * 流动矩阵（29 号文档 §2 的规则原文，逐条落成代码）：
 *  - 目标为空                     → 只放行 L3（没有 target 就没有"合法读者"）
 *  - 目标是 unknown               → 只放行 L3
 *  - 条目主体 unknown             → 只放行 L3
 *  - 目标是群 G，条目属 G         → 任意形态（原句可用）
 *  - 目标是群 G，条目属别群       → ❌ 默认关
 *  - 目标是群 G，条目属 owner     → 只放行 L2/L3（禁搬原句）
 *  - 目标是 owner（私聊∪桌宠），条目属任意群∪owner → 任意形态
 *  - 目标是别人的私聊 P，条目属 owner → 只放行 L2/L3；条目属 P 自身 → 任意形态
 *  - 目标是别人的私聊 P，条目属群/别的人 → ❌ 绝对禁止
 *  - `targets.every(ok)` 才算通过（多目标时最严者胜）
 */
export function mayFlow(
  entry: { src?: { chat?: string }; level?: unknown; batch?: unknown; kind?: unknown },
  targets: readonly FlowTarget[],
  ownerQq: string,
  aliases?: ChatAlias,
): FlowVerdict {
  const layer = layerOf(entry);
  // targets 为空 = 这一批里没有任何"合法读者"：只放行 L3 公共知识（29 号文档 §2 原文）
  if (!targets.length) return layer === 'L3' ? { ok: true, why: 'no-target:L3' } : { ok: false, why: 'no-target' };
  const entryChat = String(entry?.src?.chat || '');
  const entryKey = scopeKeyOf(entryChat, aliases);
  const from = subjectOf(entryChat, ownerQq, aliases);
  for (const t of targets) {
    if (t.subject === 'unknown') {
      if (layer === 'L3') continue;
      return { ok: false, why: `unknown-target:${layer}` };
    }
    if (from === 'unknown') {
      if (layer === 'L3') continue;
      return { ok: false, why: `unknown-entry:${layer}` };
    }
    if (t.subject === 'owner') {
      // 主人自己的场子：条目属群∪owner 任意形态；别的人私聊不得进来
      if (from === 'group' || from === 'owner') continue;
      return { ok: false, why: 'other-private→owner' };
    }
    if (t.subject === 'group') {
      if (from === 'group') {
        if (entryKey && entryKey === t.key) continue;
        return { ok: false, why: 'group→other-group' };
      }
      if (from === 'owner') {
        if (layer === 'L2' || layer === 'L3') continue;
        return { ok: false, why: 'owner-l1→group' };
      }
      return { ok: false, why: 'other-private→group' };
    }
    if (t.subject === 'other') {
      if (from === 'other') {
        if (entryKey && entryKey === t.key) continue;
        return { ok: false, why: 'other→other-private' };
      }
      if (from === 'owner') {
        if (layer === 'L2' || layer === 'L3') continue;
        return { ok: false, why: 'owner-l1→other-private' };
      }
      return { ok: false, why: 'group→other-private' };
    }
  }
  return { ok: true, why: 'ok' };
}

/**
 * ownerId 的唯一取值口径（P0-1「统一 ownerId」）。
 *
 * 生产实际有**三套**口径在跑，这是 entries 里 ownerId 全错的根因：
 *  1. `world.ts:4285 const ownerId = '1000000000'` —— 硬编码占位号，写进全部 ingest 条目；
 *  2. `world.ts:10984 ownerQq()` —— 配置 → identities.jsonl → 私聊条数推断，30 分钟缓存；
 *  3. `props.ts` / `gate.ts` 各自收一个 `ownerQq` 参数，谁传谁算。
 *
 * 这里只做**纯校验**（不读盘）：合法 QQ 号才认，否则返回空串由调用方 fail-closed。
 * 真正的推断仍然只有 `ownerQq()` 一处（它已经踩过递归坑），本函数是给脚本/新模块的入口，
 * 避免再出现第三个 `'1000000000'`。
 */
export function resolveOwnerId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return /^\d{5,12}$/.test(s) ? s : '';
}

/** 是否有主人的身份可用（没有 → 跨场景闸必须整体 fail-closed） */
export function ownerReady(ownerQq: string): boolean {
  return !!resolveOwnerId(ownerQq);
}
