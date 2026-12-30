import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { compareVersions, validVersion } from './update-release.mjs';

// Only these packages can ever be queried or installed. No package specifier,
// registry URL, prefix or command comes from the panel or a model response.
const packages = {
  opencode: [['@opencode/cli', 'opencode']],
  dsh: [['@deepseek-ai/dsh', 'dsh']],
  claude: [['@anthropic-ai/claude-code', 'claude'], ['@agentclientprotocol/claude-agent-acp', 'claude-agent-acp']],
};
const registry = '--registry=https://registry.npmjs.org/';
export const engines = Object.keys(packages);

export function globalPackages(dir, engine) {
  return packages[engine].map(([name, command]) => {
    const location = path.join(dir, 'node_modules', name, 'package.json');
    let version;
    try {
      const pkg = JSON.parse(readFileSync(location, 'utf8'));
      if (pkg.name !== name || !validVersion(pkg.version)) throw new Error('Invalid package');
      version = pkg.version;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const shim = path.join(dir, command + '.cmd');
    return { name, command, version, linked: !!statSync(shim, { throwIfNoEntry: false })?.isFile() };
  });
}

export async function latestVersions(run, installed) {
  return Promise.all(installed.map(async ({ name, version }) => {
    const { stdout } = await run(['view', name + '@latest', 'version', '--json', registry,
      '--prefer-online', '--fetch-retries=0', '--fetch-timeout=12000'], 18_000);
    const latest = JSON.parse(stdout);
    if (!validVersion(latest)) throw new Error('Invalid npm version');
    return { name, version, latest, upgrade: !!version && compareVersions(latest, version) > 0 };
  }));
}

function npmFlags(dir) {
  return ['--global', '--prefix', dir, '--bin-links', '--no-audit', '--no-fund',
    '--workspaces=false', '--engine-strict', '--include=optional', registry, '--fetch-retries=1'];
}

export async function rebuildEntries(run, dir, names) {
  if (names.length) await run(['rebuild', ...npmFlags(dir), '--offline', '--ignore-scripts', ...names], 60_000);
}

export async function changePackages(run, action, timeout = 15 * 60_000) {
  const common = npmFlags(action.dir);
  if (action.updates) {
    await run(['install', ...common, ...action.updates.map(p => p.name + '@' + p.latest)], timeout);
    return;
  }
  const missing = action.installed.filter(p => !p.version).map(p => p.name + '@latest');
  if (missing.length) await run(['install', ...common, ...missing], timeout);
  // A failed npm update may leave a complete package without its Windows shims.
  // Re-link installed packages without replacing the user's installed versions.
  const rebuild = action.installed.filter(p => p.version && (!p.linked || !missing.length)).map(p => p.name);
  await rebuildEntries(run, action.dir, rebuild);
}

// After npm exits, a package may be absent, already at its target version,
// or still at the confirmed old version. Reject any unrelated change.
export function recoveryState(action) {
  const current = globalPackages(action.dir, action.tool);
  const relink = [];
  const rollback = [];
  for (const pkg of current) {
    const before = action.installed.find(p => p.name === pkg.name);
    const update = action.updates?.find(p => p.name === pkg.name);
    if (update) {
      if (pkg.version && pkg.version !== before.version && pkg.version !== update.latest) return;
      if (pkg.version !== before.version || !pkg.linked) rollback.push({ ...update, latest: before.version });
    } else if (before.version && (pkg.version !== before.version || (before.linked && !pkg.linked))) {
      return;
    }
    if (pkg.version && !pkg.linked && (update || !before.version)) relink.push(pkg.name);
  }
  return { relink, rollback };
}

export function verifiedPackages(action) {
  const current = globalPackages(action.dir, action.tool);
  for (const pkg of current) {
    const target = action.updates?.find(p => p.name === pkg.name)?.latest ??
      action.installed.find(p => p.name === pkg.name)?.version;
    if (!pkg.linked || !pkg.version || (target && pkg.version !== target)) return false;
  }
  return true;
}
