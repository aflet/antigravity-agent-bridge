import { inheritedModel, modelPicker } from './model-view.mjs';
import { effortSync, scopedCorrection } from './effort-view.mjs';
import { engineIds, engineName, outputTokenKey, outputTokenKeys } from './engines.mjs';
import { claudePicker, claudeSelection, sameClaude } from './claude-view.mjs';
import { dshPicker, dshSelection, sameDsh } from './dsh-view.mjs';
import { t } from './i18n.mjs';
import { renderEngineTip } from './engine-tip.mjs';
import { showSettingsScope } from './permission-view.mjs';
import { conversationList, shortId, shortWorkspace } from './conversation-list-view.mjs';
import { conversationPresets } from './conversation-presets-view.mjs';

const byId = (id) => document.getElementById(id);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const messages = new Map([
  ['正在读取会话…', 'Loading conversations…'],
  ['正在读取会话配置…', 'Loading conversation…'],
  ['正在读取会话模型…', 'Loading conversation models…'],
  ['模型列表暂不可用，点击「读取」重试。', 'Model list unavailable. Select Load to try again.'],
  ['请选择会话或输入会话 ID。', 'Select a conversation or enter a conversation ID.'],
  ['会话 ID 须为有效 UUID。', 'Enter a valid conversation ID.'],
  ['最大输出 Token 须为正整数，或留空继承上级。', 'Enter a positive whole number or leave blank to inherit from project or global.'],
  ['正在保存…', 'Saving…'],
  ['正在读取会话列表…', 'Loading conversations…'],
  ['已保存。执行前可带入已保存的会话配置。', 'Saved. Choose “Use saved chat settings” before a run.'],
  ['已恢复继承设置。', 'Restored inherited settings.'],
  ['会话别名已更新。', 'Conversation alias updated.'],
  ['已清理其他引擎残留。', 'Removed other-engine leftovers.'],
  ['已清理已归档残留。', 'Archived leftovers removed.'],
  ['正在清理…', 'Cleaning up…'],
  ['已应用到本会话。执行前可带入已保存的会话配置。', 'Applied. Choose “Use saved chat settings” before a run.'],
]);

