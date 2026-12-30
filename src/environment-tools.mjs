import path from 'node:path';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { selfCheck } from './diagnostics.mjs';
import { englishReport, englishRepairMessage } from './diagnostics-en.mjs';
import { engineOptions } from './engines.mjs';
import { repairController } from './repair-controller.mjs';
import { defaultOutputDirectory, localDirectory, uuidPattern, modelSchema } from './server-settings.mjs';
import { appOnly, handle, respond } from './server-tools.mjs';
import { ticketSchema } from './task-records.mjs';

export function registerEnvironmentTools(server, {
  dataRoot, version, settings, launcher, worker, repairTools, requirePanel, invalidateModels,
}) {
  const {
    uiLanguage, projects, conversations, selectedEngine, selectedHarness, selectedClaude,
    autoExecute, selectedModel, selectedLimits, configuredOutputDirectory,
  } = settings;

  // Resolve exactly the same project as the worker. An invalid directory must never
  // silently change a project inspection into a global installation proposal.
  function environmentScope(workspace, conversationId) {
    // An adjacent Antigravity window may have completed a repair since startup.
    repairTools.restore();
    let engine;
    let project = workspace ? { workspace } : undefined;
    const conversationKey = typeof conversationId === 'string' && uuidPattern.test(conversationId)
      ? conversationId.toLowerCase() : '';
    let conversation = null;
    if (conversationKey) {
      try { conversation = conversations.get(conversationKey, { workspace }); } catch { conversation = null; }
      if (!project && conversation?.workspace) project = { workspace: conversation.workspace };
    }
    const conversationMeta = (state, resolved) => ({
      conversationId: conversationKey,
      title: state?.alias || state?.title || conversation?.alias || conversation?.title || '',
      workspace: state?.workspace || resolved || conversation?.workspace || '',
    });
    if (project?.workspace) {
      try {
        project.workspace = localDirectory(project.workspace);
      } catch (error) {
        const message = ['EPERM', 'EACCES'].includes(error.code) ? '无法访问项目目录。'
          : error.code === 'ENOENT' ? '项目目录不存在。' : '工作路径应为本机文件夹的绝对路径。';
        return { project, ...(conversationKey && { conversation: conversationMeta(conversation, workspace) }),
          issue: { id: 'workspace', title: '项目工作目录', status: 'error', message,
            guide: '请核对路径是否已移动、磁盘是否在线，并选择当前用户可以读写的文件夹。', navigate: 'workspace' } };
      }
    }
    let source = 'engine.json';
    let meta = conversationKey ? conversationMeta(conversation, project?.workspace) : undefined;
    try {
      engine = selectedEngine();
      source = 'harness.json';
      const harness = selectedHarness();
      source = 'claude.json';
      selectedClaude();
      source = 'preferences.json';
      autoExecute();
      source = 'model.json';
      const model = selectedModel();
      source = 'output-tokens.json';
      selectedLimits();
      source = 'output-directory.json';
      configuredOutputDirectory();
      if (conversationKey) {
        const state = conversations.get(conversationKey, { workspace: project?.workspace || workspace });
        if (!project && state.workspace) {
          try {
            project = { workspace: localDirectory(state.workspace) };
          } catch (error) {
            const message = ['EPERM', 'EACCES'].includes(error.code) ? '无法访问项目目录。'
              : error.code === 'ENOENT' ? '项目目录不存在。' : '工作路径应为本机文件夹的绝对路径。';
            return { engine, project: { workspace: state.workspace }, conversation: conversationMeta(state, state.workspace),
              issue: { id: 'workspace', title: '项目工作目录', status: 'error', message,
                guide: '请核对路径是否已移动、磁盘是否在线，并选择当前用户可以读写的文件夹。', navigate: 'workspace' } };
          }
        }
        const config = state.effective;
        const selected = config.engine || engine;
        const options = engineOptions(selected, config);
        meta = conversationMeta(state, project?.workspace);
        if (!project) {
          return { engine: selected, model: config.model ?? '', harness: { ...config, ...options }, conversation: meta };
        }
        project = { ...project, engine: selected, model: config.model ?? '', ...options,
          outputDirectory: path.resolve(project.workspace, config.outputDirectory || defaultOutputDirectory) };
        return { engine: project.engine, project, harness: project, model: project.model, conversation: meta };
      }
      if (!project) return { engine, harness, model };
      source = 'projects 下该项目的配置';
      const config = projects.get(project.workspace).effective;
      project = { ...project, engine: config.engine, model: config.model, ...engineOptions(config.engine, config),
        outputDirectory: path.resolve(project.workspace, config.outputDirectory || defaultOutputDirectory) };
      return { engine: project.engine, project, harness: project, model: project.model };
    } catch {
      return { engine, project, ...(meta && { conversation: meta }), issue: { id: 'settings', title: '插件配置', status: 'error',
        message: '无法读取 ' + source + '，原配置已保留。',
        guide: '请先备份 ' + dataRoot + '，检查相应文件是否可读、JSON 格式是否完整，或从备份恢复该文件。无需删除任务记录。' } };
    }
  }

  const environment = repairController({
    tools: repairTools,
    context: (workspace, conversationId) => ({ ...environmentScope(workspace, conversationId), language: uiLanguage() }),
    async inspect({ engine, project, harness, model, issue, conversation }) {
      const pluginVersion = version;
      const extra = conversation ? { conversation } : {};
      if (issue) return { engine, project, checks: [issue], checkedAt: Date.now(), pluginVersion, ...extra };
      const report = await selfCheck({ launcher, worker, dataRoot, modelSchema, selectedModel: () => model,
        project, harness, engine, pluginVersion });
      return { ...report, ...extra };
    },
    invalidate: invalidateModels,
  });

  const checkConversationSchema = z.uuid().transform((id) => id.toLowerCase()).optional();
  const checkScope = { panel: ticketSchema, workspace: z.string().trim().min(1).optional(), conversationId: checkConversationSchema };
  registerAppTool(server, 'opencode_self_check', {
    description: 'Check the engine, local environment and project folders without submitting a model task.',
    inputSchema: { ...checkScope, checkUpdates: z.boolean().optional() },
    annotations: { destructiveHint: false, openWorldHint: true },
    _meta: appOnly,
  }, handle(async ({ panel, workspace, conversationId, checkUpdates }) => {
    requirePanel(panel);
    const report = await environment.check(panel, workspace, conversationId, checkUpdates);
    return respond('环境自检', { structuredContent: uiLanguage() === 'en' ? englishReport(report) : report });
  }));

  registerAppTool(server, 'opencode_repair', {
    description: 'Apply one local repair confirmed in the sidebar and recheck the environment once.',
    inputSchema: { ...checkScope, token: ticketSchema, confirm: z.literal(true) },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: appOnly,
  }, handle(async (args) => {
    requirePanel(args.panel);
    const result = await environment.repair(args).catch((error) => {
      if (uiLanguage() === 'en') throw new Error(englishRepairMessage(error.message));
      throw error;
    });
    if (uiLanguage() === 'en') {
      result.message = englishRepairMessage(result.message);
      if (result.report) result.report = englishReport(result.report);
    }
    return respond(result.message, { structuredContent: result });
  }));

  registerAppTool(server, 'opencode_repair_status', {
    description: 'Read the current stage of one sidebar-confirmed local repair.',
    inputSchema: { panel: ticketSchema, token: ticketSchema },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ panel, token }) => {
    requirePanel(panel);
    return { content: [], structuredContent: environment.status({ panel, token }) };
  }));

  registerAppTool(server, 'opencode_prepare_ai_repair', {
    description: 'Prepare a redacted repair request for the issue confirmed in this panel.',
    inputSchema: { ...checkScope, token: ticketSchema, confirm: z.literal(true) },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: appOnly,
  }, handle((args) => {
    requirePanel(args.panel);
    return respond('AI 修复', { structuredContent: environment.prepare(args) });
  }));

  server.registerTool('opencode_environment_repair', {
    description: 'Apply the confirmed repair once and recheck it. Only use the user-approved request ID. Never invent an ID.',
    inputSchema: z.object({ requestId: ticketSchema }).strict(),
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { ui: { visibility: ['model'] } },
  }, handle(async ({ requestId }) => {
    try {
      return respond(await environment.modelRepair(requestId));
    } catch {
      return respond(uiLanguage() === 'en' ? 'Repair unavailable. Run a new check in Agent Bridge. Do not retry.'
        : '修复授权无效或当前无法修复。请从面板重新自检，不要重试。', { isError: true });
    }
  }));
}
