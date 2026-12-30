import { inheritedModel, modelPicker } from './model-view.mjs';
import { effortSync, scopedCorrection } from './effort-view.mjs';
import { effortPatch } from './effort-options.mjs';
import { engineName, isClaudeModel, outputTokenKey, outputTokenKeys } from './engines.mjs';
import { claudePicker, claudeSelection, sameClaude } from './claude-view.mjs';
import { dshPicker, dshSelection, sameDsh } from './dsh-view.mjs';
import { t } from './i18n.mjs';
import { renderEngineTip } from './engine-tip.mjs';
import { showSettingsScope } from './permission-view.mjs';

const byId = (id) => document.getElementById(id);
const messages = new Map([
  ['正在读取项目模型…', 'Loading project models…'],
  ['模型列表暂不可用，点击「读取」重试。', 'Model list unavailable. Select Load to try again.'],
  ['请先选择项目或输入绝对路径。', 'Select a project or enter an absolute path.'],
  ['检查时限须为 1 到 300 秒的整数。', 'Enter a whole number from 1 to 300 seconds.'],
  ['环境变量格式无效，请按每行 KEY=VALUE 填写。', 'Invalid environment variable. Use one KEY=VALUE pair per line.'],
  ['环境变量名无效。', 'Invalid environment variable name.'],
  ['环境变量不能覆盖执行器保留变量。', 'Reserved executor variables cannot be overridden.'],
  ['环境变量值过长或包含无效字符。', 'Environment variable value is too long or contains invalid characters.'],
  ['检查环境变量最多 32 项。', 'At most 32 check environment variables are supported.'],
  ['检查工作目录不能包含换行或空字符。', 'The check working folder cannot contain line breaks or null characters.'],
  ['最大输出 Token 须为正整数，或留空继承全局。', 'Enter a positive whole number or leave blank to inherit the global limit.'],
  ['输出上限未保存，请重载后重试。', 'Output limit not saved. Reload and try again.'],
  ['正在读取项目…', 'Loading project…'], ['正在保存…', 'Saving…'],
  ['引擎未保存，重载窗口后重试。', 'Engine not saved. Reload the window and try again.'],
  ['Harness 设置未保存，重载窗口后重试。', 'Harness settings not saved. Reload the window and try again.'],
  ['Claude Code 模型标识无效。', 'Invalid Claude Code model ID.'],
  ['Claude Code 模型未保存。', 'Could not save the Claude Code model.'],
  ['已保存，下次委托生效。', 'Saved. Applies to the next task.'],
  ['已恢复全局设置。', 'Restored global settings.'],
]);

