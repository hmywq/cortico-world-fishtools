/**
 * status.ts —— 鱼脑的**健康灯**（2026-10-29 小助手6号）
 *
 * 为什么做：主人看着面板说「鱼脑十个模块，面板上只有 2 盏灯」，而旁边的「人味」有 7 盏。
 * 十模块干了半天活，面板上一点都看不出来 —— 内测时"看不看得见"就是能不能推进的前提。
 *
 * 铁律：**缺数据就说缺数据**（offline/warn + hint 写清原因），绝不允许"假装 online"。
 * 这一条比好看重要：假装绿 = 出事时没人知道。
 *
 * 纯函数、零依赖。
 */

/**
 * 灯的状态。
 * 2026-10-29 加 `error`：区分「单纯没数据（offline，正常）」和「配错了/坏了（error，要用户动手）」。
 * 没有 error 这一档时，路径配错和"刚装还没数据"在面板上长得一模一样，用户没法自查。
 */
export type LampState = 'online' | 'offline' | 'warn' | 'error';
export type Lamp = { label: string; state: LampState; hint?: string };

export type LampsInput = {
  now: number;
  /** 鱼脑自己的记忆（`memoryEntries()` 的结果，含命题/媒体条目） */
  entries: Array<{ t?: string; invalid?: boolean; hidden?: boolean }>;
  /** `.maintain-state.json` 的内容；没有就传 undefined */
  maintain?: {
    lastConsolidateAt?: string;
    lastStats?: { tookMs?: number; merged?: number; promoted?: number; selfReviewed?: number; sunk?: number } | null;
    lastEdgesAdded?: number;
    capacity?: { level: string; valid: number; total: number; softLimit: number; hardLimit: number; warned?: boolean } | null;
  } | null;
  /** 自算状态摘要；没有就 null（表示状态源没跑起来） */
  selfState?: { energy: number; valence: number; affinityCount: number; ownerGapMin: number } | null;
  /** 召回计数；没有就 null */
  recall?: { lastAt?: string; injected?: number; empty?: number } | null;
  /** 累计打码条数（脱敏命中）；没有就 null */
  scrubCount?: number | null;
  /** 视频源：on=接到 browser.video.scene；off=世界在但没数据；missing=没有 browser 世界 */
  videoSource?: 'on' | 'off' | 'missing';
  /** 视觉记忆条数（看过的表情包/图片，2026-10-29 新增） */
  visualCount?: number | null;
  /** 铁律 / 候选规矩条数 */
  rules?: { iron: number; pending: number } | null;
  /**
   * 路径体检（2026-10-29 加，修「装了是空的」）：
   * 记忆目录是不是降级了 —— 降级时面板要**直接说清原因**，不能只显示"一条记忆都没有"。
   */
  pathDiag?: { ok: boolean; problems: string[]; memoryDir?: string } | null;
};

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function ago(now: number, iso?: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return now - t;
}

function humanAgo(ms: number | null): string {
  if (ms === null) return '没有记录';
  if (ms < MIN) return '刚刚';
  if (ms < HOUR) return `${Math.round(ms / MIN)} 分钟前`;
  if (ms < DAY) return `${(ms / HOUR).toFixed(1)} 小时前`;
  return `${(ms / DAY).toFixed(1)} 天前`;
}

