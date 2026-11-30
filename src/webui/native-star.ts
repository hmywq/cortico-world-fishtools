import { banner, button, element, icons, type Context } from './native-panel-elements.ts';
import { createElement } from 'lucide';
import { categories, mountScene, type Category, type Link, type Point } from './native-star-scene.ts';

type Filter = Category | 'all';
type Graph = { scope: 'owner'; items: Point[]; links: Link[]; counts: Record<Category | 'total', number>; more: boolean };
const filters: Array<readonly [Filter, string]> = [['all', '全部记忆'], ...Object.entries(categories).map(
  ([key, value]) => [key as Category, value.title] as const)];
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' });
const formatTime = (raw: string | null) => raw && Number.isFinite(Date.parse(raw)) ? time.format(new Date(raw)) : '时间未知';

export default {
  mount(ctx: Context) {
    const root = element('section', 'ft-native ft-star');
    const refresh = button('刷新星图', 'RefreshCw', { compact: true });
    const toolbar = element('form', 'ft-star-toolbar');
    const search = element('input', 'ft-text');
    search.type = 'search';
    search.maxLength = 180;
    search.placeholder = '搜索记忆';
    search.setAttribute('aria-label', '搜索记忆');
    const queryWrap = element('div', 'ft-search-wrap');
    queryWrap.append(createElement(icons.Search, { width: 16, height: 16, 'aria-hidden': 'true' }), search);
    const date = element('input', 'ft-text ft-date');
    date.type = 'date';
    date.setAttribute('aria-label', '按日期筛选');
    const submit = button('搜索', 'Search', { type: 'submit' });
    toolbar.append(queryWrap, date, submit);
    const kinds = element('div', 'ft-kinds');
    kinds.setAttribute('role', 'group');
    kinds.setAttribute('aria-label', '记忆类型');
    const kindButtons = new Map(filters.map(([kind, title]) => {
      const control = button(title);
      if (kind !== 'all') {
        control.dataset.kind = kind;
        control.prepend(element('span', 'ft-kind-dot'));
      }
      kinds.append(control);
      return [kind, control] as const;
    }));
    const state = element('p', 'ft-panel-message', '正在读取星图…');
    state.setAttribute('role', 'status');
    const retry = button('重试', 'RefreshCw');
    retry.hidden = true;
    const stage = element('div', 'ft-night-sky');
    stage.hidden = true;
    const zoomIn = button('放大星图', 'Plus', { compact: true });
    const zoomOut = button('缩小星图', 'Minus', { compact: true });
    const reset = button('重置视角', 'Maximize', { compact: true });
    const sceneCommands = element('div', 'ft-scene-commands');
    sceneCommands.append(zoomIn, zoomOut, reset);
    stage.append(sceneCommands);
    const fallback = element('p', 'ft-panel-message', '此设备无法显示 3D 星图。');
    fallback.hidden = true;
    const results = element('div', 'ft-star-results');
    results.hidden = true;
    const records = element('section', 'ft-star-records');
    const list = element('ul', 'ft-star-list');
    const listTitle = element('h3', undefined, '当前记录');
    records.append(listTitle, list);
    const detail = element('article', 'ft-star-detail');
    const detailTitle = element('h3', undefined, '记忆详情');
    const body = element('div', 'ft-star-details-body');
    detail.append(detailTitle, body);
    results.append(records, detail);
    root.append(banner('记忆星图', refresh), toolbar, kinds, state, retry, fallback, stage, results);
    ctx.root.append(root);

    const listen = { signal: ctx.signal };
    let scene: ReturnType<typeof mountScene> | undefined;
    let sceneUnavailable = false, disposed = false, version = 0;
    let graph: Graph | undefined;
    let selected: string | undefined, category: Filter = 'all';
    const actions = new Map<string, HTMLButtonElement>();
    const setMessage = (text: string, tone = '') => { state.textContent = text; state.dataset.tone = tone; };
    const select = (id: string | undefined, reveal: boolean) => {
      const point = graph?.items.find(candidate => candidate.id === id);
      selected = point?.id;
      for (const [id, action] of actions) action.setAttribute('aria-pressed', String(id === selected));
      scene?.select(selected);
      body.replaceChildren();
      if (point) {
        const title = element('div', 'ft-detail-label', point.label);
        const meta = element('p', 'ft-detail-meta', categories[point.category].title + ' · ' + formatTime(point.time));
        const excerpt = element('p', 'ft-excerpt', point.excerpt);
        body.append(title, meta, excerpt);
        if (reveal && matchMedia('(max-width: 700px)').matches) {
          detail.scrollIntoView({ block: 'nearest' });
        }
      } else {
        body.append(element('p', 'ft-detail-meta', '未选择记录'));
      }
    };
    const render = (value: Graph) => {
      graph = value;
      list.replaceChildren();
      actions.clear();
      if (value.items.length === 0) {
        stage.hidden = results.hidden = fallback.hidden = true;
        scene?.setGraph([], []);
        setMessage('没有符合条件的记忆。');
      } else {
        setMessage('显示 ' + value.items.length.toLocaleString('zh-CN') + ' / '
          + value.counts[category === 'all' ? 'total' : category].toLocaleString('zh-CN') + ' 条'
          + (value.more ? ' · 已达单次显示上限' : ''));
        results.hidden = false;
        for (const point of value.items) {
          const item = element('li');
          const action = element('button', 'ft-record');
          action.type = 'button';
          action.dataset.kind = point.category;
          action.append(element('span', 'ft-kind-dot'), element('span', 'ft-record-label', point.label));
          action.addEventListener('click', () => select(point.id, true));
          actions.set(point.id, action);
          item.append(action);
          list.append(item);
        }
        stage.hidden = sceneUnavailable;
        if (!scene && !sceneUnavailable) {
          try { scene = mountScene(stage, id => select(id, true)); }
          catch { sceneUnavailable = true; }
        }
        stage.hidden = fallback.hidden = false;
        stage.hidden = sceneUnavailable;
        fallback.hidden = !sceneUnavailable;
        scene?.setGraph(value.items, value.links);
        select(selected);
      }
      for (const [filter, control] of kindButtons) {
        control.lastElementChild!.textContent = filters.find(([key]) => key === filter)![1] + ' ' + (
          filter === 'all' ? value.counts.total : value.counts[filter]
        ).toLocaleString('zh-CN');
      }
    };
    const paintFilters = () => {
      for (const [kind, control] of kindButtons) control.setAttribute('aria-pressed', String(category === kind));
    };
    const load = async () => {
      const request = ++version;
      const current = () => request === version && !disposed && !ctx.signal.aborted;
      paintFilters();
      root.setAttribute('aria-busy', 'true');
      setMessage('正在读取星图…');
      retry.hidden = true;
      stage.hidden = results.hidden = fallback.hidden = true;
      try {
        const value = await ctx.invoke<Graph>('graph', [{ query: search.value.trim(), kind: category, day: date.value }]);
        if (!current()) return;
        if (value?.scope !== 'owner' || !Array.isArray(value.items) || !Array.isArray(value.links) || !value.counts) {
          throw new Error('Invalid graph response');
        }
        render(value);
      } catch {
        if (!current()) return;
        graph = undefined;
        actions.clear();
        list.replaceChildren();
        body.replaceChildren();
        scene?.setGraph([], []);
        stage.hidden = results.hidden = fallback.hidden = true;
        setMessage('暂时无法读取星图。', 'error');
        retry.hidden = false;
      } finally {
        if (current()) root.setAttribute('aria-busy', 'false');
      }
    };

    toolbar.addEventListener('submit', event => { event.preventDefault(); void load(); }, listen);
    date.addEventListener('change', () => void load(), listen);
    refresh.addEventListener('click', () => void load(), listen);
    retry.addEventListener('click', () => void load(), listen);
    zoomIn.addEventListener('click', () => scene?.zoom(0.82), listen);
    zoomOut.addEventListener('click', () => scene?.zoom(1.22), listen);
    reset.addEventListener('click', () => scene?.reset(), listen);
    for (const [kind, control] of kindButtons) control.addEventListener('click', () => { category = kind; void load(); }, listen);
    void load();
    return () => { disposed = true; scene?.dispose(); };
  },
};
