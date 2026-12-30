import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { foregroundChoices, startConversationCards } from './conversation-cards.mjs';
import { registerEnvironmentTools } from './environment-tools.mjs';
import { executionChoices } from './execution-choice.mjs';
import { createExecutionFlow } from './execution-flow.mjs';
import { logMaintenance, retentionSchema } from './maintenance.mjs';
import { pendingPermission } from './permissions.mjs';
import { createRepairTools } from './repair-tools.mjs';
import { createServerSettings } from './server-settings.mjs';
import { appOnly, handle, respond, uri } from './server-tools.mjs';
import { ticketSchema } from './task-records.mjs';
import { registerSettingsTools } from './settings-tools.mjs';
import { createTaskManager, worker } from './task-manager.mjs';
import { registerExecutionTools, registerTaskManagementTools } from './task-tools.mjs';
import { updateController } from './updates.mjs';

const name = 'Agent Bridge';
const serverInfo = { name: 'opencode-executor', version: pkg.version };
const server = new McpServer(serverInfo);
let cards;
const dataRoot = process.env.PLUGIN_DATA ? path.resolve(process.env.PLUGIN_DATA) : path.join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'opencode-executor');
const jobsRoot = path.join(dataRoot, 'jobs');
const choices = executionChoices(dataRoot, jobsRoot);
const foreground = foregroundChoices(choices);
const launcher = fileURLToPath(new URL('../skills/opencode-execute/scripts/run-opencode.ps1', import.meta.url));
const card = new URL('./card.html', import.meta.url);
const panels = new Set();
const logs = logMaintenance(dataRoot, jobsRoot);
const repairTools = createRepairTools({ dataRoot });
repairTools.restore();

const { version } = serverInfo;
const settings = createServerSettings(dataRoot);
const { uiLanguage, conversations } = settings;
const getCards = () => cards;
const tasks = createTaskManager({ dataRoot, jobsRoot, version, conversations, getCards, uiLanguage, projects: settings.projects });
const flow = createExecutionFlow({ dataRoot, settings, tasks, choices, getCards });

function requirePanel(panel) {
  if (!panels.has(panel)) throw new Error('请从侧栏重新打开 Agent Bridge。');
}

registerAppResource(server, name, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
  contents: [{
    uri, mimeType: RESOURCE_MIME_TYPE, text: readFileSync(card, 'utf8'),
    _meta: { ui: { prefersBorder: true } },
  }],
}));

registerAppTool(server, 'opencode_open_panel', {
  title: name,
  description: 'Open Agent Bridge settings.',
  inputSchema: {
    conversationId: z.uuid().transform((id) => id.toLowerCase()).nullish()
      .describe('仅由 Antigravity 钩子注入当前会话编号，模型请留空。'),
    workspace: z.string().trim().min(1).optional(),
  },
  annotations: { readOnlyHint: true },
  _meta: {
    ui: { resourceUri: uri },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: name }, { type: 'global', title: name }] },
  },
}, handle(({ conversationId, workspace } = {}) => {
  const panel = randomUUID();
  panels.add(panel);
  return respond('Agent Bridge 已打开。', {
    _meta: {
      opencodePanel: panel,
      uiLanguage: uiLanguage(),
      ...(conversationId && { focusConversationId: conversationId }),
      ...(workspace && { focusWorkspace: workspace }),
    },
  });
}));

const update = updateController({
  pluginRoot: fileURLToPath(new URL('../', import.meta.url)), dataRoot,
  current: version, language: uiLanguage,
});
registerAppTool(server, 'opencode_update', {
  description: 'Check GitHub releases, select an update channel, or confirm installation of a specific version in the sidebar.',
  inputSchema: {
    panel: ticketSchema,
    action: z.enum(['status', 'auto', 'check', 'configure', 'install']),
    channel: z.enum(['stable', 'beta']).optional(),
    automatic: z.boolean().optional(),
    version: z.string().max(64).optional(),
  },
  annotations: { destructiveHint: true, openWorldHint: true },
  _meta: appOnly,
}, handle(async ({ panel, ...args }) => {
  requirePanel(panel);
  return respond('Agent Bridge', { structuredContent: await update(args) });
}));

const invalidateModels = registerSettingsTools(server, {
  version, jobsRoot, launcher, settings, tasks, requirePanel, choices, foreground, scopeFor: flow.scopeFor,
});
registerTaskManagementTools(server, { tasks, requirePanel });
registerEnvironmentTools(server, {
  dataRoot, version, settings, launcher, worker, repairTools, requirePanel, invalidateModels,
});

registerAppTool(server, 'opencode_log_policy', {
  description: 'View or set log retention in days for completed tasks. Saving checks for expired logs. Use 0 to keep logs indefinitely.',
  inputSchema: { panel: ticketSchema, days: retentionSchema.optional() },
  annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, days }) => {
  requirePanel(panel);
  return respond('日志自动清理', { structuredContent: await logs.configure(days) });
}));

registerExecutionTools(server, {
  dataRoot, jobsRoot, tasks, flow, choices, foreground, getCards, requirePanel, uiLanguage,
});

logs.schedule();
void tasks.recoverInterruptedJobs().catch((error) => console.error('无法检查旧任务记录。', error.message));
await server.connect(new StdioServerTransport());
if (process.platform === 'win32' && process.env.OPENCODE_CONVERSATION_CARDS === '1') {
  cards = startConversationCards({ appData: process.env.APPDATA, isPending(ticket) {
    return choices.started(ticket) ? Boolean(pendingPermission(path.join(jobsRoot, ticket)))
      : choices.read(ticket)?.status === 'awaiting_confirmation';
  } });
  process.stdin.once('end', cards.stop);
  server.server.onclose = cards.stop;
}
