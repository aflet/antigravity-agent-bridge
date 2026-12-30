import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { ownsScratch } from './jobs.mjs';
import { localPath, samePath, sensitivePath as sensitive, sensitiveTarget, within } from './working-paths.mjs';

function broadDirectory(folder) {
  return samePath(folder, path.parse(folder).root) || samePath(folder, homedir()) || samePath(folder, tmpdir()) ||
    /^[a-z]:[\\/]Users(?:[\\/][^\\/]+)?$/i.test(folder);
}

function scratchOwned(job) {
  return Boolean(job.scratch && ownsScratch(job));
}

function relativeSensitive(target, root) {
  if (!within(root, target)) return true;
  const relative = path.relative(root, target);
  return Boolean(relative) && sensitive.test(relative);
}

function sensitiveOutside(target, workspace) {
  const a = workspace.split(/[\\/]+/).filter(Boolean).map(part => part.toLowerCase());
  const b = target.split(/[\\/]+/).filter(Boolean).map(part => part.toLowerCase());
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) ++i;
  const rest = b.slice(i).join('/');
  return Boolean(rest) && sensitive.test(rest);
}

function safeContained(value, roots, reals, { allowDirectory = false } = {}) {
  if (typeof value !== 'string' || !value || /[\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (value.split(/[\\/]/).includes('..')) return false;
  if (!path.isAbsolute(value) && sensitive.test(value)) return false;
  if (!path.isAbsolute(value) && /^[a-z]:/i.test(value)) return false;
  const target = path.isAbsolute(value) ? value : path.resolve(roots[0], value);
  if (!localPath(target)) return false;
  const rootIndex = roots.findIndex(root => within(root, target));
  if (rootIndex < 0 || relativeSensitive(target, roots[rootIndex])) return false;
  try {
    let probe = target;
    while (!existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
    const realProbe = realpathSync.native(probe);
    if (!localPath(realProbe)) return false;
    const realIndex = reals.findIndex(root => within(root, realProbe));
    if (realIndex < 0 || relativeSensitive(realProbe, reals[realIndex])) return false;
    if (existsSync(target)) {
      const info = statSync(target);
      if (info.isDirectory() && !allowDirectory) return false;
      const realTarget = realpathSync.native(target);
      if (!localPath(realTarget)) return false;
      const targetIndex = reals.findIndex(root => within(root, realTarget));
      if (targetIndex < 0 || relativeSensitive(realTarget, reals[targetIndex])) return false;
    }
  } catch { return false; }
  return true;
}

function editTargets(call) {
  const values = [];
  const add = value => { if (typeof value === 'string' && value) values.push(value); };
  if (Array.isArray(call.filePaths)) for (const value of call.filePaths) add(value);
  add(call.filePath);
  add(call.edit?.file);
  if (Array.isArray(call.locations)) for (const location of call.locations) add(location?.path);
  if (Array.isArray(call.content)) for (const block of call.content) add(block?.path);
  const input = call.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const key of ['path', 'file_path', 'filePath', 'source', 'destination', 'dest', 'from', 'to', 'old_path', 'new_path', 'target']) {
      add(input[key]);
    }
  }
  return [...new Set(values)];
}

export function workspaceEditAllowed(call, job) {
  if (!['edit', 'delete', 'move'].includes(call.kind)) return false;
  if (!localPath(job.workspace)) return false;
  const roots = [job.workspace];
  const realWorkspace = realpathSync.native(job.workspace);
  const reals = [realWorkspace];
  if (!samePath(realWorkspace, job.workspace)) { roots.push(realWorkspace); reals.push(realWorkspace); }
  if (scratchOwned(job)) {
    const realScratch = realpathSync.native(job.scratch);
    roots.push(job.scratch); reals.push(realScratch);
    if (!samePath(realScratch, job.scratch)) { roots.push(realScratch); reals.push(realScratch); }
  }
  const targets = editTargets(call);
  if (!targets.length) return false;
  const allowDirectory = call.kind !== 'edit';
  return targets.every(target => safeContained(target, roots, reals, { allowDirectory }));
}

function readTargets(call) {
  const values = [];
  const add = value => { if (typeof value === 'string' && value) values.push(value); };
  if (call.filePath) add(call.filePath);
  if (Array.isArray(call.filePaths)) for (const value of call.filePaths) add(value);
  if (Array.isArray(call.locations)) for (const location of call.locations) add(location?.path);
  const input = call.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const key of ['path', 'file_path', 'filePath', 'directory']) add(input[key]);
    if (Array.isArray(input.paths)) for (const value of input.paths) add(value);
  }
  return [...new Set(values)];
}

