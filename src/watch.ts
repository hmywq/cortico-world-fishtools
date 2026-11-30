/**
 * 守夜（2026-11-04，主人「13 可以开始」）。
 *
 * 要解决的事：她不在的时候，没人替她盯着外面。
 *   · 星邮/群里的噪声：折叠闸（fold.ts）已经吞掉了，不重复做；
 *   · 但「@ 我 / 私聊 / 点名 / 邀请 / 带图」这类**折叠闸故意放行**的事件，
 *     她不在时照样一条条进队列 —— 回来时要么被压成一大堆，要么把她从睡里叫醒十几次。
 *
 * 守夜做的三件事：
 *   ① 她不在（键鼠空闲 ≥ idleMinutes，或夜里）时，把这些「高价值事件」从待投递队列里**接住**，
 *      攒在内存 + 落 `workspace/watch/YYYY-MM-DD.jsonl`（重启也能捡回来）；
 *   ② 每条按规则打分（@我+3 / 私聊+4 / 邀请报到+2 / 带图+1 / 命中关键词+1，封顶 5）；
 *   ③ 只有累计分 ≥ wakeScore（默认 6）且过了冷却（默认 30 分钟）才推**一条**摘要把她叫醒；
 *      不够就继续攒，等她回来（或下一轮自己醒）时用 `fish_check(action="watch")` 一次看全。
 *
 * 与折叠闸的分工写死在一处：折叠闸 `shouldFold()` 返回 true 的（纯噪声）这里**不碰**，
 * 免得两边抢同一条事件。
 */
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface WatchConfig {
  enabled: boolean;
  /** 逗号分隔：盯哪些来源（空=所有 external） */
  sources: string;
  /** 键鼠空闲多少分钟算「不在」 */
  idleMinutes: number;
  /** 累计多少分才叫醒 */
  wakeScore: number;
  /** 两次叫醒至少隔多少分钟 */
  cooldownMin: number;
  /** 只在这两个钟点之间守夜（空=全天，按空闲判） */
  nightFrom: number;
  nightTo: number;
  /** 扫描间隔（秒） */
  tickSec: number;
  /** 摘要单行最多多少字 */
  maxChars: number;
  /** 内存里最多留多少条 */
  maxBuffer: number;
}

export const WATCH_DEFAULTS: WatchConfig = {
  enabled: true,
  sources: 'starpost',
  idleMinutes: 15,
  wakeScore: 6,
  cooldownMin: 30,
  nightFrom: 0,
  nightTo: 8,
  tickSec: 60,
  maxChars: 900,
  maxBuffer: 500,
};

export interface WatchItem {
  at: string;
  source: string;
  type: string;
  sender?: string;
  score: number;
  why: string;
  text: string;
}

const KEYWORDS = ['报到', '缺人', '集合', '上车', '点名', '邀请', '@全体', '@所有人'];

function num(v: unknown, d: number, lo: number, hi: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.max(lo, Math.min(hi, n));
}

export function normalizeWatchConfig(raw: unknown): WatchConfig {
  const r = (raw ?? {}) as Partial<WatchConfig> & { sources?: unknown };
  return {
    enabled: r.enabled === undefined ? WATCH_DEFAULTS.enabled : Boolean(r.enabled),
    sources: String(r.sources ?? WATCH_DEFAULTS.sources),
    idleMinutes: num(r.idleMinutes, WATCH_DEFAULTS.idleMinutes, 1, 720),
    wakeScore: num(r.wakeScore, WATCH_DEFAULTS.wakeScore, 1, 100),
    cooldownMin: num(r.cooldownMin, WATCH_DEFAULTS.cooldownMin, 1, 1440),
    nightFrom: num(r.nightFrom, WATCH_DEFAULTS.nightFrom, 0, 23),
    nightTo: num(r.nightTo, WATCH_DEFAULTS.nightTo, 0, 24),
    tickSec: num(r.tickSec, WATCH_DEFAULTS.tickSec, 15, 3600),
    maxChars: num(r.maxChars, WATCH_DEFAULTS.maxChars, 120, 4000),
    maxBuffer: num(r.maxBuffer, WATCH_DEFAULTS.maxBuffer, 20, 5000),
  };
}

