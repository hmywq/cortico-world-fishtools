/**
 * 身份表（2026-11-04 打包前抽出来）。
 *
 * 以前「我是谁 / 主人是谁」是写死在十几处代码里的 QQ 号与昵称 —— 换个人用就全错，
 * 发出去还等于把号码公开。现在统一从 `worlds.fishtools.identity` 读，代码里不留具体号码。
 *
 * 配置形状（都可以不填，不填就是「不知道我是谁」，此时宁可不认，也不乱认）：
 * ```jsonc
 * "identity": {
 *   "selfQQ": "机器人自己的 QQ 号",
 *   "selfNames": ["她在各平台可能出现的显示名"],
 *   "ownerQQ": "主人 QQ 号",
 *   "ownerNames": ["主人在各平台的昵称"],
 *   "starpost": "星邮（游戏）里的账号 id",
 *   "bilibili": "B 站账号 id"
 * }
 * ```
 *
 * 判簇只认「来源 + 账号」（昵称会撞名，只用于显示），这条规矩没变。
 */

export interface Identity {
  selfQQ: string;
  selfNames: string[];
  ownerQQ: string;
  ownerNames: string[];
  starpost: string;
  bilibili: string;
}

export const EMPTY_IDENTITY: Identity = {
  selfQQ: '',
  selfNames: [],
  ownerQQ: '',
  ownerNames: [],
  starpost: '',
  bilibili: '',
};

const strArr = (v: unknown): string[] => {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x ?? '').trim()).filter(Boolean);
};

const one = (v: unknown): string => String(v ?? '').trim();

/** 把配置里的 identity 归一成 Identity（缺项补空，不做猜测） */
export function normalizeIdentity(raw: unknown): Identity {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    selfQQ: one(r.selfQQ),
    selfNames: strArr(r.selfNames),
    ownerQQ: one(r.ownerQQ),
    ownerNames: strArr(r.ownerNames),
    starpost: one(r.starpost),
    bilibili: one(r.bilibili),
  };
}

let CURRENT: Identity = { ...EMPTY_IDENTITY };

/** 宿主启动/重载时调用；传空则退回「谁都不认识」 */
export function setIdentity(raw: unknown): void {
  CURRENT = normalizeIdentity(raw);
}

export function currentIdentity(): Identity {
  return CURRENT;
}

/** 来源 → 自己的账号 id 列表（`qq`/`pet` 共用自己的 QQ 号） */
export function selfAccounts(source?: string): readonly string[] {
  const key = String(source ?? '').trim().toLowerCase();
  if (!key) return [];
  if (key === 'qq' || key === 'pet') return CURRENT.selfQQ ? [CURRENT.selfQQ] : [];
  if (key === 'starpost') return CURRENT.starpost ? [CURRENT.starpost] : [];
  if (key === 'bilibili' || key === 'bili') return CURRENT.bilibili ? [CURRENT.bilibili] : [];
  return [];
}

/** 这条记录是不是「我」发的（按来源 + 账号；没有账号一律 false） */
export function isSelfAccount(source?: string, senderId?: string): boolean {
  const id = String(senderId ?? '').trim();
  if (!id) return false;
  return selfAccounts(source).includes(id);
}

/** 说话人是不是「我」——先用配置的显示名兜底（老数据里可能只有昵称） */
export function isSelfName(speaker?: string): boolean {
  const s = String(speaker ?? '').trim();
  if (!s) return false;
  if (CURRENT.selfQQ && s === CURRENT.selfQQ) return true;
  return CURRENT.selfNames.some((n) => n && (s === n || s.includes(n)));
}

/** 说话人是不是主人（配置的昵称 / 账号） */
export function isOwnerName(speaker?: string): boolean {
  const s = String(speaker ?? '').trim();
  if (!s) return false;
  if (CURRENT.ownerQQ && s === CURRENT.ownerQQ) return true;
  return CURRENT.ownerNames.some((n) => n && (s === n || s.includes(n)));
}

/** 是不是「我」（昵称或账号都算） */
export function isSelfVoice(speaker?: string): boolean {
  return isSelfName(speaker);
}

/** memory 行里写谁：她自己的显示名（没配就用「我」） */
export function selfLabel(): string {
  return CURRENT.selfNames[0] || '我';
}

/** 有没有配全到能用的程度（打包/安装自检用） */
export function identityReady(): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!CURRENT.selfQQ) missing.push('selfQQ（机器人自己的账号）');
  if (!CURRENT.selfNames.length) missing.push('selfNames（她自己的显示名）');
  return { ok: missing.length === 0, missing };
}
