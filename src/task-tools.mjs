import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { probeCommand } from './command-probe.mjs';
import { legacyDshIssue } from './dsh-errors.mjs';
import { engineName } from './engines.mjs';
import { checkPath, managedChecksSchema } from './execution-flow.mjs';
import { listRules, revokeRule, withRuleWrite } from './permission-rules.mjs';
import { decidePermission } from './permissions.mjs';
import { maxLimit } from './queue.mjs';
import { engineSchema, taskPermissionSchema, localDirectory } from './server-settings.mjs';
import { appOnly, handle, respond, uri } from './server-tools.mjs';
import { editableChecksSchema } from './task-manager.mjs';
import { jobTicket, ticketSchema } from './task-records.mjs';

const plannedRequest = {
  workspace: z.string().trim().min(1),
  requestId: z.string().trim().min(1).max(128),
  conversationId: z.uuid().toLowerCase().optional(),
};

const selectionSchema = z.object({
  engine: engineSchema, model: z.string().max(512), effort: z.string().max(128),
}).strict();

const accessSchema = z.object({
  workspace: checkPath, permissionMode: taskPermissionSchema,
  readPaths: z.array(checkPath).max(24).default([]),
  readPreview: z.array(z.object({ path: checkPath, directory: z.boolean() }).strict()).max(24).optional(),
  rememberReads: z.boolean().optional(),
  checkApproval: z.string().max(64).optional(),
}).strict();

const handoffSchema = z.object({
  suggestedWorkspace: checkPath.optional(),
  workspace: plannedRequest.workspace,
  requestId: plannedRequest.requestId.optional().describe('本轮委托的唯一编号。仅在重试同一次交接时复用，新任务请使用新编号。未提供时每次独立执行。'),
  conversationId: z.uuid().transform((id) => id.toLowerCase()).optional().describe('由 Antigravity 钩子填写，不需要模型提供。'),
  plan: z.string().trim().min(1).describe('简述目标、交付和限制。每项写一行「验收：条件」。可直接核对时用 文件=路径、产物数=N、包含=路径 | 原文、不含=路径 | 原文、命令=原命令。只用已授权的命令，路径相对工作目录，@ 指唯一产物。'),
});

const planItems = z.array(z.string().trim().min(1));
const executionPlanSchema = z.object({
  suggestedWorkspace: checkPath.optional().describe('明确的目标工程绝对目录。卡片会预填可用且与交付位置一致的工程，待用户确认。不要填参考资料目录。'),
  workspace: plannedRequest.workspace,
  requestId: plannedRequest.requestId.describe('本轮交接的唯一编号。重发本轮交接时复用，新任务使用新编号。'),
  conversationId: z.uuid().transform((id) => id.toLowerCase()).optional().describe('由 Antigravity 钩子填写，不需要模型提供。'),
  plan: z.object({
    goal: z.string().trim().min(1).describe('用户要求的结果与工作范围。'),
    inputPaths: z.array(checkPath).max(24).optional().describe('执行前必须读取的文件或工程目录。优先绝对路径，不含待生成产物、仅用于保存的目录或可选文件。'),
    outputPaths: z.array(checkPath).max(24).optional().describe('要求交付的独立文件，每个都必须实际交付。仅文件名使用产物目录，带目录的相对路径使用本次工作目录。用户明确指定的绝对路径保持不变。不要列源码或中间文件。'),
    steps: planItems.min(1).describe('由 Antigravity 决定的实施步骤或设计约束。'),
    constraints: planItems.optional().describe('用户的限制、交付位置和约定格式。'),
    checks: planItems.optional().describe('由所选引擎执行的必要检查或可复用证据。同版本同检查只列一次。'),
    managedChecks: managedChecksSchema.optional().describe('有明确命令且本次已授权时使用。本机执行器会在实施结束后执行，避免同时写入 checks。可提供已确认的增量基线。'),
    useProjectCheck: z.boolean().optional().describe('明确授权本轮使用已配置的项目检查时设为 true。由本机执行器运行一次。'),
  }).strict(),
});

function formatExecutionPlan({ goal, steps, constraints, checks }) {
  return [goal,
    '## 实施步骤', ...steps.map((step, index) => (index + 1) + '. ' + step),
    ...(constraints?.length ? ['## 约束', ...constraints.map((item) => '- ' + item)] : []),
    ...(checks?.length ? ['## 检查', ...checks.map((item) => '- ' + item)] : []),
  ].join('\n');
}

