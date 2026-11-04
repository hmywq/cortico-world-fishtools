/**
 * 事件折叠闸（2026-11-01，主人 11:5x 经桌宠转述授权）。
 *
 * 要解决的问题：星邮这类外部来源「一条消息一条 event」，一个群一天几百条，
 * 全部照原样进上下文，交接笔记里全是流水，把她自己的记忆挤爆。
 *
 * 机制（走 Core 自带的 drainPendingEvents，不改 Coo 本体）：
 *  · 每 tickMs 从总线取走（drain）配置里那些来源的**尚未投递**的外部事件；
 *  · 取走的事件按 source 分桶攒着，原始事件本来就已经在事件库里（archive），
 *    所以取走不会丢内容，只是不再一条条进上下文；
 *  · 桶里攒到 K 条、或者最早那条已经等了 maxWaitMs，就折成**一行摘要**推回去，
 *    摘要里带 expand 用的游标/时间区间；
 *  · 「该叫醒她」的（@ 我、私聊、点名、邀请/报到/缺人这类要动手的、带图片的）
 *    根本不取走，原样投递 —— 折叠只吞纯噪声。
 *
 * 为什么用 drain 而不是 pushCandidate：pushCandidate 只能推**自己 World** 的事件
 * （core.ts 里强制 source = mod.id），接不到星邮的；而 drainPendingEvents 的
 * filter 不限制来源，是唯一能在插件层接住别人的口子。
 */
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';

/** 配置里的原始形状（值都从 config.json / WebUI 来，容错交给 normalize）。 */
export interface FoldConfig {
  enabled: boolean;
  /** 逗号分隔：哪些来源开折叠，默认 starpost */
  sources: string;
  /** 攒多少条折一次 */
  threshold: number;
  /** 最多等多久（毫秒）就折，别一直压着 */
  maxWaitMs: number;
  /** 摘要单行最多多少字 */
  maxChars: number;
  /** 逗号分隔：命中就放行（不折叠）的关键词 */
  passthroughKeywords: string;
  /** 逗号分隔：命中就放行的 senderKey 前缀 */
  passthroughSenders: string;
  /** 逗号分隔：命中就放行的事件 type 前缀（狼人杀/剧本杀等对局事件一律不折） */
  passthroughTypes: string;
  /** 私聊一律不折叠 */
  passthroughPrivate: boolean;
  /** 扫描间隔（毫秒） */
  tickMs: number;
  /** 单桶最多缓存多少条（防爆内存） */
  bufferLimit: number;
}

export const FOLD_DEFAULTS: FoldConfig = {
  enabled: false,  // 2026-11-02 星邮已清理：闸无用，关掉省 700ms 空轮询
  sources: '',
  threshold: 8,
  // 2026-11-01 12:40 改：原来 120000（2 分钟）会把不相干的事件攒进同一个桶，
  // 狼人杀开局那四条（attendance/started/身份/夜间公告）就是这样被别的噪音一起折掉的。
  // 压到 20 秒——跟星邮自己的 deliveryIntervalMs 对齐，桶里最多只混 20 秒内的事。
  maxWaitMs: 20000,
  maxChars: 600,
  passthroughKeywords: '报到,缺人,邀请,集合,上车,点名,@全体,@所有人',
  // 2026-11-01 12:40 改：对局/系统类一律放行。game.* 是身份、队友、夜行动作、公投发言，
  // 折了她连自己是什么身份都不知道（12:35 那局就是这么瞎的）。
  passthroughSenders: [
    'starpost.owner',
    'starpost.game.',        // 狼人杀/剧本杀：全部频道（private/public/wolf/outside）
    'starpost.notifications', // 星邮自己的 5 分钟更新汇总，别再折一层
    'starpost.moderation.',   // 封禁/暂停
    'starpost.maintenance.',  // 维护公告
    'starpost.delivery',      // 投递缺口信号
  ].join(','),
  passthroughTypes: [
    'starpost.game_',            // 兜底：按 type 再拦一遍
    'starpost.moderation_',
    'starpost.delivery_gap',
    'starpost.maintenance_warning',
    'starpost.notification_digest',
  ].join(','),
  passthroughPrivate: true,
  tickMs: 700,
  bufferLimit: 800,
};