/** 把一批输入折成 8 盏灯。顺序固定，面板上位置才稳定。 */
export function computeLamps(input: LampsInput): Lamp[] {
  const { now } = input;
  const lamps: Lamp[] = [];
  const valid = input.entries.filter((e) => !e.invalid && !e.hidden);

  // ① 记忆库
  {
    const today = new Date(now).toISOString().slice(0, 10);
    const added = valid.filter((e) => String(e.t || '').slice(0, 10) === today).length;
    const pd = input.pathDiag;
    if (pd && !pd.ok) {
      // 路径降级优先报警（2026-10-29）：这是"装了是空的"的真正原因，必须排在最前面说
      lamps.push({
        label: '记忆库',
        state: 'error',
        hint:
          `路径不对，所以一条记忆都读不到：${(pd.problems || []).join(' ｜ ') || '记忆目录不是 Coo 的数据目录'}` +
          (pd.memoryDir ? `（现在指向 ${pd.memoryDir}）` : '') +
          ' —— 解决：设置里把「记忆目录」指到 <Coo>/data/home/companion/workspace/memory',
      });
    } else if (!input.entries.length) {
      lamps.push({
        label: '记忆库',
        state: 'offline',
        hint:
          '一条记忆都没有：entries.jsonl 没读到或还没摄入。' +
          '如果你是刚装——这是正常的，她会从最近的聊天里每 5 分钟提炼一次，聊几句有内容的话再等 5 分钟。' +
          '如果装了一两天还是空，才算故障。',
      });
    } else {
      lamps.push({ label: '记忆库', state: valid.length ? 'online' : 'warn', hint: `今天能用 ${valid.length} 条，另有 ${input.entries.length - valid.length} 条在归档 · 今日 +${added}${input.visualCount ? ` · 视觉记忆 ${input.visualCount} 条` : ''}` });
    }
  }

  // ② 召回
  {
    const r = input.recall;
    if (!r || (r.injected === undefined && r.empty === undefined)) {
      lamps.push({ label: '召回', state: 'offline', hint: '本次开机还没跑过召回（刚重启，等第一条消息进来就会动）' });
    } else {
      const total = (r.injected ?? 0) + (r.empty ?? 0);
      const age = ago(now, r.lastAt);
      const emptyRate = total > 0 ? (r.empty ?? 0) / total : 0;
      const state: LampState = emptyRate > 0.6 ? 'warn' : 'online';
      lamps.push({
        label: '召回',
        state,
        hint: `${total} 次 · 注入 ${r.injected ?? 0} / 空手 ${r.empty ?? 0}${total ? `（${(emptyRate * 100).toFixed(0)}% 空手）` : ''} · 最近 ${humanAgo(age)}`,
      });
    }
  }

  // ③ 巩固（⑦）
  {
    const m = input.maintain;
    const age = ago(now, m?.lastConsolidateAt);
    if (age === null) {
      lamps.push({ label: '巩固', state: 'warn', hint: '从来没跑过：consolidate 的定时入口没触发过' });
    } else {
      const st = m?.lastStats;
      const detail = st
        ? (() => {
            const merged = st.merged ?? 0;
            const promoted = st.promoted ?? 0;
            const sunk = st.sunk ?? 0;
            const selfReviewed = st.selfReviewed ?? 0;
            const moved = promoted === 0 && sunk === 0 ? '没分高下' : `升档 ${promoted} / 降档 ${sunk}`;
            return `昨夜整理 ${merged} 条，${moved}，自审 ${selfReviewed} 条`;
          })()
        : '上次跑过但没记明细';
      const state: LampState = age > 2 * DAY ? 'warn' : 'online';
      lamps.push({ label: '巩固', state, hint: `上次 ${humanAgo(age)} · ${detail}` });
    }
  }

  // ④ 容量（③）
  {
    const cap = input.maintain?.capacity;
    if (!cap) {
      lamps.push({ label: '容量', state: 'offline', hint: '没有容量记录：摄入路径还没跑过容量闸' });
    } else {
      const pct = cap.softLimit > 0 ? cap.valid / cap.softLimit : 0;
      const state: LampState = cap.level === 'hard' ? 'warn' : cap.level === 'soft' || pct > 0.8 ? 'warn' : 'online';
      lamps.push({ label: '容量', state, hint: `有效 ${cap.valid} / 软上限 ${cap.softLimit} / 硬上限 ${cap.hardLimit}（${(pct * 100).toFixed(0)}%）` });
    }
  }

  // ⑤ 状态源（⑥ 的自算层）
  {
    const s = input.selfState;
    if (!s) {
      lamps.push({ label: '状态源', state: 'offline', hint: '自算状态没跑：⑥ 现在没有数据来源（以前靠人味，已断开）' });
    } else {
      const gap = Number.isFinite(s.ownerGapMin) ? `${Math.round(s.ownerGapMin)} 分钟前` : '没有记录';
      lamps.push({
        label: '状态源',
        state: 'online',
        hint: `自算 · 精力 ${(s.energy * 100).toFixed(0)}% · 情绪 ${(s.valence * 100).toFixed(0)}% · 交情 ${s.affinityCount} 人 · 主人 ${gap}`,
      });
    }
  }

  // ⑥ 脱敏（④）
  {
    if (input.scrubCount === null || input.scrubCount === undefined) {
      lamps.push({ label: '脱敏', state: 'offline', hint: '没有脱敏计数：本次开机还没摄入过新命题' });
    } else {
      lamps.push({ label: '脱敏', state: 'online', hint: `本次开机已打码 ${input.scrubCount} 条（手机号/身份证/银行卡/密码/token）` });
    }
  }

  // ⑦ 视频源（⑨）
  {
    const v = input.videoSource ?? 'missing';
    if (v === 'on') lamps.push({ label: '视频源', state: 'online', hint: 'browser.video.scene 有数据' });
    else if (v === 'off') lamps.push({ label: '视频源', state: 'warn', hint: '浏览器世界在，但还没采样到视频' });
    else lamps.push({ label: '视频源', state: 'offline', hint: '没接入来源：⑨ 看过的视频暂时是空的（不报错，只是没有）' });
  }

  // ⑧ 规矩
  {
    const r = input.rules;
    if (!r) {
      lamps.push({ label: '规矩', state: 'offline', hint: '规矩文件没读到' });
    } else {
      lamps.push({
        label: '规矩',
        state: r.iron > 0 ? 'online' : 'warn',
        hint: `铁律 ${r.iron} 条 · 待定候选 ${r.pending} 条`,
      });
    }
  }

  // 兜底：上面若出现非法 state（不该发生），统一修正，绝不把未知状态当绿灯
  // 最后一道白名单：只允许这四个状态（2026-10-29 加 error —— 原来只认 three 个，
  // 于是 `error` 被强制降级成 `warn`，"路径配错"和"刚装没数据"在面板上分不开）
  return lamps.map((l) =>
    l.state === 'online' || l.state === 'offline' || l.state === 'warn' || l.state === 'error'
      ? l
      : { ...l, state: 'warn' as LampState }
  );
}

