/**
 * owner.ts —— 自动推断"谁是主人"（2026-10-29 6号）
 *
 * 为什么必须有这个：为了让对外发包不带任何个人信息，`memory.ownerQq` 默认是**空串**。
 * 但跨会话放行（`gate.crossAllowed`）、交情表、① 主动找我加权、② 身份册都依赖它。
 * 空串的后果是**所有跨会话放行静默失效** —— 实测：主人私聊的东西从桌宠查不到（桌宠刚复测复现）。
 *
 * 主人（2026-10-29）的硬要求：**认人只看 QQ 号，不看昵称**。所以这里也不靠昵称猜。
 *
 * 推断来源（只用**结构性证据**，不猜）：
 *   ① 配置里填了就用配置的（最高优先）
 *   ② `identities.jsonl` 里 kind=owner 的那条
 *   ③ 私聊会话里**消息条数最多**的那个私聊对端 —— 这是最硬的证据：
 *      “跟 AI 聊得最多的那个私聊”几乎必然是主人本人（别人的私聊只有零星几条）
 *   ④ 都推不出来 → 返回空串，跨会话**保守关闭**（宁可少放行，不可泄漏）
 *
 * 纯 ESM TypeScript、零依赖。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from './store.ts';

export type OwnerInfer = { qq: string; why: string; confident: boolean };

/** 从 entries 里数每个私聊对端的消息量。 */
function privateChatCounts(entries: Entry[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    const chat = String(e.src?.chat || '');
    const m = /^private[:_.](\d{5,12})$/i.exec(chat);
    if (!m) continue;
    map.set(m[1], (map.get(m[1]) || 0) + 1);
  }
  return map;
}

/** 从 identities.jsonl 找 owner。 */
function fromIdentities(dir: string): string {
  const f = join(dir, 'identities.jsonl');
  if (!existsSync(f)) return '';
  try {
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const r = JSON.parse(s) as { qq?: string; kind?: string };
        if (String(r.kind || '') === 'owner' && /^\d{5,12}$/.test(String(r.qq || ''))) return String(r.qq);
      } catch {
        /* 坏行跳过 */
      }
    }
  } catch {
    /* 读不到就算了 */
  }
  return '';
}

/**
 * 推断主人 QQ。
 * @param configured 配置里填的值（非空就直接用）
 * @param dir        记忆目录
 * @param entries    已加载的条目
 */
export function inferOwner(configured: string | undefined, dir: string, entries: Entry[]): OwnerInfer {
  const cfg = String(configured || '').trim();
  if (/^\d{5,12}$/.test(cfg)) return { qq: cfg, why: '配置里填的', confident: true };

  const fromId = dir ? fromIdentities(dir) : '';
  if (fromId) return { qq: fromId, why: 'identities.jsonl 里标了 owner', confident: true };

  const counts = privateChatCounts(entries);
  if (counts.size) {
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const [topQq, topN] = sorted[0];
    const second = sorted[1];
    // 置信条件：至少 20 条，且是第二名的 2 倍以上（否则说明"没有明显的主聊对象"，不做判断）
    if (topN >= 20 && (!second || topN >= second[1] * 2)) {
      return { qq: topQq, why: `私聊里聊得最多的那个（${topN} 条，第二名 ${second ? second[1] : 0} 条）`, confident: true };
    }
    return { qq: '', why: `私聊分布不集中（最多 ${topN} 条 / 第二 ${second ? second[1] : 0} 条），不猜`, confident: false };
  }
  return { qq: '', why: '没有任何私聊记录，无法推断', confident: false };
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const mk = (chat: string, i: number): Entry =>
    ({ id: 'e' + i, text: 'x', t: '2026-10-29T00:00:00Z', region: 'chat', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'f', line: i, speaker: '', chat } }) as Entry;

  // 配置优先
  const r1 = inferOwner('1000000000', '', []);
  checks.push({ name: '配置填了就用配置', pass: r1.qq === '1000000000' && r1.confident });

  // 无配置但私聊集中 → 推断
  const es = [...Array(30)].map((_, i) => mk('private:1000000000', i)).concat([...Array(5)].map((_, i) => mk('private:2000000000', i)));
  const r2 = inferOwner('', '', es);
  checks.push({ name: '私聊集中时能推断主人', pass: r2.qq === '1000000000', detail: r2.why });

  // 私聊不集中 → 不猜
  const mixed = [...Array(25)].map((_, i) => mk('private:1000000000', i)).concat([...Array(25)].map((_, i) => mk('private:2000000000', i + 100)));
  const r3 = inferOwner('', '', mixed);
  checks.push({ name: '私聊不集中时不猜（保守）', pass: r3.qq === '' && !r3.confident, detail: r3.why });

  // 完全没有私聊 → 空
  const r4 = inferOwner('', '', [mk('group:1', 0)]);
  checks.push({ name: '没有私聊时返回空', pass: r4.qq === '' && !r4.confident });

  // 配置是非法值 → 走推断
  const r5 = inferOwner('abc', '', es);
  checks.push({ name: '配置非法时退回推断', pass: r5.qq === '1000000000' });
  return { ok: checks.every((c) => c.pass), checks };
}
