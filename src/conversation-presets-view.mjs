import { t } from './i18n.mjs';
import { checkPresetAvailability, presetToConversationOverrides, presetToGlobalChanges } from './preset-utils.mjs';

const byId = (id) => document.getElementById(id);
const presetErrors = new Map([
  ['最多保存 5 套命名预设。', 'You can save up to 5 named presets.'],
  ['已存在同名预设。', 'A preset with this name already exists.'],
  ['预设名称不能为空。', 'Enter a preset name.'],
  ['预设名称最多 40 个字。', 'Preset names can be up to 40 characters.'],
  ['找不到指定预设。', 'Preset not found.'],
  ['预设最大输出 Token 须为正整数或留空。', 'Max output tokens must be a positive whole number or left blank.'],
  ['预设执行引擎无效。', 'Invalid preset engine.'],
  ['无效的 OpenCode 模型标识。', 'Invalid OpenCode model ID.'],
  ['无效的 Harness 模型标识。', 'Invalid Harness model ID.'],
  ['无效的 Harness 推理等级。', 'Invalid Harness effort level.'],
  ['无效的 Harness 团队设置。', 'Invalid Harness team setting.'],
  ['Claude Code 模型标识无效。', 'Invalid Claude Code model ID.'],
  ['无效的 Claude 推理等级。', 'Invalid Claude effort level.'],
]);

