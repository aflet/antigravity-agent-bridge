import { labels } from './activity-view.mjs';
import { projectEditor } from './project-view.mjs';
import { conversationEditor } from './conversation-view.mjs';
import { permissionRules } from './permission-view.mjs';
import { taskCenter } from './tasks-view.mjs';
import { describeHarness } from './dsh-view.mjs';
import { t } from './i18n.mjs';
import { diagnosticsView } from './diagnostics-view.mjs';
import { historyView } from './history-view.mjs';
import { node, badge, date, showSettingsFeedback as feedback } from './panel-elements.mjs';

export function createPanelTools({ request, onSection, describeModel, openLink, chat, refreshModels, refreshGlobal }) {
  const byId = (id) => document.getElementById(id);
  const sections = ['settings', 'tasks', 'history', 'diagnostics'];
  // Reuse the names already loaded by settings, without querying every job's workspace.
  const projectNames = new Map();
  function rememberNames(workspace, names) {
    const key = workspace.toLowerCase();
    projectNames.delete(key);
    if (projectNames.size >= 16) projectNames.delete(projectNames.keys().next().value);
    projectNames.set(key, names);
  }
  const conversations = conversationEditor(request, feedback, rememberNames, {
    onGlobalSynced: () => refreshGlobal?.(),
  });
  const projects = projectEditor(request, feedback, rememberNames, () => { void conversations.syncActive(); });
  const permissions = permissionRules({ request, feedback, node, badge, date });
  const jobModel = (item) => item.engine === 'dsh' ? describeHarness(item)
    : item.engine === 'claude' ? [item.claudeModel || t('跟随 Claude Code 默认', 'Claude Code default'),
      item.claudeEffort && t('推理 ', 'Effort ') + item.claudeEffort].filter(Boolean).join(' · ')
    : describeModel(item.model, projectNames.get(item.workspace?.toLowerCase()));
  const tasks = taskCenter(request, labels, feedback, jobModel);
  const history = historyView({ request, jobModel, navigateConversation });
  const retention = byId('retention-days');
  const retentionNote = byId('retention-feedback');
  const diagnostics = diagnosticsView({ request, openLink, chat, feedback, navigate, navigateConversation, node, badge, date });
  let panel;
  let generation = 0;
  let section;
  let savedDays;
  let savedPolicy;

  function showPolicy(last) {
    let message = savedDays ? t('每天自动检查一次', 'Checks daily') : t('自动清理已关闭', 'Automatic cleanup is off');
    if (savedDays && last?.days === savedDays) {
      message = t('上次检查 ', 'Last check ') + date(last.checkedAt) + t(' · 已清理 ', ' · Removed ') + last.removed + t(' 份', ' logs');
      if (last.errors) message += t('有 ', ' · Skipped ') + last.errors + t(' 份记录无法处理，已跳过。', ' unreadable records.');
    }
    feedback(retentionNote, message);
  }

  async function loadPolicy(days) {
    const current = generation;
    retention.disabled = true;
    feedback(retentionNote, days === undefined ? t('正在读取设置…', 'Loading settings…') : t('正在保存并检查日志…', 'Saving and checking logs…'));
    try {
      const policy = await request('opencode_log_policy', { panel, ...(days !== undefined && { days }) });
      if (current !== generation) return;
      savedDays = policy.days;
      retention.value = String(savedDays);
      const last = policy.last;
      savedPolicy = policy;
      showPolicy(last);
    } catch (error) {
      if (current !== generation) return;
      if (savedDays !== undefined) retention.value = String(savedDays);
      feedback(retentionNote, t('日志设置暂不可用。', 'Log settings unavailable. ') + error.message, 'error');
    } finally {
      if (current === generation) retention.disabled = false;
    }
  }

  async function navigate(target, workspace) {
    const current = generation;
    const active = () => current === generation && section === 'settings';
    await select('settings');
    if (!active()) return;
    if (workspace) return projects.navigate(workspace, target, active);
    projects.showGlobal();
    if (target === 'models') await refreshModels();
    if (!active() || byId('global-settings').hidden) return;
    if (target === 'output') byId('output-options').open = true;
    const modelId = !byId('execution-claude').hidden ? 'execution-claude-model'
      : byId('execution-opencode').hidden ? 'execution-dsh-model' : 'execution-model';
    const field = byId(target === 'models' ? modelId : 'output-directory');
    (field.disabled ? byId('execution-engine') : field).focus();
  }

  async function navigateConversation(conversationId, workspace) {
    const current = generation;
    select('settings');
    if (current !== generation || section !== 'settings') return;
    await conversations.openConversation(conversationId, workspace);
  }

  function select(value, reset = false) {
    if (!reset && section === value) return;
    const leavingTasks = section === 'tasks';
    if (reset || section === 'diagnostics') diagnostics.close(reset);
    if (reset || section === 'history') history.close(reset);
    section = value;
    for (const key of sections) {
      byId('nav-' + key).setAttribute('aria-pressed', String(key === section));
      byId(key + '-view').hidden = key !== section;
    }
    byId('status-view').hidden = section !== 'settings';
    const ready = !reset && onSection(section);
    if (section === 'tasks' || leavingTasks) tasks(section === 'tasks' ? panel : undefined);
    if (section === 'history') void history.open(panel);
    if (section === 'diagnostics') void diagnostics.open(panel);
    return ready;
  }

  for (const key of sections) byId('nav-' + key).addEventListener('click', () => select(key));
  retention.addEventListener('change', () => loadPolicy(Number(retention.value)));

  function reset(id) {
    projectNames.clear();
    ++generation;
    panel = id;
    projects.reset(panel);
    conversations.reset(panel);
    permissions.reset(panel);
    select('settings', true);
    savedDays = savedPolicy = undefined;
    if (panel) void loadPolicy();
  }
  function relocalize() {
    projects.relocalize();
    conversations.relocalize();
    permissions.relocalize();
    tasks.relocalize();
    history.relocalize();
    if (savedPolicy) showPolicy(savedPolicy.last);
    diagnostics.relocalize();
  }
  function syncGlobal(...selection) {
    projects.syncGlobal(...selection);
  }
  function syncConversation() {
    void conversations.syncActive();
  }
  return { reset, relocalize, syncConversation, syncGlobal, bindConversation: conversations.bindConversation };
}