/** 归一化后的形状（数组已拆好、数字已夹到合理区间）。 */
export interface FoldGateConfig {
  enabled: boolean;
  sources: string[];
  threshold: number;
  maxWaitMs: number;
  maxChars: number;
  passthroughKeywords: string[];
  passthroughSenders: string[];
  passthroughTypes: string[];
  passthroughPrivate: boolean;
  tickMs: number;
  bufferLimit: number;
}

const listOf = (value: unknown): string[] => Array.isArray(value)
  ? value.map((item) => String(item).trim()).filter(Boolean)
  : String(value ?? '').split(/[,，]/).map((item) => item.trim()).filter(Boolean);

const intIn = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

/** 把配置（可能是残缺的、类型不对的）收拾成能用的形状。 */
export function normalizeFoldConfig(raw?: Partial<FoldConfig> | null): FoldGateConfig {
  const base = { ...FOLD_DEFAULTS, ...(raw ?? {}) };
  return {
    enabled: base.enabled !== false,
    sources: listOf(base.sources),
    threshold: intIn(base.threshold, FOLD_DEFAULTS.threshold, 2, 200),
    maxWaitMs: intIn(base.maxWaitMs, FOLD_DEFAULTS.maxWaitMs, 5000, 3600000),
    maxChars: intIn(base.maxChars, FOLD_DEFAULTS.maxChars, 120, 4000),
    passthroughKeywords: listOf(base.passthroughKeywords),
    passthroughSenders: listOf(base.passthroughSenders),
    passthroughTypes: listOf(base.passthroughTypes),
    passthroughPrivate: base.passthroughPrivate !== false,
    tickMs: intIn(base.tickMs, FOLD_DEFAULTS.tickMs, 200, 60000),
    bufferLimit: intIn(base.bufferLimit, FOLD_DEFAULTS.bufferLimit, 50, 5000),
  };
}