export function projectEditor(request, showFeedback, rememberNames, onChanged) {
  const scope = byId('scope-project');
  const defaults = byId('scope-global');
  const list = byId('project-list');
  const input = byId('project-path');
  const load = byId('project-load');
  const editor = byId('project-editor');
  const paused = byId('project-paused');
  const engine = byId('project-engine');
  const tokens = byId('project-output-tokens');
  let globalSettings = {};
  let draftLimits = {};
  let savedLimits = {};
  let currentLimitKey;
  const harness = dshPicker('project', showEffective, request, catalogReady);
  const claude = byId('project-claude');
  const claudeChoice = claudePicker('project', request, showEffective, catalogReady);
  let savedClaude = claudeSelection();
  let claudeRequest;
  const opencode = byId('project-opencode');
  const modelChoice = modelPicker({ project: true, onChange: showEffective });
  const modelNote = byId('project-model-note');
  const inherit = byId('project-inherit');
  const output = byId('project-output');
  const verifier = byId('project-verifier');
  const verifierTimeout = byId('project-verifier-timeout');
  const verifierDirectory = byId('project-verifier-directory');
  const verifierEnv = byId('project-verifier-env');
  const save = byId('project-save');
  const reset = byId('project-reset');
  const note = byId('project-note');
  let panel;
  let workspace;
  let inheritedDirectory = '';
  let globalEngine = 'opencode';
  let globalModel;
  let globalDsh = dshSelection();
  let savedEngine;
  let savedModel;
  let savedDsh = dshSelection();
  let effective;
  let revision = 0;
  let catalogId = 0;
  let loading = false;
  let catalogRequested = false;
  let modelRequest;
  let harnessRequest;
  let editing = false;
  let projects;
  const notes = new Map();
  const syncLevel = effortSync(request, () => {
    if (!panel || !workspace || editor.hidden || editing || engine.value !== savedEngine) return;
    const selected = savedEngine || globalEngine;
    if (selected === 'opencode' && loading) return;
    const correction = scopedCorrection(selected, modelChoice, harness, claudeChoice,
      savedModel ?? inheritedModel, savedDsh, savedClaude);
    if (correction) return { panel, workspace, ...correction };
  }, patch => {
    if (patch.model) modelChoice.render(savedModel = patch.model);
    if (patch.dshEffort) {
      savedDsh = { ...savedDsh, ...patch };
      harness.render({ ...harness.value(), ...patch });
    }
    if (patch.claudeEffort) claudeChoice.render(savedClaude = { ...savedClaude, ...patch });
    Object.assign(effective, patch);
    showEffective();
    onChanged?.(workspace);
  }, message => feedback(note, message, 'error'));

  function catalogReady() {
    showEffective();
    void syncLevel();
  }

  function feedback(element, message, level) {
    notes.set(element, { message, level });
    showFeedback(element, t(message, messages.get(message) ?? message), level);
  }

  function setBusy(busy) {
    editing = busy;
    for (const el of [list, input, load, save, reset, paused, engine, tokens, inherit,
      verifier, verifierTimeout, verifierDirectory, verifierEnv]) el.disabled = busy;
    modelChoice.setDisabled(busy || loading || opencode.hidden);
    harness.display((engine.value || globalEngine) === 'dsh' && !editor.hidden, busy);
    claudeChoice.display(!claude.hidden, busy);
    output.disabled = busy || inherit.checked;
  }

  function mode(project) {
    showSettingsScope(project ? 'project' : 'global');
  }

  function renderOptions(value) {
    list.replaceChildren(new Option(t('选择最近或已配置的项目', 'Select a recent or configured project'), ''),
      ...projects.map((item) => new Option((item.saved ? t('已配置 · ', 'Configured · ') : '') + item.workspace, item.workspace)));
    list.value = value;
  }

  async function options(current) {
    const data = await request('opencode_project', { panel, action: 'list' });
    if (current !== revision) return;
    projects = data.projects;
    renderOptions(workspace || '');
  }

  async function open() {
    if (!byId('project-settings').hidden) return;
    mode(true);
    if (workspace && !editor.hidden) showEngine();
    const current = ++revision;
    setBusy(true);
    try {
      await options(current);
    } catch (error) {
      if (current === revision) feedback(note, error.message, 'error');
    } finally {
      if (current === revision) setBusy(false);
    }
  }

  function showEffective() {
    const selected = engine.value || globalEngine;
    renderEngineTip('project-engine-tip', selected);
    const pending = engine.value !== savedEngine || modelChoice.value() !== (savedModel ?? inheritedModel) ||
      !sameDsh(harness.value(), savedDsh) || !sameClaude(claudeChoice.value(), savedClaude) ||
      Object.keys(draftLimits).some(key => draftLimits[key] !== savedLimits[key]);
    const text = pending ? t('待保存', 'Unsaved') : effective.enabled ? t('当前生效', 'Active') : t('当前已暂停', 'Paused');
    const fields = [text, engineName(selected)];
    if (selected === 'opencode') {
      const choice = modelChoice.value();
      fields.push(modelChoice.describe(modelChoice.effectiveSelection(choice === inheritedModel ? globalModel : choice)));
    }
    if (selected === 'dsh') fields.push(harness.describe(globalDsh));
    if (selected === 'claude') {
      const chosen = claudeChoice.value();
      const effort = claudeChoice.effectiveEffort();
      fields.push(chosen.claudeModel || globalSettings.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'));
      if (effort && effort !== 'default') fields.push(t('推理 ', 'Effort ') + effort);
    }
    fields.push(effective.outputDirectory || 'opencode-output');
    byId('project-effective').textContent = fields.join(' · ');
  }

  function inheritedEngine() {
    claudeChoice.inherit(globalSettings);
    byId('project-engine-inherit').textContent = t('继承全局 · ', 'Inherit · ') + engineName(globalEngine);
  }

  function showEngine(refresh = false) {
    inheritedEngine();
    modelChoice.inherit(globalModel);
    const selected = engine.value || globalEngine;
    const key = outputTokenKey(selected);
    byId('project-token-field').hidden = globalSettings[key] == null;
    if (currentLimitKey !== key) tokens.value = String(draftLimits[key] ?? '');
    currentLimitKey = key;
    tokens.placeholder = String(globalSettings[key] ?? '');
    opencode.hidden = selected !== 'opencode';
    claudeChoice.display(selected === 'claude', editing);
    if (selected === 'claude') claudeRequest = claudeChoice.load(panel, workspace, refresh);
    harness.inherit(globalDsh);
    harness.display(selected === 'dsh', editing);
    if (selected === 'dsh') harnessRequest = harness.load(panel, workspace, refresh);
    if (!opencode.hidden && (!catalogRequested || (refresh && !loading))) modelRequest = loadModels(refresh);
    modelChoice.setDisabled(editing || loading || opencode.hidden);
    showEffective();
  }

  function syncGlobal(value, model, defaults, limits = {}) {
    if (value === globalEngine && model === globalModel && sameDsh(defaults, globalDsh) &&
        sameClaude(claudeSelection(limits), claudeSelection(globalSettings)) && outputTokenKeys.every(key => limits[key] === globalSettings[key])) return;
    globalSettings = limits;
    globalEngine = value;
    globalModel = model;
    globalDsh = defaults;
    if (workspace && !editor.hidden && !byId('project-settings').hidden) showEngine();
  }

  async function loadModels(refresh) {
    const id = ++catalogId;
    catalogRequested = true;
    loading = true;
    feedback(modelNote, '正在读取项目模型…');
    try {
      const catalog = await request('opencode_list_models', { panel, workspace, ...(refresh && { refresh: true }) });
      if (id !== catalogId) return;
      modelChoice.render(modelChoice.value(), catalog);
      rememberNames(workspace, catalog.names ?? {});
      showEffective();
      feedback(modelNote, '');
    } catch {
      if (id === catalogId) {
        modelChoice.unavailable();
        feedback(modelNote, '模型列表暂不可用，点击「读取」重试。', 'error');
      }
    } finally {
      if (id === catalogId) {
        loading = false;
        modelChoice.setDisabled(editing || opencode.hidden);
        void syncLevel();
      }
    }
  }

  async function edit(action, refreshModels = false) {
    const path = action === 'read' ? input.value.trim() : workspace;
    if (!path) return feedback(note, '请先选择项目或输入绝对路径。', 'error');
    const current = ++revision;
    const refresh = action === 'read' && (refreshModels || workspace === path);
    if (action === 'read') {
      ++catalogId;
      harness.reset();
      claudeChoice.reset();
      catalogRequested = false;
      loading = false;
      editor.hidden = true;
    }
    const command = action === 'save' ? verifier.value.trim() : '';
    const timeoutSeconds = command ? Number(verifierTimeout.value) : 30;
    if (command && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300)) {
      return feedback(note, '检查时限须为 1 到 300 秒的整数。', 'error');
    }
    let verifierExtra = {};
    if (command) {
      const directory = verifierDirectory?.value.trim() ?? '';
      if (/[\0\r\n]/.test(directory)) return feedback(note, '检查工作目录不能包含换行或空字符。', 'error');
      if (directory) verifierExtra.directory = directory;
      const env = {};
      const lines = (verifierEnv?.value ?? '').replace(/\r\n?/g, '\n').split('\n');
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const index = line.indexOf('=');
        if (index <= 0) return feedback(note, '环境变量格式无效，请按每行 KEY=VALUE 填写。', 'error');
        const key = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > 128) {
          return feedback(note, '环境变量名无效。', 'error');
        }
        const reserved = ['TEMP', 'TMP', 'TMPDIR', 'OPENCODE_TASK_TEMP', 'OPENCODE_VERIFY_ARTIFACTS', 'OPENCODE_VERIFY_OUTPUT_DIRECTORY'];
        if (reserved.some((name) => name.toLowerCase() === key.toLowerCase())) {
          return feedback(note, '环境变量不能覆盖执行器保留变量。', 'error');
        }
        if (value.length > 4096 || /[\0\r\n]/.test(value)) {
          return feedback(note, '环境变量值过长或包含无效字符。', 'error');
        }
        env[key] = value;
      }
      if (Object.keys(env).length > 32) return feedback(note, '检查环境变量最多 32 项。', 'error');
      if (Object.keys(env).length) verifierExtra.env = env;
    }
    const selection = modelChoice.value();
    const { claudeModel, claudeEffort } = claudeChoice.value();
    if (action === 'save' && claudeModel && !isClaudeModel(claudeModel)) {
      return feedback(note, 'Claude Code 模型标识无效。', 'error');
    }
    if (action === 'save' && Object.values(draftLimits).some(value =>
      value != null && (!Number.isSafeInteger(value) || value <= 0))) {
      return feedback(note, '最大输出 Token 须为正整数，或留空继承全局。', 'error');
    }
    const selected = engine.value || globalEngine;
    const correction = selected === 'opencode' ? !loading && modelChoice.correction()
      : selected === 'dsh' ? harness.correction() : claudeChoice.correction();
    const overrides = action === 'save' ? {
      paused: paused.checked, engine: engine.value || null, model: selection === inheritedModel ? null : selection,
      ...harness.value(),
      claudeModel, claudeEffort,
      ...(correction && effortPatch(correction)),
      ...draftLimits,
      outputDirectory: inherit.checked ? null : output.value.trim(),
      verifier: command ? { command, timeoutSeconds, ...verifierExtra } : null,
    } : undefined;
    setBusy(true);
    feedback(note, action === 'read' ? '正在读取项目…' : '正在保存…');
    try {
      const state = await request('opencode_project', { panel, workspace: path, action, overrides });
      if (current !== revision) return;
      if (overrides && (state.overrides.engine ?? null) !== overrides.engine) throw new Error('引擎未保存，重载窗口后重试。');
      const settings = dshSelection(state.overrides);
      if (overrides && !sameDsh(settings, overrides)) throw new Error('Harness 设置未保存，重载窗口后重试。');
      if (overrides && !sameClaude(claudeSelection(state.overrides), overrides)) throw new Error('Claude Code 模型未保存。');
      if (overrides && Object.keys(draftLimits).some(key => (state.overrides[key] ?? null) !== draftLimits[key])) {
        throw new Error('输出上限未保存，请重载后重试。');
      }
      globalSettings = state.global;
      savedLimits = Object.fromEntries(outputTokenKeys
        .filter(key => globalSettings[key] != null).map(key => [key, state.overrides[key] ?? null]));
      draftLimits = { ...savedLimits };
      currentLimitKey = undefined;
      input.value = workspace = state.workspace;
      const message = action === 'read' ? '' : state.saved ? '已保存，下次委托生效。' : '已恢复全局设置。';
      modelChoice.render(state.overrides.model ?? inheritedModel, action === 'read' ? { models: [] } : undefined);
      paused.checked = state.overrides.paused;
      globalEngine = state.global.engine ?? 'opencode';
      globalModel = state.global.model ?? state.effective.model;
      savedDsh = settings;
      savedClaude = claudeSelection(state.overrides);
      claudeChoice.render(savedClaude);
      globalDsh = dshSelection(state.global);
      harness.render(savedDsh);
      savedEngine = engine.value = state.overrides.engine ?? '';
      savedModel = state.overrides.model;
      inherit.checked = state.overrides.outputDirectory === null;
      output.value = state.overrides.outputDirectory ?? '';
      verifier.value = state.overrides.verifier?.command ?? '';
      verifierTimeout.value = String(state.overrides.verifier?.timeoutSeconds ?? 30);
      verifierDirectory.value = state.overrides.verifier?.directory ?? '';
      verifierEnv.value = Object.entries(state.overrides.verifier?.env ?? {})
        .map(([key, value]) => key + '=' + value).join('\n');
      inheritedDirectory = state.global.outputDirectory;
      output.placeholder = (inherit.checked && inheritedDirectory) || 'opencode-output';
      effective = state.effective;
      showEngine(refresh);
      editor.hidden = false;
      feedback(note, message);
      if (action !== 'read') {
        onChanged?.(state.workspace || path);
        await options(current);
      }
    } catch (error) {
      if (current !== revision) return;
      if (action === 'read') editor.hidden = true;
      if (action === 'save') {
        harness.render(savedDsh);
        claudeChoice.render(savedClaude);
        if (!claude.hidden) void claudeChoice.load(panel, workspace);
        showEffective();
      }
      feedback(note, error.message, 'error');
    } finally {
      if (current === revision) {
        setBusy(false);
        if (action !== 'reset') void syncLevel();
      }
    }
  }

  async function navigate(path, target, active) {
    mode(true);
    const models = target === 'models';
    if (workspace !== path || editor.hidden) {
      input.value = path;
      const read = edit('read', models);
      void options(revision).catch(() => { /* The requested path can still be read directly. */ });
      await read;
    } else {
      // Preserve unsaved project fields when a diagnostic points back to the same editor.
      showEngine(models);
    }
    if (models && !editor.hidden) await (!claude.hidden ? claudeRequest : opencode.hidden ? harnessRequest : modelRequest);
    if (!active() || byId('project-settings').hidden || input.value !== path) return;
    if (editor.hidden) input.focus();
    else if (models) (claude.hidden ? byId(opencode.hidden ? 'project-dsh-model' : 'project-model') : byId('project-claude-model')).focus();
    else (inherit.checked ? inherit : output).focus();
  }

  function showGlobal() { mode(false); }
  defaults.addEventListener('click', showGlobal);
  scope.addEventListener('click', open);
  engine.addEventListener('change', () => showEngine());
  tokens.addEventListener('input', () => {
    draftLimits[currentLimitKey] = tokens.validity?.badInput ? NaN : tokens.value === '' ? null : Number(tokens.value);
    showEffective();
  });
  input.addEventListener('input', () => {
    ++catalogId;
    harness.reset();
    claudeChoice.reset();
    loading = false;
    editor.hidden = true;
    workspace = undefined;
    list.value = '';
    feedback(note, '');
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && !load.disabled) void edit('read');
  });
  list.addEventListener('change', () => {
    if (!list.value) return;
    input.value = list.value;
    return edit('read');
  });
  load.addEventListener('click', () => edit('read'));
  save.addEventListener('click', () => edit('save'));
  reset.addEventListener('click', () => edit('reset'));
  inherit.addEventListener('change', () => {
    output.disabled = inherit.checked;
    output.placeholder = (inherit.checked && inheritedDirectory) || 'opencode-output';
  });
  function resetEditor(id) {
    ++revision;
    ++catalogId;
    harness.reset();
    claudeChoice.reset();
    loading = false;
    panel = id;
    workspace = undefined;
    projects = undefined;
    notes.clear();
    mode(false);
    input.value = '';
    editor.hidden = true;
    feedback(note, '');
    setBusy(false);
  }
  // A language change must not re-read the project or replace draft values with
  // the last saved settings, even while the model catalog is loading.
  function relocalize() {
    if (projects) renderOptions(list.value);
    harness.relocalize();
    claudeChoice.relocalize();
    modelChoice.relocalize();
    inheritedEngine();
    if (workspace && !editor.hidden) showEffective();
    for (const [element, { message, level }] of notes) feedback(element, message, level);
  }
  return { reset: resetEditor, syncGlobal, navigate, showGlobal, relocalize };
}
