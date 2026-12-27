import { localPath, samePath } from './working-paths.mjs';

// A small, non-evaluating PowerShell grammar for setup checks. No shell
// process, script execution or filesystem access during parsing. Every token
// must belong to a supported production, including the untaken branch.
const token = / +|'[^']*'|"[^"]*"|\$\{env:\w+\}|\$[\w:]+|[-\w.]+|[(){};|,=+]/iy;
const fields = new Set(['name', 'length', 'mode', 'attributes', 'extension', 'lastwritetime']);
const folderVariable = /^\$(?:dir|folder|path|target|targetdir|workdir|workspace|root|projectdir|outputdir)$/i;

function lex(source) {
  const tokens = [];
  for (let at = 0; at < source.length;) {
    token.lastIndex = at;
    const match = token.exec(source);
    if (!match || tokens.length >= 256) return;
    if (match[0][0] !== ' ') tokens.push({ text: match[0], at });
    at = token.lastIndex;
  }
  return tokens;
}

export function parseFolderProbe(source, workspace, otherQuery) {
  const tokens = lex(source);
  if (!tokens?.length) return false;
  const bindings = new Set();
  let pos = 0;
  const peek = () => tokens[pos]?.text.toLowerCase();
  const take = word => {
    if (peek() !== word) return false;
    pos++;
    return true;
  };
  const separated = () => tokens[pos] && tokens[pos - 1].at + tokens[pos - 1].text.length < tokens[pos].at;

  function folder() {
    const text = tokens[pos]?.text;
    if (!text) return false;
    if (!bindings.has(peek())) {
      if (!/^['"]/.test(text)) return false;
      const value = text.slice(1, -1);
      if (!localPath(workspace) || !/^[a-z]:[\\/][\p{L}\p{M}\p{Nd} ._()\\/-]+$/iu.test(value) ||
          value.split(/[\\/]/).some(part => part === '.' || part === '..') ||
          !samePath(value, workspace)) return false;
    }
    pos++;
    return true;
  }

  function directoryCommand(test) {
    if (!take(test ? 'test-path' : 'get-childitem')) return false;
    const flags = new Set();
    while (separated() && peek().startsWith('-')) {
      const flag = peek();
      if (flags.has(flag)) return false;
      flags.add(flag);
      pos++;
      if (flag === '-literalpath') {
        if (!separated() || !folder()) return false;
      } else if (test && flag === '-pathtype') {
        if (!separated() || !take('container')) return false;
      } else if (test || !['-force', '-name'].includes(flag)) return false;
    }
    if (!flags.has('-literalpath')) return false;
    if (test || flags.has('-name')) return true;
    if (!take('|') || !take('select-object') || !separated()) return false;
    if (take('-expandproperty')) return separated() && take('name');
    if (take('-property') && !separated()) return false;
    do {
      if (!fields.has(peek())) return false;
      pos++;
    } while (take(','));
    return true;
  }

  function statement(depth) {
    if (depth > 4) return false;
    if (!depth && folderVariable.test(peek())) {
      const name = peek();
      pos++;
      if (bindings.has(name) || !take('=') || !folder()) return false;
      bindings.add(name);
      return true;
    }
    if (take('if')) {
      if (!take('(') || !directoryCommand(true) || !take(')') ||
          !take('{') || !block(depth + 1) || !take('}')) return false;
      return !take('else') || (take('{') && block(depth + 1) && take('}'));
    }
    if (peek() === 'test-path') return directoryCommand(true);
    if (peek() === 'get-childitem') return directoryCommand(false);
    if (depth && /^(['"])dir_(exists|missing)\1$/i.test(peek())) { pos++; return true; }

    const start = pos;
    // Output of a boolean folder test, optionally prefixed with a label.
    if (take('write-output') || take('write-host') || take('echo')) {
      if (take('(')) {
        if (/^(['"])[a-z_]\w{0,31} *[:=] *\1$/i.test(peek()) && tokens[pos + 2]?.text === '(') {
          pos++;
          return take('+') && take('(') && directoryCommand(true) && take(')') && take(')');
        }
        if (peek() === 'test-path') return directoryCommand(true) && take(')');
      }
    }
    // Reuse the standalone tool and temp-query policies on the original text.
    pos = start;
    while (pos < tokens.length && ![';', '}'].includes(peek())) pos++;
    return pos > start && otherQuery(source.slice(tokens[start].at, tokens[pos]?.at).trim());
  }

  function block(depth) {
    if (!statement(depth)) return false;
    while (take(';') && pos < tokens.length && peek() !== '}') {
      if (!statement(depth)) return false;
    }
    return true;
  }
  return block(0) && pos === tokens.length;
}
