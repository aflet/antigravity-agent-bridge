import { localPath, samePath } from './working-paths.mjs';
import { parsePowerShell } from './powershell-ast.mjs';

const fileFields = new Set(['name', 'length', 'mode', 'attributes', 'extension', 'lastwritetime', 'psiscontainer', 'fullname']);
const toolFields = new Set(['name', 'source', 'path', 'version', 'commandtype']);
// Local names do not imply a capability. A binding inherits its value's
// proven type, and may never shadow a known binding or a session preference.
function localName(node, scope) {
  const key = node.text.toLowerCase();
  requireSafe(node.kind === 'VariableExpression' && /^\$[a-z]\w{0,48}$/.test(key) &&
    !/^\$(?:ps|executioncontext|error|host|pwd|home|input|args|null|true|false|matches|shellid|outputencoding|ofs$|profile|enabledexperimentalfeatures|maximum|nestedpromptlevel|lastexitcode|foreach|switch|stacktrace|iswindows|islinux|ismacos|pid$)|preference$/.test(key) &&
    !scope.has(key));
  return key;
}
const toolName = /^[a-z0-9][a-z0-9_.+-]{0,63}$/i;
const browser = /^[a-z]:\\Program Files(?: \(x86\))?\\(?:Microsoft\\Edge\\Application\\msedge|Google\\Chrome\\Application\\chrome|Mozilla Firefox\\firefox)\.exe$/i;
const temp = /^\$(?:env:(OPENCODE_TASK_TEMP|TEMP|TMP|TMPDIR)|\{env:(OPENCODE_TASK_TEMP|TEMP|TMP|TMPDIR)\})$/i;
const invalid = Symbol('unsupported');
function checkLabel(text, type) {
  const label = /^(?:["'])?(OPENCODE_TASK_TEMP|TASK_TEMP|TMPDIR|TMP|TEMP) *[:=]/i.exec(text)?.[1];
  if (!label) return;
  // The worker maps all four variables to this current scratch directory.
  requireSafe(type?.startsWith('temp:'));
}
function requireSafe(condition) { if (!condition) throw invalid; }
function literal(node) {
  requireSafe(node?.kind === 'StringConstantExpression' && typeof node.meta === 'string');
  return node.meta;
}
function fieldSet(type) {
  if (type === 'tempEntry') return new Set(['name', 'value']);
  if (type === 'files' || type === 'directory') return fileFields;
  if (type === 'tools') return toolFields;
  if (type === 'folder') return new Set(['path', 'providerpath']);
  throw invalid;
}

function checkTree(root, workspace, scratch) {
  // Bind only values proved by the AST. Nothing is expanded from the user's environment.
  function folder(n, scope, test) {
    if (n.kind === 'VariableExpression' || n.kind === 'MemberExpression') {
      const kind = expression(n, scope);
      requireSafe(kind === 'folder' || (scratch && kind === 'temp:OPENCODE_TASK_TEMP') || (test && kind === 'browser'));
      return;
    }
    const p = literal(n);
    if (test && (browser.test(p) || temp.test('$' + p) ||
        /^c:\\windows\\fonts\\msyh(?:bd|l)?\.ttc$/i.test(p))) return;
    requireSafe(localPath(workspace) && (p === '.' || p === '.\\' || p === './' ||
      (localPath(p) && !/[\[\]]/.test(p) && !p.split(/[\\/]/).some(x => x === '.' || x === '..') && (samePath(p, workspace) || (scratch && samePath(p, scratch))))));
  }

  function command(n, scope, input) {
    requireSafe(n.kind === 'Command' && n.meta === 'Unknown');
    const [head, ...args] = n.children;
    const name = literal(head).toLowerCase();
    requireSafe(head.text.toLowerCase() === name);
    if (input && ['foreach-object', 'where-object'].includes(name)) {
      if (input === 'toolList') input = 'toolName';
      else fieldSet(input);
      requireSafe(args.length === 1 && args[0].kind === 'ScriptBlockExpression');
      const local = new Map(scope).set('$_', input).set('$psitem', input);
      const block = args[0].children[0];
      const result = expression(block, local);
      if (name === 'foreach-object' && input === 'files' && result === 'text' &&
          block.children[0].children.slice(0, -1).every(step => step.kind === 'AssignmentStatement')) return 'fileSummary';
      return name === 'where-object' ? input : 'text';
    }
    if (input === 'fileSummary' && name === 'convertto-json') {
      requireSafe(!args.length || (args.length === 1 && args[0].text.toLowerCase() === '-compress'));
      return 'text';
    }
    if (input === 'fileSummary') input = 'text';
    if (input && name === 'out-string') {
      requireSafe(!args.length || (args.length === 2 && args[0].text.toLowerCase() === '-width' &&
        args[1].kind === 'ConstantExpression' && /^\d{1,4}$/.test(args[1].text)));
      return 'text';
    }
    const projection = ['select-object', 'format-table', 'format-list', 'sort-object'].includes(name);
    requireSafe(Boolean(input) === projection);
    if (['write-output', 'write-host', 'echo'].includes(name)) {
      requireSafe(args.length === 1);
      const type = expression(args[0], scope);
      requireSafe(type.startsWith('temp:') || ['text', 'bool', 'folder', 'toolName', 'record'].includes(type));
      return 'text';
    }
    if (name === 'get-location' || name === 'pwd') {
      requireSafe(!args.length || (args.length === 2 && args[0].text.toLowerCase() === '-psprovider' &&
        literal(args[1]).toLowerCase() === 'filesystem'));
      return 'folder';
    }
    const flags = new Set();
    const values = [];
    for (let i = 0; i < args.length; ++i) {
      const arg = args[i];
      if (arg.kind !== 'CommandParameter') { values.push(arg); continue; }
      const flag = arg.text.toLowerCase();
      requireSafe(!arg.children.length && !flags.has(flag));
      flags.add(flag);
      if (flag === '-erroraction' || flag === '-ea') {
        requireSafe(/^(silentlycontinue|ignore|stop)$/i.test(literal(args[++i])));
      } else if (flag === '-pathtype' && name === 'test-path') {
        requireSafe(/^container$/i.test(literal(args[++i])));
      } else if (flag === '-commandtype' && name === 'get-command') {
        requireSafe(/^application$/i.test(literal(args[++i])));
      } else if (flag === '-first' && name === 'select-object') {
        requireSafe(/^[1-9]\d?$/.test(args[++i]?.text));
      } else {
        const accepted = {
          'get-childitem': ['-path', '-literalpath', '-force', '-name', '-file', '-directory'],
          'get-item': ['-path', '-literalpath', '-force'], 'test-path': ['-path', '-literalpath'], 'get-command': ['-name', '-all'],
          'select-object': ['-property', '-expandproperty'], 'format-table': ['-autosize', '-property', '-wrap'],
          'format-list': ['-property'], 'sort-object': ['-property', '-descending'],
        };
        requireSafe(accepted[name]?.includes(flag));
      }
    }
    requireSafe(values.length <= 1);
    const value = values[0];
    if (name === 'get-item') {
      if (value?.kind === 'StringConstantExpression' && /^env:(?:OPENCODE_TASK_TEMP|TEMP|TMP|TMPDIR)$/i.test(literal(value))) return 'tempEntry';
      folder(value, scope, false);
      return 'directory';
    }
    if (name === 'get-childitem' || name === 'test-path') {
      requireSafe(!(flags.has('-literalpath') && flags.has('-path')));
      if (value) folder(value, scope, name === 'test-path');
      else requireSafe(name === 'get-childitem' && localPath(workspace) && !flags.has('-path') && !flags.has('-literalpath'));
      return name === 'test-path' ? 'bool' : flags.has('-name') ? 'text' : 'files';
    }
    const items = value?.kind === 'ArrayLiteral' ? value.children : [value];
    if (name === 'get-command') {
      for (const item of items) {
        if (item?.kind === 'VariableExpression') requireSafe(expression(item, scope) === 'toolName');
        else requireSafe(toolName.test(literal(item)));
      }
      return 'tools';
    }
    requireSafe(projection);
    if (!value && ['format-list', 'format-table'].includes(name)) {
      requireSafe(['files', 'tools', 'record', 'text'].includes(input) && !flags.has('-property'));
      return 'text';
    }
    const fields = fieldSet(input);
    if (!value && flags.has('-first')) return input;
    for (const item of items) {
      if (item?.kind === 'Hashtable' && name === 'select-object' && !flags.has('-expandproperty')) {
        calculatedField(item, scope, input);
      } else requireSafe(fields.has(literal(item).toLowerCase()));
    }
    return name === 'sort-object' ? input : 'text';
  }

  // A calculated output must have a literal name and one validated projection.
  function calculatedField(item, scope, input) {
    const pairs = item.children;
    requireSafe(pairs.length === 4);
    const seen = new Set();
    for (let i = 0; i < pairs.length; i += 2) {
      const key = literal(pairs[i]).toLowerCase();
      let value = pairs[i + 1];
      while (['Pipeline', 'CommandExpression'].includes(value.kind) && value.children.length === 1) {
        value = value.children[0];
      }
      if (['n', 'name', 'l', 'label'].includes(key)) {
        requireSafe(/^[\p{L}\d_ ()-]{1,50}$/u.test(literal(value)));
        seen.add('label');
      } else {
        requireSafe(['e', 'expression'].includes(key) && value.kind === 'ScriptBlockExpression');
        expression(value.children[0], new Map(scope).set('$_', input).set('$psitem', input));
        seen.add('expression');
      }
    }
    requireSafe(seen.size === 2);
  }

  function expression(n, scope, captured = false) {
    const c = n.children;
    switch (n.kind) {
      case 'ScriptBlock':
        requireSafe(c.length === 1 && c[0].kind === 'NamedBlock' && c[0].meta === 'End');
        return expression(c[0], scope);
      case 'NamedBlock': case 'StatementBlock': {
        requireSafe(c.length > 0);
        let type;
        for (const child of c) type = expression(child, scope, captured);
        return type;
      }
      case 'Pipeline': {
        requireSafe(c.length > 0 && c.length <= 5);
        let type;
        for (const child of c) {
          if (child.kind === 'Command') type = command(child, scope, type);
          else {
            requireSafe(!type && child.kind === 'CommandExpression');
            type = expression(child, scope);
          }
        }
        // A captured listing can be counted or projected without printing its contents.
        requireSafe(type !== 'files' || c.length > 1 || captured);
        return type;
      }
      case 'ArrayExpression': case 'SubExpression':
        // A sequence can emit more than its final value. Never treat the
        // last item's type as proof of the entire collection's scope.
        requireSafe(c.length === 1 && c[0].children.length === 1);
        return expression(c[0], scope, captured && n.kind === 'ArrayExpression');
      case 'CommandExpression': case 'ParenExpression':
        requireSafe(c.length === 1);
        return expression(c[0], scope, captured);
      case 'AssignmentStatement': {
        requireSafe(c.length === 2 && n.meta === 'Equals' && c[0].kind === 'VariableExpression');
        const key = localName(c[0], scope);
        if (c[1].kind === 'CommandExpression' && c[1].children.length === 1 &&
            c[1].children[0].kind === 'StringConstantExpression') {
          folder(c[1].children[0], scope, false);
          scope.set(key, 'folder');
        } else {
          scope.set(key, expression(c[1], scope, c[1].kind === 'CommandExpression' && c[1].children[0]?.kind === 'ArrayExpression'));
        }
        return 'assignment';
      }
      case 'VariableExpression': {
        const key = n.text.toLowerCase();
        const variable = temp.exec(key);
        if (variable) return 'temp:' + (variable[1] ?? variable[2]).toUpperCase();
        if (key === '$pwd') return 'folder';
        if (key === '$true' || key === '$false') return 'bool';
        if (key === '$null') return 'text';
        requireSafe(scope.has(key));
        return scope.get(key);
      }
      case 'ConvertExpression': {
        if (c.length === 2 && c[0].text.toLowerCase() === '[bool]') {
          expression(c[1], scope);
          return 'bool';
        }
        requireSafe(c.length === 2 && c[0].text.toLowerCase() === '[pscustomobject]' &&
          c[1].kind === 'Hashtable');
        const pairs = c[1].children;
        for (let i = 0; i < pairs.length; i += 2) {
          requireSafe(/^(?!ps)\w+$/i.test(literal(pairs[i])));
          expression(pairs[i + 1], new Map(scope));
        }
        return 'record';
      }
      case 'InvokeMemberExpression': {
        // Fixed read-only accessors, not arbitrary method invocation.
        const method = literal(c[1]).toLowerCase();
        if (method === 'isnullorempty' || method === 'isnullorwhitespace') {
          requireSafe(c.length === 3 && c[0].kind === 'TypeExpression' && /^\[(?:System\.)?String\]$/i.test(c[0].text) &&
            expression(c[2], scope).startsWith('temp:'));
          return 'bool';
        }
        if (method === 'getenvironmentvariable') {
          requireSafe(c[0].kind === 'TypeExpression' && /^\[(?:System\.)?Environment\]$/i.test(c[0].text) &&
            (c.length === 3 || (c.length === 4 && /^process$/i.test(literal(c[3])))) &&
            temp.test('$env:' + literal(c[2])));
          return 'temp:' + literal(c[2]).toUpperCase();
        }
        requireSafe(method === 'tostring' && c[0].kind === 'MemberExpression' &&
          literal(c[0].children[1]).toLowerCase() === 'lastwritetime' &&
          (c.length === 2 || (c.length === 3 && /^[yMdHhmsftT:./ _-]{1,48}$/.test(literal(c[2])))));
        expression(c[0], scope);
        return 'text';
      }
      case 'MemberExpression': {
        requireSafe(c.length === 2);
        const type = expression(c[0], scope);
        const field = literal(c[1]).toLowerCase();
        if (type === 'folder' && ['path','providerpath'].includes(field)) return 'folder';
        requireSafe(field === 'count' || fieldSet(type).has(field));
        return 'text';
      }
      case 'IfStatement':
        for (const child of c) expression(child, new Map(scope));
        return 'text';
      case 'TryStatement': case 'CatchClause':
        for (const body of c) {
          requireSafe(['StatementBlock', 'CatchClause'].includes(body.kind));
          expression(body, new Map(scope));
        }
        return 'text';
      case 'ForEachStatement': {
        requireSafe(c.length === 3 && c[0].kind === 'VariableExpression' && !scope.has(c[0].text.toLowerCase()));
        const key = localName(c[0], scope);
        const list = expression(c[1], scope);
        requireSafe(['toolList','browserList'].includes(list));
        expression(c[2], new Map(scope).set(key, list === 'toolList' ? 'toolName' : 'browser'));
        return 'text';
      }
      case 'ArrayLiteral':
        if (c.every(item => item.kind === 'StringConstantExpression' && toolName.test(item.meta))) return 'toolList';
        if (c.every(item => item.kind === 'StringConstantExpression' && browser.test(item.meta))) return 'browserList';
        for (const item of c) expression(item, scope);
        return 'text';
      case 'StringConstantExpression': return 'text';
      case 'ConstantExpression':
        requireSafe(/^\d{1,6}$/.test(n.text));
        return 'text';
      case 'ExpandableStringExpression':
        const parts = c.map(part => expression(part, scope));
        if (parts.some(type => type.startsWith('temp:'))) {
          requireSafe(c.length === 1 && c[0].kind === 'VariableExpression' && !n.text.includes(String.fromCharCode(96)));
          checkLabel(n.text, parts[0]);
        }
        if (/^"(?:TEMP|TMP|TMPDIR|OPENCODE_TASK_TEMP|TASK_TEMP) *[:=]/i.test(n.text)) checkLabel(n.text, parts[0]);
        return 'text';
      case 'BinaryExpression': {
        requireSafe(c.length === 2 && ['Plus','Format','Join','Igt','Ieq','Ine'].includes(n.meta));
        const left = expression(c[0], scope);
        if (n.meta === 'Plus' || n.meta === 'Format') requireSafe(
          ['StringConstantExpression', 'ExpandableStringExpression'].includes(c[0].kind) ||
          (n.meta === 'Plus' && ['toolName', 'text'].includes(left)));
        const right = expression(c[1], scope);
        if (n.meta === 'Plus') checkLabel(c[0].text, right);
        if (n.meta === 'Format') requireSafe(!/\d{4}/.test(c[0].text));
        return 'text';
      }
      default: throw invalid;
    }
  }
  expression(root, new Map());
}

export async function powershellProbe(command, workspace, scratch) {
  const root = await parsePowerShell(command);
  if (!root) return false;
  try { checkTree(root, workspace, scratch); return true; }
  catch { return false; }
}
