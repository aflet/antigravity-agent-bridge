import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';
import { engineName, engineOptions } from './engines.mjs';
import { isDeliveryRequestId } from './file-delivery.mjs';
import { loadJob as readJob, readJson, writeJson } from './jobs.mjs';
import { forbidsTestCode, noTestCodeInstruction } from './no-test-code.mjs';
import { requirements, acceptanceInstructions } from './requirements.mjs';
import { updateLocked } from './updates.mjs';
import { outputTargets } from './working-paths.mjs';

export const ticketSchema = z.uuid();
const outputDirectoryHeading = '## 独立产物的默认保存位置';
export const configSourceOf = value => ['once', 'conversation', 'project', 'global'].includes(value) ? value : 'global';

// Optional client idempotency keys survive MCP reconnects. A new request has its own stop target.
export function jobTicket({ requestId, workspace, plan, model, dshModel, claudeModel, outputDirectory, reviewOwner, engine, conversationId }) {
  if (!requestId) return randomUUID();
  const scope = conversationId ? [conversationId.toLowerCase()] : [];
  if (reviewOwner === 'antigravity') return stableTicket([reviewOwner, requestId, workspace.toLowerCase(), ...scope]);
  if (isDeliveryRequestId(requestId)) return stableTicket([requestId, workspace.toLowerCase(), ...scope]);
  const selected = dshModel || claudeModel || model;
  const fields = [requestId, workspace.toLowerCase(), plan, selected, outputDirectory];
  if (engine !== 'opencode') fields.push(engine);
  return stableTicket([...fields, ...scope]);
}

