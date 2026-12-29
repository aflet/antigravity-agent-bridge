import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { conversationList } from '../src/conversation-list-view.mjs';
import { conversationPresets } from '../src/conversation-presets-view.mjs';
import { conversationEditor } from '../src/conversation-view.mjs';
import { setLanguage } from '../src/i18n.mjs';

function controls(t) {
  class Element {
    dataset = {};
    value = '';
    items = [];
    listeners = {};
    append(...items) { this.items.push(...items); }
    replaceChildren(...items) { this.items = items; }
    setAttribute(key, value) { this[key] = value; }
    addEventListener(type, fn) { this.listeners[type] = fn; }
  }
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const previous = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = { getElementById: get, createElement: () => new Element(), addEventListener() {} };
  globalThis.Option = class {
    constructor(label, value) { this.label = label; this.value = value; }
  };
  t.after(() => {
    setLanguage('zh-CN');
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return id => get('conversation-' + id);
}

test('filtering conversations preserves the linked ID and workspace options until data changes', t => {
  const get = controls(t);
  const selected = [];
  const view = conversationList({
    selection: () => ({ boundId: 'linked', conversationId: 'linked' }),
    onSelect: id => selected.push(id), onRefresh() {}, onPrune() {},
  });
  view.replace([
    { conversationId: 'recent', title: 'Same', workspace: 'B', updatedAt: 20 },
    { conversationId: 'linked', title: 'Same', workspace: 'A', alias: 'Alpha', updatedAt: 10 },
  ]);
  const list = get('list');
  const search = get('search');
  const workspace = get('workspace-filter');
  const initial = workspace.items;
  assert.equal(list.items[0].dataset.conversationId, 'recent');
  search.value = ' aLpHa ';
  search.listeners.input();
  assert.equal(workspace.items, initial);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0]['aria-pressed'], 'true');
  list.items[0].listeners.click();
  assert.deepEqual(selected, ['linked']);
  view.update({ conversationId: 'linked', alias: 'Changed', updatedAt: 30 });
  assert.match(list.items[0].textContent, /没有匹配/);
  search.value = '';
  search.listeners.input();
  assert.equal(list.items[0].dataset.conversationId, 'linked');
  workspace.value = 'A';
  workspace.listeners.change();
  setLanguage('en');
  view.relocalize();
  assert.equal(workspace.value, 'A');
  assert.equal(list.items.length, 1);
  view.replace([{ conversationId: 'recent', workspace: 'B' }]);
  assert.equal(workspace.value, '');
  assert.equal(list.items[0].dataset.conversationId, 'recent');
});

test('a delayed conversation list merges a confirmed alias change without an extra request', async t => {
  const get = controls(t);
  const delayed = Promise.withResolvers();
  const original = {
    conversationId: '01938ce6-170e-74d5-a709-0e354270aa7d', title: 'Title', alias: 'Old', workspace: 'C:/project',
    inherited: { engine: 'opencode' }, effective: { engine: 'opencode' }, overrides: {},
  };
  let reads = 0;
  const editor = conversationEditor(async (name, args) => {
    if (name === 'opencode_preset') return { presets: [] };
    if (name === 'opencode_list_models') return { models: [] };
    if (args.action === 'list') { ++reads; return delayed.promise; }
    if (args.action === 'read') return original;
    if (args.action === 'save') return { ...original, alias: args.alias.trim() };
    throw new Error('Unexpected request');
  }, (element, message) => { element.textContent = message; });
  editor.reset('panel');
  const opened = editor.openConversation(original.conversationId, original.workspace);
  await flush();
  const alias = get('alias');
  assert.equal(alias.value, 'Old');
  alias.value = ' New ';
  alias.listeners.blur();
  await flush();
  assert.equal(get('target-title').textContent, 'New');
  delayed.resolve({ conversations: [original] });
  await opened;
  assert.equal(reads, 1);
  assert.equal(get('list').items[0].items[0].items[0].textContent, 'New');
  get('search').value = 'New';
  get('search').listeners.input();
  assert.equal(get('list').items[0].dataset.conversationId, original.conversationId);
});

test('late preset lists and model probes cannot overwrite another panel or save into a different conversation', async t => {
  const get = controls(t);
  const stale = Promise.withResolvers();
  const probe = Promise.withResolvers();
  const calls = [];
  const current = { panel: 'first', conversationId: 'A', revision: 1, busy: false, hidden: false };
  const view = conversationPresets({
    context: () => current,
    async request(name, args) {
      calls.push(name);
      if (args.panel === 'first') return stale.promise;
      if (name === 'opencode_list_models') return probe.promise;
      return { presets: [{ id: 'new', name: 'New', engine: 'opencode', model: 'a/b' }] };
    },
    save() { calls.push('save'); },
  });
  const earlier = view.load();
  current.panel = 'second';
  view.reset();
  await view.load();
  stale.resolve({ presets: [{ id: 'old', name: 'Old' }] });
  await earlier;
  const select = get('preset-select');
  assert.equal(select.items[1].value, 'new');
  select.value = 'new';
  select.listeners.change();
  const pending = get('preset-apply').listeners.click();
  assert.equal(select.disabled, true);
  current.conversationId = 'B';
  ++current.revision;
  view.close();
  probe.resolve({ models: ['a/b'] });
  await pending;
  assert.deepEqual(calls, ['opencode_preset', 'opencode_preset', 'opencode_list_models']);
  assert.equal(get('preset-note').hidden, true);
  assert.equal(select.disabled, false);
});
