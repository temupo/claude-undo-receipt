// A small, forgiving reader for Bash and PowerShell command lines.
// It never runs anything. It only splits text into commands we can recognise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';

/** Pull out heredocs / here-strings so their bodies are not mistaken for commands. */
function liftBodies(src, ps) {
  const bodies = [];
  const keep = (body) => `__BODY${bodies.push(body) - 1}__`;
  if (ps) {
    src = src.replace(/@(['"])\r?\n([\s\S]*?)\r?\n\1@/g, (_, q, body) => ` '${keep(body)}' `);
    return { src, bodies };
  }
  const re = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n([\s\S]*?)(?:^|\n)[ \t]*\2[ \t]*(?=\n|$|\))/;
  for (let m; (m = re.exec(src)); ) {
    src = src.slice(0, m.index) + ` ${keep(m[4])} ` + m[3] + src.slice(m.index + m[0].length);
  }
  return { src, bodies };
}

/** Split into commands. Each word is a list of parts so quoting rules survive. */
function lex(src, ps) {
  const cmds = [];
  let words = [], parts = null;
  const push = (t, lit) => { (parts ??= []).push({ t, lit }); };
  const endWord = () => { if (parts) words.push({ parts }); parts = null; };
  const endCmd = (sep) => { endWord(); if (words.length) cmds.push({ words, sep }); words = []; };
  const esc = ps ? '`' : '\\';
  for (let i = 0; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (c === esc && n !== undefined) {
      if (n === '\r' && src[i + 2] === '\n') i++;
      else if (n !== '\n') push(n, true);
      i++;
    } else if (c === "'") {
      let s = '';
      for (i++; i < src.length; i++) {
        if (src[i] === "'") { if (ps && src[i + 1] === "'") { s += "'"; i++; continue; } break; }
        s += src[i];
      }
      push(s, true);
    } else if (c === '"') {
      let s = '';
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === esc && (ps || /[$`"\\\n]/.test(src[i + 1] ?? ''))) { i++; s += src[i] ?? ''; }
        else s += src[i];
      }
      push(s, false);
    } else if (c === '$' && n === '(') {
      let depth = 0, s = '$';
      for (i++; i < src.length; i++) {
        s += src[i];
        if (src[i] === '(') depth++;
        else if (src[i] === ')' && --depth === 0) break;
      }
      push(s, false);
    } else if (c === '#' && !parts) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (c === '>' ) {
      // "2>" is a stream number, not a word.
      if (parts?.length && /^[\d*&]$/.test(parts.map((p) => p.t).join(''))) parts = null;
      endWord();
      const append = n === '>'; if (append) i++;
      if (src[i + 1] === '&') { i++; while (/[\d-]/.test(src[i + 1] ?? '')) i++; continue; }
      words.push({ redirect: append ? '>>' : '>' });
    } else if (c === '<') { endWord(); words.push({ redirect: '<' }); }
    else if (c === '&' && n === '>') { endWord(); }
    else if (c === '\n' || c === ';') endCmd(';');
    else if (c === '&') {
      if (n === '&') { i++; endCmd('&&'); }
      else if (ps) endWord(); // the call operator
      else endCmd('&');
    } else if (c === '|') { if (n === '|') { i++; endCmd('||'); } else endCmd('|'); }
    else if (/[()]/.test(c) || (/[{}]/.test(c) && (ps || !parts) && !(parts?.at(-1)?.t.endsWith('$')))) endCmd(';');
    else if (/\s/.test(c)) endWord();
    else {
      let s = c;
      while (i + 1 < src.length && /[^\s'"`\\$;&|<>(){}#]/.test(src[i + 1])) s += src[++i];
      // Keep ${name} and backslashes in PowerShell paths together.
      if (s.endsWith('$') && src[i + 1] === '{') { const e = src.indexOf('}', i); if (e > 0) { s += src.slice(i + 1, e + 1); i = e; } }
      push(s, false);
    }
  }
  endCmd(';');
  return cmds;
}

function expand(text, vars, ps) {
  const get = (k) => {
    const key = ps ? k.toLowerCase() : k;
    if (key in vars) return vars[key];
    if (/^(home|userprofile|env:userprofile|env:home)$/i.test(k)) return os.homedir();
    if (/^(env:temp|env:tmp|tmpdir)$/i.test(k)) return os.tmpdir();
    if (/^env:appdata$/i.test(k)) return path.join(os.homedir(), 'AppData', 'Roaming');
    if (/^env:localappdata$/i.test(k)) return path.join(os.homedir(), 'AppData', 'Local');
    return undefined;
  };
  return text.replace(/\$\{([\w:]+)\}|\$((?:env:)?\w+)/gi, (all, a, b) => get(a ?? b) ?? all);
}

/** Turn a command string into [{ argv, redirects, bodies, cwd, background }]. */
export function parseCommands(command, { ps = false, cwd = process.cwd() } = {}) {
  const { src, bodies } = liftBodies(String(command ?? ''), ps);
  const vars = {};
  const out = [];
  let here = cwd;
  const stack = [];
  // Functions defined in the command itself: their bodies are read, so calls to them add nothing.
  const own = new Set([...src.matchAll(/(?:^|[\s;])function\s+([\w-]+)/gi), ...src.matchAll(/(?:^|[\s;&])([\w-]+)\s*\(\)\s*\{/g)].map((m) => m[1].toLowerCase()));
  for (const { words, sep } of lex(src, ps)) {
    const argv = [], redirects = [], used = [];
    const text = (w) => (w.parts ?? []).map((p) => (p.lit ? p.t : expand(p.t, vars, ps))).join('');
    for (let i = 0; i < words.length; i++) {
      if (words[i].redirect) {
        const target = words[i + 1]?.parts ? text(words[++i]) : '';
        if (words[i - 1]?.redirect !== '<' && target) redirects.push({ append: words[i - 1].redirect === '>>', target });
        continue;
      }
      const w = text(words[i]);
      const body = /^__BODY(\d+)__$/.exec(w);
      if (body) { used.push(bodies[+body[1]]); if (!ps) continue; }
      argv.push(w);
    }
    if (ps) {
      const tight = /^\$(\w+)=([\s\S]*)$/.exec(words[0]?.parts?.map((p) => p.t).join('') ?? ''); // $x='...'
      if (tight) {
        if (argv.length === 1 && tight[2]) { vars[tight[1].toLowerCase()] = argv[0].slice(argv[0].indexOf('=') + 1); continue; }
        argv[0] = tight[2]; if (!argv[0]) argv.shift();
      }
      const m = /^\$(\w+)$/.exec(words[0]?.parts?.map((p) => p.t).join('') ?? '');
      if (m && words[1]?.parts?.[0]?.t === '=') {
        const rest = argv.slice(2);
        if (rest.length === 1) { vars[m[1].toLowerCase()] = rest[0]; continue; }
        argv.splice(0, 2); // $x = some-command ...
      }
    } else {
      while (/^[A-Za-z_]\w*=/.test(argv[0] ?? '')) {
        const [k, ...v] = argv.shift().split('=');
        if (!argv.length) vars[k] = v.join('=');
      }
    }
    const SKIP = /^(sudo|doas|command|builtin|exec|time|timeout|nohup|env|then|do|else|elif|if|while|until|!|try|finally|catch|return)$/i;
    while (argv.length && SKIP.test(argv[0])) {
      const was = argv.shift();
      if (/^timeout$/i.test(was)) while (/^(-|\d)/.test(argv[0] ?? '')) argv.shift();
      while (/^(sudo|env)$/i.test(was) && /^(-|[A-Z_]+=)/.test(argv[0] ?? '')) argv.shift();
    }
    if (!argv.length && !redirects.length) continue;
    const verb = (argv[0] ?? '').toLowerCase();
    if (own.has(verb) || /^[+*/-]?=$/.test(argv[1] ?? '')) continue;
    if (/^(popd|pop-location)$/.test(verb)) { here = stack.pop() ?? here; continue; }
    if (/^(pushd|push-location)$/.test(verb)) stack.push(here);
    if (/^(cd|chdir|set-location|push-location|pushd|sl)$/.test(verb)) {
      const to = argv.slice(1).find((a) => !/^(-[A-Za-z]+|\/d)$/.test(a));
      const next = to && resolvePath(to, here);
      // "[ -d x ] && cd x" only moves when x is there.
      const maybe = /^(\[\[?|test)$/.test(out.at(-1)?.argv[0] ?? '') && out.at(-1).sep === '&&';
      if (next && !(maybe && !fs.existsSync(next))) here = next;
      continue;
    }
    out.push({ argv, redirects, bodies: used, cwd: here, sep, background: sep === '&' });
  }
  return out;
}

/** Absolute path, or null when the text holds something we cannot work out. */
export function resolvePath(p, cwd) {
  if (typeof p !== 'string' || !p || /[$*?\0'"<>|]|__BODY\d+__|%\w+%|^[a-z][a-z\d+.-]+:\/\//i.test(p)) return null;
  if (/^HK(CU|LM|CR|U|CC):/i.test(p) || /^(env|function|variable|cert):/i.test(p)) return null;
  if (p === '~' || /^~[\\/]/.test(p)) p = path.join(os.homedir(), p.slice(1));
  if (WIN) {
    if (/^\/tmp(\/|$)/.test(p)) p = path.join(os.tmpdir(), p.slice(4));
    else p = p.replace(/^\/([a-z])(?=\/|$)/i, (_, d) => d.toUpperCase() + ':/');
  }
  return path.resolve(cwd || process.cwd(), p);
}

/** Split PowerShell / POSIX arguments into named options and plain values. */
export function readArgs(args, ps) {
  const SWITCH = /^-(force|recurse|confirm(:.*)?|whatif(:.*)?|nonewline|noclobber|append|passthru|verbose|wait|usebasicparsing|nonewwindow|asjob|r|f)$/i;
  const named = {}, plain = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { plain.push(...args.slice(i + 1)); break; }
    if (/^-./.test(a)) {
      const key = a.replace(/^-+/, '').toLowerCase();
      if (ps && !SWITCH.test(a) && args[i + 1] !== undefined && !/^-[A-Za-z]/.test(args[i + 1])) named[key] = args[++i];
      else named[key.split('=')[0]] = key.includes('=') ? a.slice(a.indexOf('=') + 1) : true;
      continue;
    }
    plain.push(a);
  }
  return { named, plain };
}