export function externalReadFolder(call, job) {
  if (!['read', 'search'].includes(call.kind)) return;
  if (!localPath(job.workspace)) return;
  const targets = readTargets(call);
  if (!targets.length) return;
  let folder;
  for (const target of targets) {
    if (!localPath(target)) return;
    if (target.split(/[\\/]/).includes('..')) return;
    try {
      const actual = realpathSync.native(target);
      if (!localPath(actual) || !samePath(actual, target)) return;
      if (within(job.workspace, actual) || (scratchOwned(job) && within(job.scratch, actual))) return;
      if (sensitiveOutside(actual, job.workspace)) return;
      const info = statSync(actual);
      if (!info.isFile() && !info.isDirectory()) return;
      const parent = info.isDirectory() ? actual : path.dirname(actual);
      if (!samePath(realpathSync.native(parent), parent)) return;
      if (broadDirectory(parent) || sensitiveOutside(parent, job.workspace)) return;
      if (within(parent, job.workspace) || samePath(parent, job.workspace)) return;
      if (folder && !samePath(folder, parent)) return;
      folder = parent;
    } catch { return; }
  }
  return folder;
}

// Scratch files are scoped to the original directory identity, never to an extension alone.
function scratchFile(job, file) {
  if (!job.scratch || !localPath(file) || file.split(/[\\/]/).includes('..') ||
      sensitive.test(path.basename(file)) || !/\.(py|js|mjs|cjs|html|css|txt|csv|md|svg|png|jpg|jpeg|pdf)$/i.test(file)) return false;
  const parent = path.dirname(file);
  return ownsScratch(job) && (samePath(parent, job.scratch) || samePath(parent, realpathSync.native(job.scratch)));
}

export const scratchRead = Symbol('task-only read');
export function readKey(call, job) {
  const name = call.filePath;
  if (!call.singleRead || !localPath(name)) return;
  const sensitiveName = sensitiveTarget(name, [job.workspace, job.scratch]);
  try {
    const scratch = scratchFile(job, name);
    if (!scratch && sensitiveName) return;
    const file = realpathSync.native(name);
    if (!localPath(file) || !statSync(file).isFile() ||
        call.locations?.some(loc => !localPath(loc.path) || realpathSync.native(loc.path) !== file)) return;
    if (scratch) {
      const info = lstatSync(name);
      if (info.isFile() && info.nlink === 1 && scratchFile(job, file) &&
          call.locations?.every(loc => scratchFile(job, loc.path)) !== false) return scratchRead;
      return;
    }
    if (sensitiveTarget(file, [job.workspace, job.scratch])) return;
    return file;
  } catch { /* A nonexistent file cannot receive a reusable grant. */ }
}

