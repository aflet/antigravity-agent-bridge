import { engineName } from './engines.mjs';
import { t } from './i18n.mjs';
import { node, badge } from './panel-elements.mjs';

const byId = (id) => document.getElementById(id);

function emptySummary() {
  return { engine: null, model: null, paused: false, outputDirectory: null };
}

function summaryFromOverrides(overrides = {}) {
  const pick = (key) => overrides?.[key] !== null && overrides?.[key] !== undefined ? overrides[key] : null;
  let model = pick('model');
  if (model === null) model = pick('dshModel');
  if (model === null) model = pick('claudeModel');
  return {
    engine: pick('engine'),
    model,
    paused: overrides?.paused === true,
    outputDirectory: pick('outputDirectory'),
  };
}

export function shortId(id) {
  return id.slice(0, 8) + '…' + id.slice(-4);
}

export function shortWorkspace(value) {
  if (!value) return t('未记录工作区', 'No workspace');
  return value.split(/[\\/]/).filter(Boolean).pop() || value;
}

function relativeTime(value) {
  if (!Number.isFinite(value) || value <= 0) return t('时间未知', 'Unknown time');
  const diff = Math.max(0, Date.now() - value);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return t('刚刚', 'Just now');
  if (minutes < 60) return t(minutes + ' 分钟前', minutes + ' min ago');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(hours + ' 小时前', hours + ' h ago');
  const days = Math.floor(hours / 24);
  return t(days + ' 天前', days + ' d ago');
}

