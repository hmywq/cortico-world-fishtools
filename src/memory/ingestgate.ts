/**
 * 入库闸（2026-11-03，P2 第一刀）
 *
 * 背景：生产管道一直是「md 归档 → extractEntries → appendEntries」，
 * **无判定、无挂码、无精炼** —— 什么垃圾都进库。实测后果：
 *   · 14,039 条里被真正召回过的只有 66 条（0.5%）
 *   · 被召回的 66 条质量极差（`夺舍鱼先收走（）`、`你加入了群聊`、`傻鱼。。。`）
 *   · 回想 p50 从 194ms 涨到 952ms，超预算丢弃率 2.3% → 52.6%
 *
 * 这一版只做**本地规则**（零模型成本、零延迟、可解释）：
 *   ① 拦垃圾（工具回执 / 系统噪音 / 极短碎片 / 纯符号 / 批内重复）
 *   ② 挂码（性质·日期·主题·判断·序号），写进 `tags`
 * 为什么先不上模型：判据 v2 在沙盒里 92% 准确，但每条要一次模型调用，
 * 2,192 条/天 ≈ 20 分钟/天。先用本地规则把明显的垃圾挡掉，看实数再决定要不要加模型闸。
 *
 * 重要边界：**只动事实层（entries），不碰识海**。她的感受与想法仍然只能她自己用
 * `fish_note(action="remember")` 手写 —— 自动管道永远不写识海。
 */

import type { Entry } from './store.ts';
import { currentIdentity, isSelfName as _idIsSelfName } from '../identity.ts';

export interface GateStats {
  /** 本批进来的条数 */
  total: number;
  /** 被拦下的条数 */
  dropped: number;
  /** 拦下原因 → 条数 */
  reasons: Record<string, number>;
  /** 挂上码的条数 */
  coded: number;
}

/** 拦下原因的键（看板按这个聚合） */
export const GATE_REASONS = {
  tool: '工具回执',
  noise: '系统噪音',
  short: '极短碎片',
  punct: '纯符号/表情',
  dup: '批内重复',
} as const;

/** 工具回执：她调工具留下的记录，不是"谁说了什么" */
const RE_TOOL = /^(做了|调用|执行|工具)[：:]|^(end_turn|fish_[a-z_]+|qq_[a-z_]+|pet_[a-z_]+|parlor_[a-z_]+|starpost_[a-z_]+|team_[a-z_]+|alarm_[a-z_]+|browser_[a-z_]+|dsh_[a-z_]+)\b/i;

/** 系统噪音：事件通知、铁律提醒的原文、见闻流水（见闻走 experience 层，不该混进 entries） */
const RE_NOISE = /^(system\]|【?见闻|【铁律提醒|【主循环节拍器|【想起来了|【该写识海了|\[归档\]|\[鱼脑)/;

/** 纯符号/表情：去掉标点、空白、emoji 后什么都不剩 */
const RE_PUNCT_ONLY = /^[\s\p{P}\p{S}\p{Emoji_Presentation}]*$/u;

/** 主题受控词表（12 个，2026-11-03 沙盒实验定下来的那套） */
const TOPICS: Array<[string, RegExp]> = [
  ['工具插件', /工具|插件|扩展|world|schema|tool|接口|api|字段|参数/i],
  ['记忆鱼脑', /记忆|鱼脑|识海|回想|检索|向量|入库|归档|遗忘|库/],
  ['技术判断', /判断|设计|架构|根因|方案|取舍|取舍|权衡|原则|应该|不该/],
  ['计划待办', /待办|计划|下一步|要做|得做|明天|回头|排期|清单/],
  ['自我认识', /我自己|我是|我不|我总|我老|我这个人|性格|脾气|习惯/],
  ['主人关系', /主人|你|咱|我们|陪|夸|凶|惹|气/],
  ['语音说话', /语音|说话|气泡|朗读|TTS|ASR|识别|转写|声音/],
  ['QQ群聊', /QQ|群|私聊|消息|发出去|回他|回她/],
  ['桌宠互动', /桌宠|戳|摸|换装|立绘|桌面上|桌宠/],
  ['游戏牌局', /牌|斗地主|茶室|parlor|狼人|大富翁|骰子|局/],
  ['其他成员', /怀民|Magical|小梦鱼|nknk|群友|他们|她们/],
  ['闲聊日常', /吃|睡|熬夜|天气|累|困|开心|难受/],
];

