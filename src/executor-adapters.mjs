import { claudeCatalog, claudeChoices, claudeLaunch, claudeIssue } from './claude.mjs';
import { dshLaunch } from './dsh.mjs';
import { dshIssue } from './dsh-errors.mjs';
import { engineName } from './engines.mjs';
import { recommendEffort } from './effort-options.mjs';
import { openCodeLaunch } from './opencode.mjs';

// Only errors authored by the bridge may be shown verbatim.
export class TaskError extends Error {}

// Check the live session after the model change. Cached catalog choices can
// be stale. Never substitute another effort after the user has confirmed.
async function setEffort(engine, value, { set, options }) {
  if (!value) return;
  const id = engine === 'dsh' ? 'reasoning_effort' : 'effort';
  const option = options().find(item => item.id === id);
  if (!option || Array.isArray(option.options)) {
    const levels = (option?.options ?? []).flatMap(entry => entry.options ?? [entry]).map(entry => entry.value);
    if (!levels.includes(value)) {
      const suggested = recommendEffort(levels, value);
      const next = suggested ? '建议改用 ' + suggested + '。' : '请改用模型默认等级。';
      throw new TaskError(engineName(engine) + ' 当前模型未提供所选推理等级。' + next + '未发送任务。');
    }
  }
  await set(id, value);
}

// set() validates the ACP response. options() reflects the last successful
// change, including any replacement effort choices after a model switch.
export const executorAdapters = {
  opencode: {
    launch: openCodeLaunch,
    async configure(job, api) {
      const [model, effort] = (job.model || '').split('#');
      await api.set('mode', 'build');
      await api.set('model', model);
      await setEffort(job.engine, effort, api);
    },
  },
  dsh: {
    launch: dshLaunch,
    async configure(job, api) {
      if (job.dshModel) {
        const slash = job.dshModel.indexOf('/');
        await api.set('model', JSON.stringify([job.dshModel.slice(0, slash), job.dshModel.slice(slash + 1)]));
      }
      await setEffort(job.engine, job.dshEffort, api);
    },
    issue(error, stderr) {
      const issue = dshIssue(error?.data?.error) || dshIssue(error?.data) || dshIssue(error) || dshIssue(stderr);
      if (issue) return engineName('dsh') + ' · ' + issue;
    },
  },
  claude: {
    launch: claudeLaunch,
    async configure(job, api) {
      const { set, options, catalogOnly } = api;
      // session/new can report an alias. Confirm listed IDs before reading
      // effort choices. Custom IDs still use the native session/new option.
      if (job.claudeModel && claudeChoices(options(), 'model').some(o => o.value === job.claudeModel)) {
        await set('model', job.claudeModel);
      }
      if (catalogOnly) return claudeCatalog(options());
      await setEffort(job.engine, job.claudeEffort, api);
      await set('mode', job.permissionMode === 'ask' ? 'default' : 'acceptEdits');
    },
    issue(error, stderr) {
      return claudeIssue([error?.message, error?.data?.message, stderr].join(' '));
    },
  },
};
