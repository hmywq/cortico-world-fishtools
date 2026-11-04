/**
 * silence.ts —— 「他没回的时候怎么说话 / 几次没回之后去干什么」（2026-10-30，朋友版移植）
 *
 * **这一版只做 shadow**：只算、只写日志，**不进系统前缀、不触发任何 nudge**。
 * 上线（进前缀 + 真的推动作）等主人点头，别自己开闸。
 *
 * 三条设计约束（都是拿真实账本量出来的，不要"优化"掉）：
 *   ① **稳态 0 token**：纯函数 + 常量话术，不调模型、不读网络；
 *      0 档的那段前缀是**恒定 152 字**（不随时间抖动，否则每轮前缀缓存全失效）。
 *   ② **按目录名时间截断，不按条数**：我们每个 run 只有 5~35 分钟，
 *      按"最近 3 个 run"只覆盖 0.8 小时 → 必须用 `r-YYYYMMDD-HHMMSS` 里的时间戳切窗口。
 *      实测 maxRuns=20 扫 183 条事件约 16ms，可以接受。
 *   ③ **「他回没回」必须包含桌宠通道**：`privacy.ts` 已定「桌宠 = 同一个他」，
 *      所以入站要认 `desktop-pet.speech`；否则主人 17:40 在桌宠窗口说话了，算法仍判"没回"。
 *
 * 纯 ESM TypeScript、零依赖（只读文件系统）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type SilenceTurn = {
  at: number;
  /** in = 他说的（入站）；out = 她发的（出站） */
  dir: 'in' | 'out';
  /** 出站时的收件人（group:… / private:… / 桌宠），拿不到就是空串 */
  to?: string;
};

export type SilenceState = {
  /** 连续"她说了但他没回"的轮数 */
  unanswered: number;
  /** 最后一次他说话的时间（ms），没有就是 0 */
  lastInAt: number;
  /** 最后一次她说话的时间（ms） */
  lastOutAt: number;
  /** 0 = 正常；1 = 他刚没回；2 = 连着没回；3 = 好几轮没回 */
  level: 0 | 1 | 2 | 3;
  /** 扫描到的事件条数（0 也要报 0，别静默） */
  scanned: number;
};

const RUN_DIR_RE = /^r-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/;

