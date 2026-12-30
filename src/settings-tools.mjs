import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { listClaudeModels } from './acp.mjs';
import { assertSafeCheckCommand } from './check-command.mjs';
import { listModels, modelCatalog, modelChoices } from './diagnostics.mjs';
import { listDshModels } from './dsh.mjs';
import { effortCorrection, effortOptions, effortPatch } from './effort-options.mjs';
import { executionSelection } from './execution-choice.mjs';
import { claudeEfforts, engineName } from './engines.mjs';
import { createRecentConversationJobs, historyPage } from './maintenance.mjs';
import { presetToConversationOverrides } from './presets.mjs';
import {
  localDirectory, sameWorkspace, uuidPattern, engineSchema, tokenCount, claudeModelSchema,
  presetDshModelSchema, presetClaudeModelSchema, modelSchema, overridesSchema,
  conversationOverridesSchema, sessionProposalSchema, switchSchema,
} from './server-settings.mjs';
import { appOnly, handle, respond, uri } from './server-tools.mjs';
import { ticketSchema } from './task-records.mjs';

export function registerSettingsTools(server, {
  version, jobsRoot, launcher, settings, tasks, requirePanel, choices, foreground, scopeFor,
}) {
  const {
    projects, conversations, presets, uiLanguage, permissionDefault, globalSettings,
    issueSessionToken, requireSessionToken, readSessionRecord, saveSettings,
  } = settings;
  const { recentStatus, loadJob } = tasks;
  const recentConversationJobs = createRecentConversationJobs(jobsRoot);

  registerAppTool(server, 'opencode_switch', {
    description: 'Set the engine, models, per-engine output token limits, Claude and Harness effort, Harness teams, or output folder. View the latest task status.',
    inputSchema: { panel: ticketSchema, ...switchSchema.shape },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ panel, ...changes }) => {
    requirePanel(panel);
    saveSettings(changes);
    const last = recentStatus();
    return respond('执行器设置', {
      structuredContent: { ...globalSettings(), permissionMode: permissionDefault(), language: uiLanguage(), pluginVersion: version, last },
    });
  }));

  function modelCatalogs() {
    return {
      opencode: modelCatalog(async (workspace) => modelChoices(await listModels(launcher, modelSchema, workspace))),
      dsh: modelCatalog((workspace) => listDshModels({ workspace })),
      claude: modelCatalog((workspace, claudeModel) => listClaudeModels({ workspace, claudeModel })),
    };
  }
  let catalogs = modelCatalogs();
  registerAppTool(server, 'opencode_list_models', {
    description: 'List local model names, providers and IDs for an engine. Defaults to OpenCode and its effort levels.',
    inputSchema: {
      panel: ticketSchema.optional(), sessionToken: ticketSchema.optional(),
      choice: z.object({ ticket: ticketSchema, token: ticketSchema, visible: z.boolean().optional() }).optional(),
      engine: z.enum(Object.keys(catalogs)).optional(), claudeModel: claudeModelSchema,
      workspace: z.string().trim().min(1).optional(), refresh: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ panel, sessionToken, choice, engine = 'opencode', claudeModel, workspace, refresh }) => {
    if (choice) {
      const record = choices.requirePending(choice.ticket, choice.token);
      workspace = workspace ? scopeFor(record, workspace, engine).task.workspace : record.task.workspace;
      if (choice.visible) foreground.visible(choice.ticket, choice.token);
    } else if (sessionToken) {
      const binding = requireSessionToken(sessionToken);
      if (workspace !== undefined && (!binding.workspace || !sameWorkspace(workspace, binding.workspace))) {
        throw new Error('会话配置授权不能用于其他工作区。');
      }
    } else {
      requirePanel(panel);
    }
    try {
      const catalog = await catalogs[engine](workspace && localDirectory(workspace), refresh, engine === 'claude' ? claudeModel : undefined);
      return respond(engineName(engine) + ' 模型列表', { structuredContent: catalog });
    } catch {
      if (engine === 'claude') throw new Error('无法读取 Claude Code 模型列表，请检查 CLI 和 ACP 适配器。');
      if (engine === 'dsh') throw new Error('无法读取模型列表。请确认本机 DeepSeek Harness CLI 和 ACP 配置可用，再重新加载列表。');
      throw new Error('无法读取模型列表。请确认本机 OpenCode CLI 和供应商配置可用，再重新加载列表。');
    }
  }));

  // Keep list_models read-only. Only a settings editor can commit a fallback.
  registerAppTool(server, 'opencode_sync_effort', {
    description: 'Save the highest supported effort if the current saved selection has become unavailable.',
    inputSchema: {
      panel: ticketSchema, workspace: z.string().trim().min(1).optional(),
      conversationId: z.uuid().transform(id => id.toLowerCase()).optional(),
      engine: engineSchema, model: z.string(), previous: z.string().min(1), next: z.string().min(1),
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ panel, workspace, conversationId, engine, model, previous, next }) => {
    requirePanel(panel);
    const directory = workspace && localDirectory(workspace);
    const result = saved => respond('推理等级', { structuredContent: { saved } });
    const read = () => conversationId ? conversations.get(conversationId, { workspace: directory })
      : directory ? projects.get(directory) : { effective: globalSettings() };
    function matches(state) {
      if (conversationId && state.workspace && (!directory || !sameWorkspace(directory, state.workspace))) return false;
      const current = executionSelection(state.effective);
      return current.engine === engine && current.model === model && current.effort === previous;
    }
    if (!matches(read())) return result(false);
    const catalog = await catalogs[engine](directory, false, engine === 'claude' ? model || undefined : undefined);
    const correction = effortCorrection(engine, model, previous, effortOptions(engine, catalog, model));
    if (correction?.next !== next) return result(false);
    // A manual change or a scope switch can race the async catalog query.
    requirePanel(panel);
    const state = read();
    if (!matches(state)) return result(false);
    const patch = switchSchema.parse(effortPatch(correction));
    if (conversationId) conversations.save(conversationId, patch, { workspace: directory });
    else if (directory) projects.save(directory, { ...state.overrides, ...patch });
    else saveSettings(patch);
    return result(true);
  }));

  registerAppTool(server, 'opencode_project', {
    description: 'View, save or reset project settings by working directory. Projects inherit global settings by default.',
    inputSchema: {
      panel: ticketSchema, action: z.enum(['list', 'read', 'save', 'reset']),
      workspace: z.string().trim().min(1).optional(), overrides: overridesSchema.optional(),
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ panel, action, workspace, overrides }) => {
    requirePanel(panel);
    if (action === 'list') {
      const recent = await historyPage(jobsRoot, 1, (_, workspace) => ({ workspace }));
      const paths = recent.items.map((item) => item.workspace).filter(Boolean);
      return respond('本机项目', { structuredContent: { projects: projects.list(paths) } });
    }
    if (!workspace) throw new Error('请填写项目工作目录。');
    const directory = localDirectory(workspace);
    if (action === 'save' && !overrides) throw new Error('请提供要保存的项目配置。');
    if (action === 'save' && overrides?.verifier?.command) assertSafeCheckCommand(overrides.verifier.command);
    const settings = action === 'read' ? projects.get(directory)
      : projects.save(directory, action === 'reset' ? null : overrides);
    return respond('项目设置', { structuredContent: settings });
  }));

  registerAppTool(server, 'opencode_conversation', {
    description: 'View, save or reset settings for one Antigravity conversation. Conversation overrides inherit from project and global defaults.',
    inputSchema: {
      panel: ticketSchema.optional(), sessionToken: ticketSchema.optional(),
      action: z.enum(['list', 'read', 'save', 'reset', 'prune_archived']),
      conversationId: z.uuid().transform((id) => id.toLowerCase()).optional(),
      workspace: z.string().trim().min(1).optional(),
      overrides: conversationOverridesSchema.optional(),
      alias: z.string().nullable().optional(),
      pruneHidden: z.boolean().optional(),
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(async ({ panel, sessionToken, action, conversationId, workspace, overrides, alias, pruneHidden }) => {
    if (sessionToken) {
      const token = requireSessionToken(sessionToken);
      if (action === 'list' || action === 'prune_archived') throw new Error('该操作需要在侧栏中执行。');
      if (!conversationId) throw new Error('请提供会话编号。');
      if (conversationId !== token.conversationId) throw new Error('会话配置授权不能用于其他会话。');
      if (workspace !== undefined && (!token.workspace || !sameWorkspace(workspace, token.workspace))) {
        throw new Error('会话配置授权不能用于其他工作区。');
      }
    } else {
      requirePanel(panel);
    }
    if (action === 'list') {
      return respond('本机会话', { structuredContent: { conversations: conversations.list(await recentConversationJobs()) } });
    }
    if (action === 'prune_archived') {
      const removed = conversations.pruneArchived();
      return respond('清理已归档会话残留', {
        structuredContent: { removed: removed.length, conversationIds: removed,
          conversations: conversations.list(await recentConversationJobs()) },
      });
    }
    if (!conversationId) throw new Error('请提供会话编号。');
    if (action === 'save' && !overrides && alias === undefined && !pruneHidden) {
      throw new Error('请提供要保存的会话配置。');
    }
    const session = readSessionRecord(conversationId);
    const targetWorkspace = workspace || session?.workspace;
    const meta = {};
    if (targetWorkspace) meta.workspace = targetWorkspace;
    if (session?.title) meta.title = session.title;
    if (Number.isFinite(session?.firstSeenAt)) meta.firstSeenAt = session.firstSeenAt;
    if (alias !== undefined) meta.alias = alias;
    if (pruneHidden) meta.pruneHidden = true;
    const settings = action === 'read' ? conversations.get(conversationId, { workspace })
      : conversations.save(conversationId, action === 'reset' ? null : overrides, meta);
    return respond('会话设置', { structuredContent: settings });
  }));

  registerAppTool(server, 'opencode_preset', {
    title: '命名预设',
    description: 'List, create, update, rename or remove named conversation configuration presets. Sidebar panels can manage presets; session tokens can only list them.',
    inputSchema: {
      panel: ticketSchema.optional(),
      sessionToken: ticketSchema.optional(),
      action: z.enum(['list', 'create', 'update', 'remove']),
      id: z.uuid().transform((id) => id.toLowerCase()).optional(),
      name: z.string().trim().min(1).max(40).optional(),
      engine: engineSchema.optional(),
      model: modelSchema.optional(),
      dshModel: presetDshModelSchema.optional(),
      dshEffort: conversationOverridesSchema.shape.dshEffort,
      dshTeam: z.boolean().nullable().optional(),
      claudeModel: presetClaudeModelSchema.optional(),
      claudeEffort: z.enum(['default', ...claudeEfforts]).nullable().optional(),
      maxOutputTokens: tokenCount.nullable().optional(),
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ panel, sessionToken, action, id, ...values }) => {
    if (sessionToken) {
      requireSessionToken(sessionToken);
      if (action !== 'list') throw new Error('会话配置授权只能读取预设列表。');
    } else {
      requirePanel(panel);
    }
    if (action === 'list') {
      return respond('命名预设', { structuredContent: { presets: presets.list() } });
    }
    if (action === 'create') {
      const created = presets.create(values);
      return respond('已保存预设', { structuredContent: { preset: created, presets: presets.list() } });
    }
    if (!id) throw new Error('请提供预设编号。');
    if (action === 'update') {
      const patch = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
      const updated = presets.update(id, patch);
      return respond('已更新预设', { structuredContent: { preset: updated, presets: presets.list() } });
    }
    if (!presets.remove(id)) throw new Error('找不到指定预设。');
    return respond('已删除预设', { structuredContent: { removed: true, presets: presets.list() } });
  }));

  registerAppTool(server, 'opencode_session_config', {
    title: '会话配置',
    description: 'Open /bridge-session for the current conversation. For a requested change ALWAYS pass proposedOverrides (e.g. {engine:"claude",claudeModel:"opus"}, {engine:"dsh"}, {paused:true}, {reset:true}) or proposedPresetName. Omit proposals only to view current settings. Read-only until the user confirms in the card.',
    inputSchema: {
      conversationId: z.uuid().transform((id) => id.toLowerCase()).optional()
        .describe('由 Antigravity 钩子自动注入的当前会话编号，不需要模型填写。'),
      workspace: z.string().trim().min(1).optional().describe('由钩子注入的当前工作区，可选。'),
      proposedOverrides: sessionProposalSchema.optional().describe('口头提出、待用户确认的会话配置建议。工具不会直接写盘。'),
      proposedPresetId: z.uuid().transform((id) => id.toLowerCase()).optional()
        .describe('口头套用的命名预设编号。只展开为待确认建议，不会直接写盘。'),
      proposedPresetName: z.string().trim().min(1).max(40).optional()
        .describe('口头套用的命名预设名称。只展开为待确认建议，不会直接写盘。'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['model'] } },
  }, handle(({ conversationId, workspace, proposedOverrides, proposedPresetId, proposedPresetName }) => {
    if (!conversationId) throw new Error('缺少会话编号，请由 Antigravity 钩子注入后再试。');
    const conversation = conversations.get(conversationId, { workspace });
    const sessionToken = issueSessionToken(conversationId, conversation.workspace);
    const language = uiLanguage();
    let proposedPreset = null;
    if (proposedPresetId) {
      proposedPreset = presets.get(proposedPresetId) ?? null;
    } else if (proposedPresetName) {
      proposedPreset = presets.findByName(proposedPresetName) ?? null;
    }
    if ((proposedPresetId || proposedPresetName) && !proposedPreset) {
      throw new Error('找不到指定的会话预设。');
    }
    const expanded = proposedPreset ? presetToConversationOverrides(proposedPreset) : null;
    const explicit = proposedOverrides && typeof proposedOverrides === 'object' ? proposedOverrides : null;
    const merged = expanded || explicit ? { ...(expanded ?? {}), ...(explicit ?? {}) } : null;
    return respond('会话配置', {
      structuredContent: {
        sessionToken,
        conversation,
        proposedOverrides: merged,
        proposedPreset,
        presets: presets.list(),
        language,
        pluginVersion: version,
      },
      _meta: { opencodeSessionConfig: { sessionToken, conversationId }, uiLanguage: language },
    });
  }));

  registerAppTool(server, 'opencode_job_session_config', {
    description: 'Open the inline conversation settings card for the conversation that owns a task.',
    inputSchema: { ticket: ticketSchema },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly,
  }, handle(({ ticket }) => {
    const job = loadJob(ticket);
    const conversationId = typeof job.conversationId === 'string' && uuidPattern.test(job.conversationId)
      ? job.conversationId.toLowerCase() : '';
    if (!conversationId) throw new Error('该任务没有关联会话，无法调整会话配置。');
    const conversation = conversations.get(conversationId, { workspace: job.workspace });
    const sessionToken = issueSessionToken(conversationId, conversation.workspace || job.workspace || '');
    const language = uiLanguage();
    return respond('会话配置', {
      structuredContent: {
        sessionToken,
        conversation,
        presets: presets.list(),
        language,
        pluginVersion: version,
      },
    });
  }));

  return function invalidateModels() { catalogs = modelCatalogs(); };
}
