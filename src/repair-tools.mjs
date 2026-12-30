import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { engines, globalPackages, changePackages, verifiedPackages, latestVersions, rebuildEntries, recoveryState } from './global-cli.mjs';
import { compareVersions, validVersion } from './update-release.mjs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeSharedJson } from './jobs.mjs';

const execute = promisify(execFile);
const names = { opencode: 'OpenCode', dsh: 'DeepSeek Harness', claude: 'Claude Code', shell: 'Windows PowerShell' };
const binaries = { opencode: ['opencode.cmd', 'opencode.exe'], dsh: ['dsh.cmd', 'dsh.exe'], claude: ['claude.cmd', 'claude.exe'], shell: ['powershell.exe'] };
const guide = (detail) => ({ kind: 'guide', detail });
const failed = (message) => ({ ok: false, message });
const join = (dir, ...rest) => dir && path.join(dir, ...rest);
const separator = path.delimiter;
const pathQuery = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','User')"];

function local(dir) {
  return typeof dir === 'string' && path.isAbsolute(dir) && !/^(?:\\\\|\/\/)/.test(dir)
    && !/[";\u0000-\u001f]/.test(dir) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dir);
}

function directories(values) {
  const dirs = new Map();
  for (const raw of values) {
    const dir = raw?.trim().replace(/^"(.*)"$/, '$1');
    if (!local(dir) || /[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue;
    const key = path.resolve(dir).toLowerCase();
    if (!dirs.has(key)) dirs.set(key, path.resolve(dir));
  }
  return [...dirs.values()];
}

function file(target) {
  try { return local(target) && statSync(target, { throwIfNoEntry: false })?.isFile(); }
  catch { return false; }
}

function acceptsNode(version, engine) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  if (engine !== 'dsh') return major >= 22;
  // @deepseek-ai/dsh@0.3.0-rc.5 declares ^24.22.3 || >=26.13.1.
  return (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)));
}

function failure(error) {
  if (error.killed || error.code === 'ETIMEDOUT') return failed('修复超时，请检查网络连接或程序响应后重试。');
  const category = String(error.code) + ' ' + String(error.stderr ?? '');
  if (/EACCES|EPERM|EROFS/i.test(category)) return failed('没有足够权限，请检查插件数据目录及程序的读写权限。');
  if (/ENOSPC/i.test(category)) return failed('磁盘空间不足，请释放空间后重试。');
  if (/ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|CERT_|EHOST|E[45]\d\d\b/i.test(category)) {
    return failed('无法下载官方 npm 包，请检查网络、代理或证书设置。');
  }
  if (/EBADENGINE|EBADPLATFORM/i.test(category)) return failed('当前 Node.js 版本或 Windows 架构不兼容，请按说明手动安装。');
  return failed('修复未完成，请检查全局安装和 npm 配置后复检。');
}

