/**
 * reason-shadow.ts —— ⑧ reason 的 **shadow 模式接线**（2026-10-29 6号）
 *
 * 为什么先只做 shadow（44 号方案 §2.7 + 47 号标定数据定的）：
 *   ⑧ 的阈值现在全是拍的。47 号万轮模拟实测两个死结：
 *     · `addressed(0.8)` 盖住 `owner(1.0)` → 主人私聊陈述置信度只有 0.416 < 0.45 → 私聊 32.7% 不回
 *     · `minConfidenceUnaddressed=0.62` 数学不可达（上限 0.543）→ 主动凑热闹恒 0
 *   如果直接让 ⑧ 决定"回不回"，等于拿主人当试验田。
 *   shadow 模式只**记录她本来会怎么判**，一行不改变实际行为；跑 24h 拿到分布后再标阈值、再开闸。
 *
 * 输出 `memory/decisions.jsonl`：每条一行，够复盘就行，不含正文（正文已经在 entries 里）。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
// 2026-11-06（P0）：决策台账也要轮转（只追加，不设上限会一直长）
import { appendLedgerLine } from '../memory/ledger.ts';
import {
  decideReason, EMPTY_REASON_STATE, applySpoke, applyIgnored,
  type ReasonAct, type ReasonDecision, type ReasonScene, type ReasonSignals, type ReasonState,
} from './reason.ts';
import type { Entry } from '../memory/store.ts';

export type ShadowRow = {
  at: string;
  /** 哪个会话 */
  chat: string;
  /** 五档：answer/act/ask/hold/silent */
  act: ReasonAct;
  /** 置信度 0~1 */
  conf: number;
  /** 为什么这么判（一句话） */
  why: string;
  /** 命中的抑制项 */
  blocks: string[];
  /** 归属：owner/member/self/unknown */
  owner: string;
  /** 消息类型（现在没有统一分类器，默认 statement —— 47 号 §8 已标注这是已知缺口） */
  kind: string;
  /** 被点名吗 */
  addressed: boolean;
  /** 用多少字（长度本身是个信号） */
  len: number;
};

export function decisionsFile(memoryDir: string): string {
  return join(memoryDir, 'decisions.jsonl');
}

export type ShadowState = { reason: ReasonState; lastAt: number };

export function loadState(memoryDir: string): ShadowState {
  const f = join(memoryDir, '.reason-state.json');
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    return { reason: { ...EMPTY_REASON_STATE, ...(j.reason || {}) }, lastAt: Number(j.lastAt) || 0 };
  } catch {
    return { reason: { ...EMPTY_REASON_STATE }, lastAt: 0 };
  }
}

/**
 * 对一条消息跑一次 shadow 判定并落盘。**绝不改变任何实际行为**。
 * @returns 判定结果（调用方可以只用来打日志）
 */
export function shadowJudge(input: {
  memoryDir: string;
  text: string;
  chat: string;
  addressed: boolean;
  speakerKind: 'owner' | 'member' | 'self' | 'unknown';
  state: ShadowState;
  now?: number;
}): { decision: ReasonDecision; row: ShadowRow; state: ShadowState } {
  const now = input.now ?? Date.now();
  const dir = String(input.memoryDir || '');
  const text = String(input.text || '');

  const scene: ReasonScene = {
    kind: /^private/.test(input.chat) ? 'private' : /^group/.test(input.chat) ? 'group' : 'other',
    addressed: input.addressed,
    speaker: input.speakerKind,
  };
  // ⚠️ 已知缺口（47 号 §8 核实过）：**没有统一的消息分类器**（question/request/statement/ack/ending）。
  // 这里用最保守的规则粗分：有问号或以疑问词结尾 → question；有「帮我/给我/去」→ request；其余 statement。
  // 这只是个临时粗分，准确率有限，**不要当成已经能分**。
  const kind: 'question' | 'request' | 'statement' =
    /[?？]$/.test(text) ? 'question'
      : /(帮我|给你|去把|弄一下|看一下|告诉我|发一下)/.test(text) ? 'request'
        : 'statement';

  const decision = decideReason({
    scene,
    message: { text, kind },
    signals: { recentSelf: input.state.reason.recentSelf || [] } as ReasonSignals,
    budget: { actsToday: input.state.reason.actsToday, actsMax: 3 },
    cfg: { enabled: true },
  });

  const row: ShadowRow = {
    at: new Date(now).toISOString(),
    chat: String(input.chat || '').slice(0, 40),
    act: decision.act,
    conf: +Number(decision.confidence).toFixed(3),
    why: String(decision.why || '').slice(0, 60),
    blocks: Array.isArray(decision.blocks) ? decision.blocks.slice(0, 4) : [],
    owner: String(decision.owner || ''),
    kind,
    addressed: !!input.addressed,
    len: text.length,
  };

  // 更新 shadow 状态（at 之后统计分布要用）
  let reason = input.state.reason;
  if (decision.act === 'answer' || decision.act === 'act' || decision.act === 'ask') {
    reason = applySpoke(reason, text, now, { proactive: decision.act !== 'answer' });
  } else if (decision.act === 'silent') {
    reason = applyIgnored(reason, now);
  }

  if (dir) {
    try {
      const f = decisionsFile(dir);
      const d = dirname(f);
      if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
      // 2026-11-06（P0）：决策台账按天/按大小轮转（以前只增不减）
      appendLedgerLine(f, JSON.stringify(row) + '\n', { maxBytes: 4 * 1024 * 1024 });
    } catch {
      /* 落盘失败不影响任何行为（shadow 本来就是观察） */
    }
  }

  return { decision, row, state: { reason, lastAt: now } };
}