/**
 * 面板版：把 8 盏按主题压成 **5 盏**。
 *
 * 为什么必须压：2026-10-29 上线实测 —— `computeLamps()` 返回 8 盏，面板上只出现 5 盏
 * （连原有的点歌/表情包一共 7 盏），多出来的被截掉了。不管上限是在 Coo 的 manifest 还是别处，
 * **7 盏总数是现实约束**，所以这里主动合并，保证信息一条不丢、顺序还稳定。
 *
 * 合并策略（固定）：
 *   记忆库 ← 记忆库 + 脱敏
 *   召回   ← 召回（原样）
 *   巩固   ← 巩固 + 容量
 *   状态源 ← 状态源（原样，⑥ 的自算层）
 *   数据源 ← 视频源 + 规矩
 */
export function computePanelLamps(input: LampsInput): Lamp[] {
  const all = computeLamps(input);
  const by = (label: string) => all.find((l) => l.label === label);
  /**
   * 合并后的状态优先级：**error > warn > online > offline**。
   * ⚠️ 2026-10-29 修：原来只认 warn/online，`error` 被当成 offline 吞掉了 ——
   * 于是「记忆目录路径不对」这种硬故障，在面板上只显示成灰灯 + 一句"一条记忆都没有"，
   * 用户根本看不出真正原因。现在 error 必须顶到最前面。
   */
  const worst = (list: Lamp[]): LampState =>
    list.some((l) => l.state === 'error')
      ? 'error'
      : list.some((l) => l.state === 'warn')
        ? 'warn'
        : list.some((l) => l.state === 'online')
          ? 'online'
          : 'offline';
  const join = (list: Lamp[]) => list.map((l) => `${l.label}：${l.hint ?? ''}`).join(' ｜ ');

  const groups: Array<{ label: string; parts: string[] }> = [
    { label: '记忆库', parts: ['记忆库', '脱敏'] },
    { label: '召回', parts: ['召回'] },
    { label: '巩固', parts: ['巩固', '容量'] },
    { label: '状态源', parts: ['状态源'] },
    { label: '数据源', parts: ['视频源', '规矩'] },
  ];

  return groups.map((g) => {
    const list = g.parts.map(by).filter((x): x is Lamp => !!x);
    return { label: g.label, state: worst(list), hint: join(list) };
  });
}

