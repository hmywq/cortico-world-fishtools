/**
 * 鱼脑 · 现状（2026-10-30 简陋版，主人要"一页看完所有真实数据"）
 *
 * 设计约束（主人原话）：
 *   · 一页，三块：A 功能进度（表格）/ B 数据总览（表格）/ C 最后 20 条真实事件（纯文本）
 *   · 纯文本 + 表格：**无 canvas、无图表、无动画**（只有事件流每 10 秒追加）
 *   · 颜色**全部显式写死**，绝不 `inherit` —— 宿主是浅色主题时 inherit 会造成"黑底黑字"
 *   · 每个数字都能追到源文件（行尾「来源」列）
 *
 * 契约：`export default { panels: { status: { mount(ctx) } } }`；数据一律走 ctx.invoke('page', [])。
 */

// 显式配色（不继承宿主主题）
const C = {
  bg: '#0b0d10',
  text: '#e6e8eb',
  dim: '#9aa3ad',
  head: '#c9ced6',
  line: '#22262e',
  ok: '#4ade80',
  warn: '#fbbf24',
  bad: '#f87171',
  cell: '#14171c',
};

function h(tag, props = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'style') n.style.cssText = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v);
    else n.setAttribute(k, v);
  }
  for (const c of [].concat(kids)) {
    if (c === null || c === undefined) continue;
    n.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return n;
}

const TONE = { ok: C.ok, warn: C.warn, bad: C.bad, dim: C.dim };
/** 固定配色：容器根节点把颜色写死，子元素显式继承这一层（不是继承宿主） */
const ROOT_STYLE = `background:${C.bg};color:${C.text};font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:12px;`;

function table(headers, rows) {
  const t = h('table', {
    style: `width:100%;border-collapse:collapse;margin:6px 0 14px;table-layout:auto;color:${C.text};`,
  });
  const thead = h('thead');
  const trh = h('tr');
  for (const x of headers) {
    trh.append(h('th', {
      text: x,
      style: `text-align:left;padding:6px 8px;border-bottom:1px solid ${C.line};color:${C.head};font-weight:600;white-space:nowrap;`,
    }));
  }
  thead.append(trh);
  t.append(thead);
  const tb = h('tbody');
  for (const r of rows) {
    const tr = h('tr');
    for (const cell of r) {
      const isObj = cell && typeof cell === 'object';
      const text = isObj ? cell.text : cell;
      const style = isObj && cell.style ? cell.style : '';
      tr.append(h('td', {
        text: String(text ?? ''),
        style: `padding:5px 8px;border-bottom:1px solid ${C.line};vertical-align:top;color:${C.text};${style}`,
      }));
    }
    tb.append(tr);
  }
  t.append(tb);
  return t;
}

