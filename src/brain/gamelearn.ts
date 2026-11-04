/**
 * gamelearn.ts —— ⑩ play 的题材来源（2026-10-29 小助手6号，替代 `humanlike/learn.json`）
 *
 * 为什么独立：⑩ 原来从 `humanlike/learn.json` 里挑 `kind:'game'` 的笔记当题材
 * （`play.ts:7/40`）。人味一卸，⑩ 就没题材了 —— 而且它会**安静地不玩**，看不出坏。
 * 这里改成从**鱼脑自己的记忆**里抽题材：她最近真在聊的游戏/兴趣。
 *
 * 铁律：**每条笔记必须能指回库里的原始记忆**（`evidence` 给 id + 片段）。
 *   · 抽不出就不抽 —— 宁可 ⑩ 判定成 `no-topic` 不玩，也不许凭空生成"她喜欢什么"。
 *
 * 纯 ESM TypeScript、零依赖。
 */
import type { Entry } from '../memory/store.ts';

export type GameNote = {
  /**
   * 笔记类型。`play.ts` 的 `gameNotesOf()` 只收 `kind === 'game'` 的（它原来读人味 learn.json，
   * 那里有 term/person/game 三类）。我们这里抽出来的**都是题材**，所以固定给 'game'。
   */
  kind?: 'game' | 'term' | 'person';
  /** 题材名（游戏名或兴趣词） */
  key: string;
  /** 这条题材"是什么" —— 从真实记忆里截的一句话 */
  meaning: string;
  /** "怎么用" —— 真实语境（谁在说、什么时候） */
  usage: string;
  /** 支持它的记忆条数 */
  hits: number;
  /** 最近一次出现 */
  lastAt: string;
  /** 出处：从哪几条记忆抽出来的（最多 3 条 id） */
  evidence: Array<{ id: string; text: string }>;
};

/**
 * 题材词表：分两档，**故意窄**。
 *   GAMES  —— 专有名词（游戏名/作品名）：这是 ⑩ 真正要的"题材"。
 *   TOPICS —— 泛话题词（模组/附魔/攻略…）：只在整条记忆里**没有**专有名词时才用。
 * 为什么分档：实测（2026-10-29）不分档时一句「博德之门3 那个 Boss 打不动」
 * 会同时产出「博德之门」「Boss」「打不动」三个题材 —— 后两个不是题材，是噪声。
 */
const GAMES: readonly string[] = [
  '原神', '饥荒', 'DST', '博德之门', '杀戮尖塔', '星露谷', '塞尔达', '泰拉瑞亚',
  '我的世界', 'Minecraft', '镜华', '法环', '艾尔登', '影之刃',
];

const TOPICS: readonly string[] = [
  '模组', '附魔', 'Boss', 'boss', 'BOSS', '打不动', '弱点', '攻略', '掉落',
  '开黑', '副本', '深渊', '刷图', '打本', '抽卡', '番剧', '追番', '看片', '看剧',
];

/** 兼容旧名字（有的地方按游戏词表找）。 */
export const TOPIC_WORDS: readonly string[] = [...GAMES, ...TOPICS];

/**
 * 从一条记忆里找出它谈的是哪个题材。
 * 规则：**有游戏名就只认游戏名**（不管同一句里还有几个泛话题词）；只有泛话题词时才用泛话题词。
 */
export function topicsOf(text: string): string[] {
  const s = String(text || '');
  const games = GAMES.filter((w) => s.includes(w));
  if (games.length) return games;
  return TOPICS.filter((w) => s.includes(w));
}

/**
 * 从记忆里抽题材笔记。
 * @param limit 最多几条（默认 8）；按「最近 + 命中多」排
 */
