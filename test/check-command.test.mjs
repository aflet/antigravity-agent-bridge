import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  canonicalCheckEnv, checkEnvSchema, detectUnsafeCmdSet, mergeCheckEnv, reservedCheckEnv,
} from '../src/check-command.mjs';
import { cleanVerifierOutput, extractFailureExcerpt } from '../src/project-verifier.mjs';
import { isChecksOnlyFailure } from '../src/task-manager.mjs';
import { retryTicket } from '../src/task-records.mjs';
import { read, scenario, ticket } from './helpers.mjs';

const windows = { skip: process.platform !== 'win32' && '需要 Windows PowerShell' };
const projectFields = { paused: false, model: null, outputDirectory: null };
const psCommand = (script) => "& '" + process.execPath.replaceAll("'", "''") + "' '" + script.replaceAll("'", "''") + "'";

test('检查环境变量校验、保留变量保护与 cmd set 未加引号空格拦截', () => {
  assert.deepEqual([...reservedCheckEnv].sort(), [
    'OPENCODE_TASK_TEMP', 'OPENCODE_VERIFY_ARTIFACTS', 'OPENCODE_VERIFY_OUTPUT_DIRECTORY',
    'TEMP', 'TMP', 'TMPDIR',
  ].sort());
  assert.equal(checkEnvSchema.safeParse({ MY_FLAG: '1', OTHER: 'two words' }).success, true);
  assert.equal(checkEnvSchema.safeParse({ TEMP: 'x' }).success, false);
  assert.equal(checkEnvSchema.safeParse({ temp: 'x' }).success, false);
  assert.equal(checkEnvSchema.safeParse({ 'BAD-NAME': 'x' }).success, false);
  assert.equal(checkEnvSchema.safeParse({ A: 'line\nbreak' }).success, false);
  assert.equal(checkEnvSchema.safeParse(Object.fromEntries(
    Array.from({ length: 33 }, (_, i) => ['K' + i, 'v']))).success, false);

  for (const command of [
    'cmd /c set FOO=bar && echo %FOO%',
    'cmd.exe /k "set FOO=bar & echo %FOO%"',
    'cmd /c echo hi && set FOO=bar | more',
    'cmd /c "call env.bat && set ZEPHYR_BASE=D:\\zephyr && west build"',
  ]) assert.equal(detectUnsafeCmdSet(command), true, command);
  for (const command of [
    'cmd /c set "FOO=bar" && echo %FOO%',
    'cmd /c set /a N=1 && echo %N%',
    'cmd /c set FOO=bar&&echo %FOO%',
    'cmd /c "echo set a=b && dir"',
    'set FOO=bar && Write-Output $env:FOO',
  ]) assert.equal(detectUnsafeCmdSet(command), false, command);

  const merged = mergeCheckEnv({ Path: 'base', TEMP: 'old' }, { PATH: 'check', CUSTOM: '1' }, { TEMP: 'protected' });
  if (process.platform === 'win32') {
    assert.equal(merged.PATH, 'check');
    assert.equal(Object.keys(merged).some((key) => key.toLowerCase() === 'path' && key !== 'PATH'), false);
    assert.equal(merged.TEMP, 'protected');
  } else {
    assert.equal(merged.PATH, 'check');
  }
  assert.equal(merged.CUSTOM, '1');
  assert.deepEqual(canonicalCheckEnv({ B: '2', A: '1' }), { A: '1', B: '2' });
  assert.deepEqual(canonicalCheckEnv({ A: '1', B: '2' }), canonicalCheckEnv({ B: '2', A: '1' }));
});

