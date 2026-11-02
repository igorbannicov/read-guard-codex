const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { guard } = require('../hooks/read-guard');
const { extractReads } = require('../hooks/reads');
const { entries } = require('../hooks/common');
const { sum } = require('../hooks/stats');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-guard-codex-'));
const oldLog = process.env.READ_GUARD_LOG;
process.env.READ_GUARD_LOG = path.join(dir, 'log.jsonl');
fs.writeFileSync(path.join(dir, 'large.txt'), Array.from({ length: 401 }, (_, i) => `line ${i + 1}`).join('\n'));
fs.writeFileSync(path.join(dir, 'small.txt'), 'line\n'.repeat(400));
fs.writeFileSync(path.join(dir, 'has spaces.txt'), 'x\n'.repeat(401));
fs.writeFileSync(path.join(dir, 'binary.dat'), Buffer.from([0, 1, 2]));
after(() => {
  if (oldLog === undefined) delete process.env.READ_GUARD_LOG;
  else process.env.READ_GUARD_LOG = oldLog;
  // Only the exact temporary directory created by this test is removed.
  fs.rmSync(dir, { recursive: true, force: true });
});
const input = (command, session = 'test') => ({ tool_name: 'Bash', tool_input: { command }, cwd: dir, session_id: session });
const denied = command => guard(input(command))?.hookSpecificOutput.permissionDecision === 'deny';

test('blocks whole reads, including a missing final newline; threshold is inclusive', () => {
  assert.equal(denied('cat large.txt'), true);
  assert.equal(denied('Get-Content -LiteralPath large.txt'), true);
  assert.equal(denied('cat small.txt'), false);
  assert.equal(denied('cat binary.dat'), false);
  assert.equal(denied('cat missing.txt'), false);
});

test('quoted paths and multiple files are inspected', () => {
  assert.equal(denied('Get-Content -LiteralPath "has spaces.txt"'), true);
  assert.equal(denied('cat small.txt large.txt'), true);
  assert.equal(denied('Get-Content small.txt,large.txt'), true);
  assert.equal(denied('cat -n large.txt'), true);
});

test('bounded Bash and PowerShell reads pass; oversized sections are blocked', () => {
  for (const command of ["sed -n '101,200p' large.txt", 'head -n 100 large.txt', 'head large.txt', 'tail large.txt',
    'Get-Content large.txt -TotalCount 100', 'Get-Content large.txt -Tail 10',
    'Get-Content large.txt | Select-Object -Skip 100 -First 100',
    'Get-Content large.txt | Select-Object -Skip 100 | Select-Object -First 100', 'cat large.txt | head -n 100']) {
    assert.equal(denied(command), false, command);
  }
  assert.equal(denied('head -n 500 large.txt'), true);
  assert.equal(denied('Get-Content large.txt | Select-Object -Skip 100'), true);
  assert.equal(denied('Get-Content large.txt -ReadCount 10'), true);
});

test('bounds do not leak between separate commands or through unknown transforms', () => {
  assert.equal(denied('head -n 10 small.txt; cat large.txt'), true);
  assert.equal(denied('cat large.txt; head -n 10 small.txt'), true);
  assert.equal(denied('cat large.txt | sort | head -n 10'), true);
  assert.equal(denied('echo "cat large.txt"'), false);
  assert.equal(denied('rg -n needle large.txt'), false);
});

