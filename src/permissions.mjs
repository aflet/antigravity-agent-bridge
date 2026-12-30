import { existsSync, linkSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readJson, writeWorkerJson } from './jobs.mjs';
import { normalizePermissionCall } from './permission-adapter.mjs';
import { permissionPolicy } from './permission-policy.mjs';

const pendingFile = directory => path.join(directory, 'permission.json');
const decisionFile = (directory, token) => path.join(directory, 'permission-' + token + '.json');
const cancelled = { outcome: { outcome: 'cancelled' } };
const selected = option => ({ outcome: { outcome: 'selected', optionId: option.optionId } });
const secret = /(?:\b(?:bearer|token|secret|password|api[ _-]?key|authorization)\b|(?:sk-|ghp_|github_pat_)[\w-]{8,}|:\/\/[^/\s]*@)/i;

function display(value) {
  if (typeof value !== 'string' || secret.test(value)) return '';
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 320);
}

function describe(call, job) {
  const input = call.input ?? {};
  const kind = call.kind || 'other';
  const paths = [...new Set([...call.filePaths, input.cwd, input.workdir, input.directory,
    ...(Array.isArray(input.patterns) ? input.patterns : []),
    ...(call.locations ?? []).map(loc => loc.path)].filter(value => typeof value === 'string' && value))];
  const command = call.editor ? ''
    : input.command ?? input.cmd ?? (kind === 'execute' && typeof input === 'string' ? input : '');
  const text = Array.isArray(command) ? JSON.stringify(command) : command;
  const title = display(call.title);
  const reason = display(input.justification ?? input.description ?? input.reason);
  const sandbox = display(input.sandbox_permissions);
  // Fail closed on truncated, obscured or credential-bearing commands.
  if (typeof text !== 'string' || text.length > 8192 || /[\p{Cf}\0]/u.test(text) || secret.test(text)
      || paths.length > 24 || paths.some(file => /[\p{Cc}\p{Cf}]/u.test(file) || file.length > 2048 || secret.test(file))) return;
  if (!title && !paths.length && !text) return;
  if (kind === 'execute' && !text && (!title || /^(?:pwsh|powershell|shell|bash|execute)$/i.test(title))) return;
  return { kind, title, reason, command: text, paths, workspace: job.workspace, ...(sandbox && { sandbox }) };
}

export function pendingPermission(directory) {
  try {
    const file = pendingFile(directory);
    if (!existsSync(file) || existsSync(path.join(directory, 'result.json')) || existsSync(path.join(directory, 'stop.request'))) return;
    const request = readJson(file);
    if (request.expiresAt > Date.now() && !existsSync(decisionFile(directory, request.token))) return request;
  } catch { /* No usable request during teardown. */ }
}

// Publish a fully written answer once, even when two MCP processes race.
// A new operation has a different nonce and cannot consume a previous answer.
export function decidePermission(job, { token, decision, conversationId }) {
  const current = pendingPermission(job.directory);
  if (!current || current.token !== token || (job.conversationId ?? '') !== (conversationId ?? '') ||
      !['deny', 'once', 'task', 'task_commands', 'task_edits', 'task_dir', 'always', 'block'].includes(decision) ||
      (decision === 'task' && !current.reusable) ||
      (decision === 'task_commands' && current.taskGrant !== 'commands') ||
      (decision === 'task_edits' && current.taskGrant !== 'edits') ||
      (decision === 'task_dir' && !current.taskDir) ||
      (['always', 'block'].includes(decision) && !current.rule)) throw new Error('授权已处理、已失效或不属于当前会话。');
  const answer = decisionFile(job.directory, token);
  // Share the exclusive staging name across windows. The worker can consume
  // and remove the first answer while a second window is still submitting.
  const staging = answer + '.tmp';
  try {
    writeFileSync(staging, JSON.stringify({ token, decision }), { flag: 'wx' });
    try {
      if (pendingPermission(job.directory)?.token !== token) throw new Error();
      linkSync(staging, answer);
    } finally { rmSync(staging, { force: true }); }
  } catch { throw new Error('未能提交授权，请刷新确认当前请求。'); }
}

export function permissionController(job, { lifetime = 300_000 } = {}) {
  const evaluate = permissionPolicy(job);
  let tail = Promise.resolve();
  let problem = '';
  async function handle({ toolCall, options }, signal) {
    const active = () => !signal.aborted && job.directory && !existsSync(job.stopRequest);
    if (!active()) return cancelled;
    const accept = options.filter(option => option.kind === 'allow_once');
    const reject = options.find(option => option.kind === 'reject_once');
    const call = normalizePermissionCall(toolCall, job.engine);
    const info = describe(call, job);
    const deny = why => {
      const target = info?.paths[0];
      problem = why + (target ? ' · ' + target : '') + '。请检查工作目录和权限模式 · ' + job.workspace;
      return reject ? selected(reject) : cancelled;
    };
    if (accept.length !== 1) return deny('执行器没有提供唯一的单次允许选项');
    if (!info) return deny('权限请求包含敏感内容或无法完整展示');
    const outcome = result => {
      if (!active()) return cancelled;
      if (result.action === 'allow') return selected(accept[0]);
      return result.action === 'deny' ? deny(result.reason) : cancelled;
    };
    const result = await evaluate(call, info, active);
    if (result.action !== 'ask' || !active()) return outcome(result);

    const token = randomUUID();
    const expiresAt = Date.now() + lifetime;
    const { reusable, rule, taskScope, scriptPath, taskGrant, taskDir } = result;
    const file = pendingFile(job.directory);
    const answer = decisionFile(job.directory, token);
    writeWorkerJson(file, { ...info, token, expiresAt, reusable, rule, taskScope, scriptPath,
      ...(taskGrant && { taskGrant }), ...(taskDir && { taskDir }), conversationId: job.conversationId });
    try {
      while (active()) {
        if (Date.now() >= expiresAt) return deny('等待权限确认超时，已拒绝本次操作');
        if (existsSync(answer)) {
          const response = readJson(answer);
          if (response.token !== token) return deny('用户已拒绝本次操作');
          return outcome(await result.confirm(response.decision, expiresAt));
        }
        await delay(150, undefined, { signal }).catch(() => {});
      }
      return cancelled;
    } finally {
      for (const target of [file, answer]) {
        try { rmSync(target, { force: true }); } catch { /* Expiry and result checks invalidate a stale file. */ }
      }
    }
  }
  return {
    request(params, signal) {
      const result = tail.then(() => handle(params, signal)).catch(() => {
        problem = '未能处理权限请求，已拒绝本次操作。';
        return cancelled;
      });
      tail = result;
      return result;
    },
    settled: () => tail,
    problem: () => problem,
  };
}
