import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { processIsRunning, readJson, writeJson } from '../src/jobs.mjs';
import { createTaskManager } from '../src/task-manager.mjs';
import { handoffPlan, jobTicket, retryTicket } from '../src/task-records.mjs';
import { scenario } from './helpers.mjs';

function fixture(t) {
  const { data, workspace } = scenario(t, { omitCLI: true });
  const options = {
    dataRoot: data, jobsRoot: path.join(data, 'jobs'), version: 'test',
    conversations: { get: () => ({ alias: '任务窗口' }) },
    getCards: () => undefined, uiLanguage: () => 'zh-CN',
  };
  const task = {
    workspace, outputDirectory: path.join(workspace, 'output'), engine: 'opencode',
    plan: '生成九九乘法表', reviewOwner: 'antigravity', configSource: 'once',
    conversationId: randomUUID(), requestId: randomUUID(),
  };
  return { options, task, ticket: jobTicket(task) };
}

test('reconnecting preserves the original task snapshot and isolates conversations', async t => {
  const { options, task, ticket } = fixture(t);
  const manager = createTaskManager(options);
  assert.equal(manager.recentStatus(), null);
  assert.equal(manager.createJob(ticket, task), true);
  const repeated = { ...task, workspace: task.workspace.toUpperCase(), plan: '不要覆盖原方案' };
  const reconnected = createTaskManager(options);
  assert.equal(jobTicket(repeated), ticket);
  assert.equal(reconnected.createJob(ticket, repeated), false);
  const job = reconnected.loadJob(ticket);
  assert.equal(handoffPlan(job), task.plan);
  assert.equal(readFileSync(job.decision, 'utf8'), 'execute');
  assert.ok(readFileSync(job.planFile, 'utf8').includes(task.outputDirectory));
  assert.equal(reconnected.recentStatus().status, 'starting');
  writeJson(job.result, { status: 'failed', exitCode: 1, problem: '失败' });
  assert.equal(reconnected.historyItem(ticket).canRetry, true);
  const retry = retryTicket(ticket);
  assert.equal(manager.createJob(retry, { ...task, retryOf: ticket }), true);
  assert.equal(reconnected.historyItem(ticket).retryTicket, retry);
  const other = { ...task, conversationId: randomUUID() };
  assert.equal(manager.createJob(jobTicket(other), other), true);
  const { items, conversations } = await reconnected.history(1, task.conversationId);
  assert.equal(conversations.length, 2);
  assert.deepEqual(items.map(item => item.ticket).sort(), [ticket, retry].sort());
  for (const item of items) {
    assert.equal(item.conversationTitle, '任务窗口');
    assert.equal(item.configSource, 'once');
    assert.equal(item.pluginVersion, options.version);
    assert.equal(item.plan, task.plan);
  }
});

test('queued jobs publish permission cards lazily and deduplicate stop requests', async t => {
  const { options, task, ticket } = fixture(t);
  let cards;
  const manager = createTaskManager({ ...options, getCards: () => cards });
  manager.createJob(ticket, task);
  const job = manager.loadJob(ticket);
  const active = path.join(options.dataRoot, 'active');
  mkdirSync(active);
  writeJson(path.join(active, ticket + '.json'), { workerPid: process.pid, createdAt: job.createdAt });
  writeJson(job.progress, { workerPid: process.pid, updatedAt: Date.now(), status: 'queued', position: 1 });
  const permission = { token: randomUUID(), expiresAt: Date.now() + 60_000 };
  writeJson(path.join(job.directory, 'permission.json'), permission);
  manager.syncPermissionCard(job);
  const calls = [];
  cards = { handoff: (...args) => calls.push(args), release: id => calls.push([id]) };
  manager.syncPermissionCard(job);
  const { items, limit } = await manager.listTasks(2);
  assert.equal(limit, 2);
  assert.equal(items[0].ticket, ticket);
  assert.deepEqual(items[0].permission, permission);
  assert.match((await manager.confirmHandoff(ticket)).text, /等待队列/);
  assert.deepEqual(manager.stopTasks([ticket, ticket]), { results: [{ ticket, requested: true }] });
  assert.ok(existsSync(job.stopRequest));
  assert.equal(manager.conversationStatus(job).status, 'stopping');
  manager.syncPermissionCard(job);
  assert.deepEqual(calls, [[ticket, task.conversationId, task.requestId], [ticket]]);
  writeJson(job.result, { status: 'stopped', cancelledBeforeStart: true });
  assert.deepEqual((await manager.listTasks()).items, []);
});

