import { executionPrompt } from '../src/delivery-prompt.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { scenario } from './helpers.mjs';
import { createScratch, cleanupScratch } from '../src/jobs.mjs';
import { decidePermission, pendingPermission, permissionController } from '../src/permissions.mjs';
import { commandPolicy as checkCommand } from '../src/command-permissions.mjs';
import { permissionPolicy } from '../src/permission-policy.mjs';
import { normalizePermissionCall } from '../src/permission-adapter.mjs';
import { listRules, rememberRule, revokeRule, withRuleWrite } from '../src/permission-rules.mjs';

const commandPolicy = (call, job, command) => checkCommand(normalizePermissionCall(call, job.engine), job, command);

const windows = { skip: process.platform !== 'win32' && '需要 Windows' };
const environmentProbe = async command => (await commandPolicy({kind:'execute', name:'pwsh', rawInput:{command}}, {}, command))?.automatic === true;
const probe = '$tools = \'python\',\'py\',\'node\',\'msedge\',\'chrome\',\'weasyprint\'; foreach($t in $tools){ $c = Get-Command $t -ErrorAction SilentlyContinue; if($c){ Write-Output "$t`t$($c.Source)" } else { Write-Output "$t`tNOT_FOUND" } }; ' +
  '$paths = @(\'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\',\'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\'); foreach($x in $paths){ if(Test-Path -LiteralPath $x){ Write-Output "EXE`t$x" } }';
test('只自动通过已知工具的字面量查询，完整核对 PowerShell 检测脚本', windows, async () => {
  for (const command of [probe, 'Get-Command python, py, node -ErrorAction SilentlyContinue',
    'where.exe python', 'command -v node', 'Test-Path -LiteralPath "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"']) {
    assert.ok(await environmentProbe(command), command);
    for (const suffix of ['; Remove-Item a', ' | Out-File a', '\nwhoami', ' && npm install', ' > report']) {
      assert.equal(await environmentProbe(command + suffix), false);
    }
  }
  for (const input of ['Get-Command $(whoami)', 'where.exe *', 'Get-Command python; node', 'python --version',
    probe.replace('python', '$(Get-Date)'), probe.replace('$c.Source', '$c.Source; Get-Date'),
    probe.replace('Test-Path', 'Remove-Item'), probe.replace('chrome.exe', 'other.exe')]) {
    assert.equal(await environmentProbe(input), false, input);
  }
});

function session(s, engine, permissionMode = 'smart', workspace = s.workspace) {
  const directory = path.join(s.data, 'jobs', randomUUID());
  fs.mkdirSync(directory, { recursive: true });
  const job = { workspace, engine, permissionMode, directory, stopRequest: path.join(directory, 'stop.request') };
  const controller = permissionController(job, { lifetime: 30_000 });
  const options = ['reject_once', 'allow_always', 'allow_once'].map(kind => ({ kind, optionId: kind }));
  const invoke = async (toolCall, decision, inspect) => {
    const result = controller.request({ toolCall, options }, new AbortController().signal);
    for (let i = 0; i < 1500 && !pendingPermission(directory); i++) {
      if (await Promise.race([result.then(() => true), delay(10, false)])) break;
    }
    const pending = pendingPermission(directory);
    if (decision) {
      assert.ok(pending, 'expected a permission prompt');
      inspect?.(pending);
      if (decision === 'task') assert.ok(pending.reusable);
      if (['always', 'block'].includes(decision)) assert.ok(pending.rule);
      else if (!pending.rule) assert.throws(() => decidePermission(job, { token: pending.token, decision: 'always' }));
      decidePermission(job, { token: pending.token, decision });
    } else assert.equal(pending, undefined);
    return (await result).outcome.optionId;
  };
  return { job, invoke };
}

function shellFor(engine, workspace) {
  return command => engine === 'dsh'
    ? { kind: 'other', title: 'pwsh', rawInput: { command } }
    : engine === 'claude'
      ? { kind: 'execute', title: command, _meta: { claudeCode: { toolName: 'PowerShell' } }, rawInput: { command } }
      : { kind: 'execute', name: 'shell', title: command, locations: [{ path: workspace }], rawInput: { command, cwd: workspace } };
}

const workspaceProbe = dir => `if (Test-Path -LiteralPath '${dir}') { 'DIR_EXISTS'; Get-ChildItem -LiteralPath '${dir}' -Force | Select-Object -ExpandProperty Name } else { 'DIR_MISSING' }; 'OPENCODE_TASK_TEMP=' + $env:OPENCODE_TASK_TEMP; 'TEMP=' + $env:TEMP`;
const folderScript = workspace => "$dir = '<WORK>'; Write-Output (\"DIR_EXISTS=\" + (Test-Path -LiteralPath $dir -PathType Container)); if (Test-Path -LiteralPath $dir) { Get-ChildItem -LiteralPath $dir -Force | Select-Object Name, Length, Mode }; Write-Output (\"TASK_TEMP=\" + $env:OPENCODE_TASK_TEMP); Write-Output (\"TEMP=\" + $env:TEMP)".replace('<WORK>', workspace);
const showTaskTemp = 'Write-Output "OPENCODE_TASK_TEMP=$env:OPENCODE_TASK_TEMP"';
const findPython = 'Get-Command python,py -ErrorAction SilentlyContinue | Format-Table -AutoSize Name,Source';
const inventory = workspace => `Get-ChildItem -Force "${workspace}" | Select-Object Name, Length, LastWriteTime; Write-Output "---"; Get-Command python, py, node, magick, gs, pdftoppm -ErrorAction SilentlyContinue | Select-Object Name, Source; Write-Output "---"; $env:OPENCODE_TASK_TEMP`;
const bashTemp = String.raw`printf 'OPENCODE_TASK_TEMP=%s\n' "$OPENCODE_TASK_TEMP"; printf 'TMP=%s\nTEMP=%s\n' "$TMP" "$TEMP"`;

