import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { localPath, samePath, sensitivePath as sensitive, within } from './working-paths.mjs';

const tempName = /^(?:OPENCODE_TASK_TEMP|TEMP|TMP|TMPDIR)$/;
const tempRef = /\$(?:(\w+)|\{(\w+)\})/g;
const toolName = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/;
const sensitiveEnv = /^%(?:USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA)%(?=$|[\\/])/i;
const sensitiveVariables = /^\$(?:env:)?(?:userprofile|home|homedrive|homepath|appdata|localappdata|systemroot|windir|programfiles|programdata)\b/i;

function fail() { throw new Error('unsafe bash command'); }

// Split into simple commands. Quotes are removed from words, but command
// substitution, redirects, background jobs and newlines are rejected.
function parse(command) {
  const commands = [];
  let current = [];
  let word = '';
  let started = false;
  let quoted = false;
  const pushWord = () => {
    if (started) {
      current.push({ text: word, quoted });
      word = '';
      started = false;
      quoted = false;
    }
  };
  const pushCommand = () => {
    pushWord();
    if (current.length) commands.push(current);
    current = [];
  };
  for (let i = 0; i < command.length;) {
    const ch = command[i];
    if (ch === '\n' || ch === '\r') fail();
    if (ch === "'") {
      started = true; quoted = true; ++i;
      let closed = false;
      while (i < command.length) {
        if (command[i] === "'") { closed = true; ++i; break; }
        if (command[i] === '\n' || command[i] === '\r') fail();
        word += command[i++];
      }
      if (!closed) fail();
      continue;
    }
    if (ch === '"') {
      started = true; quoted = true; ++i;
      let closed = false;
      while (i < command.length) {
        if (command[i] === '"') { closed = true; ++i; break; }
        if (command[i] === '\n' || command[i] === '\r') fail();
        if (command[i] === '\\' && i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\n' || next === '\r') fail();
          if (next === '"' || next === '\\' || next === '$' || next === '`') { word += next; i += 2; continue; }
          word += command[i++]; continue;
        }
        if ((command[i] === '$' && command[i + 1] === '(') || command[i] === '`') fail();
        word += command[i++];
      }
      if (!closed) fail();
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= command.length) fail();
      word += command[i + 1]; started = true; i += 2; continue;
    }
    if ((ch === '$' && command[i + 1] === '(') || ch === '`') fail();
    if (ch === '<') fail();
    if (ch === '>') {
      // Only fd 2 redirection to /dev/null or stdout is ignored.
      if (started && word === '2' && !quoted) {
        let j = i + 1;
        while (command[j] === ' ') ++j;
        if (command.startsWith('&1', j) && !/[A-Za-z0-9_]/.test(command[j + 2] ?? '')) {
          word = ''; started = false; quoted = false; i = j + 2; continue;
        }
        if (command.startsWith('/dev/null', j) && !/[A-Za-z0-9_.\-/]/.test(command[j + 9] ?? '')) {
          word = ''; started = false; quoted = false; i = j + 9; continue;
        }
      }
      fail();
    }
    if (ch === '&') {
      if (command[i + 1] === '&') { pushCommand(); i += 2; continue; }
      fail();
    }
    if (ch === ';') { pushCommand(); ++i; continue; }
    if (ch === '|') {
      if (command[i + 1] === '|') fail();
      pushCommand(); ++i; continue;
    }
    if (ch === ' ' || ch === '\t') { pushWord(); ++i; continue; }
    word += ch; started = true; ++i;
  }
  pushCommand();
  return commands;
}

function noTraversal(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.startsWith('~')) return false;
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return false;
  return !value.split(/[\\/]/).some(part => part === '..');
}

function tempPath(value, scratch) {
  if (!scratch) return;
  const match = /^\$(?:(\w+)|\{(\w+)\})(.*)$/.exec(value);
  if (!match || !tempName.test(match[1] ?? match[2])) return;
  const rest = match[3];
  if (!rest) return scratch;
  if (!/^[\\/]/.test(rest) || rest.split(/[\\/]/).includes('..')) return;
  return path.resolve(scratch, rest.replace(/^[\\/]+/, ''));
}