test('清理 ANSI 与 CLIXML 输出并提取失败摘要，通过检查不泄漏原始输出', () => {
  const clixml = '#< CLIXML\n<Objs Version="1.1.0.1"><Obj><S S="Error">FAILED: boom_x000D__x000A_second</S></Obj></Objs>';
  assert.equal(cleanVerifierOutput(clixml), 'FAILED: boom\nsecond');
  const mixed = 'plain stderr warning\n#< CLIXML\n<Objs Version="1.1.0.1"><Obj>' +
    '<S S="Error">FAILED: boom_x000D__x000A_second</S></Obj></Objs>\nplain stderr tail';
  const cleanedMixed = cleanVerifierOutput(mixed);
  assert.match(cleanedMixed, /plain stderr warning/);
  assert.match(cleanedMixed, /FAILED: boom\nsecond/);
  assert.match(cleanedMixed, /plain stderr tail/);
  assert.doesNotMatch(cleanedMixed, /CLIXML|<Objs|<S S=/);
  const emptyBlock = cleanVerifierOutput('before\n<Objs Version="1.1"><Obj><T>info</T></Obj></Objs>\nafter');
  assert.match(emptyBlock, /before/);
  assert.match(emptyBlock, /after/);
  assert.doesNotMatch(emptyBlock, /<Objs|<T>|info/);
  assert.equal(cleanVerifierOutput('\u001b[31mred\u001b[0m'), 'red');
  const excerpt = extractFailureExcerpt('', [
    '[VERIFY] {"checks":[]}',
    'FAILED: compile broken',
    ...Array.from({ length: 30 }, (_, i) => 'tail ' + i),
  ].join('\n'), { maxLines: 20, maxChars: 2000 });
  assert.match(excerpt, /FAILED: compile broken/);
  assert.doesNotMatch(excerpt, /\[VERIFY\]/);
  assert.ok(excerpt.split('\n').length <= 20);
  assert.ok(excerpt.length <= 2000);
  assert.equal(isChecksOnlyFailure({}, { status: 'failed', exitCode: 0, projectVerification: { status: 'failed' } }), true);
  assert.equal(isChecksOnlyFailure({}, { status: 'failed', exitCode: 0, failurePhase: 'checks' }), true);
  assert.equal(isChecksOnlyFailure({}, { status: 'failed', exitCode: 1, projectVerification: { status: 'failed' } }), false);
  assert.equal(isChecksOnlyFailure({}, { status: 'unknown', exitCode: 0, projectVerification: { status: 'unverified' } }), true);
});

test('计划检查注入 env 与 directory，通过后可保存为默认检查并复用', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const savedProject = await a.call('project', {
    panel: a.panel, workspace: s.workspace, action: 'save',
    overrides: { ...projectFields, model: 'fake/a', verifier: null },
  });
  assert.ok(!savedProject.isError, savedProject.content?.[0]?.text);
  assert.equal(fs.existsSync(path.join(s.workspace, 'sub')), false);
  fs.mkdirSync(path.join(s.workspace, 'sub'));
  const script = path.join(s.workspace, 'env-check.cjs');
  fs.writeFileSync(script, [
    'const fs = require("node:fs");',
    'fs.writeFileSync("check-env.json", JSON.stringify({ cwd: process.cwd(),',
    '  flag: process.env.MY_CHECK_FLAG, temp: process.env.TEMP, artifacts: process.env.OPENCODE_VERIFY_ARTIFACTS }));',
  ].join('\n'));
  const check = {
    name: '环境检查', command: psCommand(script), directory: 'sub', timeoutSeconds: 30,
    env: { MY_CHECK_FLAG: 'hello' },
  };
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'env-check-pass',
    plan: { goal: '更新配置', steps: ['实施原方案'], managedChecks: [check] },
  });
  assert.ok(!receipt.isError, receipt.content?.[0]?.text);
  const id = ticket(receipt);
  const outcome = await a.call('await_result', { ticket: id });
  const result = outcome.structuredContent;
  assert.equal(result.status, 'done', outcome.content?.[0]?.text);
  assert.equal(result.exitCode, 0);
  assert.equal(result.projectVerification.status, 'passed');
  assert.equal(result.projectVerification.checks[0].output, undefined);
  const observed = read(path.join(s.workspace, 'sub', 'check-env.json'));
  assert.equal(observed.flag, 'hello');
  assert.equal(observed.cwd.toLowerCase(), path.join(s.workspace, 'sub').toLowerCase());
  assert.ok(observed.temp);
  assert.equal(observed.artifacts !== undefined, true);

  const status = await a.status(id);
  assert.equal(status.failurePhase, undefined);
  assert.equal(status.canRerunChecks, undefined);
  assert.ok(Array.isArray(status.managedChecks) && status.managedChecks.length === 1);
  assert.ok(Array.isArray(status.saveableChecks) && status.saveableChecks.length === 1);
  assert.equal(status.saveableChecks[0].alreadyDefault, false);
  assert.deepEqual(status.saveableChecks[0].env, { MY_CHECK_FLAG: 'hello' });
  assert.equal(status.saveableChecks[0].directory, 'sub');

  const saved = await a.call('job_save_project_check', { ticket: id, checkIndex: 0 });
  assert.ok(!saved.isError, saved.content?.[0]?.text);
  const project = await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'read' });
  assert.equal(project.structuredContent.overrides.model, 'fake/a');
  assert.equal(project.structuredContent.overrides.verifier.command, check.command);
  assert.equal(project.structuredContent.overrides.verifier.directory, 'sub');
  assert.deepEqual(project.structuredContent.overrides.verifier.env, { MY_CHECK_FLAG: 'hello' });
  assert.equal(project.structuredContent.overrides.verifier.timeoutSeconds, 30);

  fs.renameSync(path.join(s.workspace, 'sub', 'check-env.json'), path.join(s.workspace, 'sub', 'previous-env.json'));
  const reuseReceipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'env-check-reuse',
    plan: { goal: '更新配置', steps: ['复用项目检查'], useProjectCheck: true },
  });
  const reuseId = ticket(reuseReceipt);
  const reused = (await a.call('await_result', { ticket: reuseId })).structuredContent;
  assert.equal(reused.status, 'done');
  assert.equal(reused.projectVerification.status, 'passed');
  const reusedObserved = read(path.join(s.workspace, 'sub', 'check-env.json'));
  assert.equal(reusedObserved.flag, 'hello');
  assert.equal(reusedObserved.cwd.toLowerCase(), path.join(s.workspace, 'sub').toLowerCase());
});

