import { lstatSync, realpathSync, statSync } from 'node:fs';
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

// Only edits of scripts created through this job's own controller qualify.
export function taskWrites(job) {
  const scripts = new Set();
  return call => newTaskFile(call, job, scripts) || editScratchScript(call, job, scripts);
}
