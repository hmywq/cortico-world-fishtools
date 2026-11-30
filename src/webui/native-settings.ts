import { banner, button, element, type Context } from './native-panel-elements.ts';

const group = 'world:fishtools.native';
const prefix = 'worlds.fishtools.native.';
const min = 600, max = 6000;
type Values = { automaticRecall: boolean; background: boolean; starLimit: number };

function committedValues(payload: { config?: Values } | null): Values {
  const saved = payload?.config;
  if (typeof saved?.automaticRecall !== 'boolean' || typeof saved.background !== 'boolean'
    || !Number.isInteger(saved.starLimit) || saved.starLimit < min || saved.starLimit > max) {
    throw new Error('Invalid settings response');
  }
  return saved;
}

function row(id: string, title: string, description: string, control: HTMLInputElement) {
  const label = element('label', 'ft-setting-title', title);
  label.htmlFor = id;
  const copy = element('div', 'ft-setting-copy');
  copy.append(label, element('p', 'ft-setting-hint', description));
  control.id = id;
  const item = element('div', 'ft-setting-row');
  item.append(copy, control);
  return item;
}

function toggle() {
  const input = element('input', 'ft-toggle');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  return input;
}

export default {
  mount(ctx: Context) {
    const root = element('section', 'ft-native ft-settings');
    const state = element('p', 'ft-panel-message', '正在读取设置…');
    state.setAttribute('role', 'status');
    const form = element('form');
    form.noValidate = true;
    form.hidden = true;
    const recall = toggle(), background = toggle();
    const limit = element('input', 'ft-number');
    limit.type = 'number';
    limit.min = String(min);
    limit.max = String(max);
    limit.step = '1';
    limit.inputMode = 'numeric';
    const error = element('p', 'ft-field-error');
    error.id = 'ft-star-limit-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    limit.setAttribute('aria-describedby', error.id);
    const memorySection = element('section', 'ft-setting-section');
    memorySection.append(element('h3', undefined, '记忆'),
      row('ft-recall', '回答前自动回想', '依据当前会话权限，从新版资料中查找相关记忆。', recall),
      row('ft-background', '后台提炼和去重', '从新版原文中整理明确的偏好、约定和进展。', background));
    const starSection = element('section', 'ft-setting-section');
    starSection.append(element('h3', undefined, '星图'),
      row('ft-star-limit', '星图显示数量', '画布显示全景样本；星系规模按真实记忆总量布局。', limit), error);
    const retry = button('重新读取', 'RefreshCw');
    retry.hidden = true;
    const reset = button('撤销修改', 'RotateCcw');
    const save = button('保存设置', 'Save', { type: 'submit', primary: true });
    const actions = element('div', 'ft-actions');
    actions.append(reset, save);
    form.append(memorySection, starSection, actions);
    root.append(banner('鱼脑设置'), state, retry, form);
    ctx.root.append(root);

    let baseline: Values | undefined;
    let pending = false, disposed = false;
    const active = () => !disposed && !ctx.signal.aborted;
    const changed = () => !!baseline && (recall.checked !== baseline.automaticRecall
      || background.checked !== baseline.background || limit.value !== String(baseline.starLimit));
    const guard = ctx.guardLeave(() => pending ? '正在保存鱼脑设置。' : changed() ? '鱼脑设置还有未保存的修改。' : null);
    const message = (text: string, tone = '') => { state.textContent = text; state.dataset.tone = tone; };
    const loadSaved = async () => committedValues(await ctx.invoke<{ config?: Values }>('state', []));
    const clearError = () => { error.hidden = true; limit.removeAttribute('aria-invalid'); };
    const apply = (values: Values) => {
      baseline = values;
      recall.checked = values.automaticRecall;
      background.checked = values.background;
      limit.value = String(values.starLimit);
      clearError();
    };
    const sync = () => {
      for (const field of [recall, background, limit]) field.disabled = pending;
      save.disabled = reset.disabled = pending || !changed();
      form.setAttribute('aria-busy', String(pending));
    };
    const load = async () => {
      form.hidden = retry.hidden = true;
      message('正在读取设置…');
      try {
        const values = await loadSaved();
        if (!active()) return;
        apply(values);
        sync();
        message('设置已加载');
        form.hidden = false;
      } catch {
        if (!active()) return;
        message('暂时无法读取设置。', 'error');
        retry.hidden = false;
      }
    };

    retry.addEventListener('click', () => void load(), { signal: ctx.signal });
    reset.addEventListener('click', () => {
      if (!baseline) return;
      apply(baseline);
      sync();
      message('已撤销修改');
    }, { signal: ctx.signal });
    form.addEventListener('input', () => {
      clearError();
      message(changed() ? '有未保存的修改' : '暂无修改');
      sync();
    }, { signal: ctx.signal });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (pending || !changed()) return;
      const count = limit.valueAsNumber;
      if (!Number.isInteger(count) || count < min || count > max) {
        error.textContent = '请输入 600 至 6,000 之间的整数。';
        error.hidden = false;
        limit.setAttribute('aria-invalid', 'true');
        limit.focus();
        return;
      }
      const draft = { automaticRecall: recall.checked, background: background.checked, starLimit: count };
      const patch: Record<string, boolean | number> = {};
      for (const key of Object.keys(draft) as Array<keyof Values>) {
        if (draft[key] !== baseline?.[key]) patch[prefix + key] = draft[key];
      }
      // The browser can return an equivalent integer such as 8e1. Don't write an empty patch.
      if (!Object.keys(patch).length && baseline) { apply(baseline); sync(); message('暂无修改'); return; }
      pending = true;
      sync();
      message('正在保存…');
      let wrote = false;
      try {
        await ctx.setConfig(group, patch);
        wrote = true;
        const values = await loadSaved();
        if (!active()) return;
        const verified = Object.keys(patch).every(path => values[path.slice(prefix.length) as keyof Values] === patch[path]);
        if (verified) {
          apply(values);
          message('已保存', 'ok');
        } else {
          baseline = values;
          message('回读的设置与本页不同，修改仍在本页。', 'error');
        }
      } catch {
        if (active()) message(wrote ? '已提交，但暂时无法确认保存结果。' : '保存失败，修改仍在本页。', 'error');
      } finally {
        pending = false;
        if (active()) sync();
      }
    }, { signal: ctx.signal });
    void load();
    return () => { disposed = true; guard.dispose(); };
  },
};
