import test from 'node:test';
import assert from 'node:assert/strict';
import { acpEvents } from '../src/acp-events.mjs';
import { normalizePermissionCall } from '../src/permission-adapter.mjs';

const file = 'C:/project/build_99.py';

test('Harness 回放同一会话的分段请求，view 与编辑分开识别', () => {
  const events = acpEvents('a', () => {});
  const request = { toolCallId: 'editor' };
  const rawInput = { command: 'view', path: file, view_range: [1, 5] };
  const update = { ...request, sessionUpdate: 'tool_call', kind: 'other', title: 'str_replace_editor', rawInput };
  events.update({ sessionId: 'a', update });
  events.update({ sessionId: 'b', update: { ...update, title: 'shell' } });
  const replay = extra => normalizePermissionCall(events.permissionCall({ ...request, ...extra }), 'dsh');
  const read = replay();
  assert.equal(read.kind, 'read');
  assert.equal(read.editor, true);
  assert.equal(read.view, true);
  assert.equal(read.singleRead, true);
  assert.equal(read.input, rawInput);
  assert.equal(replay({ rawInput: { ...rawInput, limit: 10 } }).singleRead, false);
  const change = replay({ rawInput: { command: 'str_replace', path: file } });
  assert.equal(change.kind, 'edit');
  assert.equal(change.view, false);
  assert.equal(change.edit, undefined);
  events.update({ sessionId: 'a', update: { ...request, sessionUpdate: 'tool_call_update', status: 'completed' } });
  assert.equal(replay().singleRead, false);
});

test('仅 Harness 的 other 按标题推断类型，Shell 仅在 Windows OpenCode 下视为 PowerShell', () => {
  for (const [kind, titles] of Object.entries({
    execute: ['Pwsh', 'PowerShell', 'Bash', 'Shell'], read: ['Read', 'read_file'],
    edit: ['Write', 'write_file', 'Edit'], search: ['grep', 'glob'], other: ['unknown'],
  })) {
    for (const title of titles) {
      const call = { kind: 'other', title };
      const actual = normalizePermissionCall(call, 'dsh');
      assert.equal(actual.kind, kind);
      assert.equal(actual.powerShell, ['Pwsh', 'PowerShell'].includes(title));
      assert.equal(normalizePermissionCall({ ...call, kind: 'fetch' }, 'dsh').kind, 'fetch');
      for (const engine of ['claude', 'opencode']) assert.equal(normalizePermissionCall(call, engine).kind, 'other');
    }
  }
  const shell = { kind: 'execute', title: 'Shell', rawInput: { command: 'Get-ChildItem' } };
  assert.equal(normalizePermissionCall(shell, 'opencode').powerShell, process.platform === 'win32');
  assert.equal(normalizePermissionCall(shell, 'claude').powerShell, false);
});

test('Claude Code 的元数据优先，完整保留原调用、文件位置与差异', () => {
  const rawInput = Object.freeze({ file_path: file, old_string: 'old', new_string: '', replace_all: false });
  const call = Object.freeze({ kind: 'edit', title: 'Edit build_99.py', name: 'Write', rawInput,
    _meta: { claudeCode: { toolName: 'Edit' } }, locations: [{ path: file }], content: [{ type: 'diff', path: file }] });
  const result = normalizePermissionCall(call, 'claude');
  for (const [key, value] of Object.entries(call)) assert.equal(result[key], value);
  assert.equal(result.input, rawInput);
  assert.equal(result.namedTool, 'edit');
  assert.equal(result.tool, 'edit');
  assert.deepEqual(result.edit, { file, before: 'old', after: '', all: false });
  assert.equal(result.singleWrite, false);
});

test('OpenCode 读写支持三种唯一路径，不把说明标题当作显式读取工具名', () => {
  for (const key of ['file_path', 'filePath', 'path']) {
    const read = { kind: 'read', title: 'Read build_99.py', rawInput: { [key]: file, offset: 2, limit: 3 } };
    const result = normalizePermissionCall(read, 'opencode');
    assert.equal(result.namedTool, '');
    assert.equal(result.tool, 'read build_99.py');
    assert.equal(result.filePath, file);
    assert.equal(result.singleRead, true);
    assert.equal(normalizePermissionCall({ ...read, name: 'Grep' }, 'opencode').singleRead, false);
    const write = { kind: 'edit', title: 'Write_File', rawInput: { [key]: file, content: '' } };
    assert.equal(normalizePermissionCall(write, 'opencode').singleWrite, true);
    assert.equal(normalizePermissionCall({ ...write, name: 'Edit' }, 'opencode').singleWrite, false);
    assert.equal(normalizePermissionCall({ ...write, kind: 'read' }, 'opencode').singleWrite, false);
  }
});

test('重复路径、附加参数、错误类型及伪造的适配字段不能获得单文件标记', () => {
  const fake = { filePath: file, singleRead: true, singleWrite: true, edit: {}, input: { path: file } };
  for (const rawInput of [undefined, {}, { path: null }, { path: 42 }, { file_path: file, path: file },
    { path: file, command: 'extra' }, { path: file, filePath: null }]) {
    assert.equal(normalizePermissionCall({ ...fake, kind: 'read', rawInput }, 'opencode').singleRead, false);
    const write = { ...fake, kind: 'edit', name: 'Write', rawInput: { ...rawInput, content: 'text' } };
    const result = normalizePermissionCall(write, 'claude');
    assert.equal(result.singleWrite, false);
    assert.equal(result.edit, undefined);
  }
  const ambiguous = normalizePermissionCall({ rawInput: { path: file, file_path: null, filePath: undefined } }, 'dsh');
  assert.deepEqual(ambiguous.filePaths, [null, file]);
  assert.equal(ambiguous.filePath, undefined);
});

test('结构化 Edit 要求匹配的字段组和参数类型', () => {
  const edit = rawInput => normalizePermissionCall({ kind: 'edit', title: 'Edit', rawInput }, 'opencode').edit;
  const pair = { oldString: 'old', newString: 'new' };
  for (const key of ['path', 'filePath']) {
    assert.deepEqual(edit({ [key]: file, ...pair }), { file, before: 'old', after: 'new', all: undefined });
  }
  for (const extra of [{ oldString: '' }, { newString: null }, { replaceAll: 'true' }, { command: 'extra' },
    { filePath: file }, { old_string: 'old' }]) assert.equal(edit({ path: file, ...pair, ...extra }), undefined);
  assert.equal(edit({ file_path: file, ...pair }), undefined);
});
