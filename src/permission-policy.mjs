import { realpathSync } from 'node:fs';
import path from 'node:path';
import { inScope, samePath } from './working-paths.mjs';
import { readKey, scratchRead, taskFiles } from './file-permissions.mjs';
import { commandPolicy } from './command-permissions.mjs';
import { listRules, rememberRule, ruleEffect, withRuleWrite } from './permission-rules.mjs';
import { writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';

const deny = reason => ({ action: 'deny', reason });
const allow = { action: 'allow' };
const cancel = { action: 'cancel' };

// One instance per job. Never pass persistent options to an executor: a
// matching task or project rule still grants only the current ACP operation.
export function permissionPolicy(job) {
  const allowed = new Set();
  const files = taskFiles(job);
  return async function evaluate(call, info, active) {
    if (job.permissionMode === 'strict') return deny('严格模式已拒绝额外授权');
    const guardTool = call.editor ? 'str_replace_editor' : info.command ? 'shell' : call.kind;
    if (job.noTestCode && writesTestCode(guardTool, call.input, job.scratch)) {
      return deny('已拦截禁止的测试代码操作');
    }
    const read = readKey(call, job);
    const key = read === scratchRead ? undefined : read;
    const smart = job.permissionMode === 'smart';
    const command = await commandPolicy(call, job, info.command);
    if (!active()) return cancel;
    const target = key ? { kind: 'read', value: key } : command?.kind && command;
    const root = path.basename(path.dirname(job.directory)) === 'jobs'
      ? path.dirname(path.dirname(job.directory)) : job.directory;
    function currentRule() {
      if (!samePath(realpathSync.native(job.workspace), job.workspace)) throw new Error('工作目录指向已变更。');
      return target && ruleEffect(listRules(root, job.workspace), target);
    }
    const effect = currentRule();
    if (effect === 'deny') return deny('此项目已阻止该操作，可在授权管理中撤销');
    if (smart && (command?.automatic || effect === 'allow' || read === scratchRead ||
        (key && inScope(job, key)) || files.canWrite(call))) return allow;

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
      if (!['once', 'task', 'always', 'block'].includes(decision)) return deny('用户已拒绝本次操作');
      if (changed()) return deny(script ? '临时脚本已变更，请重新确认' : '文件指向已变更');
      if (currentRule() === 'deny') return deny('此项目已阻止该操作');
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
      ...(script && { taskScope: script.taskScope, scriptPath: script.scriptPath }) };
  };
}
