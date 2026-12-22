import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { commandEffects, redact, toolEffects } from '../skills/receipt/scripts/classify.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scripts = path.join(here, '..', 'skills', 'receipt', 'scripts');
const cwd = path.resolve(here, 'proj');
const fx = (c, ps = false) => commandEffects(c, { ps, cwd }).filter((e) => e.cat !== 'looked');
const brief = (c, ps) => fx(c, ps).map((e) => (e.path ? `${e.op} ${path.relative(cwd, e.path).replace(/\\/g, '/')}` : `${e.cat}: ${e.what}`));

test('looking is not changing', () => {
  for (const c of ['ls -la', 'cat a.txt | grep "rm -rf /"', 'git status && git diff', 'echo "npm install x"', 'find . -name "*.js" | head -5', 'curl -s https://example.com/a',
    'grep foo a.txt 2>/dev/null', 'ls 2>&1 | tail -3', 'gh pr list', 'gh api repos/a/b', 'npm ls', 'sed -n "1,5p" a.txt', 'node --version', 'for f in a b; do cat "$f"; done', '# rm everything\nls', 'git push --dry-run', 'python -c "print(1)"'])
    assert.deepEqual(brief(c), [], c);
  for (const c of ['Get-ChildItem | Where-Object { $_.Length -gt 5 } | Select-Object -First 3', '$x = Get-Content a.txt; $x.Length', 'Get-Process | Sort-Object CPU', 'Remove-Item a.txt -WhatIf', '"rm a.txt"'])
    assert.deepEqual(brief(c, true), [], c);
});

test('file commands', () => {
  assert.deepEqual(brief('echo hi > out.txt'), ['write out.txt']);
  assert.deepEqual(brief('echo hi >> "my notes.txt"'), ['append my notes.txt']);
  assert.deepEqual(brief('cat > a.py <<\'EOF\'\nimport os\nrm -rf /\nEOF\nls'), ['write a.py']);
  assert.deepEqual(brief('cd sub && rm -f x.txt'), ['delete sub/x.txt']);
  assert.deepEqual(brief('D=build; rm -rf "$D/old"'), ['delete build/old']);
  assert.deepEqual(brief('sed -i "s/a/b/" a.txt'), ['edit a.txt']);
  assert.deepEqual(brief('curl -sL https://x.com/f.zip -o f.zip'), ['download f.zip']);
  assert.match(brief('rm *.log')[0], /Deleted files matching "\*\.log"/);
  assert.match(brief('mv a.txt b.txt')[0], /Moved or renamed/);
  assert.deepEqual(brief('Set-Content -Path "a b.txt" -Value "x"', true), ['write a b.txt']);
  assert.deepEqual(brief('$d = "out"; Remove-Item "$d\\x.txt" -Recurse -Force', true), ['delete out/x.txt']);
  assert.deepEqual(brief("@'\nRemove-Item C:\\Windows\n'@ | Set-Content a.txt", true), ['write a.txt']);
  assert.deepEqual(brief('New-Item -ItemType Directory -Force out | Out-Null', true), ['mkdir out']);
});

test('installs, settings and things sent online', () => {
  const is = (c, cat, re, ps) => { const e = fx(c, ps); assert.equal(e.length, 1, c + JSON.stringify(e)); assert.equal(e[0].cat, cat, c); assert.match(e[0].what, re, c); return e[0]; };
  assert.equal(is('npm install -g typescript', 'installs', /typescript/).how, 'npm uninstall -g typescript');
  assert.equal(is('winget install --id Git.Git -e --source winget', 'installs', /program: Git\.Git/, true).how, 'winget uninstall Git.Git');
  is('python -m pip install requests', 'installs', /requests/);
  is('sudo apt-get install -y ffmpeg', 'installs', /ffmpeg/);
  is('git config --global user.name "Sam"', 'settings', /user\.name/);
  is('setx FOO bar', 'settings', /FOO/, true);
  is('Set-ItemProperty -Path "HKCU:\\Software\\X" -Name Y -Value 1', 'settings', /registry/, true);
  is('git add . && git push origin main', 'online', /Uploaded/);
  is('git push --force', 'online', /Overwrote/);
  is('gh repo create me/x --public', 'online', /create public repository/);
  is('npm publish', 'online', /Published/);
  assert.equal(is('curl -X POST https://api.x.com/v1 -d "a=1"', 'online', /api\.x\.com/).undo, 'no');
  assert.deepEqual(brief('curl -X POST http://localhost:3000/a -d x'), []);
  assert.equal(is('git reset --hard', 'files', /Threw away/).undo, 'partly');
  is('python build.py', 'unsure', /python build\.py/);
  is('python - <<EOF\nopen("a","w").write("x")\nEOF', 'unsure', /able to change files/);
});