const resultStates = {
  done: '执行完成', stopped: '已停止', startup_failed: '启动失败',
  failed: '执行失败', unknown: '状态未确认',
};
const executionResultShape = {
  ticket: ticketSchema,
  retryOf: ticketSchema.optional(),
  engine: engineSchema,
  status: z.enum(['done', 'stopped', 'startup_failed', 'failed', 'unknown']),
  exitCode: z.number().int().nullable(),
  failurePhase: z.enum(['checks']).optional(),
  projectVerification: z.object({
    source: z.string().optional(),
    status: z.string(),
    message: z.string().optional(),
    exitCode: z.number().int().nullable().optional(),
    durationMs: z.number().optional(),
    checks: z.array(z.object({
      index: z.number().int().optional(), label: z.string(), status: z.string(),
      message: z.string().optional(), mode: z.string().optional(),
      exitCode: z.number().int().nullable().optional(), durationMs: z.number().optional(),
      output: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  artifacts: z.array(z.string()),
  report: z.string(),
  problem: z.string(),
  team: z.object({ total: z.number().int(), members: z.array(z.object({
    name: z.string().optional(), role: z.string().optional(), status: z.string(),
  })) }).optional(),
  testBlocked: z.number().int().optional(),
  repeatBlocked: z.number().int().optional(),
  teamBlocked: z.number().int().optional(),
};

function executionResult(job, state) {
  const { team, testBlocked, repeatBlocked, teamBlocked } = state.activity ?? {};
  const result = {
    ticket: job.ticket, engine: job.engine, status: state.status, exitCode: state.exitCode ?? null,
    ...(state.failurePhase && { failurePhase: state.failurePhase }),
    ...(state.projectVerification && { projectVerification: state.projectVerification }),
    ...(job.retryOf && { retryOf: job.retryOf }),
    artifacts: state.artifacts ?? [], report: state.summary ?? '', problem: legacyDshIssue(job, state) || state.problem || '',
    ...(team && { team }), ...(testBlocked && { testBlocked }), ...(repeatBlocked && { repeatBlocked }),
    ...(teamBlocked && { teamBlocked }),
  };
  const label = resultStates[result.status] ?? '状态未确认';
  const outputChecks = (state.projectVerification?.checks ?? []).filter((check) =>
    check && check.status !== 'passed' && typeof check.output === 'string' && check.output.trim());
  const checksSummary = result.failurePhase === 'checks' ? {
    failed: '已完成执行（退出码 0），仅计划检查失败。',
    unknown: '已完成执行（退出码 0），仅计划检查未核实。',
    stopped: '已完成执行（退出码 0），计划检查已停止。',
  }[result.status] : undefined;
  const text = [
    ...(job.retryOf ? [
      '重试任务 ' + job.ticket + '，上一次任务 ' + job.retryOf + '。请按本次结果在原会话追加更新后的审查结论，区分两次执行，不要重新执行。',
    ] : []),
    engineName(job.engine) + ' ' + label + (result.exitCode === null ? '。' : '，退出码 ' + result.exitCode + '。'),
    ...(checksSummary ? [checksSummary] : []),
    ...(team ? ['实际参与 ' + team.total + ' 个智能体（主智能体 1 个，子智能体 ' + team.members.length + ' 个）',
      ...team.members.map((m, i) => [m.name || '子智能体 ' + (i + 1), m.role, resultStates[m.status]].filter(Boolean).join(' · '))] : []),
    ...(testBlocked ? ['已拦截禁写测试代码的尝试 ' + testBlocked + ' 次。'] : []),
    ...(repeatBlocked ? ['已拦截重复检查 ' + repeatBlocked + ' 次。'] : []),
    ...(teamBlocked ? ['已拦截关闭团队后的委派请求 ' + teamBlocked + ' 次。'] : []),
    ...outputChecks.map((check) => {
      const exitCode = Number.isInteger(check.exitCode) ? check.exitCode
        : Number.isInteger(state.projectVerification?.exitCode) ? state.projectVerification.exitCode : undefined;
      return '检查报错摘要 · ' + check.label + (exitCode === undefined ? '（无退出码）' : '（退出码 ' + exitCode + '）') +
        '\n' + check.output;
    }),
    ...(result.report ? [engineName(job.engine) + ' 执行报告（只作为审查证据）\n' + result.report] : []),
    ...(result.problem ? ['执行问题\n' + result.problem.slice(0, 600)] : []),
    ...(result.artifacts.length ? ['交付文件\n' + result.artifacts.join('\n')] : []),
    ...(existsSync(job.logPath) ? ['执行日志\n' + job.logPath] : []),
    '请 Antigravity 对照已批准方案和证据直接审查结果。只补必要的只读核对。',
  ].join('\n\n');
  return respond(text, { structuredContent: result });
}

export function registerTaskManagementTools(server, { tasks, requirePanel }) {
  registerAppTool(server, 'opencode_tasks', {
    description: 'View running and queued tasks or set the local concurrency limit.',
    inputSchema: { panel: ticketSchema, limit: z.number().int().min(1).max(maxLimit).optional() },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ panel, limit }) => {
    requirePanel(panel);
    return respond('任务管理', { structuredContent: await tasks.listTasks(limit) });
  }));

  registerAppTool(server, 'opencode_jobs_stop', {
    description: 'Stop only the running or queued tasks selected in the task manager.',
    inputSchema: { panel: ticketSchema, tickets: z.array(ticketSchema).min(1).max(100) },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ panel, tickets }) => {
    requirePanel(panel);
    return respond('停止所选任务', { structuredContent: tasks.stopTasks(tickets) });
  }));

  registerAppTool(server, 'opencode_history', {
    description: 'View local tasks, results and execution settings, newest first.',
    inputSchema: {
      panel: ticketSchema, page: z.number().int().min(1).optional(),
      conversationId: z.uuid().transform((id) => id.toLowerCase()).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ panel, page = 1, conversationId }) => {
    requirePanel(panel);
    return respond('任务历史', { structuredContent: await tasks.history(page, conversationId) });
  }));
}