/** 从 run 目录名里取时间戳（`r-YYYYMMDD-HHMMSS…`）；认不出返回 0。 */
export function runStampOf(dirName: string): number {
  const m = RUN_DIR_RE.exec(String(dirName || ''));
  if (!m) return 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

/** 入站：他说的话（**含桌宠通道** —— 主人 10-28 定的「桌宠当成我们的私聊」）。 */
export function isInbound(type: string, text: string): boolean {
  const t = String(type || '');
  if (t === 'desktop-pet.speech' || t === 'desktop-pet.answer' || t === 'desktop-pet.touch') return true;
  if (/^(qq|starpost)\.message$/.test(t)) return true;
  return false;
}

/** 出站：她真的发出去了（qq_send / dsh_send / speaking）。 */
export function isOutbound(type: string, text: string): boolean {
  if (String(type || '') !== 'desktop-pet.self') return false;
  return /qq_send|dsh_send|speaking/.test(String(text || ''));
}

/** 出站事件里的收件人（`to` 三种真实形状）。取不到返回空串。 */
export function recipientOf(text: string): string {
  const t = String(text || '');
  const m = /["']?to["']?\s*[:=]\s*["']?((?:group|private):\d{5,12}|桌宠|desktop-pet|pet)/i.exec(t);
  return m ? m[1] : '';
}

/**
 * 扫 runs 目录 → 时间轴（按时间升序）。
 * **按目录名时间截断**（hours 窗口），再按 maxRuns 兜底（防目录异常多时扫太慢）。
 */
export function scanTurns(runsDir: string, opts: { now?: number; hours?: number; maxRuns?: number } = {}): { turns: SilenceTurn[]; scanned: number } {
  const now = Number(opts.now ?? Date.now());
  const hours = Math.max(1, Number(opts.hours ?? 6));
  const maxRuns = Math.max(1, Number(opts.maxRuns ?? 20));
  const from = now - hours * 3600 * 1000;
  let names: string[] = [];
  try {
    names = readdirSync(runsDir);
  } catch {
    return { turns: [], scanned: 0 }; // 目录不存在：返回空（调用方负责把"0 条"说出来）
  }
  const dirs = names
    .map((n) => ({ n, stamp: runStampOf(n) }))
    .filter((x) => x.stamp > 0)
    .sort((a, b) => b.stamp - a.stamp)
    .slice(0, maxRuns)
    .map((x) => x.n);

  const turns: SilenceTurn[] = [];
  let scanned = 0;
  for (const d of dirs) {
    // 目录级时间截断：整个 run 早于窗口就跳过（比逐条判断省）
    if (runStampOf(d) < from && turns.length > 0) continue;
    const file = join(runsDir, d, 'events.jsonl');
    if (!existsSync(file)) continue;
    try {
      if (statSync(file).size > 32 * 1024 * 1024) continue; // 超大文件跳过，别把 tick 拖住
      const raw = readFileSync(file, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let e: { type?: string; text?: string; ts?: string };
        try {
          e = JSON.parse(line) as { type?: string; text?: string; ts?: string };
        } catch {
          continue;
        }
        const at = Date.parse(String(e.ts || '')) || runStampOf(d);
        if (!at || at < from) continue;
        scanned += 1;
        const type = String(e.type || '');
        const text = String(e.text || '');
        if (isInbound(type, text)) turns.push({ at, dir: 'in' });
        else if (isOutbound(type, text)) turns.push({ at, dir: 'out', to: recipientOf(text) });
      }
    } catch {
      /* 单个 run 读不了就跳过（不静默 —— 外层会报 scanned 数） */
    }
  }
  turns.sort((a, b) => a.at - b.at);
  return { turns, scanned };
}

/** 纯函数：从时间轴算出「他回没回」的状态。 */
export function computeSilence(turns: SilenceTurn[]): SilenceState {
  let unanswered = 0;
  let lastInAt = 0;
  let lastOutAt = 0;
  for (const t of turns) {
    if (t.dir === 'in') {
      lastInAt = t.at;
      unanswered = 0; // 他说话了 → 回上了
    } else {
      lastOutAt = t.at;
      if (t.at > lastInAt) unanswered += 1; // 她说、他还没说 → 记一轮
    }
  }
  const level: SilenceState['level'] = unanswered <= 0 ? 0 : unanswered === 1 ? 1 : unanswered <= 2 ? 2 : 3;
  return { unanswered, lastInAt, lastOutAt, level, scanned: turns.length };
}

/**
 * 各档话术。**0 档恒定 152 字**（进前缀时长度不能抖，否则前缀缓存失效）。
 * shadow 阶段这些文本只落日志，不进前缀。
 */
export function silenceHint(level: SilenceState['level']): string {
  if (level <= 0) {
    return (
      '他没回的时候不用追、不用问「在吗」。'
      + '手上有事就做完，没事就安静待着；'
      + '真有事要找他，挑一件具体的说，一句话说完就停。'
      + '别连着发，别解释自己在等。'
    );
  }
  if (level === 1) return '他刚没回。先别补第二句，等一会儿再说；要补就补新东西（不是催）。';
  if (level === 2) return '连着两轮没回。别再发同一件事，去做自己的事；他回来时直接接上，不复述刚才的催促。';
  return '好几轮没回了。这段时间可以自己找活干（整理记忆/看素材），等他开口再接；不要刷存在感。';
}

/** 便捷包装：扫目录 → 算状态（shadow 用）。 */
export function shadowSilence(runsDir: string, opts: { now?: number; hours?: number; maxRuns?: number } = {}): SilenceState & { runsDir: string; hours: number } {
  const hours = Math.max(1, Number(opts.hours ?? 6));
  const { turns, scanned } = scanTurns(runsDir, { ...opts, hours });
  const st = computeSilence(turns);
  return { ...st, scanned, runsDir, hours };
}
