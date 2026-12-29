import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import pkg from '../package.json' with { type: 'json' };
import { createSettingsView } from './global-settings-view.mjs';
import { t, locale, setLanguage } from './i18n.mjs';
import { templateLabels } from './interface-text.mjs';
import { notice } from './notice-view.mjs';
import { createRunView } from './run-view.mjs';
import { sessionConfigView } from './session-card.mjs';
import { createStatusView } from './status-view.mjs';

const translateTemplate = templateLabels();
const languageChoice = document.getElementById('ui-language');
const app = new App({ name: 'Agent Bridge', version: pkg.version });
const controls = document.getElementById('panel-controls');
let hostContext = {};
let toolFinished = false;

const chat = {
  supported: () => Boolean(app.getHostCapabilities?.()?.message?.text && typeof app.sendMessage === 'function'),
  send: (text) => app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }, { timeout: 15_000 }),
};

async function request(name, args, options) {
  const result = await app.callServerTool({ name, arguments: args }, options);
  if (result.isError || !result.structuredContent) {
    throw new Error(notice(result.content?.find((item) => item.type === 'text')?.text) ?? t('无法读取执行状态。', 'Could not read task status.'));
  }
  return result.structuredContent;
}

const status = createStatusView(chat);
const settings = createSettingsView({
  request, chat, status, applyLanguage, version: pkg.version,
  openLink: (url) => app.openLink({ url }),
});
const run = createRunView({
  request, chat, status, applyLanguage,
  currentConversation: () => hostContext.conversationId || app.getHostContext?.()?.conversationId,
});
const sessionCard = sessionConfigView({
  request,
  onViewChange(visible) {
    const statusView = document.getElementById('status-view');
    if (!statusView) return;
    if (visible) controls.hidden = true;
    statusView.hidden = visible;
  },
});

function applyLanguage(language) {
  languageChoice.value = language === 'en' ? 'en' : 'zh-CN';
  if (locale() === languageChoice.value) return;
  setLanguage(languageChoice.value);
  translateTemplate();
  sessionCard.relocalize();
  run.relocalize();
  settings.relocalize();
}

function applyHostStyle(context) {
  if (context && typeof context === 'object') {
    hostContext = { ...hostContext, ...context };
    if (context.theme) applyDocumentTheme(context.theme);
    if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  }
}

app.ontoolinput = ({ arguments: input } = {}) => {
  if (!toolFinished) run.preview(input);
};

app.ontoolcancelled = () => {
  if (toolFinished) return;
  toolFinished = true;
  run.cancel();
};

app.ontoolresult = result => {
  toolFinished = true;
  const { _meta: meta, structuredContent: content } = result;
  const config = meta?.opencodeSessionConfig ??
    (content?.sessionToken && content.conversation?.conversationId ? content : null);
  const panel = config ? undefined : meta?.opencodePanel;
  const receipt = ['accepted', 'skipped', 'awaiting_confirmation', 'cancelled'].includes(content?.status)
    ? content : meta?.opencodeRun;

  sessionCard.reset();
  const sameRun = run.reset(!config && !panel ? receipt?.ticket : undefined);
  settings.reset(panel);
  const language = (config && content?.language) || meta?.uiLanguage;
  if (language) applyLanguage(language);
  controls.hidden = !panel;
  document.body.dataset.view = config ? 'session-config' : panel ? 'panel' : 'conversation';

  if (config) {
    sessionCard.open({
      ...content,
      ...(config.sessionToken && !content?.sessionToken ? { sessionToken: config.sessionToken } : {}),
    });
  } else if (panel) {
    settings.open(meta, app.getHostContext?.() ?? hostContext);
  } else {
    run.open(result, receipt, sameRun);
  }
};

app.onteardown = async () => {
  run.reset();
  settings.reset();
  sessionCard.reset();
  status.clearReview();
  return {};
};

app.onhostcontextchanged = context => {
  applyHostStyle(context);
  run.contextChanged(context);
  settings.contextChanged(context);
};

app.connect()
  .then(() => {
    const context = app.getHostContext?.();
    if (context) applyHostStyle(context);
  })
  .catch((error) => status.showError(error.message || String(error)));
