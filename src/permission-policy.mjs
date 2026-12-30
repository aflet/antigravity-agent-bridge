import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { inScope, samePath, sensitivePath, within } from './working-paths.mjs';
import { externalReadFolder, readKey, scratchRead, taskFiles, workspaceEditAllowed } from './file-permissions.mjs';
import { commandPolicy, inWorkspaceDir } from './command-permissions.mjs';
import { isHighRiskCommand, workspaceCommandBounded } from './bash-probe.mjs';
import { listRules, rememberRule, ruleEffect, withRuleWrite } from './permission-rules.mjs';
import { writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';

const deny = reason => ({ action: 'deny', reason });
const allow = { action: 'allow' };
const cancel = { action: 'cancel' };

function readPaths(call) {
  const values = [];
  const add = value => { if (typeof value === 'string' && value) values.push(value); };
  if (call.filePath) add(call.filePath);
  if (Array.isArray(call.filePaths)) for (const value of call.filePaths) add(value);
  if (Array.isArray(call.locations)) for (const location of call.locations) add(location?.path);
  const input = call.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const key of ['path', 'file_path', 'filePath', 'directory']) add(input[key]);
    if (Array.isArray(input.paths)) for (const value of input.paths) add(value);
  }
  return [...new Set(values)];
}

function allowedReadTargets(call, job, directories) {
  if (!['read', 'search'].includes(call.kind) || !directories.size) return [];
  const paths = readPaths(call);
  if (!paths.length) return [];
  const targets = [];
  for (const value of paths) {
    if (value.split(/[\\/]/).includes('..')) return [];
    if (!path.isAbsolute(value) && sensitivePath.test(value)) return [];
    let target;
    try {
      target = path.isAbsolute(value) ? value : path.resolve(job.workspace, value);
      if (!path.isAbsolute(target)) return [];
      const actual = realpathSync.native(target);
      const dir = [...directories].find(item => within(item, actual));
      if (!dir) return [];
      const relative = path.relative(dir, actual);
      if (relative && sensitivePath.test(relative)) return [];
      const info = statSync(actual);
      if (!info.isFile() && !info.isDirectory()) return [];
      targets.push({ kind: info.isDirectory() ? 'directory' : 'read', value: actual });
    } catch { return []; }
  }
  return targets;
}

function editPaths(call, job) {
  const values = [];
  const add = value => { if (typeof value === 'string' && value) values.push(value); };
  if (Array.isArray(call.filePaths)) for (const value of call.filePaths) add(value);
  add(call.filePath);
  add(call.edit?.file);
  if (Array.isArray(call.locations)) for (const location of call.locations) add(location?.path);
  if (Array.isArray(call.content)) for (const block of call.content) add(block?.path);
  if (call.input && typeof call.input === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'source', 'destination', 'dest', 'from', 'to', 'old_path', 'new_path', 'target']) {
      add(call.input[key]);
    }
  }
  return [...new Set(values)].map(value => path.resolve(path.isAbsolute(value) ? value : path.resolve(job.workspace, value)));
}