// A named pipe is released by Windows even if the owning plugin host exits.
async function exclusive(root, action) {
  const name = createHash('sha256').update(realpathSync(root).toLowerCase()).digest('hex');
  const lock = createServer((socket) => socket.destroy());
  const held = await new Promise((resolve, reject) => {
    lock.once('error', (error) => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
    lock.listen({ path: process.platform === 'win32' ? '\\\\.\\pipe\\executor-repair-' + name
      : path.join(root, 'repair.sock'), exclusive: true }, () => resolve(true));
  });
  if (!held) return failed('另一个窗口正在修复环境，请稍后复检。');
  try { return await action(); } finally { lock.close(); }
}

export function createRepairTools({ dataRoot, env = process.env, run = execute, runSync = execFileSync, nodePath = process.execPath,
  platform = process.platform, arch = process.arch }) {
  const root = path.join(dataRoot, 'repair');
  const actions = new WeakMap();
  const variable = Object.hasOwn(env, 'PATH') ? 'PATH' : Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  const initial = env[variable] || '';
  const windows = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const system = path.join(windows, 'System32');
  const shell = path.join(system, 'WindowsPowerShell', 'v1.0');
  const ps = path.join(shell, 'powershell.exe');
  const nodeDirs = [path.dirname(nodePath), join(env.ProgramFiles, 'nodejs'), join(env.LOCALAPPDATA, 'Programs', 'nodejs')];
  const npmDirs = [env.NPM_CONFIG_PREFIX, env.npm_config_prefix, join(env.APPDATA, 'npm')];
  let verifiedPrefix;
  const userDirs = [];
  let userPathLoaded = false;
  const saved = (tool) => path.join(root, tool + '.json');

  function revision(tool) {
    try {
      const status = lstatSync(saved(tool), { bigint: true });
      return [status.ino, status.size, status.mtimeNs].join(':');
    } catch { return ''; }
  }

  // Old releases inserted repair/<uuid>/bin before every system command.
  // Leave those files untouched but never select them, even on an inherited PATH.
  function external(dir) {
    if (!local(dir)) return false;
    const relative = path.relative(root, dir);
    return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  }

  function npmRun(node, npm) {
    return (args, timeout) => invoke(node, [npm, ...args], { timeout });
  }

  function safePrefix(output) {
    const dir = output.trim();
    if (!external(dir) || !directories([dir]).length || path.parse(dir).root === dir) throw new Error('Invalid npm prefix');
    return path.resolve(dir);
  }

  async function globalPrefix(run) {
    return safePrefix((await run(['prefix', '--global'], 6_000)).stdout);
  }

  function known(tool, includeUser = true) {
    if (tool === 'shell') return [shell];
    return directories([...npmDirs, ...nodeDirs, ...initial.split(separator), ...(includeUser ? userDirs : [])]).filter(external);
  }

  function resolved(tool, record) {
    const { dir, installation, binary } = record;
    if (installation !== undefined || !binaries[tool].includes(binary) || !external(dir)) return;
    if (record.userPath === true && tool !== 'shell' && !userPathLoaded && !known(tool, false).includes(dir)) {
      if (!file(ps)) return;
      const result = runSync(ps, pathQuery, { env: { ...env }, cwd: dataRoot, windowsHide: true,
        encoding: 'utf8', timeout: 4_000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      updateUserPath(result);
    }
    // A custom prefix from the user's .npmrc may be absent from the host PATH.
    // Never trust a prefix read only from the saved JSON.
    if (record.global && !known(tool).includes(dir) && tool !== 'shell') {
      if (verifiedPrefix === undefined) {
        verifiedPrefix = '';
        const { node, npm } = runtimeFiles();
        if (node && npm) verifiedPrefix = safePrefix(runSync(node, [npm, 'prefix', '--global'], {
          env: { ...env }, cwd: dataRoot, windowsHide: true, encoding: 'utf8', timeout: 6_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }));
      }
      if (dir === verifiedPrefix && file(path.join(dir, binary))) return dir;
    }
    if (known(tool).includes(dir) && file(path.join(dir, binary))) return dir;
  }

  function restore() {
    if (platform !== 'win32') return;
    const recovered = [];
    for (const tool of ['shell', ...engines]) {
      try {
        if (lstatSync(root).isSymbolicLink()) break;
        const record = saved(tool);
        const stat = lstatSync(record);
        if (!stat.isFile() || stat.size > 8192) continue;
        const dir = resolved(tool, JSON.parse(readFileSync(record, 'utf8')));
        if (dir) recovered.push(dir);
      } catch { /* Ignore invalid records independently. */ }
    }
    // Respect hosts that deliberately restrict PATH. Extra directories must be
    // explicitly restored by the user before they can participate in lookup.
    const inherited = directories(initial.split(separator));
    const allowed = new Set([...recovered, ...inherited].map(dir => dir.toLowerCase()));
    const shared = directories([verifiedPrefix, ...npmDirs, ...recovered, ...inherited]).filter(dir =>
      allowed.has(dir.toLowerCase()) && external(dir) && engines.some(engine => {
        if (!file(path.join(dir, binaries[engine][0]))) return false;
        try { return globalPackages(dir, engine).some(p => p.version && p.linked); }
        catch { return false; }
      }));
    const dirs = [...new Set([...shared, ...recovered])];
    const paths = [...dirs, ...initial.split(separator).filter(entry => {
      const dir = entry.trim().replace(/^"|"$/g, '');
      return (!local(dir) || external(dir)) && !dirs.some(d => d.toLowerCase() === dir.toLowerCase());
    })].filter(Boolean).join(separator);
    if (paths !== (env[variable] || '')) env[variable] = paths;
    return paths;
  }

  function invoke(executable, args, options = {}) {
    return run(executable, args, { env: { ...env }, cwd: dataRoot, windowsHide: true, encoding: 'utf8',
      timeout: 6_000, maxBuffer: 256 * 1024, ...options });
  }

  async function inspect(tool, target, verifyAcp = false) {
    const args = tool === 'shell' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '$PSVersionTable.PSVersion.ToString()'] : ['--version'];
    const check = (flags) => target.endsWith('.cmd')
      ? invoke(path.join(system, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', '""%EXECUTOR_REPAIR_CLI%" ' + flags.join(' ') + '"'],
        { windowsVerbatimArguments: true, timeout: 20_000, env: { ...env, EXECUTOR_REPAIR_CLI: target } })
      : invoke(target, flags, { timeout: 20_000 });
    const { stdout } = await check(args);
    const version = stdout.match(/\bv?(\d+\.\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)/)?.[1];
    if (!version || (tool === 'claude' && (!validVersion(version) || compareVersions(version, '2.1.327') < 0))) return;
    if (tool === 'opencode' && !/(?:^|\s)acp\b|Agent Client Protocol/i.test((await check(['acp', '--help'])).stdout)) return;
    if (tool === 'dsh' && verifyAcp && !/\bacp\b|Agent Client Protocol/i.test((await check(['--profile', 'acp', '--help'])).stdout)) return;
    return version;
  }

  function updateUserPath(stdout) {
    userDirs.splice(0, userDirs.length, ...directories(stdout.trim().split(separator)));
    userPathLoaded = true;
  }

  async function readPath() {
    if (!file(ps)) return;
    try {
      updateUserPath((await invoke(ps, pathQuery)).stdout);
    } catch { /* The standard installation directories still work without the registry. */ }
  }

  function propose(action, label, detail) {
    const plan = Object.freeze({ kind: action.updates ? 'upgrade' : action.install ? 'install' : 'path', label, detail });
    actions.set(plan, { ...action, revision: revision(action.tool) });
    return plan;
  }

  function runtimeFiles() {
    const dirs = directories([...nodeDirs, ...npmDirs, ...initial.split(separator), ...userDirs]).filter(external);
    const npm = dirs.map(dir => path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')).find(file);
    const nodes = dirs.map(dir => path.join(dir, 'node.exe')).filter(file).slice(0, 4);
    return { npm, nodes, node: nodes[0] };
  }

  async function runtime(tool) {
    const { npm, nodes } = runtimeFiles();
    if (!npm) return guide('未找到 npm，请安装含 npm 的 Node.js 后复检。');
    let callsFailedForPrefix = false;
    for (const node of nodes) {
      try {
        if (!acceptsNode((await invoke(node, ['--version'])).stdout, tool)) continue;
        callsFailedForPrefix = true;
        const dir = await globalPrefix(npmRun(node, npm));
        return { node, npm, dir, installed: globalPackages(dir, tool) };
      } catch { /* Try another trusted runtime. */ }
    }
    if (nodes.length && callsFailedForPrefix) return guide('无法确认 npm 全局目录，请运行 npm prefix -g 检查配置。');
    return guide(tool === 'dsh' ? '需要 Node.js 24.22.3 以上的 24.x，或 26.13.1 及以上版本，请升级后复检。'
      : '需要 Node.js 22 或更高版本，请安装后复检。');
  }

  function npmPlan(tool, target, updates) {
    const { dir, installed } = target;
    const allInstalled = installed.every(p => p.version);
    const specs = updates ? updates.map(p => p.name + '@' + p.latest) :
      installed.filter(p => !p.version || !p.linked || allInstalled).map(p => p.name + '@' + (p.version || 'latest'));
    const label = (updates ? '升级 ' : '修复 ') + names[tool] + '（npm 全局）';
    return propose({ tool, ...target, updates, install: true, binary: binaries[tool][0] }, label,
      '在 npm 全局目录 ' + dir + ' 中' + (updates ? '升级' : '安装或修复') + ' ' + specs.join('、') +
      '。使用此目录的其他程序也会受影响。请先结束相关任务。保留设置，不修改系统 PATH。');
  }

  async function updates(tool) {
    if (platform !== 'win32' || !engines.includes(tool)) throw new Error('Unsupported engine');
    const target = await runtime(tool);
    if (!target.dir) throw new Error('Cannot locate global installation');
    const versions = await latestVersions(npmRun(target.node, target.npm), target.installed);
    const available = versions.filter(p => p.upgrade);
    const plan = available.length && target.installed.every(p => p.version && p.linked)
      ? npmPlan(tool, target, available) : undefined;
    return { dir: target.dir, versions, plan };
  }

  async function plan(engine, id) {
    if (platform !== 'win32' || !engines.includes(engine) || !['cli', 'shell'].includes(id)) {
      return guide('此项需要手动处理。');
    }
    const tool = id === 'shell' ? 'shell' : engine;
    if (tool !== 'shell') await readPath();
    let attempts = 0;
    for (const dir of known(tool)) {
      const binary = binaries[tool].find(name => file(path.join(dir, name)));
      if (!binary || (tool === 'claude' && !file(path.join(dir, 'claude-agent-acp.cmd')))) continue;
      if (++attempts > 4) break;
      try {
        const version = await inspect(tool, path.join(dir, binary));
        if (version) return propose({ tool, dir, binary }, '恢复 ' + names[tool] + ' 路径',
          '找到 ' + names[tool] + ' ' + version + '（' + path.join(dir, binary) +
          '）。仅为本插件和子进程恢复路径，不修改系统 PATH。');
      } catch { /* A broken executable must not hide a working copy elsewhere. */ }
    }
    if (tool === 'shell') return guide('系统目录中的 powershell.exe 不可用，请修复 Windows PowerShell 5.1 后复检。');
    if (!['x64', 'arm64'].includes(arch)) return guide('当前 Windows 架构不支持自动安装。');
    const target = await runtime(tool);
    if (!target.dir) return target;
    const { dir, installed } = target;
    if (installed.every(p => p.version && p.linked)) {
      try {
        const binary = binaries[tool][0];
        const version = await inspect(tool, path.join(dir, binary));
        if (version) return propose({ tool, dir, binary, global: true }, '恢复 ' + names[tool] + ' 路径',
          '找到 ' + names[tool] + ' ' + version + '（' + path.join(dir, binary) +
          '）。仅为本插件和子进程恢复路径，不修改系统 PATH。');
      } catch { /* A package with a broken launcher may need relinking. */ }
    }
    return npmPlan(tool, target);
  }

  async function verifyGlobal(action) {
    if (!verifiedPackages(action)) return;
    const version = await inspect(action.tool, path.join(action.dir, action.binary), true);
    if (version && version === globalPackages(action.dir, action.tool)[0].version) return version;
  }

  async function revertUpgrade(action, onStage, cause) {
    const notRestored = failed('升级后验证失败，未能恢复原版本。请检查 npm 全局安装。');
    try {
      // Never overwrite another change made during the upgrade.
      const run = npmRun(action.node, action.npm);
      if (await globalPrefix(run) !== action.dir || revision(action.tool) !== action.revision) return notRestored;
      const state = recoveryState(action);
      if (!state) return notRestored;
      if (state.rollback.length) {
        onStage?.('rollback');
        await changePackages(run, { ...action, updates: state.rollback }, 5 * 60_000);
      }
      if (!await verifyGlobal({ ...action, updates: undefined })) return notRestored;
      return failed((cause ? failure(cause).message + ' ' : '') + '升级后验证失败，已恢复原版本。');
    } catch { return notRestored; }
  }

  async function apply(plan, onStage) {
    const action = actions.get(plan);
    if (!action) return failed('修复方案无效，请重新自检。');
    actions.delete(plan);
    const { tool, dir, binary } = action;
    const stale = () => failed('另一个窗口已更新该项，请复检后再决定是否修复。');
    try {
      mkdirSync(root, { recursive: true });
      if (lstatSync(root).isSymbolicLink()) return failed('插件修复目录不能是链接，请检查后重试。');
      return await exclusive(root, async () => {
        if (revision(tool) !== action.revision) {
          restore();
          return stale();
        }
        const record = { dir, binary };
        let version;
        if (action.install) {
          const { npm, node } = action;
          const run = npmRun(node, npm);
          if (!file(node) || !file(npm) || !acceptsNode((await invoke(node, ['--version'])).stdout, tool) ||
              await globalPrefix(run) !== dir || JSON.stringify(globalPackages(dir, tool)) !== JSON.stringify(action.installed)) {
            return stale();
          }
          onStage?.('installing');
          let cause;
          try { await changePackages(run, action); }
          catch (error) { cause = error; }
          // Only recover within this confirmed operation, never during a check.
          // npm can time out after extracting a new package but before linking it.
          try {
            if (await globalPrefix(run) !== dir || revision(tool) !== action.revision) return stale();
            const state = recoveryState(action);
            if (!state) return stale();
            if (cause && (!action.updates || !state.rollback.length)) return failure(cause);
            if (state.relink.length) {
              onStage?.('relinking');
              await rebuildEntries(run, dir, state.relink);
            }
            onStage?.('verifying');
            // A failed install script can leave apparently usable commands.
            // Only accept a recovered target after timeout and a working ACP CLI.
            if (!cause || cause.killed || cause.code === 'ETIMEDOUT') version = await verifyGlobal(action);
          } catch (error) { cause ??= error; }
          if (!version && action.updates) return revertUpgrade(action, onStage, cause);
          if (!version && cause) return failure(cause);
          verifiedPrefix = dir;
          record.global = true;
        } else {
          if (action.global) record.global = true;
          else if (!known(tool, false).includes(dir)) record.userPath = true;
          onStage?.('verifying');
          version = resolved(tool, record) && await inspect(tool, path.join(dir, binary));
        }
        if (!version) {
          return failed('程序版本或命令不兼容，未启用新路径。请重新自检。');
        }
        if (!action.install) onStage?.('restoring');
        await writeSharedJson(saved(tool), record);
        restore();
        return { ok: true, message: names[tool] + ' ' + version + (action.install ? ' 已通过 npm 全局安装或更新。' : ' 路径已恢复。') };
      });
    } catch (error) { return failure(error); }
  }

  return { restore, plan, apply, updates };
}
