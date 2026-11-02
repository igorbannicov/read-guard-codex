const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function logFile() {
  return process.env.READ_GUARD_LOG || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'read-guard', 'log.jsonl');
}

function entries() {
  try {
    return fs.readFileSync(logFile(), 'utf8').split('\n').flatMap(line => {
      try {
        const e = JSON.parse(line);
        return ['blocked', 'part'].includes(e.kind) && typeof e.session === 'string' &&
          typeof e.file === 'string' && Number.isFinite(e.tokens) && e.tokens >= 0 && Number.isFinite(e.t) ? [e] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

function log(entry) {
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
    fs.appendFileSync(logFile(), JSON.stringify({ t: Date.now(), ...entry }) + '\n');
  } catch { /* Logging must not disable the guard when the data directory is read-only. */ }
}

module.exports = { entries, log, tokens: text => Math.round(text.length / 4) };
