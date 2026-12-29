import { claudeCatalog, claudeChoices, claudeLaunch, claudeIssue } from './claude.mjs';
import { dshLaunch } from './dsh.mjs';
import { dshIssue } from './dsh-errors.mjs';
import { engineName } from './engines.mjs';
import { openCodeLaunch } from './opencode.mjs';

// Only errors authored by the bridge may be shown verbatim.
export class TaskError extends Error {}

// set() validates the ACP response. options() reflects the last successful
// change, including any replacement effort choices after a model switch.
export const executorAdapters = {
  opencode: {
    launch: openCodeLaunch,
    async configure(job, { set }) {
      const [model, effort] = (job.model || '').split('#');
      await set('mode', 'build');
      await set('model', model);
      await set('effort', effort);
    },
  },
  dsh: {
    launch: dshLaunch,
    async configure(job, { set }) {
      if (job.dshModel) {
        const slash = job.dshModel.indexOf('/');
        await set('model', JSON.stringify([job.dshModel.slice(0, slash), job.dshModel.slice(slash + 1)]));
      }
      await set('reasoning_effort', job.dshEffort);
    },
    issue(error, stderr) {
      const issue = dshIssue(error?.data?.error) || dshIssue(error?.data) || dshIssue(error) || dshIssue(stderr);
      if (issue) return engineName('dsh') + ' · ' + issue;
    },
  },
  claude: {
    launch: claudeLaunch,
    async configure(job, { set, options, catalogOnly }) {
      // session/new can report an alias. Confirm listed IDs before reading
      // effort choices. Custom IDs still use the native session/new option.
      if (job.claudeModel && claudeChoices(options(), 'model').some(o => o.value === job.claudeModel)) {
        await set('model', job.claudeModel);
      }
      if (catalogOnly) return claudeCatalog(options());
      if (job.claudeEffort && !claudeChoices(options(), 'effort').some(o => o.value === job.claudeEffort)) {
        throw new TaskError('Claude Code 当前模型未提供所选推理等级，请刷新模型列表后重新选择。未发送任务。');
      }
      await set('effort', job.claudeEffort);
      await set('mode', job.permissionMode === 'ask' ? 'default' : 'acceptEdits');
    },
    issue(error, stderr) {
      return claudeIssue([error?.message, error?.data?.message, stderr].join(' '));
    },
  },
};
