import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { legacyDshIssue } from './dsh-errors.mjs';
import { engineIds, engineName, engineOptions } from './engines.mjs';
import { cleanupJob, processIsRunning, readJson, writeJson } from './jobs.mjs';
import { historyPage } from './maintenance.mjs';
import { pendingPermission } from './permissions.mjs';
import { concurrency, liveTasks, saveConcurrency } from './queue.mjs';
import { uuidPattern } from './server-settings.mjs';
import { configSourceOf, createTaskRecords, handoffPlan, planForDisplay, retryTicket, ticketSchema } from './task-records.mjs';

export const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const workerLease = 30_000;

function readState(job) {
  if (existsSync(job.result)) return readJson(job.result);
  const progress = existsSync(job.progress) ? readJson(job.progress) : null;
  if (progress?.workerPid && processIsRunning(progress.workerPid)) {
    if (Date.now() - progress.updatedAt > workerLease) {
      return { status: 'unknown', problem: '执行进程暂时没有响应，请稍后刷新。', retry: true };
    }
    return existsSync(job.stopRequest) ? { ...progress, status: 'stopping' } : progress;
  }
  if (processIsRunning(progress?.pid)) {
    // Pre-2.8.1 jobs have a launcher PID only. Never use it as a stop handle.
    return progress.workerPid
      ? { status: 'unknown', problem: '执行器中断，启动进程仍在运行。', retry: true }
      : progress;
  }
  if (!existsSync(job.decision)) return { status: 'pending' };
  if (readFileSync(job.decision, 'utf8') === 'skip') return { status: 'skipped' };
  if (!progress && Date.now() - statSync(job.decision).mtimeMs < workerLease) return { status: 'starting' };
  // The worker publishes the result before exiting. Recheck after observing a dead process.
  if (existsSync(job.result)) return readJson(job.result);
  const interrupted = {
    status: 'unknown', exitCode: null, finishedAt: Date.now(), activity: progress?.activity,
    problem: '执行进程已中断，未收到最终结果。请检查项目改动和任务日志。',
  };
  cleanupJob(job, interrupted);
  writeJson(job.result, interrupted);
  return interrupted;
}

