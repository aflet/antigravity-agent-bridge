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
  const rerunButton = document.getElementById('rerun-checks');
  const rerunPanel = document.getElementById('check-rerun-panel');
  const rerunList = document.getElementById('check-rerun-list');
  const rerunFeedback = document.getElementById('check-rerun-feedback');
  const rerunSubmit = document.getElementById('check-rerun-submit');
  const rerunCancel = document.getElementById('check-rerun-cancel');
  const saveBar = document.getElementById('save-project-check-bar');
  const saveSelect = document.getElementById('save-project-check-select');
  const saveButton = document.getElementById('save-project-check');
  const saveNote = document.getElementById('save-project-check-note');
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
  let rerunDraft;
  let rerunDraftTicket;
  let rerunFields = [];
  let rerunOpen = false;
  let saveSelected;
  let saveBusy = false;
  let saveFeedback = '';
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

  function makeNode(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function formatEnvText(env) {
    return Object.entries(env ?? {}).map(([key, value]) => key + '=' + value).join('\n');
  }

  function parseEnvText(text) {
    const env = {};
    const reserved = ['TEMP', 'TMP', 'TMPDIR', 'OPENCODE_TASK_TEMP', 'OPENCODE_VERIFY_ARTIFACTS', 'OPENCODE_VERIFY_OUTPUT_DIRECTORY'];
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const index = line.indexOf('=');
      if (index <= 0) throw new Error(t('环境变量格式无效，请按每行 KEY=VALUE 填写。', 'Invalid environment variable. Use one KEY=VALUE pair per line.'));
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > 128) {
        throw new Error(t('环境变量名无效。', 'Invalid environment variable name.'));
      }
      if (reserved.some((name) => name.toLowerCase() === key.toLowerCase())) {
        throw new Error(t('环境变量不能覆盖执行器保留变量。', 'Reserved executor variables cannot be overridden.'));
      }
      if (value.length > 4096 || /[\0\r\n]/.test(value)) {
        throw new Error(t('环境变量值过长或包含无效字符。', 'Environment variable value is too long or contains invalid characters.'));
      }
      env[key] = value;
    }
    if (Object.keys(env).length > 32) throw new Error(t('检查环境变量最多 32 项。', 'At most 32 check environment variables are supported.'));
    return env;
  }

  function renderRerunRows() {
    if (!Array.isArray(rerunDraft)) {
      rerunFields = [];
      rerunList.replaceChildren();
      return;
    }
    rerunFields = [];
    const rows = rerunDraft.map((item, index) => {
      const row = makeNode('div', 'check-rerun-item');
      row.append(makeNode('strong', 'check-rerun-name',
        item.name || t('检查 ' + (index + 1), 'Check ' + (index + 1))));
      const commandLabel = makeNode('label', 'muted', t('检查命令', 'Check command'));
      const command = makeNode('input', 'check-rerun-command');
      command.type = 'text';
      command.id = 'check-rerun-command-' + index;
      command.value = item.command ?? '';
      command.spellcheck = false;
      command.placeholder = t('已授权的完整检查命令', 'Authorized full check command');
      command.setAttribute('aria-label', t('检查命令', 'Check command'));
      const updateCommand = () => { item.command = command.value; };
      command.addEventListener('input', updateCommand);
      command.addEventListener('change', updateCommand);
      commandLabel.append(command);
      const directoryLabel = makeNode('label', 'muted', t('检查工作目录', 'Check working folder'));
      const directory = makeNode('input', 'check-rerun-directory');
      directory.type = 'text';
      directory.id = 'check-rerun-directory-' + index;
      directory.value = item.directory ?? '';
      directory.spellcheck = false;
      directory.placeholder = t('可选，相对项目目录', 'Optional, relative to the project folder');
      directory.setAttribute('aria-label', t('检查工作目录', 'Check working folder'));
      const updateDirectory = () => { item.directory = directory.value; };
      directory.addEventListener('input', updateDirectory);
      directory.addEventListener('change', updateDirectory);
      directoryLabel.append(directory);
      const envLabel = makeNode('label', 'muted', t('检查环境变量', 'Check environment variables'));
      const env = makeNode('textarea', 'check-rerun-env');
      env.id = 'check-rerun-env-' + index;
      env.rows = 2;
      env.value = item.envText ?? '';
      env.spellcheck = false;
      env.placeholder = t('每行 KEY=VALUE', 'One KEY=VALUE pair per line');
      env.setAttribute('aria-label', t('检查环境变量', 'Check environment variables'));
      const updateEnv = () => { item.envText = env.value; };
      env.addEventListener('input', updateEnv);
      env.addEventListener('change', updateEnv);
      envLabel.append(env);
      const timeoutLabel = makeNode('label', 'muted', t('检查时限（秒）', 'Timeout (seconds)'));
      const timeout = makeNode('input', 'check-rerun-timeout');
      timeout.type = 'number';
      timeout.id = 'check-rerun-timeout-' + index;
      timeout.min = '1';
      timeout.max = '300';
      timeout.value = String(item.timeoutSeconds ?? '120');
      timeout.placeholder = '120';
      timeout.setAttribute('aria-label', t('检查时限（秒）', 'Timeout (seconds)'));
      const updateTimeout = () => { item.timeoutSeconds = timeout.value; };
      timeout.addEventListener('input', updateTimeout);
      timeout.addEventListener('change', updateTimeout);
      timeoutLabel.append(timeout);
      row.append(commandLabel, directoryLabel, envLabel, timeoutLabel);
      rerunFields[index] = { command, directory, env, timeout };
      return row;
    });
    rerunList.replaceChildren(...rows);
  }

  function syncRerunDraftFromFields() {
    if (!Array.isArray(rerunDraft) || !rerunFields.length) return;
    rerunDraft.forEach((item, index) => {
      const fields = rerunFields[index];
      if (!fields) return;
      item.command = fields.command.value;
      item.directory = fields.directory.value;
      item.envText = fields.env.value;
      item.timeoutSeconds = fields.timeout.value;
    });
  }

  function buildRerunDraft(job) {
    const checks = Array.isArray(job?.managedChecks) && job.managedChecks.length ? job.managedChecks : [];
    if (!checks.length) {
      const rows = Array.isArray(job?.projectVerification?.checks) ? job.projectVerification.checks : [];
      return rows.map((row, index) => ({
        name: row.label || t('检查 ' + (index + 1), 'Check ' + (index + 1)),
        command: row.command ?? '',
        directory: row.directory ?? '',
        envText: formatEnvText(row.env),
        timeoutSeconds: String(row.timeoutSeconds ?? 120),
      }));
    }
    return checks.map((check, index) => ({
      name: check.name || t('检查 ' + (index + 1), 'Check ' + (index + 1)),
      command: check.command ?? '',
      directory: check.directory ?? '',
      envText: formatEnvText(check.env),
      timeoutSeconds: String(check.timeoutSeconds ?? 120),
    }));
  }

  function openRerunPanel(job) {
    const ticket = runTicket ?? job?.ticket;
    if (!ticket) return;
    if (!rerunOpen || rerunDraftTicket !== ticket || !Array.isArray(rerunDraft)) {
      rerunDraftTicket = ticket;
      rerunDraft = buildRerunDraft(job);
    }
    rerunOpen = true;
    rerunPanel.hidden = false;
    rerunFeedback.hidden = true;
    rerunFeedback.textContent = '';
    rerunSubmit.disabled = false;
    rerunCancel.disabled = false;
    setText(rerunSubmit, t('仅重跑检查', 'Rerun checks only'));
    setText(rerunCancel, t('取消', 'Cancel'));
    renderRerunRows();
  }

  function closeRerunPanel(clear = false) {
    rerunOpen = false;
    rerunPanel.hidden = true;
    rerunFeedback.hidden = true;
    if (clear) {
      rerunDraft = undefined;
      rerunDraftTicket = undefined;
      rerunFields = [];
      rerunList.replaceChildren();
    }
  }

  async function submitRerun() {
    const ticket = runTicket;
    if (!rerunOpen || !Array.isArray(rerunDraft) || !ticket || rerunSubmit.disabled) return;
    syncRerunDraftFromFields();
    rerunFeedback.hidden = true;
    rerunFeedback.textContent = '';
    let checks;
    try {
      checks = rerunDraft.map((item, index) => {
        const command = String(item.command ?? '').trim();
        if (!command) throw new Error(t('请填写检查命令。', 'Enter a check command.'));
        const timeoutSeconds = Number(String(item.timeoutSeconds ?? '').trim());
        if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
          throw new Error(t('检查时限须为 1 到 300 秒的整数。', 'Enter a whole number from 1 to 300 seconds.'));
        }
        const directory = String(item.directory ?? '').trim();
        const env = parseEnvText(item.envText);
        return {
          name: item.name || t('检查 ' + (index + 1), 'Check ' + (index + 1)),
          command,
          timeoutSeconds,
          ...(directory && { directory }),
          ...(Object.keys(env).length && { env }),
        };
      });
    } catch (error) {
      rerunFeedback.textContent = error.message || String(error);
      rerunFeedback.hidden = false;
      return;
    }
    rerunSubmit.disabled = true;
    rerunCancel.disabled = true;
    setText(rerunSubmit, t('正在重新运行…', 'Rerunning…'));
    try {
      const updated = await request('opencode_job_rerun_checks', { ticket, checks });
      if (runTicket !== ticket) return;
      closeRerunPanel(true);
      const next = { ...(lastRunJob ?? {}), ...(updated && typeof updated === 'object' ? updated : {}), ticket };
      lastRunJob = next;
      showRun(next);
      scheduleRunRefresh(ticket, next.status);
    } catch (error) {
      if (runTicket !== ticket) return;
      rerunSubmit.disabled = false;
      rerunCancel.disabled = false;
      setText(rerunSubmit, t('仅重跑检查', 'Rerun checks only'));
      rerunFeedback.textContent = error.message || String(error);
      rerunFeedback.hidden = false;
    }
  }

  function renderSaveBar(job) {
    const list = Array.isArray(job?.saveableChecks) ? job.saveableChecks : [];
    saveBar.hidden = !list.length;
    if (!list.length) {
      saveSelect.hidden = true;
      saveButton.hidden = false;
      saveButton.disabled = false;
      saveNote.hidden = true;
      saveNote.textContent = '';
      return;
    }
    saveSelect.hidden = list.length < 2;
    if (list.length > 1) {
      saveSelect.replaceChildren(...list.map((item, index) => new Option(
        (item.name || (t('检查 ', 'Check ') + (index + 1))) +
        (item.alreadyDefault ? ' · ' + t('当前默认', 'Current default') : ''),
        String(index))));
      if (!Number.isInteger(saveSelected) || saveSelected < 0 || saveSelected >= list.length) {
        const first = list.findIndex((item) => !item.alreadyDefault);
        saveSelected = first >= 0 ? first : 0;
      }
      saveSelect.value = String(saveSelected);
    } else {
      saveSelected = 0;
      saveSelect.value = '0';
    }
    const position = list.length > 1 ? Number(saveSelect.value) : 0;
    const item = list[position] ?? list[0];
    const isDefault = Boolean(item?.alreadyDefault);
    saveButton.hidden = false;
    saveButton.disabled = isDefault || saveBusy;
    setText(saveButton, isDefault
      ? t('已设为本项目默认验收命令', 'Already set as project default check')
      : t('设为本项目默认验收命令', 'Set as project default check'));
    if (saveFeedback) {
      saveNote.hidden = false;
      saveNote.textContent = saveFeedback;
      saveNote.dataset.level = 'error';
    } else {
      saveNote.hidden = true;
      saveNote.textContent = '';
      saveNote.dataset.level = '';
    }
  }

  async function saveProjectCheck() {
    const ticket = runTicket;
    const list = Array.isArray(lastRunJob?.saveableChecks) ? lastRunJob.saveableChecks : [];
    if (!ticket || !list.length || saveButton.hidden || saveButton.disabled) return;
    const position = list.length > 1 ? Number(saveSelect.value) : 0;
    const item = list[position] ?? list[0];
    const checkIndex = Number.isInteger(item?.index) ? item.index - 1 : position;
    saveBusy = true;
    saveButton.disabled = true;
    saveFeedback = '';
    try {
      await request('opencode_job_save_project_check', { ticket, checkIndex });
      if (runTicket !== ticket) return;
      saveBusy = false;
      if (Array.isArray(lastRunJob?.saveableChecks)) {
        lastRunJob.saveableChecks.forEach((entry, idx) => {
          if (entry && typeof entry === 'object') entry.alreadyDefault = idx === position;
        });
      }
      renderSaveBar(lastRunJob);
    } catch (error) {
      if (runTicket !== ticket) return;
      saveBusy = false;
      saveFeedback = error.message || String(error);
      renderSaveBar(lastRunJob);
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
    if (rerunDraftTicket && runTicket && rerunDraftTicket !== runTicket) {
      closeRerunPanel(true);
      saveSelected = undefined;
      saveFeedback = '';
      saveBusy = false;
    }
    lastRunJob = job;
    showPlan(job);
    showStatus(job, { ticket: runTicket });
    renderChoice(job);
    renderRunConfigSource(job);
    rerunButton.hidden = !job.canRerunChecks;
    rerunButton.disabled = false;
    setText(rerunButton, t('编辑并仅重跑检查', 'Edit and rerun checks only'));
    if (!job.canRerunChecks && rerunOpen) closeRerunPanel(false);
    if (!Array.isArray(job.saveableChecks) || !job.saveableChecks.length) saveFeedback = '';
    renderSaveBar(job);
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
  rerunButton.addEventListener('click', () => { if (lastRunJob) openRerunPanel(lastRunJob); });
  rerunCancel.addEventListener('click', () => closeRerunPanel(true));
  rerunSubmit.addEventListener('click', () => submitRerun());
  saveSelect.addEventListener('change', () => {
    saveSelected = Number(saveSelect.value);
    saveFeedback = '';
    if (lastRunJob) renderSaveBar(lastRunJob);
  });
  saveButton.addEventListener('click', () => saveProjectCheck());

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
    rerunButton.hidden = true;
    saveBar.hidden = true;
    saveNote.hidden = true;
    refreshRunButton.hidden = true;
    refreshRunButton.disabled = false;
    setStopAvailable(false);
    stopFeedback.hidden = true;
    if (!sameRun) {
      closeChoice();
      closeRerunPanel(true);
      saveSelected = undefined;
      saveFeedback = '';
      saveBusy = false;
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
    if (lastRunJob) {
      renderRunConfigSource(lastRunJob);
      renderSaveBar(lastRunJob);
      if (rerunOpen) {
        setText(rerunSubmit, t('仅重跑检查', 'Rerun checks only'));
        setText(rerunCancel, t('取消', 'Cancel'));
        syncRerunDraftFromFields();
        renderRerunRows();
      }
    }
    if (lastRunJob) setText(rerunButton, t('编辑并仅重跑检查', 'Edit and rerun checks only'));
  }

  return { preview, cancel, reset, open, contextChanged, relocalize };
}