test('connected apps and browsers', () => {
  const t = (n, i, web = {}) => toolEffects(n, i, { cwd, web });
  assert.equal(t('mcp__gmail__send_email', { to: 'a@b.c' })[0].undo, 'no');
  assert.deepEqual(t('mcp__gmail__search_threads', {}), []);
  assert.deepEqual(t('mcp__gmail__list_labels', {}), []);
  const w = {};
  t('mcp__claude-in-chrome__navigate', { url: 'https://shop.example.com/x' }, w);
  assert.match(t('mcp__claude-in-chrome__computer', { action: 'left_click', action_summary: 'Opens the cart' }, w)[0].what, /shop\.example\.com/);
  assert.deepEqual(t('mcp__claude-in-chrome__computer', { action: 'screenshot' }, w), []);
  t('mcp__Claude_Browser__navigate', { url: 'http://localhost:3000' }, w);
  assert.deepEqual(t('mcp__Claude_Browser__computer', { action: 'left_click' }, w), []);
});

test('secrets are hidden', () => {
  const s = redact('curl -H "Authorization: Bearer abcdef1234567890" https://u:hunter22@x.com --token=supersecret ghp_abcdefghijklmnopqrstuv password: letmein99');
  for (const bad of ['abcdef1234567890', 'hunter22', 'supersecret', 'ghp_abc', 'letmein99']) assert.ok(!s.includes(bad), bad + ' in ' + s);
});

