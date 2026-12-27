import { parseFolderProbe } from './powershell-probe.mjs';
import { localPath, samePath } from './working-paths.mjs';

// Only literal executable lookups. Never execute a binary to discover its
// version and never infer safety from a tool's title or description.
const toolName = /^(?:python(?:3)?|py|node|npm|npx|pwsh|powershell|git|java|dotnet|gcc|clang|make|cmake|pandoc|weasyprint|wkhtmltopdf|soffice|msedge|chrome|firefox|magick|ffmpeg)(?:\.exe)?$/i;
const browser = /^[a-z]:\\Program Files(?: \(x86\))?\\(?:Microsoft\\Edge\\Application\\msedge|Google\\Chrome\\Application\\chrome|Mozilla Firefox\\firefox)\.exe$/i;

function literalList(value, pattern) {
  return value.split(',').every(item => {
    const name = item.trim();
    const literal = /^(['"])([^'"]+)\1$/.exec(name);
    if (pattern === browser && !literal) return false;
    return pattern.test(literal ? literal[2] : name);
  });
}

export function environmentProbe(command) {
  if (command.length > 4096 || /[\r\n\p{Cc}\p{Cf}]/u.test(command)) return false;
  const query = /^Get-Command +(?:-Name +)?(.+?)(?: +-ErrorAction +SilentlyContinue)?$/i.exec(command);
  if (query) return literalList(query[1], toolName);
  const lookup = /^(?:where(?:\.exe)?|command +-v|which) +([^ ]+)$/i.exec(command);
  if (lookup) return toolName.test(lookup[1]);
  const test = /^Test-Path +(?:-LiteralPath +)?(['"])([^'"]+)\1$/i.exec(command);
  if (test) return browser.test(test[2]);

  // Common PDF tool inventory. Match the whole script, including its fixed
  // output expressions. The only variable data are two lists of literals.
  const tools = /^\$tools *= *([^;]+); *foreach *\( *\$t +in +\$tools *\) *\{ *\$c *= *Get-Command +\$t +-ErrorAction +SilentlyContinue *; *if *\( *\$c *\) *\{ *Write-Output +"\$t`t\$\(\$c\.Source\)" *\} *else *\{ *Write-Output +"\$t`tNOT_FOUND" *\} *\} *(?:; *|$)/i.exec(command);
  if (!tools || !literalList(tools[1], toolName)) return false;
  const rest = command.slice(tools[0].length);
  if (!rest) return true;
  const paths = /^\$paths *= *@\( *([^;]+)\) *; *foreach *\( *\$x +in +\$paths *\) *\{ *if *\( *Test-Path +-LiteralPath +\$x *\) *\{ *Write-Output +"EXE`t\$x" *\} *\} *;?$/i.exec(rest);
  return Boolean(paths && literalList(paths[1], browser));
}

// A projection can change how a known tool lookup is displayed, but cannot
// introduce a script block, calculated property, second pipe or redirect.
const toolField = /^(?:Name|Source|Path|Version|CommandType)$/i;
function toolLookup(statement) {
  if (/^Test-Path /i.test(statement)) return environmentProbe(statement);
  if (!/^Get-Command /i.test(statement)) return false;
  const [query, projection, extra] = statement.split('|');
  if (extra !== undefined || !environmentProbe(query.trimEnd())) return false;
  if (projection === undefined) return true;
  const output = projection.trim();
  const expand = /^Select-Object +-ExpandProperty +(\w+)$/i.exec(output);
  if (expand) return toolField.test(expand[1]);
  const projectionType = /^(Format-Table|Format-List|Select-Object) +/i.exec(output);
  if (!projectionType) return false;
  let fields = output.slice(projectionType[0].length);
  if (projectionType[1].toLowerCase() === 'format-table') {
    fields = fields.replace(/^-AutoSize +| +-AutoSize$/i, '');
  }
  return fields.replace(/^-Property +/i, '').split(',').every(field => toolField.test(field.trim()));
}

// These are the four environment entries set to the job folder in worker.mjs.
const tempVariables = new Set(['OPENCODE_TASK_TEMP', 'TEMP', 'TMP', 'TMPDIR']);

// Accept one reference with an optional matching label. Never evaluate PowerShell.
function taskTempQuery(statement) {
  let value = statement.replace(/^(?:Write-Output|Write-Host|echo) +/i, '');
  if (value.startsWith('(') && value.endsWith(')')) value = value.slice(1, -1).trim();

  // 'TEMP=' + $env:TEMP and "TEMP=$env:TEMP" describe the same query.
  const prefix = /^(['"])(\w+) *[:=] *\1 *\+ */.exec(value);
  let label = prefix?.[2];
  if (prefix) value = value.slice(prefix[0].length);
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).trim();
    const inline = /^(\w+) *[:=] */.exec(value);
    if (inline && !label) {
      label = inline[1];
      value = value.slice(inline[0].length);
    }
  }

  const ref = /^\$(?:env:(\w+)|\{env:(\w+)\})$/i.exec(value);
  if (!ref) return false;
  const name = (ref[1] ?? ref[2]).toUpperCase();
  return tempVariables.has(name) && (!label || label.toUpperCase() === name ||
    (name === 'OPENCODE_TASK_TEMP' && label.toUpperCase() === 'TASK_TEMP'));
}

// Bash expansions must be quoted and must consist of exactly one variable.
// Check every printf field against its argument, without interpreting escapes.
function bashTempQuery(statement) {
  const echo = /^echo +"(?:(\w+)=)?(\$\S+)"$/.exec(statement);
  if (echo) return bashTempVariable(echo[2], echo[1]);
  const print = /^printf +(['"])([^'"]+)\1 +(.+)$/.exec(statement);
  if (!print) return false;
  const fields = print[2].replace(/\\n$/, '').split('\\n');
  const args = print[3].split(/ +/);
  return fields.length === args.length && fields.every((field, index) => {
    const format = /^(?:(\w+)=)?%s$/.exec(field);
    const quoted = /^"([^"]+)"$/.exec(args[index]);
    return format && quoted && bashTempVariable(quoted[1], format[1]);
  });
}

function bashTempVariable(value, label) {
  const ref = /^\$(?:(\w+)|\{(\w+)\})$/.exec(value);
  if (!ref) return false;
  const name = ref[1] ?? ref[2];
  return tempVariables.has(name) && (!label || label === name);
}

// These operations still require explicit consent before reuse. Match the
// whole single command, in one project, for one executor and shell only.
const repeatable = /^(?:Get-Location|Get-Date|pwd|git (?:status(?: --short| --porcelain)?|diff(?: --stat| --name-only| --check)?|rev-parse --show-toplevel)|(?:npm|pnpm|yarn) (?:test|run (?:build|test|lint|typecheck|check))|cargo (?:check|test|build)|go test \.\/\.\.\.|dotnet (?:build|test))$/;
export function commandPolicy(call, job, command) {
  if (call.kind !== 'execute' || !command ||
      call.locations?.some(loc => !localPath(loc.path) || !samePath(loc.path, job.workspace))) return;
  const input = call.rawInput;
  if (!input || typeof input !== 'object' || input.command !== command ||
      Object.keys(input).some(key => !['command', 'description', 'reason', 'timeout', 'cwd', 'workdir'].includes(key))) return;
  for (const dir of [input.cwd, input.workdir]) {
    if (dir !== undefined && (!localPath(dir) || !samePath(dir, job.workspace))) return;
  }
  const name = call._meta?.claudeCode?.toolName ?? call.name ?? call.title;
  const tool = typeof name === 'string' && name.toLowerCase();
  if (!['powershell', 'pwsh', 'shell', 'bash'].includes(tool)) return;
  if (environmentProbe(command)) return { automatic: true };
  const powershell = tool === 'powershell' || tool === 'pwsh' ||
    (process.platform === 'win32' && job.engine === 'opencode' && tool === 'shell');
  if (command.length <= 4096 && !/[\p{Cc}\p{Cf}]|[^\S ]/u.test(command)) {
    if (powershell && parseFolderProbe(command, job.workspace, part => toolLookup(part) || taskTempQuery(part))) return { automatic: true };
    if (tool === 'bash' && command.trim().replace(/;$/, '').split(';').every(part => bashTempQuery(part.trim()))) {
      return { automatic: true };
    }
  }
  if (repeatable.test(command)) return { kind: 'execute', value: command, engine: job.engine, tool };
}