test('仅计划检查失败返回报错摘要，可零模型编辑重跑并兼容旧记录与停止', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const failing = path.join(s.workspace, 'fail-check.cjs');
  fs.writeFileSync(failing, 'console.error("FAILED: build broken");\nprocess.exit(3);\n');
  const passing = path.join(s.workspace, 'pass-check.cjs');
  fs.writeFileSync(passing, 'process.exit(0);\n');
  const failingCheck = { name: '构建', command: psCommand(failing), timeoutSeconds: 30 };
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'checks-fail',
    plan: { goal: '更新配置', steps: ['实施原方案'], managedChecks: [failingCheck] },
  });
  const id = ticket(receipt);
  const outcome = await a.call('await_result', { ticket: id });
  const result = outcome.structuredContent;
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.failurePhase, 'checks');
  assert.equal(result.projectVerification.checks[0].status, 'failed');
  assert.match(result.projectVerification.checks[0].output, /FAILED: build broken/);
  assert.match(outcome.content[0].text, /已完成执行（退出码 0），仅计划检查失败/);
  assert.match(outcome.content[0].text, /检查报错摘要 · 构建（退出码 3）/);
  const before = await a.status(id);
  assert.equal(before.failurePhase, 'checks');
  assert.equal(before.canRerunChecks, true);
  const taskBefore = fs.readFileSync(s.file(id, 'task.json'), 'utf8');
  const callsBefore = fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length;

  const passCheck = { name: '构建', command: psCommand(passing), timeoutSeconds: 30 };
  const rerun = await a.call('job_rerun_checks', { ticket: id, checks: [passCheck] });
  assert.ok(!rerun.isError, rerun.content?.[0]?.text);
  const after = await a.until(id, 'done');
  assert.equal(after.projectVerification.status, 'passed');
  assert.equal(after.projectVerification.checks[0].output, undefined);
  assert.equal(after.failurePhase, undefined);
  const stored = read(s.file(id, 'result.json'));
  assert.equal(stored.rerunCount, 1);
  assert.equal(stored.exitCode, 0);
  assert.equal(typeof stored.executorSummary, 'string');
  assert.ok(Array.isArray(stored.rerunChecks) && stored.rerunChecks.length === 1);
  assert.match(stored.summary, /检查 · 构建（执行，通过，退出码 0/);
  assert.match(stored.summary, /对照原要求核对了输出记录/);
  assert.equal(fs.readFileSync(s.file(id, 'task.json'), 'utf8'), taskBefore);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'calls.jsonl'), 'utf8').trim().split('\n').length, callsBefore);

  // A legacy result.json without failurePhase/executorSummary still allows checks-only rerun.
  const legacy = {
    ...stored, status: 'failed', exitCode: 0, failurePhase: 'checks', rerunCount: 1,
    summary: '检查 · 对照原要求核对了输出记录\n[WARNING] 检查 · 构建（执行，失败，退出码 3，计划检查存在失败项。）',
    projectVerification: { source: 'local', status: 'failed', message: '计划检查存在失败项。',
      checks: [{ index: 1, label: '构建', mode: '执行', status: 'failed', exitCode: 3 }] },
  };
  delete legacy.executorSummary;
  fs.writeFileSync(s.file(id, 'result.json'), JSON.stringify(legacy));
  assert.equal((await a.status(id)).canRerunChecks, true);
  const legacyRerun = await a.call('job_rerun_checks', { ticket: id, checks: [passCheck] });
  assert.ok(!legacyRerun.isError, legacyRerun.content?.[0]?.text);
  const legacyDone = await a.until(id, 'done');
  assert.equal(legacyDone.projectVerification.status, 'passed');
  const legacyStored = read(s.file(id, 'result.json'));
  assert.match(legacyStored.summary, /对照原要求核对了输出记录/);
  assert.doesNotMatch(legacyStored.summary, /退出码 3/);

  const slow = { name: '慢检查', command: 'Start-Sleep -Seconds 45', timeoutSeconds: 50 };
  fs.writeFileSync(s.file(id, 'result.json'), JSON.stringify({
    ...legacyStored, status: 'failed', exitCode: 0, failurePhase: 'checks',
    summary: '检查 · 对照原要求核对了输出记录',
    projectVerification: { source: 'local', status: 'failed', message: '计划检查存在失败项。',
      checks: [{ index: 1, label: '慢检查', mode: '执行', status: 'failed', exitCode: 1 }] },
  }));
  const stopRerun = await a.call('job_rerun_checks', { ticket: id, checks: [slow] });
  assert.ok(!stopRerun.isError, stopRerun.content?.[0]?.text);
  const deadline = Date.now() + 15_000;
  let current;
  do {
    current = await a.status(id);
    if (current.verifying && current.canStop) break;
    await delay(100);
  } while (Date.now() < deadline);
  assert.equal(current.canStop, true);
  await a.stop(id);
  const stopped = await a.until(id, 'stopped');
  assert.equal(stopped.failurePhase, 'checks');
  assert.equal(stopped.canRerunChecks, true);
  assert.ok(fs.existsSync(s.file(id, 'stop.request')));
  const resumeRerun = await a.call('job_rerun_checks', { ticket: id, checks: [passCheck] });
  assert.ok(!resumeRerun.isError, resumeRerun.content?.[0]?.text);
  const resumed = await a.until(id, 'done');
  assert.equal(resumed.projectVerification.status, 'passed');
  assert.equal(resumed.failurePhase, undefined);
});

