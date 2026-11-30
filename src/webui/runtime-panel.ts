// 星图右栏「运行」页：看鱼脑这台机器现在在干什么。
//
// 只做展示：所有数字来自 /api/runtime（后端只读文件）+ 可选的 world 侧注入（节拍器/复盘计时器）。
// 拿不到的字段一律不渲染，不编数字。

export interface WorldRuntimeSnapshot {
  /** 节拍器：最近一次「压摘要」的时间与最近一次推送时间 */
  cycle?: { lastEntryAt?: number; lastPushAt?: number; intervalSec?: number };
  /** 复盘：最近一次复盘时间与推送时间 */
  review?: { lastAt?: number; lastPushAt?: number; intervalSec?: number };
  /** 世界启动时间 */
  startedAt?: number;
  /** 星图服务端口 */
  port?: number;
  /** 当前是否在跑 */
  running?: boolean;
}

export interface RuntimePanelOptions {
  /** 取后端 JSON：给定路径返回解析后的对象 */
  fetchJson: (path: string) => Promise<unknown>;
  /** 由 world 侧注入的实时快照（没有就返回 null） */
  getWorldRuntime?: () => WorldRuntimeSnapshot | null;
  /** 日志回调（可选） */
  log?: (message: string) => void;
}

export interface RuntimePanelHandle {
  /** 拉一次数据并重绘；force=true 时忽略前端节流 */
  refresh: (force?: boolean) => void;
  /** 销毁（清定时器） */
  destroy: () => void;
  /** 最近一次拿到的 delta 的 maxT，供星图做「增长生灭」用 */
  lastMaxT: () => number;
}

interface RuntimePayload {
  now?: number;
  nowIso?: string;
  files?: Record<string, { ok?: boolean; lines?: number; mtime?: number; mtimeIso?: string }>;
  entries?: {
    rows?: number;
    visible?: number;
    merged?: number;
    hidden?: number;
    last?: { id?: string; t?: string; region?: string; speaker?: string; text?: string };
  };
  seen?: {
    count?: number;
    bySource?: Record<string, number>;
    last?: { ts?: string; source?: string; what?: string };
  };
  state?: {
    mind?: { count?: number; due?: number };
    notes?: { count?: number };
    summaries?: { count?: number; lastAt?: string };
    goals?: { open?: number };
  };
  ledger?: {
    date?: string;
    entries?: { lines?: number; ok?: boolean | null };
    shihai?: { lines?: number; ok?: boolean | null };
    vectors?: { lines?: number; ok?: boolean | null };
  };
  selfcheck?: { count?: number; latest?: Array<{ at?: string; entryId?: string; text?: string }> };
  recent?: Array<{ id?: string; t?: string; region?: string; speaker?: string; text?: string }>;
}

interface DeltaPayload {
  maxT?: number;
  entries?: Array<{ id?: string; t?: string; region?: string; speaker?: string; text?: string }>;
  seen?: Array<{ ts?: string; source?: string; what?: string }>;
}

const REGION_COLORS: Record<string, string> = {
  fact: '#4f83c4',
  episode: '#8b6fc9',
  relation: '#3fa8a8',
  habit: '#7fa86a',
  flash: '#c9873f',
  preference: '#c96a94',
  self: '#b85f63',
};

const REGION_LABEL: Record<string, string> = {
  fact: '事实',
  episode: '情境',
  relation: '关系',
  habit: '习惯',
  flash: '闪现',
  preference: '偏好',
  self: '自我',
};

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });
}

