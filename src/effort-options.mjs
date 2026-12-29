import { claudeEfforts, dshEfforts } from './engines.mjs';

// A missing list means the provider did not describe its capabilities.
// An explicit empty list means this model only has a default setting.
export function effortOptions(engine, catalog, model) {
  if (!catalog) return;
  const id = model || catalog.defaultModel || catalog.currentModel;
  const levels = engine === 'claude' ? catalog.efforts
    : id && Object.hasOwn(catalog.variants ?? {}, id) ? catalog.variants[id] : undefined;
  if (!Array.isArray(levels)) return;
  if (engine === 'dsh') return dshEfforts.filter(level => levels.includes(level));
  if (engine === 'claude') return claudeEfforts.filter(level => levels.includes(level));
  return [...new Set(levels.filter(level => typeof level === 'string' && level))];
}

// Provider-specific OpenCode variants need not be ordered reasoning levels.
// Do not silently select an arbitrary named variant when there is no match.
export function recommendEffort(levels, requested) {
  if (!requested || requested === 'default' || !levels || levels.includes(requested)) return requested;
  return ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'thinking'].find(id => levels.includes(id)) ?? '';
}
