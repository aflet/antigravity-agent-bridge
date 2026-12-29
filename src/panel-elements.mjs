import { t, locale } from './i18n.mjs';

export function date(value) {
  return new Date(value).toLocaleString(locale(), { hour12: false });
}

export function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

export function badge(text, level) {
  const element = node('span', 'badge', text);
  if (level !== undefined) element.dataset.level = level;
  return element;
}

export function configSourceText(source) {
  if (source === 'once') return t('仅本次执行', 'This run only');
  if (source === 'conversation') return t('会话配置', 'Conversation settings');
  if (source === 'project') return t('项目配置', 'Project settings');
  if (source === 'global') return t('全局默认', 'Global defaults');
  return '';
}

export function showSettingsFeedback(element, message, level = '') {
  if (element.textContent !== message) element.textContent = message;
  element.dataset.level = level;
  element.hidden = !message;
}
