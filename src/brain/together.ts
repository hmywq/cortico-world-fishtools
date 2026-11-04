/**
 * together.ts —— 「共同经历」（2026-10-29 小助手6号，替代人味 `together` 模块）
 *
 * 是什么：你俩**真的发生过**的事 —— 同一个会话里，主人说了一句、她接了一句，来回有来有回。
 * 不是什么：不是把群里的热闹算成"我们的回忆"。别人的对话一律不算。
 *
 * 判据（三条都要满足）：
 *   ① 同一个会话内
 *   ② 主人一句 + 她一句，间隔 ≤ 30 分钟
 *   ③ 主人那句有实际内容（≥6 字，排除「嗯」「哈哈」这类）
 *
 * 纯 ESM TypeScript、零依赖；只读 entries，不写盘。
 */
import type { Entry } from '../memory/store.ts';
import { chatKeyOf, isOwnerLine, ownerNamesOf, isNoisyLine, HER_NAMES } from './mind.ts';

export type TogetherItem = {
  /** 一句能唤起记忆的话（主人原话，截断） */
  text: string;
  /** 发生时间（ISO） */
  at: string;
  chat: string;
  /** 参与方，固定表述 */
  who: string;
  /** 她当时接的话（截断）——证明"有来回" */
  hers: string;
};

/**
 * 她自己的说话人写法（跟 mind.ts 共用一份，别各写各的）。
 *
 * ⚠️ 2026-10-29 实测踩坑：原来对桌宠会话用「不是主人就是她」的兜底，结果桌宠的**动作记录**
 * （「主人把你拎起来，放到了屏幕横向 13%」）被当成了她说的话，共同经历里全是这种噪声。
 * 现在桌宠也只认她的名字。
 */
function isHerLine(e: Entry, ownerQq: string, ownerNames: Set<string>): boolean {
  return HER_NAMES.has(String(e.src?.speaker || '').trim());
}

function norm(s: string): string {
  return String(s || '').replace(/[\s\p{P}\p{S}]+/gu, '');
}

const WINDOW_MS = 30 * 60 * 1000;

function collect(input: { entries: Entry[]; now: number; ownerQq?: string; sinceMs?: number; limit?: number }): TogetherItem[] {
  const { entries, now } = input;
  const ownerQq = String(input.ownerQq || '');
  const limit = Math.max(1, input.limit ?? 5);
  const ownerNames = ownerNamesOf(entries, ownerQq);
  const since = input.sinceMs ?? 0;

  const byChat = new Map<string, Entry[]>();
  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    const t = Date.parse(e.t) || 0;
    if (!t || (since && t < since) || t > now) continue;
    const k = chatKeyOf(e);
    if (!byChat.has(k)) byChat.set(k, []);
    byChat.get(k)!.push(e);
  }

  const out: TogetherItem[] = [];
  const seen = new Set<string>();
  /** 同一对（主人那句 + 她那句）只算一次 —— 防止"主人→她"和"她→主人"两个方向都命中同一段来回。 */
  const pairSeen = new Set<string>();
  for (const [chat, arr] of byChat) {
    arr.sort((a, b) => (Date.parse(a.t) || 0) - (Date.parse(b.t) || 0));
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i];
      if (!isOwnerLine(a, ownerQq, ownerNames)) continue;
      const at = Date.parse(a.t) || 0;
      const text = String(a.text || '').trim();
      if (norm(text).length < 6) continue; // 呸、嗯、哈哈 不算经历
      if (isNoisyLine(text)) continue;     // 人物卡 / 引用回声 / 系统播报都不算经历
      if (chat === 'pet') continue;        // 桌宠通道基本是动作记录，不算"你俩发生的事"
      // 往前/往后 30 分钟内找她的一句
      let herEntry: Entry | null = null;
      for (let j = i - 1; j >= 0 && j >= i - 4; j--) {
        const dt = at - (Date.parse(arr[j].t) || 0);
        if (dt > WINDOW_MS) break;
        if (isHerLine(arr[j], ownerQq, ownerNames)) { herEntry = arr[j]; break; }
      }
      if (!herEntry) {
        for (let j = i + 1; j < arr.length && j <= i + 4; j++) {
          const dt = (Date.parse(arr[j].t) || 0) - at;
          if (dt > WINDOW_MS) break;
          if (isHerLine(arr[j], ownerQq, ownerNames)) { herEntry = arr[j]; break; }
        }
      }
      if (!herEntry) continue; // 没来回，不算共同经历
      const pairKey = [String(a.id), String(herEntry.id)].sort().join('|');
      if (pairSeen.has(pairKey)) continue;
      pairSeen.add(pairKey);
      const key = norm(text).slice(0, 30);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        text: text.slice(0, 50),
        at: new Date(at).toISOString(),
        chat,
        who: '主人 + 我',
        hers: String(herEntry.text || '').trim().slice(0, 40),
      });
    }
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}

