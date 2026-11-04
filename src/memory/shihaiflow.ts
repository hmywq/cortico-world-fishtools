/**
 * shihaiflow.ts —— 识海「心流」算法的鱼脑移植（2026-10-31）
 *
 * 语义（对齐识海 recall.ts 的 flow() 与 world.ts 的 flowPayload()）：
 *   心流：一个念头牵出下一个 —— 从一个点出发，顺着连线一步步走，最多 N 步（默认 4）。
 *   每步取「最强的那条还没走过的连线」，链强度按连线 weight 连乘衰减；
 *   低于阈值（FLOW_MIN_STRENGTH）就自然停。
 *   停因三种：dead-end（没有下一条连线）/ faded（强度低于阈值）/ steps（走满步数）。
 *
 * 和识海原版的两处差异（有意为之，不是漏搬）：
 *   1. 原版 recall.ts 用 minStrength=0.15，且候选连线另有 weight>=0.2 的门槛；
 *      鱼脑这边按主人定的规格用单阈值 0.3，不设候选门槛 —— 每步就是「weight 最高且没走过」。
 *   2. 原版 flow() 默认跳过 basis==='emotion' 的连线；鱼脑这边不跳
 *      （emotion 的权重 0.35 本来就低，几乎成不了最强的那条）。
 *
 * 只读、纯函数：不 import 识海包，不写库，不动注意力。
 * 结果不是事实，是「顺着想」的联想 —— renderFlow 结尾会写清这一点。
 */

import type { ShihaiPoint } from './shihai.ts';
import { LINK_BASIS_LABEL } from './shihaitypes.ts';

/** 心流链强度阈值：低于它自然停（faded）。对齐识海原版 recall.ts 的 minStrength=0.15。 */
export const FLOW_MIN_STRENGTH = 0.15;

/** 默认最多走几步。 */
export const FLOW_DEFAULT_STEPS = 4;

export type FlowStopReason = 'dead-end' | 'faded' | 'steps';

export interface FlowResult {
  /** 从起点起、按走到的顺序排的点（含起点）。 */
  chain: ShihaiPoint[];
  stopped: FlowStopReason;
  /** 走到最后那个点时的链强度（沿路 weight 的连乘积）。 */
  strength: number;
}

export interface FlowError {
  error: string;
}

export type FlowOutcome = FlowResult | FlowError;

/** 一条连线的安全权重（缺省按 1）。 */
function weightOf(l: { weight?: number }): number {
  const w = Number(l?.weight);
  return Number.isFinite(w) && w >= 0 ? w : 1;
}

/** 建索引：id → 点、handle → 点（删掉的点不参与）。 */
function buildIndex(points: ShihaiPoint[]): {
  byId: Map<string, ShihaiPoint>;
  byHandle: Map<string, ShihaiPoint>;
} {
  const byId = new Map<string, ShihaiPoint>();
  const byHandle = new Map<string, ShihaiPoint>();
  for (const p of points) {
    if (!p || p.deleted) continue;
    if (p.id) byId.set(p.id, p);
    if (p.handle) byHandle.set(p.handle, p);
  }
  return { byId, byHandle };
}

/** 解析一个 ref（#句柄 或 id）：先按 id 找，再按 handle 找。找不到返回 undefined。 */
function resolveRef(
  ref: unknown,
  byId: Map<string, ShihaiPoint>,
  byHandle: Map<string, ShihaiPoint>,
): ShihaiPoint | undefined {
  const raw = String(ref ?? '').trim();
  if (!raw) return undefined;
  const key = raw.startsWith('#') ? raw.slice(1).trim() : raw;
  return byId.get(key) ?? byHandle.get(key) ?? byId.get(raw) ?? byHandle.get(raw);
}

/**
 * 从一个点出发走心流。
 * @param points 全部点（含 links）。
 * @param fromRef 起点：`#句柄` 或 id。
 * @param maxSteps 最多走几步，默认 4；0/负数按 1，非数字按默认。
 */
