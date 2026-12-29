import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { historyView } from '../src/history-view.mjs';

function setup(t, request) {
  class Element {
    items = [];
    dataset = {};
    listeners = {};
    addEventListener(name, callback) { this.listeners[name] = callback; }
    append(...items) { this.items.push(...items); }
    replaceChildren(...items) { this.items = items; }
  }
  const fields = new Map();
  const get = id => {
    if (!fields.has(id)) fields.set(id, new Element());
    return fields.get(id);
  };
  const previous = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = Object.assign(new Element(), {
    hidden: true, getElementById: get, createElement: () => new Element(),
  });
  globalThis.Option = class {
    constructor(label, value) { this.label = label; this.value = value; }
  };
  const view = historyView({ request });
  t.after(() => {
    view.close();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  return { view, get };
}

test('history preserves the filter and page between tabs and ignores late replies after a panel reset', async t => {
  const pending = Promise.withResolvers();
  const requests = [];
  const { view, get } = setup(t, (name, args) => {
    requests.push(args);
    if (requests.length === 4) return pending.promise;
    return { page: args.page, pages: 2, total: 9, items: [], conversations: [{ conversationId: 'first' }] };
  });
  await view.open('old');
  const filter = get('history-conversation-filter');
  filter.value = 'first';
  filter.listeners.change();
  await flush();
  await get('history-next').listeners.click();
  view.close();
  const stale = view.open('old');
  assert.deepEqual(requests.at(-1), { panel: 'old', page: 2, conversationId: 'first' });
  view.close(true);
  await view.open('new');
  assert.deepEqual(requests.at(-1), { panel: 'new', page: 1 });
  pending.resolve({ page: 2, pages: 2, total: 12, items: [] });
  await stale;
  assert.equal(filter.value, '');
  assert.match(get('history-count').textContent, /9$/);
  assert.equal(get('history-prev').disabled, true);
});

test('closing history cancels deferred polling and prevents in-flight results from restarting it', async t => {
  const pending = Promise.withResolvers();
  const reads = [];
  const { view, get } = setup(t, (name, args) => {
    if (name === 'opencode_history') {
      return { page: 1, pages: 1, total: 1, items: [{ ticket: 'active', status: 'running', createdAt: 1 }] };
    }
    reads.push([name, args]);
    return pending.promise;
  });
  await view.open('demo');
  assert.equal(get('history-list').items.length, 1);
  view.close();
  document.hidden = false;
  document.listeners.visibilitychange();
  assert.deepEqual(reads, []);
  document.hidden = true;
  await view.open('demo');
  document.hidden = false;
  document.listeners.visibilitychange();
  assert.deepEqual(reads, [['opencode_job_status', { ticket: 'active' }]]);
  view.close();
  pending.resolve({ status: 'running' });
  await flush();
  document.listeners.visibilitychange();
  assert.equal(reads.length, 1);
});
