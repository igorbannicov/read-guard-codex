const fs = require('node:fs');
const path = require('node:path');
const { extractReads } = require('./reads');
const { entries, log, tokens } = require('./common');

const skip = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|ipynb|zip|gz|exe|dll|so|woff2?|ttf)$/i;

function inspect(file) {
  if (skip.test(file)) return;
  try {
    const buffer = fs.readFileSync(file);
    const utf16 = buffer[0] === 0xff && buffer[1] === 0xfe;
    if (!utf16 && buffer.includes(0)) return;
    const text = buffer.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    return { text, lines };
  } catch { return undefined; }
}

function guard(input) {
  const configured = Number(process.env.READ_GUARD_LINES);
  const limit = Number.isInteger(configured) && configured > 0 ? configured : 400;
  const reads = extractReads(input).flatMap(read => {
    const data = inspect(read.file);
    return data ? [{ ...read, ...data }] : [];
  });
  const blocked = reads.filter(r => r.lines.length > limit && (!r.range || r.range.count > limit));
  const session = typeof input.session_id === 'string' ? input.session_id : undefined;
  if (blocked.length) {
    if (session) for (const r of blocked) log({ kind: 'blocked', session, file: r.file, tokens: tokens(r.text) });
    return { hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'read-guard: ' + blocked.map(r => `${path.basename(r.file)} has ${r.lines.length} lines`).join('; ') +
        `. Read at most ${limit} lines at a time. Find the relevant lines with rg -n, then use ` +
        `Get-Content -LiteralPath 'file' | Select-Object -Skip 100 -First ${Math.min(limit, 100)}, ` +
        `or sed -n '101,${100 + Math.min(limit, 100)}p' file. For full coverage, read successive bounded sections.`,
    } };
  }
  // An entire shell call is denied atomically, so only account for parts when
  // none of its reads were blocked. These are attempted, not confirmed reads.
  if (session && reads.some(r => r.range)) {
    const prior = entries();
    for (const r of reads) {
      if (!r.range || !prior.some(e => e.kind === 'blocked' && e.session === session && e.file === r.file)) continue;
      const start = r.range.tail ? Math.max(0, r.lines.length - r.range.count) : r.range.start;
      log({ kind: 'part', session, file: r.file, tokens: tokens(r.lines.slice(start, start + r.range.count).join('\n')) });
    }
  }
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    try {
      const result = guard(JSON.parse(input));
      if (result) console.log(JSON.stringify(result));
    } catch (error) {
      // Advisory guard: invalid input must not break unrelated tool calls.
      console.error(`read-guard: ${error.message}`);
    }
  });
}

module.exports = { guard };
