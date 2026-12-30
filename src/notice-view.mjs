import { isEnglish } from './i18n.mjs';

// Match plugin-owned notices only. Never translate a plan, model report or log.
const notices = new Map([
  ['请从侧栏重新打开 Agent Bridge。', 'Reopen Agent Bridge from the sidebar.'],
  ['请填写本机项目的绝对路径。', 'Enter the full path to a local project.'],
  ['当前工作路径不是项目目录。', 'The workspace path is not a folder.'],
  ['请填写项目工作目录。', 'Enter the project folder.'],
  ['请提供要保存的项目配置。', 'Provide the project settings to save.'],
  ['无法读取模型列表。请确认本机 OpenCode CLI 和供应商配置可用，再重新加载列表。', 'Check the local OpenCode CLI and provider settings, then reload the model list.'],
  ['无法读取模型列表。请确认本机 DeepSeek Harness CLI 和 ACP 配置可用，再重新加载列表。', 'Check the DeepSeek Harness CLI and ACP profile, then reload the model list.'],
  ['只能重试启动失败或执行失败的任务。', 'Only failed tasks can be retried.'],
  ['Orchestrator模式已关闭。请在执行器设置中开启后重试。', 'Enable Orchestrator mode in Settings before retrying.'],
  ['该项目已暂停执行，请在项目配置中恢复后重试。', 'Resume this project in Project settings before retrying.'],
  ['未找到原始交接方案，请重新委托。', 'The original plan is missing. Start a new handoff.'],
  ['Orchestrator模式已关闭。请由当前 Antigravity 会话按自身权限直接完成任务和验证，完成后汇报结果。', 'Orchestrator mode is off. The current Antigravity chat will handle this task.'],
  ['该项目已暂停委托。请由当前 Antigravity 会话按自身权限执行并验证。', 'Handoffs are paused for this project. The current Antigravity chat will handle this task.'],
  ['执行进程暂时没有响应，请稍后刷新。', 'The process is not responding. Refresh later.'],
  ['执行器中断，启动进程仍在运行。', 'Execution was interrupted but the launcher is still running.'],
  ['执行进程已中断，未收到最终结果。请检查项目改动和任务日志。', 'Execution was interrupted before a final result arrived. Check the project changes and log.'],
  ['最终执行报告过长，请查看任务日志。', 'The final report was too long. Check the task log.'],
  ['处理执行结果时发生异常，请查看任务日志。', 'Could not process the result. Check the task log.'],
  ['未收到明确的完成报告，请查看任务记录。', 'No clear completion report. Check the task record.'],
  ['执行器正常退出但未输出最终回复，请查看任务记录。', 'The executor exited normally without a final reply. Check the task record.'],
  ['读取目录指向已变更，请重新确认。', 'The read folder changed. Confirm again.'],
  ['未收到独立产物的文件路径，无法核对交付。', 'No output path was reported. Delivery could not be verified.'],
  ['交付清单中缺少有效的本机绝对路径。', 'The delivery list lacks a valid absolute local path.'],
  ['交付文件超出工作区，请按任务指定的工作区内路径保存。', 'The output is outside the workspace. Save it at the requested workspace location.'],
  ['产物仍在执行器任务目录内，请将文件移至交付位置。', 'The output is still in the task folder. Move it to the delivery location.'],
  ['未找到 OpenCode CLI，请将支持 ACP 的 opencode 加入 PATH。', 'Add an ACP-compatible OpenCode CLI to PATH.'],
  ['未找到 claude-agent-acp。请运行 npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 并重启宿主。',
    'Run npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 and restart the host.'],
  ['ACP 未返回有效的会话编号。', 'ACP returned an invalid session ID.'],
  ['未找到 Claude Code CLI，请先将 claude 加入 PATH。', 'Claude Code CLI not found. Add claude to PATH.'],
  ['Claude Code 模型标识无效。', 'Invalid Claude Code model ID.'],
  ['Claude Code 认证失败，请在终端运行 claude auth status 并核对登录或 API 配置。', 'Claude Code authentication failed. Run claude auth status and check your sign-in or API configuration.'],
  ['Claude Code 请求受限，请检查用量或稍后重试。', 'Claude Code request limited. Check usage or try again later.'],
  ['请升级 Claude Code CLI 至 2.1.327 或更高版本。', 'Update Claude Code CLI to 2.1.327 or later.'],
  ['Claude Code 未返回完整的会话结果。', 'Claude Code did not return a complete session result.'],
  ['Claude Code 未加载禁写测试代码的工具钩子，未发送任务。', 'Claude Code did not load the test code guard. The task was not sent.'],
  ['Claude Code 执行失败，请检查模型、权限和 CLI 配置。', 'Claude Code failed. Check your model, permissions and CLI settings.'],
  ['未找到 DeepSeek Harness CLI，请先将 dsh 加入 PATH。', 'DeepSeek Harness CLI not found. Add dsh to PATH.'],
  ['DeepSeek Harness 模型选项无效。', 'Invalid DeepSeek Harness model.'],
  ['无法读取 DeepSeek Harness 的 ACP 配置。', 'Could not load the Harness ACP profile.'],
  ['所选 Harness 模型不在当前 ACP 模型列表中，请刷新列表并重新选择。', 'The selected Harness model is no longer listed. Refresh the list and choose another model.'],
  ['无法核对所选 Harness 模型，请检查 ACP 配置后重试。', 'Could not verify the selected Harness model. Check the ACP profile and try again.'],
  ['无法读取 DeepSeek Harness 版本，请检查 dsh --version。', 'Could not read the Harness version. Check dsh --version.'],
  ['无法保留 DeepSeek Harness 当前模型或团队配置，请检查 ACP 配置或改用引擎默认设置。', 'Cannot preserve the Harness model or team settings. Check the ACP profile or use the engine defaults.'],
  ['团队协作已关闭，但检测到子智能体启动。', 'A subagent started while teams were disabled.'],
  ['检测到已执行的工具违反禁写测试代码要求，请检查任务日志。', 'A tool ran despite the test code restriction. Check the log.'],
  ['项目验收已停止。', 'Project verification stopped.'],
  ['项目验收超时，已请求结束命令。', 'Project verification timed out. A stop was requested.'],
  ['无法完成本机验收命令，请查看任务日志。', 'The local check could not finish. See the task log.'],
  ['该任务的计划检查正在重新运行，请稍后刷新。', 'Checks are already rerunning for this task. Refresh shortly.'],
  ['正在安装 Agent Bridge 更新，请稍后再试。', 'An Agent Bridge update is installing. Try again later.'],
  ['检查工作目录不存在或无法读取。', 'The check working folder does not exist or cannot be read.'],
  ['检查目录须位于项目工作区内。', 'The check folder must be inside the project workspace.'],
  ['检查工作目录不是有效目录。', 'The check working folder is not a valid folder.'],
  ['检查命令包含禁写的测试代码，请改用现有检查入口。', 'A check command contains forbidden test code. Use an existing check entry.'],
  ['任务尚未完成，不能重新运行检查。', 'The task is not complete. Checks cannot be rerun yet.'],
  ['只能对仅计划检查失败的任务重新运行检查。', 'Only tasks that failed only planned checks can rerun checks.'],
  ['只能对 Antigravity 审查的任务重新运行检查。', 'Only tasks reviewed by Antigravity can rerun checks.'],
  ['该任务已创建重试任务，不能再重新运行检查。', 'A retry task already exists for this task. Checks cannot be rerun.'],
  ['找不到可重新运行的检查项。', 'No planned checks are available to rerun.'],
  ['只能保存已通过验收的任务检查命令。', 'Save a check only from a task whose verification passed.'],
  ['无法读取项目配置。', 'Cannot read the project settings.'],
  ['检查项编号无效。', 'Invalid check index.'],
  ['找不到指定的检查项。', 'The selected check was not found.'],
  ['只能保存实际通过的检查项。', 'Only a check that actually passed can be saved.'],
  ['此操作不支持本次任务授权', 'This action cannot use a task-only grant.'],
  ['此操作不支持保存项目授权', 'This action cannot be saved as a project rule.'],
  ['此操作只支持单次确认', 'This action only supports a one-time confirmation.'],
  ['命令中的 cmd set 语句在 &&、& 或括号前有多余空格，变量值会包含尾部空格。请改用 managedChecks.env 设置环境变量，或在 cmd /c 中使用 set "VAR=VAL" &&。',
    'The cmd set statement has a space before &&, & or a parenthesis, which adds trailing spaces to the value. Use managedChecks.env or set "VAR=VAL" && inside cmd /c.'],
]);