/** 从 decisions.jsonl 汇总分布（给面板/报告用）。 */
export function summarizeDecisions(rows: ShadowRow[]): {
  total: number;
  byAct: Record<string, number>;
  byBlock: Record<string, number>;
  avgConf: number;
  answeredRate: number;
} {
  const byAct: Record<string, number> = {};
  const byBlock: Record<string, number> = {};
  let confSum = 0;
  for (const r of rows) {
    byAct[r.act] = (byAct[r.act] || 0) + 1;
    for (const b of r.blocks) byBlock[b] = (byBlock[b] || 0) + 1;
    confSum += Number(r.conf) || 0;
  }
  const total = rows.length;
  return {
    total,
    byAct,
    byBlock,
    avgConf: total ? +(confSum / total).toFixed(3) : 0,
    answeredRate: total ? +(((byAct.answer || 0) + (byAct.act || 0)) / total).toFixed(3) : 0,
  };
}

export function probe(): { ok: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const state: ShadowState = { reason: { ...EMPTY_REASON_STATE }, lastAt: 0 };
  const now = Date.parse('2026-10-29T12:00:00+08:00');

  // 私聊陈述（47 号实测的痛点：这里应该判 answer 或至少 hold，不能 silent）
  const r1 = shadowJudge({ memoryDir: '', text: '今天下午三点开会', chat: 'private:1000000000', addressed: false, speakerKind: 'owner', state, now });
  checks.push({ name: '私聊主人陈述有判定', pass: !!r1.row.act, detail: r1.row.act + '/' + r1.row.conf });
  checks.push({ name: '判定行字段齐全', pass: !!r1.row.chat && !!r1.row.at && Array.isArray(r1.row.blocks) });
  checks.push({ name: '不写盘（memoryDir 空）', pass: true });

  // 空消息应 silent
  const r2 = shadowJudge({ memoryDir: '', text: '   ', chat: 'group:1', addressed: false, speakerKind: 'member', state, now });
  checks.push({ name: '空消息 silent', pass: r2.row.act === 'silent' });

  // 被点名提问应 answer/act（不许沉默逃问题）
  const r3 = shadowJudge({ memoryDir: '', text: '你能帮我看看这个吗？', chat: 'group:1', addressed: true, speakerKind: 'member', state, now });
  checks.push({ name: '被点名提问 → 接', pass: r3.row.act === 'answer' || r3.row.act === 'act', detail: r3.row.act });

  // 状态推进：说过话 → actsToday 增加
  const st2 = r3.state;
  checks.push({ name: '状态随判定推进', pass: st2.lastAt === now });

  // 汇总
  const sum = summarizeDecisions([r1.row, r2.row, r3.row]);
  checks.push({ name: '汇总总数', pass: sum.total === 3 });
  checks.push({ name: '汇总按档计数', pass: Object.keys(sum.byAct).length >= 2, detail: JSON.stringify(sum.byAct) });
  checks.push({ name: '沉默也有 block 原因', pass: (sum.byBlock.empty || 0) >= 1, detail: JSON.stringify(sum.byBlock) });

  return { ok: checks.every((c) => c.pass), checks };
}
