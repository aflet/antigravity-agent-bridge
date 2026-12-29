const pathKeys = ['file_path', 'filePath', 'path'];
const readKeys = [...pathKeys, 'offset', 'limit', 'pages'];
const viewKeys = ['path', 'command', 'view_range'];
const writeKeys = [...pathKeys, 'content'];

function lower(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

// Harness can report generic ACP calls with only the title identifying the tool.
function harnessKind(title, input) {
  if (title === 'str_replace_editor') return input?.command === 'view' ? 'read' : 'edit';
  if (['pwsh', 'powershell', 'bash', 'shell'].includes(title)) return 'execute';
  if (['read', 'read_file'].includes(title)) return 'read';
  if (['write', 'write_file', 'edit'].includes(title)) return 'edit';
  if (['grep', 'glob'].includes(title)) return 'search';
  return 'other';
}

function onlyKeys(input, allowed) {
  return Object.keys(input).every(key => allowed.includes(key));
}

function structuredEdit(input) {
  const keys = input.filePath !== undefined || input.path !== undefined
    ? [input.path !== undefined ? 'path' : 'filePath', 'oldString', 'newString', 'replaceAll']
    : ['file_path', 'old_string', 'new_string', 'replace_all'];
  const [file, before, after, all] = keys.map(key => input[key]);
  if (typeof before !== 'string' || !before || typeof after !== 'string' ||
      (all !== undefined && typeof all !== 'boolean') || !onlyKeys(input, keys)) return;
  return { file, before, after, all };
}

// Describe the request shape only. File identity, scope and authorization stay
// in the policy layer. Never discard extra input fields before validation.
export function normalizePermissionCall(call, engine) {
  const input = call.rawInput;
  const kind = engine === 'dsh' && call.kind === 'other' ? harnessKind(lower(call.title), input) : call.kind;
  const name = call._meta?.claudeCode?.toolName ?? call.name;
  const namedTool = lower(name);
  const tool = lower(name ?? call.title);
  const powerShell = tool === 'powershell' || tool === 'pwsh' ||
    (process.platform === 'win32' && engine === 'opencode' && tool === 'shell');
  // Harness uses a millisecond timeout field on PowerShell calls. Keep
  // the original input intact for guard checks and reject conflicting keys.
  const harnessTimeout = engine === 'dsh' && powerShell && !Object.hasOwn(input ?? {}, 'timeout') &&
    Number.isSafeInteger(input?.timeoutMs) && input.timeoutMs > 0;
  const editor = call.title === 'str_replace_editor';
  const view = editor && input?.command === 'view';
  const filePaths = pathKeys.map(key => input?.[key]).filter(value => value !== undefined);
  const filePath = filePaths.length === 1 ? filePaths[0] : undefined;
  const singleFile = typeof filePath === 'string' && filePath.length > 0 &&
    typeof input === 'object' && !Array.isArray(input);
  // A title may be descriptive text. Only explicit names restrict plain reads.
  const singleRead = kind === 'read' && singleFile &&
    (name == null || name === '' || ['read', 'read_file', 'str_replace_editor'].includes(namedTool)) &&
    onlyKeys(input, view ? viewKeys : readKeys);
  const singleWrite = kind === 'edit' && singleFile && ['write', 'write_file'].includes(tool) &&
    typeof input.content === 'string' && onlyKeys(input, writeKeys);
  const edit = kind === 'edit' && singleFile && tool === 'edit' ? structuredEdit(input) : undefined;
  return { ...call, kind, tool, namedTool, powerShell, harnessTimeout, input, filePath, filePaths, editor, view, singleRead, singleWrite, edit };
}