/** 最近的共同经历（默认 30 天内、最多 5 条）。 */
export function recentTogether(input: { entries: Entry[]; now: number; ownerQq?: string; limit?: number; days?: number }): TogetherItem[] {
  const days = Math.max(1, input.days ?? 30);
  return collect({ ...input, sinceMs: input.now - days * 24 * 3600 * 1000 });
}

/** 今天的共同经历（按本地日切）。 */
export function todayTogether(input: { entries: Entry[]; now: number; ownerQq?: string; limit?: number }): TogetherItem[] {
  const d = new Date(input.now);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return collect({ ...input, sinceMs: start });
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const now = Date.parse('2026-10-29T20:00:00+08:00');
  // 测试用的中性假号（对外发布源码里不留真实主人信息）
  const TEST_OWNER = '1000000000';
  const mk = (id: string, text: string, t: string, speaker: string, chat = `private:${TEST_OWNER}`): Entry =>
    ({ id, text, t, region: 'chat', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'x', line: 1, speaker, chat } }) as Entry;

  const two = recentTogether({
    entries: [
      mk('a', '你帮我看看那个模组到底哪冲突了', '2026-10-29T10:00:00+08:00', '主人'),
      mk('b', '我看了，是冰川镜华的补丁覆盖了', '2026-10-29T10:05:00+08:00', '小助手'),
    ],
    now,
    limit: 5,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '有来有回算共同经历', pass: two.length === 1 && two[0].who === '主人 + 我', detail: JSON.stringify(two[0]?.hers) });

  const onlyOwner = recentTogether({ entries: [mk('c', '你帮我看看那个模组', '2026-10-29T10:00:00+08:00', '主人')], now, ownerQq: TEST_OWNER });
  checks.push({ name: '独自说话不算', pass: onlyOwner.length === 0 });

  const far = recentTogether({
    entries: [
      mk('d', '主人说了件正经事啊', '2026-10-29T10:00:00+08:00', '主人'),
      mk('e', '我隔了两小时才回', '2026-10-29T12:30:00+08:00', '小助手'),
    ],
    now,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '超过 30 分钟不算来回', pass: far.length === 0 });

  const tiny = recentTogether({
    entries: [
      mk('f', '嗯嗯', '2026-10-29T10:00:00+08:00', '主人'),
      mk('g', '嗯', '2026-10-29T10:01:00+08:00', '小助手'),
    ],
    now,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '没内容的来回不算', pass: tiny.length === 0 });

  const otherGroup = recentTogether({
    entries: [
      mk('h', '群里有人在讨论附魔', '2026-10-29T10:00:00+08:00', '希娜', 'group:915679169'),
      mk('i', '我接一句', '2026-10-29T10:01:00+08:00', '小助手', 'group:915679169'),
    ],
    now,
    ownerQq: TEST_OWNER,
  });
  checks.push({ name: '别人的发言不算「我们的经历」', pass: otherGroup.length === 0 });

  checks.push({ name: '空库不抛', pass: recentTogether({ entries: [], now }).length === 0 });
  checks.push({ name: '跨天过滤生效', pass: recentTogether({ entries: [mk('j', '昨天说的这件事啊', '2026-10-28T10:00:00+08:00', '主人'), mk('k', '昨天我回应过了', '2026-10-28T10:05:00+08:00', '小助手')], now, days: 30, ownerQq: TEST_OWNER }).length === 1 && todayTogether({ entries: [mk('j', '昨天说的这件事啊', '2026-10-28T10:00:00+08:00', '主人'), mk('k', '昨天我回应过了', '2026-10-28T10:05:00+08:00', '小助手')], now, ownerQq: TEST_OWNER }).length === 0 });
  return { ok: checks.every((c) => c.pass), checks };
}