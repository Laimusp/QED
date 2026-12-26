/**
 * Every test worker: no trace of the Claude Code session or the board's terminal the tests run in (T-225). `npm test`
 * runs in a task's session too, and `qed start` in a test would take that session — and since T-225 refuse a task that
 * is not the terminal's own. The merge check runs the tests from the board's server, which has none of these: here as
 * there. A test that needs one sets it itself.
 */
for (const k of ['CLAUDE_CODE_SESSION_ID', 'QED_SESSION', 'QED_TASK', 'QED_REPO', 'QED_CWD', 'QED_READ_AUTO_EXEC', 'QED_SUBAGENT_ACCESS', 'QED_PORT']) delete process.env[k];
