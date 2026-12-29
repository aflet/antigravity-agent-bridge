import { showPermission } from './access-view.mjs';
import { live, setText } from './activity-view.mjs';
import { engineName } from './engines.mjs';
import { showExecutionChoice } from './execution-choice-view.mjs';
import { t } from './i18n.mjs';
import { notice } from './notice-view.mjs';
import { configSourceText } from './panel-elements.mjs';
import { retryDelay, visiblePoll } from './poll.mjs';
import { retryJob, retryOptions } from './retry-view.mjs';

export function createRunView({ request, chat, status, applyLanguage, currentConversation }) {
  const last = document.getElementById('last');
  const title = document.getElementById('status-title');
  const planView = document.getElementById('handoff-plan');
  const planText = document.getElementById('handoff-plan-text');
  const refreshRunButton = document.getElementById('refresh-run');
  const stopButton = document.getElementById('stop-run');
  const retryButton = document.getElementById('retry-run');
  const retryNote = document.getElementById('retry-note');
  const stopFeedback = document.getElementById('stop-feedback');
  const runConfigSource = document.getElementById('run-config-source');
  const choiceHost = document.getElementById('execution-choice');
  let choiceToken;
  let runTicket;
  let runExecution;
  let lastRunJob;
  let successor;
  let retryWithReview = false;
  const poll = visiblePoll();
  let generation = 0;

  const { showStatus, showError, showMessage, requestReview } = status;

  function renderRunConfigSource(job) {
    const label = job ? configSourceText(job.configSource) : '';
    if (runConfigSource) {
      runConfigSource.textContent = label ? t('配置来源：', 'Config source: ') + label : '';
      runConfigSource.hidden = !label;
      if (label) runConfigSource.dataset.source = job.configSource;
      else delete runConfigSource.dataset.source;
    }
  }

  function showPlan({ plan, planOmitted, engine } = {}) {
    let text = '';
    if (planOmitted === true) {
      text = t('已把任务要求交给 ', 'Task requirements sent to ') + engineName(engine) + t('。', '.');
    } else if (typeof plan === 'string') {
      text = plan.trim();
    }
    if (planText.textContent !== text) planText.textContent = text;
    planView.hidden = !text;
  }

  function setStopAvailable(available, queued = false) {
    stopButton.hidden = !available;
    stopButton.disabled = !available;
    setText(stopButton, queued ? t('取消排队', 'Cancel queued task') : t('停止执行', 'Stop'));
  }

  function closeChoice() {
    choiceToken = undefined;
    last.className = '';
    choiceHost.hidden = true;
    choiceHost.replaceChildren();
  }

  function renderChoice(job) {
    const prompt = job.permission ?? (job.status === 'awaiting_confirmation' && job.choice);
    if (!prompt) return closeChoice();
    const { token, conversationId } = prompt;
    const contextId = currentConversation();
    if (conversationId && contextId && conversationId !== String(contextId).toLowerCase()) {
      closeChoice();
      showError(t('这项任务属于另一个会话，请回到原会话确认。', 'Return to the original chat to confirm this task.'));
      return;
    }
    if (choiceToken === token) return;
    choiceToken = token;
    const ticket = runTicket;
    // Advertise an accessibility anchor only for a live confirmation.
    // The host can replay the original receipt long after the task started.
    last.className = 'agent-bridge-' + ticket;
    if (job.permission) return showPermission(choiceHost, request, { ...job, ticket }, () => {
      if (ticket === runTicket && token === choiceToken) void refreshRun(ticket);
    });
    showExecutionChoice(choiceHost, request, job, () => choiceToken === token && ticket === runTicket, () => {
      closeChoice();
      void refreshRun(ticket);
    });
  }

  function showRun(job) {
    if (job.language) applyLanguage(job.language);
    lastRunJob = job;
    showPlan(job);
    showStatus(job, { ticket: runTicket });
    renderChoice(job);
    renderRunConfigSource(job);
    successor = job.retryTicket;
    retryWithReview = !successor && job.canRetry && job.reviewOwner === 'antigravity' && chat.supported();
    retryButton.hidden = !job.canRetry && !successor;
    retryButton.disabled = false;
    setText(retryButton, retryLabel());
    retryNote.hidden = !job.canRetry || Boolean(successor);
    if (!retryNote.hidden) {
      const ticket = runTicket;
      retryOptions(retryNote, retryButton, job, () => runTicket === ticket && !successor, retryRun, retryWithReview);
    }
    setText(title, job.status === 'awaiting_confirmation' || job.cancelledBeforeStart && !job.pluginVersion
      ? t('本次会话配置', 'Settings for this run')
      : engineName(job.engine) + (job.retryOf ? t(' 重试状态', ' retry status') : t(' 执行状态', ' status')) +
      (job.pluginVersion ? ' · v' + job.pluginVersion : ''));
    const canStop = job.canStop === true && live.has(job.status) && job.status !== 'stopping';
    setStopAvailable(canStop, job.status === 'queued');
    refreshRunButton.hidden = job.status !== 'unknown' || Boolean(job.acceptance);
    if (canStop && job.stopProblem) {
      stopFeedback.textContent = job.stopProblem;
      stopFeedback.hidden = false;
    } else if (!canStop) stopFeedback.hidden = true;
  }

  function scheduleRunRefresh(target, status, failures = 0) {
    if (!failures && !live.has(status) && status !== 'awaiting_confirmation') return;
    const current = generation;
    const delay = failures ? retryDelay(failures) : status === 'awaiting_confirmation' ? 5000 : 1000;
    poll.schedule(() => {
      if (current === generation) return refreshRun(target, failures);
    }, delay);
  }

  async function refreshRun(target, failures = 0, visited = new Set()) {
    const current = ++generation;
    poll.cancel();
    refreshRunButton.disabled = true;
    try {
      const job = await request('opencode_job_status', typeof target === 'string' ? { ticket: target } : { execution: target });
      if (current !== generation) return;
      if (job.ticket && typeof target !== 'string') {
        runTicket = job.ticket;
        runExecution = undefined;
      }
      // A remounted card receives the original receipt. Follow existing retry
      // links without issuing another job or posting another chat message.
      if (job.reviewOwner === 'antigravity' && job.retryTicket && !visited.has(job.retryTicket)) {
        visited.add(runTicket);
        runTicket = job.retryTicket;
        return refreshRun(runTicket, 0, visited);
      }
      showRun(job);
      scheduleRunRefresh(runTicket ?? target, job.status, job.retry ? failures + 1 : 0);
    } catch (error) {
      if (current !== generation) return;
      setStopAvailable(false);
      retryButton.hidden = retryNote.hidden = true;
      stopFeedback.hidden = true;
      refreshRunButton.hidden = false;
      showError(t('暂时无法查询任务，将自动重试。', 'Task status unavailable. Retrying automatically. ') + (error.message || String(error)), 'unknown', true);
      scheduleRunRefresh(target, 'unknown', failures + 1);
    } finally {
      if (current === generation) refreshRunButton.disabled = false;
    }
  }

  function retryLabel() {
    if (successor) return t('查看重试', 'View retry');
    return retryWithReview ? t('重试并审查', 'Retry and review') : t('重试任务', 'Retry');
  }

  async function retryRun(engine) {
    if (!runTicket || retryButton.hidden || retryButton.disabled) return;
    const current = ++generation;
    poll.cancel();
    retryNote.hidden = true;
    retryButton.disabled = true;
    retryButton.textContent = successor ? t('正在读取…', 'Loading…')
      : lastRunJob?.confirmRetry ? t('待确认', 'Awaiting confirmation') : t('正在重试…', 'Retrying…');
    stopFeedback.hidden = true;
    try {
      const previous = runTicket;
      const retry = successor ? { ticket: successor } : await retryJob(request, previous, engine, retryNote, () => current === generation);
      if (current !== generation) return;
      if (!retry) return showRun(lastRunJob);
      const { ticket } = retry;
      runTicket = ticket;
      successor = undefined;
      retryButton.hidden = retryNote.hidden = true;
      showStatus({ status: 'starting' });
      if (retryWithReview && retry.created && retry.retryOf === previous && retry.reviewOwner === 'antigravity') {
        void requestReview(ticket);
      }
      await refreshRun(ticket);
    } catch (error) {
      if (current !== generation) return;
      retryButton.textContent = retryLabel();
      retryButton.disabled = false;
      retryNote.hidden = Boolean(successor);
      stopFeedback.textContent = error.message || String(error);
      stopFeedback.hidden = false;
    }
  }

  async function stopRun() {
    const ticket = runTicket;
    if (!ticket || stopButton.hidden || stopButton.disabled) return;
    const current = ++generation;
    poll.cancel();
    stopButton.disabled = true;
    stopButton.textContent = t('正在停止…', 'Stopping…');
    stopFeedback.hidden = true;
    let status = last.dataset.state;
    try {
      const job = await request('opencode_job_stop', { ticket });
      if (current !== generation) return;
      showRun(job);
      status = job.status;
    } catch (error) {
      if (current !== generation) return;
      setStopAvailable(true, status === 'queued');
      stopFeedback.textContent = t('停止失败。', 'Could not stop the task. ') + (error.message || String(error));
      stopFeedback.hidden = false;
    }
    scheduleRunRefresh(ticket, status);
  }

  refreshRunButton.addEventListener('click', () => {
    const target = runTicket ?? runExecution;
    if (target && !refreshRunButton.disabled) void refreshRun(target);
  });

  stopButton.addEventListener('click', stopRun);
  retryButton.addEventListener('click', () => retryRun());

  function preview(input) {
    if (runTicket || runExecution || !Array.isArray(input?.plan?.steps)) return;
    showStatus({ status: 'awaiting_confirmation' });
    if (typeof input.workspace !== 'string' || !input.workspace.trim() ||
        typeof input.requestId !== 'string' || !input.requestId.trim()) return;
    const execution = { workspace: input.workspace, requestId: input.requestId };
    if (input.conversationId) execution.conversationId = input.conversationId;
    runExecution = execution;
    poll.schedule(() => refreshRun(execution));
  }

  function cancel() {
    closeChoice();
    ++generation;
    poll.cancel();
    refreshRunButton.disabled = false;
    refreshRunButton.hidden = !(runTicket || runExecution);
    showError(t('已取消后台结果回传，可在任务管理查看本机执行状态。', 'Result delivery was cancelled. Check local progress in Tasks.'));
  }

  function reset(nextTicket) {
    ++generation;
    poll.cancel();
    // Replayed receipts for this ticket must preserve an in-progress selection.
    const sameRun = runTicket && runTicket === nextTicket;
    lastRunJob = undefined;
    renderRunConfigSource();
    runTicket = undefined;
    runExecution = undefined;
    successor = undefined;
    retryButton.hidden = retryNote.hidden = true;
    refreshRunButton.hidden = true;
    refreshRunButton.disabled = false;
    setStopAvailable(false);
    stopFeedback.hidden = true;
    if (!sameRun) {
      closeChoice();
      planView.open = false;
      showPlan();
    }
    return sameRun;
  }

  function open(result, receipt, sameRun) {
    if (!sameRun) title.textContent = t('执行状态', 'Task status');
    if (result.isError && !receipt?.ticket) {
      const message = result.content?.find((item) => item.type === 'text')?.text ?? t('执行引擎启动失败。', 'Engine failed to start.');
      showError(notice(message), 'startup_failed');
    } else if (receipt) {
      runTicket = receipt.ticket;
      if (!sameRun) {
        showStatus({ status: receipt.status === 'awaiting_confirmation' ? receipt.status : runTicket ? 'starting' : 'pending' });
      }
      if (runTicket) poll.schedule(() => refreshRun(runTicket));
      else if (receipt.message) showMessage(notice(receipt.message));
    } else {
      showError(t('无法读取本次交接的状态。', 'Could not read the handoff status.'));
    }
  }

  function contextChanged(context) {
    if ((lastRunJob?.choice || lastRunJob?.permission) && context && Object.hasOwn(context, 'conversationId')) {
      showStatus(lastRunJob, { ticket: runTicket });
      renderChoice(lastRunJob);
    }
  }

  function relocalize() {
    if (lastRunJob) renderRunConfigSource(lastRunJob);
  }

  return { preview, cancel, reset, open, contextChanged, relocalize };
}