/** 自检：没有数据时必须全是 offline/warn 且 hint 非空 —— 这是"不假装 online"的守门测试。 */
export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const empty = computeLamps({ now: Date.parse('2026-10-29T12:00:00+08:00'), entries: [] });
  checks.push({ name: '空输入 8 盏灯', pass: empty.length === 8, detail: `${empty.length}` });
  checks.push({ name: '空输入无 online', pass: empty.every((l) => l.state !== 'online'), detail: empty.map((l) => l.state).join(',') });
  checks.push({ name: '空输入 hint 都非空', pass: empty.every((l) => !!l.hint) });

  // 面板版：必须压成 5 盏，且信息不丢（每盏 hint 里能看出它合并了谁）
  const panelEmpty = computePanelLamps({ now: Date.parse('2026-10-29T12:00:00+08:00'), entries: [] });
  checks.push({ name: '面板版 5 盏', pass: panelEmpty.length === 5, detail: panelEmpty.map((l) => l.label).join(',') });
  checks.push({ name: '面板版顺序固定', pass: panelEmpty.map((l) => l.label).join(',') === '记忆库,召回,巩固,状态源,数据源' });
  checks.push({ name: '面板版无 online（空数据）', pass: panelEmpty.every((l) => l.state !== 'online') });
  checks.push({ name: '面板版 hint 里保留了被合并项', pass: (panelEmpty[0].hint ?? '').includes('脱敏') && (panelEmpty[2].hint ?? '').includes('容量') && (panelEmpty[4].hint ?? '').includes('规矩') });

  const rich = computeLamps({
    now: Date.parse('2026-10-29T12:00:00+08:00'),
    entries: [{ t: '2026-10-29T11:00:00+08:00' }, { t: '2026-10-29T10:00:00+08:00', invalid: true }],
    maintain: {
      lastConsolidateAt: '2026-10-29T03:21:33+08:00',
      lastStats: { tookMs: 582, merged: 0, promoted: 0, selfReviewed: 3, sunk: 0 },
      capacity: { level: 'ok', valid: 1456, total: 1734, softLimit: 8000, hardLimit: 12000 },
    },
    selfState: { energy: 0.62, valence: 0.5, affinityCount: 9, ownerGapMin: 30 },
    recall: { lastAt: '2026-10-29T11:55:00+08:00', injected: 141, empty: 162 },
    scrubCount: 9,
    videoSource: 'on',
    rules: { iron: 6, pending: 3 },
  });
  checks.push({ name: '有数据时记忆库 online', pass: rich[0].state === 'online', detail: rich[0].hint });
  checks.push({ name: '召回空手 53% → online（未越线）', pass: rich[1].state === 'online' });
  checks.push({ name: '巩固/容量/状态源 三盏 online', pass: rich[2].state === 'online' && rich[3].state === 'online' && rich[4].state === 'online' });
  checks.push({ name: '灯数与顺序固定', pass: rich.length === 8 && rich[0].label === '记忆库' && rich[7].label === '规矩' });

  const bad = computeLamps({ now: 0, entries: [{}, {}] });
  checks.push({ name: '没有日期字段也不抛', pass: bad.length === 8 });

  return { ok: checks.every((c) => c.pass), checks };
}