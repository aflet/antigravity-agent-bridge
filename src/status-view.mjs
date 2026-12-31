import { renderActivity, labels, setText, statusLabel } from './activity-view.mjs';
import { engineName } from './engines.mjs';
import { t, locale } from './i18n.mjs';
import { notice } from './notice-view.mjs';
import { reportLevels, reportPrefix } from './report.mjs';
import { retryReview } from './retry-view.mjs';

const reportLabels = () => ({ success: t('成功', 'Success'), warning: t('警告', 'Warning'), error: t('错误', 'Error') });

function resultLine(text, level) {
  const row = document.createElement('div');
  row.className = 'result-line';
  if (level) {
    row.dataset.level = level;
    const label = document.createElement('span');
    label.className = 'result-label';
    label.textContent = '[' + reportLabels()[level] + ']';
    row.append(label, ' ');
  }
  row.append(text);
  return row;
}

export function resultLines({ engine, status, summary, problem, cleanupWarning, logError, acceptance, reviewOwner, artifacts, projectVerification }) {
  const lines = summary?.split(/\r?\n/).map((line) => {
    const marker = line.match(reportPrefix);
    if (!marker) return resultLine(line);
    const level = reportLevels[marker[1].toUpperCase()];
    const text = line.slice(marker[0].length);
    if (level === 'success' && (reviewOwner || status !== 'done' || acceptance?.status === 'reported')) return resultLine(engineName(engine) + t(' 报告 · ', ' report · ') + text);
    return resultLine(text, level);
  }) ?? [];
  if (reviewOwner && artifacts?.length) {
    lines.unshift(...artifacts.map((file) => resultLine(t('交付文件 · ', 'Output · ') + file)));
  }
  const reason = problem || (status !== 'done' && acceptance?.message);
  if (reason) lines.unshift(resultLine(notice(reason), status === 'unknown' ? 'warning' : 'error'));
  for (const check of projectVerification?.checks ?? []) {
    if (!check || check.status === 'passed') continue;
    if (typeof check.output !== 'string' || !check.output.trim()) continue;
    const details = document.createElement('details');
    details.className = 'check-output';
    const summaryNode = document.createElement('summary');
    const exitCode = Number.isInteger(check.exitCode) ? check.exitCode
      : Number.isInteger(projectVerification.exitCode) ? projectVerification.exitCode : undefined;
    summaryNode.textContent = t('报错详情 · ', 'Error details · ') + (check.label ?? t('项目检查', 'Project check')) +
      (exitCode === undefined ? t('（无退出码）', ' (no exit code)') : t('（退出码 ' + exitCode + '）', ' (exit code ' + exitCode + ')'));
    const body = document.createElement('pre');
    body.className = 'check-output-body';
    body.textContent = check.output;
    details.append(summaryNode, body);
    lines.push(details);
  }
  if (cleanupWarning) lines.push(resultLine(cleanupWarning, 'warning'));
  if (logError) lines.push(resultLine(t('记录写入异常。', 'Log write failed. ') + logError, 'warning'));
  return lines;
}

export function createStatusView(chat) {
  const last = document.getElementById('last');
  const feedback = document.getElementById('feedback');
  const title = document.getElementById('status-title');
  const reviewStatus = document.getElementById('review-status');
  const retryReviewView = retryReview(document.getElementById('retry-review'), chat);
  const resultView = document.getElementById('run-result');
  let renderedResult;

  function showStatus(job, { panel = false, ticket } = {}) {
    const { status, exitCode } = job;
    // A temporary polling failure has no new events. Keep the last known
    // activity visible while the status and retry notice indicate the outage.
    if (!job.retry || job.activity) renderActivity(job);
    const text = (panel && status === 'pending' ? t('暂无记录', 'No tasks yet') : statusLabel(job, labels))
      + (Number.isInteger(exitCode) && (exitCode !== 0 || (status === 'done' && !panel && !job.acceptance)) ? t(' · 退出码 ', ' · Exit code ') + exitCode : '');
    const reason = notice(job.acceptance?.message ?? '');
    if (last.title !== reason) last.title = reason;
    if (last.dataset.assurance !== (job.acceptance?.status ?? '')) last.dataset.assurance = job.acceptance?.status ?? '';
    const badgeState = job.permission ? 'awaiting_confirmation' : status;
    if (last.dataset.state !== badgeState) last.dataset.state = badgeState;
    setText(last, text);
    retryReviewView.show(panel ? undefined : job, ticket);
    reviewStatus.hidden = Boolean(panel || job.retryOf) || status !== 'done' || job.reviewOwner !== 'antigravity';
    setText(reviewStatus, reviewStatus.hidden ? '' : t('由 Antigravity 在本会话审查', 'Antigravity reviews results in this chat'));
    const fields = [locale(), status, job.failurePhase, job.engine, job.summary, job.problem, job.cleanupWarning, job.logError,
      job.acceptance?.message, job.acceptance?.status, job.reviewOwner, job.artifacts?.join('\n'),
      JSON.stringify(job.projectVerification ?? null)];
    if (!renderedResult || fields.some((value, i) => value !== renderedResult[i])) {
      renderedResult = fields;
      const lines = resultLines(job);
      resultView.replaceChildren(...lines);
      resultView.hidden = lines.length === 0;
    }
    feedback.hidden = true;
  }

  function showMessage(message, level = '') {
    feedback.textContent = message;
    feedback.dataset.level = level;
    feedback.hidden = false;
  }

  function showError(message, status = 'unknown', retry = false) {
    showStatus({ status, retry });
    showMessage(message, status === 'startup_failed' ? 'error' : 'warning');
  }

  function showLatest(job) {
    setText(title, t('最近一次执行', 'Latest task') + (job ? ' · ' + engineName(job.engine) : ''));
    showStatus(job ?? { status: 'pending' }, { panel: true });
  }

  return {
    showStatus, showError, showMessage, showLatest,
    requestReview: retryReviewView.send,
    clearReview: () => retryReviewView.show(),
  };
}
