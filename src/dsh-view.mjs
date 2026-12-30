import { t, isEnglish } from './i18n.mjs';
import { describeHarness as describeZh, harnessLevels as levels } from './engines.mjs';
import { dshModelPicker } from './dsh-model-view.mjs';
import { effortOptions, recommendEffort } from './effort-options.mjs';
import { effortAdvice, effortPlaceholder } from './effort-view.mjs';

const chooseMarker = '@choose';
const zh = { off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大' };
// Older Harness catalogs omit model capabilities. Keep their previous choices.
const legacyLevels = ['off', 'low', 'high', 'max'];
const inheritMarker = '@inherit';
const followHarness = () => t('跟随 Harness', 'Harness default');
const effortLabel = (value) => Object.hasOwn(levels, value)
  ? t(zh[value] + '（' + levels[value] + '）', levels[value]) : followHarness();
const teamLabel = value => value ? t('开启', 'On') : t('关闭', 'Off');

export function describeHarness(item) {
  if (!isEnglish()) return describeZh(item);
  const { dshModel, dshEffort, dshTeam } = item;
  return [dshModel || 'Harness default model', dshEffort && 'Reasoning ' + effortLabel(dshEffort),
    dshTeam != null && 'Team ' + teamLabel(dshTeam)].filter(Boolean).join(' · ');
}

// Each field is independently nullable. In particular, false explicitly disables teams.
export function dshSelection({ dshModel = null, dshEffort = null, dshTeam = null } = {}) {
  return { dshModel: dshModel ?? null, dshEffort: dshEffort ?? null, dshTeam: dshTeam ?? null };
}

export function sameDsh(a, b) {
  return a.dshModel === b.dshModel && a.dshEffort === b.dshEffort && a.dshTeam === b.dshTeam;
}

export function dshPicker(scope, onChange, request) {
  const byId = (id) => document.getElementById(scope + '-dsh-' + id);
  let nativeTeam = false;
  const model = dshModelPicker(scope, request, changeModel, enabled => {
    nativeTeam = enabled;
    if (team == null && defaults?.dshTeam == null) {
      toggle.checked = enabled;
      if (scoped) onChange();
    }
  }, renderEffort);
  const container = byId('note');
  const effort = byId('effort');
  const toggle = byId('team');
  const scoped = scope !== 'execution';
  const conversationScope = scope === 'conversation' || scope === 'session';
  const inheritLabel = () => conversationScope ? t('继承上级', 'Inherit') : t('继承全局', 'Inherit');
  const resetTeam = scoped ? byId('team-default') : null;
  let team, defaults, offered, lastRender, switchedFrom;
  let selected = null;
  let locked = true;
  let loading = false;

  function effortControls() {
    const noProjectChoice = scope === 'project' && recommendEffort(offered, defaults?.dshEffort) !== defaults?.dshEffort;
    effort.disabled = locked || loading || (offered?.length === 0 && (noProjectChoice || (!selected && !defaults?.dshEffort)));
  }

  // The saved value lives in selected. A placeholder must never become a
  // saved override, or make the recommendation look like the active level.
  function renderEffort(catalog, id, pending) {
    offered = effortOptions('dsh', catalog, id);
    loading = pending;
    effortControls();
    const inherited = defaults?.dshEffort;
    const active = selected ?? inherited;
    const adjusted = switchedFrom && recommendEffort(offered, switchedFrom) === active && switchedFrom !== active;
    const previous = adjusted ? switchedFrom : active;
    const recommended = recommendEffort(offered, previous);
    const invalid = previous !== recommended;
    const needsChoice = invalid && !adjusted;
    const key = [isEnglish(), offered?.join('/') ?? '?', Boolean(defaults), inherited, selected, previous].join('|');
    if (key !== lastRender) {
      lastRender = key;
      const follow = new Option(followHarness(), conversationScope ? inheritMarker : '');
      if (defaults) follow.textContent = inheritLabel() + ' · ' + effortLabel(inherited);
      const options = [];
      if (needsChoice) options.push(effortPlaceholder(chooseMarker));
      if (recommendEffort(offered, inherited) === inherited) options.push(follow);
      if (conversationScope) options.push(new Option(t('跟随 Harness 默认', 'Harness default'), 'default'));
      const choices = new Set(offered ?? legacyLevels);
      if (!offered && selected && selected !== 'default') choices.add(selected);
      for (const level of choices) {
        const hint = needsChoice && recommended === level ? t(' · 推荐', ' · Recommended') : '';
        options.push(new Option(effortLabel(level) + hint, level));
      }
      effort.replaceChildren(...options);
    }
    effort.value = needsChoice ? chooseMarker : selected ?? (conversationScope ? inheritMarker : '');
    if (adjusted) return t('当前 Harness 模型配置未列出 ', 'This Harness model profile does not list ') + effortLabel(previous) +
      t('，已选择推荐等级 ', '. Selected the recommended level ') + effortLabel(recommended) + t('。', '.');
    if (needsChoice && scope === 'project' && !offered.length && recommendEffort(offered, inherited) !== inherited) {
      return t('当前模型只提供默认推理等级。请将全局推理等级改为跟随 Harness，或更换项目模型。',
        'This model only offers its default level. Choose Harness default globally or select another project model.');
    }
    if (needsChoice) return effortAdvice(effortLabel(active), effortLabel(recommended), !selected);
    if (offered?.length === 0) return t('当前模型未提供可选的推理等级。', 'This model offers no effort levels.');
    return '';
  }

  function changeModel(changes) {
    const previous = selected ?? defaults?.dshEffort;
    const next = recommendEffort(offered, previous);
    switchedFrom = undefined;
    if (next !== previous) {
      switchedFrom = previous;
      selected = next || (conversationScope ? 'default' : null);
      changes.dshEffort = selected;
    }
    model.update();
    return onChange(changes);
  }

  function relocalize() {
    if (lastRender && effort.value !== chooseMarker) selected = effort.value === inheritMarker ? null : (effort.value || null);
    model.relocalize();
    if (defaults) inherit(defaults);
    else if (team !== undefined) selectTeam(team);
  }
  relocalize();

  function selectTeam(value) {
    team = value;
    toggle.checked = team ?? defaults?.dshTeam ?? nativeTeam;
    if (resetTeam) resetTeam.hidden = team == null;
  }

  effort.addEventListener('change', () => {
    if (effort.disabled || effort.value === chooseMarker) return;
    const value = effort.value === inheritMarker ? null : (effort.value || null);
    const active = value ?? defaults?.dshEffort;
    if (recommendEffort(offered, active) !== active) return model.update();
    switchedFrom = undefined;
    selected = value;
    model.update();
    return onChange({ dshEffort: value });
  });
  toggle.addEventListener('change', () => {
    if (toggle.disabled) return;
    selectTeam(toggle.checked);
    return onChange({ dshTeam: team });
  });
  resetTeam?.addEventListener('click', () => {
    if (resetTeam.disabled || team == null) return;
    selectTeam(null);
    return onChange({ dshTeam: null });
  });

  function render({ dshModel, dshEffort, dshTeam }) {
    if (model.value() !== (dshModel ?? null) || selected !== (dshEffort ?? null)) switchedFrom = undefined;
    selected = dshEffort ?? null;
    model.render(dshModel);
    selectTeam(dshTeam);
  }

  function display(visible, busy) {
    container.hidden = !visible;
    locked = !visible || busy;
    effortControls();
    model.setDisabled(locked);
    toggle.disabled = locked;
    if (resetTeam) resetTeam.disabled = locked;
  }

  function inherit(global) {
    defaults = global;
    model.inherit(global.dshModel);
    selectTeam(team);
  }

  function describe(global) {
    const ownModel = model.value();
    const selectedModel = conversationScope
      ? (ownModel === null ? global.dshModel : ownModel)
      : (ownModel || global.dshModel);
    return (selectedModel ? selectedModel + ' · ' : '') + t('推理 ', 'Reasoning ') + effortLabel(selected ?? global.dshEffort) +
      t(' · 团队 ', ' · Team ') + teamLabel(team ?? global.dshTeam ?? nativeTeam);
  }

  const value = () => ({ dshModel: model.value(), dshEffort: selected, dshTeam: team });
  function reset() {
    nativeTeam = false;
    defaults = lastRender = switchedFrom = undefined;
    selected = null;
    model.reset();
  }
  return { display, render, value, inherit, describe, relocalize, load: model.load, reset };
}
