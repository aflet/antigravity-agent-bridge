import { ownsScratch } from './jobs.mjs';
import { findCli } from './cli.mjs';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { bashReadOnlyProbe } from './bash-probe.mjs';
import { powershellProbe } from './powershell-probe.mjs';
import { localPath, within } from './working-paths.mjs';

// Only literal executable lookups. Never execute a binary to discover its
// version and never infer safety from a tool's title or description.
const toolName = /^(?:python(?:3)?|py|node|npm|npx|pwsh|powershell|git|java|dotnet|gcc|clang|make|cmake|pandoc|weasyprint|wkhtmltopdf|soffice|msedge|chrome|firefox|magick|ffmpeg)(?:\.exe)?$/i;
// These are the four environment entries set to the job folder in worker.mjs.
const tempVariables = new Set(['OPENCODE_TASK_TEMP', 'TEMP', 'TMP', 'TMPDIR']);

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

// Some PowerShell clients append a fixed exit-code report. Match it in
// full and keep it in the grant key. Never ignore other trailing statements.
const exitReport = /^; *(?:(?:exit +)?\$LASTEXITCODE|(?:Write-Output +)?"EXIT(?:_?CODE)?=\$LASTEXITCODE"|Write-Output +\("EXIT(?:_?CODE)?=" *\+ *\$LASTEXITCODE\))$/i;
function pythonScript(command, powerShell) {
  const prefix = /^(?:python3?|py)(?:\.exe)? +/.exec(command);
  const explicit = powerShell && /^& +(?:"([^"]+)"|'([^']+)') +/.exec(command);
  if (!prefix) {
    if (!explicit) return;
    const exe = explicit[1] ?? explicit[2];
    if (!localPath(exe) || !/^[\p{L}\p{N} _.\\:/()-]+$/u.test(exe)) return;
    const name = /^(python3?|py)\.exe$/i.exec(path.basename(exe))?.[1];
    if (!name || findCli(name.toLowerCase()).toLowerCase() !== exe.toLowerCase()) return;
  }
  const args = command.slice((prefix || explicit)[0].length);
  const match = /^(?:-X *utf8 +)?(?:"([^"]+)"|'([^']+)'|([^ ;]+))(;.*)?$/.exec(args);
  if (!match) return;
  if (match[4] && (!powerShell || !exitReport.test(match[4]))) return;
  const file = match[1] ?? match[2] ?? match[3];
  if (localPath(file) && /^[\p{L}\p{N} _.\\:/-]+\.py$/u.test(file)) return file;
}

// Any folder inside the workspace is acceptable for cwd/workdir and
// locations. Reject traversal and links that resolve outside the workspace.
export function inWorkspaceDir(dir, workspace) {
  if (typeof dir !== 'string' || !dir || !localPath(workspace) || /[\p{Cc}\p{Cf}]/u.test(dir)) return false;
  if (dir === '.') return true;
  if (dir.split(/[\\/]/).includes('..')) return false;
  if (!localPath(dir) && /^[a-z]:/i.test(dir)) return false;
  const target = localPath(dir) ? dir : path.resolve(workspace, dir);
  if (!localPath(target) || !within(workspace, target)) return false;
  try {
    if (existsSync(target)) {
      if (!within(realpathSync.native(workspace), realpathSync.native(target))) return false;
    }
  } catch { return false; }
  return true;
}

export async function commandPolicy(call, job, command) {
  const here = dir => inWorkspaceDir(dir, job.workspace);
  if (call.kind !== 'execute' || !command ||
      call.locations?.some(loc => !here(loc.path))) return;
  const { input, tool, powerShell } = call;
  if (!input || typeof input !== 'object' || input.command !== command ||
      Object.keys(input).some(key => !['command', 'description', 'reason', 'timeout', 'cwd', 'workdir'].includes(key) &&
        !(call.harnessTimeout && key === 'timeoutMs') &&
        !(key === 'run_in_background' && input.run_in_background === false))) return;
  for (const dir of [input.cwd, input.workdir]) {
    if (dir !== undefined && !here(dir)) return;
  }
  if (!['powershell', 'pwsh', 'shell', 'bash'].includes(tool)) return;
  if (!call.harnessTimeout && repeatable.test(command)) return { kind: 'execute', value: command, engine: job.engine, tool };
  if (job.permissionMode && !['smart', 'workspace'].includes(job.permissionMode)) return;
  if (command.length > 4096) return;
  if (job.scratch) {
    const scriptPath = pythonScript(command, powerShell);
    // A candidate only. The file policy must verify ownership and contents
    // before offering a task decision. Never issue a project command rule.
    if (scriptPath) return { scriptPath };
  }
  if (call.harnessTimeout) return;
  if (powerShell) {
    const scratch = job.scratch && ownsScratch(job) ? job.scratch : undefined;
    if (await powershellProbe(command, job.workspace, scratch) && (!scratch || ownsScratch(job))) return { automatic: true };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(command)) return;
  const lookup = /^(?:where(?:\.exe)?|command +-v|which) +([^ ]+)$/i.exec(command);
  if (lookup && toolName.test(lookup[1])) return { automatic: true };
  if (tool === 'bash' && localPath(job.workspace) &&
      bashReadOnlyProbe(command, job.workspace, job.scratch && ownsScratch(job) ? job.scratch : undefined)) {
    return { automatic: true };
  }
  if (tool === 'bash' && command.trim().replace(/;$/, '').split(';').every(part => bashTempQuery(part.trim()))) {
    return { automatic: true };
  }
}