test('recovery finalizes interrupted jobs once and ignores partial records', async t => {
  const { options, task, ticket } = fixture(t);
  const manager = createTaskManager(options);
  manager.createJob(ticket, task);
  const job = manager.loadJob(ticket);
  mkdirSync(path.join(options.jobsRoot, randomUUID()));
  writeJson(job.progress, { status: 'running', workerPid: 0, activity: '读取文件' });
  await manager.recoverInterruptedJobs();
  const result = readJson(job.result);
  assert.equal(result.status, 'unknown');
  assert.equal(result.activity, '读取文件');
  await manager.recoverInterruptedJobs();
  assert.deepEqual(await manager.waitForExecution(job), result);
  assert.equal(manager.stopJob(job), false);
});

test('cancelling a result subscription leaves the job available to a reconnected client', async t => {
  const { options, task, ticket } = fixture(t);
  const manager = createTaskManager(options);
  manager.createJob(ticket, task);
  const job = manager.loadJob(ticket);
  const controller = new AbortController();
  const subscription = manager.waitForExecution(job, controller.signal);
  controller.abort();
  await assert.rejects(subscription, /已取消结果回传/);
  assert.equal(existsSync(job.stopRequest), false);
  assert.equal(existsSync(job.result), false);
  const result = { status: 'done', exitCode: 0 };
  writeJson(job.result, result);
  assert.deepEqual(await createTaskManager(options).waitForExecution(job), result);
});

test('legacy plans exclude launcher guidance from the displayed handoff', t => {
  const { options, task, ticket } = fixture(t);
  const manager = createTaskManager(options);
  manager.createJob(ticket, task);
  const job = manager.loadJob(ticket);
  writeFileSync(job.planFile, task.plan + '\n\n## 独立产物的默认保存位置\n\n    ' + job.outputDirectory + '\n...');
  assert.equal(handoffPlan({ ...job, plan: undefined }), task.plan);
});

function rerunJob(t, previousResult, marker, progress, existing = previousResult) {
  const { options, task, ticket } = fixture(t);
  const manager = createTaskManager(options);
  manager.createJob(ticket, task);
  const job = manager.loadJob(ticket);
  writeJson(job.result, existing);
  writeJson(path.join(job.directory, 'rerun-checks.json'), marker);
  if (progress !== undefined) writeJson(job.progress, progress);
  return { manager, job, markerPath: path.join(job.directory, 'rerun-checks.json') };
}

function previousChecksFailure(finishedAt, rerunCount) {
  return {
    status: 'failed', exitCode: 0, failurePhase: 'checks', finishedAt,
    ...(rerunCount === undefined ? {} : { rerunCount }),
    summary: '检查 · 对照原要求核对了输出记录\n[WARNING] 检查 · 构建（执行，失败，退出码 3，计划检查存在失败项。）',
    projectVerification: { source: 'local', status: 'failed', message: '计划检查存在失败项。',
      checks: [{ index: 1, label: '构建', mode: '执行', status: 'failed', exitCode: 3 }] },
  };
}

test('同毫秒完成的旧失败结果不会被旧格式重跑标记误判为已完成', t => {
  const now = Date.now();
  const previousResult = previousChecksFailure(now);
  const { manager, job, markerPath } = rerunJob(t, previousResult,
    { checks: [], previousResult, requestedAt: now }, undefined);
  const state = manager.readState(job);
  assert.equal(state.status, 'starting');
  assert.equal(state.verifying, true);
  assert.ok(existsSync(markerPath));
  assert.equal(readJson(job.result).status, 'failed');
  assert.equal(manager.jobStatus(job).status, 'starting');
});