export function conversationEditor(request, showFeedback, rememberNames, options = {}) {
  const scope = byId('scope-conversation');
  const defaults = byId('scope-global');
  const picker = byId('conversation-picker');
  const targetTitle = byId('conversation-target-title');
  const targetMeta = byId('conversation-target-meta');
  const targetKind = byId('conversation-target-kind');
  const input = byId('conversation-id');
  const load = byId('conversation-load');
  const editor = byId('conversation-editor');
  const workspaceHint = byId('conversation-workspace');
  const aliasInput = byId('conversation-alias');
  const paused = byId('conversation-paused');
  const hiddenBox = byId('conversation-hidden-overrides');
  const hiddenText = byId('conversation-hidden-text');
  const pruneHiddenButton = byId('conversation-prune-hidden');
  const engine = byId('conversation-engine');
  const engineOptions = engineIds.map(id => [id, byId('conversation-engine-' + id)]);
  const inheritButton = byId('conversation-engine-inherit');
  const tokens = byId('conversation-output-tokens');
  const output = byId('conversation-output');
  const outputInherit = byId('conversation-output-inherit');
  const opencode = byId('conversation-opencode');
  const opencodeRefresh = byId('conversation-opencode-refresh');
  const modelChoice = modelPicker({
    scope: 'conversation',
    onChange: (selection) => {
      showEffective();
      void autoSave({ model: selection === inheritedModel ? null : selection });
    },
  });
  const modelNote = byId('conversation-model-note');
  const reset = byId('conversation-reset');
  const note = byId('conversation-note');

  let panel;
  let conversationId;
  let boundId = '';
  let boundWorkspace = '';
  let source = '';
  let workspace = '';
  let title = '';
  let alias = '';
  let inheritedState = {};
  let effective;
  let savedEngine = null;
  let savedModel = null;
  let savedDsh = dshSelection();
  let savedClaude = claudeSelection();
  let savedPaused = null;
  let savedOutput = null;
  let savedAlias = '';
  let savedLimits = {};
  let draftLimits = {};
  let currentLimitKey;
  let hiddenOverrides = [];
  let revision = 0;
  let catalogId = 0;
  let loading = false;
  let catalogRequested = false;
  let reading = false;
  let listLoading = false;
  let editsDuringList;
  let saveChain = Promise.resolve();
  let pendingToken = { key: null, value: undefined };
  const notes = new Map();
  const syncLevel = effortSync(request, () => {
    if (!panel || !conversationId || editor.hidden || reading || engine.value !== (savedEngine ?? '')) return;
    const selected = savedEngine || inheritedEngine();
    if (selected === 'opencode' && loading) return;
    const correction = scopedCorrection(selected, modelChoice, harness, claudeChoice,
      savedModel ?? inheritedModel, savedDsh, savedClaude);
    if (correction) return { panel, conversationId, ...(workspace && { workspace }), ...correction };
  }, patch => {
    if (patch.model) modelChoice.render(savedModel = patch.model);
    if (patch.dshEffort) {
      savedDsh = { ...savedDsh, ...patch };
      harness.render({ ...harness.value(), ...patch });
    }
    if (patch.claudeEffort) claudeChoice.render(savedClaude = { ...savedClaude, ...patch });
    Object.assign(effective, patch);
    source = 'conversation';
    renderMeta();
    showEffective();
  }, message => feedback(note, message, 'error'));

  function catalogReady() {
    showEffective();
    void syncLevel();
  }

  function feedback(element, message, level) {
    notes.set(element, { message, level });
    showFeedback(element, t(message, messages.get(message) ?? message), level);
  }

  function inheritedEngine() {
    return inheritedState.engine ?? 'opencode';
  }

  const list = conversationList({
    selection: () => ({ conversationId, boundId }),
    onSelect(id) {
      if (listLoading) return;
      input.value = id;
      return readConversation();
    },
    onRefresh: refreshList,
    onPrune: pruneArchived,
  });

  const presets = conversationPresets({
    request,
    context: () => ({ panel, conversationId, workspace, revision, busy: reading || listLoading, hidden: editor.hidden }),
    fields: currentPresetFields,
    save: autoSave,
    async onGlobalSynced(state) {
      const targetPanel = panel;
      await options.onGlobalSynced?.(state);
      if (panel === targetPanel && conversationId && !editor.hidden) void syncActive();
    },
  });

  function updateControls() {
    const busy = reading || listLoading;
    list.setBusy(busy);
    input.disabled = load.disabled = busy;
    engine.disabled = busy || !conversationId;
    inheritButton.disabled = busy || !conversationId || !engine.value;
    reset.disabled = busy || !conversationId || editor.hidden;
    pruneHiddenButton.disabled = busy;
    if (opencodeRefresh) opencodeRefresh.disabled = busy || editor.hidden || (engine.value || inheritedEngine()) !== 'opencode' || loading;
    presets.updateControls();
  }

  function currentPresetFields() {
    const selectedEngine = engine.value || inheritedEngine();
    const draft = { engine: selectedEngine };
    if (selectedEngine === 'opencode') {
      const value = modelChoice.value();
      const model = value === inheritedModel ? inheritedState.model : value;
      draft.model = typeof model === 'string' ? model : '';
    } else if (selectedEngine === 'dsh') {
      const local = harness.value();
      draft.dshModel = local.dshModel ?? inheritedState.dshModel ?? '';
      draft.dshEffort = local.dshEffort ?? inheritedState.dshEffort ?? 'default';
      draft.dshTeam = local.dshTeam ?? inheritedState.dshTeam ?? null;
      if (!draft.dshEffort) draft.dshEffort = 'default';
    } else {
      const local = claudeChoice.value();
      draft.claudeModel = local.claudeModel === null ? (inheritedState.claudeModel ?? '') : (local.claudeModel ?? '');
      draft.claudeEffort = local.claudeEffort === null ? (inheritedState.claudeEffort ?? 'default') : (local.claudeEffort ?? 'default');
      if (!draft.claudeEffort) draft.claudeEffort = 'default';
    }
    const key = outputTokenKey(selectedEngine);
    const tokens = draftLimits[key] ?? inheritedState[key] ?? null;
    draft.maxOutputTokens = Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
    return draft;
  }

  function mode(conversation) {
    showSettingsScope(conversation ? 'conversation' : 'global');
  }

  function describeOverrideKey(key) {
    switch (key) {
      case 'model': return t('OpenCode 模型', 'OpenCode model');
      case 'opencodeMaxOutputTokens': return t('OpenCode Token 上限', 'OpenCode token limit');
      case 'dshModel': return t('Harness 模型', 'Harness model');
      case 'dshEffort': return t('Harness 推理等级', 'Harness effort');
      case 'dshTeam': return t('Harness 团队协作', 'Harness teams');
      case 'dshMaxOutputTokens': return t('Harness Token 上限', 'Harness token limit');
      case 'claudeModel': return t('Claude 模型', 'Claude model');
      case 'claudeEffort': return t('Claude 推理等级', 'Claude effort');
      case 'claudeMaxOutputTokens': return t('Claude Token 上限', 'Claude token limit');
      default: return key;
    }
  }

  function renderHiddenOverrides() {
    if (!hiddenOverrides?.length) {
      hiddenBox.hidden = true;
      hiddenText.textContent = '';
      return;
    }
    hiddenBox.hidden = false;
    hiddenText.textContent = t('其他引擎保留的设置：', 'Settings kept for other engines: ') +
      hiddenOverrides.map(describeOverrideKey).join(' · ');
  }

  async function loadOptions(current, action = 'list') {
    // The editor is usable before the sidebar finishes loading. Preserve saves
    // confirmed during this request, including those for a previously open chat.
    const edits = new Map();
    editsDuringList = edits;
    try {
      const data = await request('opencode_conversation', { panel, action });
      if (current !== revision || editsDuringList !== edits) return;
      list.replace(data.conversations ?? (action === 'list' ? [] : undefined), edits.values());
      if (conversationId && !title) renderMeta();
      return data;
    } finally {
      if (editsDuringList === edits) editsDuringList = undefined;
    }
  }

  async function open() {
    if (!byId('conversation-settings').hidden) {
      if (conversationId) await syncActive();
      return;
    }
    if (!conversationId) return openConversation(boundId, boundWorkspace);
    mode(true);
    void presets.load();
    await refreshList();
    await syncActive();
  }

  function clearSelection() {
    ++revision;
    ++catalogId;
    reading = listLoading = loading = catalogRequested = false;
    input.value = '';
    clearActiveState();
    list.render();
    picker.open = true;
    updateControls();
    feedback(note, '');
  }

  // The panel binding belongs to this app instance. A time-sorted list is
  // useful for browsing, but cannot identify the chat in a particular window.
  function bindConversation(id, directory = '', show = false) {
    const next = typeof id === 'string' && uuid.test(id) ? id.toLowerCase() : '';
    boundId = next;
    boundWorkspace = next ? directory : '';
    if (show || !byId('conversation-settings').hidden) return openConversation(boundId, boundWorkspace);
    clearSelection();
  }

  async function openConversation(id, workspaceValue) {
    const target = typeof id === 'string' ? id.trim().toLowerCase() : '';
    mode(true);
    clearSelection();
    void presets.load();
    if (!target) return refreshList();
    if (!uuid.test(target)) return feedback(note, '会话 ID 须为有效 UUID。', 'error');
    input.value = target;
    // Load an explicit target even if the sidebar list is slow or incomplete.
    const pending = readConversation(false, workspaceValue);
    const current = revision;
    await Promise.all([pending, loadOptions(current).catch(error => {
      if (revision === current && picker.open) feedback(note, error.message || String(error), 'error');
    })]);
  }

  function renderMeta() {
    const linked = conversationId && conversationId === boundId;
    const label = source === 'conversation' ? t('会话配置', 'Conversation overrides')
      : source === 'project' ? t('继承项目配置', 'Project defaults') : t('继承全局默认', 'Global defaults');
    targetKind.textContent = linked ? t('当前会话', 'Current conversation')
      : conversationId ? t('已选会话', 'Selected conversation') : t('会话配置', 'Conversation settings');
    const name = title || list.find(conversationId)?.title;
    targetTitle.textContent = conversationId ? alias || name || t('未命名会话', 'Untitled conversation')
      : t('选择要配置的会话', 'Choose a conversation');
    targetTitle.title = conversationId ? [name, workspace, conversationId].filter(Boolean).join(' · ') : '';
    targetMeta.title = targetTitle.title;
    targetMeta.textContent = conversationId ? [shortWorkspace(workspace), shortId(conversationId), label].join(' · ')
      : t('同名时，在目标聊天输入 /bridge-session 核对编号。', 'For matching titles, use /bridge-session in the chat to check its ID.');
    workspaceHint.textContent = t('关联工作区：', 'Workspace: ') + (workspace || t('未记录工作区', 'No workspace'));
  }

  function updateOutputControls() {
    const inherit = outputInherit.checked;
    output.disabled = inherit || reading || listLoading;
    output.placeholder = inherit ? (inheritedState.outputDirectory || 'opencode-output') : 'opencode-output';
  }

  function currentLocalOverrides() {
    const selection = modelChoice.value();
    return {
      engine: engine.value || null,
      model: selection === inheritedModel ? null : selection,
      dsh: harness.value(),
      claude: claudeChoice.value(),
      paused: paused.checked ? true : null,
      outputDirectory: outputInherit.checked ? null : output.value.trim(),
    };
  }

  function isDirty() {
    const local = currentLocalOverrides();
    return local.engine !== savedEngine || local.model !== savedModel ||
      !sameDsh(local.dsh, savedDsh) || !sameClaude(local.claude, savedClaude) ||
      local.paused !== savedPaused || local.outputDirectory !== savedOutput ||
      outputTokenKeys.some((key) => (draftLimits[key] ?? null) !== (savedLimits[key] ?? null));
  }

  function showEffective() {
    const selected = engine.value || inheritedEngine();
    renderEngineTip('conversation-engine-tip', selected);
    const pending = isDirty();
    const text = pending ? t('待保存', 'Unsaved') : effective?.enabled ? t('当前生效', 'Active') : t('当前已暂停', 'Paused');
    const fields = [text, engineName(selected)];
    if (selected === 'opencode') {
      const modelValue = modelChoice.value();
      const selection = modelValue === inheritedModel ? inheritedState.model : modelValue;
      if (selection !== undefined) fields.push(modelChoice.describe(modelChoice.effectiveSelection(selection || '')));
    }
    if (selected === 'dsh') fields.push(harness.describe(dshSelection(inheritedState)));
    if (selected === 'claude') {
      const chosen = claudeChoice.value();
      const effort = claudeChoice.effectiveEffort();
      const model = chosen.claudeModel === null || chosen.claudeModel === undefined
        ? (inheritedState.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'))
        : (chosen.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'));
      fields.push(model);
      if (effort && effort !== 'default') fields.push(t('推理 ', 'Effort ') + effort);
    }
    const outputText = outputInherit.checked
      ? (inheritedState.outputDirectory || 'opencode-output')
      : (output.value.trim() || 'opencode-output');
    fields.push(outputText);
    byId('conversation-effective').textContent = fields.join(' · ');
  }

  function inheritedEngineLabel() {
    claudeChoice.inherit(claudeSelection(inheritedState));
    const selected = engine.value || inheritedEngine();
    for (const [id, option] of engineOptions) option.checked = id === selected;
    inheritButton.textContent = (engine.value ? t('改为继承上级 · ', 'Inherit · ') : t('继承上级 · ', 'Inherited · '))
      + engineName(inheritedEngine());
  }

  function showEngine(refreshModels = false) {
    inheritedEngineLabel();
    modelChoice.inherit(inheritedState.model);
    const selected = engine.value || inheritedEngine();
    const key = outputTokenKey(selected);
    byId('conversation-token-field').hidden = inheritedState[key] == null;
    if (currentLimitKey !== key) tokens.value = draftLimits[key] == null ? '' : String(draftLimits[key]);
    currentLimitKey = key;
    tokens.placeholder = String(inheritedState[key] ?? '');
    tokens.disabled = editor.hidden;
    opencode.hidden = selected !== 'opencode';
    const busy = editor.hidden || reading || listLoading;
    claudeChoice.display(selected === 'claude', busy);
    if (selected === 'claude') void claudeChoice.load(panel, workspace || undefined, refreshModels);
    harness.inherit(dshSelection(inheritedState));
    harness.display(selected === 'dsh', busy);
    if (selected === 'dsh') void harness.load(panel, workspace || undefined, refreshModels);
    if (!opencode.hidden && (!catalogRequested || (refreshModels && !loading))) void loadModels(refreshModels);
    modelChoice.setDisabled(busy || loading || opencode.hidden);
    if (opencodeRefresh) opencodeRefresh.disabled = busy || loading || opencode.hidden;
    updateOutputControls();
    updateControls();
    showEffective();
  }

  async function loadModels(refreshModels = false) {
    const id = ++catalogId;
    catalogRequested = true;
    loading = true;
    feedback(modelNote, '正在读取会话模型…');
    updateControls();
    try {
      const catalog = await request('opencode_list_models', {
        panel, ...(workspace && { workspace }), ...(refreshModels && { refresh: true }),
      });
      if (id !== catalogId) return;
      modelChoice.render(modelChoice.value(), catalog);
      if (workspace) rememberNames?.(workspace, catalog.names ?? {});
      showEffective();
      feedback(modelNote, '');
      if (opencodeRefresh) opencodeRefresh.disabled = editor.hidden || loading || opencode.hidden;
    } catch {
      if (id === catalogId) {
        modelChoice.unavailable();
        feedback(modelNote, '模型列表暂不可用，点击「读取」重试。', 'error');
      }
    } finally {
      if (id === catalogId) {
        loading = false;
        modelChoice.setDisabled(editor.hidden || reading || opencode.hidden);
        updateControls();
        void syncLevel();
      }
    }
  }

  function clearActiveState() {
    conversationId = undefined;
    workspace = '';
    title = '';
    alias = '';
    aliasInput.value = '';
    editor.hidden = true;
    effective = undefined;
    inheritedState = {};
    hiddenOverrides = [];
    savedEngine = null;
    savedModel = null;
    savedDsh = dshSelection();
    savedClaude = claudeSelection();
    savedPaused = null;
    savedOutput = null;
    savedAlias = '';
    savedLimits = {};
    draftLimits = {};
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    engine.value = '';
    paused.checked = false;
    outputInherit.checked = true;
    output.value = '';
    tokens.value = '';
    harness.reset();
    claudeChoice.reset();
    modelChoice.render(inheritedModel, { models: [] });
    hiddenBox.hidden = true;
    hiddenText.textContent = '';
    source = '';
    renderMeta();
    byId('conversation-advanced').open = byId('conversation-profiles').open = false;
    presets.close();
  }

  function applyState(state, { refreshModels = false, message } = {}) {
    conversationId = state.conversationId;
    source = state.configSource || (state.saved ? 'conversation' : 'global');
    workspace = state.workspace || workspace || '';
    title = state.title || title || '';
    alias = typeof state.alias === 'string' ? state.alias : '';
    savedAlias = alias;
    if (state.inherited) inheritedState = state.inherited;
    effective = state.effective || effective || {};
    hiddenOverrides = Array.isArray(state.hiddenOverrides) ? state.hiddenOverrides : [];
    const rawOverrides = state.overrides ?? {};
    savedEngine = rawOverrides.engine ?? null;
    savedModel = rawOverrides.model ?? null;
    savedDsh = dshSelection(rawOverrides);
    savedClaude = claudeSelection(rawOverrides);
    savedPaused = rawOverrides.paused === true ? true : null;
    savedOutput = rawOverrides.outputDirectory ?? null;
    savedLimits = Object.fromEntries(outputTokenKeys.map((key) => [key, rawOverrides[key] ?? null]));
    editor.hidden = false;
    if (conversationId) input.value = conversationId;
    renderMeta();
    list.update(state);
    restoreSavedControls(refreshModels);
    void syncLevel();
    if (message !== undefined) feedback(note, message);
  }

  function restoreSavedControls(refreshModels = false) {
    engine.value = savedEngine ?? '';
    modelChoice.render(savedModel ?? inheritedModel);
    harness.render(savedDsh);
    claudeChoice.render(savedClaude);
    paused.checked = savedPaused;
    outputInherit.checked = savedOutput === null;
    output.value = savedOutput ?? '';
    aliasInput.value = savedAlias;
    draftLimits = { ...savedLimits };
    currentLimitKey = undefined;
    pendingToken = { key: null, value: undefined };
    renderHiddenOverrides();
    showEngine(refreshModels);
  }

  function enqueueSave(task) {
    const run = saveChain.then(task);
    saveChain = run.catch(() => {});
    return run;
  }

  async function requestSettings(args) {
    const state = await request('opencode_conversation', args);
    if (!args.conversationId || state?.conversationId !== args.conversationId) {
      throw new Error(t('会话编号不匹配，请重新选择。', 'Conversation ID mismatch. Select the conversation again.'));
    }
    return state;
  }

  function autoSave(patch, { alias: aliasValue, pruneHidden = false, success } = {}) {
    return saveConversation({
      action: 'save',
      ...(patch !== undefined && { overrides: patch }),
      ...(aliasValue !== undefined && { alias: aliasValue }),
      ...(pruneHidden && { pruneHidden: true }),
    }, success);
  }

  // Snapshot the target before enqueueing, even if the user opens another chat.
  function saveConversation(changes, success) {
    if (!panel || !conversationId) return Promise.resolve(undefined);
    const targetId = conversationId;
    const targetRevision = revision;
    const targetPanel = panel;
    const targetWorkspace = workspace;
    return enqueueSave(async () => {
      if (revision === targetRevision) feedback(note, '正在保存…');
      try {
        const state = await requestSettings({
          panel: targetPanel, conversationId: targetId, ...changes,
          ...(targetWorkspace && { workspace: targetWorkspace }),
        });
        if (panel !== targetPanel) return;
        editsDuringList?.set(targetId, state);
        if (revision !== targetRevision || conversationId !== targetId) {
          list.update(state);
          return;
        }
        const fallback = state.saved ? '已保存。执行前可带入已保存的会话配置。' : '已恢复继承设置。';
        applyState(state, { message: success ?? fallback });
        return state;
      } catch (error) {
        if (revision === targetRevision && conversationId === targetId) {
          restoreSavedControls();
          feedback(note, error.message || String(error), 'error');
        }
        return undefined;
      }
    });
  }

  function visibleDefaults(state) {
    const overrides = state?.overrides ?? {};
    if (overrides.paused === true) return false;
    if (overrides.engine !== null && overrides.engine !== undefined) return false;
    if (overrides.outputDirectory !== null && overrides.outputDirectory !== undefined) return false;
    const engineId = state?.effective?.engine ?? (engine.value || inheritedEngine());
    const keys = engineId === 'opencode'
      ? ['model', outputTokenKey('opencode')]
      : engineId === 'dsh'
        ? ['dshModel', 'dshEffort', 'dshTeam', outputTokenKey('dsh')]
        : ['claudeModel', 'claudeEffort', outputTokenKey('claude')];
    return keys.every((key) => overrides[key] === null || overrides[key] === undefined);
  }

  async function readConversation(refreshModels = false, overrideWorkspace) {
    const raw = input.value.trim().toLowerCase();
    if (!raw) return feedback(note, '请选择会话或输入会话 ID。', 'error');
    if (!uuid.test(raw)) return feedback(note, '会话 ID 须为有效 UUID。', 'error');
    const listed = list.find(raw);
    const readWorkspace = (typeof overrideWorkspace === 'string' && overrideWorkspace.trim()) || listed?.workspace || '';
    const current = ++revision;
    ++catalogId;
    // Clear the previous conversation before switching so no stale workspace,
    // title or alias can leak into the next one while its read is in flight.
    clearActiveState();
    catalogRequested = false;
    loading = false;
    reading = true;
    updateControls();
    feedback(note, '正在读取会话配置…');
    try {
      await saveChain;
      if (current !== revision) return;
      const state = await requestSettings({
        panel, action: 'read', conversationId: raw,
        ...(readWorkspace && { workspace: readWorkspace }),
      });
      if (current !== revision) return;
      reading = false;
      picker.open = false;
      byId('conversation-management').open = false;
      applyState(state, { refreshModels, message: '' });
      feedback(note, '');
    } catch (error) {
      if (current !== revision) return;
      editor.hidden = true;
      picker.open = true;
      feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        reading = false;
        updateControls();
      }
    }
  }

  function syncActive() {
    if (!panel || !conversationId) return Promise.resolve();
    const targetId = conversationId;
    const current = revision;
    return enqueueSave(async () => {
      if (current !== revision || conversationId !== targetId) return;
      try {
        const state = await requestSettings({
          panel, action: 'read', conversationId: targetId, ...(workspace && { workspace }),
        });
        if (current === revision && conversationId === targetId) applyState(state);
      } catch { /* Silent refresh must not disturb an open editor. */ }
    });
  }

  function saveTokens() {
    if (!currentLimitKey || editor.hidden) return;
    const key = currentLimitKey;
    const value = draftLimits[key] ?? null;
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
      draftLimits[key] = savedLimits[key] ?? null;
      tokens.value = savedLimits[key] == null ? '' : String(savedLimits[key]);
      showEffective();
      feedback(note, '最大输出 Token 须为正整数，或留空继承上级。', 'error');
      return;
    }
    if (value === (savedLimits[key] ?? null)) return;
    if (pendingToken.key === key && pendingToken.value === value) return;
    pendingToken = { key, value };
    void autoSave({ [key]: value }).then(() => {
      if (pendingToken.key === key && pendingToken.value === value) pendingToken = { key: null, value: undefined };
    });
  }

  function saveOutput() {
    if (editor.hidden || outputInherit.checked) return;
    const value = output.value.trim();
    if (savedOutput !== null && savedOutput === value) return;
    void autoSave({ outputDirectory: value });
  }

  function saveAlias() {
    if (editor.hidden) return;
    const value = aliasInput.value.trim();
    if (value === savedAlias) return;
    void autoSave(undefined, { alias: value, success: '会话别名已更新。' });
  }

  const harness = dshPicker('conversation', (changes) => {
    showEffective();
    if (changes && typeof changes === 'object' && Object.keys(changes).length) void autoSave(changes);
  }, request, catalogReady);
  const claudeChoice = claudePicker('conversation', request, (selection) => {
    showEffective();
    if (selection && typeof selection === 'object') {
      void autoSave({ claudeModel: selection.claudeModel, claudeEffort: selection.claudeEffort });
    }
  }, catalogReady);

  defaults.addEventListener('click', () => mode(false));
  scope.addEventListener('click', () => open());

  async function refreshList() {
    if (listLoading) return;
    const current = revision;
    listLoading = true;
    updateControls();
    feedback(note, '正在读取会话列表…');
    try {
      await loadOptions(current);
      if (current === revision) feedback(note, '');
    } catch (error) {
      if (current === revision) feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        listLoading = false;
        updateControls();
      }
    }
  }

  async function pruneArchived() {
    const current = revision;
    listLoading = true;
    updateControls();
    feedback(note, '正在清理…');
    try {
      const data = await loadOptions(current, 'prune_archived');
      if (current !== revision || !data) return;
      feedback(note, '已清理已归档残留。');
      const removed = data.conversationIds ?? [];
      if (conversationId && removed.includes(conversationId)) void syncActive();
    } catch (error) {
      if (current === revision) feedback(note, error.message || String(error), 'error');
    } finally {
      if (current === revision) {
        listLoading = false;
        updateControls();
      }
    }
  }

  function changeEngine(value) {
    if (!conversationId || editor.hidden || engine.disabled) return;
    const targetRevision = revision;
    engine.value = value;
    showEngine();
    void autoSave({ engine: engine.value || null }).then((state) => {
      if (!state || revision !== targetRevision) return;
      if ((engine.value || null) === null && (state.overrides?.engine ?? null) === null &&
          Array.isArray(state.hiddenOverrides) && state.hiddenOverrides.length && visibleDefaults(state)) {
        void autoSave({}, { pruneHidden: true, success: '已清理其他引擎残留。' });
      }
    });
  }
  engine.addEventListener('change', event => changeEngine(event?.target?.value ?? engine.value));
  inheritButton.addEventListener('click', () => changeEngine(''));

  tokens.addEventListener('input', () => {
    draftLimits[currentLimitKey] = tokens.validity?.badInput ? NaN : tokens.value === '' ? null : Number(tokens.value);
    showEffective();
  });
  tokens.addEventListener('blur', saveTokens);
  tokens.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveTokens();
    }
  });

  outputInherit.addEventListener('change', () => {
    updateOutputControls();
    showEffective();
    void autoSave({ outputDirectory: outputInherit.checked ? null : output.value.trim() });
  });
  output.addEventListener('blur', saveOutput);
  output.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveOutput();
    }
  });

  aliasInput.addEventListener('blur', saveAlias);
  aliasInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault?.();
      saveAlias();
    }
  });

  paused.addEventListener('change', () => {
    showEffective();
    void autoSave({ paused: paused.checked ? true : null });
  });

  opencodeRefresh.addEventListener('click', () => {
    if (!opencodeRefresh.disabled) void loadModels(true);
  });

  reset.addEventListener('click', () => { void saveConversation({ action: 'reset' }, '已恢复继承设置。'); });
  pruneHiddenButton.addEventListener('click', () => {
    if (!conversationId) return;
    void autoSave({}, { pruneHidden: true, success: '已清理其他引擎残留。' });
  });

  input.addEventListener('input', () => {
    if (note.dataset?.level === 'error') feedback(note, '');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !load.disabled) void readConversation();
  });
  load.addEventListener('click', () => { void readConversation(); });

  function resetEditor(id) {
    ++revision;
    ++catalogId;
    saveChain = Promise.resolve();
    editsDuringList = undefined;
    loading = false;
    catalogRequested = false;
    reading = false;
    listLoading = false;
    panel = id;
    boundId = boundWorkspace = '';
    picker.open = true;
    byId('conversation-management').open = false;
    list.reset();
    notes.clear();
    clearActiveState();
    input.value = '';
    scope.setAttribute('aria-pressed', 'false');
    byId('conversation-settings').hidden = true;
    presets.reset();
    feedback(note, '');
    updateControls();
  }

  // A language change must not re-read the conversation or replace draft values.
  function relocalize() {
    list.relocalize();
    harness.relocalize();
    claudeChoice.relocalize();
    modelChoice.relocalize();
    inheritedEngineLabel();
    renderMeta();
    if (conversationId && !editor.hidden) {
      renderHiddenOverrides();
      updateOutputControls();
      showEffective();
    }
    presets.relocalize();
    for (const [element, { message, level }] of notes) feedback(element, message, level);
  }

  return { reset: resetEditor, relocalize, syncActive, open, openConversation, bindConversation };
}