test('exec command inputs, wrappers, and literal cwd changes are supported', () => {
  assert.equal(guard({ tool_name: 'Bash', tool_input: { cmd: 'cat large.txt', workdir: dir } })?.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(denied('bash -lc "cat large.txt"'), true);
  assert.equal(denied('powershell -Command "Get-Content large.txt"'), true);
  assert.equal(extractReads(input('cd nested; cat file.txt'))[0].file, path.join(dir, 'nested', 'file.txt'));
});

test('direct Read and filesystem MCP tools support bounded arguments', () => {
  const direct = (tool_name, tool_input) => guard({ tool_name, tool_input, cwd: dir });
  assert.equal(direct('Read', { file_path: 'large.txt' })?.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(direct('Read', { file_path: 'large.txt', offset: 2 })?.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(direct('Read', { file_path: 'large.txt', offset: 2, limit: 50 }), undefined);
  assert.equal(direct('mcp__filesystem__read_text_file', { path: 'large.txt', head: 50 }), undefined);
  assert.equal(direct('apply_patch', { path: 'large.txt' }), undefined);
});

test('stats deduplicate denials and subtract only parts from the same session', () => {
  guard(input('cat large.txt', 'accounting'));
  guard(input('cat large.txt', 'accounting'));
  guard(input('head -n 10 large.txt', 'other-session'));
  guard(input('head -n 10 large.txt', 'accounting'));
  const list = entries().filter(e => e.session === 'accounting');
  assert.equal(list.filter(e => e.kind === 'part').length, 1);
  const s = sum(list);
  assert.equal(s.reads, 1);
  assert.ok(s.parts > 0);
  assert.equal(s.saved, s.blocked - s.parts);
  assert.equal(sum([...list, { ...list.at(-1), tokens: 1e9 }]).saved, 0);
});

test('no parts are logged when another read blocks the same shell call', () => {
  guard(input('cat large.txt', 'atomic'));
  guard(input('head -n 10 large.txt; cat large.txt', 'atomic'));
  assert.equal(entries().filter(e => e.session === 'atomic' && e.kind === 'part').length, 0);
});

test('malformed log lines are skipped, and logging failures do not allow a blocked read', () => {
  fs.appendFileSync(process.env.READ_GUARD_LOG, 'broken\n');
  assert.ok(entries().length > 0);
  const saved = process.env.READ_GUARD_LOG;
  process.env.READ_GUARD_LOG = dir;
  try { assert.equal(denied('cat large.txt'), true); }
  finally { process.env.READ_GUARD_LOG = saved; }
});

test('hook protocol emits valid JSON on denial and no stdout for allowed or malformed input', () => {
  const run = payload => spawnSync(process.execPath, [path.join(__dirname, '../hooks/read-guard.js')], {
    input: payload, encoding: 'utf8', env: process.env,
  });
  const blocked = run(JSON.stringify(input('cat large.txt')));
  assert.equal(blocked.status, 0);
  assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(run(JSON.stringify(input('head -n 10 large.txt'))).stdout, '');
  assert.equal(run('{bad').stdout, '');
});

test('configuration, UTF-16 text, and zero-sized sections are handled', () => {
  const previous = process.env.READ_GUARD_LINES;
  try {
    process.env.READ_GUARD_LINES = '500';
    assert.equal(denied('cat large.txt'), false);
    process.env.READ_GUARD_LINES = '-1';
    assert.equal(denied('cat large.txt'), true);
  } finally {
    if (previous === undefined) delete process.env.READ_GUARD_LINES;
    else process.env.READ_GUARD_LINES = previous;
  }
  fs.writeFileSync(path.join(dir, 'utf16.txt'), '\uFEFF' + 'line\n'.repeat(401), 'utf16le');
  assert.equal(denied('Get-Content utf16.txt'), true);
  assert.equal(denied('head -n 0 large.txt'), false);
});

test('marketplace, portable manifest, and compatibility manifest point to the packaged hook', () => {
  const root = path.resolve(__dirname, '..');
  const portable = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const compat = JSON.parse(fs.readFileSync(path.join(root, '.codex-plugin/plugin.json'), 'utf8'));
  const marketplace = JSON.parse(fs.readFileSync(path.join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  assert.equal(portable.name, compat.name);
  assert.equal(portable.version, compat.version);
  assert.equal(marketplace.plugins[0].source.path, './');
  assert.equal(portable.extensions['com.openai'].hooks, compat.hooks);
  const hooks = JSON.parse(fs.readFileSync(path.join(root, compat.hooks), 'utf8'));
  assert.ok(new RegExp(hooks.hooks.PreToolUse[0].matcher).test('Bash'));
  assert.ok(fs.existsSync(path.join(root, 'hooks/read-guard.js')));
});