export function flowFrom(
  points: ShihaiPoint[],
  fromRef: string,
  maxSteps: number = FLOW_DEFAULT_STEPS,
): FlowOutcome {
  const list = points ?? [];
  const { byId, byHandle } = buildIndex(list);
  const start = resolveRef(fromRef, byId, byHandle);
  if (!start) {
    return {
      error: `找不到起点「${String(fromRef ?? '').trim()}」。用 #句柄 或 id 来指；拿不准就先用 loadPoints 看一眼库里有哪些点。`,
    };
  }

  const n = Number(maxSteps);
  const steps = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : FLOW_DEFAULT_STEPS;

  const chain: ShihaiPoint[] = [start];
  const visited = new Set<string>([start.id]);
  let current = start;
  let strength = 1;

  for (let i = 0; i < steps; i += 1) {
    let best: { point: ShihaiPoint; weight: number } | undefined;
    for (const l of current.links ?? []) {
      const target = resolveRef(l?.to, byId, byHandle);
      if (!target || visited.has(target.id)) continue;
      const w = weightOf(l);
      if (!best || w > best.weight) best = { point: target, weight: w };
    }
    // 没有可走的连线了。
    if (!best) return { chain, stopped: 'dead-end', strength };

    const nextStrength = strength * best.weight;
    // 连乘衰减到阈值以下，自然停（这一步不落进去）。
    if (nextStrength < FLOW_MIN_STRENGTH) return { chain, stopped: 'faded', strength };

    strength = nextStrength;
    visited.add(best.point.id);
    chain.push(best.point);
    current = best.point;
  }

  return { chain, stopped: 'steps', strength };
}

export interface RenderFlowOptions {
  /** 「掉到多少以下」这句话里用的阈值；默认 FLOW_MIN_STRENGTH。 */
  minStrength?: number;
}

/** 一条连线的 to 到底指不指向某个点（to 可能是 id 也可能是 handle）。 */
function linkPointsTo(l: { to?: string }, p: ShihaiPoint): boolean {
  const t = String(l?.to ?? '').replace(/^#/, '').trim();
  return !!t && (t === p.id || t === p.handle);
}

/** 连线依据的中文名；不认识就原样返回（空串返回空串）。 */
function basisLabelOf(basis: string): string {
  const b = String(basis ?? '').trim();
  if (!b) return '';
  return (LINK_BASIS_LABEL as Record<string, string>)[b] ?? b;
}

/**
 * 把心流结果渲染成人话。
 * 每一步「#句柄 + gist + 连线类型 + 强度」，结尾一句「心流是联想不是事实」。
 * 传入 error 结果时，直接把它的话还回去。
 */
export function renderFlow(result: FlowOutcome, opts?: RenderFlowOptions): string {
  if ('error' in result) return String(result.error);

  const { chain, stopped, strength } = result;
  const threshold = opts?.minStrength ?? FLOW_MIN_STRENGTH;
  const start = chain[0];

  if (!start) return '心流：没有起点。';

  if (chain.length <= 1) {
    return [
      `心流：从 #${start.handle}「${start.gist || start.text || ''}」出发，没有可走的连线（连线要么没有，要么指向的点不存在或已经走过）。这条念头是孤立的。`,
      '心流是联想，不是事实：真要把念头接起来，先 fish_shihai(action="link") 连一条。',
    ].join('\n');
  }

  // flowFrom 只返回最终强度，这里顺链把每步的到达强度重新乘出来。
  const lines: string[] = [];
  let acc = 1;
  for (let i = 0; i < chain.length; i += 1) {
    const p = chain[i];
    const gist = p.gist || p.text || '';
    if (i === 0) {
      lines.push(`#${p.handle} ${gist}`);
    } else {
      const prev = chain[i - 1];
      let hopWeight = -1;
      let basis = '';
      for (const l of prev.links ?? []) {
        if (!linkPointsTo(l, p)) continue;
        const w = weightOf(l);
        if (w > hopWeight) {
          hopWeight = w;
          basis = String(l?.basis ?? '');
        }
      }
      if (hopWeight < 0) hopWeight = 1; // 防御：链条里不该有断口，真断了就按 1 不乘
      acc *= hopWeight;
      lines.push(`—${basisLabelOf(basis) || '相关'}→ #${p.handle} ${gist}（强度 ${acc.toFixed(2)}）`);
    }
  }

  const tail = stopped === 'faded'
    ? `链强度掉到 ${threshold} 以下，自然停了`
    : stopped === 'dead-end'
      ? '走到没有连线的点，自然停了'
      : `走满 ${chain.length - 1} 步`;

  return [
    `心流（${chain.length} 个念头，链强度 ${strength.toFixed(2)}，${tail}）：`,
    ...lines,
    '',
    '心流是联想，不是事实：链上的东西可以顺着接着说，但不要把「因为连在一起」说成「所以如此」。',
  ].join('\n');
}