test('重跑结果已写入时直接返回新结果且不被旧结果覆写', t => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(processIsRunning(dead), false);
  const previousResult = previousChecksFailure(Date.now() - 1000, 1);
  const requestedAt = previousResult.finishedAt + 1;
  const fresh = { ...previousResult, status: 'done', failurePhase: undefined, rerunCount: 2,
    finishedAt: requestedAt + 50,
    projectVerification: { source: 'local', status: 'passed', message: '', checks: [] } };
  delete fresh.failurePhase;
  const { manager, job, markerPath } = rerunJob(t, previousResult,
    { checks: [], previousResult, requestedAt, expectedRerunCount: 2 },
    { workerPid: dead, updatedAt: requestedAt + 10 }, fresh);
  const state = manager.readState(job);
  assert.equal(state.status, 'done');
  assert.equal(state.rerunCount, 2);
  assert.equal(existsSync(markerPath), false);
  assert.deepEqual(readJson(job.result), fresh);
  const status = manager.jobStatus(job, { includeResult: true });
  assert.equal(status.status, 'done');
  assert.equal(status.projectVerification.status, 'passed');
});

test('旧格式重跑标记在新结果晚于旧完成时间时继续兼容', t => {
  const previousResult = previousChecksFailure(Date.now() - 1000);
  const requestedAt = previousResult.finishedAt + 1;
  const fresh = { ...previousResult, status: 'done', finishedAt: requestedAt + 1 };
  const { manager, job, markerPath } = rerunJob(t, previousResult,
    { checks: [], previousResult, requestedAt }, { workerPid: 0, updatedAt: requestedAt }, fresh);
  const state = manager.readState(job);
  assert.equal(state.status, 'done');
  assert.equal(existsSync(markerPath), false);
  assert.deepEqual(readJson(job.result), fresh);
});

test('租约期内 progress.json 瞬时缺失或不可读时保持 starting 不回滚旧结果', t => {
  const previousResult = previousChecksFailure(Date.now() - 1000);
  const requestedAt = Date.now();
  const { manager, job, markerPath } = rerunJob(t, previousResult,
    { checks: [], previousResult, requestedAt, expectedRerunCount: 1 }, undefined);
  const missing = manager.readState(job);
  assert.equal(missing.status, 'starting');
  assert.equal(missing.verifying, true);
  assert.ok(existsSync(markerPath));
  assert.equal(readJson(job.result).status, 'failed');
  writeFileSync(job.progress, '{broken json');
  const unreadable = manager.readState(job);
  assert.equal(unreadable.status, 'starting');
  assert.equal(unreadable.verifying, true);
  assert.ok(existsSync(markerPath));
  assert.equal(readJson(job.result).status, 'failed');
});

test('超过租约或重跑进程异常退出且无新结果时恢复 previousResult', t => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(processIsRunning(dead), false);
  const expired = previousChecksFailure(Date.now() - 60_000);
  const expiredAt = Date.now() - 40_000;
  const first = rerunJob(t, expired,
    { checks: [], previousResult: expired, requestedAt: expiredAt, expectedRerunCount: 1 },
    { workerPid: dead, updatedAt: expiredAt }, { ...expired, status: 'failed', rerunCount: 0 });
  const recovered = first.manager.readState(first.job);
  assert.equal(recovered.status, 'failed');
  assert.match(recovered.summary, /计划检查存在失败项/);
  assert.equal(existsSync(first.markerPath), false);
  assert.deepEqual(readJson(first.job.result), recovered);

  const crashed = previousChecksFailure(Date.now() - 1000);
  const requestedAt = Date.now();
  const second = rerunJob(t, crashed,
    { checks: [], previousResult: crashed, requestedAt, expectedRerunCount: 1 },
    { workerPid: dead, updatedAt: requestedAt }, { ...crashed, status: 'failed', rerunCount: 0 });
  const restored = second.manager.readState(second.job);
  assert.equal(restored.status, 'failed');
  assert.match(restored.summary, /计划检查存在失败项/);
  assert.equal(existsSync(second.markerPath), false);
  assert.deepEqual(readJson(second.job.result), restored);
});
