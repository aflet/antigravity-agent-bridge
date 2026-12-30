import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { checkEnvSchema } from './check-command.mjs';
import { conversationStore } from './conversations.mjs';
import { isDshModel } from './dsh-models.mjs';
import { claudeEfforts, defaultOutputTokens, dshEfforts, engineIds, harnessOptions, isClaudeModel, outputTokenKeys, teamSetting } from './engines.mjs';
import { readJson, writeJson } from './jobs.mjs';
import { presetStore } from './presets.mjs';
import { projectStore } from './projects.mjs';

export const defaultOutputDirectory = 'opencode-output';
export const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const sessionTokenTtl = 30 * 60 * 1000;

export const permissionSchema = z.enum(['strict', 'smart', 'ask']);
export const taskPermissionSchema = z.enum(['strict', 'smart', 'workspace', 'ask']);
export const engineSchema = z.enum(engineIds);
export const tokenCount = z.int().positive();
const tokenFields = schema => Object.fromEntries(outputTokenKeys.map(key => [key, schema]));
const tokenSettings = z.object(tokenFields(tokenCount.default(defaultOutputTokens)));
export const claudeModelSchema = z.string().refine(isClaudeModel, 'Claude Code 模型标识无效。').nullable().optional();
export const presetDshModelSchema = z.string().refine((value) => value === '' || isDshModel(value), '无效的 Harness 模型标识。');
export const presetClaudeModelSchema = z.string().refine((value) => value === '' || isClaudeModel(value), 'Claude Code 模型标识无效。');
export const claudeSchema = z.object({ claudeModel: claudeModelSchema, claudeEffort: z.enum(['default', ...claudeEfforts]).nullable().optional() });
export const harnessSchema = z.object({
  dshModel: presetDshModelSchema.nullable().optional(),
  dshEffort: z.enum(dshEfforts).nullable().optional(),
  dshTeam: z.boolean().nullable().optional(),
});
export const storedTeam = z.preprocess(teamSetting, harnessSchema.shape.dshTeam);
const storedHarness = harnessSchema.extend({ dshTeam: storedTeam });
const modelId = /^[\p{L}\p{M}\p{N}._+@:-]+\/[\p{L}\p{M}\p{N}._+@:/-]+(?:#[\p{L}\p{M}\p{N}._+@:-]+)?$/u;
export const modelSchema = z.string().max(512).refine((value) => value === '' || (value === value.trim() && modelId.test(value)), '无效的 OpenCode 模型标识。');
const outputDirectorySchema = z.string().trim().max(1024).refine((value) => {
  const withoutDrive = value.replace(/^[a-z]:[\\/]/i, '');
  return !/[\u0000-\u001f<>:"|?*]/.test(withoutDrive);
}, '请输入有效的文件夹路径。');
const verifierDirectorySchema = z.string().trim().min(1).max(1024)
  .refine((value) => !/[\0\r\n]/.test(value), '请输入有效的检查工作目录。');
export const verifierSchema = z.object({
  command: z.string().trim().min(1).max(2048).refine((value) => !/[\0\r\n]/.test(value), '请输入一行 PowerShell 检查命令。'),
  timeoutSeconds: z.number().int().min(1).max(300),
  directory: verifierDirectorySchema.optional(),
  env: checkEnvSchema.optional(),
}).strict();

export const switchSchema = z.object({
  language: z.enum(['zh-CN', 'en']).optional(),
  permissionMode: permissionSchema.optional(),
  enabled: z.boolean().optional(),
  engine: engineSchema.optional(),
  ...harnessSchema.shape,
  ...claudeSchema.shape,
  ...tokenFields(tokenCount.optional()),
  model: modelSchema.optional(),
  outputDirectory: outputDirectorySchema.optional(),
});

export const overridesSchema = z.object({
  paused: z.boolean(), model: modelSchema.nullable(), outputDirectory: outputDirectorySchema.nullable(),
  engine: engineSchema.nullable().optional(),
  ...tokenFields(tokenCount.nullable().optional()),
  ...claudeSchema.shape,
  ...harnessSchema.shape,
  verifier: verifierSchema.nullable().optional(),
});

// Conversations additionally accept an explicit reset to the engine defaults.
export const conversationOverridesSchema = z.object({
  engine: engineSchema.nullable().optional(),
  model: modelSchema.nullable().optional(),
  dshModel: harnessSchema.shape.dshModel,
  dshEffort: z.enum(['default', ...dshEfforts]).nullable().optional(),
  dshTeam: harnessSchema.shape.dshTeam,
  claudeModel: presetClaudeModelSchema.nullable().optional(),
  claudeEffort: claudeSchema.shape.claudeEffort,
  paused: z.boolean().nullable().optional(),
  outputDirectory: outputDirectorySchema.nullable().optional(),
  ...tokenFields(tokenCount.nullable().optional()),
});
export const sessionProposalSchema = conversationOverridesSchema.extend({
  reset: z.boolean().optional(),
  alias: z.string().nullable().optional(),
});

export function localDirectory(workspace) {
  if (!path.isAbsolute(workspace)) throw new Error('请填写本机项目的绝对路径。');
  const absolute = realpathSync.native(workspace);
  if (!statSync(absolute).isDirectory()) throw new Error('当前工作路径不是项目目录。');
  return absolute;
}

export function sameWorkspace(a, b) {
  if (!a || !b) return false;
  const normalize = (value) => {
    try { return realpathSync(value).toLowerCase(); } catch { return path.resolve(value).toLowerCase(); }
  };
  return normalize(a) === normalize(b);
}

// Read preferences on demand so updates from other windows are visible immediately.
export function createServerSettings(dataRoot) {
  const preferencesFile = path.join(dataRoot, 'preferences.json');
  const permissionFile = path.join(dataRoot, 'permissions.json');
  const languageFile = path.join(dataRoot, 'language.json');
  const engineFile = path.join(dataRoot, 'engine.json');
  const harnessFile = path.join(dataRoot, 'harness.json');
  const claudeFile = path.join(dataRoot, 'claude.json');
  const modelFile = path.join(dataRoot, 'model.json');
  const tokenFile = path.join(dataRoot, 'output-tokens.json');
  const outputDirectoryFile = path.join(dataRoot, 'output-directory.json');

  function permissionDefault() {
    return existsSync(permissionFile) ? permissionSchema.parse(readJson(permissionFile).mode) : 'smart';
  }

  function uiLanguage() {
    try {
      if (existsSync(languageFile) && readJson(languageFile)?.language === 'en') return 'en';
    } catch { /* A damaged display preference must not block execution. */ }
    return 'zh-CN';
  }

  function autoExecute() {
    return existsSync(preferencesFile) && readJson(preferencesFile).autoExecute === true;
  }

  function selectedEngine() {
    return existsSync(engineFile) ? engineSchema.parse(readJson(engineFile).engine) : 'opencode';
  }

  function selectedHarness() {
    return existsSync(harnessFile) ? harnessOptions(storedHarness.parse(readJson(harnessFile))) : {};
  }

  function selectedClaude() {
    return { claudeModel: null, ...(existsSync(claudeFile) && claudeSchema.parse(readJson(claudeFile))) };
  }

  function selectedLimits() {
    return tokenSettings.parse(existsSync(tokenFile) ? readJson(tokenFile) : {});
  }

  function selectedModel() {
    return existsSync(modelFile) ? modelSchema.parse(readJson(modelFile).model) : '';
  }

  function configuredOutputDirectory() {
    return existsSync(outputDirectoryFile)
      ? outputDirectorySchema.parse(readJson(outputDirectoryFile).directory)
      : '';
  }

  function globalSettings() {
    return { enabled: autoExecute(), engine: selectedEngine(), model: selectedModel(),
      ...selectedClaude(), ...selectedHarness(), ...selectedLimits(), outputDirectory: configuredOutputDirectory() };
  }

  function saveSettings(changes) {
    const settings = switchSchema.parse(changes);
    if (!Object.values(settings).some(value => value !== undefined)) return;
    const { language, permissionMode, enabled, engine, model, claudeModel, claudeEffort,
      dshModel, dshEffort, dshTeam, outputDirectory, ...limits } = settings;
    mkdirSync(dataRoot, { recursive: true });
    if (outputTokenKeys.some(key => limits[key] !== undefined)) {
      writeJson(tokenFile, tokenSettings.parse({ ...selectedLimits(), ...limits }));
    }
    if (permissionMode !== undefined) writeJson(permissionFile, { mode: permissionMode });
    if (language !== undefined) writeJson(languageFile, { language });
    if (claudeModel !== undefined || claudeEffort !== undefined) {
      const claude = selectedClaude();
      if (claudeModel !== undefined) claude.claudeModel = claudeModel;
      if (claudeEffort !== undefined) claude.claudeEffort = claudeEffort;
      writeJson(claudeFile, claude);
    }
    if (dshModel !== undefined || dshEffort !== undefined || dshTeam !== undefined) {
      const harness = selectedHarness();
      if (dshModel !== undefined) harness.dshModel = dshModel;
      if (dshEffort !== undefined) harness.dshEffort = dshEffort;
      if (dshTeam !== undefined) harness.dshTeam = dshTeam;
      writeJson(harnessFile, harnessOptions(harness));
    }
    if (enabled !== undefined) writeJson(preferencesFile, { autoExecute: enabled });
    if (engine !== undefined) writeJson(engineFile, { engine });
    if (model !== undefined) writeJson(modelFile, { model });
    if (outputDirectory !== undefined) writeJson(outputDirectoryFile, { directory: outputDirectory });
  }

  const projects = projectStore(dataRoot, overridesSchema.extend({ dshTeam: storedTeam }), globalSettings);

  function conversationBase(workspace) {
    if (workspace) {
      try {
        const directory = localDirectory(workspace);
        const project = projects.get(directory);
        return { workspace: directory, global: project.global, overrides: project.overrides, effective: project.effective, configSource: project.configSource };
      } catch { /* Fall back to global defaults for an unavailable workspace. */ }
    }
    const global = globalSettings();
    return { workspace: '', global, overrides: null, configSource: 'global' };
  }

  const conversations = conversationStore(dataRoot, conversationOverridesSchema, conversationBase);
  const presets = presetStore(dataRoot, {
    engine: engineSchema, model: modelSchema, dshModel: presetDshModelSchema, claudeModel: presetClaudeModelSchema,
  });

  // Grants belong to this server instance even when windows share their settings directory.
  const sessionTokens = new Map();
  function pruneSessionTokens(now = Date.now()) {
    for (const [token, entry] of sessionTokens) {
      if (entry.expiresAt <= now) sessionTokens.delete(token);
    }
  }

  function issueSessionToken(conversationId, workspace = '') {
    const now = Date.now();
    pruneSessionTokens(now);
    const token = randomUUID();
    sessionTokens.set(token, {
      conversationId: conversationId.toLowerCase(),
      workspace: workspace || '',
      expiresAt: now + sessionTokenTtl,
    });
    return token;
  }

  function requireSessionToken(token) {
    const entry = sessionTokens.get(token);
    if (!entry) throw new Error('会话配置授权无效，请重新打开配置卡片。');
    if (entry.expiresAt <= Date.now()) {
      sessionTokens.delete(token);
      throw new Error('会话配置授权已过期，请重新打开配置卡片。');
    }
    return entry;
  }

  function sessionPath(conversationId) {
    return path.join(dataRoot, 'sessions', conversationId.toLowerCase() + '.json');
  }

  function readSessionRecord(conversationId) {
    try {
      const file = sessionPath(conversationId);
      if (existsSync(file)) {
        const record = readJson(file);
        if (record && typeof record === 'object') return record;
      }
    } catch { /* Session metadata is best effort. */ }
    return null;
  }

  function syncConversationSession(conversationId, workspace, prompt = '') {
    if (typeof conversationId !== 'string' || !uuidPattern.test(conversationId)) return;
    try {
      const id = conversationId.toLowerCase();
      const file = sessionPath(id);
      const previous = readSessionRecord(id) ?? {};
      const text = typeof prompt === 'string' ? prompt.trim() : '';
      const firstLine = (text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '').slice(0, 80);
      const now = Date.now();
      delete previous.lastPrompt; // Drop the legacy prompt when updating session metadata.
      mkdirSync(path.dirname(file), { recursive: true });
      writeJson(file, {
        ...previous,
        conversationId: id,
        workspace: workspace || previous.workspace || '',
        title: previous.title || firstLine,
        firstSeenAt: Number.isFinite(previous.firstSeenAt) ? previous.firstSeenAt : now,
        updatedAt: now,
      });
    } catch { /* Session metadata is best effort. */ }
  }

  return {
    projects, conversations, presets, globalSettings, saveSettings, permissionDefault, uiLanguage, autoExecute,
    selectedEngine, selectedHarness, selectedClaude, selectedLimits, selectedModel, configuredOutputDirectory,
    issueSessionToken, requireSessionToken, sessionPath, readSessionRecord, syncConversationSession,
  };
}
