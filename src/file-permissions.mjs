import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ownsScratch } from './jobs.mjs';
import { localPath, samePath, sensitivePath as sensitive, within } from './working-paths.mjs';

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
  const sensitiveName = sensitive.test(name);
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
    if (sensitive.test(file)) return;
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
    const output = !sensitive.test(file) && within(job.workspace, file) &&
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