// A made-up session on real files, to test the whole path including undo.
function sandbox(name) {
  const root = path.join(here, '.sandbox-' + name);
  fs.rmSync(root, { recursive: true, force: true });
  const home = path.join(root, 'home'), work = path.join(root, 'work'), log = path.join(root, 's1.jsonl');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(work, { recursive: true });
  const rows = []; let id = 0;
  const f = (x) => path.join(work, x);
  const call = (tool, input, res = {}, err) => {
    const i = 't' + ++id, ts = new Date(Date.now() - 1e6 + id * 1000).toISOString();
    rows.push({ type: 'assistant', timestamp: ts, cwd: work, message: { content: [{ type: 'tool_use', id: i, name: tool, input }] } });
    rows.push({ type: 'user', timestamp: ts, cwd: work, message: { content: [{ type: 'tool_result', tool_use_id: i, is_error: !!err, content: err || 'ok' }] }, toolUseResult: res });
    fs.writeFileSync(log, rows.map((r) => JSON.stringify(r)).join('\n') + '\n{broken "tool_use"\n');
  };
  const run = (s, ...a) => { const r = spawnSync(process.execPath, [path.join(scripts, s), ...a, '--file', log], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: path.join(root, "tmp"), TMP: path.join(root, "tmp"), TMPDIR: path.join(root, "tmp") } }); return r.stdout + r.stderr; };
  const edit = (file, a, b) => { const o = fs.readFileSync(file, 'utf8'); fs.writeFileSync(file, o.replace(a, () => b)); call('Edit', { file_path: file, old_string: a, new_string: b }, { filePath: file, oldString: a, newString: b, originalFile: o.replace(/\r\n/g, '\n') }); };
  const write = (file, text) => { const o = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null; fs.writeFileSync(file, text); call('Write', { file_path: file, content: text }, { type: o === null ? 'create' : 'update', filePath: file, content: text, originalFile: o }); };
  return { f, call, run, edit, write, home, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('undo restores files exactly and keeps backups', () => {
  const s = sandbox('undo');
  fs.writeFileSync(s.f('win.txt'), 'one\r\ntwo\r\ncost $1\r\n'); fs.writeFileSync(s.f('later.txt'), 'v1'); fs.writeFileSync(s.f('lost.txt'), 'precious');
  s.edit(s.f('win.txt'), 'two', "TWO $& $'"); s.edit(s.f('win.txt'), 'one', 'ONE');  // 1
  s.write(s.f('new.txt'), 'made by claude');                                          // 2
  s.edit(s.f('later.txt'), 'v1', 'v2'); fs.writeFileSync(s.f('later.txt'), 'v2 plus my work'); // 3
  s.edit(s.f('lost.txt'), 'precious', 'gone'); fs.rmSync(s.f('lost.txt')); s.call('Bash', { command: 'rm lost.txt' }); // 4
  s.call('Bash', { command: 'rm other.txt' }, {}, "The user doesn't want to proceed with this tool use."); // refused
  s.call('Edit', { file_path: s.f('zzz.txt'), old_string: 'a', new_string: 'b' }, null, 'String to replace not found'); // failed, so no change
  const list = s.run('scan.mjs');
  assert.match(list, /1\. Edited .*win\.txt \(2 changes\) \[can undo: undo 1\]/); assert.match(list, /2\. Created .*new\.txt/);
  assert.match(list, /3\. Edited .*later\.txt.*changed again/); assert.match(list, /4\. Deleted .*lost\.txt \[can undo/);
  assert.match(list, /1 were refused/); assert.ok(!/other\.txt|zzz\.txt/.test(list)); assert.match(list, /could not be read/);
  assert.match(s.run('undo.mjs', '1', '2'), /WOULD[\s\S]*Nothing has been changed/); assert.ok(fs.existsSync(s.f('new.txt')));
  const did = s.run('undo.mjs', '1', '2', '3', '4', '99', '--yes');
  assert.match(did, /3 undone, 2 skipped/, did);
  assert.equal(fs.readFileSync(s.f('win.txt'), 'utf8'), 'one\r\ntwo\r\ncost $1\r\n');
  assert.ok(!fs.existsSync(s.f('new.txt'))); assert.equal(fs.readFileSync(s.f('lost.txt'), 'utf8'), 'precious');
  assert.equal(fs.readFileSync(s.f('later.txt'), 'utf8'), 'v2 plus my work');
  s.run('undo.mjs', '3', '--yes', '--force'); assert.equal(fs.readFileSync(s.f('later.txt'), 'utf8'), 'v1');
  const box = path.join(s.home, '.receipt', 'backups');
  const saved = fs.readdirSync(box).flatMap((d) => fs.readdirSync(path.join(box, d)).map((x) => fs.readFileSync(path.join(box, d, x), 'utf8'))).join('|');
  for (const x of ['ONE', 'made by claude', 'v2 plus my work']) assert.ok(saved.includes(x), x);
  s.done();
});

test('the page is escaped and never overwrites other files', () => {
  const s = sandbox('page');
  s.call('Bash', { command: 'git config --global "x<script>alert(1)</script>" y' });
  fs.writeFileSync(s.f('mine.html'), 'my own page');
  assert.match(s.run('scan.mjs', '--html', s.f('mine.html')), /left it alone/); assert.equal(fs.readFileSync(s.f('mine.html'), 'utf8'), 'my own page');
  s.run('scan.mjs', '--html', s.f('p.html')); s.run('scan.mjs', '--html', s.f('p.html'));
  const h = fs.readFileSync(s.f('p.html'), 'utf8'); assert.ok(h.includes('&lt;script&gt;') && !h.includes('<script>'));
  s.done();
});

test('messy real-world commands', () => {
  assert.deepEqual(brief('s(){ curl -s "$1"; }; s a; s b'), []);
  assert.deepEqual(brief("function Swap($f) { $f }\nSwap 01\\a.java\nforeach ($v in 'x','y') { Get-Content \"$v\\b.html\" }", true), []);
  assert.deepEqual(brief('$c = @{ start = 5; Name = "x" }', true), []);
  assert.deepEqual(brief('Push-Location a; Set-Content x 1; Pop-Location; Set-Content y 1', true), ['write a/x', 'write y']);
  assert.deepEqual(brief('curl -s https://a.b & curl -s https://c.d & wait'), []);
  assert.match(brief('node server.js &').join(), /background/);
});

test('undo works when the log leaves out the original', () => {
  const s = sandbox('roll');
  const p = s.f('a.txt'), hunk = (n, was, now) => [{ oldStart: n, oldLines: 1, newStart: n, newLines: 1, lines: ['-' + was, '+' + now] }];
  const e = (n, a, b) => s.call('Edit', { file_path: p, old_string: a, new_string: b }, { filePath: p, oldString: a, newString: b, originalFile: null, structuredPatch: hunk(n, a, b) });
  e(1, 'a', 'b'); e(1, 'b', 'c'); e(3, 'x', 'y');
  fs.writeFileSync(p, 'c\nmid\ny\nmine, added later\n');
  assert.match(s.run('scan.mjs'), /3 changes\) \[can undo: undo 1\]/);
  s.run('undo.mjs', '1', '--yes'); assert.equal(fs.readFileSync(p, 'utf8'), 'a\nmid\nx\nmine, added later\n');
  fs.writeFileSync(p, 'somebody rewrote this\n');
  assert.match(s.run('scan.mjs'), /partly undoable/); assert.match(s.run('undo.mjs', '1', '--yes', '--force'), /SKIPPED/);
  assert.equal(fs.readFileSync(p, 'utf8'), 'somebody rewrote this\n');
  s.done();
});

test('numbers cannot drift between listing and undoing', () => {
  const s = sandbox('since'); s.write(s.f('n.txt'), 'x');
  assert.match(s.run('undo.mjs', '1', '--yes', '--since', '24h'), /exact --since time/); assert.ok(fs.existsSync(s.f('n.txt')));
  const at = /--since (\S+Z)/.exec(s.run('scan.mjs', '--since', '24h'))[1];
  assert.match(s.run('undo.mjs', '1', '--yes', '--since', at), /1 undone/);
  s.done();
});

test('PowerShell variables without spaces', () => {
  assert.deepEqual(brief('$d="out";Remove-Item "$d\\x.txt"', true), ['delete out/x.txt']);
  assert.match(brief('$r=npm install -g cowsay', true).join(), /cowsay/);
});

test("the skill's own steps never hide the rest of a command", () => {
  const own = 'node "C:/x/.claude/skills/receipt/scripts/scan.mjs"';
  assert.deepEqual(brief(own + ' --session abc'), []);
  assert.deepEqual(brief(`echo hi > README.md && ${own} --since today && echo x > LICENSE`), ['write README.md', 'write LICENSE']);
  assert.deepEqual(brief('S=skills/receipt/scripts/scan.mjs; node $S; rm a.txt'), ['delete a.txt']);
  assert.deepEqual(brief(own + ' --html page.html'), ['write page.html']);
  assert.deepEqual(brief('timeout 40 rm a.txt'), ['delete a.txt']);
  const s = sandbox('own'); fs.writeFileSync(s.f('README.md'), 'hi');
  s.call('Bash', { command: `echo hi > README.md; ${own}` });
  assert.match(s.run('scan.mjs'), /README\.md/); s.done();
});

test('no made-up files', () => {
  assert.deepEqual(brief('ls | tee /dev/stderr'), []);
  assert.deepEqual(brief('[ -d nowhere ] && cd nowhere; echo x > a.txt'), ['write a.txt']);
  assert.deepEqual(brief('cd nowhere && echo x > a.txt'), ['write nowhere/a.txt']);
});

test('odd input does not crash', () => {
  for (const c of ['Move-Item -Path -Destination b', 'Copy-Item a.txt -Destination -Force', 'Rename-Item -Path a.txt -NewName', 'Remove-Item -Path']) assert.doesNotThrow(() => fx(c, true), c);
  for (const [n, i] of [['mcp__x_browser__browser_batch', { actions: 'oops' }], ['Write', { file_path: 5 }], ['Bash', {}]]) assert.doesNotThrow(() => toolEffects(n, i, { cwd, web: {} }), n);
});
