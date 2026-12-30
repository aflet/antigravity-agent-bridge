import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRepairTools } from '../src/repair-tools.mjs';

function put(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

const specs = [
  ['@opencode/cli', 'opencode', '2.5.1'],
  ['@deepseek-ai/dsh', 'dsh', '0.3.0-rc.2'],
  ['@anthropic-ai/claude-code', 'claude', '2.1.358'],
  ['@agentclientprotocol/claude-agent-acp', 'claude-agent-acp', '0.118.1'],
];

function installed(folder, name, cmd, version) {
  put(path.join(folder, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  put(path.join(folder, cmd + '.cmd'));
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-repair-'));
  t.after(() => {
    assert.equal(path.dirname(home), os.tmpdir());
    assert.match(path.basename(home), /^executor-repair-/);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dataRoot = path.join(home, 'plugin');
  fs.mkdirSync(dataRoot);
  const env = {
    Path: path.join(home, 'previous'), SystemRoot: path.join(home, 'Windows'), USERPROFILE: home,
    APPDATA: path.join(home, '用户 & npm'), ProgramFiles: path.join(home, 'Programs'),
  };
  const nodePath = path.join(env.ProgramFiles, 'nodejs', 'node.exe');
  const npm = path.join(path.dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const ps = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const calls = [];
  const state = { node: 'v24.22.3', userPath: '', broken: [], legacy: [], prefix: path.join(env.APPDATA, 'npm') };
  const run = async (exe, args, options) => {
    const target = options.env.EXECUTOR_REPAIR_CLI || exe;
    calls.push({ exe, args, options, target });
    if (args.includes('prefix')) return { stdout: state.prefix };
    if (args.includes('view')) return { stdout: JSON.stringify(state.versions[args[2]]) };
    if (args.includes('install') || args.includes('rebuild')) return state.install(args[args.indexOf('--prefix') + 1], args);
    if (target.endsWith('claude.cmd')) return { stdout: '2.1.358 (Claude Code)' };
    if (state.broken.includes(target)) throw new Error('private-stderr');
    if (target === ps) return { stdout: args.at(-1).includes('GetEnvironmentVariable') ? state.userPath : '5.1.123.0' };
    if (target === nodePath) return { stdout: state.node };
    if (args.at(-1).includes('--help')) return { stdout: state.legacy.includes(target) ? 'old' : '  acp Help' };
    if (target.endsWith('dsh.cmd') || target.endsWith('dsh.exe')) return { stdout: 'dsh ' + (state.dshVersion || '0.3.0-rc.2') };
    if (target.includes('opencode')) return { stdout: 'opencode v2.5.1' };
    throw new Error('Unexpected command');
  };
  function runtime() {
    put(nodePath);
    put(npm);
  }
  const tools = (overrides = {}) => createRepairTools({ env, dataRoot, nodePath, run,
    platform: 'win32', arch: 'x64', ...overrides });
  return { home, dataRoot, env, ps, nodePath, npm, calls, state, runtime, tools };
}

test('从 npm 目录恢复可用 CLI，跳过已损坏的副本，不接受伪造或重复方案', async (t) => {
  const { env, state, tools, calls, dataRoot } = fixture(t);
  const previous = env.Path;
  state.broken.push(put(path.join(env.USERPROFILE, '.opencode', 'bin', 'opencode.exe')));
  state.legacy.push(put(path.join(env.USERPROFILE, '.local', 'bin', 'opencode.exe')));
  const cli = put(path.join(env.APPDATA, 'npm', 'opencode.cmd'));
  const manager = tools();
  const plan = await manager.plan('opencode', 'cli');
  assert.equal(plan.kind, 'path');
  assert.match(plan.detail, /2\.5\.1/);
  assert.ok(plan.detail.includes(cli));
  assert.deepEqual(fs.readdirSync(dataRoot), []);
  assert.equal(env.Path, previous);
  assert.equal((await manager.apply({ ...plan, dir: previous })).ok, false);
  const stages = [];
  assert.equal((await manager.apply(plan, stage => stages.push(stage))).ok, true);
  assert.deepEqual(stages, ['verifying', 'restoring']);
  assert.equal((await manager.apply(plan)).ok, false);
  const cmd = calls.find((call) => call.target === cli);
  assert.equal(cmd.exe, path.join(env.SystemRoot, 'System32', 'cmd.exe'));
  assert.ok(!cmd.args.join(' ').includes(env.APPDATA));
  assert.equal(cmd.options.windowsVerbatimArguments, true);
  assert.deepEqual(env.Path.split(path.delimiter), [path.dirname(cli), previous]);
  assert.equal(env.PATH, undefined);
  const before = calls.length;
  const fresh = { ...env, Path: previous };
  const reopened = tools({ env: fresh });
  reopened.restore();
  reopened.restore();
  assert.equal(fresh.Path, env.Path);
  assert.equal(calls.length, before);
  fs.unlinkSync(cli);
  reopened.restore();
  assert.equal(fresh.Path, previous);
});

test('只从 Windows 系统目录找回 PowerShell，用户 PATH 可以提供独立 CLI', async (t) => {
  const { home, env, ps, tools, calls, state } = fixture(t);
  const original = { ...env };
  put(path.join(env.Path, 'powershell.exe'));
  const manager = tools();
  assert.equal((await manager.plan('opencode', 'shell')).kind, 'guide');
  assert.equal(calls.length, 0);
  put(ps);
  const shell = await manager.plan('dsh', 'shell');
  assert.equal((await manager.apply(shell)).ok, true);
  state.userPath = path.join(home, 'DSH 目录');
  put(path.join(state.userPath, 'dsh.exe'));
  const cli = await manager.plan('dsh', 'cli');
  assert.equal(cli.kind, 'path');
  assert.equal((await manager.apply(cli)).ok, true);
  assert.deepEqual(env.Path.split(path.delimiter).slice(0, 2), [path.dirname(ps), state.userPath]);
  assert.ok(calls.filter(({ exe }) => exe === ps).every(({ args }) => args.includes('-NoProfile') && args.includes('-NonInteractive')));
  let reads = 0;
  const runSync = (file, args) => {
    assert.equal(file, ps);
    assert.ok(args.at(-1).includes('GetEnvironmentVariable'));
    reads++;
    return state.userPath;
  };
  const fresh = { ...original };
  const reopened = tools({ env: fresh, runSync });
  reopened.restore();
  reopened.restore();
  assert.equal(reads, 1);
  assert.equal(fresh.Path, env.Path);
  state.userPath = '';
  const stale = { ...original };
  tools({ env: stale, runSync }).restore();
  assert.ok(!stale.Path.includes(fresh.Path.split(path.delimiter)[1]));
});

test('忽略损坏、越界和未经确认的修复记录，不检查项目目录', async (t) => {
  const { dataRoot, env, tools, calls, home } = fixture(t);
  const project = path.join(home, 'project');
  put(path.join(project, 'opencode.exe'));
  put(path.join(project, 'node_modules', '.bin', 'dsh.cmd'));
  env.Path = [env.Path, path.join(project, 'node_modules', '.bin'), '.', '..', 'relative'].join(path.delimiter);
  const before = env.Path;
  put(path.join(dataRoot, 'repair', 'opencode.json'), JSON.stringify({ dir: project, binary: 'opencode.exe' }));
  put(path.join(dataRoot, 'repair', 'dsh.json'), JSON.stringify({ installation: '../../project', binary: 'dsh.cmd' }));
  put(path.join(dataRoot, 'repair', 'shell.json'), '{');
  const manager = tools();
  manager.restore();
  assert.equal(env.Path, before);
  for (const [engine, id] of [['opencode', 'cli'], ['dsh', 'cli'], ['arbitrary', 'cli'], ['dsh', '../bad']]) {
    assert.equal((await manager.plan(engine, id)).kind, 'guide');
  }
  assert.equal(calls.length, 0);
  assert.equal((await tools({ platform: 'linux' }).plan('opencode', 'cli')).kind, 'guide');
});

test('npm 缺失或 Node 不兼容时仅给出指引，按 Harness 官方 engines 判定', async (t) => {
  const { tools, state, runtime, calls } = fixture(t);
  const manager = tools();
  assert.match((await manager.plan('dsh', 'cli')).detail, /npm/);
  runtime();
  for (const node of ['v22.22.0', 'v24.22.2', 'v25.3.0', 'v26.13.0', 'v27.0.0-pre.1']) {
    state.node = node;
    const plan = await manager.plan('dsh', 'cli');
    assert.equal(plan.kind, 'guide', node);
    assert.match(plan.detail, /24\.22\.3/);
  }
  for (const node of ['v24.22.3', 'v24.23.0', 'v26.13.1', 'v27.0.0']) {
    state.node = node;
    assert.equal((await manager.plan('dsh', 'cli')).kind, 'install', node);
  }
  assert.equal((await tools({ arch: 'ia32' }).plan('opencode', 'cli')).kind, 'guide');
  assert.equal(calls.filter(({ args }) => args.includes('install')).length, 0);
});

test('确认后只在 npm 全局目录安装，重启仍能加载三个引擎和 Claude 适配器', async (t) => {
  const { env, dataRoot, calls, tools, runtime, npm, nodePath, state } = fixture(t);
  const original = env.Path;
  const manager = tools();
  runtime();
  state.install = (folder, args) => {
    assert.equal(folder, state.prefix);
    for (const [name, cmd, version] of specs) {
      if (args.includes(name + '@latest')) installed(folder, name, cmd, version);
    }
  };
  for (const [engine, target] of [['opencode', '@opencode/cli'], ['dsh', '@deepseek-ai/dsh'], ['claude', '@anthropic-ai/claude-code']]) {
    const plan = await manager.plan(engine, 'cli');
    assert.equal(plan.kind, 'install');
    assert.ok(plan.detail.includes(target + '@latest'));
    assert.ok(plan.detail.includes(state.prefix));
    assert.match(plan.detail, /全局目录/);
    assert.equal((await manager.apply(plan)).ok, true);
    const record = JSON.parse(fs.readFileSync(path.join(dataRoot, 'repair', engine + '.json')));
    assert.equal(record.dir, state.prefix);
    assert.equal(record.installation, undefined);
  }
  const installs = calls.filter(({ args }) => args.includes('install'));
  assert.equal(installs.length, 3);
  assert.ok(installs.at(-1).args.includes('@agentclientprotocol/claude-agent-acp@latest'));
  for (const { exe, args, options } of installs) {
    assert.equal(exe, nodePath);
    assert.equal(args[0], npm);
    assert.equal(args[args.indexOf('--prefix') + 1], state.prefix);
    assert.equal(options.cwd, dataRoot);
    assert.ok(args.includes('--global') && args.includes('--bin-links'));
    assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
    assert.ok(!options.shell);
  }
  assert.deepEqual(fs.readdirSync(path.join(dataRoot, 'repair')).sort(), ['claude.json', 'dsh.json', 'opencode.json']);
  assert.deepEqual(env.Path.split(path.delimiter), [state.prefix, original]);
  const fresh = { ...env, Path: original };
  tools({ env: fresh }).restore();
  assert.equal(fresh.Path, env.Path);
});

test('旧版专用目录不再抢占全局命令，不改动旧包、记录或引擎设置', async (t) => {
  const { dataRoot, env, tools, state } = fixture(t);
  const id = 'e89e2900-1234-4000-8111-222222222222';
  const old = put(path.join(dataRoot, 'repair', id, 'bin', 'dsh.cmd'), 'legacy');
  const settings = put(path.join(dataRoot, 'harness.json'), '{"dshEffort":"max"}');
  const record = put(path.join(dataRoot, 'repair', 'dsh.json'), JSON.stringify({ installation: id, binary: 'dsh.cmd' }));
  env.Path = [path.dirname(old), env.Path, state.prefix].join(path.delimiter);
  installed(state.prefix, ...specs[1]);
  tools().restore();
  assert.equal(env.Path.split(path.delimiter)[0], state.prefix);
  assert.ok(!env.Path.includes(id));
  assert.equal(fs.readFileSync(old, 'utf8'), 'legacy');
  assert.equal(JSON.parse(fs.readFileSync(record)).installation, id);
  assert.equal(JSON.parse(fs.readFileSync(settings)).dshEffort, 'max');
});

test('宿主隔离 PATH 时，继承的 APPDATA 不得覆盖指定的 CLI', t => {
  const { tools, state, env } = fixture(t);
  const original = env.Path;
  put(path.join(original, 'opencode.cmd'));
  installed(state.prefix, ...specs[0]);
  tools().restore();
  assert.equal(env.Path, original);
});

test('已安装的 Harness 如果缺失命令，只重建全局入口，不替换版本', async (t) => {
  const { tools, runtime, calls, state } = fixture(t);
  runtime();
  const manager = tools();
  installed(state.prefix, ...specs[1]);
  fs.unlinkSync(path.join(state.prefix, 'dsh.cmd'));
  state.install = (dir, args) => {
    assert.ok(args.includes('rebuild') && args.includes('@deepseek-ai/dsh'));
    put(path.join(dir, 'dsh.cmd'));
  };
  const action = await manager.plan('dsh', 'cli');
  assert.ok(action.detail.includes('@deepseek-ai/dsh@0.3.0-rc.2'));
  assert.equal((await manager.apply(action)).ok, true);
  assert.ok(!calls.some(call => call.args.includes('install')));
});

test('升级只查询当前引擎，固定确认版本，绝不降低版本或接受面板传入的包名', async (t) => {
  const { tools, runtime, calls, state } = fixture(t);
  runtime();
  for (const spec of specs) installed(state.prefix, ...spec);
  const manager = tools();
  state.versions = { '@anthropic-ai/claude-code@latest': '2.1.357', '@agentclientprotocol/claude-agent-acp@latest': '0.120.0' };
  const { plan, versions } = await manager.updates('claude');
  assert.equal(plan.kind, 'upgrade');
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map(p => p.upgrade), [false, true]);
  assert.equal(calls.filter(call => call.args.includes('view')).length, 2);
  assert.ok(!calls.some(call => call.args.includes('install')));
  assert.equal((await manager.apply({ ...plan, tool: 'other' })).ok, false);
  state.install = (folder, args) => {
    assert.ok(args.includes('@agentclientprotocol/claude-agent-acp@0.120.0'));
    assert.ok(!args.some(arg => arg.startsWith('@anthropic-ai/')));
    installed(folder, specs[3][0], specs[3][1], '0.120.0');
  };
  assert.equal((await manager.apply(plan)).ok, true);
  assert.equal((await manager.apply(plan)).ok, false);
  assert.equal((await manager.updates('claude')).plan, undefined);
  state.versions['@deepseek-ai/dsh@latest'] = '0.3.0-rc.11';
  const newer = await manager.updates('dsh');
  assert.equal(newer.plan.kind, 'upgrade');
  installed(state.prefix, specs[1][0], 'dsh', '0.4.0');
  assert.equal((await manager.apply(newer.plan)).ok, false);
  state.versions['@deepseek-ai/dsh@latest'] = 'invalid';
  await assert.rejects(manager.updates('dsh'));
  await assert.rejects(manager.updates('anything'));
});

test('确认前 npm prefix 变化或指向插件私有目录时不安装', async (t) => {
  const { tools, runtime, state, dataRoot, calls } = fixture(t);
  runtime();
  const manager = tools();
  const plan = await manager.plan('opencode', 'cli');
  state.prefix = path.join(dataRoot, 'repair', 'old');
  assert.equal((await manager.apply(plan)).ok, false);
  assert.equal((await manager.plan('opencode', 'cli')).kind, 'guide');
  assert.ok(!calls.some(call => call.args.includes('install')));
});

test('失败时不泄露原始输出，保留既有副本和设置', async (t) => {
  const { dataRoot, state, tools, env, runtime } = fixture(t);
  runtime();
  const manager = tools();
  const before = env.Path;
  const old = put(path.join(before, 'dsh.cmd'), 'previous');
  state.broken.push(old);
  const settings = put(path.join(dataRoot, 'harness.json'), 'configuration');
  const record = put(path.join(dataRoot, 'repair', 'dsh.json'), 'previous record');
  for (const [code, reason] of [['ENOTFOUND', /网络/], ['EACCES', /权限/], ['ENOSPC', /空间/], ['ETIMEDOUT', /超时/], ['other', /未完成/]]) {
    state.install = () => { throw Object.assign(new Error('private-user-data'), { code, stderr: 'private-stderr' }); };
    const plan = await manager.plan('dsh', 'cli');
    const result = await manager.apply(plan);
    assert.equal(result.ok, false);
    assert.match(result.message, reason);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.deepEqual(fs.readdirSync(path.dirname(record)), ['dsh.json']);
    assert.equal(fs.readFileSync(record, 'utf8'), 'previous record');
    assert.equal(fs.readFileSync(old, 'utf8'), 'previous');
    assert.equal(fs.readFileSync(settings, 'utf8'), 'configuration');
    assert.equal(env.Path, before);
  }
  state.install = () => {};
  assert.equal((await manager.apply(await manager.plan('dsh', 'cli'))).ok, false);
  assert.equal(env.Path, before);
});

test('同一数据目录的多个服务在安装期间互斥', async (t) => {
  const { tools, state, runtime, calls } = fixture(t);
  runtime();
  const first = tools();
  const second = tools();
  const stale = await second.plan('dsh', 'cli');
  const entered = Promise.withResolvers();
  const leave = Promise.withResolvers();
  state.install = async (folder) => {
    entered.resolve();
    await leave.promise;
    installed(folder, ...specs[1]);
  };
  const stages = [];
  const pending = first.apply(await first.plan('dsh', 'cli'), stage => stages.push(stage));
  await entered.promise;
  try {
    assert.deepEqual(stages, ['installing']);
    const duplicate = await second.apply(await second.plan('dsh', 'cli'));
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.message, /另一个窗口/);
  } finally { leave.resolve(); }
  assert.equal((await pending).ok, true);
  assert.deepEqual(stages, ['installing', 'verifying']);
  const changed = await second.apply(stale);
  assert.equal(changed.ok, false);
  assert.match(changed.message, /另一个窗口已更新/);
  assert.equal(calls.filter(({ args }) => args.includes('install')).length, 1);
});
test('升级版命令验证失败时仅回退本次变更的包', async (t) => {
  const { tools, runtime, calls, state } = fixture(t);
  runtime();
  installed(state.prefix, ...specs[0]);
  const manager = tools();
  state.versions = { '@opencode/cli@latest': '2.7.0' };
  state.install = (folder, args) => installed(folder, '@opencode/cli', 'opencode', args.at(-1).split('@').at(-1));
  // The simulated launcher still reports 2.5.1 after npm claims 2.7.0.
  const result = await manager.apply((await manager.updates('opencode')).plan);
  assert.equal(result.ok, false);
  assert.match(result.message, /已恢复原版本/);
  assert.deepEqual(calls.filter(c => c.args.includes('install')).map(c => c.args.at(-1)),
    ['@opencode/cli@2.7.0', '@opencode/cli@2.5.1']);
});

test('Harness 升级超时后找回目标版本入口，离线重建一次，并核对版本和 ACP', async t => {
  const { tools, runtime, calls, state } = fixture(t);
  runtime();
  installed(state.prefix, ...specs[1]);
  const manager = tools();
  state.versions = { '@deepseek-ai/dsh@latest': '0.4.0-rc.2' };
  const stages = [];
  state.install = (dir, args) => {
    if (args.includes('install')) {
      state.dshVersion = '0.4.0-rc.2';
      installed(dir, '@deepseek-ai/dsh', 'dsh', state.dshVersion);
      fs.unlinkSync(path.join(dir, 'dsh.cmd'));
      throw Object.assign(new Error('timeout'), { killed: true });
    }
    assert.ok(args.includes('rebuild') && args.includes('--offline') && args.includes('--ignore-scripts'));
    assert.equal(args.at(-1), '@deepseek-ai/dsh');
    put(path.join(dir, 'dsh.cmd'));
  };
  const result = await manager.apply((await manager.updates('dsh')).plan, stage => stages.push(stage));
  assert.equal(result.ok, true);
  assert.deepEqual(stages, ['installing', 'relinking', 'verifying']);
  assert.equal(calls.filter(c => c.args.includes('rebuild')).length, 1);
  assert.equal(calls.find(c => c.args.includes('install')).options.timeout, 15 * 60_000);
  assert.ok(calls.some(c => c.args.at(-1).includes('--profile acp --help')));
});

for (const mode of ['missing', 'broken', 'changed', 'unchanged', 'prefix']) {
  test('npm 中断后仅在已确认的全局目录恢复原版本 · ' + mode, async t => {
    const { tools, runtime, calls, state, home } = fixture(t);
    runtime();
    installed(state.prefix, ...specs[0]);
    state.versions = { '@opencode/cli@latest': '2.7.0' };
    state.install = (dir, args) => {
      if (args.includes('rebuild')) throw new Error('incomplete package');
      if (args.includes('@opencode/cli@2.5.1')) return installed(dir, ...specs[0]);
      if (mode === 'prefix') state.prefix = path.join(home, 'other');
      if (mode === 'changed') installed(dir, specs[0][0], 'opencode', '3.0.0');
      if (mode === 'missing' || mode === 'broken') {
        if (mode === 'missing') fs.unlinkSync(path.join(dir, 'node_modules', specs[0][0], 'package.json'));
        else installed(dir, specs[0][0], 'opencode', '2.7.0');
        fs.unlinkSync(path.join(dir, 'opencode.cmd'));
      }
      throw Object.assign(new Error('private details'), { code: 'ETIMEDOUT' });
    };
    const manager = tools();
    const result = await manager.apply((await manager.updates('opencode')).plan);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.message, /private/);
    const restored = mode === 'missing' || mode === 'broken';
    assert.equal(calls.filter(c => c.args.includes('install')).length, restored ? 2 : 1);
    assert.equal(calls.filter(c => c.args.includes('rebuild')).length, mode === 'broken' ? 1 : 0);
    if (restored) {
      assert.match(result.message, /超时.*已恢复原版本/);
      assert.ok(fs.existsSync(path.join(state.prefix, 'opencode.cmd')));
      assert.ok(calls.some(c => c.args.includes('@opencode/cli@2.5.1')));
    }
  });
}

test('Claude 两个包中仅回退中断前发生变更的包，保留未变的适配器', async t => {
  const { tools, runtime, calls, state } = fixture(t);
  runtime();
  for (const spec of specs.slice(2)) installed(state.prefix, ...spec);
  const manager = tools();
  state.versions = { '@anthropic-ai/claude-code@latest': '2.2.0', '@agentclientprotocol/claude-agent-acp@latest': '0.120.0' };
  state.install = (dir, args) => {
    if (args.includes('@anthropic-ai/claude-code@2.1.358')) return installed(dir, ...specs[2]);
    installed(dir, specs[2][0], 'claude', '2.2.0');
    throw Object.assign(new Error(), { code: 'ECONNRESET' });
  };
  const result = await manager.apply((await manager.updates('claude')).plan);
  assert.match(result.message, /已恢复原版本/);
  const rollback = calls.filter(c => c.args.includes('install')).at(-1).args;
  assert.ok(rollback.includes('@anthropic-ai/claude-code@2.1.358'));
  assert.ok(!rollback.some(arg => arg.includes('claude-agent-acp')));
});