/** 判断（8 个字，取自沙盒实验） */
const MARKS: Array<[string, RegExp]> = [
  ['重', /重要|关键|必须|一定|绝不能|记住|核心|最要紧/],
  ['痛', /难受|烦|气|疼|崩|糟|难受|委屈|不想/],
  ['成', /成了|成功|搞定|修好|通了|跑通|对了|可以了/],
  ['败', /失败|不行|坏了|挂了|错了|白干|没成/],
  ['疑', /是不是|会不会|可能|也许|不确定|猜|怀疑|大概/],
  ['待', /待办|要做|还没|回头|下次|稍后|等/],
  ['暖', /谢谢|喜欢|开心|好受|暖|陪|抱|乖/],
  ['平', /.*/],
];

/** 性质（4 个）：说 / 做 / 见 / 被 */
function natureOf(text: string): string {
  if (/^(被|让人|给我|被人|被戳)/.test(text)) return '被';
  if (/(看见|看到|看了|听见|读到|刷到|瞄到)/.test(text)) return '见';
  if (/(做了|去弄|修了|改了|写了|跑了一遍|试了|弄了)/.test(text)) return '做';
  return '说';
}

function pickTopic(text: string): string {
  for (const [name, re] of TOPICS) if (re.test(text)) return name;
  return '闲聊日常';
}

function pickMark(text: string): string {
  for (const [ch, re] of MARKS) if (re.test(text)) return ch;
  return '平';
}

/** 本地可判的"她"（用于码里的性质与主体） */
function isSelf(entry: Entry): boolean {
  const sp = String(entry.src?.speaker ?? '') + String((entry.src as Record<string, unknown>)?.spk ?? '');
  const id = currentIdentity();
  return _idIsSelfName(String(entry.src?.speaker ?? '')) || Boolean(id.selfQQ && sp.includes(id.selfQQ));
}

function dayOf(entry: Entry): string {
  const t = String(entry.t ?? '');
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  return m ? `${m[2]}${m[3]}` : '0000';
}

/**
 * 过闸：拦垃圾 + 挂码。**纯函数**，不改输入数组。
 * @param incoming 本批要入库的条目
 * @returns 过滤后的条目（挂好码）与统计
 */
export function gateEntries(incoming: Entry[]): { kept: Entry[]; stats: GateStats } {
  const stats: GateStats = { total: incoming.length, dropped: 0, reasons: {}, coded: 0 };
  const kept: Entry[] = [];
  const seenText = new Set<string>();
  const seqByDay = new Map<string, number>();

  const bump = (k: string): void => {
    stats.dropped += 1;
    stats.reasons[k] = (stats.reasons[k] ?? 0) + 1;
  };

  for (const e of incoming) {
    const text = String(e.text ?? '').trim();

    if (RE_TOOL.test(text)) {
      bump('tool');
      continue;
    }
    if (RE_NOISE.test(text)) {
      bump('noise');
      continue;
    }
    // 去掉标点/空白后不足 4 个字 → 碎片（`嗯`、`好`、`。。。`）
    const bare = text.replace(/[\s\p{P}\p{S}\p{Emoji_Presentation}]/gu, '');
    if (bare.length < 4) {
      bump(RE_PUNCT_ONLY.test(text) ? 'punct' : 'short');
      continue;
    }
    const key = bare.slice(0, 80);
    if (seenText.has(key)) {
      bump('dup');
      continue;
    }
    seenText.add(key);

    // ── 挂码：性质·日期·主题·判断·序号 ──────────────────────────
    const day = dayOf(e);
    const seq = (seqByDay.get(day) ?? 0) + 1;
    seqByDay.set(day, seq);
    const nature = isSelf(e) ? natureOf(text) : '见'; // 不是她说的，就记成"见"
    const code = `${nature}${day}${pickTopic(text)}${pickMark(text)}${String(seq).padStart(2, '0')}`;
    const tags = Array.isArray(e.tags) ? [...e.tags] : [];
    if (!tags.includes(code)) tags.push(code);
    kept.push({ ...e, tags });
    stats.coded += 1;
  }

  return { kept, stats };
}

/** 统计里最常出现的 3 个原因，给日志一行摘要用 */
export function topReasons(stats: GateStats, n = 3): string {
  const rows = Object.entries(stats.reasons).sort((a, b) => b[1] - a[1]).slice(0, n);
  if (!rows.length) return '';
  return rows.map(([k, v]) => `${GATE_REASONS[k as keyof typeof GATE_REASONS] ?? k} ${v}`).join(' / ');
}
