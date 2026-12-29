import { engineName } from './engines.mjs';
import { t } from './i18n.mjs';
import { notice } from './notice-view.mjs';
import { labels, live as active, formatDuration, metrics, phase, eventRows, setText, statusLabel } from './activity-view.mjs';
import { resultLines } from './status-view.mjs';
import { visiblePoll } from './poll.mjs';
import { copyReviewRequest, retryJob, retryOptions } from './retry-view.mjs';
import { node, badge, date, configSourceText, showSettingsFeedback as feedback } from './panel-elements.mjs';

function duration(item) {
  if (!item.finishedAt && !active.has(item.status)) return '';
  return formatDuration((item.finishedAt || Date.now()) - item.createdAt);
}

function statusLevel(status) {
  if (status === 'done') return 'ok';
  if (status === 'failed' || status === 'startup_failed') return 'error';
  if (status === 'unknown' || status === 'stopping') return 'warning';
  return active.has(status) ? 'active' : '';
}

export function historyView({ request, jobModel, navigateConversation }) {
  const byId = (id) => document.getElementById(id);
  const list = byId('history-list');
  const note = byId('history-feedback');
  const filter = byId('history-conversation-filter');
  const refresh = byId('history-refresh');
  const prev = byId('history-prev');
  const next = byId('history-next');
  let panel;
  let page = 1;
  let pages = 1;
  let revision = 0;
  let conversationId = '';
  let conversations = [];
  const poll = visiblePoll();
  const rows = new Map();

  function renderConversations(items = []) {
    conversations = Array.isArray(items) ? items : [];
    const selected = conversationId;
    filter.replaceChildren(new Option(t('全部会话', 'All conversations'), ''),
      ...conversations.map((item) => new Option(item.title || item.conversationTitle || item.conversationId.slice(0, 8), item.conversationId)));
    if (selected && conversations.some((item) => item.conversationId === selected)) {
      filter.value = selected;
    } else {
      conversationId = '';
      filter.value = '';
    }
  }

  function rowMeta(item) {
    return [engineName(item.engine), date(item.createdAt), duration(item), item.workspace?.split(/[\\/]/).pop()].filter(Boolean).join(' · ');
  }

  function renderRow(item, open = false) {
    const row = node('details', 'job');
    const summary = node('summary');
    const heading = node('span', 'job-heading');
    const title = item.plan?.split('\n')[0] || t('任务 ', 'Task ') + item.ticket.slice(0, 8);
    const level = item.acceptance?.status === 'reported' ? 'reported' : statusLevel(item.status);
    heading.append(node('strong', '', title), badge(statusLabel(item, labels), level));
    const meta = node('span', 'job-meta muted', rowMeta(item));
    summary.append(heading, meta);
    const stage = node('span', 'task-phase');
    if (active.has(item.status)) {
      stage.textContent = phase(item);
      summary.append(stage);
    }
    row.append(summary);
    let built = false;
    function expand() {
      if (!row.open || built) return;
      built = true;
      row.append(rowDetails(item));
    }
    row.addEventListener('toggle', expand);
    row.open = open;
    if (open) expand();
    rows.set(item.ticket, { row, item, meta, stage });
    return row;
  }

  function rowDetails(item) {
    const details = node('div', 'job-content');
    if (item.plan) details.append(node('p', '', item.plan));
    const fields = node('dl');
    for (const [label, value] of [
      [t('工作目录', 'Workspace'), item.workspace], [t('所属会话', 'Conversation'), item.conversationId ? (item.conversationTitle || item.conversationId) : undefined],
      [t('配置来源', 'Config source'), configSourceText(item.configSource) || undefined],
      [t('执行器版本', 'Plugin version'), item.pluginVersion ? 'v' + item.pluginVersion : t('未记录', 'Not recorded')],
      [t('执行模型', 'Model'), item.workspace && jobModel(item)],
      [t('最大输出 Token', 'Max output tokens'), item.maxOutputTokens],
      [t('产物目录', 'Output folder'), item.outputDirectory], [t('任务编号', 'Task ID'), item.ticket], [t('重试来源', 'Retry of'), item.retryOf],
      [t('交接方式', 'Handoff'), item.handoffSource === 'fallback' ? t('本地补交', 'Local fallback') : undefined],
      [t('执行统计', 'Activity'), item.activity ? metrics(item) : undefined],
      [t('验收记录', 'Review'), item.status === 'done' ? notice(item.acceptance?.message) : undefined],
      [t('结束时间', 'Finished'), item.finishedAt && date(item.finishedAt)], [t('退出码', 'Exit code'), item.exitCode],
      [t('本机日志', 'Local log'), item.logAvailable === undefined ? null : item.logAvailable ? t('已保留', 'Kept') : t('无日志', 'No log')],
    ]) {
      if (value != null) fields.append(node('dt', '', label), node('dd', '', String(value)));
    }
    details.append(fields);
    if (item.conversationId) {
      const sessionActions = node('div', 'history-session-actions');
      const openConversation = node('button', 'utility', t('打开会话配置', 'Open conversation settings'));
      openConversation.type = 'button';
      openConversation.addEventListener('click', () => {
        if (panel) void navigateConversation(item.conversationId, item.workspace);
      });
      sessionActions.append(openConversation);
      details.append(sessionActions);
    }
    // The sidebar can be opened from a different conversation. Never post
    // from here on behalf of the original chat.
    if (item.retryOf && item.reviewOwner === 'antigravity' && !item.retryTicket) {
      const review = node('div', 'muted retry-options', item.reviewReturned
        ? t('Antigravity 已读取重试结果。', 'Antigravity retrieved the retry result.')
        : t('将审查请求粘贴到原会话即可审查这次重试，无需重新执行。',
          'Paste the review request in the original chat to review this retry without running it again.'));
      if (!item.reviewReturned) review.append(copyReviewRequest(item.ticket));
      details.append(review);
    }
    if (item.activity) {
      const events = node('ol', 'activity-events');
      events.append(...eventRows(item));
      details.append(events);
    }
    if (item.cancelledBeforeStart) details.append(node('p', 'muted', phase(item)));
    if (item.summary || item.problem || item.cleanupWarning || item.logError) {
      const result = node('div', 'job-result');
      result.append(...resultLines(item));
      details.append(result);
    }
    if (item.canRetry || item.canStop) {
      const actions = node('div', 'job-actions');
      const actionLabel = item.canRetry ? t('重试任务', 'Retry') : item.status === 'queued' ? t('取消排队', 'Cancel queued task') : t('停止执行', 'Stop');
      const button = node('button', 'utility' + (item.canRetry ? ' primary' : ''), actionLabel);
      button.type = 'button';
      actions.append(button);
      const valid = () => panel && rows.get(item.ticket)?.item === item;
      const options = item.canRetry && node('div', 'muted retry-options');
      if (options) {
        retryOptions(options, button, item, valid, act);
        actions.append(options);
      }
      const message = node('p', 'muted', item.stopProblem);
      message.setAttribute('role', 'status');
      button.addEventListener('click', () => act());
      async function act(engine) {
        if (button.disabled || !valid()) return;
        const current = revision;
        button.disabled = true;
        if (options) options.hidden = true;
        feedback(message, '');
        button.textContent = item.confirmRetry ? t('待确认', 'Awaiting confirmation')
          : item.canRetry ? t('正在重试…', 'Retrying…') : t('正在停止…', 'Stopping…');
        try {
          const result = item.canRetry ? await retryJob(request, item.ticket, engine, options, valid)
            : await request('opencode_job_stop', { ticket: item.ticket });
          if (current !== revision) return;
          if (!result) {
            button.disabled = options.hidden = false;
            button.textContent = actionLabel;
            retryOptions(options, button, item, valid, act);
            return;
          }
          await loadHistory(item.canRetry ? 1 : page, result.ticket || item.ticket);
        } catch (error) {
          if (current !== revision) return;
          feedback(message, error.message, 'error');
          button.disabled = false;
          if (options) options.hidden = false;
          button.textContent = actionLabel;
        }
      }
      details.append(actions, message);
    } else if (item.retryTicket) {
      details.append(node('p', 'muted job-result', t('已创建重试任务 ', 'Retry created ') + item.retryTicket));
    }
    return details;
  }

  // Refresh only unfinished rows. Paging and task details stay in place.
  function pollRows(current) {
    poll.cancel();
    const pending = [...rows.values()].filter(({ item }) => active.has(item.status) || item.retry);
    if (!pending.length || current !== revision) return;
    poll.schedule(async () => {
      let failed = false;
      await Promise.all(pending.map(async ({ row, item, meta, stage }) => {
        try {
          const state = await request('opencode_job_status', { ticket: item.ticket });
          if (current !== revision) return;
          const { ticket, createdAt, workspace, outputDirectory, engine, model, dshModel, dshEffort, dshTeam, logAvailable } = item;
          const update = { ticket, createdAt, workspace, outputDirectory, engine, model, dshModel, dshEffort, dshTeam, logAvailable, ...state };
          if (item.status === update.status && item.canStop === update.canStop &&
              item.stopProblem === update.stopProblem && item.retry === update.retry &&
              (!row.open || JSON.stringify(item.activity) === JSON.stringify(update.activity)) &&
              active.has(update.status)) {
            setText(meta, rowMeta(update));
            setText(stage, phase(update));
            Object.assign(item, update);
            return;
          }
          row.replaceWith(renderRow(update, row.open));
        } catch { failed = true; }
      }));
      if (current !== revision) return;
      feedback(note, failed ? t('部分任务状态暂时无法读取，将自动重试。', 'Some task statuses are unavailable. Retrying automatically.') : '');
      pollRows(current);
    }, 5000);
  }

  async function loadHistory(target, focusTicket) {
    if (!panel) return;
    const current = ++revision;
    poll.cancel();
    refresh.disabled = prev.disabled = next.disabled = true;
    feedback(note, t('正在读取任务…', 'Loading tasks…'));
    try {
      const history = await request('opencode_history', {
        panel, page: target, ...(conversationId && { conversationId }),
      });
      if (current !== revision) return;
      page = history.page;
      pages = history.pages;
      renderConversations(history.conversations);
      byId('history-count').textContent = t('本机任务 · ', 'Local tasks · ') + history.total;
      const expanded = new Set([...rows.values()].filter(({ row }) => row.open).map(({ item }) => item.ticket));
      rows.clear();
      list.replaceChildren(...history.items.map((item) => renderRow(item, item.ticket === focusTicket || expanded.has(item.ticket))));
      byId('history-page').textContent = t('第 ', 'Page ') + page + ' / ' + pages + t(' 页', '');
      byId('history-pager').hidden = pages < 2;
      let message = history.total ? '' : t('还没有任务。首次交接后，执行记录会显示在这里。', 'No tasks yet. Your first handoff will appear here.');
      if (history.unreadable) message += t('已跳过 ', 'Skipped ') + history.unreadable + t(' 条不完整记录。', ' incomplete records.');
      feedback(note, message);
      pollRows(current);
    } catch (error) {
      if (current === revision) feedback(note, t('读取任务历史失败。', 'Could not load history. ') + error.message, 'error');
    } finally {
      if (current === revision) {
        refresh.disabled = false;
        prev.disabled = page <= 1;
        next.disabled = page >= pages;
      }
    }
  }

  filter.addEventListener('change', () => {
    conversationId = filter.value || '';
    page = 1;
    void loadHistory(1);
  });
  refresh.addEventListener('click', () => loadHistory(page));
  prev.addEventListener('click', () => loadHistory(page - 1));
  next.addEventListener('click', () => loadHistory(page + 1));

  function open(id) {
    panel = id;
    return loadHistory(page);
  }

  function close(reset = false) {
    panel = undefined;
    ++revision;
    poll.cancel();
    // Switching tabs preserves filters, page and expanded rows until the panel changes.
    if (!reset) return;
    page = pages = 1;
    conversationId = '';
    renderConversations([]);
    rows.clear();
    list.replaceChildren();
  }

  function relocalize() {
    renderConversations(conversations);
  }

  return { open, close, relocalize };
}