export function conversationList({ selection, onSelect, onRefresh, onPrune }) {
  const search = byId('conversation-search');
  const filter = byId('conversation-filter');
  const workspaceFilter = byId('conversation-workspace-filter');
  const list = byId('conversation-list');
  const refresh = byId('conversation-refresh');
  const pruneArchived = byId('conversation-prune-archived');
  let conversations;
  let rows = [];
  let workspaces = [];
  let workspaceQuery = '';
  let filterMode = 'all';

  function renderFilters() {
    if (workspaceQuery && !workspaces.includes(workspaceQuery)) workspaceQuery = '';
    workspaceFilter.replaceChildren(new Option(t('全部工作区', 'All workspaces'), ''),
      ...workspaces.map((item) => new Option(item, item)));
    workspaceFilter.value = workspaceQuery;
    filter.value = filterMode;
  }

  function replace(items = conversations ?? [], edits = []) {
    conversations = Array.isArray(items) ? items.map(item => ({ ...item })) : [];
    for (const state of edits) merge(state);
    reindex();
  }

  // Build the sort order and searchable text only when the records change.
  function reindex() {
    workspaces = [...new Set(conversations.map(item => item.workspace).filter(Boolean))];
    rows = conversations.map(item => ({
      item,
      text: [item.alias, item.title, item.workspace, item.conversationId].filter(Boolean).join(' ').toLowerCase(),
    })).sort((a, b) => (b.item.updatedAt || 0) - (a.item.updatedAt || 0));
    renderFilters();
    render();
  }

  function render() {
    const { conversationId, boundId } = selection();
    const recentId = rows[0]?.item.conversationId;
    const term = search.value.trim().toLowerCase();
    const visible = rows.filter(({ item, text }) => {
      if (filterMode === 'saved' && !item.saved) return false;
      if (workspaceQuery && item.workspace !== workspaceQuery) return false;
      return !term || text.includes(term);
    });
    if (!visible.length) {
      list.replaceChildren(node('p', 'conversation-empty muted', t('没有匹配的会话。', 'No matching conversations.')));
      return;
    }
    const cards = visible.map(({ item }) => {
      const card = node('button', 'conversation-card');
      card.type = 'button';
      card.title = [item.title, item.workspace, item.conversationId].filter(Boolean).join(' · ');
      card.setAttribute('aria-pressed', String(item.conversationId === conversationId));
      card.dataset.conversationId = item.conversationId;
      if (item.conversationId === conversationId) card.className += ' selected';
      const head = node('span', 'conversation-card-head');
      const titleEl = node('strong', 'conversation-title', item.alias || item.title || item.conversationId);
      titleEl.title = item.conversationId;
      head.append(titleEl);
      if (item.conversationId === recentId) head.append(badge(t('最近活跃', 'Recent'), 'active'));
      if (item.conversationId === boundId) head.append(badge(t('关联会话', 'Linked'), 'active'));
      if (item.archived) head.append(badge(t('已归档', 'Archived'), 'warning'));
      if (item.saved) head.append(badge(t('已配置', 'Configured'), 'active'));
      const badges = node('span', 'conversation-badges');
      const summary = item.overridesSummary ?? emptySummary();
      if (summary.engine) badges.append(badge(engineName(summary.engine)));
      if (summary.model !== null && summary.model !== undefined) {
        badges.append(badge(summary.model === '' ? t('默认模型', 'Default model') : summary.model));
      }
      if (summary.paused) badges.append(badge(t('已暂停', 'Paused'), 'warning'));
      if (summary.outputDirectory !== null && summary.outputDirectory !== undefined) {
        badges.append(badge(t('产物 ', 'Output ') + (summary.outputDirectory || 'opencode-output')));
      }
      if (item.hiddenOverrides?.length) {
        badges.append(badge(t('其他引擎 ', 'Other engines ') + item.hiddenOverrides.length, 'warning'));
      }
      card.append(head);
      if (item.alias && item.title) card.append(node('span', 'conversation-subtitle muted', item.title));
      card.append(badges);
      const meta = [relativeTime(item.updatedAt), shortWorkspace(item.workspace), shortId(item.conversationId)]
        .filter(Boolean).join(' · ');
      card.append(node('span', 'conversation-meta muted', meta));
      card.addEventListener('click', () => onSelect(item.conversationId));
      return card;
    });
    list.replaceChildren(...cards);
  }

  function find(id) {
    return conversations?.find(item => item.conversationId === id);
  }

  function merge(state) {
    let item = find(state.conversationId);
    if (!item) {
      item = {
        conversationId: state.conversationId, workspace: state.workspace || '', title: state.title || '',
        alias: state.alias || '', updatedAt: state.updatedAt || Date.now(), saved: state.saved === true,
        hiddenOverrides: state.hiddenOverrides || [], overridesSummary: state.overridesSummary || summaryFromOverrides(state.overrides),
        archived: state.archived === true, pinned: state.pinned === true, runState: state.runState || '', updateTime: state.updateTime ?? null,
      };
      conversations.push(item);
    } else {
      item.saved = state.saved === true;
      item.alias = state.alias ?? '';
      if (state.title) item.title = state.title;
      if (state.workspace) item.workspace = state.workspace;
      item.hiddenOverrides = state.hiddenOverrides || [];
      item.overridesSummary = state.overridesSummary || summaryFromOverrides(state.overrides);
      if (state.archived !== undefined) item.archived = state.archived;
      if (state.pinned !== undefined) item.pinned = state.pinned;
      if (state.runState !== undefined) item.runState = state.runState;
      if (state.updateTime !== undefined) item.updateTime = state.updateTime;
      if (Number.isFinite(state.updatedAt)) item.updatedAt = Math.max(item.updatedAt || 0, state.updatedAt);
    }
  }

  function update(state) {
    if (!conversations || !state?.conversationId) return;
    merge(state);
    reindex();
  }

  function reset() {
    conversations = undefined;
    rows = [];
    workspaces = [];
    workspaceQuery = search.value = '';
    filterMode = 'all';
    renderFilters();
    list.replaceChildren();
  }

  function relocalize() {
    renderFilters();
    if (conversations) render();
  }

  function setBusy(busy) {
    search.disabled = filter.disabled = workspaceFilter.disabled = refresh.disabled = pruneArchived.disabled = busy;
  }

  search.addEventListener('input', render);
  filter.addEventListener('change', () => {
    filterMode = filter.value === 'saved' ? 'saved' : 'all';
    render();
  });
  workspaceFilter.addEventListener('change', () => {
    workspaceQuery = workspaceFilter.value ?? '';
    render();
  });
  refresh.addEventListener('click', onRefresh);
  pruneArchived.addEventListener('click', () => {
    if (!pruneArchived.disabled) return onPrune();
  });

  return { replace, update, find, setBusy, render, reset, relocalize };
}
