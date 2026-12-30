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

// Catalog order is provider-specific. Match known levels by rank and keep
// the provider's exact spelling on the wire. Custom modes have no implied rank.
const rank = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'thinking', 'off', 'none'];

export function recommendEffort(levels, requested) {
  if (!requested || requested === 'default' || !levels || levels.includes(requested)) return requested;
  for (const id of rank) {
    const match = levels.find(value => typeof value === 'string' && value.toLowerCase() === id);
    if (match) return match;
  }
  return '';
}

export function effortCorrection(engine, model, previous, levels) {
  const next = recommendEffort(levels, previous);
  if (next && next !== previous) return { engine, model: model || '', previous, next };
}

export function effortPatch({ engine, model, next }) {
  return engine === 'opencode' ? { model: model + '#' + next } : { [engine + 'Effort']: next };
}
