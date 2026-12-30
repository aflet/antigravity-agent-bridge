import { outputTokenKey } from './engines.mjs';
import { effortOptions, recommendEffort } from './effort-options.mjs';

function unavailableModel(model) {
  return {
    available: false,
    missingModel: model,
    warning: '预设引用的模型 ' + model + ' 不在本机模型列表中。',
    warningEn: 'The preset model ' + model + ' is not in the local model list.',
  };
}

// Expand a named preset into conversation overrides. Fields that follow the
// engine default are kept explicit so a saved preset is not overridden by
// project or global settings.
export function presetToConversationOverrides(preset = {}) {
  const engine = preset.engine;
  const overrides = { engine };
  if (engine === 'opencode') {
    overrides.model = typeof preset.model === 'string' ? preset.model : '';
  } else if (engine === 'dsh') {
    overrides.dshModel = typeof preset.dshModel === 'string' ? preset.dshModel : '';
    overrides.dshEffort = preset.dshEffort || 'default';
    overrides.dshTeam = typeof preset.dshTeam === 'boolean' ? preset.dshTeam : null;
  } else if (engine === 'claude') {
    overrides.claudeModel = typeof preset.claudeModel === 'string' ? preset.claudeModel : '';
    overrides.claudeEffort = preset.claudeEffort || 'default';
  }
  if (engine) {
    overrides[outputTokenKey(engine)] = Number.isSafeInteger(preset.maxOutputTokens) && preset.maxOutputTokens > 0
      ? preset.maxOutputTokens : null;
  }
  return overrides;
}

// Expand a named preset into global settings changes accepted by opencode_switch.
export function presetToGlobalChanges(preset = {}) {
  const engine = preset.engine;
  const changes = { engine };
  if (engine === 'opencode') {
    changes.model = typeof preset.model === 'string' ? preset.model : '';
  } else if (engine === 'dsh') {
    changes.dshModel = typeof preset.dshModel === 'string' ? preset.dshModel : '';
    changes.dshEffort = preset.dshEffort && preset.dshEffort !== 'default' ? preset.dshEffort : null;
    changes.dshTeam = typeof preset.dshTeam === 'boolean' ? preset.dshTeam : null;
  } else if (engine === 'claude') {
    changes.claudeModel = preset.claudeModel || null;
    changes.claudeEffort = preset.claudeEffort && preset.claudeEffort !== 'default' ? preset.claudeEffort : null;
  }
  if (Number.isSafeInteger(preset.maxOutputTokens) && preset.maxOutputTokens > 0) {
    changes[outputTokenKey(engine)] = preset.maxOutputTokens;
  }
  return changes;
}

// Sticky fallback check: only a non-empty local catalog can invalidate a preset.
// An empty or unavailable catalog leaves the preset untouched for the user to
// retry after refreshing.
export function checkPresetAvailability(preset = {}, catalog) {
  const models = Array.isArray(catalog?.models) ? catalog.models.filter((item) => typeof item === 'string') : [];
  if (!models.length) return { available: true };
  const engine = preset.engine;
  if (!['opencode', 'dsh', 'claude'].includes(engine)) return { available: true };
  const raw = engine === 'opencode' ? preset.model : preset[engine + 'Model'];
  const selection = typeof raw === 'string' ? raw.trim() : '';
  const [model, effort] = engine === 'opencode' ? selection.split('#') : [selection, preset[engine + 'Effort']];
  if (model && !models.includes(model)) return unavailableModel(selection);
  const available = effortOptions(engine, catalog, model);
  const recommended = recommendEffort(available, effort);
  if (recommended !== effort) {
    // Resolve a copy for the target scope. The original preset remains reusable.
    const resolved = { ...preset };
    if (engine === 'opencode') resolved.model = model + (recommended ? '#' + recommended : '');
    else resolved[engine + 'Effort'] = recommended || 'default';
    return {
      available: true, resolved,
      notice: ['预设中的 ' + effort + ' 暂不可用，已自动选择 ' + (recommended || '模型默认') + '。',
        'The preset level ' + effort + ' is unavailable. Automatically selected ' + (recommended || 'the model default') + '.'],
    };
  }
  return { available: true };
}
