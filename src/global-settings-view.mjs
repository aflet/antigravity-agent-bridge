import { live, setText } from './activity-view.mjs';
import { claudePicker, claudeSelection, sameClaude } from './claude-view.mjs';
import { dshPicker, dshSelection } from './dsh-view.mjs';
import { renderEngineTip } from './engine-tip.mjs';
import { effortSync } from './effort-view.mjs';
import { defaultOutputTokens, engineIds, outputTokenKey } from './engines.mjs';
import { t, locale } from './i18n.mjs';
import { modelPicker } from './model-view.mjs';
import { createPanelTools } from './panel.mjs';
import { retryDelay, visiblePoll } from './poll.mjs';
import { showSettingsFeedback } from './panel-elements.mjs';
import { updateView } from './update-view.mjs';

function isAuxPaneContext(context, depth = 0) {
  if (!context || typeof context !== 'object' || depth > 4) return false;
  if (context.auxPane === true || context.aux_pane === true || context.isAuxPane === true) return true;
  for (const key of ['entrypoint', 'entrypointType', 'entrypoint_type', 'container', 'surface', 'pane', 'slot',
    'placement', 'view', 'type', 'mode', 'hostMode', 'location']) {
    if (typeof context[key] === 'string' && context[key].toLowerCase() === 'aux_pane') return true;
  }
  for (const key of ['hostContext', 'context', 'ui', 'metadata', 'meta', 'entrypointInfo']) {
    if (context[key] && typeof context[key] === 'object' && isAuxPaneContext(context[key], depth + 1)) return true;
  }
  return false;
}

