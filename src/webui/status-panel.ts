/**
 * 鱼脑 · 现状（沿用原单页；N6 仅公开宿主允许的运行状态）
 *
 * 设计约束（主人原话）：
 *   · 一页，三块：A 运行与职责（表格）/ B 状态总览（表格）/ C 数据边界（纯文本）
 *   · 纯文本 + 表格：**无 canvas、无图表、无动画**；只做只读状态刷新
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
      text: '暂停自动刷新',
      style: `background:${C.cell};color:${C.text};border:1px solid ${C.line};border-radius:4px;padding:3px 10px;cursor:pointer;font:inherit;`,
      onclick: () => {
        state.paused = !state.paused;
        pauseBtn.textContent = state.paused ? '继续自动刷新' : '暂停自动刷新';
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
          if (url?.startsWith('#provider/')) window.location.hash = url;
          else if (url?.startsWith('/#provider/')) window.location.hash = url.slice(1);
          else if (url) window.open(url, '_blank', 'noopener');
          else starBtn.textContent = '星图暂不可用';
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
    const identity = h('div', { class: 'ft-candidate' });
    root.append(identity);

    const secA = h('div');
    const secB = h('div');
    const secC = h('div');
    root.append(
      h('h3', { text: 'A. 运行与职责', style: `color:${C.head};font-size:13px;margin:10px 0 0;` }), secA,
      h('h3', { text: 'B. 数据总览', style: `color:${C.head};font-size:13px;margin:10px 0 0;` }), secB,
      h('h3', { text: 'C. 数据边界', style: `color:${C.head};font-size:13px;margin:10px 0 0;` }), secC,
    );
    ctx.root.append(root);

    const state = { paused: false, disposed: false, timer: null, candidate: null };
    const renderIdentity = (data) => {
      const candidate = data?.candidate ?? state.candidate;
      const runtime = data && data.runtime;
      const phase = { active: '运行中', handoff: '交接中', draining: '停止收尾中', inactive: '未运行' };
      const field = (key) => typeof candidate?.[key] === 'string' && candidate[key] ? candidate[key] : '未知';
      const runtimeStatus = runtime?.mode === 'integrated' && phase[runtime.phase]
        ? `宿主运行：${phase[runtime.phase]} · 集成模式`
        : '宿主运行：未知';
      identity.replaceChildren(
        h('div', { text: `鱼脑候选：${field('target')} · ${field('batch')} · v${field('packageVersion')} · ${field('deployment')} · ${field('readiness')}` }),
        h('div', { text: runtimeStatus }),
      );
    };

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
    secC.append(h('div', { text: '此页只读取宿主允许公开的运行状态；不读取对话历史、私有路径或其他场子的资料，也不估算 Coo 的情绪。', style: `color:${C.dim};` }));

    const load = async () => {
      if (state.disposed || ctx.signal?.aborted) return;
      refreshBtn.setAttribute('disabled', 'disabled');
      try {
        const d = await ctx.invoke('page', []);
        if (state.disposed || ctx.signal?.aborted) return;
        state.candidate = d?.candidate ?? null;
        renderIdentity(d);
        renderA((d && d.capabilities) || []);
        renderB((d && d.overview) || []);
        at.textContent = `更新于 ${new Date().toLocaleTimeString()}`;
      } catch {
        if (!state.disposed && !ctx.signal?.aborted) {
          renderIdentity({ candidate: state.candidate, runtime: null });
          secA.replaceChildren(h('div', { text: '读取失败，暂时无法获取运行状态。', style: `color:${C.bad};` }));
          secB.replaceChildren(h('div', { text: '本次运行状态未知，请刷新后查看。', style: `color:${C.dim};` }));
        }
      } finally {
        if (!state.disposed && !ctx.signal?.aborted) refreshBtn.removeAttribute('disabled');
      }
    };

    renderIdentity(null);
    await load();
    if (!ctx.signal?.aborted) state.timer = setInterval(() => { if (!state.paused) void load(); }, 30000);
    return () => {
      state.disposed = true;
      if (state.timer) clearInterval(state.timer);
    };
  },
};

export default statusPanel;


