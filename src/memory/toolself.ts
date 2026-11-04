/**
 * toolself.ts —— 「工具自知」（2026-10-31，鱼脑 2.0 框架图 带一·第⑤格）
 *
 * 图上的定义：「我的工具清单 · 替代品」—— 她要**知道自己有哪些能力、哪个能用、
 * 哪个坏了、坏了换什么**，而不是每次要用了才发现"哦这个没配"。
 *
 * 设计（只读、零模型、能真判断）：
 *   每项能力 = { name, status: ready | degraded | offline | unknown, why, fallback }
 *   - ready    能直接用
 *   - degraded 能用但缺一块（如点歌没 ffmpeg）
 *   - offline  没配/没装（如向量没 Ollama）
 *   - unknown  我们这侧看不到（如 QQ 连接状态在别的 world）
 *   - fallback 坏了换什么（这是"替代品"那一半，最重要）
 *
 * 硬规矩：判断不了的标 unknown，**不许假装 online**（沿用面板灯的原则）。
 */

export type CapStatus = 'ready' | 'degraded' | 'offline' | 'unknown';

export type Capability = {
  /** 能力名（她的话） */
  name: string;
  /** 对应哪件工具 */
  tools: string[];
  status: CapStatus;
  /** 一句话现状（为什么是这个状态） */
  why: string;
  /** 坏了换什么（替代品；没有就写"没有替代，只能不用"） */
  fallback: string;
  /** 属于图上哪一格 */
  band: '眼睛' | '嘴巴' | '手' | '身体' | '工具自知' | '记忆' | '感受';
};

export type CapabilityInput = {
  /** 向量检索已下线（2026-11-04 清理），此字段恒为 false */
  vector: boolean;
  vectorReason?: string;
  /** 表情包库有没有 */
  sticker: boolean;
  /** 识海数据在不在 */
  shihai: boolean;
  /** 记忆库有没有条目 */
  memory: boolean;
};

/**
 * 盘点她现在的全部能力。每个状态都必须来自真实检查，不编。
 */
export function inventoryCapabilities(input: CapabilityInput): Capability[] {
  const out: Capability[] = [];
  const push = (c: Capability) => out.push(c);

  // ── 嘴巴 ──────────────────────────────────────────────
  push({
    name: '说话（QQ 发消息）',
    tools: ['qq_send'],
    status: 'ready',
    why: 'qq_send 走 qqbot World 的 OneBot 通道（配置在那边）',
    fallback: '发不出去先看 qqbot World 的协议端配置',
    band: '嘴巴',
  });

  // ── 手 ──────────────────────────────────────────────
  push({
    name: '发表情包',
    tools: ['fish_sticker', 'fish_sticker_view'],
    status: input.sticker ? 'ready' : 'degraded',
    why: input.sticker ? '表情库有内容' : '表情库是空的 —— 只能说话配不了图',
    fallback: '库空了就不配图，纯文字',
    band: '手',
  });

  // ── 记忆 ─────────────────────────────────────────────
  push({
    name: '查记忆（原话+出处）',
    tools: ['fish_memory', 'fish_note'],
    status: input.memory ? 'ready' : 'offline',
    why: input.memory ? '记忆库有条目' : '记忆库是空的',
    fallback: '没有记忆就说"我不记得"，别编',
    band: '记忆',
  });

  // ── 感受 ─────────────────────────────────────────────
  push({
    name: '记感受（识海）',
    tools: ['fish_note', 'fish_shihai'],
    status: input.shihai ? 'ready' : 'offline',
    why: input.shihai ? '识海在，能记感受' : '识海没装/没数据 —— 只有账本，没有"我"',
    fallback: '识海没有就只记事实，感受记不了',
    band: '感受',
  });

  // ── 工具自知（语义兜底）──────────────────────────────
  push({
    name: '语义兜底（向量）',
    tools: ['fish_memory'],
    status: input.vector ? 'ready' : 'degraded',
    why: input.vector ? '本地向量可用' : `向量检索已下线（2026-11-04 清理）—— 只走字面匹配`,
    fallback: '向量没了自动退回字面（BM25），不会哑',
    band: '工具自知',
  });

  // ── 说前核对 ─────────────────────────────────────────
  push({
    name: '说前核对',
    tools: ['fish_check'],
    status: 'ready',
    why: '纯本地，不需要外部依赖',
    fallback: '没有替代，这个必须用（开口前先查）',
    band: '嘴巴',
  });

  return out;
}

/** 渲染成她能读的一段（前缀用，≤400 字） */
export function renderCapabilities(caps: Capability[]): string {
  if (!caps.length) return '';
  const NL = String.fromCharCode(10);
  const icon = { ready: '✅', degraded: '⚠️', offline: '❌', unknown: '❓' } as const;
  const lines = ['**我现在能做的**：'];
  for (const c of caps) {
    if (c.status === 'unknown') continue; // 不知道的别列，避免误导
    const fb = c.status === 'ready' ? '' : `（坏了就：${c.fallback}）`;
    lines.push(`${icon[c.status]} ${c.name}${c.status === 'ready' ? '' : ` — ${c.why}`}${fb}`);
  }
  return lines.join(NL);
}

/** 给面板/工具用的紧凑表（一行一项，不带图标） */
export function renderCapabilitiesShort(caps: Capability[]): string {
  if (!caps.length) return '没有可用的能力清单。';
  const NL = String.fromCharCode(10);
  return caps
    .filter((c) => c.status !== 'unknown')
    .map((c) => {
      const st = c.status === 'ready' ? '可用' : c.status === 'degraded' ? '缺块' : '没配';
      return `  ${c.name}｜${st}｜${c.status === 'ready' ? c.why : `${c.why} → ${c.fallback}`}`;
    })
    .join(NL);
}
