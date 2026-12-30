import assert from 'node:assert/strict';
import test from 'node:test';
import { claudePicker } from '../src/claude-view.mjs';
import { dshPicker } from '../src/dsh-view.mjs';
import { setLanguage } from '../src/i18n.mjs';
import { modelPicker } from '../src/model-view.mjs';
import { checkPresetAvailability } from '../src/preset-utils.mjs';
import { sessionConfigView } from '../src/session-card.mjs';

function controls(t) {
  class Element {
    dataset = {};
    value = '';
    items = [];
    events = {};
    get childElementCount() { return this.items.length; }
    addEventListener(name, handler) { this.events[name] = handler; }
    setAttribute(key, value) { this[key] = value; }
    replaceChildren(...items) { this.items = items; }
    append(...items) { this.items.push(...items); }
    selectValue(value) { this.value = value; return this.events.change(); }
    available() { return this.items.filter(item => !item.disabled).map(item => item.value); }
  }
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const original = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = { getElementById: get, createElement: () => new Element() };
  globalThis.Option = class {
    constructor(label, value) { this.textContent = label; this.value = value; }
  };
  t.after(() => {
    setLanguage('zh-CN');
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return get;
}

const qwen = 'magpie/qwenwork/qwen4-max';
const deepseek = 'magpie/auto/deepseek';
const catalog = {
  models: [deepseek, qwen], defaultModel: qwen,
  variants: { [qwen]: ['off', 'low', 'high', 'xhigh'], [deepseek]: ['off', 'high', 'max'] },
};

test('Harness validates a saved level against the default model without rewriting any settings', async t => {
  const get = controls(t);
  const writes = [];
  const picker = dshPicker('execution', patch => writes.push(patch), async () => catalog);
  picker.render({ dshModel: null, dshEffort: 'max', dshTeam: false });
  picker.display(true, false);
  await picker.load('panel');
  const effort = get('execution-dsh-effort');
  assert.deepEqual(effort.available(), ['', 'off', 'low', 'high', 'xhigh']);
  assert.ok(!effort.items.some(item => item.value === 'max'));
  assert.equal(effort.items.find(item => item.value === effort.value).hidden, true);
  assert.match(effort.items.find(item => item.value === 'xhigh').textContent, /推荐/);
  setLanguage('en');
  picker.relocalize();
  assert.match(get('execution-dsh-feedback').textContent, /saved level Max.*XHigh/);
  setLanguage('zh-CN');
  picker.relocalize();
  assert.match(get('execution-dsh-feedback').textContent, /Max.*XHigh/);
  assert.equal(picker.value().dshEffort, 'max');
  assert.deepEqual(writes, []);
  effort.selectValue('xhigh');
  assert.deepEqual(writes, [{ dshEffort: 'xhigh' }]);
  assert.equal(get('execution-dsh-feedback').hidden, true);
  get('execution-dsh-model').selectValue(deepseek);
  assert.deepEqual(writes.at(-1), { dshModel: deepseek, dshEffort: 'max' });
  assert.equal(picker.value().dshTeam, false);
  assert.deepEqual(effort.available(), ['', 'off', 'high', 'max']);
});

for (const scope of ['project', 'conversation']) {
  test(scope + ' recommends XHigh for Qwen without overwriting the inherited Max', async t => {
    const get = controls(t);
    const writes = [];
    const picker = dshPicker(scope, patch => { if (patch) writes.push(patch); }, async () => catalog);
    const defaults = { dshModel: deepseek, dshEffort: 'max', dshTeam: true };
    picker.render({});
    picker.inherit(defaults);
    picker.display(true, false);
    await picker.load('panel', 'D:/project');
    const effort = get(scope + '-dsh-effort');
    assert.ok(effort.available().includes('max'));
    get(scope + '-dsh-model').selectValue(qwen);
    assert.deepEqual(writes, [{ dshModel: qwen, dshEffort: 'xhigh' }]);
    assert.equal(effort.value, 'xhigh');
    assert.match(get(scope + '-dsh-feedback').textContent, /Max.*已选择推荐等级.*XHigh/);
    assert.equal(defaults.dshEffort, 'max');
    assert.ok(!effort.available().includes('max'));
    setLanguage('en');
    picker.relocalize();
    await picker.load('panel', 'D:/project', true);
    assert.equal(effort.value, 'xhigh');
    assert.match(get(scope + '-dsh-feedback').textContent, /recommended level XHigh/);
    assert.equal(writes.length, 1);
  });
}

test('OpenCode marks the highest available recommendation on model change but keeps the new model default', t => {
  const get = controls(t);
  const writes = [];
  const picker = modelPicker({ onChange: value => writes.push(value) });
  picker.render(deepseek + '#max', catalog);
  get('execution-model').selectValue(qwen);
  const level = get('execution-variant');
  assert.deepEqual(level.available(), ['', 'off', 'low', 'high', 'xhigh']);
  assert.match(level.items[0].textContent, /推荐.*xhigh/);
  assert.deepEqual(writes, [qwen]);
});

test('Claude Code ignores stale model replies and recommends only a level from the new catalog', async t => {
  const get = controls(t);
  const old = Promise.withResolvers();
  const picker = claudePicker('project', async (_, { claudeModel }) => claudeModel === 'opus'
    ? old.promise : { models: ['opus', 'sonnet'], efforts: ['low', 'high'] }, () => {});
  picker.render({ claudeModel: 'opus', claudeEffort: 'max' });
  picker.display(true, false);
  const initial = picker.load('panel', 'D:/project');
  get('project-claude-model').selectValue('sonnet');
  await picker.load('panel', 'D:/project');
  old.resolve({ models: ['opus'], efforts: ['max'] });
  await initial;
  assert.deepEqual(get('project-claude-effort').available(), ['', 'default', 'low', 'high']);
  assert.match(get('project-claude-feedback').textContent, /Max.*High/);
  assert.deepEqual(picker.value(), { claudeModel: 'sonnet', claudeEffort: 'default' });
});

test('presets check Harness capability by model ID including the engine default and empty effort lists', () => {
  const preset = { engine: 'dsh', dshEffort: 'max' };
  assert.equal(checkPresetAvailability(preset, catalog).missingEffort, 'max');
  assert.equal(checkPresetAvailability({ ...preset, dshModel: deepseek }, catalog).available, true);
  assert.equal(checkPresetAvailability({ ...preset, dshModel: qwen, dshEffort: 'xhigh' }, catalog).available, true);
  assert.equal(checkPresetAvailability(preset, { ...catalog, variants: { [qwen]: [] } }).available, false);
  assert.equal(checkPresetAvailability(preset, { ...catalog, variants: {} }).available, true);
});

test('inline suggestions require a second confirmation before changing unsupported effort and undo restores inheritance', async t => {
  const get = controls(t);
  const conversation = {
    conversationId: 'a', workspace: 'D:/project', overrides: {},
    inherited: { engine: 'dsh', dshModel: deepseek, dshEffort: 'max' }, effective: { engine: 'dsh' },
  };
  const calls = [];
  const card = sessionConfigView({ request: async (name, args) => {
    calls.push({ name, args });
    if (name === 'opencode_list_models') return catalog;
    return { ...conversation, overrides: args.overrides };
  } });
  const apply = () => get('session-config-apply').events.click();
  const open = proposedOverrides => card.open({ sessionToken: 'test', conversation, proposedOverrides });
  open({ dshModel: qwen });
  assert.equal(calls.length, 0);
  await apply();
  assert.deepEqual(calls, [{ name: 'opencode_list_models', args: {
    engine: 'dsh', sessionToken: 'test', workspace: 'D:/project',
  } }]);
  assert.match(get('session-note').textContent, /max.*xhigh.*尚未保存/);
  await apply();
  assert.deepEqual(calls[1].args.overrides, { dshModel: qwen, dshEffort: 'xhigh' });
  await get('session-undo').events.click();
  assert.deepEqual(calls[2].args.overrides, { dshModel: null, dshEffort: null });
  open({ paused: true });
  await apply();
  assert.deepEqual(calls[3].args.overrides, { paused: true });
  assert.equal(calls.length, 4);
});

test('Claude hides a saved level missing from the current catalog and restores it when available', async t => {
  const get = controls(t);
  let efforts = ['low', 'high'];
  const writes = [];
  const picker = claudePicker('execution', async () => ({ models: ['opus'], efforts }), patch => writes.push(patch));
  picker.render({ claudeModel: 'opus', claudeEffort: 'max' });
  picker.display(true, false);
  await picker.load('panel');
  const effort = get('execution-claude-effort');
  assert.deepEqual(effort.available(), ['', 'low', 'high']);
  assert.ok(!effort.items.some(item => item.value === 'max'));
  assert.match(get('execution-claude-feedback').textContent, /Max.*High/);
  assert.equal(picker.value().claudeEffort, 'max');
  efforts = ['high', 'max'];
  await picker.load('panel', undefined, true);
  assert.equal(effort.value, 'max');
  assert.ok(get('execution-claude-feedback').hidden);
  assert.deepEqual(writes, []);
});

test('OpenCode keeps a custom saved variant through refresh without offering it as a choice', t => {
  const get = controls(t);
  const picker = modelPicker();
  picker.render(qwen + '#custom', catalog);
  const variant = get('execution-variant');
  assert.ok(!variant.available().includes('custom'));
  assert.match(get('execution-variant-note').textContent, /custom.*xhigh/);
  picker.relocalize();
  assert.equal(picker.value(), qwen + '#custom');
  variant.selectValue('xhigh');
  assert.ok(get('execution-variant-note').hidden);
  assert.equal(picker.value(), qwen + '#xhigh');
});
