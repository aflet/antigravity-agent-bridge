import { existsSync } from 'node:fs';
import path from 'node:path';

// Append at execution time, when this attempt owns a fresh scratch directory.
export function executionPrompt(job, plan) {
  const tips = [];
  if (!job.noTestCode && job.realTargets?.some(file => /\.pdf$/i.test(file))) {
    const font = path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts', 'msyh.ttc');
    tips.push(
      '本次任务专属临时目录 · ' + job.scratch,
      '生成 PDF 时遵守原方案及工具限制。无需重复确认已核对的工作目录和临时目录。优先用文件写入工具在上述临时目录一次新建 build.py 或等效脚本，只用引擎允许的目录。宿主在任务结束后自动删除整个临时目录，包含脚本和预览。方案要求清理时，此处已由宿主负责，不要自行执行删除命令。',
      ...(job.engine === 'dsh' ? ['Harness 的命令沙箱可能只允许向工作区写入。脚本由文件工具新建，PDF 直接保存到已确认的交付路径，预览和中间数据保留在内存，不要让命令向脚本目录写文件。'] : []),
      ...(process.platform === 'win32' && existsSync(font) ? ['本机已有中文字体文件 · ' + font] : []),
      '若方案未限定工具且项目没有现成流程，优先在脚本内尝试 import fitz（PyMuPDF），可直接生成和回读 PDF。不可用时才按原方案选择其他可用工具。把依赖和字体检查、生成、重新打开及内容核验合到同一脚本，尽量只运行一次并汇报结果。Windows 下优先用 PowerShell 调用 python -X utf8 并给脚本绝对路径加引号。只实现一个可用的生成方案，不要同时生成多个备用版本。表格按实际页面可用宽高分配行列，计入表头、边距和页脚。按字体实测宽度预留单元格内边距。保存前检查所有坐标在页内，回读时逐项对照原始数据。需要预览时优先在内存渲染检查，避免重复预览或额外写入。已有字体文件可直接使用。不要先单独探测库或字体，不要重复读取已自检通过的成品。严禁关闭沙箱、绕过授权或添加无关操作。',
    );
  }
  return [plan, ...tips,
    '用简体中文简短汇报，只输出约定的逐行标签和交付路径。',
    '不要将命令留在后台或提前发送进度说明；单轮回复结束即终止会话和后台命令，请在同一回合内同步完成剩余工作。最后回复必须以 [SUCCESS]、[UNCHECKED] 或 [ERROR] 开头给出明确结论。', ''].join('\n');
}

// Sent once in the same ACP session when the first reply lacked a completion tag.
export function completionFollowUpPrompt() {
  return '上一轮回复缺少明确的完成标签。单轮 ACP 回合结束后会终止会话与后台命令，请不要等待人工回复；请在当前回合内同步完成剩余工作，或立即以 [SUCCESS]、[CHECK]、[FILE]、[UNCHECKED]、[ERROR] 中相应标签开头输出最终结论。';
}