export function notice(message) {
  if (!isEnglish() || !message || typeof message !== 'string') return message;
  if (notices.has(message)) return notices.get(message);
  return message
    .replace(/^(.+) 当前模型未提供所选推理等级。建议改用 (\w+)。未发送任务。$/, '$1 does not offer the selected reasoning effort for this model. Try $2. No task was sent.')
    .replace(/^(.+) 当前模型未提供所选推理等级。请改用模型默认等级。未发送任务。$/, '$1 does not offer the selected reasoning effort for this model. Use the model default. No task was sent.')
    .replace(/^(.+) 拒绝了所选推理等级，请刷新模型列表后重新选择。未发送任务。$/, '$1 rejected the selected reasoning effort. Refresh models and choose again. No task was sent.')
    .replace(/^(.+) 拒绝了所选模型，请刷新模型列表后重新选择。未发送任务。$/, '$1 rejected the selected model. Refresh models and choose again. No task was sent.')
    .replace(/^(.+) ACP 协议版本不兼容。$/, '$1 uses an incompatible ACP version.')
    .replace(/^(.+) ACP 任务未完成，结束原因 (\w+)。$/, '$1 ended the ACP turn early ($2).')
    .replace(/^(.+) 无法确认 ACP 选项 (\w+)，未发送任务。$/, '$1 could not confirm ACP option $2. The task was withheld.')
    .replace(/^(.+) ACP .+失败，请检查引擎版本、模型配置和登录状态。$/, '$1 ACP request failed. Check the version, model and sign-in.')
    .replace(/^(.+) ACP .+超时。$/, '$1 ACP request timed out.')
    .replace(/^(.+) 需要认证，请核对登录状态和供应商凭据。$/, '$1 requires authentication. Check sign-in and provider credentials.')
    .replace(/^(.+) 未加载禁写测试代码的工具钩子，未发送任务。$/, '$1 did not load the test-code guard. The task was withheld.')
    .replace(/^此任务已用 (OpenCode|DeepSeek Harness|Claude Code) 重试，请在任务历史中查看重试记录。$/, 'Already retried with $1. See History.')
    .replace(/^本机核对 (\d+) 项，全部通过。$/, 'All $1 local checks passed.')
    .replace(/^项目验收通过 (\d+) 项。$/, 'Project checks passed · $1')
    .replace(/^项目验收命令退出码 (-?\d+)。$/, 'Project check exit code $1.')
    .replace(/^(OpenCode|DeepSeek Harness|Claude Code) 已退出，未收到可确认执行的事件。$/, '$1 exited without reporting execution events.')
    .replace(/^(OpenCode|DeepSeek Harness|Claude Code) 报告未完成。/, '$1 reported incomplete work. ')
    .replace(/^\[WARNING\] 模型原始回复摘录 · /, '[WARNING] Model raw reply excerpt · ')
    .replace(/^未找到交付文件 /, 'Output not found · ')
    .replace(/^工作目录指向已变更，请重新选择。$/, 'The working folder now points elsewhere. Choose it again.')
    .replace(/^无法在工作目录启动 PowerShell，请检查目录和命令执行权限 · /, 'Cannot run PowerShell here. Check the folder and command permissions · ')
    .replace(/^命令启动目录与已确认的工作目录不一致，已停止 · /, 'Stopped because the shell started in a different folder · ')
    .replace(/^Harness 无法为工作目录设置 Windows 沙箱权限，命令未执行。请更换有权限的工程目录或执行器 · /, 'Harness could not set Windows sandbox permissions. The command did not run. Choose another folder or executor · ')
    .replace(/^交付文件不在确认的工程或产物位置 · /, 'File outside the confirmed project and output locations · ')
    .replace(/^未在指定位置核实交付文件 · /, 'Delivery not verified at the requested location · ')
    .replace(/^请核对计划交付路径 · /, 'Check the expected output path · ')
    .replace(/^交付路径超出工作区 · /, 'Output path outside the workspace · ')
    .replace(/^交付目标不是普通文件 · /, 'The output destination is not a regular file · ')
    .replace(/^无法写入交付文件 · /, 'Cannot write output file · ')
    .replace(/^交付文件指向已变更，请重新确认。$/, 'The output location changed. Confirm again.')
    .replace(/^无法读取交付文件 /, 'Cannot read output · ')
    .replace(/^交付文件为空或路径指向目录 /, 'Empty file or directory · ')
    .replace(/MISSING_CREDENTIAL · (DeepSeek 官方接口缺少 DEEPSEEK_API_KEY|当前供应商缺少凭据)。请在本机配置后重启宿主再重试，或改用已配置的执行引擎。$/,
      (_, detail) => 'MISSING_CREDENTIAL · Missing ' + (detail.includes('DEEPSEEK_API_KEY') ? 'DEEPSEEK_API_KEY' : 'provider credential') +
        '. Configure it locally and restart the host, or retry with a configured engine.')
    .replace(/MISSING_CREDENTIAL · (当前供应商凭据|DEEPSEEK_API_KEY) 为空。请移除或替换空值，避免覆盖其他配置。$/,
      'MISSING_CREDENTIAL · Remove or replace the blank credential that overrides other settings.');
}