const statusPanel = {
  async mount(ctx) {
    const root = h('div', { class: 'ft-status', style: ROOT_STYLE });

    // 顶栏（显式配色）
    const at = h('span', { style: `color:${C.dim};`, text: '更新于 —' });
    const pauseBtn = h('button', {
      text: '暂停事件流',
      style: `background:${C.cell};color:${C.text};border:1px solid ${C.line};border-radius:4px;padding:3px 10px;cursor:pointer;font:inherit;`,
      onclick: () => {
        state.paused = !state.paused;
        pauseBtn.textContent = state.paused ? '继续事件流' : '暂停事件流';
      },
    });
    const refreshBtn = h('button', {
      text: '刷新',
      style: `background:${C.cell};color:${C.text};border:1px solid ${C.line};border-radius:4px;padding:3px 10px;cursor:pointer;font:inherit;`,
      onclick: () => load(),
    });
    // 2026-10-31（主人要 3D 前端）：入口放这里——面板里一个显眼按钮，点开独立网页星图。
    const starBtn = h('button', {
      text: '打开 3D 星图 ↗',
      style: `background:${C.ok};color:#04140a;border:1px solid ${C.ok};border-radius:4px;padding:3px 12px;cursor:pointer;font:inherit;font-weight:700;`,
      onclick: async () => {
        if (starBtn.disabled) return;
        starBtn.disabled = true;
        try {
          const url = await ctx.invoke('star', []);
          if (url) window.open(url, '_blank', 'noopener');
          else starBtn.textContent = '星图服务未起（看日志）';
        } catch (err) {
          starBtn.textContent = '星图打不开';
        } finally {
          starBtn.disabled = false;
        }
      },
    });
    const head = h('div', { style: 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:8px;' }, [
      h('span', { text: '鱼脑 · 现状', style: `color:${C.head};font-size:15px;font-weight:600;` }),
      at,
      starBtn,
      pauseBtn,
      refreshBtn,
    ]);
    root.append(head);

    const secA = h('div');
    const secB = h('div');
    const secC = h('div');
    root.append(
      h('h3', { text: 'A. 功能进度', style: `color:${C.head};font-size:13px;margin:10px 0 0;` }), secA,
      h('h3', { text: 'B. 数据总览', style: `color:${C.head};font-size:13px;margin:10px 0 0;` }), secB,
      h('h3', { text: 'C. 最后 20 条真实事件', style: `color:${C.head};font-size:13px;margin:10px 0 0;` }), secC,
    );

    const state = { paused: false, events: [], timer: null, evTimer: null };

    const renderA = (caps) => {
      secA.replaceChildren(table(['能力', '状态', '真实证据'], caps.map((c) => ([
        { text: c.name, style: `color:${C.text};` },
        { text: c.state, style: `color:${TONE[c.tone] || C.text};white-space:nowrap;` },
        { text: c.evidence, style: `color:${C.dim};` },
      ]))));
    };
    const renderB = (rows) => {
      secB.replaceChildren(table(['项目', '值', '来源'], rows.map((r) => ([
        { text: r.k, style: `color:${C.text};white-space:nowrap;` },
        { text: r.v, style: `color:${TONE[r.tone] || C.text};` },
        { text: r.source, style: `color:${C.dim};` },
      ]))));
    };
    const renderC = () => {
      const list = h('div', { style: `border:1px solid ${C.line};border-radius:4px;padding:6px 8px;background:${C.cell};` });
      if (!state.events.length) {
        list.append(h('div', { text: '还没有事件（等下一轮归档/召回）。', style: `color:${C.dim};` }));
      }
      for (const ev of state.events) {
        list.append(h('div', { style: 'display:flex;gap:10px;padding:2px 0;' }, [
          h('span', { text: String(ev.at || '').slice(11, 19), style: `color:${C.dim};white-space:nowrap;` }),
          h('span', { text: ev.kind, style: `color:${ev.kind.includes('空手') ? C.warn : C.ok};white-space:nowrap;min-width:74px;` }),
          h('span', { text: ev.text, style: `color:${C.text};flex:1 1 auto;` }),
          h('span', { text: ev.source, style: `color:${C.dim};white-space:nowrap;` }),
        ]));
      }
      secC.replaceChildren(list);
    };

    const load = async () => {
      refreshBtn.setAttribute('disabled', 'disabled');
      try {
        const d = await ctx.invoke('page', []);
        renderA((d && d.capabilities) || []);
        renderB((d && d.overview) || []);
        if (!state.paused) state.events = (d && d.events) || [];
        renderC();
        at.textContent = `更新于 ${new Date().toLocaleTimeString()}`;
      } catch (err) {
        secA.replaceChildren(h('div', { text: `读取失败：${err && err.message ? err.message : err}`, style: `color:${C.bad};` }));
      } finally {
        refreshBtn.removeAttribute('disabled');
      }
    };

    await load();
    state.timer = setInterval(load, 30000);
    state.evTimer = setInterval(async () => {
      if (state.paused) return;
      try {
        const d = await ctx.invoke('page', []);
        state.events = (d && d.events) || [];
        renderC();
      } catch {
        /* 拉不到就保持上一屏 */
      }
    }, 10000);
    return () => {
      if (state.timer) clearInterval(state.timer);
      if (state.evTimer) clearInterval(state.evTimer);
    };
  },
};

export default { panels: { status: statusPanel } };
