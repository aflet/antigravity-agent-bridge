import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';

// Fixed parser program. User input only enters ParseInput as UTF-8 data on
// stdin. No Invoke-Expression, dot sourcing, file lookup or script evaluation.
const program = String.raw`
$ErrorActionPreference = 'Stop'
$utf = [Text.Encoding]::UTF8
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $text = $utf.GetString([Convert]::FromBase64String($line))
    $errors = $null
    $tokens = $null
    $tree = [Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors)
    if ($errors.Count -or $tree.ScriptRequirements -or $tokens.Count -gt 512) { throw 'unsupported' }
    $ids = @{}
    $rows = foreach ($n in $tree.FindAll({$true},$true)) {
      $kind = $n.GetType().Name -replace 'Ast$',''
      $ids[$n] = $ids.Count
      $parent = if ($n.Parent) { $ids[$n.Parent] } else { -1 }
      $meta = switch ($kind) {
        'StringConstantExpression' { $n.Value }
        'Command' { [string]$n.InvocationOperator }
        'BinaryExpression' { [string]$n.Operator }
        'AssignmentStatement' { [string]$n.Operator }
        'NamedBlock' { [string]$n.BlockKind }
      }
      $data = [Convert]::ToBase64String($utf.GetBytes(('' + $meta)))
      @($kind,$parent,$n.Extent.StartOffset,$n.Extent.EndOffset,$data) -join ','
    }
    [Console]::WriteLine(($rows -join ';'))
  } catch { [Console]::WriteLine('-') }
}`;

// One short-lived helper per worker. Serialize requests and discard the
// process on any timeout/protocol failure so replies cannot cross requests.
let active;
let tail = Promise.resolve();
function start() {
  const cwd = path.join(process.env.SystemRoot, 'System32');
  const child = spawn(path.join(cwd, 'WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(program, 'utf16le').toString('base64')],
    { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
        TEMP: process.env.TEMP, TMP: process.env.TMP, LOCALAPPDATA: process.env.LOCALAPPDATA,
        USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA,
        PATH: cwd, PSModulePath: path.join(cwd, 'WindowsPowerShell/v1.0/Modules') } });
  const lines = createInterface({ input: child.stdout });
  const helper = { child, lines };
  const stop = () => {
    if (active === helper) active = undefined;
    clearTimeout(helper.idle);
    helper.finish?.();
    if (!child.killed && child.exitCode === null) child.kill();
  };
  helper.stop = stop;
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.on('exit', stop);
  lines.on('line', line => helper.finish?.(line));
  return helper;
}

async function parse(source) {
  const helper = active ??= start();
  clearTimeout(helper.idle);
  const reply = await new Promise(resolve => {
    const timer = setTimeout(helper.stop, 12000);
    helper.finish = line => {
      clearTimeout(timer);
      helper.finish = null;
      resolve(line);
    };
    helper.child.stdin.write(Buffer.from(source).toString('base64') + '\n');
  });
  if (!reply) return;
  helper.idle = setTimeout(helper.stop, 2500);
  if (reply === '-') return;
  // Avoid PowerShell cmdlets and module discovery on cold Windows hosts.
  const nodes = [];
  for (const row of reply.split(';')) {
    const [, kind, parent, from, to, data] = /^([A-Za-z]+),(-?\d+),(\d+),(\d+),([A-Za-z0-9+/]*={0,2})$/.exec(row);
    if (+from > +to || +to > source.length || (!nodes.length && parent !== '-1')) return;
    const meta = Buffer.from(data, 'base64').toString();
    const node = { kind, meta, text: source.slice(from, to), children: [] };
    if (nodes.length) nodes[parent].children.push(node);
    nodes.push(node);
  }
  return nodes[0];
}

export function parsePowerShell(source) {
  if (process.platform !== 'win32' || !source || source.length > 4096 ||
      /[\p{Cf}\0]|[\p{Cc}&&[^\n\r\t]]/v.test(source)) return;
  const result = tail.then(() => parse(source)).catch(() => undefined);
  tail = result.then(() => {});
  return result;
}