function realRoots(workspace, scratch) {
  const roots = [];
  const reals = [];
  const add = root => {
    let real;
    try { real = realpathSync.native(root); } catch { real = path.resolve(root); }
    roots.push(root); reals.push(real);
    if (!samePath(real, root)) { roots.push(real); reals.push(real); }
  };
  add(workspace);
  if (scratch) add(scratch);
  return { roots, reals };
}

function relativeSensitive(target, root) {
  if (!within(root, target)) return true;
  const relative = path.relative(root, target);
  return Boolean(relative) && sensitive.test(relative);
}

function insideRoots(target, roots, reals, { requireReal = false } = {}) {
  if (!localPath(target)) return false;
  const rootIndex = roots.findIndex(root => within(root, target));
  if (rootIndex < 0 || relativeSensitive(target, roots[rootIndex])) return false;
  try {
    let probe = target;
    while (!existsSync(probe)) {
      if (requireReal) return false;
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
    const realProbe = realpathSync.native(probe);
    if (!localPath(realProbe)) return false;
    const realIndex = reals.findIndex(root => within(root, realProbe));
    if (realIndex < 0 || relativeSensitive(realProbe, reals[realIndex])) return false;
    if (existsSync(target)) {
      const realTarget = realpathSync.native(target);
      if (!localPath(realTarget)) return false;
      const targetIndex = reals.findIndex(root => within(root, realTarget));
      if (targetIndex < 0 || relativeSensitive(realTarget, reals[targetIndex])) return false;
    }
  } catch { return false; }
  return true;
}

function wildcardPathToken(token, base, roots, reals) {
  if (typeof token !== 'string' || !token || token.includes('$') || !noTraversal(token)) return false;
  if (/[\p{Cc}\p{Cf}]/u.test(token)) return false;
  const normalized = token.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const parentPart = slash >= 0 ? token.slice(0, slash) : '';
  const namePart = slash >= 0 ? token.slice(slash + 1) : token;
  if (!namePart || /[*?]/.test(parentPart)) return false;
  if (namePart === '.' || namePart === '..' || namePart.startsWith('..')) return false;
  if (!/[^*?]/.test(namePart)) return false;
  if (sensitive.test(namePart) || /^\.(?:git|env|ssh|gemini|aws|gnupg|kube)/i.test(namePart) ||
      /\.(?:pem|key|pfx|kdbx|p12|ppk|jks)\*?$/i.test(namePart)) return false;
  let parent;
  if (!parentPart) parent = base;
  else if (path.isAbsolute(parentPart)) parent = parentPart;
  else if (/^[a-z]:/i.test(parentPart)) return false;
  else parent = path.resolve(base, parentPart);
  if (!localPath(parent) || !existsSync(parent)) return false;
  try {
    if (!statSync(parent).isDirectory()) return false;
  } catch { return false; }
  return insideRoots(parent, roots, reals, { requireReal: true });
}

function safePathToken(token, base, roots, reals, scratch) {
  if (typeof token !== 'string' || !token) return false;
  if (/[*?]/.test(token)) return wildcardPathToken(token, base, roots, reals);
  if (!noTraversal(token)) return false;
  if (!token.includes('$') && !path.isAbsolute(token) && sensitive.test(token)) return false;
  let target;
  const temp = tempPath(token, scratch);
  if (temp) target = temp;
  else {
    if (token.includes('$')) return false;
    if (!path.isAbsolute(token) && /^[a-z]:/i.test(token)) return false;
    target = path.isAbsolute(token) ? token : path.resolve(base, token);
  }
  return insideRoots(target, roots, reals);
}

function literalToken(token) {
  let match;
  tempRef.lastIndex = 0;
  let last = 0;
  let found = false;
  while ((match = tempRef.exec(token))) {
    const name = match[1] ?? match[2];
    if (!tempName.test(name)) return false;
    // An unbraced reference must end at a non-word boundary.
    if (!match[2]) {
      const rest = token.slice(tempRef.lastIndex, tempRef.lastIndex + 1);
      if (/\w/.test(rest)) return false;
    }
    found = true;
    last = tempRef.lastIndex;
  }
  if (token.includes('$')) {
    if (!found) return false;
    // Any other dollar reference is not a literal.
    const stripped = token.replace(/\$(?:\w+|\{\w+\})/g, '');
    if (stripped.includes('$')) return false;
  }
  return true;
}

function isPathOption(tokens) {
  // Returns [options, values] after splitting equals/attached values.
  const flags = [];
  const values = [];
  let literal = false;
  for (let i = 0; i < tokens.length; ++i) {
    const token = tokens[i];
    if (literal) { values.push(token); continue; }
    if (token === '--') { literal = true; continue; }
    if (token.startsWith('-') && token !== '-') {
      flags.push(token);
      const eq = token.indexOf('=');
      if (eq > 0) values.push({ option: token.slice(0, eq), value: token.slice(eq + 1), attached: true });
    } else values.push(token);
  }
  return { flags, values };
}

function validateFiles(tokens, base, roots, reals, scratch, options = {}) {
  const consume = options.consume ?? new Map();
  const reject = options.reject ?? /^$/;
  const max = options.max ?? Infinity;
  const files = [];
  let literal = false;
  for (let i = 0; i < tokens.length; ++i) {
    const token = tokens[i];
    if (!literal && token === '--') { literal = true; continue; }
    if (!literal && token.startsWith('-') && token !== '-') {
      if (reject.test(token)) return false;
      const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
      if (consume.has(name) && !token.includes('=')) {
        if (i + 1 >= tokens.length) return false;
        const value = tokens[++i];
        if (consume.get(name) === 'path') {
          if (!safePathToken(value, base, roots, reals, scratch)) return false;
        }
      } else if (token.includes('=')) {
        const value = token.slice(token.indexOf('=') + 1);
        if (consume.get(name) === 'path' && !safePathToken(value, base, roots, reals, scratch)) return false;
      }
      continue;
    }
    if (token === '-' && options.allowStdin !== false) continue;
    files.push(token);
  }
  if (files.length > max) return false;
  return files.every(file => safePathToken(file, base, roots, reals, scratch));
}

function optionFlags(tokens) {
  return tokens.filter(t => t.startsWith('-') && t !== '-');
}

function allowedReadCommand(name, args, state) {
  const { base, roots, reals, scratch } = state;
  const { values, flags } = isPathOption(args);
  const file = (tokens, options) => validateFiles(tokens, base, roots, reals, scratch, options);
  switch (name) {
    case 'pwd':
      return args.every(a => ['-L', '-P'].includes(a));
    case 'tr':
      return args.every(a => !a.includes('$') || literalToken(a));
    case 'ls': {
      const options = [];
      for (const arg of args) {
        if (arg === '--') continue;
        if (arg.startsWith('-') && arg !== '-') options.push(arg);
        else if (!safePathToken(arg, base, roots, reals, scratch)) return false;
      }
      return true;
    }
    case 'wc': return file(args, { reject: /^--files0-from(=|$)/ });
    case 'file': return file(args);
    case 'head': return file(args, { consume: new Map([['-n', 'value'], ['-c', 'value'], ['--lines', 'value'], ['--bytes', 'value']]) });
    case 'tail': return file(args, { consume: new Map([['-n', 'value'], ['-c', 'value'], ['--lines', 'value'], ['--bytes', 'value']]) });
    case 'nl': return file(args, { consume: new Map([['-b', 'value'], ['-s', 'value'], ['-w', 'value'], ['-v', 'value'], ['-i', 'value'], ['-n', 'value'], ['-h', 'value'], ['-f', 'value'], ['-d', 'value'], ['-l', 'value']]), max: 1 });
    case 'cat': return file(args);
    case 'stat': return file(args, { consume: new Map([['-c', 'value'], ['--format', 'value'], ['--printf', 'value']]), max: 24 });
    case 'sort':
      return file(args, {
        reject: /^(?:-o.*|--output(?:=|$)|--compress-program(?:=|$)|--files0-from(?:=|$)|-T.*|--temporary-directory(?:=|$))/,
        consume: new Map([['-t', 'value'], ['--field-separator', 'value'], ['-k', 'value'], ['--key', 'value'], ['-S', 'value'], ['--buffer-size', 'value']]),
      });
    case 'uniq':
      return file(args, { consume: new Map([['-f', 'value'], ['-s', 'value'], ['-w', 'value'], ['--skip-fields', 'value'], ['--skip-chars', 'value'], ['--check-chars', 'value']]), max: 1 });
    case 'cut':
      return file(args, {
        consume: new Map([['-b', 'value'], ['-c', 'value'], ['-f', 'value'], ['-d', 'value'], ['--delimiter', 'value'], ['--output-delimiter', 'value']]),
      });
    case 'grep': case 'egrep': case 'fgrep': case 'rg': {
      const consume = new Map([
        ['-e', 'value'], ['-f', 'path'], ['-m', 'value'], ['-A', 'value'], ['-B', 'value'], ['-C', 'value'],
        ['--regexp', 'value'], ['--file', 'path'], ['--max-count', 'value'], ['--after-context', 'value'],
        ['--before-context', 'value'], ['--context', 'value'], ['-g', 'value'], ['--glob', 'value'],
        ['-t', 'value'], ['--type', 'value'], ['-T', 'value'], ['--type-not', 'value'],
        ['--include', 'value'], ['--exclude', 'value'], ['--exclude-dir', 'value'],
      ]);
      if (name === 'rg' && args.some(a => a === '--pre' || a.startsWith('--pre='))) return false;
      if (name === 'rg' && args.some(a => a.startsWith('--pre-glob'))) return false;
      let hasPatternOption = false;
      let hasFilesOnly = false;
      let skipNext = false;
      const positional = [];
      for (let i = 0; i < args.length; ++i) {
        const arg = args[i];
        if (skipNext) { skipNext = false; continue; }
        if (arg === '--') { positional.push(...args.slice(i + 1).map(v => ({ file: true, value: v }))); break; }
        if (arg === '--files' || arg === '--file') {
          if (arg === '--files') { hasFilesOnly = true; continue; }
        }
        if (arg.startsWith('-') && arg !== '-') {
          const eq = arg.indexOf('=');
          const flag = eq > 0 ? arg.slice(0, eq) : arg;
          if (flag === '-e' || flag === '--regexp') hasPatternOption = true;
          if (consume.has(flag)) {
            let value;
            if (eq > 0) value = arg.slice(eq + 1);
            else { value = args[++i]; if (value === undefined) return false; }
            if (consume.get(flag) === 'path' && !safePathToken(value, base, roots, reals, scratch)) return false;
          }
          continue;
        }
        positional.push({ file: false, value: arg });
      }
      const files = hasFilesOnly || hasPatternOption ? positional : positional.slice(1);
      return files.every(entry => safePathToken(entry.value, base, roots, reals, scratch));
    }
    case 'diff':
      return file(args, {
        consume: new Map([['-U', 'value'], ['-C', 'value'], ['--unified', 'value'], ['--label', 'value'], ['--exclude', 'value'], ['--exclude-from', 'path']]),
      });
    case 'sed': {
      let quiet = false;
      const positionals = [];
      let literal = false;
      for (let i = 0; i < args.length; ++i) {
        const arg = args[i];
        if (!literal && arg === '--') { literal = true; continue; }
        if (!literal && arg.startsWith('-') && arg !== '-') {
          if (arg === '--in-place' || arg.startsWith('--in-place=') || arg === '--expression' ||
              arg.startsWith('--expression=') || arg === '--file' || arg.startsWith('--file=') ||
              /^-[^-]*[iwe]/.test(arg)) return false;
          if (arg === '-n' || arg === '--quiet' || arg === '--silent') { quiet = true; continue; }
          if (arg.startsWith('--')) {
            if (arg.startsWith('--quiet') || arg.startsWith('--silent')) { quiet = true; continue; }
            return false;
          }
          if (!/^-[nErsuz]+$/.test(arg)) return false;
          if (arg.includes('n')) quiet = true;
          continue;
        }
        positionals.push(arg);
      }
      if (!quiet || !positionals.length) return false;
      const [script, ...files] = positionals;
      if (!script || /[we]/.test(script)) return false;
      return files.every(item => safePathToken(item, base, roots, reals, scratch));
    }
    case 'echo': case 'printf':
      return args.every(arg => literalToken(arg));
    case 'which': {
      if (args.length !== 1 || args[0].startsWith('-')) return false;
      return toolName.test(args[0]);
    }
    case 'command': {
      if (args.length !== 2 || args[0] !== '-v') return false;
      return toolName.test(args[1]);
    }
    case 'git': return gitCommand(args, state);
    default: return false;
  }
}

function gitCommand(args, state) {
  const { base, roots, reals, scratch } = state;
  if (!args.length) return false;
  const [sub, ...rest] = args;
  if (!['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'branch'].includes(sub)) return false;
  if (rest.some(arg => /^--?output(?:=|$)/.test(arg) || arg === '--ext-diff' || arg === '--textconv' ||
      arg === '--exec')) return false;
  if (sub === 'branch') {
    if (rest.some(arg => !arg.startsWith('-') || /^(?:-[dDmMcC]|--delete|--move|--copy|--edit-description|--set-upstream-to|--unset-upstream)/.test(arg))) return false;
    return rest.every(arg => /^--?(?:a|r|v|vv|list|show-current|all|remotes|no-color|color|sort|contains|no-contains|merged|no-merged|points-at|format)$/.test(arg) || arg.startsWith('--format=') || arg.startsWith('--sort=') || arg.startsWith('--contains=') || arg.startsWith('--points-at=') || arg.startsWith('--no-contains='));
  }
  if (rest.some(arg => arg === '-c' || arg === '--config-env')) return false;
  let afterDoubleDash = false;
  for (let i = 0; i < rest.length; ++i) {
    const arg = rest[i];
    if (arg === '--') { afterDoubleDash = true; continue; }
    if (afterDoubleDash) {
      if (!safePathToken(arg, base, roots, reals, scratch)) return false;
      continue;
    }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (flag === '-C' || flag === '--git-dir' || flag === '--work-tree') return false;
      if (flag === '--output' || flag === '--ext-diff' || flag === '--textconv' || flag === '--exec') return false;
      continue;
    }
    if (!safePathToken(arg, base, roots, reals, scratch)) return false;
  }
  return true;
}

export function bashReadOnlyProbe(command, workspace, scratch) {
  if (typeof command !== 'string' || !localPath(workspace)) return false;
  let commands;
  try { commands = parse(command); } catch { return false; }
  if (!commands.length) return false;
  const { roots, reals } = realRoots(workspace, scratch);
  let base;
  try { base = realpathSync.native(workspace); } catch { base = path.resolve(workspace); }
  const state = { base, roots, reals, scratch };
  for (const tokens of commands) {
    if (!tokens.length) return false;
    const word = tokens[0].text;
    if (!word || word.includes('/') || word.includes('\\') || word.includes('$')) return false;
    const name = word.toLowerCase();
    const args = tokens.slice(1).map(token => token.text);
    if (name === 'cd') {
      if (args.length !== 1) return false;
      const target = args[0];
      if (target.startsWith('-') || target.includes('$') || !noTraversal(target) ||
          (!path.isAbsolute(target) && sensitive.test(target))) return false;
      if (!localPath(target) && /^[a-z]:/i.test(target)) return false;
      const resolved = path.isAbsolute(target) ? target : path.resolve(base, target);
      const rootIndex = roots.findIndex(root => within(root, resolved) && !relativeSensitive(resolved, root));
      if (!localPath(resolved) || rootIndex < 0) return false;
      try {
        const real = realpathSync.native(resolved);
        const realIndex = reals.findIndex(root => within(root, real) && !relativeSensitive(real, root));
        if (!localPath(real) || realIndex < 0 || !statSync(real).isDirectory()) return false;
        base = real;
      } catch { return false; }
      continue;
    }
    if (name === 'eval' || name === 'exec' || name === 'source' || name === '.') return false;
    if ([';', '&&', '|'].includes(name)) return false;
    const allowed = allowedReadCommand(name, args, { ...state, base });
    if (!allowed) return false;
  }
  return true;
}

function roughTokens(segment) {
  const tokens = [];
  let word = '';
  let started = false;
  let quote = '';
  for (let i = 0; i < segment.length; ++i) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started) { tokens.push(word); word = ''; started = false; }
      continue;
    }
    word += ch; started = true;
  }
  if (started) tokens.push(word);
  return tokens;
}