export function conversationPresets({ request, context, fields, save, onGlobalSynced }) {
  const presetSelect = byId('conversation-preset-select');
  const presetApply = byId('conversation-preset-apply');
  const presetApplyGlobal = byId('conversation-preset-apply-global');
  const presetManager = byId('conversation-preset-manager');
  const presetName = byId('conversation-preset-name');
  const presetCreate = byId('conversation-preset-create');
  const presetRename = byId('conversation-preset-rename');
  const presetUpdate = byId('conversation-preset-update');
  const presetDelete = byId('conversation-preset-delete');
  const presetNote = byId('conversation-preset-note');
  let presets = [];
  let presetStatus = null;
  let listRevision = 0;
  let loading = false;
  let pending;

  function selectedPreset() {
    return presets.find((item) => item.id === presetSelect.value);
  }

  function updateControls() {
    const { busy, conversationId, hidden } = context();
    const locked = busy || Boolean(pending);
    const selected = Boolean(selectedPreset());
    presetSelect.disabled = locked || loading || hidden || !presets.length;
    presetName.disabled = presetCreate.disabled = locked;
    presetApply.disabled = locked || loading || hidden || !conversationId || !selected;
    presetApplyGlobal.disabled = locked || loading || !selected;
    presetRename.disabled = presetUpdate.disabled = presetDelete.disabled = locked || !selected;
  }

  function renderPresetNote() {
    if (!presetNote) return;
    if (!presetStatus) {
      presetNote.textContent = '';
      presetNote.dataset.level = '';
      presetNote.hidden = true;
      return;
    }
    presetNote.textContent = t(presetStatus.zh, presetStatus.en);
    presetNote.dataset.level = presetStatus.level || '';
    presetNote.hidden = false;
  }

  function showPresetNote(zh, en, level = '') {
    presetStatus = zh ? { zh, en, level } : null;
    renderPresetNote();
  }

  function renderPresets(selectId) {
    const previous = selectId !== undefined ? selectId : presetSelect.value;
    const placeholder = new Option(presets.length
      ? t('选择预设…', 'Select a preset…')
      : t('暂无保存的预设', 'No saved presets'), '');
    presetSelect.replaceChildren(placeholder, ...presets.map((preset) => new Option(preset.name || preset.id, preset.id)));
    presetSelect.value = presets.some((preset) => preset.id === previous) ? previous : '';
    updateControls();
  }

  async function load() {
    const { panel } = context();
    if (!panel) return;
    const revision = ++listRevision;
    loading = true;
    updateControls();
    try {
      const data = await request('opencode_preset', { panel, action: 'list' });
      if (revision !== listRevision || !Array.isArray(data?.presets)) return;
      presets = data.presets;
      renderPresets();
    } catch { /* Presets are optional until the sidebar can read the store. */ }
    finally {
      if (revision === listRevision) {
        loading = false;
        updateControls();
      }
    }
  }

  // A panel reset invalidates pending operations. Late replies must never
  // overwrite the new panel or unlock a more recent action.
  async function run(action) {
    const target = { ...context() };
    if (!target.panel || pending) return;
    const preset = selectedPreset();
    if (action !== 'create' && !preset) {
      showPresetNote('请先选择预设。', 'Select a preset first.', 'warning');
      return;
    }
    pending = target;
    updateControls();
    try {
      if (action === 'conversation' || action === 'global') await apply(action, target, preset);
      else await edit(action, target, preset);
    } catch (error) {
      if (pending !== target) return;
      const message = error?.message || String(error);
      showPresetNote(message, presetErrors.get(message) ?? message, 'error');
    } finally {
      if (pending === target) {
        pending = undefined;
        updateControls();
      }
    }
  }

  async function apply(scope, target, preset) {
    const { panel, workspace, conversationId, revision } = target;
    if (scope === 'conversation' && !conversationId) return;
    showPresetNote('正在读取模型列表…', 'Loading models…');
    let catalog;
    try {
      catalog = await request('opencode_list_models', {
        panel, engine: preset.engine,
        ...(scope === 'conversation' && workspace && { workspace }),
        ...(preset.engine === 'claude' && preset.claudeModel ? { claudeModel: preset.claudeModel } : {}),
      });
    } catch {
      if (pending === target && context().revision === revision) {
        showPresetNote('无法读取模型列表，未应用预设，原有配置已保留。',
          'Could not load models. Preset not applied. Existing settings were kept.', 'warning');
      }
      return;
    }
    const current = context();
    if (pending !== target || current.revision !== revision || current.conversationId !== conversationId) return;
    const availability = checkPresetAvailability(preset, catalog);
    if (!availability.available) {
      showPresetNote(availability.warning + ' 原有有效配置已保留。',
        availability.warningEn + ' Existing settings were kept.', 'warning');
      return;
    }
    if (scope === 'global') {
      const state = await request('opencode_switch', { panel, ...presetToGlobalChanges(availability.resolved ?? preset) });
      if (pending !== target) return;
      await onGlobalSynced(state);
      if (pending === target && context().revision === revision) {
        showPresetNote('已应用到全局默认，下次委托生效。' + (availability.notice?.[0] || ''),
          'Applied to global defaults. Applies to the next task. ' + (availability.notice?.[1] || ''), 'ok');
      }
      return;
    }
    const success = '已应用到本会话。执行前可带入已保存的会话配置。';
    const state = await save(presetToConversationOverrides(availability.resolved ?? preset), { success });
    if (pending !== target || context().revision !== revision) return;
    if (state) showPresetNote(success + (availability.notice?.[0] || ''),
      'Applied. Choose “Use saved chat settings” before a run. ' + (availability.notice?.[1] || ''), 'ok');
    else showPresetNote('应用预设失败，原有配置已保留。', 'Could not apply preset. Existing settings were kept.', 'error');
  }

  async function edit(action, target, preset) {
    const name = presetName.value.trim();
    if ((action === 'create' || action === 'rename') && !name) {
      showPresetNote('请输入预设名称。', 'Enter a preset name.', 'warning');
      return;
    }
    const args = { panel: target.panel, action: action === 'rename' ? 'update' : action };
    if (action !== 'create') args.id = preset.id;
    if (action === 'create' || action === 'rename') args.name = name;
    if (action === 'create' || action === 'update') Object.assign(args, fields());
    const data = await request('opencode_preset', args);
    if (pending !== target) return;
    // A successful edit returns the latest list, superseding earlier loads.
    ++listRevision;
    loading = false;
    if (Array.isArray(data?.presets)) presets = data.presets;
    const id = action === 'create' ? data?.preset?.id : action === 'remove' ? presets[0]?.id : preset.id;
    renderPresets(id || '');
    presetName.value = selectedPreset()?.name || '';
    if (action === 'create') showPresetNote('已保存预设。', 'Preset saved.', 'ok');
    if (action === 'rename') showPresetNote('已重命名预设。', 'Preset renamed.', 'ok');
    if (action === 'update') showPresetNote('已更新预设。', 'Preset updated.', 'ok');
    if (action === 'remove') showPresetNote('已删除预设。', 'Preset removed.', 'ok');
  }

  function close() {
    presetManager.open = false;
    showPresetNote('');
  }

  function reset() {
    ++listRevision;
    loading = false;
    pending = undefined;
    presets = [];
    presetName.value = '';
    close();
    renderPresets('');
  }

  function relocalize() {
    renderPresets();
    renderPresetNote();
  }

  presetSelect.addEventListener('change', () => {
    presetName.value = selectedPreset()?.name ?? '';
    updateControls();
  });
  presetApply.addEventListener('click', () => run('conversation'));
  presetApplyGlobal.addEventListener('click', () => run('global'));
  presetCreate.addEventListener('click', () => run('create'));
  presetRename.addEventListener('click', () => run('rename'));
  presetUpdate.addEventListener('click', () => run('update'));
  presetDelete.addEventListener('click', () => run('remove'));

  return { reset, load, close, updateControls, relocalize };
}
