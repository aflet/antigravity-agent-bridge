import assert from 'node:assert/strict';
import test from 'node:test';
import { acpFailure, configureSession } from '../src/acp.mjs';
import { engineIds } from '../src/engines.mjs';
import { executorAdapters } from '../src/executor-adapters.mjs';
import { effortOptions, recommendEffort } from '../src/effort-options.mjs';

test('模型默认、明确无等级和未知能力分开处理，推荐最高常规等级，不猜测自定义名称', () => {
  const catalog = { defaultModel: 'lab/a', variants: { 'lab/a': ['high', 'off', 'xhigh', 'low'], 'lab/b': [] } };
  const levels = effortOptions('dsh', catalog, '');
  assert.deepEqual(levels, ['off', 'low', 'high', 'xhigh']);
  assert.equal(recommendEffort(levels, 'max'), 'xhigh');
  for (const value of ['off', 'high', 'default', '', null]) assert.equal(recommendEffort(levels, value), value);
  assert.equal(recommendEffort(effortOptions('dsh', catalog, 'lab/b'), 'max'), '');
  assert.equal(recommendEffort(effortOptions('dsh', catalog, 'lab/c'), 'max'), 'max');
  assert.equal(recommendEffort(['low', 'high', 'max'], 'xhigh'), 'max');
  assert.equal(recommendEffort(['custom'], 'max'), '');
  assert.equal(recommendEffort(['custom'], 'custom'), 'custom');
  assert.equal(recommendEffort(['off'], 'max'), 'off');
  assert.equal(recommendEffort(['none', 'high', 'XHigh', 'low'], 'max'), 'XHigh');
  assert.equal(recommendEffort(['low', 'max', 'high'], 'low'), 'low');
  assert.equal(recommendEffort(['none', 'high', 'medium', 'low'], 'xhigh'), 'high');
});

test('三个执行器使用换模型后返回的最新等级，拒绝失效档位且不静默改档', async () => {
  for (const job of [
    { engine: 'dsh', dshModel: 'magpie/qwenwork/qwen4-max', dshEffort: 'max' },
    { engine: 'opencode', model: 'lab/a#max' },
    { engine: 'claude', claudeModel: 'opus', claudeEffort: 'max' },
  ]) {
    const id = job.engine === 'dsh' ? 'reasoning_effort' : 'effort';
    const created = { sessionId: 's', configOptions: [
      { id: 'mode', currentValue: 'build' },
      { id: 'model', currentValue: 'old', options: [{ value: 'opus' }] },
      { id, currentValue: 'high', options: [{ value: 'max' }] },
    ] };
    const calls = [];
    await assert.rejects(configureSession(job, created, async (_, { configId, value }) => {
      calls.push(configId);
      return { configOptions: [
        { id: 'model', currentValue: value },
        { id, currentValue: 'high', options: [{ group: 'local', options: [{ value: 'xhigh' }, { value: 'high' }] }] },
      ] };
    }), /当前模型未提供所选推理等级。建议改用 xhigh。未发送任务/);
    assert.deepEqual(calls, ['model']);
  }
});

test('ACP 未公布选项且拒绝变更时，区分模型和推理等级，原始异常不得透传', async () => {
  for (const [job, id, expected] of [
    [{ engine: 'dsh', dshModel: 'lab/b' }, 'model', /拒绝了所选模型/],
    [{ engine: 'dsh', dshEffort: 'max' }, 'reasoning_effort', /拒绝了所选推理等级/],
    [{ engine: 'opencode', model: 'lab/b#xhigh' }, 'effort', /拒绝了所选推理等级/],
  ]) {
    const configOptions = [{ id: 'mode', currentValue: 'build' }, { id, currentValue: 'old' }];
    if (id !== 'model') configOptions.push({ id: 'model', currentValue: 'lab/b' });
    await assert.rejects(configureSession(job, { sessionId: 's', configOptions }, async () => {
      throw Object.assign(new Error('PRIVATE'), { code: -32602 });
    }), error => {
      const message = acpFailure(job.engine, error, 'PRIVATE', '配置');
      assert.match(message, expected);
      assert.doesNotMatch(message, /PRIVATE/);
      return true;
    });
  }
});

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
        : option.id === 'effort' ? { ...option, options: [{ value: 'max' }] }
        : option.id === 'reasoning_effort' ? { ...option, options: [{ value: 'high' }] } : option);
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