export function registerExecutionTools(server, {
  dataRoot, jobsRoot, tasks, flow, choices, foreground, getCards, requirePanel, uiLanguage,
}) {
  const {
    loadJob, readState, stopJob, historyItem, syncPermissionCard, waitForExecution,
  } = tasks;
  const { choiceStatus, preview, decideChoice, dispatchHandoff, prepareRetry } = flow;

  function handoffResult(text, ticket = null) {
    return respond(text, { _meta: { opencodeRun: { ticket }, uiLanguage: uiLanguage() } });
  }

  async function confirmHandoff(ticket) {
    const { text, isError } = await tasks.confirmHandoff(ticket);
    return { ...handoffResult(text, ticket), ...(isError && { isError }) };
  }

  function conversationStatus(job) {
    return respond(engineName(job.engine) + ' 执行状态', { structuredContent: tasks.conversationStatus(job) });
  }

  function pendingReceipt(record) {
    const { ticket, status } = record;
    const message = status === 'awaiting_confirmation'
      ? '仅在卡片显示「待确认」时，才需要选择执行器、模型和推理等级并点击「确认执行」。请在提醒中保留「待确认」条件和本次卡片编号 AB-' + ticket.slice(0, 12) + '。'
      : choiceStatus(record).problem;
    const text = message + ' 委托编号 ' + ticket + '。请调用一次 opencode_await_result 等待结果，不要自行执行、确认或重复委托。';
    return { ...handoffResult(text, ticket), structuredContent: {
      ticket, status: status === 'awaiting_confirmation' ? status : 'cancelled', message: text,
    } };
  }

  function acceptedReceipt(ticket, message) {
    // A replay can arrive after the project switches engines. Identify the original job.
    const engine = ticket && existsSync(path.join(jobsRoot, ticket, 'decision')) ? loadJob(ticket).engine : undefined;
    const text = message ?? ('已登记' + (engine ? ' ' + engineName(engine) + ' ' : '') + '后台任务，编号 ' + ticket + '。请用该编号调用一次 opencode_await_result。');
    return { ...handoffResult(text, ticket ?? null), structuredContent: {
      ticket: ticket ?? null, engine, status: ticket ? 'accepted' : 'skipped', message: text,
    } };
  }

  registerAppTool(server, 'opencode_job_retry', {
    description: 'Prepare a one-time execution choice before retrying a failed task. Preserve its original plan and output folder.',
    inputSchema: { ticket: ticketSchema, engine: engineSchema.optional() },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ ticket, engine }) => {
    const { pending, item } = await prepareRetry(ticket, engine);
    return pending
      ? respond('等待确认重试', { structuredContent: choiceStatus(pending) })
      : respond('重试任务', { structuredContent: item });
  }));

  registerAppTool(server, 'opencode_execution_preview', {
    description: 'Preview local task settings for a directory selected on the pending card.',
    inputSchema: { ticket: ticketSchema, token: ticketSchema, workspace: checkPath, inspectHarness: z.boolean().optional() },
    annotations: { readOnlyHint: true, openWorldHint: false }, _meta: appOnly,
  }, handle(async ({ ticket, token, workspace, inspectHarness }) => {
    const record = choices.requirePending(ticket, token);
    const result = preview(record, workspace);
    if (inspectHarness) result.harnessAcl = await probeCommand(result.workspace, { harness: true });
    return respond('本次工作目录', { structuredContent: result });
  }));

  registerAppTool(server, 'opencode_execution_choice', {
    description: 'Apply a one-time choice from this task card or cancel it without running any task.',
    inputSchema: { ticket: ticketSchema, token: ticketSchema, action: z.enum(['confirm', 'cancel']), selection: selectionSchema.optional(), access: accessSchema.optional() },
    annotations: { destructiveHint: false, openWorldHint: true },
    _meta: appOnly,
  }, handle(async ({ ticket, token, action, selection, access }) => {
    const result = await decideChoice(ticket, token, action, selection, access);
    // A rejected selection is still waiting. Once a decision succeeds the
    // host owns folding again, even if the worker must queue or start slowly.
    getCards()?.release(ticket);
    if (action === 'cancel') {
      return respond('已取消本次执行', { structuredContent: choiceStatus(result) });
    }
    if (result.retryOf) {
      await confirmHandoff(ticket);
      return respond('重试任务', { structuredContent: { ticket, created: result.created, ...historyItem(ticket) } });
    }
    if (!result.reviewOwner) {
      const reply = await confirmHandoff(ticket);
      return { ...reply, structuredContent: { ticket, status: 'accepted', engine: selection.engine } };
    }
    return acceptedReceipt(ticket);
  }));

  registerAppTool(server, 'opencode_permission_rules', {
    description: 'List or revoke project permission rules in the settings panel.',
    inputSchema: { panel: ticketSchema, action: z.enum(['list', 'revoke']), id: ticketSchema.optional() },
    annotations: { destructiveHint: true, openWorldHint: false }, _meta: appOnly,
  }, handle(async ({ panel, action, id }) => {
    requirePanel(panel);
    if (action === 'revoke') await withRuleWrite(dataRoot, () => revokeRule(dataRoot, id));
    return respond('项目授权', { structuredContent: { rules: listRules(dataRoot) } });
  }));

  registerAppTool(server, 'opencode_permission', {
    description: 'Decide one pending operation from the bound conversation or task manager.',
    inputSchema: { ticket: ticketSchema, token: ticketSchema, conversationId: ticketSchema.optional(),
      decision: z.enum(['deny', 'once', 'task', 'task_commands', 'task_edits', 'task_dir', 'always', 'block']) },
    annotations: { destructiveHint: false, openWorldHint: true }, _meta: appOnly,
  }, handle(args => {
    const job = loadJob(args.ticket);
    if (!['starting', 'running'].includes(readState(job).status)) throw new Error('任务已停止或已结束。');
    decidePermission(job, args);
    getCards()?.release(args.ticket);
    return respond('已处理权限请求', { structuredContent: { ticket: args.ticket, handled: true } });
  }));

  registerAppTool(server, 'opencode_job_status', {
    description: 'Read the handoff plan, engine, task status and result for this conversation card.',
    inputSchema: { ticket: ticketSchema.optional(), execution: z.object(plannedRequest).optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ ticket, execution }) => {
    if (!ticket && !execution) throw new Error('缺少任务编号或委托标识。');
    const id = ticket ?? jobTicket({
      workspace: localDirectory(execution.workspace), requestId: execution.requestId, conversationId: execution.conversationId, reviewOwner: 'antigravity',
    });
    const directory = path.join(jobsRoot, id);
    const pending = choices.read(id);
    if (pending && !choices.started(id)) {
      // A remounted card can reach a fresh MCP process after a window reload.
      if (pending.status === 'awaiting_confirmation') getCards()?.handoff(id, pending.task.conversationId, pending.requestId);
      else getCards()?.release(id);
      return respond('本次会话配置', { structuredContent: choiceStatus(pending) });
    }
    if (!ticket && !existsSync(path.join(directory, 'decision'))) {
      return respond('正在等待后台任务登记。', { structuredContent: { status: 'starting', language: uiLanguage() } });
    }
    if (!existsSync(path.join(directory, 'task.json'))) {
      return respond('找不到任务记录。', {
        structuredContent: { status: 'unknown', language: uiLanguage(), problem: uiLanguage() === 'en'
          ? 'The task record for this card could not be found.' : '这张执行卡片的任务记录找不到。' },
      });
    }
    const job = loadJob(id);
    syncPermissionCard(job);
    const result = conversationStatus(job);
    if (!ticket) result.structuredContent.ticket = id;
    return result;
  }));

  registerAppTool(server, 'opencode_job_stop', {
    description: 'Stop the local task associated with this conversation card.',
    inputSchema: { ticket: ticketSchema },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ ticket }) => {
    const job = loadJob(ticket);
    stopJob(job);
    return conversationStatus(job);
  }));

  registerAppTool(server, 'opencode_job_rerun_checks', {
    description: 'Edit the planned checks and rerun only the checks without calling a model.',
    inputSchema: { ticket: ticketSchema, checks: editableChecksSchema },
    annotations: { destructiveHint: false, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ ticket, checks }) => {
    const result = await tasks.rerunChecksJob(ticket, checks);
    return respond('已开始仅重跑计划检查', { structuredContent: result });
  }));

  registerAppTool(server, 'opencode_job_save_project_check', {
    description: 'Save a passed planned check as the default project verification command.',
    inputSchema: { ticket: ticketSchema, checkIndex: z.number().int().min(0).max(7).optional() },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ ticket, checkIndex = 0 }) => {
    const result = await tasks.saveProjectCheck(ticket, checkIndex);
    return respond('已保存项目默认验收命令', { structuredContent: result });
  }));

  registerAppTool(server, 'opencode_delegate', {
    title: 'Choose the engine for this task',
    description: 'Prepare a one-time execution choice for the user before delegating the task.',
    inputSchema: handoffSchema.shape,
    annotations: { destructiveHint: false, openWorldHint: true },
    _meta: appOnly,
  }, handle(async (args) => {
    const { ticket, message, pending } = await dispatchHandoff(args, 'delegate');
    if (pending) return pendingReceipt(pending);
    return ticket ? confirmHandoff(ticket) : handoffResult(message);
  }));

  registerAppTool(server, 'opencode_execute_plan', {
    title: 'Orchestrator mode · Hand off plan',
    description: 'Delegate implementation, builds, tests, file delivery or explicitly requested background work. Handle read-only searches, analysis and reviews directly in Antigravity, even across many files. When awaiting_confirmation or accepted, call opencode_await_result once with the ticket. Only the user may confirm on the card. Never implement or resubmit while pending or cancelled. Only if skipped, handle the task in this chat.',
    inputSchema: executionPlanSchema.shape,
    outputSchema: { ticket: ticketSchema.nullable(), engine: engineSchema.optional(), status: z.enum(['awaiting_confirmation', 'accepted', 'skipped', 'cancelled']), message: z.string() },
    annotations: { destructiveHint: false, openWorldHint: true },
    _meta: { ui: { resourceUri: uri, visibility: ['model'] } },
  }, handle(async (args, context) => {
    const { ticket, message, pending } = await dispatchHandoff({
      ...args, inputPaths: args.plan.inputPaths, outputPaths: args.plan.outputPaths, plan: formatExecutionPlan(args.plan), managedChecks: args.plan.managedChecks, useProjectCheck: args.plan.useProjectCheck,
    }, 'delegate', 'antigravity');
    const remaining = pending && getCards() ? await foreground.hold(pending, context?.signal) : pending;
    if (remaining) return pendingReceipt(remaining);
    return acceptedReceipt(ticket, message);
  }));

  server.registerTool('opencode_await_result', {
    title: 'Orchestrator mode · Wait for results',
    description: 'Subscribe once per handoff using its ticket. The host waits in the background. End this turn and review the result when it returns to this chat.',
    inputSchema: { ticket: ticketSchema },
    outputSchema: executionResultShape,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, handle(async ({ ticket }, context) => {
    let watching = false;
    while (!choices.started(ticket)) {
      const record = choices.read(ticket);
      if (!record) break;
      if (record.status !== 'awaiting_confirmation') {
        getCards()?.release(ticket);
        const { problem, engine } = choiceStatus(record);
        return respond(problem + ' 请结束本次任务，不要自行执行或重新委托。', {
          structuredContent: { ticket, engine, status: 'stopped', exitCode: null, artifacts: [], report: '', problem },
        });
      }
      if (record.task.reviewOwner !== 'antigravity') throw new Error('缺少已登记的 Orchestrator 任务。');
      if (!watching) {
        getCards()?.handoff(ticket, record.task.conversationId, record.requestId);
        watching = true;
      }
      await delay(350, undefined, { signal: context?.signal });
    }
    const job = loadJob(ticket);
    syncPermissionCard(job);
    if (job.reviewOwner !== 'antigravity' || !existsSync(job.decision)) throw new Error('缺少已登记的 Orchestrator 任务。');
    const reply = executionResult(job, await waitForExecution(job, context?.signal));
    if (job.retryOf) {
      // The host retrieved the result. This does not certify the model's review.
      try { writeFileSync(path.join(job.directory, 'review-returned'), '', { flag: 'wx' }); }
      catch { /* A repeated read or a failed receipt must not prevent delivery. */ }
    }
    return reply;
  }));
}