// Only structured creation of a declared output or a disposable task file.
// This never authorizes shell execution, overwrites, or permission changes.
function newTaskFile(call, job, scripts) {
  if (!call.singleWrite) return false;
  const name = call.filePath;
  if (name.split(/[\\/]/).includes('..') ||
      (path.isAbsolute(name) ? !localPath(name) : /^[a-z]:/i.test(name))) return false;
  const file = path.resolve(job.workspace, name);
  if (!localPath(file) || sensitive.test(path.basename(file)) ||
      call.locations?.some(loc => !localPath(loc.path) || !samePath(loc.path, file)) ||
      call.content?.some(block => block.type === 'diff' && (block.oldText != null ||
        !localPath(block.path) || !samePath(block.path, file)))) return false;
  try {
    const parent = path.dirname(file);
    const output = !sensitiveTarget(file, [job.workspace]) && within(job.workspace, file) &&
      job.realTargets?.some(target => samePath(target, file)) && samePath(realpathSync.native(parent), parent);
    if (!output) {
      // The plugin data directory can itself be a Windows junction. Check
      // the actual job-owned temp root, never a sibling, subfolder or link.
      if (!scratchFile(job, file)) return false;
    }
    if (lstatSync(file, { throwIfNoEntry: false })) return false;
    if (!output && /\.(py|js|mjs|cjs)$/i.test(file)) {
      scripts.add(path.join(realpathSync.native(parent), path.basename(file)));
    }
    return true;
  } catch { return false; }
}

// Only a structured local edit of a script this controller let the task
// create. Never infer an edit from a command, a patch, or a displayed path.
function editScratchScript(call, job, scripts) {
  if (!scripts.size || !call.edit) return false;
  const { file } = call.edit;
  try {
    if (!scratchFile(job, file) || !scripts.has(realpathSync.native(file))) return false;
    const info = lstatSync(file);
    return info.isFile() && info.nlink === 1 &&
      !call.locations?.some(loc => !localPath(loc.path) || !samePath(loc.path, file)) &&
      !call.content?.some(block => block.type === 'diff' && (!localPath(block.path) || !samePath(block.path, file)));
  } catch { return false; }
}

// Bind a grant to one regular file in the original task folder. A file
// replaced in-place must not inherit an earlier grant for the same name.
function scriptVersion(job, file) {
  if (!scratchFile(job, file)) return;
  const actual = realpathSync.native(file);
  if (!scratchFile(job, actual) || path.basename(actual) !== path.basename(file)) return;
  const stat = () => lstatSync(file, { bigint: true });
  const version = s => [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(':');
  const before = stat();
  if (!before.isFile() || !before.ino || before.nlink !== 1n || before.size > 2_097_152n) return;
  const fd = openSync(file, 'r');
  try {
    const stamp = version(before);
    if (version(fstatSync(fd, { bigint: true })) !== stamp) return;
    const data = Buffer.alloc(Number(before.size));
    if (readSync(fd, data, 0, data.length, 0) !== data.length || version(stat()) !== stamp ||
        realpathSync.native(file) !== actual || !ownsScratch(job)) return;
    const id = [actual, before.dev, before.ino, before.birthtimeNs].join(':');
    return { actual, id, stamp, digest: createHash('sha256').update(data).digest('hex') };
  } finally { closeSync(fd); }
}

function taskScript(job, scripts, call, command) {
  const run = command?.scriptPath;
  if (!run && (!call.singleWrite || !scripts.size)) return;
  const file = run || call.filePath;
  try {
    if (!run && (call.locations?.some(loc => !localPath(loc.path) || !samePath(loc.path, file)) ||
        call.content?.some(block => block.type === 'diff' && (!localPath(block.path) || !samePath(block.path, file))))) return;
    const snapshot = scriptVersion(job, file);
    if (!snapshot || (!run && !scripts.has(snapshot.actual))) return;
    const taskScope = run ? 'script' : 'overwrite';
    // Writes may change this file, but must never grant permission to run it.
    const identity = JSON.stringify([taskScope, job.engine, call.tool, job.workspace, snapshot.id,
      ...(run ? [call.input.command, snapshot.stamp, snapshot.digest] : [])]);
    return { taskScope, scriptPath: file, identity, stamp: snapshot.stamp, digest: snapshot.digest };
  } catch { /* Unverifiable files can only receive a single explicit answer. */ }
}

export function taskFiles(job) {
  const scripts = new Set();
  return {
    canWrite: call => newTaskFile(call, job, scripts) || editScratchScript(call, job, scripts),
    script: (call, command) => taskScript(job, scripts, call, command),
  };
}
