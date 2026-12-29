import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServerSettings, localDirectory } from '../src/server-settings.mjs';
import { read, scenario } from './helpers.mjs';

test('windows see partial settings updates immediately and separate data roots keep their defaults', (t) => {
  const { data } = scenario(t, { omitCLI: true });
  const first = createServerSettings(data);
  const second = createServerSettings(data);
  const otherRoot = path.join(data, 'separate');
  const isolated = createServerSettings(otherRoot);
  isolated.saveSettings({});
  assert.equal(fs.existsSync(otherRoot), false);

  first.saveSettings({
    enabled: true, language: 'en', permissionMode: 'ask', engine: 'dsh', model: 'local/code#high',
    dshModel: 'lab/route/flash', dshEffort: 'max', dshTeam: false, dshMaxOutputTokens: 500,
    claudeModel: 'sonnet', claudeEffort: 'high', outputDirectory: '  deliver  ',
  });
  second.saveSettings({ dshEffort: 'low', claudeEffort: null, opencodeMaxOutputTokens: 900 });
  assert.equal(second.uiLanguage(), 'en');
  assert.equal(second.permissionDefault(), 'ask');
  assert.deepEqual(first.globalSettings(), {
    ...isolated.globalSettings(),
    enabled: true, engine: 'dsh', model: 'local/code#high', outputDirectory: 'deliver',
    dshModel: 'lab/route/flash', dshEffort: 'low', dshTeam: false, dshMaxOutputTokens: 500,
    claudeModel: 'sonnet', claudeEffort: null, opencodeMaxOutputTokens: 900,
  });
  assert.equal(isolated.uiLanguage(), 'zh-CN');
  assert.equal(isolated.permissionDefault(), 'smart');
  assert.equal(isolated.selectedEngine(), 'opencode');
  assert.equal(isolated.autoExecute(), false);
});

test('legacy Harness values remain readable but invalid updates do not write any preferences', (t) => {
  const { data } = scenario(t, { omitCLI: true });
  const settings = createServerSettings(data);
  const harness = path.join(data, 'harness.json');
  fs.writeFileSync(harness, JSON.stringify({ dshTeam: 'required' }));
  assert.deepEqual(settings.selectedHarness(), { dshTeam: true });
  assert.throws(() => settings.saveSettings({ language: 'en', dshTeam: 'required' }));
  assert.deepEqual(read(harness), { dshTeam: 'required' });
  assert.equal(fs.existsSync(path.join(data, 'language.json')), false);
  fs.writeFileSync(path.join(data, 'language.json'), '{');
  assert.equal(settings.uiLanguage(), 'zh-CN');
});

test('project and conversation overrides are isolated and resetting restores inherited settings', (t) => {
  const { data, workspace, newWorkspace } = scenario(t, { omitCLI: true });
  const settings = createServerSettings(data);
  const id = randomUUID();
  settings.saveSettings({ engine: 'dsh', enabled: true });
  settings.projects.save(localDirectory(workspace), { paused: false, engine: 'claude', model: null, outputDirectory: null });
  const { conversations } = settings;
  conversations.save(id, { engine: 'opencode' }, { workspace });
  assert.equal(conversations.get(id, { workspace }).effective.engine, 'opencode');
  assert.equal(conversations.get(randomUUID(), { workspace }).effective.engine, 'claude');
  assert.equal(conversations.get(randomUUID(), { workspace: newWorkspace() }).effective.engine, 'dsh');
  const reset = conversations.save(id, null, { workspace });
  assert.equal(reset.configSource, 'project');
  assert.equal(reset.effective.engine, 'claude');
});

test('session metadata is shared but configuration tokens are bound to one window and expire', (t) => {
  const { data, workspace } = scenario(t, { omitCLI: true });
  const first = createServerSettings(data);
  const second = createServerSettings(data);
  const id = randomUUID();
  first.syncConversationSession(id, workspace, 'First line\nDetails');
  const record = first.readSessionRecord(id);
  fs.writeFileSync(first.sessionPath(id), JSON.stringify({ ...record, lastPrompt: 'legacy', pinned: true }));
  second.syncConversationSession(id.toUpperCase(), '', 'Later prompt');
  const refreshed = first.readSessionRecord(id);
  assert.equal(refreshed.title, 'First line');
  assert.equal(refreshed.workspace, workspace);
  assert.equal(refreshed.pinned, true);
  assert.equal(refreshed.lastPrompt, undefined);
  assert.equal(refreshed.firstSeenAt, record.firstSeenAt);

  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const token = first.issueSessionToken(id.toUpperCase(), workspace);
  assert.throws(() => second.requireSessionToken(token), /无效/);
  const expiresAt = now + 30 * 60 * 1000;
  assert.deepEqual(first.requireSessionToken(token), { conversationId: id, workspace, expiresAt });
  clock.mock.mockImplementation(() => expiresAt);
  assert.throws(() => first.requireSessionToken(token), /过期/);
  assert.throws(() => first.requireSessionToken(token), /无效/);
});
