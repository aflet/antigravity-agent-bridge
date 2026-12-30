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
  assert.equal(effort.value, 'xhigh');
  assert.match(get('execution-dsh-feedback').textContent, /已自动选择.*XHigh/);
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
  assert.deepEqual(writes.at(-1), { dshModel: deepseek });
  assert.equal(effort.value, 'max');
  assert.equal(picker.value().dshEffort, 'xhigh');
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
    assert.deepEqual(writes, [{ dshModel: qwen }]);
    assert.equal(picker.value().dshEffort, null);
    assert.equal(effort.value, 'xhigh');
    assert.match(get(scope + '-dsh-feedback').textContent, /Max.*已自动选择.*XHigh/);
    assert.equal(defaults.dshEffort, 'max');
    assert.ok(!effort.available().includes('max'));
    setLanguage('en');
    picker.relocalize();
    await picker.load('panel', 'D:/project', true);
    assert.equal(effort.value, 'xhigh');
    assert.match(get(scope + '-dsh-feedback').textContent, /Automatically selected XHigh/);
    assert.equal(writes.length, 1);
  });
}

test('OpenCode picks the highest level and remembers the preference on model change', t => {
  const get = controls(t);
  const writes = [];
  const picker = modelPicker({ onChange: value => writes.push(value) });
  picker.render(deepseek + '#max', catalog);
  get('execution-model').selectValue(qwen);
  const level = get('execution-variant');
  assert.deepEqual(level.available(), ['', 'off', 'low', 'high', 'xhigh']);
  assert.equal(level.value, 'xhigh');
  assert.deepEqual(writes, [qwen + '#xhigh']);
  get('execution-model').selectValue(deepseek);
  assert.equal(level.value, 'max');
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
  assert.equal(get('project-claude-effort').value, 'high');
  assert.deepEqual(picker.value(), { claudeModel: 'sonnet', claudeEffort: 'max' });
});

test('presets check Harness capability by model ID including the engine default and empty effort lists', () => {
  const preset = { engine: 'dsh', dshEffort: 'max' };
  assert.equal(checkPresetAvailability(preset, catalog).resolved.dshEffort, 'xhigh');
  assert.equal(preset.dshEffort, 'max');
  assert.equal(checkPresetAvailability({ ...preset, dshModel: deepseek }, catalog).available, true);
  assert.equal(checkPresetAvailability({ ...preset, dshModel: qwen, dshEffort: 'xhigh' }, catalog).available, true);
  assert.equal(checkPresetAvailability(preset, { ...catalog, variants: { [qwen]: [] } }).resolved.dshEffort, 'default');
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

test('Claude picker retains the last confirmed level until a write is acknowledged', async t => {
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
  assert.equal(effort.value, 'high');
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
  assert.equal(variant.value, 'xhigh');
  assert.match(get('execution-variant-note').textContent, /custom.*xhigh/);
  picker.relocalize();
  assert.equal(picker.value(), qwen + '#custom');
  variant.selectValue('xhigh');
  assert.ok(get('execution-variant-note').hidden);
  assert.equal(picker.value(), qwen + '#xhigh');
});

for (const scope of ['execution', 'project', 'conversation']) {
  test(scope + ' shows the highest advertised level while a change awaits acknowledgement', async t => {
    const get = controls(t);
    const writes = [];
    const save = patch => { if (patch) writes.push(patch); };
    let levels = ['low', 'xhigh', 'high'];
    const harness = dshPicker(scope, save, async () => ({ models: [qwen], variants: { [qwen]: levels } }));
    const claude = claudePicker(scope, async () => ({ models: ['opus'], efforts: levels }), save);
    const open = modelPicker({ scope, onChange: save });
    harness.render({ dshModel: qwen, dshEffort: 'max' });
    claude.render({ claudeModel: 'opus', claudeEffort: 'max' });
    if (scope !== 'execution') {
      harness.inherit({ dshEffort: 'low' });
      claude.inherit({ claudeEffort: 'low' });
    }
    harness.display(true, false);
    claude.display(true, false);
    const fields = ['dsh-effort', 'claude-effort', 'variant'].map(key => get(scope + '-' + key));
    for (const [supported, expected] of [[levels, 'xhigh'], [['medium', 'low'], 'medium'], [['max', 'low'], 'max']]) {
      levels = supported;
      await harness.load('panel', undefined, true);
      await claude.load('panel', undefined, true);
      open.render(qwen + '#max', { models: [qwen], variants: { [qwen]: levels } });
      for (const language of ['en', 'zh-CN']) {
        setLanguage(language);
        for (const picker of [harness, claude, open]) picker.relocalize();
        for (const field of fields) {
          assert.equal(field.value, expected);
          assert.ok(field.available().includes(expected));
        }
        assert.equal(harness.value().dshEffort, 'max');
        assert.equal(claude.value().claudeEffort, 'max');
        assert.equal(open.value(), qwen + '#max');
        assert.equal(claude.effectiveEffort(), expected);
        assert.equal(open.effectiveSelection(open.value()), qwen + '#' + expected);
      }
    }
    assert.deepEqual(writes, []);
    for (const field of fields) field.selectValue('low');
    assert.equal(harness.value().dshEffort, 'low');
    assert.equal(claude.value().claudeEffort, 'low');
    assert.equal(open.value(), qwen + '#low');
    assert.equal(writes.length, 3);
  });
}

test('inherited project choices use local capabilities without writing overrides', async t => {
  const get = controls(t);
  const open = modelPicker({ project: true });
  open.inherit(qwen + '#max');
  open.render('@inherit', catalog);
  assert.equal(open.value(), '@inherit');
  assert.match(get('project-variant').items[0].textContent, /xhigh/);
  const claude = claudePicker('project', async () => ({ models: ['opus'], efforts: ['low', 'high'] }), () => assert.fail());
  claude.render({});
  claude.inherit({ claudeModel: 'opus', claudeEffort: 'max' });
  await claude.load('panel');
  assert.equal(get('project-claude-effort').value, 'high');
  assert.equal(claude.value().claudeEffort, null);
  assert.match(get('project-claude-feedback').textContent, /继承.*Max.*High/);
});

test('a partial or unavailable model list never overwrites a preference or chooses an arbitrary OpenCode mode', t => {
  const get = controls(t);
  const picker = modelPicker();
  const field = get('execution-variant');
  picker.render(qwen + '#max', { models: [qwen], variants: {} });
  assert.equal(field.value, 'max');
  picker.render(qwen + '#max', { models: [qwen], variants: { [qwen]: ['creative', 'precise'] } });
  assert.equal(field.value, '');
  assert.equal(picker.value(), qwen + '#max');
  const original = { engine: 'opencode', model: qwen + '#max' };
  assert.equal(checkPresetAvailability(original, catalog).resolved.model, qwen + '#xhigh');
  assert.equal(original.model, qwen + '#max');
});
