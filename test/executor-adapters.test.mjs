import assert from 'node:assert/strict';
import test from 'node:test';
import { acpFailure, configureSession } from '../src/acp.mjs';
import { engineIds } from '../src/engines.mjs';
import { executorAdapters } from '../src/executor-adapters.mjs';

test('执行器适配器与可选引擎一一对应，配置顺序和模型编码遵循各自的 ACP 接口', async () => {
  assert.deepEqual(Object.keys(executorAdapters).sort(), [...engineIds].sort());
  for (const [job, expected] of [
    [{ engine: 'opencode', model: 'lab/a/b#max' }, [['mode', 'build'], ['model', 'lab/a/b'], ['effort', 'max']]],
    [{ engine: 'dsh', dshModel: 'lab/a/b', dshEffort: 'high' }, [['model', '["lab","a/b"]'], ['reasoning_effort', 'high']]],
    [{ engine: 'claude', claudeModel: 'opus', claudeEffort: 'max' }, [['model', 'opus'], ['effort', 'max'], ['mode', 'acceptEdits']]],
    [{ engine: 'claude', claudeModel: 'custom', permissionMode: 'ask' }, [['mode', 'default']]],
  ]) {
    assert.equal(typeof executorAdapters[job.engine].launch, 'function');
    const changes = [];
    let configOptions = expected.map(([id]) => ({ id, currentValue: 'old', options: [{ value: 'opus' }] }));
    await configureSession(job, { sessionId: 's', configOptions }, async (method, { sessionId, configId, value }) => {
      assert.equal(method, 'session/set_config_option');
      assert.equal(sessionId, 's');
      changes.push([configId, value]);
      configOptions = configOptions.map(option => option.id === configId ? { ...option, currentValue: value }
        : option.id === 'effort' ? { ...option, options: [{ value: 'max' }] } : option);
      return { configOptions };
    });
    assert.deepEqual(changes, expected);
  }
});

test('Claude 目录仅读取切换后的选项，执行时不支持的推理等级保留原错误', async () => {
  const job = { engine: 'claude', claudeModel: 'opus', claudeEffort: 'max' };
  const created = { sessionId: 's', configOptions: [
    { id: 'model', currentValue: 'alias', options: [{ value: 'opus' }] },
  ] };
  const request = async (_, { configId, value }) => {
    assert.equal(configId, 'model');
    return { configOptions: [
      { ...created.configOptions[0], currentValue: value },
      { id: 'effort', currentValue: 'high', options: [{ value: 'high' }] },
    ] };
  };
  const catalog = await configureSession(job, created, request, true);
  assert.equal(catalog.currentModel, 'opus');
  assert.deepEqual(catalog.efforts, ['high']);
  await assert.rejects(configureSession(job, created, request), error => {
    assert.match(error.message, /当前模型未提供所选推理等级/);
    assert.equal(acpFailure('claude', error, '429', '配置'), error.message);
    return true;
  });
});

test('引擎特有错误优先于通用 ACP 错误，其他引擎不套用 Claude 的识别规则', () => {
  const error = { code: -32800, data: { message: 'PRIVATE quota' } };
  assert.match(acpFailure('claude', error, '', '配置'), /^Claude Code 请求受限/);
  assert.equal(acpFailure('opencode', error, '', '配置'), 'OpenCode ACP 配置超时。');
  for (const engine of engineIds) {
    assert.doesNotMatch(acpFailure(engine, { message: 'PRIVATE' }, 'PRIVATE', '配置'), /PRIVATE/);
  }
});
