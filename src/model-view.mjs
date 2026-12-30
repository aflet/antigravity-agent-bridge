import { t, isEnglish } from './i18n.mjs';
import { effortOptions, recommendEffort } from './effort-options.mjs';
import { effortAdvice, effortPlaceholder } from './effort-view.mjs';

export const inheritedModel = '@inherit';

const levelNames = new Map([
  ['none', '无'], ['minimal', '极低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '超高'], ['max', '最大'], ['thinking', '思考'],
]);

export function levelLabel(id) {
  return !isEnglish() && levelNames.has(id) ? levelNames.get(id) + '（' + id + '）' : id;
}

// Persist the exact CLI selection as one value so queued jobs and retries keep it.
export function modelPicker({ project = false, scope: requestedScope, onChange } = {}) {
  const scope = requestedScope ?? (project ? 'project' : 'execution');
  const scoped = scope !== 'execution';
  const conversationScope = scope === 'conversation' || scope === 'session';
  const prefix = scoped ? scope + '-' : 'execution-';
  const field = (name) => document.getElementById(prefix + (name === 'id' && conversationScope ? 'model-id' : name));
  const inheritModelLabel = () => conversationScope
    ? t('继承上级模型', 'Inherit from project or global')
    : t('继承全局模型', 'Inherit global model');
  const inheritEffortLabel = () => conversationScope
    ? t('继承上级等级', 'Inherit effort from project or global')
    : t('继承全局等级', 'Inherit global effort');
  const model = field('model');
  const level = field('variant');
  let catalog = { models: [] };
  let hasLevels = false;
  let switchedFrom;

  function describe(selection, names = catalog.names) {
    if (!selection) return t('跟随 OpenCode 默认', 'OpenCode default');
    const name = names?.[selection.split('#', 1)[0]];
    return name ? name + ' · ' + selection : selection;
  }

  function showSelection() {
    const id = model.value;
    const name = catalog.names?.[id];
    const slash = id.indexOf('/');
    model.dataset.named = String(Boolean(name));
    field('selection').hidden = !name;
    field('name').textContent = name || '';
    field('provider').textContent = name ? id.slice(0, slash) : '';
    field('id').textContent = name ? id.slice(slash) : '';
    model.title = name ? describe(id) : '';
  }

  function setDisabled(disabled) {
    model.disabled = disabled;
    level.disabled = disabled || !hasLevels;
  }

  function showLevels(saved = '') {
    const available = model.value && model.value !== inheritedModel
      ? effortOptions('opencode', catalog, model.value) ?? [] : [];
    const previous = saved || switchedFrom;
    const next = recommendEffort(available, previous);
    const suggested = previous !== next ? next : '';
    hasLevels = available.length > 0 || Boolean(saved);
    let label = t('模型默认', 'Model default');
    if (model.value === inheritedModel) label = inheritEffortLabel();
    else if (!model.value) label = t('请先选择执行模型', 'Select a model first');
    else if (!hasLevels) label = t('模型默认（未提供其他等级）', 'Model default (no other levels)');
    if (suggested && !saved) label += t(' · 推荐 ', ' · Recommended ') + levelLabel(suggested);
    const options = available.map(id => new Option(levelLabel(id) +
      (id === suggested ? t(' · 推荐', ' · Recommended') : ''), id));
    const note = field('variant-note');
    const needsChoice = Boolean(saved && !available.includes(saved));
    if (needsChoice) options.push(effortPlaceholder(saved));
    note.textContent = needsChoice ? effortAdvice(levelLabel(saved), suggested ? levelLabel(suggested) : label) : '';
    note.hidden = !needsChoice;
    level.replaceChildren(new Option(label, ''), ...options);
    level.value = saved;
    setDisabled(model.disabled);
  }

  function render(selection, choices = catalog) {
    catalog = choices;
    const [base, variant] = selection.split('#');
    if (model.value !== base) switchedFrom = undefined;
    const ids = new Set(catalog.models);
    if (base && base !== inheritedModel) ids.add(base);
    const options = [new Option(describe(''), '')];
    if (scoped) options.unshift(new Option(inheritModelLabel(), inheritedModel));
    model.replaceChildren(...options, ...Array.from(ids, (id) => new Option(describe(id), id)));
    model.value = base;
    showSelection();
    showLevels(variant);
  }

  function value() {
    return level.value ? model.value + '#' + level.value : model.value;
  }

  model.addEventListener('change', () => {
    switchedFrom = level.value;
    showSelection();
    showLevels();
    return onChange?.(value());
  });
  level.addEventListener('change', () => {
    switchedFrom = undefined;
    showLevels(level.value);
    return onChange?.(value());
  });
  return { render, value, setDisabled, describe, relocalize: () => render(value() || '') };
}
