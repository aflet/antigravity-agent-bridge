import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { engineIds, engineOptions, engineName } from './engines.mjs';
import { assertSafeCheckCommand, canonicalCheckEnv, checkEnvSchema } from './check-command.mjs';
import { executionSelection } from './execution-choice.mjs';
import { inDeliveryWorkspace, isDeliveryRequestId } from './file-delivery.mjs';
import { listRules, rememberRule, revokeRule, ruleEffect, withRuleWrite } from './permission-rules.mjs';
import { admission, resources, liveTasks, concurrency } from './queue.mjs';
import {
  defaultOutputDirectory, localDirectory, uuidPattern, tokenCount, harnessSchema, claudeSchema,
  modelSchema, storedTeam, verifierSchema,
} from './server-settings.mjs';
import { jobTicket, stableTicket, retryTicket, handoffPlan, planForDisplay } from './task-records.mjs';
import {
  initialWorkspace, localPath, outputTargets, pathHints, preflight, projectDirectory,
  readScope, resolveTargets, samePath,
} from './working-paths.mjs';

export const checkPath = z.string().trim().min(1).max(1024);
export const managedChecksSchema = z.array(z.object({
  name: z.string().trim().min(1).max(64),
  command: verifierSchema.shape.command.describe('已授权的完整编译或测试命令。'),
  directory: checkPath.optional().describe('检查工作目录，在项目工作区内。默认工作区根目录。'),
  env: checkEnvSchema.optional().describe('仅用于此项检查的环境变量。不能覆盖 TEMP、TMP 等执行器保留变量。'),
  timeoutSeconds: verifierSchema.shape.timeoutSeconds.default(120),
  incremental: z.object({
    command: verifierSchema.shape.command,
    file: checkPath.describe('工作区内由项目构建工具维护的基线记录。需确认目标、配置、工具链和增量依赖与本次相符。'),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i).describe('已经核实的基线文件 SHA-256。缺失或不一致时执行完整命令。'),
  }).strict().optional(),
  reuse: z.object({
    inputs: z.array(checkPath).min(1).max(24).describe('列出这项确定性检查的完整输入文件，包括脚本、配置、测试用例和相关源码。环境、联网、实时数据或硬件会影响结果时省略 reuse。'),
    outputs: z.array(checkPath).max(24).optional().describe('编译等会产生后续所需文件的检查，列出必须保留的全部产物。'),
  }).strict().optional().describe('同一命令且完整输入与产物字节一致时复用已通过的结果。文件路径相对于工作区根目录。'),
}).strict()).max(8);

function sameSelection(a, b) {
  return a && b && a.engine === b.engine && a.model === b.model && a.effort === b.effort;
}

const readTarget = entry => ({ kind: entry.directory ? 'directory' : 'read', value: entry.path });

function selectedOptions({ engine, model, effort }) {
  if (engine === 'dsh') return harnessSchema.parse({ dshModel: model, dshEffort: effort || undefined });
  if (engine === 'claude') return claudeSchema.parse({ claudeModel: model || undefined, claudeEffort: effort || undefined });
  if (model.includes('#') || (!model && effort)) throw new Error('请先选择有效的 OpenCode 模型。');
  return { model: modelSchema.parse(model + (effort ? '#' + effort : '')) };
}

function outputFor(workspace, config, fileDelivery) {
  const output = path.resolve(workspace, config.outputDirectory || defaultOutputDirectory);
  if (!fileDelivery || inDeliveryWorkspace(workspace, output)) return output;
  const fallback = path.join(workspace, defaultOutputDirectory);
  return inDeliveryWorkspace(workspace, fallback) ? fallback : workspace;
}

function commandPreview(task) {
  const checks = task.reviewOwner ? task.managedChecks ?? [] : task.verifier ? [task.verifier] : [];
  return checks.flatMap(check => [check.command, check.incremental?.command].filter(Boolean).map(command => ({
    command,
    directory: path.resolve(task.workspace, check.directory || '.'),
    ...(check.env && Object.keys(check.env).length ? { env: canonicalCheckEnv(check.env) } : {}),
  })));
}

