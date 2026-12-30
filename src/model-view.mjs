import { t, isEnglish } from './i18n.mjs';
import { effortCorrection, effortOptions, recommendEffort } from './effort-options.mjs';
import { effortAdvice } from './effort-view.mjs';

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
  let preference = '';
  let shown = '';
  let parent = '';
  let correction;

  function effectiveSelection(selection) {
    if (!selection) return selection;
    const [id, saved] = selection.split('#');
    const effective = recommendEffort(effortOptions('opencode', catalog, id), saved);
    return effective ? id + '#' + effective : id;
  }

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
    const inheriting = model.value === inheritedModel;
    const [id, inherited = ''] = inheriting ? parent.split('#') : [model.value];
    const levels = id ? effortOptions('opencode', catalog, id) : undefined;
    const active = inheriting ? inherited : saved;
    const effective = recommendEffort(levels, active);
    correction = effortCorrection('opencode', id, active, levels);
    const fallback = effective !== active;
    preference = saved;
    hasLevels = !inheriting && (Boolean(levels?.length) || Boolean(saved));
    let label = t('模型默认', 'Model default');
    if (inheriting) label = inheritEffortLabel() + (effective ? ' · ' + levelLabel(effective) : '');
    else if (!model.value) label = t('请先选择执行模型', 'Select a model first');
    else if (!hasLevels) label = t('模型默认（未提供其他等级）', 'Model default (no other levels)');
    const choices = inheriting ? [] : levels ?? (saved ? [saved] : []);
    const options = choices.map(id => new Option(levelLabel(id), id));
    const note = field('variant-note');
    note.textContent = fallback ? effortAdvice(levelLabel(active),
      effective ? levelLabel(effective) : t('模型默认', 'Model default'), inheriting) : '';
    note.hidden = !fallback;
    level.replaceChildren(new Option(label, ''), ...options);
    shown = inheriting ? '' : effective;
    level.value = shown;
    setDisabled(model.disabled);
  }

  function render(selection, choices = catalog) {
    catalog = choices;
    const [base, variant] = selection.split('#');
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
    // Retain the original until a successful write is acknowledged.
    const saved = level.value === shown ? preference : level.value;
    return saved ? model.value + '#' + saved : model.value;
  }

  model.addEventListener('change', () => {
    const offered = effortOptions('opencode', catalog, model.value);
    showSelection();
    showLevels(offered?.length ? recommendEffort(offered, preference) : '');
    return onChange?.(value());
  });
  level.addEventListener('change', () => {
    showLevels(level.value);
    return onChange?.(value());
  });
  function inherit(selection) {
    parent = selection || '';
    if (model.value === inheritedModel) showLevels();
  }

  function unavailable() {
    // Keep model names after a failed refresh, but don't save a stale fallback.
    render(value(), { ...catalog, variants: undefined });
  }

  return { render, value, inherit, effectiveSelection, setDisabled, describe, unavailable, correction: () => correction,
    relocalize: () => render(value() || '') };
}
