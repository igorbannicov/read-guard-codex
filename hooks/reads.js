// Recognize common literal read commands without ever evaluating shell source.
// This deliberately is not a general Bash/PowerShell interpreter.
const path = require('node:path');

function tokenize(command) {
  const result = [];
  let word = '', quote = '', active = false;
  const push = () => { if (active) result.push({ value: word }); word = ''; active = false; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) {
        if (quote === "'" && command[i + 1] === "'") { word += c; i++; }
        else quote = '';
      } else if (c === '`' && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; active = true; }
    else if (c === '`' && i + 1 < command.length) { word += command[++i]; active = true; }
    else if (/[;|&()\r\n]/.test(c)) {
      push();
      if (command[i + 1] === c && /[|&]/.test(c)) i++;
      result.push({ op: c });
    } else if (/\s/.test(c)) push();
    else { word += c; active = true; }
  }
  push();
  return quote ? [] : result;
}

const name = value => value.replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '').toLowerCase();
const integer = value => /^\d+$/.test(value || '') ? Number(value) : undefined;
const literal = value => typeof value === 'string' && value.length > 0 && !/[$`*?\[\]<>\n]/.test(value);

function option(args, ...names) {
  const i = args.findIndex(a => names.includes(a.toLowerCase()));
  return i < 0 ? undefined : integer(args[i + 1]);
}

function bound(args) {
  const cmd = name(args[0] || '');
  if (['select-object', 'select'].includes(cmd)) {
    const count = option(args, '-first', '-last');
    if (count !== undefined) return { count, start: option(args, '-skip') || 0, tail: args.some(a => a.toLowerCase() === '-last') };
  }
  if (['head', 'tail'].includes(cmd)) {
    let count = option(args, '-n', '--lines');
    if (count === undefined) {
      const short = args.find(a => /^-\d+$/.test(a));
      count = short ? Number(short.slice(1)) : !args.slice(1).some(a => a.startsWith('-')) ? 10 : undefined;
    }
    if (count !== undefined) return { count, start: 0, tail: cmd === 'tail' };
  }
  return undefined;
}

function shellReads(command, cwd, depth = 0) {
  if (depth > 3) return [];
  const tokens = tokenize(command), segments = [];
  let current = [];
  for (const t of tokens) {
    if (t.op) { segments.push({ args: current, op: t.op }); current = []; }
    else current.push(t.value);
  }
  segments.push({ args: current });
  const reads = [];
  for (let i = 0; i < segments.length; i++) {
    const { args, op } = segments[i];
    const cmd = name(args[0] || '');
    if (['cd', 'set-location', 'sl'].includes(cmd) && literal(args[1])) { cwd = path.resolve(cwd, args[1]); continue; }
    if (['bash', 'sh', 'pwsh', 'powershell'].includes(cmd)) {
      const j = args.findIndex(a => ['-c', '-lc', '-command'].includes(a.toLowerCase()));
      if (j >= 0 && args[j + 1]) reads.push(...shellReads(args[j + 1], cwd, depth + 1));
      continue;
    }
    if (!['get-content', 'gc', 'cat', 'type', 'head', 'tail', 'sed'].includes(cmd)) continue;
    let range, files = [];
    if (cmd === 'sed') {
      const j = args.findIndex(a => /^\d+(,\d+)?p$/.test(a));
      if (!args.includes('-n') || j < 0) continue;
      const [first, last = first] = args[j].slice(0, -1).split(',').map(Number);
      range = { start: first - 1, count: Math.max(0, last - first + 1) };
      files = args.slice(j + 1).filter(a => !a.startsWith('-'));
    } else {
      const powershell = ['get-content', 'gc', 'type'].includes(cmd) || (cmd === 'cat' && process.platform === 'win32');
      range = powershell ? undefined : bound(args);
      if (powershell) {
        const count = option(args, '-totalcount', '-head', '-first', '-tail');
        if (count !== undefined) range = { start: 0, count, tail: args.some(a => a.toLowerCase() === '-tail') };
      }
      for (let j = 1; j < args.length; j++) {
        const a = args[j].toLowerCase();
        if (['-literalpath', '-path', '--'].includes(a)) continue;
        const valued = powershell ? ['-totalcount', '-head', '-first', '-tail', '-readcount', '-encoding', '-delimiter'] : ['head', 'tail'].includes(cmd) ? ['-n', '--lines'] : [];
        if (valued.includes(a)) { j++; continue; }
        if (a.startsWith('-')) continue;
        files.push(...args[j].split(',').filter(Boolean));
      }
    }
    // Only the immediate downstream range applies to this read. A bound in
    // another command or after an unknown transform cannot exempt this file.
    if (op === '|') {
      const next = segments[i + 1]?.args || [];
      let downstream = bound(next);
      if (!downstream && ['select-object', 'select'].includes(name(next[0] || '')) && segments[i + 1]?.op === '|') {
        downstream = bound(segments[i + 2]?.args || []);
        if (downstream) downstream = { ...downstream, start: (downstream.start || 0) + (option(next, '-skip') || 0) };
      }
      if (downstream) range = downstream;
    }
    for (const file of files) if (literal(file)) reads.push({ file: path.resolve(cwd, file), range });
  }
  return reads;
}

function extractReads(input) {
  const args = input.tool_input || {};
  const cwd = args.workdir || args.cwd || input.cwd || process.cwd();
  if (['Bash', 'exec_command', 'shell_command', 'shell'].includes(input.tool_name)) {
    const command = args.command ?? args.cmd;
    // Older shell tools pass an argv array such as ["bash", "-lc", "cat file"].
    if (Array.isArray(command)) {
      const j = command.findIndex(a => ['-c', '-lc', '-Command'].includes(a));
      return j >= 0 && typeof command[j + 1] === 'string' ? shellReads(command[j + 1], cwd) : [];
    }
    return typeof command === 'string' ? shellReads(command, cwd) : [];
  }
  if (!/^(Read|read_file|mcp__.*__(read_file|read_text_file))$/.test(input.tool_name || '')) return [];
  const file = args.file_path || args.path;
  if (!literal(file)) return [];
  let range;
  if (Number.isInteger(args.limit) && args.limit >= 0) range = { start: Math.max(0, (args.offset || 1) - 1), count: args.limit };
  else if (Number.isInteger(args.head) && args.head >= 0) range = { start: 0, count: args.head };
  else if (Number.isInteger(args.tail) && args.tail >= 0) range = { start: 0, count: args.tail, tail: true };
  // Offset alone is unbounded: it may return almost the entire file.
  return [{ file: path.resolve(cwd, file), range }];
}

module.exports = { extractReads };