for (const engine of ['opencode', 'dsh', 'claude']) {
  test(engine + ' 乘法表交付仅信任本次临时文件，目录检查无须匹配标签', windows, async t => {
    const s = scenario(t);
    const { job, invoke } = session(s, engine);
    const shell = shellFor(engine, s.workspace);
    const script = "$p='WORKDIR'; Write-Output \"DIR_EXISTS=$(Test-Path -LiteralPath $p)\"; if (Test-Path -LiteralPath $p) { Get-ChildItem -LiteralPath $p -Force | Select-Object -First 20 Name,Length,Mode }; Write-Output \"TEMP=$env:OPENCODE_TASK_TEMP\"".replace('WORKDIR', s.workspace);
    assert.equal(await invoke(shell(script)), 'allow_once');
    assert.equal(await invoke(shell(script.replace('OPENCODE_TASK_TEMP', 'PATH')), 'deny'), 'reject_once');
    assert.equal(await invoke(shell("$items = @(Get-ChildItem -LiteralPath . -Force); 'COUNT=' + $items.Count; $items | ForEach-Object { $_.FullName }")), 'allow_once');
    job.ticket = path.basename(job.directory);
    job.scratch = path.join(job.directory, 'temp');
    job.scratchOwner = path.join(job.directory, 'temp-owner.json');
    const temp = createScratch(job);
    const list = '$t=$env:OPENCODE_TASK_TEMP; if (Test-Path -LiteralPath $t) { Get-ChildItem -LiteralPath $t -Force | Select-Object -First 10 Name,Length }';
    assert.equal(await invoke(shell(list)), 'allow_once');
    assert.equal(await invoke(shell(list + '; python build.py'), 'deny'), 'reject_once');
    const scriptFile = path.join(temp, 'build.py');
    const write = { kind: 'edit', name: 'write', rawInput: { path: scriptFile, content: 'print(1)' } };
    assert.equal(await invoke(write), 'allow_once');
    fs.writeFileSync(scriptFile, 'print(1)');
    const patch = { kind: 'edit', name: 'edit', locations: [{ path: scriptFile }],
      rawInput: { path: scriptFile, oldString: '1', newString: '2' } };
    assert.equal(await invoke(patch), 'allow_once');
    assert.equal(await invoke({ ...patch, content: [{ type: 'diff', path: scriptFile }] }), 'allow_once');
    assert.equal(await invoke({ ...patch, locations: [{ path: s.workspace }] }, 'deny'), 'reject_once');
    assert.equal(await invoke(write, 'deny'), 'reject_once');
    const file = path.join(temp, 'preview.png');
    const read = p => ({ kind: 'read', name: 'read', rawInput: { path: p } });
    fs.writeFileSync(file, 'preview');
    assert.equal(await invoke(read(file)), 'allow_once');
    const link = path.join(temp, 'alias.png');
    fs.linkSync(file, link);
    assert.equal(await invoke(read(link), 'deny'), 'reject_once');
    fs.unlinkSync(link);
    cleanupScratch(job);
    fs.mkdirSync(temp);
    fs.writeFileSync(file, 'replacement');
    assert.equal(await invoke(read(file), 'deny'), 'reject_once');
    assert.equal(await invoke(shell(list), 'deny'), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 原生语法树按作用范围检查位置参数、分隔符和可执行文件名', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const cmd = inventory(s.workspace);
    const { invoke } = session(s, engine);
    assert.equal(await invoke(shell(cmd)), 'allow_once');
    assert.equal(await invoke(shell(inventory(s.newWorkspace())), 'deny'), 'reject_once');
    assert.equal(await session(s, engine, 'ask').invoke(shell(cmd), 'deny'), 'reject_once');
    assert.equal(await session(s, engine, 'strict').invoke(shell(cmd)), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 按实际路径验证目录变量、条件和文件属性投影', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const request = shell(folderScript(s.workspace));
    const { invoke } = session(s, engine);
    assert.equal(await invoke(request), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(request, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(request), 'reject_once');
    assert.equal(await invoke(shell(folderScript(s.newWorkspace())), 'deny'), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 仅智能模式自动通过带标签的临时目录查询和工具位置表格', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const request = shell(showTaskTemp);
    const { invoke } = session(s, engine);
    const bash = { kind: engine === 'dsh' ? 'other' : 'execute', title: 'Bash', rawInput: { command: bashTemp } };
    assert.equal(await invoke(bash), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(bash, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(bash), 'reject_once');
    assert.equal(await invoke(request), 'allow_once');
    assert.equal(await invoke(shell(findPython)), 'allow_once');
    assert.equal(await invoke(shell(findPython + ' | Set-Content file'), 'deny'), 'reject_once');
    assert.equal(await session(s, engine, 'ask').invoke(shell(findPython), 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(shell(findPython)), 'reject_once');
    assert.equal(await invoke(shell(showTaskTemp + '; Write-Output "TEMP=$env:TEMP"')), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(request, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(request), 'reject_once');
    assert.equal(await invoke(shell(showTaskTemp + '; Write-Output "extra"')), 'allow_once');
    assert.equal(await invoke(shell(showTaskTemp + '; Get-Date'), 'deny'), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 仅智能模式自动通过当前目录文件名和临时目录变量的组合查询', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const command = workspaceProbe(s.workspace);
    const { invoke } = session(s, engine);
    assert.equal(await invoke(shell(command)), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(shell(command), 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(shell(command)), 'reject_once');
    assert.equal(await invoke(shell(workspaceProbe(s.newWorkspace())), 'deny'), 'reject_once');
    assert.equal(await invoke(shell(command + '; Remove-Item file'), 'deny'), 'reject_once');
    const expanded = shell(command);
    expanded.rawInput.sandbox_permissions = 'danger-full-access';
    assert.equal(await invoke(expanded, 'deny'), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });

  test(engine + ' 智能识别环境探测，按命令、项目和执行器复用，可撤销，拒绝优先', windows, async t => {
    const s = scenario(t);
    const shell = shellFor(engine, s.workspace);
    const { invoke } = session(s, engine);
    assert.equal(await invoke(shell('Get-Command python')), 'allow_once');
    const status = shell('git status --short');
    assert.equal(await invoke(status, 'task'), 'allow_once');
    assert.equal(await invoke(status), 'allow_once');
    assert.deepEqual(listRules(s.data), []);
    assert.equal(await session(s, engine).invoke(status, 'always'), 'allow_once');
    const [rule] = listRules(s.data);
    assert.equal(rule.value, 'git status --short');
    assert.equal(rule.engine, engine);
    const next = session(s, engine);
    assert.equal(await next.invoke(status), 'allow_once');
    assert.equal(await next.invoke(shell('git status'), 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'ask').invoke(status, 'once'), 'allow_once');
    assert.equal(await session(s, engine, 'strict').invoke(status), 'reject_once');
    assert.equal(await session(s, engine, 'smart', s.newWorkspace()).invoke(status, 'deny'), 'reject_once');
    assert.equal(await session(s, engine === 'claude' ? 'opencode' : 'claude').invoke(status, 'deny'), 'reject_once');
    revokeRule(s.data, rule.id);
    assert.equal(await next.invoke(status, 'block'), 'reject_once');
    assert.equal(await invoke(status), 'reject_once');
    assert.equal(listRules(s.data)[0].effect, 'deny');
    for (const command of ['npm install', 'Remove-Item file', 'Get-Location; Get-Date', 'git status >> test']) {
      assert.equal(await commandPolicy(shell(command), next.job, command), undefined);
      assert.equal(await next.invoke(shell(command), 'deny'), 'reject_once');
    }
    const escalation = shell('Get-Command python');
    escalation.rawInput.sandbox_permissions = 'danger-full-access';
    assert.equal(await next.invoke(escalation, 'deny'), 'reject_once');
  });
}

test('临时目录标签可不同，仅允许固定变量，表达式、其他变量和额外操作不自动通过', windows, async () => {
  const job = { engine: 'claude' };
  const shell = shellFor(job.engine);
  const automatic = async command => (await commandPolicy(shell(command), job, command))?.automatic === true;
  for (const name of ['OPENCODE_TASK_TEMP', 'TEMP', 'TMP', 'TMPDIR']) {
    const variable = '$env:' + name;
    const braced = '${env:' + name + '}';
    for (const command of [
      variable, braced, '"' + variable + '"', 'Write-Output "' + name + '=' + variable + '"',
      'Write-Output "' + name + ': ' + braced + '"', 'Write-Output (' + variable + ')',
      'Write-Host "' + name + ' = ' + variable + '"', 'echo "' + variable + '"',
      'Write-Output ("' + name + '=" + ' + variable + ')',
    ]) assert.equal(await automatic(command), true, command);
  }
  for (const command of [
    'Write-Output "TEMP=$env:PATH"',
    'Write-Output "TEMP=${env:TEMP_EXTRA}"', 'Write-Output "TEMP=$env:TEMP$env:HOME"',
    'Write-Output "TEMP=$($env:TEMP)"', 'Write-Output "TEMP=$env:TEMP$(Get-Date)"',
    'Write-Output "TEMP=$env:TEMP`n"', 'Write-Output (Get-Date)', 'Write-Output $env:TEMP.Length',
    'Write-Output "TEMP=$env:TEMP" -NoEnumerate', showTaskTemp + ' > file',
    showTaskTemp + '; Get-ChildItem Env:', showTaskTemp + ' | Set-Content file',
    showTaskTemp + '\nWrite-Output $env:USERPROFILE', showTaskTemp + '; python build_99.py',
  ]) assert.equal(await automatic(command), false, command);
});

test('Bash 临时路径只能输出带引号的指定变量，校验每个格式和对应参数', windows, async () => {
  const job = { engine: 'claude' };
  const automatic = async command => (await commandPolicy({ kind: 'execute', _meta: { claudeCode: { toolName: 'Bash' } },
    rawInput: { command } }, job, command))?.automatic === true;
  for (const command of [bashTemp, 'echo "${TMPDIR}"', 'echo "TEMP=$TEMP"; echo "$TMP"',
    'printf "%s" "${OPENCODE_TASK_TEMP}"',
  ]) assert.equal(await automatic(command), true, command);
  for (const command of [
    bashTemp.replace('$TEMP', '$HOME'), bashTemp.replace('$TMP', '$TEMP'), bashTemp.replace('%s', '%b'),
    bashTemp.replace('"$TMP"', '$TMP'), bashTemp.replace('$TMP', '$(pwd)'), bashTemp + ' > tmp.txt',
    bashTemp + '; pwd', bashTemp + ' | tee output', 'echo "${TEMP:-other}"', 'echo "$TMP" && date',
    'echo "$TEMP$HOME"', 'echo "$tmp"', 'printf "%s" "$TEMP" "$TMP"', 'printf "%s%s" "$TEMP"',
  ]) assert.equal(await automatic(command), false, command);
  assert.equal(await commandPolicy(shellFor('claude')(bashTemp), job, bashTemp), undefined);
});

test('工具位置查询仅可选择已知输出字段，拒绝计算属性、重定向或多余管道', windows, async () => {
  const job = { engine: 'claude' };
  const shell = shellFor(job.engine);
  const automatic = async command => (await commandPolicy(shell(command), job, command))?.automatic === true;
  for (const command of [findPython, showTaskTemp + '; ' + findPython,
    'Get-Command python | Select-Object -ExpandProperty Source',
    'Get-Command py | Format-Table Name, Version -AutoSize',
    'Get-Command node | Format-List -Property Name,Path',
  ]) assert.equal(await automatic(command), true, command);
  for (const command of [
    findPython.replace('python,py', '*'), findPython.replace('python,py', '$(Get-Date)'),
    findPython.replace('Name,Source', 'Name,Definition'), findPython + ' | Out-File report.txt',
    findPython.replace('Name,Source', '@{Expression={Get-Date}}'), findPython + ' > report.txt',
    findPython + '; python build_99.py', 'Get-Command python | Select-Object -ExpandProperty *',
    'Get-Command python | Select-Object -Property Name -AutoSize', 'Get-Command py |',
  ]) assert.equal(await automatic(command), false, command);
  assert.equal(await commandPolicy({kind: 'execute', name: 'bash', rawInput: {command: findPython}}, job, findPython), undefined);
});

test('独立目录查询和组合探测仅允许固定命令、当前目录和任务临时变量', windows, async t => {
  const s = scenario(t);
  const { workspace } = s;
  const job = { workspace, engine: 'opencode' };
  const shell = shellFor(job.engine, workspace);
  const check = `Test-Path -LiteralPath '${workspace}' -PathType Container`;
  const list = `Get-ChildItem -LiteralPath '${workspace}' -Force -Name`;
  const queries = [check, list, 'Get-Command python', '$env:TEMP', 'Write-Output $env:OPENCODE_TASK_TEMP'];
  const combined = queries.join('; ');
  for (const command of [...queries, combined]) {
    assert.equal((await commandPolicy(shell(command), job, command))?.automatic, true, command);
  }
  for (const command of [
    combined.replace(list, list.replace(workspace, s.newWorkspace())),
    combined.replace('python', '$(Get-Date)'),
    combined.replace('Get-Command python', 'which python'),
    combined.replace(' -Name', ''),
    combined.replace('$env:TEMP', '$env:TEMP; $env:USERPROFILE'),
    combined + '; python build_99.py',
    list + ' | Set-Content listing.txt',
  ]) assert.equal(await commandPolicy(shell(command), job, command), undefined, command);
});

test('目录语法解析核对所有分支、参数和管道，不执行表达式或信任未绑定变量', windows, async t => {
  const s = scenario(t);
  const job = { workspace: s.workspace, engine: 'claude' };
  const shell = shellFor(job.engine);
  const automatic = async cmd => (await commandPolicy(shell(cmd), job, cmd))?.automatic === true;
  const script = folderScript(s.workspace);
  assert.ok(await automatic(script.replaceAll('$dir', '$folder').replace('Name, Length, Mode', '-Property Mode,Name')));
  assert.ok(await automatic(script.replace('-LiteralPath $dir -Force', '-Force -LiteralPath $DIR')));
  for (const unsafe of [
    script.replace('Name, Length, Mode', 'Name, Target'), script.replace('-Force', '-Recurse'),
    script.replace('-Force', '-Force -LiteralPath $dir'), script.replace('Length', '@{Expression={Get-Date}}'),
    script.replace('Get-ChildItem -LiteralPath $dir', 'Get-ChildItem -LiteralPath $other'),
    script.replace('};', '} else { Remove-Item file };'), script.replace('};', '} else { Get-Content file };'),
    script.replaceAll('$dir', '$env:PATH'), script.replaceAll('$dir', '$global:target'),
    script.replace('= ', '= $(Get-Location) + '), script.replace(';', "; $dir = 'C:\\';"),
    script.replace(';', '; $dir = $dir;'), script.replace('-Force', '-Force > output'),
    script + '; & python', script + '; Write-Output $env:PATH',
  ]) assert.equal(await automatic(unsafe), false, unsafe);
});

test('目录探测逐条核对两个路径、变量、管道和工具，越界或混入其他操作不可自动授权', windows, async t => {
  const s = scenario(t);
  const { workspace } = s;
  const job = { workspace, engine: 'claude' };
  const shell = shellFor(job.engine, workspace);
  const command = workspaceProbe(workspace);
  const external = s.newWorkspace();
  const junction = path.join(workspace, 'outside');
  fs.symlinkSync(external, junction, 'junction');
  for (const unsafe of [
    command.replace(workspace, external),
    command.replace(`Get-ChildItem -LiteralPath '${workspace}'`, `Get-ChildItem -LiteralPath '${external}'`),
    workspaceProbe(workspace + '\\..'), workspaceProbe(junction),
    command.replace(`'${workspace}'`, `"${workspace}$(Get-Date)"`),
    command.replace('-Force', '-Recurse -Force'),
    command.replace('Select-Object', 'Out-File names; Select-Object'),
    command.replace("'DIR_MISSING'", "'DIR_MISSING'; npm install"),
    command.replace('$env:TEMP', '$env:PATH'),
    command + ' > listing.txt', command + '\nGet-Content file',
  ]) assert.equal(await commandPolicy(shell(unsafe), job, unsafe), undefined, unsafe);
  assert.equal(await commandPolicy({ kind: 'execute', name: 'bash', rawInput: { command } }, job, command), undefined);
});

function scriptSession(s, engine, mode) {
  const { job, invoke } = session(s, engine, mode);
  job.ticket = path.basename(job.directory);
  job.scratch = path.join(job.directory, 'temp');
  job.scratchOwner = path.join(job.directory, 'temp-owner.json');
  const file = path.join(createScratch(job), '生成 99.py');
  const shell = shellFor(engine, job.workspace);
  const command = 'python -X utf8 "' + file + '"';
  const write = content => engine === 'claude'
    ? { kind: 'edit', title: file, _meta: { claudeCode: { toolName: 'Write' } }, rawInput: { file_path: file, content } }
    : engine === 'dsh' ? { kind: 'other', title: 'write_file', rawInput: { path: file, content } }
    : { kind: 'edit', name: 'write', rawInput: { filePath: file, content }, locations: [{ path: file }] };
  return { job, invoke, file, shell, command, write };
}

for (const engine of ['opencode', 'dsh', 'claude']) {
  test(engine + ' 本次任务允许独立于项目，重复运行只认同一脚本版本，覆盖与运行分开', windows, async t => {
    const s = scenario(t);
    const { job, file, invoke, shell, command, write } = scriptSession(s, engine);
    const check = scope => pending => {
      assert.equal(pending.reusable, true);
      assert.equal(pending.taskScope, scope);
      assert.equal(pending.scriptPath, file);
      assert.equal(pending.rule, undefined);
      for (const decision of ['always', 'block']) {
        assert.throws(() => decidePermission(job, { token: pending.token, decision }));
      }
    };
    assert.equal(await invoke(write('print(1)')), 'allow_once');
    fs.writeFileSync(file, 'print(1)');
    assert.equal(await invoke(shell(command), 'once', check('script')), 'allow_once');
    assert.equal(await invoke(shell(command), 'task', check('script')), 'allow_once');
    assert.equal(await invoke(shell(command)), 'allow_once');
    if (engine === 'dsh') {
      const timed = shell(command);
      Object.assign(timed.rawInput, { description: 'Run PDF script', timeoutMs: 120000 });
      assert.equal(await invoke(timed), 'allow_once');
      timed.rawInput.timeout = 60;
      assert.equal(await invoke(timed, 'deny', p => assert.equal(p.reusable, false)), 'reject_once');
    }
    assert.equal(await invoke(shell(command.replace('python', 'py')), 'deny', check('script')), 'reject_once');
    assert.equal(await invoke(write('print(2)'), 'task', check('overwrite')), 'allow_once');
    fs.writeFileSync(file, 'print(2)');
    assert.equal(await invoke(write('print(3)')), 'allow_once');
    assert.equal(await invoke(shell(command), 'task', check('script')), 'allow_once');
    fs.writeFileSync(file, 'print(3)');
    assert.equal(await invoke(shell(command), 'task', check('script')), 'allow_once');
    const saved = file + '.old';
    fs.renameSync(file, saved);
    fs.copyFileSync(saved, file);
    assert.equal(await invoke(shell(command), 'deny', check('script')), 'reject_once');
    assert.equal(await invoke(write('print(4)'), 'deny'), 'reject_once');
    const next = scriptSession(s, engine);
    assert.equal(await next.invoke(shell(command), 'deny', p => assert.equal(p.reusable, false)), 'reject_once');
    assert.deepEqual(listRules(s.data), []);
  });
}

test('PowerShell 退出码回显属于完整命令，按原样复用且不接受其他附加操作', windows, async t => {
  const s = scenario(t);
  const { file, invoke, shell, command } = scriptSession(s, 'claude');
  fs.writeFileSync(file, 'print(1)');
  const report = '; "EXIT=$LASTEXITCODE"';
  const alternate = '; Write-Output ("EXIT_CODE=" + $LASTEXITCODE)';
  assert.equal(await invoke(shell(command + report), 'task'), 'allow_once');
  assert.equal(await invoke(shell(command + report)), 'allow_once');
  assert.equal(await invoke(shell(command + alternate), 'task'), 'allow_once');
  assert.equal(await invoke(shell(command + '; exit $LASTEXITCODE'), 'task'), 'allow_once');
  assert.equal(await invoke(shell(command), 'deny'), 'reject_once');
  for (const suffix of [report + '; Get-Date', report + ' > status.txt', '; "EXIT=$env:TEMP"', '; "$(Get-Date)"']) {
    assert.equal(await invoke(shell(command + suffix), 'deny', p => assert.equal(p.reusable, false)), 'reject_once');
  }
  const bash = { kind: 'execute', name: 'bash', rawInput: { command: command + report } };
  assert.equal(await invoke(bash, 'deny', p => assert.equal(p.reusable, false)), 'reject_once');
});

test('PowerShell 可使用 PATH 中的 Python 绝对路径，其他同名程序不复用', windows, async t => {
  const s = scenario(t);
  const { file, invoke, shell } = scriptSession(s, 'claude');
  fs.writeFileSync(file, 'print(1)');
  const dir = path.join(s.workspace, 'Python 3');
  fs.mkdirSync(dir);
  const exe = path.join(dir, 'python.exe');
  fs.writeFileSync(exe, '');
  const command = "& '" + exe + "' -X utf8 '" + file + "'; \"EXIT=$LASTEXITCODE\"";
  const previous = process.env.PATH;
  try {
    process.env.PATH = dir;
    assert.equal(await invoke(shell(command), 'task'), 'allow_once');
    assert.equal(await invoke(shell(command)), 'allow_once');
    process.env.PATH = s.workspace;
    assert.equal(await invoke(shell(command), 'deny', p => assert.equal(p.reusable, false)), 'reject_once');
  } finally { process.env.PATH = previous; }
});

test('等待确认期间临时脚本变化使旧许可失效，手动模式、混合命令和多链接文件不提供任务复用', windows, async t => {
  const s = scenario(t);
  const { job, invoke, file, shell, command } = scriptSession(s, 'claude');
  fs.writeFileSync(file, 'print(1)');
  assert.equal(await invoke(shell(command), 'task', () => fs.writeFileSync(file, 'print(2)')), 'reject_once');
  assert.equal(await invoke(shell(command), 'task'), 'allow_once');
  const once = p => {
    assert.equal(p.reusable, false);
    assert.equal(p.rule, undefined);
    assert.equal(p.taskScope, undefined);
    assert.throws(() => decidePermission(job, { token: p.token, decision: 'task' }));
  };
  for (const variant of [command + ' --extra', command + '; Get-Date', command + ' | Out-String',
    'python -c "print(1)"', command.replace(file, path.join(s.workspace, 'build.py'))]) {
    assert.equal(await invoke(shell(variant), 'deny', once), 'reject_once');
  }
  const expanded = shell(command);
  expanded.rawInput.sandbox_permissions = 'require_escalated';
  assert.equal(await invoke(expanded, 'deny', once), 'reject_once');
  fs.linkSync(file, path.join(job.scratch, 'alternate.py'));
  assert.equal(await invoke(shell(command), 'deny', once), 'reject_once');
  const ask = scriptSession(s, 'claude', 'ask');
  fs.writeFileSync(ask.file, 'print(1)');
  assert.equal(await ask.invoke(ask.shell(ask.command), 'deny', p => assert.equal(p.reusable, false)), 'reject_once');
  const strict = scriptSession(s, 'dsh', 'strict');
  fs.writeFileSync(strict.file, 'print(1)');
  assert.equal(await strict.invoke(strict.shell(strict.command)), 'reject_once');
});

test('智能模式仅自动新建任务自己的临时脚本及已确认交付文件，不授权运行、覆盖或跨任务访问', windows, async t => {
  const s = scenario(t);
  const { job, invoke } = session(s, 'claude');
  const prepare = job => {
    job.ticket = path.basename(job.directory);
    job.scratch = path.join(job.directory, 'temp');
    job.scratchOwner = path.join(job.directory, 'temp-owner.json');
    return path.join(createScratch(job), 'build_99.py');
  };
  const file = prepare(job);
  const make = name => ({ kind: 'edit', name: 'Write', title: 'Write ' + name,
    rawInput: { file_path: name, content: 'print(99)' }, locations: [{ path: name }],
    content: [{ type: 'diff', oldText: null, newText: 'print(99)', path: name }] });
  assert.equal(await invoke(make(file)), 'allow_once');
  const out = path.join(s.workspace, '99乘法表.pdf');
  job.realTargets = [out];
  assert.equal(await invoke(make(out)), 'allow_once');
  fs.writeFileSync(out, 'original');
  assert.equal(await invoke(make(out), 'deny'), 'reject_once');
  assert.equal(await invoke(make(path.join(s.workspace, 'other.pdf')), 'deny'), 'reject_once');
  assert.equal(await invoke(make(prepare(session(s, 'claude').job)), 'deny'), 'reject_once');
  assert.equal(await invoke({ kind: 'execute', name: 'PowerShell', rawInput: { command: 'python ' + file } }, 'deny'), 'reject_once');
  const expanded = make(file);
  expanded.rawInput.sandbox_permissions = 'danger-full-access';
  assert.equal(await invoke(expanded, 'deny'), 'reject_once');
  fs.writeFileSync(file, 'original');
  const edit = (filePath, extra = {}) => ({ kind: 'edit', name: 'edit',
    rawInput: { filePath, oldString: 'original', newString: 'updated', ...extra } });
  assert.equal(await invoke(edit(file)), 'allow_once');
  assert.equal(await invoke(edit(out), 'deny'), 'reject_once');
  assert.equal(await invoke(edit(file, { command: 'python' }), 'deny'), 'reject_once');
  const other = path.join(job.scratch, 'other.py');
  fs.writeFileSync(other, 'original');
  assert.equal(await invoke(edit(other), 'deny'), 'reject_once');
  fs.linkSync(file, path.join(job.scratch, 'hardlink.py'));
  assert.equal(await invoke(edit(file), 'deny'), 'reject_once');
  assert.equal(await invoke(make(file), 'deny'), 'reject_once');
  cleanupScratch(job);
  fs.mkdirSync(job.scratch);
  assert.equal(await invoke(make(file), 'deny'), 'reject_once');
  const ask = session(s, 'claude', 'ask');
  assert.equal(await ask.invoke(make(prepare(ask.job)), 'deny'), 'reject_once');
  const strict = session(s, 'claude', 'strict');
  assert.equal(await strict.invoke(make(prepare(strict.job))), 'reject_once');
  assert.deepEqual(listRules(s.data), []);
});

test('目录授权不越界，已拒绝文件优先，撤销立即生效', windows, async t => {
  const s = scenario(t);
  const folder = s.newWorkspace();
  const other = s.newWorkspace();
  const file = path.join(folder, 'input.txt');
  const external = path.join(other, 'external.txt');
  const secret = path.join(folder, '.env');
  for (const f of [file, external, secret]) fs.writeFileSync(f, 'example');
  const link = path.join(folder, 'outside');
  fs.symlinkSync(other, link, 'junction');
  const call = name => ({ kind: 'read', rawInput: { path: name } });
  const { invoke } = session(s, 'claude');
  const id = rememberRule(s.data, s.workspace, { kind: 'directory', value: folder }, 'allow');
  assert.equal(await invoke(call(file)), 'allow_once');
  assert.equal(await invoke(call(secret), 'deny'), 'reject_once');
  assert.equal(await invoke(call(path.join(link, 'external.txt')), 'deny'), 'reject_once');
  const block = rememberRule(s.data, s.workspace, { kind: 'read', value: file }, 'deny');
  assert.equal(await invoke(call(file)), 'reject_once');
  revokeRule(s.data, block);
  revokeRule(s.data, id);
  assert.equal(await invoke(call(file), 'always'), 'allow_once');
  assert.equal(await session(s, 'opencode').invoke(call(file)), 'allow_once');
  assert.equal(await session(s, 'dsh', 'ask').invoke(call(file), 'deny'), 'reject_once');
});

test('等待另一个窗口保存规则期间取消，不能留下项目授权', windows, async t => {
  const s = scenario(t);
  const { job } = session(s, 'claude');
  const command = 'git status';
  const raw = shellFor(job.engine, job.workspace)(command);
  const call = normalizePermissionCall(raw, job.engine);
  let active = true;
  const pending = await permissionPolicy(job)(call, { command }, () => active);
  assert.equal(pending.action, 'ask');
  assert.equal(pending.rule.value, command);
  let result;
  await withRuleWrite(s.data, async () => {
    result = pending.confirm('always', Date.now() + 30_000);
    active = false;
  });
  assert.notEqual((await result).action, 'allow');
  assert.deepEqual(listRules(s.data), []);
});

test('并行记住相同授权只生成一条规则，撤销旧编号不会影响后续授权', windows, async t => {
  const s = scenario(t);
  const target = { kind: 'directory', value: s.newWorkspace() };
  const remember = () => withRuleWrite(s.data, () => rememberRule(s.data, s.workspace, target, 'allow'));
  const created = await Promise.all([remember(), remember(), remember()]);
  assert.equal(created.filter(Boolean).length, 1);
  const [rule] = listRules(s.data);
  revokeRule(s.data, rule.id);
  const fresh = await remember();
  revokeRule(s.data, rule.id);
  assert.deepEqual(listRules(s.data).map(item => item.id), [fresh]);
});

test('确认卡只能记住本次明确展示并勾选的输入，管理页可查可撤销', windows, async t => {
  const s = scenario(t);
  const dest = s.newWorkspace();
  const input = path.join(s.workspace, 'source.txt');
  fs.writeFileSync(input, 'source');
  const a = await s.start();
  await a.settings({ enabled: true });
  const prepare = async () => {
    const pending = await a.rawCall('execute_plan', { workspace: s.workspace, requestId: randomUUID(),
      suggestedWorkspace: dest, plan: { goal: '读取输入', inputPaths: [input], steps: ['读取文件'] } });
    return a.status(pending.structuredContent.ticket);
  };
  const { ticket, choice } = await prepare();
  const { initial, suggestedReads } = choice.access;
  assert.deepEqual(suggestedReads, [{ path: input, directory: false }]);
  const launch = access => a.rawCall('execution_choice', { ticket, token: choice.token, action: 'confirm',
    selection: initial.defaults[initial.engine], access: { workspace: dest, permissionMode: 'smart', rememberReads: true, ...access } });
  const list = extra => a.rawCall('permission_rules', { panel: a.panel, action: 'list', ...extra });
  assert.ok((await list({ panel: randomUUID() })).isError);
  assert.ok((await launch({ readPaths: [s.workspace], readPreview: [{ path: s.workspace, directory: true }] })).isError);
  assert.deepEqual((await list()).structuredContent.rules, []);
  const result = await launch({ readPaths: [input], readPreview: suggestedReads });
  assert.ok(!result.isError, result.content[0].text);
  await a.until(ticket, 'done');
  const [rule] = (await list()).structuredContent.rules;
  assert.equal(rule.workspace, dest);
  assert.equal(rule.value, input);
  assert.equal((await prepare()).choice.access.suggestedReads[0].remembered, true);
  assert.ok((await list({ action: 'revoke', id: '../bad' })).isError);
  assert.deepEqual((await list({ action: 'revoke', id: rule.id })).structuredContent.rules, []);
});

test('真实生成的只读脚本逐节点核查，分析过程不运行输入', windows, async t => {
  const s = scenario(t);
  const job = { engine: 'claude', workspace: s.workspace };
  const shell = shellFor(job.engine, job.workspace);
  const ok = async text => (await commandPolicy(shell(text), job, text))?.automatic === true;
  const loop = "$here = (Get-Location).Path\n\"CWD: $here\"\n\"=== FIRST-LEVEL ENTRIES (Mode | Bytes | Name) ===\"\nGet-ChildItem -LiteralPath $here -Force | ForEach-Object {\n  if ($_.PSIsContainer) { \"{0}`t{1}`t{2}\" -f $_.Mode, '<DIR>', $_.Name }\n  else { \"{0}`t{1}`t{2}\" -f $_.Mode, $_.Length, $_.Name }\n}\n\"=== TOOL LOOKUP (locate only, not executed) ===\"\nforeach ($n in 'python','py','node','magick','gs','pdftoppm') {\n  $found = @(Get-Command -Name $n -ErrorAction SilentlyContinue)\n  if ($found.Count -gt 0) {\n    $desc = ($found | ForEach-Object { \"$($_.CommandType):$($_.Source)\" }) -join '; '\n    \"$n => FOUND ($($found.Count)) $desc\"\n  } else {\n    \"$n => NOT FOUND\"\n  }\n}\n\"=== ENV ===\"\nif (Test-Path -LiteralPath 'Env:OPENCODE_TASK_TEMP') { \"OPENCODE_TASK_TEMP=$env:OPENCODE_TASK_TEMP\" } else { 'OPENCODE_TASK_TEMP is not set' }";
  const calculated = "$p = (Get-Location).Path; [pscustomobject]@{ Exists = (Test-Path -LiteralPath $p); Path = $p; TEMP = $env:TEMP } | Format-List; Get-ChildItem -LiteralPath $p -Force | Select-Object Name, @{n='SizeBytes';e={ if ($_.PSIsContainer) { '<DIR>' } else { $_.Length } }}, LastWriteTime | Format-Table -AutoSize";
  assert.ok(await ok(loop));
  assert.ok(await ok(calculated));
  const tempAlias = "$v = $env:OPENCODE_TASK_TEMP; if ($null -eq $v) { 'OPENCODE_TASK_TEMP=<not set>' } else { \"OPENCODE_TASK_TEMP=$v\" }";
  assert.ok(await ok(tempAlias));
  const tempEntry = "Get-Item Env:OPENCODE_TASK_TEMP -ErrorAction SilentlyContinue | ForEach-Object { $_.Value }";
  const summary = "Get-ChildItem -LiteralPath $PWD.ProviderPath -Force -ErrorAction Stop | ForEach-Object { $kind = if ($_.PSIsContainer) { 'DIR' } else { 'FILE' }; ($kind + \"`t\" + $_.Name + \"`t\" + $_.Length + \"`t\" + $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')) } | ConvertTo-Json";
  assert.ok(await ok("if ([string]::IsNullOrEmpty($env:OPENCODE_TASK_TEMP)) { 'OPENCODE_TASK_TEMP: <not set>' } else { 'OPENCODE_TASK_TEMP: ' + $env:OPENCODE_TASK_TEMP }"));
  assert.ok(await ok("'python','py','node','magick','gs','pdftoppm' | ForEach-Object { $c = Get-Command -Name $_ -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { [PSCustomObject]@{Cmd=$_; Found=$true; Path=$c.Path} } else { [PSCustomObject]@{Cmd=$_; Found=$false; Path=$null} } } | Format-Table -AutoSize | Out-String -Width 4096"));
  assert.ok(await ok("$d = Get-Item -LiteralPath . -Force; $d | Select-Object Name, FullName, PSIsContainer; Get-ChildItem -LiteralPath . -Force | Select-Object Name, Length, LastWriteTime, PSIsContainer; Write-Output ('TEMP=' + $env:TEMP); Write-Output ('TMP=' + $env:TMP)"));
  assert.ok(!await ok('Get-Item -LiteralPath .. -Force'));
  assert.ok(await ok(tempEntry));
  assert.ok(await ok(summary));
  assert.ok(!await ok(tempEntry.replace('OPENCODE_TASK_TEMP', 'PATH')));
  assert.ok(!await ok('Get-Command python | ConvertTo-Json'));
  assert.ok(await ok(tempAlias.replace("$env:OPENCODE_TASK_TEMP", "$env:TEMP")));
  const sentinel = path.join(s.workspace, 'must-not-exist.txt');
  for (const cmd of [
    loop.replace('$_' + '.Length', '$(Get-Content file)'),
    loop.replace('python', '../python'), loop.replace('$found.Count', '$env:PATH'),
    calculated.replace('$_' + '.Length', 'Remove-Item file'),
    'if ($true) { "ok" } else { Get-Content file }',
    'Get-Command *', 'Get-Command python | Out-File test.txt',
    'Get-ChildItem .. | Select-Object Name', 'Get-ChildItem -Recurse | Select-Object Name',
    'Get-ChildItem . | ForEach-Object { $_.Delete() }',
    'Write-Output "unterminated', 'Write-Output "---" > marker',
    'Write-Output "$(Set-Content -LiteralPath \'' + sentinel + '\' -Value touched)"',
    'Write-Output $env:USERPROFILE', '$env:TEMP = "x"', 'Get-Command python; python --version',
    'Get-Command logo; Start-Process logo', 'Get-Command node; node app.js',
    'Get-Command tool; ' + ' '.repeat(4100),
  ]) assert.equal(await ok(cmd), false, cmd);
  assert.equal(fs.existsSync(sentinel), false);
});

test('PDF 执行提示只用于允许脚本的指定交付，保留原始计划和 Harness 目录边界', () => {
  const job = { scratch: 'scratch-dir', realTargets: ['report.PDF'], engine: 'dsh' };
  const plan = 'test plan';
  const prompt = executionPrompt(job, plan);
  assert.ok(prompt.startsWith(plan + '\n'));
  assert.ok(prompt.includes(job.scratch) && prompt.includes('内存') && prompt.includes('Harness'));
  assert.ok(!executionPrompt({ ...job, noTestCode: true }, plan).includes(job.scratch));
  assert.ok(!executionPrompt({ ...job, realTargets: ['report.pdf.txt'] }, plan).includes(job.scratch));
});