export function createExecutionFlow({ dataRoot, settings, tasks, choices, getCards }) {
  const {
    projects, conversations, uiLanguage, permissionDefault, autoExecute, sessionPath, syncConversationSession,
  } = settings;
  const { loadJob, readState, historyItem, createJob, startWorker } = tasks;

  function choiceOptions(project, conversation, previous, requestedEngine) {
    const { overrides, global } = project;
    const defaults = Object.fromEntries(engineIds.map(engine => [engine, executionSelection({
      engine, model: overrides.model ?? global.model, ...engineOptions(engine, overrides, global),
    })]));
    return {
      permissionMode: permissionDefault(), engine: requestedEngine ?? project.effective.engine, source: project.configSource, defaults,
      ...(conversation?.saved && { saved: executionSelection(conversation.effective) }),
      ...(previous && { previous: executionSelection(previous) }),
    };
  }

  function choiceStatus(record) {
    const { ticket, token, task, options, engine, expiresAt, status } = record;
    if (status !== 'awaiting_confirmation') {
      const cancelled = status === 'cancelled';
      const problem = uiLanguage() === 'en'
        ? (cancelled ? 'Cancelled. No task was started.' : 'Confirmation expired. No task was started.')
        : (cancelled ? '已取消本次执行，任务未启动。' : '确认已过期，任务未启动。');
      return { ticket, engine, status: 'stopped', cancelledBeforeStart: true, problem, language: uiLanguage() };
    }
    // The ticket stays with the originating chat. Prefill the same preview
    // used for a manual switch, without starting a job or granting access.
    const hints = pathHints(task);
    const directory = initialWorkspace(task, hints.recommended);
    if (directory) {
      if (!hints.suggestions.includes(directory)) hints.suggestions.unshift(directory);
      try {
        const initial = preview(record, directory);
        if (samePath(initial.workspace, directory)) hints.initial = initial;
      } catch (error) {
        hints.previewError = error.message;
      }
    }
    if (hints.suggestedReads?.length) {
      const rules = listRules(dataRoot, hints.initial?.workspace ?? task.workspace);
      for (const entry of hints.suggestedReads) {
        const effect = ruleEffect(rules, readTarget(entry));
        if (effect === 'deny') entry.blocked = true;
        if (effect === 'allow') entry.remembered = true;
      }
    }
    return { ticket, status, language: uiLanguage(), engine, plan: planForDisplay(task.plan),
      choice: { ...options, token, expiresAt, workspace: task.workspace, conversationId: task.conversationId,
        access: { ...hints, inputPaths: task.inputPaths ?? [], output: task.outputDirectory,
          targets: outputTargets(task), queue: queueHint(task), commands: commandPreview(task) },
        goal: task.plan.split('\n', 1)[0].slice(0, 240) } };
  }

  async function prepareRetry(ticket, engine) {
    const previous = loadJob(ticket);
    if (!['failed', 'startup_failed'].includes(readState(previous).status) || !existsSync(previous.result)) {
      throw new Error('只能重试启动失败或执行失败的任务。');
    }
    const next = retryTicket(ticket);
    if (!choices.started(next)) {
      // An old machine or a renamed folder can leave a missing working directory.
      // Keep the retry editable. Confirmation still requires a readable directory.
      const workspace = localPath(previous.workspace) && !existsSync(previous.workspace)
        ? previous.workspace : localDirectory(previous.workspace);
      const project = projects.get(workspace);
      if (!project.global.enabled) throw new Error('Orchestrator模式已关闭。请在执行器设置中开启后重试。');
      if (project.overrides.paused) throw new Error('该项目已暂停执行，请在项目配置中恢复后重试。');
      const conversationId = typeof previous.conversationId === 'string' && uuidPattern.test(previous.conversationId)
        ? previous.conversationId.toLowerCase() : undefined;
      const plan = handoffPlan(previous);
      if (conversationId && !existsSync(sessionPath(conversationId))) {
        syncConversationSession(conversationId, previous.chatWorkspace || workspace, plan);
      }
      if (!plan.trim()) throw new Error('未找到原始交接方案，请重新委托。');
      const conversation = conversationId ? conversations.get(conversationId, { workspace, engine }) : null;
      if (conversation?.overrides?.paused === true) throw new Error('当前会话已暂停委托，请在会话配置中恢复后重试。');
      const outputDirectory = path.resolve(workspace, previous.outputDirectory || defaultOutputDirectory);
      const verifier = previous.verifier === undefined ? undefined : verifierSchema.parse(previous.verifier);
      const managedChecks = previous.managedChecks === undefined ? undefined : managedChecksSchema.parse(previous.managedChecks);
      const task = { workspace, plan, outputDirectory, retryOf: ticket, verifier, managedChecks, conversationId,
        chatWorkspace: previous.chatWorkspace || workspace,
        suggestedWorkspace: previous.suggestedWorkspace, inputPaths: previous.inputPaths, useProjectCheck: previous.useProjectCheck,
        outputPaths: previous.outputPaths,
        fileDelivery: previous.fileDelivery, handoffSource: previous.handoffSource, reviewOwner: previous.reviewOwner };
      const record = await choices.prepare(next, task, choiceOptions(project, conversation, previous, engine), previous.requestId);
      if (record) return { pending: record };
    }
    const item = historyItem(next);
    if (item.engine !== (engine ?? previous.engine)) {
      throw new Error('此任务已用 ' + engineName(item.engine) + ' 重试，请在任务历史中查看重试记录。');
    }
    return { item: { ticket: next, created: false, ...item } };
  }

  function scopeFor(record, directory, engine) {
    const { task, options } = record;
    const workspace = projectDirectory(directory);
    const changed = !samePath(workspace, task.workspace);
    const project = projects.get(workspace, { engine });
    const original = changed ? projects.get(task.workspace) : project;
    const conversation = task.conversationId ? conversations.get(task.conversationId, { workspace: task.workspace, engine }) : null;
    const config = !changed && conversation ? conversation.effective : project.effective;
    if (!config.enabled || !original.effective.enabled || conversation?.overrides?.paused) {
      throw new Error('当前已关闭或暂停委托，任务没有启动。');
    }
    // v5.4.0 pending records can retain the casing supplied by the host.
    // Pass a single native spelling to the worker, ACP and project checks.
    if (!changed) return { task: { ...task, workspace }, config, options, changed };
    const managedChecks = [...(task.managedChecks ?? [])];
    if (task.useProjectCheck) {
      if (!config.verifier) throw new Error('新目录缺少需要的项目检查命令，请重新委托。');
      managedChecks.splice(-1, 1, { name: '项目检查', ...config.verifier });
    }
    const next = { ...task, workspace, outputDirectory: outputFor(workspace, config, task.fileDelivery),
      verifier: config.verifier, managedChecks };
    return { task: next, config, changed, options: choiceOptions(project, null) };
  }

  function queueHint(task) {
    try {
      const item = { ticket: 'preview', resources: resources(task) };
      return admission([...liveTasks(dataRoot), item], item.ticket, concurrency(dataRoot));
    } catch { return null; }
  }

  function preview(record, directory) {
    const { task, options, changed } = scopeFor(record, directory);
    const commands = commandPreview(task);
    return { workspace: task.workspace, output: task.outputDirectory, engine: options.engine, defaults: options.defaults,
      source: options.source, queue: queueHint(task), targets: outputTargets(task), commands,
      ...(changed && commands.length && { checkApproval: stableTicket(commands) }) };
  }

  function launchChoice(record, selection, access) {
    const { ticket } = record;
    const { engine } = selection;
    const { task, options, config, changed } = scopeFor(record, access?.workspace ?? record.task.workspace, engine);
    const { workspace, retryOf } = task;
    if (!samePath(workspace, access?.workspace ?? record.task.workspace)) throw new Error('工作目录指向已变更，请重新选择。');
    const commands = commandPreview(task);
    if (changed && commands.length && access?.checkApproval !== stableTicket(commands)) {
      throw new Error('目录已切换，请核对并确认新工作目录的检查命令。');
    }
    const permissionMode = access?.permissionMode ?? record.options.permissionMode ?? 'smart';
    const shown = access?.readPreview ?? [];
    const scope = readScope(permissionMode === 'strict' ? [] : access?.readPaths ?? [], shown);
    const remember = access?.rememberReads;
    if (remember && (permissionMode !== 'smart' || !shown.length)) throw new Error('请先确认本项目要记住的只读权限。');
    if (shown.length) {
      const hints = pathHints(record.task);
      const initial = initialWorkspace(record.task, hints.recommended) ?? record.task.workspace;
      const matches = (list, entry) => list.some(item => item.path === entry.path && item.directory === entry.directory);
      if (!samePath(initial, workspace) || shown.some(entry =>
        !matches(hints.suggestedReads ?? [], entry) || !matches(scope, entry))) {
        throw new Error('只读输入与本次预览不符，请重新确认。');
      }
    }
    if (scope.length) {
      const rules = listRules(dataRoot, workspace);
      if (scope.some(entry => ruleEffect(rules, readTarget(entry)) === 'deny')) {
        throw new Error('项目规则已阻止读取，请先在授权管理中撤销。');
      }
    }
    const resolved = { ...task, permissionMode, readScope: scope, requestId: record.requestId };
    resolved.realOutput = preflight(resolved);
    if (resolved.outputPaths?.length) resolved.realTargets = resolveTargets(resolved, true);
    const previous = !changed && retryOf && loadJob(retryOf);
    const base = previous?.engine === engine ? previous : config;
    const configSource = changed || permissionMode !== record.options.permissionMode || permissionMode === 'workspace' || scope.length ? 'once'
      : sameSelection(selection, options.defaults[options.engine]) ? options.source
      : sameSelection(selection, options.saved) ? 'conversation' : 'once';
    const job = { ...resolved, engine, configSource,
      maxOutputTokens: tokenCount.parse(base.maxOutputTokens ?? config.maxOutputTokens),
      ...(engine === 'dsh' && { dshTeam: storedTeam.parse(base.dshTeam) }),
      ...selectedOptions(selection) };
    const saved = [];
    let created;
    try {
      if (remember) {
        for (const entry of shown) {
          const id = rememberRule(dataRoot, workspace, readTarget(entry), 'allow');
          if (id) saved.push(id);
        }
      }
      created = createJob(ticket, job);
    } finally {
      if (!created) for (const id of saved) revokeRule(dataRoot, id);
    }
    if (created) startWorker(loadJob(ticket));
    return { ticket, created, retryOf, reviewOwner: task.reviewOwner };
  }

  async function decideChoice(ticket, token, action, selection, access) {
    if (action === 'confirm' && !selection) throw new Error('请选择本次执行配置。');
    const decide = () => choices.decide(ticket, token, action === 'confirm' ? record => launchChoice(record, selection, access) : null);
    return action === 'confirm' && access?.rememberReads ? withRuleWrite(dataRoot, decide) : decide();
  }

  async function dispatchHandoff({ workspace, suggestedWorkspace, inputPaths, outputPaths, plan, requestId, conversationId, managedChecks, useProjectCheck }, handoffSource, reviewOwner) {
    const conversation = typeof conversationId === 'string' && uuidPattern.test(conversationId)
      ? conversationId.toLowerCase() : '';
    const planned = reviewOwner && localDirectory(workspace);
    if (planned) {
      const ticket = jobTicket({ workspace: planned, requestId, reviewOwner, conversationId: conversation });
      if (choices.started(ticket)) return { ticket };
      const pending = choices.read(ticket);
      if (pending && pending.status !== 'awaiting_confirmation') return { ticket, pending };
    }
    if (!autoExecute()) return { message: 'Orchestrator模式已关闭。请由当前 Antigravity 会话按自身权限直接完成任务和验证，完成后汇报结果。' };
    const absolute = planned || localDirectory(workspace);
    if (conversation) syncConversationSession(conversation, absolute, plan);
    const conversationState = conversation ? conversations.get(conversation, { workspace: absolute }) : null;
    if (conversationState?.overrides?.paused === true) {
      return { message: '当前会话已暂停委托。请由当前 Antigravity 会话按自身权限执行并验证。' };
    }
    const projectState = projects.get(absolute);
    const config = conversationState?.effective ?? projectState.effective;
    if (!config.enabled) return { message: '该项目已暂停委托。请由当前 Antigravity 会话按自身权限执行并验证。' };
    const fileDelivery = isDeliveryRequestId(requestId);
    const outputDirectory = outputFor(absolute, config, fileDelivery);
    for (const check of managedChecks ?? []) {
      assertSafeCheckCommand(check.command);
      if (check.incremental?.command) assertSafeCheckCommand(check.incremental.command);
    }
    if (useProjectCheck) {
      if (!config.verifier) throw new Error('本项目没有配置检查命令。请提供已授权的检查入口。');
      managedChecks = managedChecksSchema.parse([
        ...(managedChecks ?? []), { name: '项目检查', ...config.verifier },
      ]);
    }
    const task = { workspace: absolute, chatWorkspace: absolute, suggestedWorkspace, inputPaths, outputPaths, useProjectCheck, plan, outputDirectory, verifier: config.verifier, conversationId: conversation || undefined,
      fileDelivery, handoffSource, reviewOwner, managedChecks };
    const ticket = jobTicket({ ...task, requestId, engine: config.engine, model: config.model, ...engineOptions(config.engine, config) });
    const pending = await choices.prepare(ticket, task, choiceOptions(projectState, conversationState), requestId);
    if (pending?.status === 'awaiting_confirmation') getCards()?.handoff(ticket, conversation, pending.requestId);
    return { ticket, pending };
  }

  return { scopeFor, choiceStatus, preview, decideChoice, prepareRetry, dispatchHandoff };
}