export function stableTicket(fields) {
  const bytes = createHash('sha256').update(JSON.stringify(fields)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80; // UUIDv8, application-defined payload.
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
}

// One successor per failed attempt, even when two cards retry concurrently.
export function retryTicket(parent) {
  return stableTicket(['opencode-retry-v1', parent.toLowerCase()]);
}

function formatPlan(task, spec, noTestCode) {
  const { workspace, plan, engine, outputDirectory, verifier, fileDelivery, reviewOwner, managedChecks } = task;
  return [
    plan,
    '',
    '本次执行工作目录 · ' + workspace,
    '相对路径均以本次确认的工作目录为准。编辑和运行命令前核对工程，发现目录与目标不符时停止并说明，勿在同名目录中继续。',
    ...(workspace.includes('[') ? ['路径含方括号。PowerShell 运行前请使用 Set-Location -LiteralPath 定位到上述工作目录，再核对 Get-Location。'] : []),
    ...(task.inputPaths ?? []).map(entry => '必要输入 · ' + entry),
    ...outputTargets(task).map(file => '指定交付文件（完成后逐项报告 [FILE]） · ' + file),
    ...(task.readScope ?? []).map(entry => '本次额外只读路径 · ' + entry.path),
    '',
    outputDirectoryHeading,
    '',
    '    ' + outputDirectory,
    '',
    reviewOwner ? '## 执行要求' : '## 执行与验收',
    ...(reviewOwner ? [
      '由 Antigravity 决定实施方案并审查结果。按方案完成必要的搜索、编辑、构建和测试。仅运行已授权的检查。',
      '先完成相关编辑，再在最终工作版本运行必要的编译和测试。同一命令、工作目录、目标配置与输入版本的检查执行一次，已核实的结果直接引用；只在相关输入改变后复查对应项。',
      '优先使用项目已有构建和测试入口。确认基线覆盖本次目标、配置、工具链及依赖时使用原生增量；基线缺失、变化或无法确认时执行方案允许的完整检查。',
      '工具输出保留退出码、失败位置和简短摘要。长日志写入任务临时目录，验证用现有入口或可机械执行的检查，避免重复读取整份输出。',
      ...(managedChecks?.length ? [
        '以下检查由本机执行器在实施完成后运行并回传结果，' + engineName(engine) + ' 无需运行或为其单独汇报。',
        ...managedChecks.map((check) => '- ' + check.name),
      ] : []),
    ] : acceptanceInstructions(spec)),
    ...(verifier && !managedChecks?.some((check) => check.command === verifier.command) ? [
      reviewOwner
        ? '项目配置有现成的检查命令。只有本次方案要求且允许时，执行一次并保留结果，检查时限 ' + verifier.timeoutSeconds + ' 秒。'
        : '项目设有一条交付后由本机执行器核对的命令。若本次原本就需要运行同一命令，可使用该命令的真实结果自检，无需为了汇报重复执行。配置命令如下：',
      '    ' + verifier.command,
    ] : []),
    '',
    '独立产物未指定保存目录时存入上述目录。按需创建目录，保留任务指定的文件名。',
    fileDelivery
      ? '本轮要求交付实际文件。将最终文件保存在工作区内，优先采用任务指定的工作区内路径。回复只列产物和必要的自检结果，不贴整份文件内容。'
      : '使用用户明确指定或已确认的保存位置。桌面、项目根目录、带目录的相对路径或绝对路径都优先于默认目录。只有文件名时，使用默认目录。',
    '工程文件按项目结构修改。自行完成实现、允许的检查和必要修正。严格遵守原任务的禁止项和交付格式。',
    '只在必要时查询环境。只读检查优先采用简短、单一用途的查询。PowerShell 请兼容 Windows PowerShell 5.1，只输出所需字段，不修改终端、编码或会话设置。定位程序优先用 Get-Command 或 command -v，单独查询，查位置时不要启动程序。只查名称与位置，不读取函数定义。临时路径直接输出对应环境变量。目录和工具信息优先用 Select-Object 选取字段，保留原始结果，不必额外排版或序列化。权限被拒绝或超时后，不要换工具或改写命令重复申请同一操作。',
    ...(noTestCode ? [noTestCodeInstruction + '禁止内联测试、模拟运行环境或注入测试逻辑，包括 PowerShell 管道、here-string、node -e 和 python -c 中的测试。只用成品本身及允许的现有检查完成自检，不得换写法重试被拦截的测试。'] : []),
    (engine === 'dsh' ? '仅在引擎允许的任务临时目录创建必要的临时文件。' : '临时文件只写入本次任务的 OPENCODE_TASK_TEMP 环境变量所指目录，执行器负责回收。') +
      '保护已有和无关文件，禁止按前缀或通配符批量清理项目或产物目录。',
    '最终报告每个独立交付文件另起一行写 [FILE] 加本机绝对路径，仅写路径、不加引号或标点。不得把临时文件当作产物。没有独立交付文件时完全省略 [FILE] 行，不要写「无」或说明。修改现有工程或仅执行命令时无须列工程文件。',
    reviewOwner
      ? '最终报告逐行使用标签。完成后用 [SUCCESS] 一行概括结果和主要改动路径。用 [CHECK] 每项一行写简短结果、实际是否增量或复用及可用的退出码。用 [UNCHECKED] 单列必要但未完成的检查。保留关键事实，省略源码、长日志、命令全文和过程叙述。'
      : '确认完成后才写 [SUCCESS] 和简短结果。即使用户只要文件，内部报告仍须保留规定的自检行。执行器会单独展示验收依据，交付物内不写自检说明。',
    '仅在确有未解决的错误时用 [ERROR] 写明具体原因。没有错误时必须省略整行 [ERROR]，不要填“无”或“None”。',
    '',
  ].join('\n');
}

export function handoffPlan(job) {
  if (typeof job.plan === 'string') return job.plan;

  // Older jobs stored the original brief and the launcher guidance together in plan.md.
  try {
    const saved = readFileSync(job.planFile, 'utf8');
    const guidance = job.outputDirectory
      ? saved.lastIndexOf(`\n\n${outputDirectoryHeading}\n\n    ${job.outputDirectory}\n`)
      : -1;
    return (guidance < 0 ? saved : saved.slice(0, guidance)).trim();
  } catch {
    return '';
  }
}

export function planForDisplay(original) {
  const prose = [];
  for (const rawLine of original.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^(?:`{3,}|~{3,}|<\/?[a-z][\w:-]*(?:[\s/>]|$)|(?:const|let|var|function|import|export)\s+\S)/i.test(line)
      || /<!doctype\s+html\b|(?:^|\s)[.#*][\w-]*\s*\{\s*[\w-]+\s*:/i.test(line)) break;
    if (line) prose.push(line.replace(/^#{1,6}\s+/, '').replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, (_, bold, inline) => bold ?? inline));
  }
  const text = [...prose.join('\n')];
  const limit = 320;
  return text.length > limit ? text.slice(0, limit).join('') + '…' : text.join('');
}

// The worker treats decision as the commit marker. Keep it last, after
// both the full handoff and the immutable task snapshot are on disk.
export function createTaskRecords({ dataRoot, jobsRoot, version }) {
  const recentFile = path.join(dataRoot, 'recent.json');

  async function updateRecent(ticket, createdAt) {
    // Windows can briefly lock the destination when two MCP servers update it together.
    for (let attempt = 0; ; attempt++) {
      try {
        if (existsSync(recentFile)) {
          try {
            const previous = readJson(recentFile);
            if (previous.createdAt > createdAt) return;
          } catch (error) {
            if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
          }
        }
        writeJson(recentFile, { ticket, createdAt });
        return;
      } catch (error) {
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
          console.error('无法更新最近任务索引。', error.message);
          return;
        }
        await delay(10 * 2 ** attempt);
      }
    }
  }

  function createJob(ticket, task) {
    const { workspace, plan, engine, model, maxOutputTokens, outputDirectory, retryOf, verifier,
      fileDelivery, handoffSource, reviewOwner, conversationId, managedChecks, configSource } = task;
    const directory = path.join(jobsRoot, ticket);
    const noTestCode = forbidsTestCode(plan);
    const checks = reviewOwner ? managedChecks ?? [] : verifier ? [verifier] : [];
    if (noTestCode && checks.some(check => [check, check.incremental].some(input => writesTestCode('shell', input)))) {
      throw new Error('检查命令包含禁写的测试代码，请改用现有检查入口。');
    }
    mkdirSync(jobsRoot, { recursive: true });
    const updating = '正在安装 Agent Bridge 更新，请稍后再提交任务。';
    if (updateLocked(dataRoot)) throw new Error(updating);
    try {
      mkdirSync(directory); // Atomic reservation across multiple MCP servers.
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    // Pair the visible job reservation with the installer's post-lock job scan.
    if (updateLocked(dataRoot)) {
      rmdirSync(directory);
      throw new Error(updating);
    }
    const spec = reviewOwner ? undefined : requirements(plan);
    const handoff = formatPlan(task, spec, noTestCode);
    writeFileSync(path.join(directory, 'plan.md'), handoff, { flag: 'wx' });
    const createdAt = Date.now();
    writeJson(path.join(directory, 'task.json'), {
      workspace, outputDirectory, engine, maxOutputTokens, plan, spec, createdAt, retryOf, conversationId,
      permissionMode: task.permissionMode, readScope: task.readScope, realOutput: task.realOutput, requestId: task.requestId,
      chatWorkspace: task.chatWorkspace,
      suggestedWorkspace: task.suggestedWorkspace, inputPaths: task.inputPaths, useProjectCheck: task.useProjectCheck,
      outputPaths: task.outputPaths, realTargets: task.realTargets,
      configSource: configSourceOf(configSource),
      pluginVersion: version,
      ...(engine === 'opencode' && model && { model }), ...(verifier && { verifier }),
      ...engineOptions(engine, task),
      ...(reviewOwner && { reviewOwner }),
      ...(managedChecks?.length && { managedChecks }),
      ...(fileDelivery && { fileDelivery, handoffSource }),
      ...(noTestCode && { noTestCode }),
    });
    writeFileSync(path.join(directory, 'decision'), 'execute', { flag: 'wx' });
    void updateRecent(ticket, createdAt);
    return true;
  }

  function loadJob(ticket) {
    return readJob(path.join(jobsRoot, ticketSchema.parse(ticket)));
  }

  function latestJob() {
    return existsSync(recentFile) ? loadJob(readJson(recentFile).ticket) : null;
  }

  return { createJob, loadJob, latestJob };
}