export function createSettingsView({ request, chat, openLink, version, status, applyLanguage }) {
  const languageChoice = document.getElementById('ui-language');
  const updates = updateView(request);
  const toggle = document.getElementById('auto-execute');
  const modeHint = document.getElementById('hint');
  const permissionChoice = document.getElementById('permission-mode');
  const permissionFeedback = document.getElementById('permission-feedback');
  let confirmedPermission = 'smart';
  const engineChoice = document.getElementById('execution-engine');
  const engineOptions = engineIds.map(id => [id, document.getElementById('engine-' + id)]);
  const claude = claudePicker('execution', request, refreshPanel, () => syncLevel());
  const engineFeedback = document.getElementById('engine-feedback');
  const harness = dshPicker('execution', refreshPanel, request, () => syncLevel());
  const modelChoice = modelPicker({
    onChange: (model) => refreshPanel({ model }),
  });
  const refreshModelsButton = document.getElementById('refresh-models');
  const modelFeedback = document.getElementById('model-feedback');
  const tokenInput = document.getElementById('execution-output-tokens');
  const tokenFeedback = document.getElementById('token-feedback');
  let confirmedTokens;
  const outputDirectoryInput = document.getElementById('output-directory');
  const outputFeedback = document.getElementById('output-feedback');

  let panel;
  let panelConversationId;
  const poll = visiblePoll();
  let settingsVisible = false;
  let readingPanel = false;
  let panelFailures = 0;
  let generation = 0;
  let catalogGeneration = 0;
  let confirmedEnabled = false;
  let confirmedEngine = 'opencode';
  let confirmedDsh = dshSelection();
  let confirmedClaude = claudeSelection();
  let confirmedModel = '';
  let confirmedOutputDirectory = '';
  let outputDirectorySupported = false;
  let panelReady = false;
  let saving = false;
  let loadingModels = false;
  let confirmedState;
  const syncLevel = effortSync(request, () => {
    if (!panelReady || readingPanel || !panel || (confirmedEngine === 'opencode' && loadingModels)) return;
    const picker = { claude, dsh: harness, opencode: modelChoice }[confirmedEngine];
    const correction = picker.correction();
    if (correction) return { panel, ...correction };
  }, patch => {
    confirmedState = { ...confirmedState, ...patch };
    if (patch.model) modelChoice.render(confirmedModel = patch.model);
    if (patch.dshEffort) harness.render(confirmedDsh = dshSelection(confirmedState));
    if (patch.claudeEffort) claude.render(confirmedClaude = claudeSelection(confirmedState));
    panelTools.syncGlobal(confirmedEngine, confirmedModel, confirmedDsh, confirmedState);
    panelTools.syncConversation();
    const level = patch.dshEffort || patch.claudeEffort || patch.model.split('#')[1];
    showSettingsFeedback(engineFeedback, t('已自动保存推理等级 ', 'Automatically saved effort ') + level);
  }, message => showSettingsFeedback(engineFeedback, message, 'error'));

  // Mirror the selection on the group so a failed save restores the radios.
  function displayEngine(value) {
    engineChoice.value = value;
    for (const [id, radio] of engineOptions) radio.checked = id === value;
  }

  function updatePanelControls() {
    languageChoice.disabled = toggle.disabled = !panelReady || saving;
    modeHint.hidden = !panelReady;
    setText(modeHint, confirmedEnabled ? t('Antigravity 分析和审查，所选引擎负责实施。', 'Antigravity handles analysis and review. The selected engine implements changes.') : t('新任务由 Antigravity 直接处理。', 'Antigravity handles new tasks directly.'));
    permissionChoice.disabled = engineChoice.disabled = !panelReady || saving;
    renderEngineTip('engine-tip', panelReady && engineChoice.value);
    const opencode = panelReady && engineChoice.value === 'opencode';
    document.getElementById('execution-opencode').hidden = !opencode;
    harness.display(panelReady && engineChoice.value === 'dsh', saving);
    claude.display(panelReady && engineChoice.value === 'claude', saving);
    tokenInput.disabled = !panelReady || saving || confirmedTokens == null;
    document.getElementById('execution-token-field').hidden = !panelReady || confirmedTokens == null;
    modelChoice.setDisabled(!opencode || saving || loadingModels);
    refreshModelsButton.disabled = !opencode || saving || loadingModels;
    outputDirectoryInput.disabled = !panelReady || saving || !outputDirectorySupported;
    refreshModelsButton.setAttribute('aria-busy', String(loadingModels));
  }

  async function refreshModelCatalog(force = false) {
    if (loadingModels || confirmedEngine !== 'opencode' || !panelReady) return;
    const current = ++catalogGeneration;
    loadingModels = true;
    showSettingsFeedback(modelFeedback, force ? t('正在刷新模型…', 'Refreshing models…') : '');
    updatePanelControls();
    try {
      const catalog = await request('opencode_list_models', { panel, ...(force && { refresh: true }) });
      if (current !== catalogGeneration) return;
      if (!Array.isArray(catalog.models) || catalog.models.some((id) => typeof id !== 'string')) {
        throw new Error(t('模型列表格式有误。', 'Invalid model list.'));
      }
      modelChoice.render(confirmedModel, catalog);
      showSettingsFeedback(modelFeedback, catalog.models.length ? '' : t('OpenCode 暂未列出可用模型。', 'OpenCode has no available models.'));
    } catch (error) {
      if (current !== catalogGeneration) return;
      modelChoice.unavailable();
      showSettingsFeedback(modelFeedback, t('读取模型列表失败。', 'Could not load models. ') + (error.message || String(error)), 'error');
    } finally {
      if (current === catalogGeneration) {
        loadingModels = false;
        updatePanelControls();
        void syncLevel();
      }
    }
  }

  async function refreshPanel(changes = {}) {
    const current = ++generation;
    poll.cancel();
    readingPanel = true;
    let wait = 15_000;
    const { enabled, engine, model, outputDirectory, dshModel, dshEffort, dshTeam, claudeModel, claudeEffort, language } = changes;
    const savingClaude = claudeModel !== undefined || claudeEffort !== undefined;
    const savingDsh = dshModel !== undefined || dshEffort !== undefined || dshTeam !== undefined;
    const tokenKey = outputTokenKey(confirmedEngine);
    const savingTokens = changes[tokenKey] !== undefined;
    saving = Object.keys(changes).length > 0;
    updatePanelControls();
    if (engine !== undefined || savingDsh || savingClaude) showSettingsFeedback(engineFeedback, t('正在保存…', 'Saving…'));
    if (model !== undefined) showSettingsFeedback(modelFeedback, t('正在保存…', 'Saving…'));
    if (savingTokens) showSettingsFeedback(tokenFeedback, t('正在保存…', 'Saving…'));
    if (outputDirectory !== undefined) showSettingsFeedback(outputFeedback, t('正在保存…', 'Saving…'));
    try {
      const state = await request('opencode_switch', { panel, ...changes });
      if (current !== generation) return;
      if ((changes.permissionMode && state.permissionMode !== changes.permissionMode)
        || (language !== undefined && state.language !== language)
        || (engine !== undefined && state.engine !== engine)
        || (dshModel !== undefined && (state.dshModel || null) !== dshModel)
        || (dshEffort !== undefined && (state.dshEffort ?? null) !== dshEffort)
        || (dshTeam !== undefined && (state.dshTeam ?? null) !== dshTeam)
        || (claudeModel !== undefined && (state.claudeModel ?? null) !== claudeModel)
        || (claudeEffort !== undefined && (state.claudeEffort ?? null) !== claudeEffort)
        || (model !== undefined && state.model !== model)
        || (savingTokens && state[tokenKey] !== changes[tokenKey])
        || (outputDirectory !== undefined && state.outputDirectory !== outputDirectory)) {
        throw new Error(t('请重载窗口后重试保存。', 'Reload the window and save again.'));
      }
      applyLanguage(state.language);
      confirmedState = state;
      panelFailures = 0;
      if (live.has(state.last?.status) || (state.last?.status === 'unknown' && !state.last.acceptance)) wait = 2500;
      confirmedEnabled = toggle.checked = state.enabled;
      confirmedPermission = permissionChoice.value = state.permissionMode || 'smart';
      if (changes.permissionMode) showSettingsFeedback(permissionFeedback, '');
      showSettingsFeedback(document.getElementById('switch-feedback'), '');
      setText(document.getElementById('plugin-current'), 'v' + (state.pluginVersion || version));
      const nextEngine = state.engine ?? 'opencode';
      const loadCatalog = !panelReady || confirmedEngine !== nextEngine;
      confirmedEngine = nextEngine;
      displayEngine(nextEngine);
      confirmedModel = state.model ?? confirmedModel;
      confirmedDsh = dshSelection(state);
      harness.render(confirmedDsh);
      const nextClaude = claudeSelection(state);
      if (loadCatalog || savingClaude || !sameClaude(confirmedClaude, nextClaude)) claude.render(nextClaude);
      confirmedClaude = nextClaude;
      if (confirmedEngine === 'claude') void claude.load(panel);
      confirmedTokens = state[outputTokenKey(confirmedEngine)];
      if (loadCatalog || savingTokens || document.activeElement !== tokenInput) {
        tokenInput.value = String(confirmedTokens ?? defaultOutputTokens);
      }
      if (loadCatalog || savingTokens) showSettingsFeedback(tokenFeedback, '');
      panelTools.syncGlobal(confirmedEngine, confirmedModel, confirmedDsh, state);
      if (modelChoice.value() !== confirmedModel) modelChoice.render(confirmedModel);
      if (Object.keys(changes).some((key) => key !== 'language')) panelTools.syncConversation();
      outputDirectorySupported = typeof state.outputDirectory === 'string';
      if (outputDirectorySupported) {
        confirmedOutputDirectory = state.outputDirectory;
        if (outputDirectoryInput.value !== confirmedOutputDirectory &&
            (outputDirectory !== undefined || document.activeElement !== outputDirectoryInput)) {
          outputDirectoryInput.value = confirmedOutputDirectory;
        }
      } else {
        showSettingsFeedback(outputFeedback, t('重载窗口后可设置默认产物目录。', 'Reload the window to set the output folder.'));
      }
      panelReady = true;
      if (loadCatalog) {
        if (confirmedEngine === 'dsh') void harness.load(panel);
        else if (confirmedEngine === 'opencode') void refreshModelCatalog();
      }
      if (engine !== undefined || savingDsh || savingClaude) showSettingsFeedback(engineFeedback, '');
      if (model !== undefined) showSettingsFeedback(modelFeedback, '');
      if (outputDirectory !== undefined) showSettingsFeedback(outputFeedback, '');
      status.showLatest(state.last);
    } catch (error) {
      if (current !== generation) return;
      wait = retryDelay(++panelFailures);
      languageChoice.value = locale();
      toggle.checked = confirmedEnabled;
      displayEngine(confirmedEngine);
      harness.render(confirmedDsh);
      claude.render(confirmedClaude);
      if (modelChoice.value() !== confirmedModel) modelChoice.render(confirmedModel);
      const message = error.message || String(error);
      if (changes.permissionMode) {
        permissionChoice.value = confirmedPermission;
        showSettingsFeedback(permissionFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
      } else if (savingTokens) {
        tokenInput.value = String(confirmedTokens);
        showSettingsFeedback(tokenFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
      } else if (outputDirectory !== undefined) {
        outputDirectoryInput.value = confirmedOutputDirectory;
        showSettingsFeedback(outputFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
      } else if (language !== undefined) showSettingsFeedback(document.getElementById('switch-feedback'),
        t('语言设置未保存。', 'Could not save language. ') + message, 'error');
      else if (engine !== undefined) showSettingsFeedback(engineFeedback, t('引擎切换失败。', 'Could not change engine. ') + message, 'error');
      else if (savingDsh) showSettingsFeedback(engineFeedback, t('Harness 设置未保存。', 'Could not save Harness settings. ') + message, 'error');
      else if (savingClaude) showSettingsFeedback(engineFeedback, t('Claude Code 设置未保存。', 'Could not save Claude Code settings. ') + message, 'error');
      else if (model !== undefined) showSettingsFeedback(modelFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
      else if (enabled !== undefined) showSettingsFeedback(document.getElementById('switch-feedback'), t('模式切换失败。', 'Could not change mode. ') + message, 'error');
      else status.showError(message);
    } finally {
      if (current === generation) {
        saving = false;
        readingPanel = false;
        updatePanelControls();
        if (!panelFailures) void syncLevel();
        if (settingsVisible) poll.schedule(() => refreshPanel(), wait);
      }
    }
  }

  const panelTools = createPanelTools({
    request, openLink, chat,
    refreshModels: () => confirmedEngine === 'dsh' ? harness.load(panel, undefined, true)
      : confirmedEngine === 'claude' ? claude.load(panel, undefined, true)
      : confirmedEngine === 'opencode' && refreshModelCatalog(true),
    describeModel: modelChoice.describe,
    onSection(section) {
      settingsVisible = section === 'settings';
      updates.setVisible(settingsVisible);
      poll.cancel();
      if (settingsVisible && !readingPanel) return poll.schedule(() => refreshPanel());
    },
    refreshGlobal: () => refreshPanel(),
  });

  languageChoice.addEventListener('change', () => refreshPanel({ language: languageChoice.value }));
  permissionChoice.addEventListener('change', () => refreshPanel({ permissionMode: permissionChoice.value }));
  toggle.addEventListener('change', () => refreshPanel({ enabled: toggle.checked }));
  engineChoice.addEventListener('change', (event) => {
    const engine = event?.target.value ?? engineChoice.value;
    if (engineChoice.disabled || !engineOptions.some(([id]) => id === engine)) return;
    displayEngine(engine);
    return refreshPanel({ engine });
  });
  refreshModelsButton.addEventListener('click', () => refreshModelCatalog(true));
  tokenInput.addEventListener('change', () => {
    if (tokenInput.disabled) return;
    const value = Number(tokenInput.value);
    if (!Number.isSafeInteger(value) || value <= 0) {
      tokenInput.value = String(confirmedTokens);
      return showSettingsFeedback(tokenFeedback, t('请输入正整数。', 'Enter a positive whole number.'), 'error');
    }
    showSettingsFeedback(tokenFeedback, '');
    if (value !== confirmedTokens) return refreshPanel({ [outputTokenKey(confirmedEngine)]: value });
  });
  tokenInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) tokenInput.blur();
  });
  outputDirectoryInput.addEventListener('change', () => {
    const outputDirectory = outputDirectoryInput.value.trim();
    if (outputDirectory !== confirmedOutputDirectory) void refreshPanel({ outputDirectory });
  });
  outputDirectoryInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) outputDirectoryInput.blur();
  });

  function reset(id) {
    // Invalidate both reads before a different card can reuse these controls.
    ++generation;
    ++catalogGeneration;
    poll.cancel();
    panel = id;
    panelConversationId = undefined;
    settingsVisible = Boolean(panel);
    readingPanel = saving = loadingModels = false;
    panelReady = false;
    panelFailures = 0;
    harness.reset();
    claude.reset();
    panelTools.reset(panel);
    if (!panel) updates.reset();
  }

  function open(meta, host) {
    confirmedEngine = 'opencode';
    displayEngine(confirmedEngine);
    confirmedDsh = dshSelection();
    harness.render(confirmedDsh);
    confirmedClaude = claudeSelection();
    confirmedModel = '';
    confirmedEnabled = false;
    confirmedOutputDirectory = '';
    outputDirectorySupported = false;
    toggle.checked = false;
    document.getElementById('plugin-current').textContent = 'v' + version;
    status.showLatest();
    confirmedTokens = undefined;
    outputDirectoryInput.value = '';
    showSettingsFeedback(engineFeedback, '');
    showSettingsFeedback(outputFeedback, '');
    modelChoice.render('', { models: [] });
    const focus = meta?.focusConversationId;
    const contextId = host?.conversationId;
    // Only an explicit conversation ID from this panel can bind it. Never
    // substitute an MCP session, workspace, title, or last active job.
    const conflict = focus && contextId && String(focus).toLowerCase() !== String(contextId).toLowerCase();
    panelConversationId = conflict ? '' : (focus || contextId || '');
    void refreshPanel();
    if (panelConversationId || conflict || isAuxPaneContext(host)) {
      void panelTools.bindConversation(panelConversationId, focus && !conflict ? meta.focusWorkspace : '', true);
    }
    updates.reset(panel);
  }

  function contextChanged(context) {
    // Context notifications can be partial (for example theme-only).
    if (!panel || !context || !Object.hasOwn(context, 'conversationId')) return;
    const next = context.conversationId || '';
    if (next === panelConversationId) return;
    panelConversationId = next;
    void panelTools.bindConversation(next);
  }

  function relocalize() {
    if (!panel) return;
    harness.relocalize();
    claude.relocalize();
    updates.relocalize();
    modelChoice.relocalize();
    panelTools.relocalize();
  }

  return { reset, open, contextChanged, relocalize };
}
