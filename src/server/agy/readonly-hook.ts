/**
 * Standalone agy PreToolUse command (T-336). agy treats a nonzero exit, an empty reply or invalid JSON
 * as permission to proceed. Keep even the policy import inside the guard and write exactly one verdict.
 */
import fs from 'node:fs';

let allow = false;
try {
  const { isReadOnlyAgyTool } = await import('../readonly-policy.js');
  const cwd = process.env.QED_CWD?.trim() || process.cwd();
  const allowShell = process.env.QED_READ_AUTO_EXEC !== '0';
  allow = isReadOnlyAgyTool(JSON.parse(fs.readFileSync(0, 'utf8')), cwd, { allowShell });
} catch {
  // Invalid input, a broken pipe or an unavailable policy must never grant access.
}
const deny = {
  decision: 'deny',
  reason: 'Разрешено только чтение. Используй read_file, grep_search или простую команду чтения без блоков { } и перенаправлений.',
};
process.stdout.write(JSON.stringify(allow ? { decision: 'allow' } : deny) + '\n');