function fmtClock(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtAgo(ms: number, now: number): string {
  if (!ms) return '—';
  const diff = now - ms;
  if (diff < 0) return '刚刚';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

function fmtNum(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN');
}

function row(label: string, value: string, hint = ''): string {
  return `<div class="rt-row"><span class="rt-k">${esc(label)}</span><span class="rt-v">${esc(value)}</span>${hint ? `<span class="rt-h">${esc(hint)}</span>` : ''}</div>`;
}

function section(title: string, body: string, extra = ''): string {
  return `<div class="rt-sec"><div class="rt-sec-h"><span>${esc(title)}</span>${extra}</div>${body}</div>`;
}

/** 账本对账：ok=true 绿，false 红，null 灰（尚未核对/不支持） */
function ledgerDot(ok: boolean | null | undefined): string {
  const color = ok === true ? '#5bd6a4' : ok === false ? '#e06a6a' : '#5d7089';
  const text = ok === true ? '正常' : ok === false ? '被改' : '—';
  return `<span class="rt-dot" style="background:${color}"></span>${esc(text)}`;
}

/** 把运行状态面板挂到给定容器（会清空容器内容） */
export function mountRuntimePanel(
  host: HTMLElement,
  opts: RuntimePanelOptions,
): RuntimePanelHandle {
  const log = opts.log ?? ((): void => undefined);
  let payload: RuntimePayload | null = null;
  let delta: DeltaPayload | null = null;
  let lastMaxT = 0;
  let timer: number | null = null;
  let inFlight = false;
  let lastFetchAt = 0;
  let errorText = '';
  let destroyed = false;

  host.innerHTML = `
    <div class="rt-wrap">
      <div class="rt-head">
        <span class="rt-title">运行状态</span>
        <span class="rt-stamp" data-role="stamp">尚未读取</span>
        <button class="rt-btn" data-role="reload" title="立即刷新">刷新</button>
      </div>
      <div class="rt-body" data-role="body"><div class="rt-empty">读取中…</div></div>
    </div>`;

  const bodyEl = host.querySelector('[data-role="body"]') as HTMLElement | null;
  const stampEl = host.querySelector('[data-role="stamp"]') as HTMLElement | null;
  const reloadBtn = host.querySelector('[data-role="reload"]') as HTMLElement | null;

  function worldRows(now: number, fromApi?: unknown): string {
    const injected = opts.getWorldRuntime ? opts.getWorldRuntime() : null;
    const snap = (injected ?? (fromApi && typeof fromApi === 'object' ? (fromApi as Record<string, unknown>) : null)) as
      | Record<string, any>
      | null;
    if (!snap) return '';
    const parts: string[] = [];
    if (typeof snap.startedAt === 'number' && snap.startedAt > 0) {
      parts.push(row('本次启动', fmtClock(snap.startedAt), fmtAgo(snap.startedAt, now)));
    }
    if (snap.cycle) {
      const c = snap.cycle;
      if (typeof c.lastEntryAt === 'number' && c.lastEntryAt > 0) {
        parts.push(row('节拍器·上次压摘要', fmtClock(c.lastEntryAt), fmtAgo(c.lastEntryAt, now)));
      }
      if (typeof c.lastPushAt === 'number' && c.lastPushAt > 0) {
        parts.push(row('节拍器·上次提醒', fmtClock(c.lastPushAt), fmtAgo(c.lastPushAt, now)));
      }
      if (typeof c.intervalSec === 'number') parts.push(row('节拍器·间隔', `${c.intervalSec} 秒`));
    }
    if (snap.review) {
      const r = snap.review;
      if (typeof r.lastAt === 'number' && r.lastAt > 0) {
        parts.push(row('复盘·上次复盘', fmtClock(r.lastAt), fmtAgo(r.lastAt, now)));
      }
      if (typeof r.lastPushAt === 'number' && r.lastPushAt > 0) {
        parts.push(row('复盘·上次提醒', fmtClock(r.lastPushAt), fmtAgo(r.lastPushAt, now)));
      }
      if (typeof r.intervalSec === 'number') parts.push(row('复盘·间隔', `${r.intervalSec} 秒`));
    }
    if (typeof snap.port === 'number' && snap.port > 0) {
      parts.push(row('星图服务', `127.0.0.1:${snap.port}`, snap.running === false ? '已停止' : '在跑'));
    }
    if (!parts.length) return '';
    return section('活着的部分（world 实时）', parts.join(''));
  }

  function render(): void {
    if (!bodyEl) return;
    const now = Date.now();
    if (errorText) {
      bodyEl.innerHTML = `<div class="rt-empty rt-err">${esc(errorText)}</div>`;
      return;
    }
    const p = payload;
    if (!p) {
      bodyEl.innerHTML = '<div class="rt-empty">读取中…</div>';
      return;
    }
    const blocks: string[] = [];

    blocks.push(worldRows(now, (p as Record<string, unknown>).world));

    // ① 入库
    const ent = p.entries ?? {};
    const entRows: string[] = [];
    entRows.push(row('总行数', fmtNum(ent.rows)));
    entRows.push(row('可见', fmtNum(ent.visible)));
    entRows.push(row('已合并(invalid)', fmtNum(ent.merged)));
    entRows.push(row('隐藏', fmtNum(ent.hidden)));
    if (ent.last && ent.last.t) {
      entRows.push(
        row('最近一条', `${fmtClock(Date.parse(String(ent.last.t)) || 0)} · ${REGION_LABEL[String(ent.last.region ?? '')] ?? String(ent.last.region ?? '')}`, String(ent.last.speaker ?? '')),
      );
    }
    blocks.push(section('入库（我看过/说过/见过的）', entRows.join('')));

    // ② 数据流动
    const recent = p.recent ?? [];
    if (recent.length) {
      const items = recent
        .slice(0, 20)
        .map((e) => {
          const region = String(e.region ?? '');
          const color = REGION_COLORS[region] ?? '#5d7089';
          const tMs = Date.parse(String(e.t ?? '')) || 0;
          return `<div class="rt-flow">
            <span class="rt-flow-badge" style="background:${color}">${esc(REGION_LABEL[region] ?? region)}</span>
            <span class="rt-flow-t">${esc(fmtClock(tMs))}</span>
            <span class="rt-flow-s">${esc(String(e.speaker ?? ''))}</span>
            <span class="rt-flow-x" title="${esc(String(e.text ?? ''))}">${esc(String(e.text ?? ''))}</span>
          </div>`;
        })
        .join('');
      blocks.push(section('数据流动（最近 20 条）', `<div class="rt-flows">${items}</div>`));
    }

    // ③ 见闻
    const seen = p.seen ?? {};
    const seenRows: string[] = [];
    seenRows.push(row('见闻条数', fmtNum(seen.count)));
    if (seen.bySource) {
      const parts = Object.entries(seen.bySource)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} ${v}`)
        .join(' · ');
      if (parts) seenRows.push(row('来源', parts));
    }
    if (seen.last && seen.last.ts) {
      seenRows.push(row('最近', `${String(seen.last.source ?? '')} · ${String(seen.last.what ?? '').slice(0, 30)}`));
    }
    blocks.push(section('见闻层', seenRows.join('')));

    // ④ 账本与状态文件
    const ledger = p.ledger ?? {};
    const ledgerRows: string[] = [];
    if (ledger.date) ledgerRows.push(row('对账日期', String(ledger.date)));
    if (ledger.entries) ledgerRows.push(row('entries 基线', `${fmtNum(ledger.entries.lines)} 行`, String(ledgerDot(ledger.entries.ok))));
    if (ledger.shihai) ledgerRows.push(row('识海 journal', `${fmtNum(ledger.shihai.lines)} 行`, String(ledgerDot(ledger.shihai.ok))));
    if (ledger.vectors) ledgerRows.push(row('向量', `${fmtNum(ledger.vectors.lines)} 行`));
    const files = p.files ?? {};
    const fileKeys = ['entries', 'edges', 'journal', 'seen', 'annotations'];
    const fileParts: string[] = [];
    for (const key of fileKeys) {
      const f = files[key];
      if (!f || !f.ok) continue;
      fileParts.push(
        `<span class="rt-file" title="${esc(String(f.mtimeIso ?? ''))}">${esc(key)} <b>${fmtNum(f.lines)}</b><i>${esc(fmtAgo(Number(f.mtime ?? 0), now))}</i></span>`,
      );
    }
    if (fileParts.length) ledgerRows.push(`<div class="rt-files">${fileParts.join('')}</div>`);
    blocks.push(section('账本与数据源', ledgerRows.join('')));

    // ⑤ 自检
    const sc = p.selfcheck ?? {};
    const scRows: string[] = [];
    scRows.push(row('自检结论', fmtNum(sc.count), 'fish_check(action="health")(action=audit) 汇总'));
    const latest = sc.latest ?? [];
    if (latest.length) {
      scRows.push(
        `<div class="rt-selfs">${latest
          .map(
            (s) =>
              `<div class="rt-self"><span class="rt-self-t">${esc(String(s.at ?? '').slice(5, 16))}</span><span class="rt-self-e">${esc(String(s.entryId ?? ''))}</span><span class="rt-self-x">${esc(String(s.text ?? ''))}</span></div>`,
          )
          .join('')}</div>`,
      );
    }
    blocks.push(section('自检运作', scRows.join('')));

    // ⑥ 账本（八格台账）
    const st = p.state ?? {};
    const stateRows: string[] = [];
    if (st.mind) stateRows.push(row('惦记（fish_want）', `${fmtNum(st.mind.count)} 条`, st.mind.due ? `${st.mind.due} 条到点` : ''));
    if (st.goals) stateRows.push(row('目标（fish_want(action="goal")）', `${fmtNum(st.goals.open)} 条未完成`));
    if (st.notes) stateRows.push(row('学习笔记（fish_note(action="learn")）', `${fmtNum(st.notes.count)} 条`));
    if (st.summaries) stateRows.push(row('感知摘要（fish_check(action="perceive")）', `${fmtNum(st.summaries.count)} 条`, String(st.summaries.lastAt ?? '').slice(5, 16)));
    blocks.push(section('八格台账', stateRows.join('')));

    // ⑦ 增量（这一轮新长出来的）
    const fresh = delta;
    if (fresh && (fresh.entries?.length || fresh.seen?.length)) {
      const n1 = fresh.entries?.length ?? 0;
      const n2 = fresh.seen?.length ?? 0;
      blocks.push(
        section(
          '这一轮新长出来的',
          row('新条目', `${n1} 条`) + row('新见闻', `${n2} 条`) + row('水位（maxT）', String(fresh.maxT ?? '')),
          `<span class="rt-live">实时</span>`,
        ),
      );
    }

    bodyEl.innerHTML = blocks.filter(Boolean).join('');
    if (stampEl) {
      stampEl.textContent = `${fmtClock(p.now ?? now)} 读取`;
    }
  }

  let reloadHandler: (() => void) | null = null;

  async function load(force = false): Promise<void> {
    if (destroyed || inFlight) return;
    if (!force && Date.now() - lastFetchAt < 2500) return;
    inFlight = true;
    lastFetchAt = Date.now();
    try {
      const raw = (await opts.fetchJson('/api/runtime')) as RuntimePayload;
      if (destroyed) return;
      payload = raw && typeof raw === 'object' ? raw : null;
      const d = (await opts.fetchJson(`/api/delta?since=${lastMaxT}`)) as DeltaPayload;
      if (destroyed) return;
      if (d && typeof d === 'object') {
        delta = d;
        const maxT = Number(d.maxT ?? 0);
        if (Number.isFinite(maxT) && maxT > lastMaxT) lastMaxT = maxT;
      }
      errorText = '';
    } catch (err) {
      if (destroyed) return;
      const message = err instanceof Error ? err.message : String(err);
      errorText = `运行状态读不到：${message}`;
      log(`[runtime] ${message}`);
    } finally {
      inFlight = false;
      if (!destroyed) render();
    }
  }

  if (reloadBtn) {
    reloadHandler = () => {
      void load(true);
    };
    reloadBtn.addEventListener('click', reloadHandler);
  }

  // 首帧先拿一次水位：避免第一轮把历史全算成「新长出来的」
  void (async (): Promise<void> => {
    try {
      const d = (await opts.fetchJson('/api/delta?since=0')) as DeltaPayload;
      if (destroyed) return;
      const maxT = Number(d?.maxT ?? 0);
      if (Number.isFinite(maxT) && maxT > 0) lastMaxT = maxT;
    } catch {
      if (destroyed) return;
      // 拿不到就按 0 起步，下一轮再对齐
    }
    if (destroyed) return;
    await load(true);
    if (destroyed) return;
    timer = window.setInterval(() => {
      void load(false);
    }, 10_000);
  })();

  render();

  return {
    refresh: (force = false): void => {
      if (destroyed) return;
      void load(force);
    },
    destroy: (): void => {
      if (destroyed) return;
      destroyed = true;
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      if (reloadBtn && reloadHandler && typeof reloadBtn.removeEventListener === 'function') {
        reloadBtn.removeEventListener('click', reloadHandler);
      }
      reloadHandler = null;
      if (bodyEl) bodyEl.innerHTML = '';
      if (stampEl) stampEl.textContent = '';
    },
    lastMaxT: (): number => lastMaxT,
  };
}

/** 面板样式（由 star.ts 注入到页面 <style> 里，避免重复定义） */
export const RUNTIME_PANEL_CSS = `
.rt-wrap{display:flex;flex-direction:column;gap:8px;font-size:12px;color:#cfe0f5}
.rt-head{display:flex;align-items:center;gap:8px;padding:2px 2px 6px}
.rt-title{font-size:13px;letter-spacing:.08em;color:#9fc4ea}
.rt-stamp{margin-left:auto;font-size:11px;color:#5d7089;font-variant-numeric:tabular-nums}
.rt-btn{background:rgba(90,140,200,.16);border:1px solid rgba(120,170,230,.28);color:#bcd6f2;border-radius:6px;padding:3px 9px;font-size:11px;cursor:pointer}
.rt-btn:hover{background:rgba(120,170,230,.28)}
.rt-body{display:flex;flex-direction:column;gap:10px}
.rt-sec{border:1px solid rgba(110,150,200,.16);border-radius:8px;padding:8px 10px;background:rgba(12,20,34,.55)}
.rt-sec-h{display:flex;align-items:center;gap:8px;font-size:11px;letter-spacing:.06em;color:#7fa3c9;margin-bottom:6px}
.rt-live{margin-left:auto;color:#5bd6a4;font-size:10px;border:1px solid rgba(91,214,164,.35);border-radius:999px;padding:0 6px}
.rt-row{display:flex;align-items:baseline;gap:8px;padding:2px 0;border-bottom:1px dashed rgba(110,150,200,.10)}
.rt-row:last-child{border-bottom:none}
.rt-k{color:#7d96b3;flex:0 0 auto;min-width:104px}
.rt-v{color:#dbe9f8;font-variant-numeric:tabular-nums}
.rt-h{margin-left:auto;color:#5d7089;font-size:11px}
.rt-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;vertical-align:middle}
.rt-flows{display:flex;flex-direction:column;gap:3px;max-height:230px;overflow:auto}
.rt-flow{display:flex;align-items:baseline;gap:6px;font-size:11px;line-height:1.45}
.rt-flow-badge{flex:0 0 auto;color:#0b1220;border-radius:4px;padding:0 5px;font-size:10px;font-weight:600}
.rt-flow-t{flex:0 0 auto;color:#6f8aa8;font-variant-numeric:tabular-nums}
.rt-flow-s{flex:0 0 auto;color:#93b4d6;max-width:70px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rt-flow-x{color:#c6d8ea;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rt-files{display:flex;flex-wrap:wrap;gap:6px;padding-top:6px}
.rt-file{font-size:10px;color:#7d96b3;border:1px solid rgba(110,150,200,.16);border-radius:5px;padding:1px 6px;display:flex;gap:4px;align-items:baseline}
.rt-file b{color:#cfe0f5;font-variant-numeric:tabular-nums}
.rt-file i{color:#5d7089;font-style:normal;font-size:9px}
.rt-selfs{display:flex;flex-direction:column;gap:3px;padding-top:4px}
.rt-self{display:flex;gap:6px;font-size:11px;line-height:1.45}
.rt-self-t{flex:0 0 auto;color:#6f8aa8;font-variant-numeric:tabular-nums}
.rt-self-e{flex:0 0 auto;color:#8fb6ff;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rt-self-x{color:#c6d8ea}
.rt-empty{color:#5d7089;font-size:12px;padding:8px 2px}
.rt-err{color:#e06a6a}
`;