export class NightWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private buffer: WatchItem[] = [];
  private lastWakeMs = 0;
  private lastReadAt = 0;
  private host: WorldHost | null = null;
  private started = false;

  constructor(
    private readonly getConfig: () => WatchConfig,
    private readonly getIdleSec: () => Promise<number | null>,
    private readonly dir: string,
    private readonly selfId: string,
    private readonly log: (m: string) => void,
  ) {}

  start(host: WorldHost): void {
    if (this.started) return;
    this.started = true;
    this.host = host;
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      this.log('[守夜] 配置里关着，不启动');
      return;
    }
    this.loadToday();
    this.timer = setInterval(() => void this.tick().catch(() => undefined), cfg.tickSec * 1000);
    if (typeof (this.timer as unknown as { unref?: () => void }).unref === 'function') {
      (this.timer as unknown as { unref: () => void }).unref();
    }
    this.log(
      `[守夜] 已启动：来源=${cfg.sources} 空闲≥${cfg.idleMinutes}分钟算不在 叫醒分=${cfg.wakeScore} 冷却=${cfg.cooldownMin}分钟`,
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.host = null;
  }

  status(): { enabled: boolean; buffered: number; unread: number; lastWakeAt: string } {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      buffered: this.buffer.length,
      unread: this.buffer.filter((i) => Date.parse(i.at) > this.lastReadAt).length,
      lastWakeAt: this.lastWakeMs ? new Date(this.lastWakeMs).toISOString() : '',
    };
  }

  /** 给 fish_check(action="watch") 用：最近的条目（倒序），带上未读标记。 */
  recent(n = 10): WatchItem[] {
    return this.buffer.slice(-Math.max(1, Math.min(200, n))).reverse();
  }

  markRead(): void {
    this.lastReadAt = Date.now();
  }

  private file(): string {
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return join(this.dir, `watch-${day}.jsonl`);
  }

  private loadToday(): void {
    try {
      const f = this.file();
      if (!existsSync(f)) return;
      const txt = readFileSync(f, 'utf8');
      const items: WatchItem[] = [];
      for (const ln of txt.split(/\r?\n/)) {
        const s = ln.trim();
        if (!s) continue;
        try {
          items.push(JSON.parse(s) as WatchItem);
        } catch {
          /* 跳过坏行 */
        }
      }
      const cfg = this.getConfig();
      this.buffer = items.slice(-cfg.maxBuffer);
      if (this.buffer.length) this.log(`[守夜] 接回今天已攒的 ${this.buffer.length} 条`);
    } catch {
      /* 读不到就当空 */
    }
  }

  private isNight(cfg: WatchConfig): boolean {
    const h = new Date().getHours();
    if (cfg.nightFrom === 0 && cfg.nightTo === 24) return true;
    return cfg.nightFrom <= cfg.nightTo
      ? h >= cfg.nightFrom && h < cfg.nightTo
      : h >= cfg.nightFrom || h < cfg.nightTo;
  }

  /** 该由守夜接住的：折叠闸放行（高价值）的那些。 */
  private shouldHold(e: EventEnvelope, cfg: WatchConfig): boolean {
    if (e.origin !== 'external') return false;
    const sources = cfg.sources
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (sources.length && !sources.includes(e.source)) return false;
    if (e.blobs && e.blobs.length > 0) return true;
    const sender = String(e.senderKey ?? '');
    if (/\.private(\.|$)/.test(sender)) return true;
    const type = String(e.type ?? '');
    if (/starpost[._]game/i.test(`${sender} ${type}`)) return true;
    const text = String(e.text ?? '');
    if (!text.trim()) return false;
    if (/"mentions"\s*:\s*\[\s*\{/.test(text)) return true;
    return KEYWORDS.some((k) => text.includes(k));
  }

  private scoreOf(e: EventEnvelope): { score: number; why: string } {
    const text = String(e.text ?? '');
    const sender = String(e.senderKey ?? '');
    const type = String(e.type ?? '');
    const why: string[] = [];
    let score = 0;
    if (/"mentions"\s*:\s*\[\s*\{/.test(text)) {
      score += 3;
      why.push('@我');
    }
    if (/\.private(\.|$)/.test(sender)) {
      score += 4;
      why.push('私聊');
    }
    if (/starpost[._]game/i.test(`${sender} ${type}`)) {
      score += 2;
      why.push('对局');
    }
    if (e.blobs && e.blobs.length > 0) {
      score += 1;
      why.push('带图');
    }
    const kw = KEYWORDS.filter((k) => text.includes(k));
    if (kw.length) {
      score += 1;
      why.push(`关键词:${kw[0]}`);
    }
    // 2026-11-11 修：上限 5 配 wakeScore 6 → 单条事件永远叫不醒（私聊+对局=6 也被压成 5）。
    // 抬到 10：单条高价值（私聊 4 / 私聊+对局 6 / @我+私聊 7）能直接过线，低价值仍是 1。
    return { score: Math.min(10, score || 1), why: why.join('+') || '其他' };
  }

  private digest(cfg: WatchConfig): string {
    const items = this.buffer.slice(-12);
    const lines = items.map((i) => `· ${i.at.slice(11, 16)} [${i.why}] ${i.text.slice(0, 60)}`);
    const head = `【守夜】你不在的时候攒了 ${this.buffer.length} 条，值得看的 ${items.length} 条：`;
    const body = [head, ...lines].join('\n');
    return body.length > cfg.maxChars ? body.slice(0, cfg.maxChars) + '…' : body;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    const host = this.host;
    if (!host) return;
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    let idleSec: number | null = null;
    try {
      idleSec = await this.getIdleSec();
    } catch {
      idleSec = null;
    }
    const away = idleSec === null ? this.isNight(cfg) : idleSec >= cfg.idleMinutes * 60;
    if (!away) return;

    this.busy = true;
    try {
      const drain = host.drainPendingEvents;
      if (typeof drain === 'function') {
        const taken = await drain.call(host, (e: EventEnvelope) => this.shouldHold(e, cfg));
        if (taken.length) {
          mkdirSync(this.dir, { recursive: true });
          for (const e of taken) {
            const s = this.scoreOf(e);
            const item: WatchItem = {
              at: new Date().toISOString(),
              source: String(e.source ?? ''),
              type: String(e.type ?? ''),
              sender: e.senderKey ? String(e.senderKey) : undefined,
              score: s.score,
              why: s.why,
              text: String(e.text ?? '').replace(/\s+/g, ' ').slice(0, 400),
            };
            this.buffer.push(item);
            try {
              appendFileSync(this.file(), JSON.stringify(item) + '\n', 'utf8');
            } catch {
              /* 落盘失败不影响攒着 */
            }
          }
          if (this.buffer.length > cfg.maxBuffer) this.buffer.splice(0, this.buffer.length - cfg.maxBuffer);
          this.log(`[守夜] 接住 ${taken.length} 条（空闲 ${idleSec === null ? '未知' : Math.round(idleSec / 60) + ' 分钟'}）`);
        }
      }

      // 只在缓冲里还没看过的那些上算分，避免重复叫醒
      const fresh = this.buffer.filter((i) => Date.parse(i.at) > this.lastWakeMs);
      const total = fresh.reduce((a, i) => a + i.score, 0);
      const cooled = Date.now() - this.lastWakeMs >= cfg.cooldownMin * 60 * 1000;
      if (fresh.length && total >= cfg.wakeScore && cooled) {
        this.lastWakeMs = Date.now();
        const text = this.digest(cfg);
        await host.pushEvent(
          {
            type: 'watch.wake',
            ts: new Date().toISOString(),
            source: this.selfId,
            origin: 'internal',
            senderKey: `${this.selfId}.watch`,
            text,
          },
          { trigger: 'preempt' },
        );
        this.log(`[守夜] 总分 ${total} ≥ ${cfg.wakeScore}，叫醒一次（共 ${fresh.length} 条）`);
      }
    } catch (error) {
      this.log(`[守夜] 扫描失败：${(error as Error)?.message ?? String(error)}`);
    } finally {
      this.busy = false;
    }
  }
}