test('卡片折叠展示检查报错摘要并区分仅检查失败状态', async () => {
  const { resultLines } = await import('../src/status-view.mjs');
  const { statusLabel, labels } = await import('../src/activity-view.mjs');
  const { setLanguage } = await import('../src/i18n.mjs');
  const previous = globalThis.document;
  class Element {
    constructor(tag) { this.tag = tag; this.className = ''; this.textContent = ''; this.items = []; }
    append(...items) { this.items.push(...items); }
    replaceChildren(...items) { this.items = items; }
  }
  globalThis.document = { createElement: (tag) => new Element(tag) };
  try {
    const checkLines = resultLines({
      engine: 'opencode', status: 'failed', failurePhase: 'checks', summary: '', problem: '',
      reviewOwner: 'antigravity',
      projectVerification: {
        status: 'failed', exitCode: 0, checks: [
          { index: 1, label: '构建', status: 'failed', exitCode: 3, output: 'FAILED: build broken' },
          { index: 2, label: '其他', status: 'passed', output: 'SHOULD_NOT_SHOW' },
        ],
      },
    });
    const details = checkLines.filter((item) => item.className === 'check-output');
    assert.equal(details.length, 1);
    assert.equal(details[0].open, undefined);
    assert.match(details[0].items[0].textContent, /报错详情 · 构建（退出码 3）/);
    assert.equal(details[0].items[1].className, 'check-output-body');
    assert.equal(details[0].items[1].textContent, 'FAILED: build broken');

    setLanguage('zh-CN');
    assert.equal(statusLabel({ status: 'failed', failurePhase: 'checks' }, labels), '执行完成 · 检查失败');
    assert.equal(statusLabel({ status: 'stopped', failurePhase: 'checks' }, labels), '执行完成 · 检查已停止');
    assert.equal(statusLabel({ status: 'unknown', failurePhase: 'checks' }, labels), '执行完成 · 检查未确认');
    setLanguage('en');
    assert.equal(statusLabel({ status: 'failed', failurePhase: 'checks' }, labels), 'Completed · Checks failed');
    assert.equal(statusLabel({ status: 'stopped', failurePhase: 'checks' }, labels), 'Completed · Checks stopped');
    assert.equal(statusLabel({ status: 'unknown', failurePhase: 'checks' }, labels), 'Completed · Checks unverified');
  } finally {
    setLanguage('zh-CN');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('禁写测试代码约束同样阻止编辑后的检查命令', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'no-test-rerun',
    plan: { goal: '更新配置', steps: ['实施原方案'], constraints: ['不要写测试代码。'],
      managedChecks: [{ name: '检查', command: 'exit 1', timeoutSeconds: 10 }] },
  });
  const id = ticket(receipt);
  await a.until(id, 'failed');
  const rejected = await a.call('job_rerun_checks', {
    ticket: id,
    checks: [{ name: '检查', command: 'node -e "require(\'assert\').strictEqual(1,1)"', timeoutSeconds: 10 }],
  });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /禁写的测试代码/);
});