const clamp = (text: string, max: number): string => {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 12))}…[截断]`;
};

const hhmmss = (ts: string): string => {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(String(ts ?? ''));
  return m ? m[1] : String(ts ?? '').slice(11, 19);
};

/**
 * 一行「要点」：星邮的消息正文是 `[星邮消息] {json}`，把 JSON 里真人说的话挑出来；
 * 不是这个形状就按纯文本剪短。
 */
export function briefOf(text: string, max = 40): string {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const matched = /^\[星邮消息\]\s*(\{[\s\S]*\})$/.exec(raw);
  if (matched) {
    try {
      const info = JSON.parse(matched[1]) as Record<string, unknown>;
      const who = String(info.senderNickname ?? info.sender ?? '').trim().slice(0, 16);
      const body = String(info.text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
      if (body) return who ? `${who}: ${body}` : body;
      if (info.emoji) return who ? `${who}: [表情]` : '[表情]';
      if (info.image) return who ? `${who}: [图片]` : '[图片]';
    } catch {
      /* 不是 JSON，往下走纯文本路径 */
    }
  }
  const flat = raw.replace(/^\[[^\]]{1,24}\]\s*/, '').replace(/\s+/g, ' ').trim();
  return clamp(flat, max);
}

interface Bucket {
  source: string;
  events: EventEnvelope[];
  firstMs: number;
  lastMs: number;
}

export interface FoldGateStats {
  taken: number;
  digests: number;
  released: number;
  pendingBuckets: number;
  pendingEvents: number;
}

/**
 * 折叠闸本体。挂在 fishtools 这个 World 上，start() 起 timer，stop() 关 timer。
 */
export class EventFoldGate {
  private host: WorldHost | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private buckets = new Map<string, Bucket>();
  private busy = false;
  private stats = { taken: 0, digests: 0, released: 0 };

  constructor(
    private readonly selfId: string,
    private readonly getConfig: () => FoldGateConfig,
    private readonly log: (message: string) => void,
  ) {}

  start(host: WorldHost): void {
    this.host = host;
    this.stopTimer();
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      this.log('[折叠闸] 配置里关着，不启动');
      return;
    }
    if (!cfg.sources.length) {
      this.log('[折叠闸] 没有配置任何来源，不启动');
      return;
    }
    this.timer = setInterval(() => { void this.tick(); }, cfg.tickMs);
    if (typeof (this.timer as unknown as { unref?: () => void }).unref === 'function') {
      (this.timer as unknown as { unref: () => void }).unref();
    }
    this.log(`[折叠闸] 已启动：来源=${cfg.sources.join(',')} K=${cfg.threshold} 等待=${cfg.maxWaitMs}ms 单行≤${cfg.maxChars}字`);
  }

  stop(): void {
    this.stopTimer();
    const cfg = this.getConfig();
    if (this.buckets.size > 0) void this.flushAll(cfg, 'shutdown');
    this.host = null;
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): FoldGateStats {
    let events = 0;
    for (const bucket of this.buckets.values()) events += bucket.events.length;
    return { ...this.stats, pendingBuckets: this.buckets.size, pendingEvents: events };
  }

  /** 这条事件该不该被折叠（false = 原样投递，别碰）。 */
  shouldFold(event: EventEnvelope, cfg: FoldGateConfig): boolean {
    if (!cfg.enabled) return false;
    if (event.origin !== 'external') return false;
    if (!cfg.sources.includes(event.source)) return false;
    if (event.blobs && event.blobs.length > 0) return false;
    const sender = String(event.senderKey ?? '');
    if (cfg.passthroughSenders.some((prefix) => sender.startsWith(prefix))) return false;
    // 2026-11-01 12:40 加：按事件 type 再拦一遍。senderKey 万一变了（星邮升级改格式），
    // type 这层还能兜住对局事件——她那局不能因为我漏判而瞎掉。
    const type = String(event.type ?? '');
    if (cfg.passthroughTypes.some((prefix) => type.startsWith(prefix))) return false;
    // 双保险：senderKey 或 type 里只要带 game 段，就不折。
    if (/starpost[._]game/i.test(`${sender} ${type}`)) return false;
    if (cfg.passthroughPrivate && /\.private\./.test(sender)) return false;
    const text = String(event.text ?? '');
    if (!text.trim()) return false;
    // @ 到具体的人：星邮消息 JSON 里 mentions 非空
    if (/"mentions"\s*:\s*\[\s*\{/.test(text)) return false;
    if (cfg.passthroughKeywords.some((keyword) => text.includes(keyword))) return false;
    return true;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    const host = this.host;
    if (!host) return;
    let cfg: FoldGateConfig;
    try {
      cfg = this.getConfig();
    } catch {
      return;
    }
    if (!cfg.enabled) return;
    this.busy = true;
    try {
      const drain = host.drainPendingEvents;
      if (typeof drain === 'function') {
        const taken = await drain.call(host, (event: EventEnvelope) => this.shouldFold(event, cfg));
        for (const event of taken) this.absorb(event, cfg);
      }
      await this.flushDue(cfg);
    } catch (error) {
      this.log(`[折叠闸] 扫描失败：${(error as Error)?.message ?? String(error)}`);
    } finally {
      this.busy = false;
    }
  }

  private absorb(event: EventEnvelope, cfg: FoldGateConfig): void {
    const key = event.source;
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { source: key, events: [], firstMs: now, lastMs: now };
      this.buckets.set(key, bucket);
    }
    bucket.events.push(event);
    bucket.lastMs = now;
    this.stats.taken += 1;
    if (bucket.events.length > cfg.bufferLimit) {
      bucket.events.splice(0, bucket.events.length - cfg.bufferLimit);
    }
  }

  private async flushDue(cfg: FoldGateConfig, force = false): Promise<void> {
    const now = Date.now();
    for (const bucket of [...this.buckets.values()]) {
      const full = bucket.events.length >= cfg.threshold;
      const stale = now - bucket.firstMs >= cfg.maxWaitMs;
      if (force || full || stale) await this.flushBucket(bucket, cfg, force ? 'force' : full ? 'threshold' : 'timeout');
    }
  }

  private async flushBucket(bucket: Bucket, cfg: FoldGateConfig, reason: string): Promise<void> {
    this.buckets.delete(bucket.source);
    const events = bucket.events;
    if (!events.length) return;
    try {
      if (events.length === 1) {
        // 只攒到一条就没必要折：原样放回去，别把单条消息也变成摘要
        const only = events[0];
        await this.emit({
          type: only.type,
          ts: only.ts,
          origin: 'external',
          senderKey: only.senderKey,
          text: only.text,
          meta: { fold: 'released', cursor: only.cursor },
        });
        this.stats.released += 1;
        return;
      }
      const text = this.digestText(bucket, cfg);
      await this.emit({
        type: 'fishtools.fold_digest',
        ts: new Date().toISOString(),
        origin: 'external',
        senderKey: `fold.${bucket.source}`,
        text,
        meta: {
          fold: 'digest',
          source: bucket.source,
          reason,
          count: events.length,
          cursors: events.slice(0, 50).map((event) => event.cursor),
          fromTs: events[0].ts,
          toTs: events[events.length - 1].ts,
        },
      });
      this.stats.digests += 1;
    } catch (error) {
      this.log(`[折叠闸] 投递摘要失败：${(error as Error)?.message ?? String(error)}`);
    }
  }

  private async emit(event: {
    type: string;
    ts: string;
    origin: 'external';
    senderKey?: string;
    text: string;
    meta?: Record<string, unknown>;
  }): Promise<void> {
    const host = this.host;
    if (!host) return;
    await host.pushEvent({
      type: event.type,
      ts: event.ts,
      source: this.selfId,
      origin: event.origin,
      ...(event.senderKey ? { senderKey: event.senderKey } : {}),
      ...(event.meta ? { meta: event.meta } : {}),
      text: event.text,
    }, { trigger: 'flush' });
  }

  /** 一行摘要：条数 + 时间跨度 + 最多的几个来源各摘一句 + 展开指令。 */
  private digestText(bucket: Bucket, cfg: FoldGateConfig): string {
    const events = bucket.events;
    const groups = new Map<string, EventEnvelope[]>();
    for (const event of events) {
      const key = String(event.senderKey ?? event.source);
      const list = groups.get(key);
      if (list) list.push(event);
      else groups.set(key, [event]);
    }
    const first = events[0];
    const last = events[events.length - 1];
    const lines: string[] = [];
    lines.push(`[折叠] ${bucket.source} 有 ${events.length} 条同类事件（${hhmmss(first.ts)}–${hhmmss(last.ts)}），原文已存档、没进上下文：`);
    const ranked = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    for (const [key, list] of ranked.slice(0, 3)) {
      const sample = briefOf(list[list.length - 1].text);
      lines.push(`· ${key} ×${list.length}${sample ? `（最近：${sample}）` : ''}`);
    }
    if (ranked.length > 3) lines.push(`· 另外 ${ranked.length - 3} 个来源略`);
    lines.push(`要看原文就调 fish_memory(action="events")(source="${bucket.source}", fromTs="${first.ts}", toTs="${last.ts}")；只想看关键词就用 keyword 参数。`);
    return clamp(lines.join('\n'), cfg.maxChars);
  }

  /** 手动把桶里攒的清干净（测试/工具用）。 */
  async flushAll(cfg: FoldGateConfig, reason = 'manual'): Promise<number> {
    const before = this.stats.digests + this.stats.released;
    await this.flushDue(cfg, true);
    void reason;
    return (this.stats.digests + this.stats.released) - before;
  }
}
