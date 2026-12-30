import { t } from './i18n.mjs';

// Keep the backing value on refresh, but don't offer it as a selectable level.
export function effortPlaceholder(value) {
  const option = new Option(t('请选择推理等级', 'Choose a reasoning level'), value);
  option.disabled = option.hidden = true;
  return option;
}

export function effortAdvice(previous, recommendation, inherited = false) {
  return (inherited ? t('继承的 ', 'The inherited level ') : t('已保存的 ', 'The saved level ')) +
    previous + t(' 未在当前模型的推理等级中列出。建议选择 ', ' is missing from the current model’s reasoning levels. We recommend ') +
    recommendation + t('。', '.');
}