test('编辑检查重跑通过后可保存修改后的默认检查并复用', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const savedProject = await a.call('project', {
    panel: a.panel, workspace: s.workspace, action: 'save',
    overrides: { ...projectFields, model: 'fake/a', verifier: null },
  });
  assert.ok(!savedProject.isError, savedProject.content?.[0]?.text);
  fs.mkdirSync(path.join(s.workspace, 'sub'));
  const failing = path.join(s.workspace, 'fail-build.cjs');
  fs.writeFileSync(failing, 'console.error("FAILED: original build");\nprocess.exit(3);\n');
  const passing = path.join(s.workspace, 'edited-check.cjs');
  fs.writeFileSync(passing, [
    'const fs = require("node:fs");',
    'fs.writeFileSync("check-env.json", JSON.stringify({ cwd: process.cwd(), flag: process.env.MY_CHECK_FLAG }));',
  ].join('\n'));
  const original = { name: '构建', command: psCommand(failing), timeoutSeconds: 30 };
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'edited-check-save',
    plan: { goal: '更新配置', steps: ['实施原方案'], managedChecks: [original] },
  });
  const id = ticket(receipt);
  const failed = await a.until(id, 'failed');
  assert.equal(failed.failurePhase, 'checks');

  const edited = {
    name: '构建', command: psCommand(passing), directory: 'sub', timeoutSeconds: 45,
    env: { MY_CHECK_FLAG: 'edited' },
  };
  const rerun = await a.call('job_rerun_checks', { ticket: id, checks: [edited] });
  assert.ok(!rerun.isError, rerun.content?.[0]?.text);
  const outcome = await a.until(id, 'done');
  assert.equal(outcome.projectVerification.status, 'passed');
  assert.equal(outcome.failurePhase, undefined);
  const status = await a.status(id);
  assert.equal(status.managedChecks.length, 1);
  assert.equal(status.managedChecks[0].command, edited.command);
  assert.equal(status.managedChecks[0].directory, 'sub');
  assert.deepEqual(status.managedChecks[0].env, { MY_CHECK_FLAG: 'edited' });
  assert.equal(status.saveableChecks.length, 1);
  assert.equal(status.saveableChecks[0].command, edited.command);
  assert.equal(status.saveableChecks[0].directory, 'sub');
  assert.deepEqual(status.saveableChecks[0].env, { MY_CHECK_FLAG: 'edited' });
  assert.equal(status.saveableChecks[0].timeoutSeconds, 45);
  assert.equal(status.saveableChecks[0].alreadyDefault, false);

  const saved = await a.call('job_save_project_check', { ticket: id, checkIndex: 0 });
  assert.ok(!saved.isError, saved.content?.[0]?.text);
  const project = await a.call('project', { panel: a.panel, workspace: s.workspace, action: 'read' });
  assert.equal(project.structuredContent.overrides.verifier.command, edited.command);
  assert.equal(project.structuredContent.overrides.verifier.directory, 'sub');
  assert.deepEqual(project.structuredContent.overrides.verifier.env, { MY_CHECK_FLAG: 'edited' });
  assert.equal(project.structuredContent.overrides.verifier.timeoutSeconds, 45);

  fs.renameSync(path.join(s.workspace, 'sub', 'check-env.json'), path.join(s.workspace, 'sub', 'previous-env.json'));
  const reuseReceipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'edited-check-reuse',
    plan: { goal: '更新配置', steps: ['复用项目检查'], useProjectCheck: true },
  });
  const reuseId = ticket(reuseReceipt);
  const reused = (await a.call('await_result', { ticket: reuseId })).structuredContent;
  assert.equal(reused.status, 'done', JSON.stringify(reused));
  assert.equal(reused.projectVerification.status, 'passed');
  const observed = read(path.join(s.workspace, 'sub', 'check-env.json'));
  assert.equal(observed.flag, 'edited');
  assert.equal(observed.cwd.toLowerCase(), path.join(s.workspace, 'sub').toLowerCase());
});

