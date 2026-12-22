// Turns one tool call into zero or more plain-English "effects".
// Effect: { cat, key, what, undo: 'yes'|'partly'|'no'|'unknown', how, path?, op? }
import os from 'node:os';
import path from 'node:path';
import { parseCommands, readArgs, resolvePath } from './shell.mjs';

export function redact(s) {
  return String(s ?? '')
    .replace(/-----BEGIN[\s\S]*?(-----END[^-]*-----|$)/g, '[hidden key]')
    .replace(/\b(sk-[\w-]{12,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{12,}|xox[a-z]-[\w-]{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|npm_\w{20,}|eyJ[\w-]{8,}\.[\w-]{8,}(\.[\w-]*)?)/g, '[hidden]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [hidden]')
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1[hidden]@')
    .replace(/((?:pass(?:word|wd)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential)[\w-]*["']?\s*(?:[=:]|\s)\s*["']?)([^\s"'&,;]{4,})/gi, '$1[hidden]');
}
export const short = (s, n = 110) => {
  s = redact(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

const home = os.homedir();
const norm = (p) => p.replace(/\\/g, '/');
export const nice = (p) => {
  const a = norm(p), h = norm(home);
  return a.toLowerCase().startsWith(h.toLowerCase() + '/') ? '~' + a.slice(h.length) : a;
};
export const isTemp = (p) => {
  const a = norm(p).toLowerCase(), t = norm(os.tmpdir()).toLowerCase();
  return a === t || a.startsWith(t + '/') || /^(\/private)?\/(tmp|var\/folders)\//.test(a);
};
/** Files whose job is to change how the computer or Claude behaves. */
export function settingsFile(p) {
  const a = nice(p);
  if (/\/\.claude\/projects\/.*\/memory\//.test(a)) return "Claude's memory about you";
  if (/(^|\/)\.claude\/(settings[^/]*\.json|keybindings\.json)$/.test(a)) return "Claude's settings";
  if (/(^|\/)(CLAUDE(\.local)?|AGENTS)\.md$/i.test(a)) return "Claude's standing instructions";
  if (/(^|\/)\.claude\/(skills|agents|commands|hooks|plugins|rules)\//.test(a)) return "Claude's add-ons";
  if (/(^|\/)(\.mcp|claude_desktop_config|\.claude)\.json$/.test(a)) return "Claude's connected tools";
  if (/^~\/\.(bashrc|bash_profile|profile|zshrc|zprofile|zshenv|gitconfig|npmrc|condarc|vimrc)$/.test(a) || /profile\.ps1$/i.test(a)) return 'your terminal or tool settings';
  if (/^~\/\.ssh\//.test(a)) return 'your SSH login setup';
  if (/^~\/\.config\//.test(a) || /\/etc\//.test(a) || /\/Code\/User\/(settings|keybindings)\.json$/.test(a)) return 'an app or system settings file';
  return null;
}

const eff = (cat, key, what, undo, how, extra = {}) => ({ cat, key: `${cat}:${key}`, what, undo, how, ...extra });
const file = (p, op, extra = {}) => ({ cat: 'files', key: 'path:' + norm(p).toLowerCase(), path: p, op, ...extra });
const has = (argv, ...f) => f.some((x) => argv.includes(x));
const names = (list) => list.filter((a) => a && !/^[-/]/.test(a) && !/^__BODY/.test(a));

// Commands that only look, or only affect the command itself.
const LOOK = new Set(`ls dir gci get-childitem cat type gc get-content head tail less more bat grep egrep fgrep rg findstr select-string sls find fd locate
 wc sort uniq cut tr awk gawk column paste comm diff cmp file stat du df tree pwd get-location gl echo printf write-output write-host write-error write-warning true false test [ [[
 which where where.exe whoami hostname uname date uptime ps get-process gps top id env printenv history man help get-help get-command gcm get-member get-item gi get-itemproperty gp
 test-path resolve-path split-path join-path select-object where-object foreach-object sort-object measure-object group-object format-table format-list format-wide ft fl out-string out-null out-host out-default
 convertfrom-json convertto-json convertto-html convertfrom-csv compare-object tee-object get-date get-random get-variable set-variable new-object add-type start-sleep sleep wait export unset set shift local declare readonly read source .
 for in done fi esac case break continue exit return function param begin process end switch foreach trap set-strictmode import-module get-module get-package get-service get-scheduledtask get-ciminstance get-wmiobject get-netipaddress get-nettcpconnection test-netconnection
 ping nslookup dig netstat ipconfig ifconfig tasklist jq yq xxd od strings md5sum sha1sum sha256sum get-filehash basename dirname realpath readlink seq xargs yes clear cls ffprobe cygpath sw_vers systeminfo get-volume get-psdrive pop-location popd get-acl invoke-history get-content; else then do`.split(/\s+/));

const PKG = [
  [/^winget$/, /^(install|add)$/, 'winget uninstall', 'program'],
  [/^(choco|scoop)$/, /^install$/, '$0 uninstall', 'program'],
  [/^brew$/, /^(install|reinstall)$/, 'brew uninstall', 'program'],
  [/^(apt|apt-get|dnf|yum|zypper|snap|flatpak)$/, /^install$/, '$0 remove', 'program'],
  [/^(pip3?|pipx)$/, /^install$/, '$0 uninstall', 'Python package'],
  [/^cargo$/, /^install$/, 'cargo uninstall', 'command-line tool'],
  [/^gem$/, /^install$/, 'gem uninstall', 'Ruby package'],
  [/^go$/, /^install$/, '', 'command-line tool'],
];

function installs(verb, a, cwd) {
  const sub = a[1] ?? '';
  if (/^(npm|pnpm|yarn|bun)$/.test(verb) && /^(i|install|add|ci)$/.test(sub)) {
    const pk = names(a.slice(2)), global = has(a, '-g', '--global') || a.includes('global');
    if (global) return [eff('installs', 'g:' + pk.join(), `Installed for your whole computer: ${short(pk.join(', '))}`, 'yes', `${verb} uninstall -g ${short(pk.join(' ')).replace(/@[\d^~][^\s]*/g, '')}`)];
    if (pk.length) return [eff('installs', `${cwd}:${pk.join()}`, `Added ${short(pk.join(', '))} to the project in ${nice(cwd)}`, 'yes', `In that folder: ${verb} ${verb === 'npm' ? 'uninstall' : 'remove'} ${short(pk.join(' '))}`)];
    return [eff('installs', `${cwd}:deps`, `Downloaded the building blocks the project in ${nice(cwd)} needs`, 'yes', 'Delete the node_modules folder there; it can be downloaded again')];
  }
  const v = verb === 'python' || verb === 'python3' || verb === 'py' ? (a[1] === '-m' && a[2] === 'pip' ? 'pip' : '') : verb === 'uv' && sub === 'pip' ? 'pip' : verb;
  const args = v === 'pip' && verb !== 'pip' ? a.slice(verb === 'uv' ? 2 : 3) : a.slice(1);
  for (const [who, act, un, kind] of PKG) {
    if (!who.test(v) || !act.test(args.find((x) => !x.startsWith('-')) ?? '')) continue;
    const rest = args.slice(args.findIndex((x) => act.test(x)) + 1);
    const idAt = rest.indexOf('--id');
    const pk = idAt >= 0 ? [rest[idAt + 1]] : names(rest.filter((x, i) => !/^(--source|-s|--scope|--version|-v|--location|-l|-r|-c|--index-url|--target|-t)$/.test(rest[i - 1] ?? '')));
    const list = short(pk.join(', ')) || 'packages from a list file';
    return [eff('installs', `${v}:${list}`, `Installed ${kind}${pk.length > 1 ? 's' : ''}: ${list}`, un ? 'yes' : 'partly', un ? `${un.replace('$0', v)} ${short(pk.join(' '))}` : 'Delete the program file it added')];
  }
  if (/^install-(module|package|script|windowsfeature)$/.test(verb)) return [eff('installs', a.slice(1).join(), `Installed for PowerShell: ${short(names(a.slice(1)).join(', '))}`, 'yes', verb.replace('install', 'Uninstall') + ' ' + short(names(a.slice(1))[0] ?? ''))];
  if (/^(code|cursor)$/.test(verb) && has(a, '--install-extension')) { const x = a[a.indexOf('--install-extension') + 1]; return [eff('installs', 'ext:' + x, `Added the editor extension ${short(x)}`, 'yes', `${verb} --uninstall-extension ${short(x)}`)]; }
  if (/uninstall|^remove$/.test(sub) && /^(winget|choco|scoop|brew|apt|apt-get|pip3?|npm|pnpm|yarn|dnf|yum|cargo|gem)$/.test(verb)) { const pk = short(names(a.slice(2)).join(' ')); return [eff('installs', 'un:' + verb + pk, `Uninstalled ${pk}`, 'partly', `Install it again with ${verb}; its settings may be gone`)]; }
  return null;
}

function git(a, cwd) {
  let i = 1; // step over "git -C dir -c k=v"
  while (/^-/.test(a[i] ?? '')) { if (a[i] === '-C') cwd = resolvePath(a[i + 1], cwd) ?? cwd; i += /^-[Cc]$/.test(a[i]) ? 2 : 1; }
  const sub = a[i], r = a.slice(i + 1), where = nice(cwd);
  const G = (key, what, undo, how) => [eff('files', `git:${cwd}:${key}`, what, undo, how)];
  if (sub === 'push') {
    if (has(r, '--dry-run', '-n')) return [];
    const force = r.some((x) => /^(-f|--force.*|\+.*)$/.test(x)), del = has(r, '--delete', '-d');
    return [eff('online', `push:${cwd}:${force}${del}`, `${del ? 'Deleted a branch or tag online' : force ? 'Overwrote the online copy of the code' : 'Uploaded saved code'} from ${where}`, force || del ? 'partly' : 'partly', force || del ? 'Only if someone still has the old version' : 'A new commit can reverse it, but anyone who could see it may have a copy')];
  }
  if (sub === 'config') {
    const v = names(r); if (has(r, '--get', '--list', '-l', '--get-all', 'get', 'list') || (v.length < 2 && !has(r, '--unset'))) return [];
    const g = has(r, '--global', '--system'); if (v[0] === 'set') v.shift();
    return [eff('settings', `gitcfg:${g}:${v[0]}`, `Changed the Git setting ${short(v[0])}${g ? ' for your whole computer' : ` in ${where}`}`, 'partly', `git config ${g ? '--global ' : ''}--unset ${short(v[0])} removes it; the old value, if any, was not recorded`)];
  }
  if (sub === 'commit') return G('commit', `Saved a Git snapshot (commit) in ${where}`, 'yes', 'git reset --soft HEAD~1 undoes the latest one and keeps the files');
  if (sub === 'clone') { const v = names(r), d = resolvePath(v[1] ?? path.basename(v[0] ?? '', '.git'), cwd); return d ? [file(d, 'download', { from: short(v[0]) })] : []; }
  if (sub === 'init') return [file(resolvePath(path.join(names(r)[0] ?? '.', '.git'), cwd), 'mkdir')];
  if ((sub === 'reset' && has(r, '--hard')) || (sub === 'clean' && r.some((x) => /^-\w*f/.test(x)) && !r.some((x) => /^-\w*n/.test(x))) || (sub === 'restore' && !has(r, '--staged')) || (sub === 'checkout' && has(r, '--', '.', '-f')))
    return G('discard', `Threw away unsaved changes in ${where}`, sub === 'reset' ? 'partly' : 'no', sub === 'reset' ? 'Committed work can come back via git reflog; uncommitted work cannot' : 'Uncommitted work that was discarded is gone');
  if (sub === 'stash' && !/^(list|show)$/.test(r[0] ?? '')) return /^(drop|clear)$/.test(r[0]) ? G('stashdrop', `Deleted stashed work in ${where}`, 'partly', 'Sometimes recoverable with git fsck, soon after') : G('stash', `Moved unfinished work aside, or back, in ${where}`, 'yes', 'git stash list shows it; git stash pop brings it back');
  if (/^(merge|rebase|cherry-pick|revert|am|pull|reset)$/.test(sub)) return has(r, '--abort') ? [] : G(sub, `Changed the Git history in ${where} (${sub})`, 'partly', 'git reflog shows the state before');
  if (/^(branch|tag|switch|checkout|worktree)$/.test(sub)) {
    if (sub !== 'switch' && sub !== 'checkout' && (!names(r).length || has(r, '--list', '-l', '--show-current') || r[0] === 'list')) return [];
    const del = r.some((x) => /^(-d|-D|--delete|remove)$/.test(x)); return G(sub + del, `${del ? 'Deleted' : 'Created or switched'} a Git ${sub === 'tag' ? 'tag' : sub === 'worktree' ? 'working copy' : 'branch'} in ${where}`, del ? 'partly' : 'yes', del ? 'git reflog can usually find it' : 'Switch back with git switch -');
  }
  return []; // status, diff, log, add, fetch, show...
}

function gh(a) {
  const [, o = '', v = ''] = a, rest = a.slice(3);
  if (o === 'api') {
    const i = a.findIndex((x) => /^(-X|--method)$/.test(x)), m = i > 0 ? a[i + 1] : a.some((x) => /^(-f|-F|--field|--raw-field|--input)$/.test(x)) ? 'POST' : 'GET';
    return m.toUpperCase() === 'GET' ? [] : [eff('online', 'ghapi:' + names(a.slice(2))[0], `Changed something on GitHub (${m.toUpperCase()} ${short(names(a.slice(2))[0])})`, 'unknown', 'Check it on GitHub')];
  }
  if (!/^(create|merge|close|reopen|comment|edit|delete|review|upload|fork|rename|archive|set|run|sync|transfer|lock|ready|enable|disable)$/.test(v)) return v === 'clone' ? [] : /^auth$/.test(o) && /^(login|logout|refresh)$/.test(v) ? [eff('settings', 'ghauth', `Changed your GitHub sign-in (${v})`, 'yes', v === 'login' ? 'gh auth logout' : 'gh auth login')] : [];
  const thing = { pr: 'pull request', issue: 'issue', repo: 'repository', release: 'release', gist: 'gist', secret: 'secret', variable: 'variable', workflow: 'workflow' }[o] ?? o;
  const pub = o === 'repo' && v === 'create' ? (a.includes('--public') ? 'public ' : a.includes('--private') ? 'private ' : '') : '';
  const undo = v === 'delete' ? 'no' : v === 'create' || v === 'close' || v === 'reopen' ? 'partly' : 'partly';
  const how = v === 'delete' ? 'Deleted from GitHub' : v === 'create' ? (o === 'repo' ? 'Delete it in the repository settings on GitHub' : `Close or delete it on GitHub; people may already have been notified`) : 'Reverse it on GitHub; people may already have been notified';
  return [eff('online', `gh:${o}:${v}:${names(rest)[0] ?? ''}`, `GitHub: ${v} ${pub}${thing} ${short(names(rest)[0] ?? '', 50)}`.trim(), undo, how)];
}

const DEPLOY = [
  [/^(npm|pnpm|yarn|bun)$/, /^publish$/, 'Published a package for anyone to download', 'partly', 'npm allows unpublishing only for a short time'],
  [/^(vercel|netlify|wrangler|cf|firebase|fly|flyctl|railway|surge|heroku|eas)$/, /^(deploy|publish|up|--prod|pages|versions|)$/, 'Put a website or app online', 'partly', 'Roll back or delete it in the hosting dashboard'],
  [/^docker$/, /^push$/, 'Uploaded a Docker image', 'partly', 'Delete it from the registry'],
  [/^(terraform|tofu|pulumi)$/, /^(apply|up|destroy)$/, 'Changed live cloud infrastructure', 'partly', 'Depends on what it changed'],
  [/^kubectl$/, /^(apply|delete|create|patch|scale|rollout)$/, 'Changed a live server cluster', 'partly', 'Depends on what it changed'],
];

const WRITES = /writeFile|appendFile|createWriteStream|copyFile|rename(Sync)?\(|unlink|rmSync|rmdir|mkdir|open\([^)]*,\s*['"][wax]|write_text|write_bytes|\.save\(|to_csv|shutil\.|os\.(remove|rename|replace|makedirs)|WriteAll(Text|Bytes|Lines)|child_process|subprocess|os\.system/;
const SENDS = /requests\.(post|put|patch|delete)|method:\s*['"](POST|PUT|PATCH|DELETE)|smtplib|sendmail|urlopen\([^)]*data=/i;

function script(label, code, cwd) {
  const w = WRITES.test(code ?? ''), s = SENDS.test(code ?? '');
  if (code != null && !w && !s) return [eff('looked', 'script', '', 'yes', '')];
  const why = s ? 'its code looks able to send things online' : w ? 'its code looks able to change files' : 'the log does not show what it did';
  return [eff('unsure', `script:${label}`, `Ran ${label}: ${why}`, 'unknown', `Started in ${nice(cwd)}`)];
}

const tempish = (raw) => { const p = resolvePath(raw.split(/[$*?]/)[0], home); return Boolean(p && isTemp(p)); };

function oneCommand(c, ps) {
  const a = c.argv, cwd = c.cwd, out = [];
  let verb = path.basename(norm(a[0] ?? '')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  for (const r of c.redirects) {
    if (/^(\/dev\/(null|stdout|stderr|tty)|nul|\$null|&?\d)$/i.test(r.target)) continue;
    const p = resolvePath(r.target, cwd);
    out.push(p ? file(p, r.append ? 'append' : 'write') : tempish(r.target) ? eff('temp', r.target, '', 'yes', '') : eff('unsure', 'redir:' + r.target, `Wrote to a file whose exact name the log does not show (${short(r.target, 60)})`, 'unknown', ''));
  }
  if (a.length === 2 && /^(--version|--help)$/.test(a[1])) return out;
  if (!verb || /^\/\*/.test(a[0]) || (/^[$([@\d-]/.test(verb) || /^(#|=)/.test(verb))) return out;
  const paths = (list, op, extra) => {
    for (const raw of list.flatMap((x) => (ps ? String(x).split(',') : [x])).filter((x) => x && !/^\/dev\//.test(x))) {
      const p = resolvePath(raw, cwd);
      if (p) out.push(file(p, op, extra));
      else if (tempish(raw)) out.push(eff('temp', raw, '', 'yes', ''));
      else if (/^HK(CU|LM)/i.test(raw)) out.push(eff('settings', 'reg:' + raw, `Changed Windows registry settings at ${short(raw, 70)}`, 'partly', 'The old value was not recorded'));
      else if (!/^(env|function|variable):/i.test(raw)) out.push(eff('unsure', `${op}:${raw}`, `${op === 'delete' ? 'Deleted' : 'Changed'} files matching "${short(raw, 70)}" in ${nice(cwd)}`, op === 'delete' ? 'no' : 'unknown', op === 'delete' ? 'Command-line deletes skip the Recycle Bin' : ''));
    }
  };
  const { named: n, plain } = readArgs(a.slice(1), ps);
  const target = () => [n.path ?? n.literalpath ?? n.filepath ?? plain[0]].filter((x) => typeof x === 'string');
  if (n.whatif) return out;

  if (/^(rm|del|erase|unlink|rmdir|rd|remove-item|ri|shred|trash)$/.test(verb)) paths(ps ? (n.path || n.literalpath ? target() : plain) : plain, 'delete', { trash: verb === 'trash' });
  else if (/^(mv|move|move-item|mi|ren|rename-item|rni)$/.test(verb)) {
    let to = n.destination ?? n.newname ?? plain.at(-1);
    const from = ps ? [n.path ?? n.literalpath ?? plain[0]] : plain.slice(0, -1);
    const base = /^ren/.test(verb) || verb === 'rni' ? path.dirname(resolvePath(from[0], cwd) ?? cwd) : cwd;
    const dst = resolvePath(to, base);
    for (const f of from.filter(Boolean)) { const src = resolvePath(f, cwd); if (src && dst) out.push(eff('files', `mv:${norm(src)}:${norm(dst)}`, `Moved or renamed ${nice(src)} to ${nice(dst)}`, 'yes', 'Move it back')); else paths([f], 'edit'); }
  } else if (/^(cp|copy|copy-item|cpi|xcopy|robocopy|rsync|scp|sftp)$/.test(verb)) {
    const to = n.destination ?? plain.at(-1), srcs = ps ? [n.path ?? n.literalpath ?? plain[0]] : plain.slice(0, -1);
    if (/^(scp|sftp|rsync)$/.test(verb) && /^[^\\/]{2,}:/.test(to ?? '')) out.push(eff('online', 'scp:' + to, `Copied files to another computer (${short(to, 60)})`, 'partly', 'Delete them there'));
    else {
      const d = resolvePath(to, cwd);
      if (d) for (const s of srcs.filter(Boolean)) if (/[$*?]/.test(s)) out.push(isTemp(d) ? eff('temp', d, '', 'yes', '') : eff('files', `cpmany:${norm(d)}`, `Copied files into ${nice(d)}`, 'partly', 'Delete the copies; anything they replaced was not recorded')); else out.push(file(d, 'copy', { from: short(s, 70), srcName: path.basename(norm(s)) })); else if (to) paths([to], 'write');
    }
  } else if (/^(mkdir|md)$/.test(verb)) paths(plain, 'mkdir');
  else if (/^(new-item|ni)$/.test(verb)) { const t = target(); if (n.name) t[0] = path.join(t[0] ?? '.', n.name); paths(t, /^dir/i.test(n.itemtype ?? '') ? 'mkdir' : 'write'); }
  else if (/^touch$/.test(verb)) paths(plain, 'append');
  else if (verb === 'tee') paths(plain, has(a, '-a') ? 'append' : 'write');
  else if (/^(set-content|sc|out-file|export-csv|export-clixml|clear-content)$/.test(verb)) paths(target(), n.append ? 'append' : 'write');
  else if (/^(add-content|ac)$/.test(verb)) paths(target(), 'append');
  else if ((verb === 'sed' && a.some((x) => /^(-[nEr]*i|--in-place)/.test(x))) || (verb === 'perl' && a.some((x) => /^-\w*i/.test(x)))) paths(plain.slice(a.some((x) => /^-\w*e$/.test(x)) && verb === 'sed' ? 1 : 1), 'edit');
  else if (verb === 'sed') { /* prints only */ }
  else if (/^(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm)$/.test(verb)) {
    const val = (...f) => { const i = a.findIndex((x) => f.includes(x)); return i > 0 ? a[i + 1] : undefined; };
    const url = a.find((x) => /^https?:/i.test(x)) ?? n.uri ?? '';
    let host = ''; try { host = new URL(url).host; } catch { /* a variable */ }
    const method = String(n.method ?? val('-X', '--request') ?? (a.some((x) => /^(-d|--data.*|-F|--form.*|-T|--upload-file|--json|--post-data.*)$/.test(x)) && !has(a, '-G', '--get') ? 'POST' : 'GET')).toUpperCase();
    if (!/^(GET|HEAD|OPTIONS)$/.test(method) && !/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host)) out.push(eff('online', `http:${method}:${host}`, `Sent data to ${host || 'a web address'} (${method})`, 'no', 'Once sent, it cannot be pulled back'));
    const o = n.outfile ?? val('-o', '--output', '-O', '--output-document');
    if (o && !/^(-|\/dev\/null|NUL)$/i.test(o) && !(verb === 'curl' && has(a, '-O') && o === val('-O'))) paths([o], 'download', { from: host || 'the web' });
    else if ((verb === 'wget' && !o) || (verb === 'curl' && has(a, '-O', '--remote-name'))) paths([path.basename(url.split('?')[0]) || 'index.html'], 'download', { from: host || 'the web' });
  } else if (/^(unzip|expand-archive|7z|tar)$/.test(verb)) {
    if (verb === 'tar' && !/x/.test(a[1] ?? '') && !has(a, '--extract')) { const f = a.findIndex((x) => /^-?\w*c\w*f$/.test(x)); if (f > 0) paths([a[f + 1]], 'write'); }
    else if (!has(a, '-l', '-t')) out.push(eff('files', `unzip:${cwd}:${plain[0]}`, `Unpacked ${short(plain.find((x) => /\.\w+$/.test(x)) ?? n.path ?? 'an archive', 60)} into ${nice(resolvePath(n.destinationpath ?? (a.includes('-d') ? a[a.indexOf('-d') + 1] : a.includes('-C') ? a[a.indexOf('-C') + 1] : '.'), cwd) ?? cwd)}`, 'partly', 'Delete the unpacked files; anything they replaced is not recorded'));
  } else if (verb === 'git') out.push(...git(a, cwd));
  else if (verb === 'gh') out.push(...gh(a));
  else if (/^(setx|\[environment\]::setenvironmentvariable)$/.test(verb)) out.push(eff('settings', 'env:' + plain[0], `Set the lasting environment variable ${short(plain[0], 40)}`, 'partly', 'Remove it in Environment Variables; the old value was not recorded'));
  else if (/^(set-itemproperty|new-itemproperty|remove-itemproperty|sp)$/.test(verb) || (verb === 'reg' && /^(add|delete|import)$/i.test(a[1] ?? ''))) out.push(eff('settings', 'reg:' + (n.path ?? plain.join()), `Changed a Windows registry setting (${short([n.path ?? plain.find((x) => /HK/i.test(x)), n.name].filter(Boolean).join(' → '), 80)})`, 'partly', 'The old value was not recorded'));
  else if (verb === 'defaults' && /^(write|delete)$/.test(a[1] ?? '')) out.push(eff('settings', 'defaults:' + a[2] + a[3], `Changed a Mac setting (${short(a.slice(2, 4).join(' '), 60)})`, 'partly', `defaults delete ${short(a.slice(2, 4).join(' '), 60)} returns it to normal`));
  else if ((verb === 'schtasks' && has(a.map((x) => x.toLowerCase()), '/create', '/delete', '/change')) || /^(register|unregister|set|disable|enable)-scheduledtask$/.test(verb) || (verb === 'crontab' && !has(a, '-l')) || (verb === 'launchctl' && !/^(list|print)/.test(a[1] ?? ''))) out.push(eff('settings', 'sched:' + short(a.join(' ')), `Changed what runs automatically on your computer (${verb})`, 'yes', 'Remove the entry from Task Scheduler, cron or launchctl'));
  else if (/^(chmod|chown|icacls|attrib|set-acl|takeown)$/.test(verb)) { if (verb !== 'icacls' || a.length > 2) out.push(eff('settings', 'perm:' + a.at(-1), `Changed who can open or run ${short(plain.at(-1), 70)}`, 'partly', 'The old permissions were not recorded')); }
  else if (/^(set-executionpolicy|netsh|new-netfirewallrule|set-mppreference|add-mppreference|bcdedit|powercfg)$/.test(verb)) { if (!(verb === 'netsh' && has(a, 'show')) && !(verb === 'set-executionpolicy' && /^process$/i.test(n.scope ?? ''))) out.push(eff('settings', 'sec:' + verb, `Changed a Windows security or system setting (${short(a.join(' '), 80)})`, 'partly', 'The old value was not recorded')); }
  else if (verb === 'claude' && /^(mcp|plugin|config)$/.test(a[1] ?? '') && !/^(list|get|)$/.test(a[2] ?? '')) out.push(eff('settings', 'claude:' + short(a.slice(1).join(' ')), `Changed Claude's setup (${short(a.slice(1, 5).join(' '), 60)})`, 'yes', `claude ${a[1]} ${a[1] === 'plugin' ? 'uninstall' : 'remove'} …`));
  else if (/^(npm|pnpm|git|pip)$/.test(verb) && a[1] === 'config' && /^(set|delete)$/.test(a[2] ?? '')) out.push(eff('settings', verb + 'cfg:' + a[3], `Changed the ${verb} setting ${short(String(a[3]).split('=')[0], 40)}`, 'partly', `${verb} config delete ${short(String(a[3]).split('=')[0], 40)}`));
  else if (/^(kill|pkill|killall|taskkill|stop-process|spps|stop-service|restart-service|systemctl)$/.test(verb)) { if (!(verb === 'systemctl' && /^(status|list|is-|show)/.test(a[1] ?? ''))) out.push(eff('running', 'kill:' + short(a.join(' '), 60), `Stopped or restarted a program (${short(a.join(' '), 60)})`, 'yes', 'Open it again; unsaved work in it may be lost')); }
  else if (/^(start-process|saps|start|open|xdg-open|invoke-item|ii)$/.test(verb)) out.push(eff('running', 'open:' + (n.filepath ?? plain[0]), `Opened ${short(n.filepath ?? plain[0] ?? 'a program', 70)}`, 'yes', 'Close it'));
  else {
    const ins = installs(verb, a, cwd);
    if (ins) return out.concat(ins);
    const dep = DEPLOY.find(([w, s]) => w.test(verb) && s.test(a[1] ?? ''));
    if (dep && !has(a, '--dry-run', 'dev')) return out.concat(eff('online', `deploy:${verb}:${a[1]}:${cwd}`, `${dep[2]} (${short(a.slice(0, 3).join(' '), 40)})`, dep[3], dep[4]));
    if (/^(python3?|py|node|deno|bun|ruby|perl|php|bash|sh|zsh|cmd|powershell|pwsh|osascript|tsx|ts-node)$/.test(verb)) {
      // This skill's own scripts: skip just this step, never the rest of the command.
      if (/(receipt|what-changed)[\\/]+scripts[\\/]+(scan|undo)\.mjs$/.test(plain[0] ?? '')) { if (typeof n.html === 'string' || a.includes('--html')) paths([typeof n.html === 'string' ? n.html : a[a.indexOf('--html') + 1]], 'write'); return out; }
      if (a.length === 2 && /^(-v|-V|--version|--help|-h)$/.test(a[1])) return out;
      const i = a.findIndex((x) => /^(-e|-c|-p|--eval|-command|\/c)$/i.test(x));
      const code = c.bodies[0] ?? (i > 0 ? a.slice(i + 1).join(' ') : undefined);
      if (/^(bash|sh|zsh|cmd|powershell|pwsh)$/.test(verb) && code !== undefined) return out.concat(commandEffects(code, { ps: /^(powershell|pwsh)$/.test(verb), cwd }));
      if (/^(node|bun|python3?|py)$/.test(verb) && has(a, '--check', '--test')) return out;
      return out.concat(script(code !== undefined ? `a short ${verb} script` : short(`${verb} ${path.basename(norm(plain[0] ?? ''))}`, 60), code, cwd));
    }
    if (/^(npm|pnpm|yarn|bun|npx|bunx|uvx|make|just|gradle|gradlew|mvn|cargo|go|dotnet|docker|docker-compose|ffmpeg|magick|convert|msbuild|cmake|tsc|vite|webpack)$/.test(verb)) {
      if (a.slice(1).some((x) => /^(--version|-v|-V|--help|-h|list|ls|view|outdated|audit|ps|images|logs|info|search|show|whoami)$/.test(x)) || a.length === 1) return out;
      return out.concat(eff('unsure', `tool:${verb}:${/^(npx|bunx|uvx|docker)$/.test(verb) ? a[1] : ''}`, `Ran ${short([verb, ...a.slice(1, 3)].join(' '), 60)}, which can create or change files itself`, 'unknown', `Started in ${nice(cwd)}`));
    }
    if (!LOOK.has(verb) && /^[a-z][\w.-]*$/.test(verb) && (!/\.[a-z]\w*$/.test(verb) || /\.(sh|py|js|mjs|jar|app|msi)$/.test(verb) && /^(\.|~|\/|[a-z]:)/i.test(a[0])) && !(ps && /^[a-z]+$/.test(verb) && /^[A-Z]/.test(path.basename(norm(a[0])))) && !/^(get|test|select|format|measure|convert|out|write|find|resolve|show|compare|join|split)-/.test(verb)) out.push(eff('unsure', 'cmd:' + verb, `Ran ${short(a.slice(0, 2).join(' '), 50)}, which this tool does not recognise`, 'unknown', `Started in ${nice(cwd)}`, { say: true }));
  }
  return out;
}

export function commandEffects(command, { ps, cwd }) {
  const out = [];
  const waits = /(^|[\s;&])wait(\s|;|$)/.test(String(command)); // 'wait' means they all finished
  for (const c of parseCommands(command, { ps, cwd })) {
    out.push(...oneCommand(c, ps));
    if (c.background && !waits) out.push(eff('running', 'bg:' + short(c.argv.join(' '), 60), `Started in the background: ${short(c.argv.join(' '), 60)}`, 'yes', 'Close the window or stop the program'));
  }
  return out;
}

const READ_WORDS = /^(get|list|read|search|find|query|fetch|describe|view|show|guide|check|status|screenshot|preview|lookup|count|export|download|resolve|validate|ping|whoami|follow|select|wait|suggest|explain|compare|analyze|current|recent|tabs|resize)(_|$|-)|_(get|list|read|search|status|context|logs)$/i;
const QUIET = /^(ccd_turn|ccd_view|ccd_window|ccd_session|ccd_directory|ccd_sidebar|ccd_pr|ccd_host|ccd_connectors|visualize|mcp-registry)$/;
const hostOf = (u) => { try { const x = new URL(/^\w+:/.test(u) ? u : 'https://' + u); return x.protocol === 'file:' ? 'a local file' : x.host; } catch { return null; } };
const isLocal = (h) => /^(localhost|127\.0\.0\.1|\[::1\]|a local file|.*\.(localhost|test))(:\d+)?$/.test(h ?? '');

// Wording that means a click probably took effect on the site, not just moved around it.
const ACTS = /^(sends?|posts?|publish(es)?|deploys?|submits?|saves?|uploads?|deletes?|removes?|buys?|orders?|creates?|confirms?|repl(y|ies)|adds?|updates?|accepts?|joins?|follows?|likes?|sets?|enables?|disables?|appl(y|ies)|turns?)\b/i;

function browser(tool, input, state) {
  const acts = tool === 'browser_batch' ? (Array.isArray(input.actions) ? input.actions : []).map((x) => [x?.name ?? '', x?.input ?? {}]) : [[tool, input]];
  const out = [];
  for (const [name, i] of acts) {
    const tab = i.tabId ?? 'front';
    if (i.url) { const h = hostOf(i.url); if (h) state[tab] = state.front = h; continue; }
    const host = state[tab] ?? state.front;
    const doing = name === 'computer' ? /^(left_click|double_click|triple_click|right_click|type|key|left_click_drag)$/.test(i.action) : /^(form_input|file_upload|upload_image)$/.test(name);
    if (!doing || isLocal(host)) continue;
    const up = /upload/.test(name), where = host ?? 'a website';
    if (!up && ACTS.test(i.action_summary ?? '')) { out.push(eff('online', `webact:${where}`, `Did things on ${where}`, 'unknown', 'Check that site', { note: short(i.action_summary, 80) })); continue; }
    out.push(eff(up ? 'online' : 'unsure', `web:${up}:${where}`, up ? `Uploaded a file to ${where}` : `Clicked or typed on ${where}`, up ? 'partly' : 'unknown', up ? 'Delete it on that site' : 'Check that site if anything was submitted', { note: i.action_summary ? short(i.action_summary, 80) : undefined }));
  }
  return out;
}

/** The main entry: what did this tool call do? */
export function toolEffects(name, input = {}, { cwd, web }) {
  if (name === 'Bash' || name === 'PowerShell') {
    const out = commandEffects(input.command, { ps: name === 'PowerShell', cwd });
    if (input.run_in_background) out.push(eff('running', 'bg:' + short(input.description ?? input.command, 60), `Started in the background: ${short(input.description ?? input.command, 80)}`, 'yes', 'It may have finished already; ask Claude to check'));
    // Claude's own one-line reason for a command is the best plain-English hint there is.
    for (const e of out) if (e.cat === 'unsure' && input.description) e.note = short(input.description, 80);
    return out;
  }
  const p = input.file_path ?? input.notebook_path;
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name) && typeof p === 'string' && p) return [file(path.resolve(cwd ?? '.', p), name === 'Write' ? 'write' : 'edit', { tool: name })];
  if (/^(CronCreate|RemoteTrigger)$/.test(name)) return [eff('settings', 'cron:' + short(input.cron ?? ''), 'Scheduled something to run later', 'yes', 'Ask Claude to cancel the scheduled task')];
  if (/^(Artifact|PublishPlugin|ShareOnboardingGuide)$/.test(name)) return [eff('online', name, `Published to your Claude account (${name})`, 'partly', 'Delete it on claude.ai')];
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return [];
  const [, server, tool] = m;
  if (/browser|chrome|playwright|puppeteer/i.test(server)) return tool === 'preview_start' && input.name ? [eff('running', 'preview:' + input.name, `Started a local preview server (${short(input.name, 40)})`, 'yes', 'Ask Claude to stop the preview')] : browser(tool, input, web);
  if (QUIET.test(server) || READ_WORDS.test(tool)) return [];
  if (server === 'terminal') return commandEffects(input.command ?? '', { ps: process.platform === 'win32', cwd });
  if (server === 'ccd_settings') return [eff('settings', 'app:' + (input.key ?? input.name ?? ''), `Changed a Claude app preference (${short(input.key ?? input.name ?? '', 40)})`, 'yes', 'Change it back in Settings')];
  if (server === 'scheduled-tasks') return [eff('settings', tool + (input.taskId ?? input.id ?? ''), `Scheduled tasks: ${tool.replace(/_/g, ' ')}`, /delete/.test(tool) ? 'partly' : 'yes', 'Manage it in the Claude app')];
  const app = /^[\da-f]{8}-[\da-f-]{27}$/i.test(server) ? 'a connected app' : server.replace(/^(claude_ai_|plugin_)/, '').replace(/[_-]+/g, ' ');
  const about = [input.to, input.subject, input.title, input.name, input.artifact_title].filter((x) => typeof x === 'string')[0];
  const gone = /send|delete|remove|post|reply|call|pay|refund|transfer/i.test(tool);
  return [eff('online', `mcp:${server}:${tool}:${about ?? ''}`, `${app[0].toUpperCase() + app.slice(1)}: ${tool.replace(/[_-]+/g, ' ')}${about ? ` ("${short(about, 50)}")` : ''}`, gone ? 'no' : 'partly', gone ? 'This kind of action usually cannot be taken back' : 'Change or delete it in that app')];
}
