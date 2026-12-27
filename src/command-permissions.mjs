import { ownsScratch } from './jobs.mjs';
import { powershellProbe } from './powershell-probe.mjs';
import { localPath, samePath } from './working-paths.mjs';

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
export async function commandPolicy(call, job, command) {
  const here = dir => (dir === '.' && localPath(job.workspace)) ||
    (localPath(dir) && localPath(job.workspace) && !dir.split(/[\\/]/).includes('..') && samePath(dir, job.workspace));
  if (call.kind !== 'execute' || !command ||
      call.locations?.some(loc => !here(loc.path))) return;
  const input = call.rawInput;
  if (!input || typeof input !== 'object' || input.command !== command ||
      Object.keys(input).some(key => !['command', 'description', 'reason', 'timeout', 'cwd', 'workdir'].includes(key))) return;
  for (const dir of [input.cwd, input.workdir]) {
    if (dir !== undefined && !here(dir)) return;
  }
  const name = call._meta?.claudeCode?.toolName ?? call.name ?? call.title;
  const tool = typeof name === 'string' && name.toLowerCase();
  if (!['powershell', 'pwsh', 'shell', 'bash'].includes(tool)) return;
  if (repeatable.test(command)) return { kind: 'execute', value: command, engine: job.engine, tool };
  if (job.permissionMode && job.permissionMode !== 'smart') return;
  const powershell = tool === 'powershell' || tool === 'pwsh' ||
    (process.platform === 'win32' && job.engine === 'opencode' && tool === 'shell');
  if (command.length > 4096) return;
  if (powershell) {
    const scratch = job.scratch && ownsScratch(job) ? job.scratch : undefined;
    if (await powershellProbe(command, job.workspace, scratch) && (!scratch || ownsScratch(job))) return { automatic: true };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(command)) return;
  const lookup = /^(?:where(?:\.exe)?|command +-v|which) +([^ ]+)$/i.exec(command);
  if (lookup && toolName.test(lookup[1])) return { automatic: true };
  if (tool === 'bash' && command.trim().replace(/;$/, '').split(';').every(part => bashTempQuery(part.trim()))) {
    return { automatic: true };
  }
}