test('检查重跑超时标记检查未确认并允许再次重跑', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const failing = path.join(s.workspace, 'fail-timeout.cjs');
  fs.writeFileSync(failing, 'process.exit(1);\n');
  const passing = path.join(s.workspace, 'pass-timeout.cjs');
  fs.writeFileSync(passing, 'process.exit(0);\n');
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'checks-timeout',
    plan: { goal: '更新配置', steps: ['实施原方案'],
      managedChecks: [{ name: '构建', command: psCommand(failing), timeoutSeconds: 30 }] },
  });
  const id = ticket(receipt);
  await a.until(id, 'failed');
  const slow = { name: '构建', command: 'Start-Sleep -Seconds 5', timeoutSeconds: 1 };
  const rerun = await a.call('job_rerun_checks', { ticket: id, checks: [slow] });
  assert.ok(!rerun.isError, rerun.content?.[0]?.text);
  const timedOut = await a.until(id, 'unknown');
  assert.equal(timedOut.failurePhase, 'checks');
  assert.equal(timedOut.projectVerification.status, 'unverified');
  assert.equal(timedOut.projectVerification.checks[0].status, 'unverified');
  const status = await a.status(id);
  assert.equal(status.canRerunChecks, true);
  const again = await a.call('job_rerun_checks', {
    ticket: id, checks: [{ name: '构建', command: psCommand(passing), timeoutSeconds: 30 }],
  });
  assert.ok(!again.isError, again.content?.[0]?.text);
  const done = await a.until(id, 'done');
  assert.equal(done.projectVerification.status, 'passed');
  assert.equal(done.failurePhase, undefined);
});

test('非 Antigravity 任务或已有重试任务不能重新运行检查', windows, async (t) => {
  const s = scenario(t);
  const a = await s.start();
  await a.settings({ enabled: true });
  const failing = path.join(s.workspace, 'fail-guard.cjs');
  fs.writeFileSync(failing, 'process.exit(1);\n');
  const passing = path.join(s.workspace, 'pass-guard.cjs');
  fs.writeFileSync(passing, 'process.exit(0);\n');
  const receipt = await a.call('execute_plan', {
    workspace: s.workspace, requestId: 'checks-guard',
    plan: { goal: '更新配置', steps: ['实施原方案'],
      managedChecks: [{ name: '构建', command: psCommand(failing), timeoutSeconds: 30 }] },
  });
  const id = ticket(receipt);
  await a.until(id, 'failed');
  assert.equal((await a.status(id)).canRerunChecks, true);
  const retry = retryTicket(id);
  const retryDirectory = path.join(s.data, 'jobs', retry);
  fs.mkdirSync(retryDirectory, { recursive: true });
  fs.writeFileSync(path.join(retryDirectory, 'task.json'), fs.readFileSync(s.file(id, 'task.json')));
  assert.equal((await a.status(id)).canRerunChecks, undefined);
  const passCheck = { name: '构建', command: psCommand(passing), timeoutSeconds: 30 };
  const blocked = await a.call('job_rerun_checks', { ticket: id, checks: [passCheck] });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /重试任务/);
  fs.rmSync(retryDirectory, { recursive: true, force: true });
  assert.equal((await a.status(id)).canRerunChecks, true);
  const task = read(s.file(id, 'task.json'));
  delete task.reviewOwner;
  fs.writeFileSync(s.file(id, 'task.json'), JSON.stringify(task));
  assert.equal((await a.status(id)).canRerunChecks, undefined);
  const legacy = await a.call('job_rerun_checks', { ticket: id, checks: [passCheck] });
  assert.equal(legacy.isError, true);
  assert.match(legacy.content[0].text, /Antigravity/);
});
