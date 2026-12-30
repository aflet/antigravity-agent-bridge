import { t } from './i18n.mjs';
import { effortPatch } from './effort-options.mjs';

export function scopedCorrection(engine, opencode, harness, claude, model, dsh, anthropic) {
  if (engine === 'opencode') return opencode.value() === model ? opencode.correction() : undefined;
  if (engine === 'dsh') {
    const { dshModel, dshEffort } = harness.value();
    if (dshModel === dsh.dshModel && dshEffort === dsh.dshEffort) return harness.correction();
  } else if (engine === 'claude') {
    const { claudeModel, claudeEffort } = claude.value();
    if (claudeModel === anthropic.claudeModel && claudeEffort === anthropic.claudeEffort) return claude.correction();
  }
}

export function effortAdvice(previous, selected, inherited = false) {
  return (inherited ? t('继承的 ', 'The inherited level ') : t('已保存的 ', 'The saved level ')) +
    previous + t(' 暂不可用，已自动选择 ', ' is unavailable. Automatically selected ') + selected + t('。', '.');
}

// Scope and selection must still match when the reply arrives. Never submit
// other fields from the editor, which may include uncommitted project edits.
export function effortSync(request, context, apply, error) {
  const pending = new Set();
  return async function sync() {
    const args = context();
    if (!args) return;
    const key = JSON.stringify(args);
    if (pending.has(key)) return;
    pending.add(key);
    try {
      const result = await request('opencode_sync_effort', args);
      if (JSON.stringify(context()) !== key) return;
      if (result?.saved) apply(effortPatch(args));
      else error(t('推理等级未保存，请刷新模型列表。', 'Effort was not saved. Refresh the model list.'));
    } catch {
      if (JSON.stringify(context()) === key) error(t('推理等级保存失败，请刷新后重试。', 'Could not save effort. Refresh and try again.'));
    } finally {
      pending.delete(key);
    }
  };
}