export function createTaskManager({ dataRoot, jobsRoot, version, conversations, getCards, uiLanguage }) {
  const { createJob, loadJob, latestJob } = createTaskRecords({ dataRoot, jobsRoot, version });

  async function recoverInterruptedJobs() {
    if (!existsSync(jobsRoot)) return;
    for await (const entry of await opendir(jobsRoot)) {
      if (!entry.isDirectory() || !ticketSchema.safeParse(entry.name).success) continue;
      if (existsSync(path.join(jobsRoot, entry.name, 'result.json'))) continue;
      try { readState(loadJob(entry.name)); } catch { /* A partial record cannot block other jobs. */ }
    }
  }

  function conversationDisplay(conversationId, workspace = '', plan = '') {
    const id = typeof conversationId === 'string' && uuidPattern.test(conversationId) ? conversationId.toLowerCase() : '';
    if (!id) return { conversationId: null, conversationTitle: '' };
    let title = '';
    try {
      const state = conversations.get(id, { workspace });
      title = state.alias || state.title || '';
    } catch { /* Fall back to the task plan title. */ }
    if (!title && typeof plan === 'string') {
      const line = plan.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? '';
      title = [...line].slice(0, 80).join('');
    }
    return { conversationId: id, conversationTitle: title || id };
  }

  function jobStatus(job, { includeResult = false } = {}) {
    const state = readState(job);
    const update = { engine: job.engine, status: state.status, exitCode: state.exitCode ?? null };
    if (state.acceptance) {
      const { status, message } = state.acceptance;
      update.acceptance = includeResult ? state.acceptance : { status, message };
    }
    if (state.activity) update.activity = state.activity;
    if (state.finishedAt) update.finishedAt = state.finishedAt;
    if (!includeResult) return update;
    if (job.maxOutputTokens != null) update.maxOutputTokens = job.maxOutputTokens;
    Object.assign(update, engineOptions(job.engine, job));
    const display = conversationDisplay(job.conversationId, job.workspace, handoffPlan(job));
    update.configSource = configSourceOf(job.configSource);
    update.conversationId = display.conversationId;
    update.conversationTitle = display.conversationTitle;
    if (job.handoffSource) update.handoffSource = job.handoffSource;
    if (job.reviewOwner) update.reviewOwner = job.reviewOwner;
    if (state.verifying) update.verifying = true;
    if (state.projectVerification) update.projectVerification = state.projectVerification;
    if (job.createdAt) update.createdAt = job.createdAt;
    if (job.pluginVersion) update.pluginVersion = job.pluginVersion;
    if (state.cleanupWarning) update.cleanupWarning = state.cleanupWarning;
    if (state.logError) update.logError = state.logError;
    if (state.artifacts) update.artifacts = state.artifacts;
    if (state.position && state.status === 'queued') update.position = state.position;
    if (state.conflict && state.status === 'queued') update.conflict = true;
    if (state.cancelledBeforeStart) update.cancelledBeforeStart = true;
    if (state.workerPid && ['queued', 'starting', 'running'].includes(state.status)) {
      update.canStop = true;
      const permission = pendingPermission(job.directory);
      if (permission) update.permission = permission;
      if (state.stopProblem) update.stopProblem = state.stopProblem;
    }
    if (state.retry) update.retry = true;
    if (job.retryOf) {
      update.retryOf = job.retryOf;
      if (existsSync(path.join(job.directory, 'review-returned'))) update.reviewReturned = true;
    }
    if (['failed', 'startup_failed'].includes(state.status)) {
      const next = retryTicket(job.ticket);
      if (existsSync(path.join(jobsRoot, next, 'task.json'))) update.retryTicket = next;
      else if (handoffPlan(job).trim()) {
        update.canRetry = true;
        update.confirmRetry = true;
        // Old hosts silently ignore unknown arguments. Advertise the switch
        // on the live status rather than guessing support from the task version.
        update.retryEngines = engineIds.filter(id => id !== job.engine);
        update.retryEngine = update.retryEngines[0]; // Older cards accept a single target.
      }
    }
    if (existsSync(job.result)) {
      update.finishedAt = Number.isFinite(state.finishedAt) ? state.finishedAt : statSync(job.result).mtimeMs;
    }
    if (['done', 'failed', 'startup_failed', 'unknown', 'stopped'].includes(state.status)) {
      if (typeof state.summary === 'string' && state.summary.trim()) update.summary = state.summary.trim();
      if (typeof state.problem === 'string' && state.problem.trim()) update.problem = legacyDshIssue(job, state) || state.problem.trim();
    }
    return update;
  }

  function recentStatus() {
    try {
      const job = latestJob();
      return job ? jobStatus(job) : null;
    } catch {
      // History is optional. A stale pointer or unreadable job must not break the settings form.
      return null;
    }
  }

  function syncPermissionCard(job) {
    const cards = getCards();
    if (!cards) return;
    if (pendingPermission(job.directory)) cards.handoff(job.ticket, job.conversationId, job.requestId);
    else cards.release(job.ticket);
  }

  function conversationStatus(job) {
    const original = handoffPlan(job);
    const plan = planForDisplay(original);
    return {
      ...jobStatus(job, { includeResult: true }), language: uiLanguage(),
      ...(plan ? { plan } : original && { planOmitted: true }),
    };
  }

  function historyItem(ticket) {
    const job = loadJob(ticket);
    return {
      ...conversationStatus(job),
      workspace: job.workspace, outputDirectory: job.outputDirectory, model: job.model || '',
      logAvailable: existsSync(job.logPath),
    };
  }

  async function listTasks(limit) {
    if (limit !== undefined) await saveConcurrency(dataRoot, limit);
    const current = concurrency(dataRoot);
    const items = [];
    let unreadable = 0;
    let position = 0;
    for (const entry of liveTasks(dataRoot)) {
      let item;
      try { item = historyItem(entry.ticket); } catch { unreadable++; continue; }
      if (!['queued', 'starting', 'running', 'stopping'].includes(item.status) && !item.retry) continue;
      if (item.status === 'queued') item.position = ++position;
      items.push({ ticket: entry.ticket, ...item });
    }
    items.sort((a, b) => Number(a.status === 'queued') - Number(b.status === 'queued'));
    return { limit: current, items, unreadable };
  }

  function stopTasks(tickets) {
    const results = [];
    for (const ticket of new Set(tickets)) {
      try {
        results.push({ ticket, requested: stopJob(loadJob(ticket)) });
      } catch (error) {
        results.push({ ticket, requested: false, problem: error.message });
      }
    }
    return { results };
  }

  async function history(page, conversationId) {
    const { conversationIds, ...records } = await historyPage(jobsRoot, page, historyItem, {
      ...(conversationId && { conversationId }),
    });
    const entries = (conversationIds ?? []).map((id) => {
      const display = conversationDisplay(id);
      return { conversationId: id, title: display.conversationTitle, conversationTitle: display.conversationTitle };
    });
    return { ...records, conversations: entries };
  }

  function startWorker(job) {
    function failed(error) {
      writeJson(job.result, { status: 'startup_failed', exitCode: null, problem: error.message, finishedAt: Date.now() });
    }
    try {
      const proc = spawn(process.execPath, [worker, job.directory], {
        detached: true, windowsHide: true, stdio: 'ignore',
      });
      proc.once('error', failed);
      // The host can unmount the chat iframe while the worker is running.
      // Retries from history may have no await_result subscriber at all.
      const cards = getCards();
      if (cards) {
        const timer = setInterval(() => syncPermissionCard(job), 800).unref();
        proc.once('close', () => {
          clearInterval(timer);
          cards.release(job.ticket);
        });
      }
      proc.once('exit', () => {
        try {
          if (existsSync(job.result)) return;
          if (!existsSync(job.progress)) {
            failed(new Error('无法启动本机执行进程，请检查插件安装文件。'));
          } else if (job.reviewOwner) {
            const status = readState(job);
            if (status.retry && !existsSync(job.result)) {
              writeJson(job.result, { status: 'unknown', exitCode: null, problem: status.problem, finishedAt: Date.now() });
            }
          }
        } catch (error) {
          console.error('无法读取执行进程退出记录。', error.message);
        }
      });
      proc.unref();
    } catch (error) {
      failed(error);
    }
  }

  async function confirmHandoff(ticket) {
    const directory = path.join(jobsRoot, ticket);
    const deadline = Date.now() + 15_000;
    let job;
    while (Date.now() < deadline) {
      if (existsSync(path.join(directory, 'decision'))) {
        job ??= loadJob(ticket);
        const engine = engineName(job.engine);
        const state = readState(job);
        if (state.status === 'queued') {
          return { text: '已加入 ' + engine + ' 等待队列，当前排在第 ' + state.position + ' 位。请查看任务状态卡。' };
        }
        if (state.status === 'startup_failed') {
          return { text: engine + ' 启动失败。' + state.problem, isError: true };
        }
        if (!['starting', 'running', 'stopping'].includes(state.status)) {
          return { text: '该委托已有结果，请查看任务状态卡。' };
        }
        if (state.ready || state.status !== 'starting') return { text: '本任务已交给 ' + engine + '。' };
      }
      await delay(60);
    }
    return { text: '尚未确认执行引擎启动，请查看任务状态卡，避免重复提交。' };
  }

  function stopJob(job) {
    if (!jobStatus(job, { includeResult: true }).canStop) return false;
    try {
      writeFileSync(job.stopRequest, '', { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return true;
  }

  function waitForExecution(job, signal) {
    return new Promise((resolve, reject) => {
      let watcher;
      let lease;
      const finish = (error, result) => {
        watcher?.close();
        clearTimeout(lease);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => finish(new Error('已取消结果回传，可在原会话卡片查看执行进度。'));
      function check() {
        clearTimeout(lease);
        try {
          if (existsSync(job.result)) return finish(null, readJson(job.result));
          readState(job);
          if (existsSync(job.result)) return finish(null, readJson(job.result));
          // A terminated worker may leave no final file event. Check its lease
          // when it expires, including after the MCP server has been restarted.
          const lastUpdate = statSync(existsSync(job.progress) ? job.progress : job.decision).mtimeMs;
          const remaining = lastUpdate + workerLease - Date.now();
          lease = setTimeout(check, remaining > 0 ? remaining : workerLease);
        } catch (error) { finish(error); }
      }
      if (signal?.aborted) return abort();
      watcher = watch(job.directory, (_event, filename) => {
        if (!filename || filename === 'permission.json') syncPermissionCard(job);
        if (!filename || ['result.json', 'progress.json'].includes(filename)) check();
      });
      watcher.on('error', (error) => finish(error));
      signal?.addEventListener('abort', abort, { once: true });
      check();
    });
  }

  return {
    createJob, loadJob, readState, recoverInterruptedJobs, recentStatus,
    startWorker, confirmHandoff, waitForExecution, stopJob, syncPermissionCard,
    conversationStatus, historyItem, listTasks, stopTasks, history,
  };
}