export function harvestGameNotes(input: { entries: Entry[]; now: number; limit?: number; maxAgeDays?: number }): GameNote[] {
  const { entries, now } = input;
  const limit = Math.max(1, input.limit ?? 8);
  const maxAge = (input.maxAgeDays ?? 30) * 24 * 3600 * 1000;
  const acc = new Map<string, { hits: number; last: number; items: Array<{ id: string; text: string; at: number; speaker: string }> }>();

  for (const e of entries) {
    if (e.invalid || e.hidden) continue;
    const t = Date.parse(e.t) || 0;
    if (!t || now - t > maxAge) continue;
    const words = topicsOf(e.text);
    if (!words.length) continue;
    for (const w of words) {
      const rec = acc.get(w) || { hits: 0, last: 0, items: [] };
      rec.hits++;
      rec.last = Math.max(rec.last, t);
      rec.items.push({ id: String(e.id), text: String(e.text), at: t, speaker: String(e.src?.speaker || '') });
      acc.set(w, rec);
    }
  }

  const notes: GameNote[] = [];
  for (const [key, rec] of acc) {
    // 新近度权重：越近越靠前（7 天内给满，30 天衰减到 0）
    const ageDays = (now - rec.last) / (24 * 3600 * 1000);
    const fresh = Math.max(0, 1 - ageDays / 30);
    const score = rec.hits * (0.5 + fresh);
    const pick = [...rec.items].sort((a, b) => b.at - a.at)[0];
    const when = new Date(rec.last).toISOString().slice(0, 16).replace('T', ' ');
    notes.push({
      kind: 'game', // play.ts 的 gameNotesOf() 只收这一类
      key,
      meaning: String(pick.text).slice(0, 60),
      usage: `${when}${pick.speaker ? ' · ' + pick.speaker : ''} 提过（共 ${rec.hits} 条）`,
      hits: rec.hits,
      lastAt: new Date(rec.last).toISOString(),
      evidence: rec.items
        .sort((a, b) => b.at - a.at)
        .slice(0, 3)
        .map((x) => ({ id: x.id, text: String(x.text).slice(0, 80) })),
    });
    // 排序用分数，但不落到对象里当"事实"（避免有人拿它当置信度）
    (notes[notes.length - 1] as GameNote & { _score?: number })._score = score;
  }

  notes.sort((a, b) => ((b as GameNote & { _score?: number })._score ?? 0) - ((a as GameNote & { _score?: number })._score ?? 0));
  return notes.slice(0, limit).map((n) => {
    const copy = { ...n } as GameNote & { _score?: number };
    delete copy._score;
    return copy;
  });
}

/** ⑩ 需要的最小接口：能不能给一个题材。给不出就 null（→ 不玩）。 */
export function pickTopicNote(notes: GameNote[], excludeKeys: readonly string[] = []): GameNote | null {
  const ex = new Set(excludeKeys);
  for (const n of notes) {
    if (!ex.has(n.key)) return n;
  }
  return null;
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const now = Date.parse('2026-10-29T12:00:00+08:00');
  const mk = (id: string, text: string, t: string, speaker = '甲'): Entry =>
    ({ id, text, t, region: 'chat', tags: [], level: 'normal', weight: 1, valence: 0, hits: 0, lastHitAt: '', src: { file: 'x', line: 1, speaker, chat: 'group:1' } }) as Entry;

  checks.push({ name: '没题材词 → 空', pass: harvestGameNotes({ entries: [mk('a', '今天天气不错', '2026-10-29T10:00:00+08:00')], now }).length === 0 });
  const notes = harvestGameNotes({
    entries: [
      mk('a', '博德之门3 那个 Boss 打不动', '2026-10-29T10:00:00+08:00', '主人'),
      mk('b', '博德之门3 的附魔要叠', '2026-10-28T10:00:00+08:00'),
      mk('c', '饥荒模组又崩了', '2026-10-27T10:00:00+08:00'),
    ],
    now,
  });
  checks.push({ name: '同一句里游戏名优先（不产出泛话题噪声）', pass: notes.length === 2 && notes.every((n) => n.key === '博德之门' || n.key === '饥荒'), detail: notes.map((n) => n.key).join(',') });
  checks.push({ name: '按命中+新近排序', pass: notes[0]?.hits === 2, detail: notes[0]?.key + '/' + notes[0]?.hits });
  checks.push({ name: '每条都有出处', pass: notes.every((n) => n.evidence.length > 0 && n.evidence[0].id) });
  checks.push({ name: '出处的原文能在库里对上', pass: notes[0].evidence.some((ev) => ev.id === 'b' || ev.id === 'a') });
  checks.push({ name: '30 天外不抽', pass: harvestGameNotes({ entries: [mk('d', '原神抽卡', '2026-08-01T10:00:00+08:00')], now }).length === 0 });
  checks.push({ name: 'pickTopicNote 排除已用', pass: pickTopicNote(notes, [notes[0].key])?.key !== notes[0].key });
  checks.push({ name: '没笔记时给 null', pass: pickTopicNote([], []) === null });
  return { ok: checks.every((c) => c.pass), checks };
}