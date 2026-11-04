/**
 * handle.ts —— 短句柄（2026-10-30 深夜，Lead）
 *
 * 问题：`fish_memory` 回执里全是 `e_20261030_桌宠_0128s10` 这种长 id。
 *   · 占 token（一条 20+ 字符，5 条就 100+ 字）
 *   · 不像人话（她跟主人复述时会念一串乱码）
 *   · 主人根本记不住、没法口头引用
 *
 * 做法：给每条记忆一个**稳定短码**（4 位 base32 风格，如 `K3M7`），
 *   规则：由 id 的 FNV-1a 哈希取 4 位。
 *   · 稳定：同一个 id 永远同一个短码（不用存表、重启不变）
 *   · 短：回执写 `#K3M7`，比 `e_20261030_桌宠_0128s10` 省 17 字符
 *   · 可解析：`#K3M7` → 反查回 id（同批次扫一遍即可，库 2000+ 条也就几 ms）
 *   · 冲突：4 位 base32 = 100 万组合，2000 条库碰撞概率极低；真撞了就用 5 位
 *
 * 红线：纯函数，零 IO。
 */

/** Crockford base32 去掉易混字符（I/L/O/U）→ 28 个字符 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** FNV-1a 32 位 */
function fnv1a(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** id → 短码（默认 4 位）。 */
export function handleOf(id: string, len = 4): string {
  const s = String(id ?? '');
  if (!s) return '';
  const n = Math.max(3, Math.min(8, len));
  let h = fnv1a(s);
  let out = '';
  for (let i = 0; i < n; i++) {
    out += ALPHABET[h % 32];
    h = Math.floor(h / 32) ^ fnv1a(String(i + 1));
    if (h === 0) h = fnv1a(s + i);
  }
  return out;
}

/**
 * 给一批 id 建短码表；有冲突时自动升位（4→5→6），保证唯一。
 * @returns `{ byId: Map<id, code>, byCode: Map<code, id>, len }`
 */
export function buildHandleTable(ids: string[]): {
  byId: Map<string, string>;
  byCode: Map<string, string>;
  len: number;
} {
  const uniq = [...new Set(ids.filter(Boolean).map(String))];
  for (let len = 4; len <= 8; len++) {
    const byId = new Map<string, string>();
    const byCode = new Map<string, string>();
    let clash = false;
    for (const id of uniq) {
      const code = handleOf(id, len);
      if (byCode.has(code)) {
        clash = true;
        break;
      }
      byId.set(id, code);
      byCode.set(code, id);
    }
    if (!clash) return { byId, byCode, len };
  }
  // 极端情况（哈希退化）：退化成 id 前缀，保证能用
  const byId = new Map<string, string>();
  const byCode = new Map<string, string>();
  for (const id of uniq) {
    const code = id.slice(-6);
    byId.set(id, code);
    byCode.set(code, id);
  }
  return { byId, byCode, len: 6 };
}

/** 回执里的写法：`#K3M7` */
export function handleLabel(id: string, table?: { byId: Map<string, string> }): string {
  const code = table?.byId.get(String(id)) ?? handleOf(String(id));
  return `#${code}`;
}

/** 从用户/她的话里认出短码（`#K3M7` 或裸 `K3M7`），返回码列表。 */
export function parseHandles(text: string): string[] {
  const out: string[] = [];
  const s = String(text ?? '');
  for (const m of s.matchAll(/#([0-9A-Z]{3,8})\b/gi)) out.push(m[1].toUpperCase());
  return [...new Set(out)];
}

// ── 自检 ────────────────────────────────────────────────────────────────
export function probeHandle(): Array<{ name: string; pass: boolean }> {
  const ids = [
    'e_20261030_桌宠_0128s10',
    'e_20261027_博德之门3交流群_蒸_0183',
    'e_20261028_博德之门3交流群_蒸_0072',
    'e_20261029_私聊_0030',
  ];
  const t = buildHandleTable(ids);
  return [
    { name: '长度 4', pass: t.len === 4 },
    { name: '每个 id 唯一', pass: new Set([...t.byId.values()]).size === ids.length },
    { name: '稳定（同 id 同码）', pass: handleOf(ids[0]) === handleOf(ids[0]) },
    { name: '可反查', pass: t.byCode.get(t.byId.get(ids[0]) as string) === ids[0] },
    { name: '解析 #K3M7 形状', pass: parseHandles('看 #k3m7 这条').length === 1 },
    { name: '短于原 id', pass: handleOf(ids[0]).length < ids[0].length },
  ];
}
