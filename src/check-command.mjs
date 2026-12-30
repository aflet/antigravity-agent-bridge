import { z } from 'zod';

export const reservedCheckEnv = Object.freeze([
  'TEMP',
  'TMP',
  'TMPDIR',
  'OPENCODE_TASK_TEMP',
  'OPENCODE_VERIFY_ARTIFACTS',
  'OPENCODE_VERIFY_OUTPUT_DIRECTORY',
]);

const reservedLower = new Set(reservedCheckEnv.map((key) => key.toLowerCase()));
const envKey = z.string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, '环境变量名须以字母或下划线开头，只能包含字母、数字和下划线。');
const envValue = z.string()
  .max(4096)
  .refine((value) => !/[\0\r\n]/.test(value), '环境变量值不能包含空字符或换行。');

export const checkEnvSchema = z.record(envKey, envValue)
  .refine((value) => Object.keys(value).length <= 32, '检查环境变量最多 32 项。')
  .refine((value) => !Object.keys(value).some((key) => reservedLower.has(key.toLowerCase())),
    '不能覆盖执行器保留的环境变量。');

const cmdCall = /\bcmd(?:\.exe)?\b[^\r\n]*?(?:^|\s)\/[ck](?=\s|$|["'])/i;
const unsafeSet = /(?:\bcmd(?:\.exe)?\s+\/[ck]\s+["']?\s*|[&|(]\s*)set\s+(?!\/a\b)(?!")[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|[^&|)"\r\n])*?\s+[&|)]/i;

export function detectUnsafeCmdSet(command) {
  if (typeof command !== 'string' || !command) return false;
  return cmdCall.test(command) && unsafeSet.test(command);
}

export function assertSafeCheckCommand(command) {
  if (detectUnsafeCmdSet(command)) {
    throw new Error('命令中的 cmd set 语句在 &&、& 或括号前有多余空格，变量值会包含尾部空格。请改用 managedChecks.env 设置环境变量，或在 cmd /c 中使用 set "VAR=VAL" &&。');
  }
}

export function mergeCheckEnv(baseEnv, checkEnv, protectedOverrides) {
  const result = {};
  const caseInsensitive = process.platform === 'win32';
  function apply(source) {
    if (!source || typeof source !== 'object') return;
    for (const [key, raw] of Object.entries(source)) {
      if (raw === undefined || raw === null) continue;
      const value = String(raw);
      if (caseInsensitive) {
        for (const existing of Object.keys(result)) {
          if (existing.toLowerCase() === key.toLowerCase()) delete result[existing];
        }
      }
      result[key] = value;
    }
  }
  apply(baseEnv);
  apply(checkEnv);
  // Internal paths and artifacts always win over user supplied values.
  apply(protectedOverrides);
  return result;
}

export function canonicalCheckEnv(env) {
  if (!env || typeof env !== 'object') return {};
  return Object.fromEntries(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