// One instance per job. Never pass persistent options to an executor: a
// matching task or project rule still grants only the current ACP operation.
export function permissionPolicy(job) {
  const allowed = new Set();
  const files = taskFiles(job);
  const allowWorkspaceCommands = { value: job.permissionMode === 'workspace' };
  const allowWorkspaceEdits = { value: job.permissionMode === 'workspace' };
  const allowedReadDirs = new Set();
  return async function evaluate(call, info, active) {
    if (job.permissionMode === 'strict') return deny('严格模式已拒绝额外授权');
    const guardTool = call.editor ? 'str_replace_editor' : info.command ? 'shell' : call.kind;
    if (job.noTestCode && writesTestCode(guardTool, call.input, job.scratch)) {
      return deny('已拦截禁止的测试代码操作');
    }
    const read = readKey(call, job);
    const key = read === scratchRead ? undefined : read;
    const smart = job.permissionMode === 'smart' || job.permissionMode === 'workspace';
    const command = await commandPolicy(call, job, info.command);
    if (!active()) return cancel;
    const target = key ? { kind: 'read', value: key } : command?.kind && command;
    const commandText = typeof info?.command === 'string' ? info.command
      : call.kind === 'execute' && typeof call.input?.command === 'string' ? call.input.command : '';
    const commandTarget = call.kind === 'execute' && commandText
      ? target ?? { kind: 'execute', value: commandText, engine: job.engine, tool: call.tool }
      : undefined;
    const root = path.basename(path.dirname(job.directory)) === 'jobs'
      ? path.dirname(path.dirname(job.directory)) : job.directory;
    function ruleList() {
      if (!samePath(realpathSync.native(job.workspace), job.workspace)) throw new Error('工作目录指向已变更。');
      return listRules(root, job.workspace);
    }
    function currentRule() {
      if (!samePath(realpathSync.native(job.workspace), job.workspace)) throw new Error('工作目录指向已变更。');
      return target && ruleEffect(listRules(root, job.workspace), target);
    }
    const blocked = '此项目已阻止该操作，可在授权管理中撤销';
    const effect = currentRule();
    if (effect === 'deny') return deny(blocked);
    const rules = smart ? ruleList() : [];
    if (commandTarget && ruleEffect(rules, commandTarget) === 'deny') return deny(blocked);
    if (smart && (command?.automatic || effect === 'allow' || read === scratchRead ||
        (key && inScope(job, key)) || files.canWrite(call))) return allow;

    const escalated = Boolean(info?.sandbox || call.input?.sandbox_permissions || call.input?.sandboxPermissions);
    let taskGrant;
    let taskDir;
    if (smart) {
      // 1. Temporary read grants from this task, only for non-sensitive files.
      const readTargets = allowedReadTargets(call, job, allowedReadDirs);
      if (readTargets.length) {
        if (readTargets.some(item => ruleEffect(rules, item) === 'deny')) return deny(blocked);
        return allow;
      }
      // 2. Workspace commands. High-risk commands still require confirmation.
      if (call.kind === 'execute' && !escalated && commandText) {
        const dirs = [call.input?.cwd, call.input?.workdir, ...(call.locations ?? []).map(location => location.path)].
          filter(value => value !== undefined);
        const inside = dirs.every(dir => inWorkspaceDir(dir, job.workspace));
        if (inside && !isHighRiskCommand(commandText, job.workspace, job.scratch) &&
            workspaceCommandBounded(commandText, job.workspace, job.scratch)) {
          if (allowWorkspaceCommands.value) return allow;
          taskGrant = 'commands';
        }
      }
      // 3. Workspace file edits, deletes and moves.
      if (['edit', 'delete', 'move'].includes(call.kind) && !escalated && workspaceEditAllowed(call, job)) {
        const editTargets = editPaths(call, job).map(value => ({ kind: call.kind, value }));
        if (editTargets.some(item => ruleEffect(rules, item) === 'deny')) return deny(blocked);
        if (allowWorkspaceEdits.value) return allow;
        if (!taskGrant) taskGrant = 'edits';
      }
      // 4. One-task access to a non-sensitive external folder.
      if (['read', 'search'].includes(call.kind) && !escalated) {
        const folder = externalReadFolder(call, job);
        if (folder) {
          if (ruleEffect(rules, { kind: 'directory', value: folder }) === 'deny') return deny(blocked);
          taskDir = folder;
        }
      }
    }

    const rule = smart ? target : undefined;
    const script = smart && !rule ? files.script(call, command) : undefined;
    const identity = rule ? JSON.stringify(rule) : script?.identity;
    if (identity && allowed.has(identity)) return allow;

    // Bind a pending answer to this exact operation. Revalidate on reply
    // and again after waiting for another process to release the rule lock.
    function changed() {
      if (!script) return key && readKey(call, job) !== key;
      const now = files.script(call, command);
      return !now || now.identity !== script.identity || now.stamp !== script.stamp || now.digest !== script.digest;
    }
    async function confirm(decision, expiresAt) {
      if (!active()) return cancel;
      if (Date.now() >= expiresAt) return deny('等待权限确认超时，已拒绝本次操作');
      if (!['once', 'task', 'task_commands', 'task_edits', 'task_dir', 'always', 'block'].includes(decision)) {
        return deny('用户已拒绝本次操作');
      }
      if (changed()) return deny(script ? '临时脚本已变更，请重新确认' : '文件指向已变更');
      if (currentRule() === 'deny') return deny('此项目已阻止该操作');
      if (decision === 'task_commands') {
        if (taskGrant !== 'commands') return deny('此操作不支持本次任务授权');
        allowWorkspaceCommands.value = true;
      }
      if (decision === 'task_edits') {
        if (taskGrant !== 'edits') return deny('此操作不支持本次任务授权');
        allowWorkspaceEdits.value = true;
      }
      if (decision === 'task_dir') {
        if (!taskDir) return deny('此操作不支持本次任务授权');
        const current = externalReadFolder(call, job);
        if (!current || !samePath(current, taskDir)) return deny('读取目录指向已变更，请重新确认。');
        if (ruleEffect(ruleList(), { kind: 'directory', value: taskDir }) === 'deny') return deny(blocked);
        allowedReadDirs.add(taskDir);
      }
      if (decision === 'task') {
        if (!identity) return deny('此操作只支持单次确认');
        allowed.add(identity);
      }
      if (decision === 'always' || decision === 'block') {
        if (!rule) return deny('此操作不支持保存项目授权');
        const blocked = decision === 'block';
        try {
          await withRuleWrite(root, () => {
            if (!active() || Date.now() >= expiresAt || changed() || currentRule() === 'deny') throw new Error();
            rememberRule(root, job.workspace, rule, blocked ? 'deny' : 'allow');
          });
        } catch { return deny('保存项目授权失败，已拒绝本次操作'); }
        if (blocked) return deny('用户已在此项目阻止该操作');
      }
      return allow;
    }
    return { action: 'ask', rule, reusable: Boolean(identity), confirm,
      ...(script && { taskScope: script.taskScope, scriptPath: script.scriptPath }),
      ...(taskGrant && { taskGrant }),
      ...(taskDir && { taskDir }) };
  };
}