function splitSegments(command) {
  const segments = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; ++i) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '\r') { segments.push(current); current = ''; continue; }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(current); current = ''; ++i; continue;
    }
    if (ch === '|') { segments.push(current); current = ''; continue; }
    current += ch;
  }
  segments.push(current);
  return segments.filter(segment => segment.trim());
}

function dangerousTarget(target, workspace, scratch) {
  if (!target) return false;
  const value = target.replace(/^["']|["']$/g, '');
  if (!value) return false;
  if (value.startsWith('~') || sensitiveVariables.test(value) || sensitiveEnv.test(value)) return true;
  const parts = value.split(/[\\/]/);
  if (parts.includes('..')) return true;
  if (value === '.' || value === './' || value === '.\\') return true;
  const normalized = value.replace(/\//g, '\\');
  if (/^[a-z]:\\*$/i.test(normalized) || /^\\+$/.test(normalized) || value === '/') return true;
  if (value === '*' || value === '/*') return true;
  let resolved;
  if (/^[a-z]:[\\/]/i.test(value) || value.startsWith('/') || value.startsWith('\\')) {
    resolved = path.resolve(value);
  } else {
    resolved = path.resolve(workspace, value);
  }
  if (!localPath(resolved)) return true;
  const inside = within(workspace, resolved) || (scratch && within(scratch, resolved));
  if (!inside) return true;
  if (path.relative(workspace, resolved) === '') return true;
  if (scratch && path.relative(scratch, resolved) === '') return true;
  return false;
}

// cd / Set-Location and friends may enter the workspace or its scratch root.
// Unlike deletion targets, the directory itself and '.' are safe. Paths must
// remain inside the confirmed roots and resolve within them (no link escape).
export function unsafeCdTarget(target, workspace, scratch) {
  if (typeof target !== 'string' || !target) return false;
  const value = target.replace(/^["']|["']$/g, '');
  if (!value) return false;
  if (value.startsWith('~') || sensitiveVariables.test(value) || sensitiveEnv.test(value)) return true;
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return true;
  if (value.split(/[\\/]/).includes('..')) return true;
  if (value === '.' || value === './' || value === '.\\') return false;
  if (value === '*' || value === '/*' || value === '\\*') return true;
  let normalized = value;
  if (process.platform === 'win32' && /^\/([a-z])(?:\/|$)/i.test(normalized)) {
    normalized = normalized[1].toUpperCase() + ':' + (normalized.length > 2 ? normalized.slice(2) : '\\');
  }
  const slashed = normalized.replace(/\//g, '\\');
  if (/^[a-z]:\\*$/i.test(slashed) || /^\\+$/.test(slashed) || normalized === '/') return true;
  let resolved;
  if (/^[a-z]:[\\/]/i.test(normalized) || normalized.startsWith('/') || normalized.startsWith('\\')) {
    if (!localPath(normalized)) return true;
    resolved = path.resolve(normalized);
  } else {
    if (/^[a-z]:/i.test(normalized)) return true;
    resolved = path.resolve(workspace, normalized);
  }
  if (!localPath(workspace) || !localPath(resolved)) return true;
  const roots = [workspace];
  if (scratch && localPath(scratch)) roots.push(scratch);
  const rootIndex = roots.findIndex(root => within(root, resolved));
  if (rootIndex < 0 || relativeSensitive(resolved, roots[rootIndex])) return true;
  try {
    let probe = resolved;
    while (!existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) return true;
      probe = parent;
    }
    const realProbe = realpathSync.native(probe);
    if (!localPath(realProbe)) return true;
    const realRoots = roots.map(root => {
      try { return realpathSync.native(root); } catch { return path.resolve(root); }
    });
    const realIndex = realRoots.findIndex(root => within(root, realProbe));
    if (realIndex < 0 || relativeSensitive(realProbe, realRoots[realIndex])) return true;
  } catch { return true; }
  return false;
}

function deleteCommand(tokens, workspace, scratch) {
  const names = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rmdir', 'rd']);
  for (let index = 0; index < tokens.length; ++index) {
    const raw = tokens[index].replace(/^["']|["']$/g, '');
    const base = path.basename(raw.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    if (!names.has(base)) continue;
    const previous = index > 0 ? tokens[index - 1].toLowerCase() : '';
    if (index > 0 && !['-command', '-c', '/c', 'call', '&'].includes(previous) &&
        !['cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe'].includes(path.basename(previous).toLowerCase())) {
      // A deletion command after an option or argument is not the command itself.
      if (![';', '&&', '||', '|'].includes(previous)) continue;
    }
    const args = tokens.slice(index + 1);
    const targets = [];
    const valueFlags = new Set(['-path', '-literalpath', '-filter', '-include', '-exclude', '-credential', '-stream', '--']);
    for (let i = 0; i < args.length; ++i) {
      const token = args[i];
      const lower = token.toLowerCase();
      if (valueFlags.has(lower)) { if (i + 1 < args.length) targets.push(args[++i]); continue; }
      if (token.startsWith('-') || (base !== 'rm' && token.startsWith('/'))) continue;
      targets.push(token);
    }
    for (const target of targets) {
      if (dangerousTarget(target, workspace, scratch)) return true;
    }
    return false;
  }
  return false;
}

const knownExecutables = new Set(['python', 'python3', 'pythonw', 'py', 'node', 'npm', 'npx', 'git', 'pwsh', 'powershell', 'cmd', 'bash', 'sh', 'deno', 'bun']);

function msysToWindows(value) {
  if (process.platform !== 'win32') return value;
  const match = /^\/([a-zA-Z])\//.exec(value);
  if (!match) return value;
  return match[1].toUpperCase() + ':' + value.slice(2);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskScratch(text, scratch) {
  if (typeof scratch !== 'string' || !localPath(scratch) || samePath(scratch, path.parse(scratch).root)) return text;
  const variants = new Set([scratch]);
  try { variants.add(realpathSync.native(scratch)); } catch { /* Missing scratch still masks its declared path. */ }
  for (const root of [...variants]) {
    variants.add(root.replace(/\\/g, '/'));
    variants.add(root.replace(/\//g, '\\'));
  }
  let masked = text;
  for (const value of variants) {
    if (!value || value.length < 3) continue;
    masked = masked.replace(new RegExp(escapeRegExp(value), 'gi'), '<SCRATCH>');
  }
  return masked;
}

function hasTraversal(value) {
  return value.split(/[\\/]/).includes('..');
}

function argumentEscapesRoots(raw, workspace, scratch, commandPosition) {
  let value = raw;
  const redirect = /^(?:\d?[<>]{1,2})(.+)$/.exec(value);
  if (redirect) value = redirect[1];
  if (!value) return false;
  let optionValue = false;
  if (value.startsWith('-') && value !== '-') {
    const eq = value.indexOf('=');
    if (eq < 0) return false;
    optionValue = true;
    value = value.slice(eq + 1);
    if (!value) return false;
  }
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return true;
  if (hasTraversal(value)) return true;
  if (/^(?:\\\\|\/\/)/.test(value)) return true;
  const converted = msysToWindows(value);
  if (/^[a-z]:/i.test(converted) && !localPath(converted)) return true;
  if (!localPath(converted)) return false;
  const resolved = path.resolve(converted);
  if (within(workspace, resolved) || (scratch && within(scratch, resolved))) return false;
  if (commandPosition && !optionValue) {
    const name = path.basename(resolved).toLowerCase().replace(/\.exe$/i, '');
    if (knownExecutables.has(name)) return false;
  }
  return true;
}

// Commands allowed automatically for a task must not pass explicit absolute
// paths, MSYS drive paths, UNC paths or parent traversal outside the task roots.
export function workspaceCommandBounded(command, workspace, scratch) {
  if (typeof command !== 'string' || !localPath(workspace)) return false;
  for (const segment of splitSegments(command)) {
    const tokens = roughTokens(segment);
    if (!tokens.length) continue;
    let commandIndex = 0;
    while (commandIndex < tokens.length && ['&', 'call'].includes(tokens[commandIndex].toLowerCase())) commandIndex++;
    for (let i = 0; i < tokens.length; ++i) {
      if (argumentEscapesRoots(tokens[i], workspace, scratch, i === commandIndex)) return false;
    }
  }
  return true;
}

export function isHighRiskCommand(command, workspace, scratch) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const text = command;
  const lower = text.toLowerCase();
  if (/(?:^|[\s;&|()"'`])(?:sudo|runas)(?:\.exe)?(?=$|[\s;&|()"'])/i.test(text)) return true;
  if (/\bstart-process\b[^\r\n;|&]*-verb\s+["']?runas\b/i.test(text)) return true;
  if (/\breg(?:\.exe)?\s+(?:add|delete|import|copy|restore|save|load)\b/i.test(text)) return true;
  if (/\b(?:bcdedit|diskpart|shutdown|restart-computer|set-executionpolicy)(?:\.exe)?\b/i.test(text)) return true;
  if (/\bformat(?:\.com)?\s+(?:[a-z]:|\/)/i.test(text)) return true;
  if (/\bnet(?:\.exe)?\s+user\b/i.test(text)) return true;
  if (/\bsc(?:\.exe)?\s+(?:create|delete|config)\b/i.test(text)) return true;
  if (/\bgit(?:\.exe)?\s+push\b[^\r\n;|&]*(?:--force(?:-with-lease)?\b|(?:^|\s)-f(?:\s|$)|--mirror\b|--delete\b)/i.test(text)) return true;
  const download = /\b(?:curl|wget|iwr|invoke-webrequest)\b/i.test(text);
  const pipeShell = /\|\s*(?:(?:sudo\s+)?(?:sh|bash|pwsh|powershell|iex|invoke-expression))(?:\.exe)?\b/i.test(text);
  const invokeDownload = /\b(?:iex|invoke-expression)\b/i.test(text) && download;
  if (download && (pipeShell || invokeDownload)) return true;
  // A validated task scratch path may legitimately contain hidden ancestors
  // such as .gemini. Mask only that exact prefix before checking the rest.
  const sensitiveText = maskScratch(text, scratch);
  const sensitiveRaw = /(?:^|[\s"'=])(?:~[\\/])?\.(?:ssh|gemini|aws|gnupg|kube)(?:[\\/]|$)|(?:^|[\s"'=])c:[\\/]windows(?:[\\/]|$)|c:[\\/]program files(?: \(x86\))?(?:[\\/]|$)/i;
  if (/\[(?:system\.)?(?:io\.)?file\]::(?:delete|writeall|appendall|move|copy)/i.test(sensitiveText) ||
      (/\b(?:set-content|add-content|out-file|new-item|copy-item|move-item|rename-item|clear-content)\b/i.test(sensitiveText) &&
        sensitiveRaw.test(sensitiveText))) return true;
  if (sensitiveRaw.test(sensitiveText)) return true;
  const segments = splitSegments(text);
  for (const segment of segments) {
    const tokens = roughTokens(segment);
    if (!tokens.length) continue;
    // A cd to a parent or an outside folder makes relative destructive commands unsafe.
    for (let i = 0; i < tokens.length; ++i) {
      const name = path.basename(tokens[i].replace(/\\/g, '/')).toLowerCase();
      if (name === 'cd' || name === 'set-location' || name === 'pushd' || name === 'sl') {
        const target = tokens[i + 1];
        if (target && unsafeCdTarget(target, workspace, scratch)) return true;
      }
    }
    if (deleteCommand(tokens, workspace, scratch)) return true;
    // Sensitive tokens should not be manipulated by workspace-wide commands.
    for (const token of tokens) {
      if (token.startsWith('-')) continue;
      const value = token.replace(/^["']|["']$/g, '');
      if (!value) continue;
      if (sensitiveEnv.test(value) || sensitiveVariables.test(value)) return true;
      if (value === '.' || value === './' || value === '.\\') continue;
      const converted = msysToWindows(value);
      let resolved;
      if (localPath(converted)) resolved = converted;
      else if (/^[a-z]:/i.test(converted)) {
        if (sensitive.test(value)) return true;
        continue;
      } else if (!path.isAbsolute(converted) &&
          (converted.includes('/') || converted.includes('\\') || converted.startsWith('./') ||
            converted.startsWith('../') || converted === '..')) {
        resolved = path.resolve(workspace, converted);
      } else if (!path.isAbsolute(converted) && sensitive.test(converted)) return true;
      else continue;
      if (!localPath(resolved)) { if (sensitive.test(value)) return true; continue; }
      const inside = within(workspace, resolved) || (scratch && within(scratch, resolved));
      if (inside) {
        const root = within(workspace, resolved) ? workspace : scratch;
        if (relativeSensitive(resolved, root)) return true;
      } else if (sensitive.test(value) || sensitive.test(resolved)) return true;
    }
  }
  // Standalone high-impact tokens after cmd /c or PowerShell -Command.
  if (/\b(?:remove-item|rmdir|rd|del|erase)\b/i.test(lower) && /(?:^|[\s"'=])[a-z]:[\\/]\s*(?:$|[\s;"'])/i.test(text)) return true;
  return false;
}
