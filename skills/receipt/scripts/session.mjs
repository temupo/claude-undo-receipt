// Reads Claude Code session logs and builds the numbered list of changes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { toolEffects, nice, isTemp, settingsFile, short } from './classify.mjs';

export const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
const stat = (p) => { try { return fs.statSync(p); } catch { return null; } };

export function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([\w-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) o._.push(argv[i]);
    else if (m[2] !== undefined) o[m[1]] = m[2];
    else if (/^(session|since|project|html|file)$/.test(m[1])) o[m[1]] = argv[++i];
    else o[m[1]] = true;
  }
  return o;
}

export function parseSince(s) {
  if (!s) return null;
  if (s === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
  if (s === 'yesterday') { const d = new Date(); d.setHours(-24, 0, 0, 0); return d; }
  const m = /^(\d+)\s*([hdw])/.exec(s);
  const d = m ? new Date(Date.now() - m[1] * { h: 36e5, d: 864e5, w: 6048e5 }[m[2]]) : new Date(s);
  if (Number.isNaN(+d)) throw new Error(`I don't understand the time "${s}". Try today, yesterday, 24h, 7d or 2026-01-31.`);
  return d;
}

function sideLogs(file) {
  const out = [];
  const walk = (d) => { for (const e of ls(d)) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/^agent-.*\.jsonl$/.test(e.name)) out.push(p); } };
  walk(path.join(file.replace(/\.jsonl$/, ''), 'subagents'));
  return out;
}

/** Which logs to read: one session, or every session since a time. */
export function findLogs({ session, since, file }) {
  if (file) return [file, ...sideLogs(file)];
  const root = path.join(configDir(), 'projects');
  const all = ls(root).filter((d) => d.isDirectory()).flatMap((d) => ls(path.join(root, d.name)).filter((f) => f.name.endsWith('.jsonl')).map((f) => path.join(root, d.name, f.name)));
  if (since) return all.filter((f) => stat(f)?.mtime >= since).flatMap((f) => [f, ...sideLogs(f)]);
  const id = session && !session.includes('$') ? session : process.env.CLAUDE_CODE_SESSION_ID;
  if (!id) throw new Error('I could not tell which session this is. Pass --session <id> or --since today.');
  const hits = all.filter((f) => path.basename(f, '.jsonl') === id);
  if (!hits.length) throw new Error(`No log found for session ${id}. It may have been cleaned up, or saved on another computer.`);
  return hits.flatMap((f) => [f, ...sideLogs(f)]);
}

const REFUSED = /user doesn't want to (proceed|take this action)|tool use was rejected|permission (for|to use) .{0,80}(denied|not granted)|has been denied|requires approval|blocked by .{0,40}hook|InputValidationError/i;
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : '');
const lf = (s) => String(s).replace(/\r\n/g, '\n');

/** The file text right after an edit, or null if we cannot be certain. */
function after(tool, input, res) {
  if (tool === 'Write') return typeof input.content === 'string' ? input.content : res?.content ?? null;
  const from = res?.originalFile, a = res?.oldString ?? input.old_string, b = res?.newString ?? input.new_string;
  if (tool !== 'Edit' || typeof from !== 'string' || typeof a !== 'string' || typeof b !== 'string') return null;
  if (a === '') return from === '' ? b : null;
  const src = lf(from), i = src.indexOf(lf(a));
  if (i < 0) return null;
  return input.replace_all || res?.replaceAll ? src.split(lf(a)).join(lf(b)) : src.slice(0, i) + lf(b) + src.slice(i + lf(a).length);
}

const pathKey = (p) => p.replace(/\\/g, '/').toLowerCase();

/**
 * Roll recorded edits back from the current text, newest first.
 * Every line must match exactly, otherwise we give up and return null.
 */
export function rollBack(text, patches) {
  let lines = lf(text).split('\n');
  for (const hunks of [...patches].reverse()) {
    for (const h of [...hunks].reverse()) {
      const body = h.lines.filter((l) => !l.startsWith('\\'));
      const now = body.filter((l) => l[0] !== '-').map((l) => l.slice(1)), was = body.filter((l) => l[0] !== '+').map((l) => l.slice(1));
      const at = Math.max(0, h.newStart - 1);
      if (!now.length || now.some((l, i) => lines[at + i] !== l)) return null;
      lines = [...lines.slice(0, at), ...was, ...lines.slice(at + now.length)];
    }
  }
  return lines.join('\n');
}

async function readCalls(files, since) {
  const calls = new Map(), firsts = new Map(); let bad = 0;
  // Claude Code's own backup from before it first touched a file. Later versions are no use here.
  const remember = (f, tracked, b) => {
    if (b?.version !== 1 || !tracked) return;
    const p = pathKey(b.realParentDir ? path.join(b.realParentDir, path.basename(tracked.replace(/\\/g, '/'))) : tracked), at = new Date(b.backupTime);
    if (!(firsts.get(p)?.at <= at)) firsts.set(p, { at, file: b.backupFileName && path.join(configDir(), 'file-history', path.basename(f, '.jsonl'), b.backupFileName) });
  };
  for (const f of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(f, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      // Most of a log is chat. Skip it before the expensive parse.
      const hist = line.includes('"file-history-');
      if (!hist && !line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
      let r; try { r = JSON.parse(line); } catch { bad++; continue; }
      if (hist && r.type === 'file-history-delta') { remember(f, r.trackingPath, r.backup); continue; }
      if (hist && r.type === 'file-history-snapshot') { for (const [k, v] of Object.entries(r.snapshot?.trackedFileBackups ?? {})) remember(f, k, v); continue; }
      if ((r.type !== 'assistant' && r.type !== 'user') || !Array.isArray(r.message?.content)) continue;
      const at = r.timestamp ? new Date(r.timestamp) : null;
      for (const b of r.message.content) {
        if (b?.type === 'tool_use' && !calls.has(b.id)) {
          if (since && at && at < since) continue;
          calls.set(b.id, { name: b.name, input: b.input ?? {}, at, cwd: r.cwd, state: 'unknown' });
        } else if (b?.type === 'tool_result') {
          const c = calls.get(b.tool_use_id); if (!c || c.done) continue;
          c.done = true; c.res = typeof r.toolUseResult === 'object' ? r.toolUseResult : null;
          const text = textOf(b.content).slice(0, 4000);
          c.state = !b.is_error ? 'ok' : REFUSED.test(text) ? 'refused' : 'failed';
          c.isNew = c.res?.type === 'create' || /^File created successfully/.test(text);
          c.known = Boolean(c.res?.type || typeof c.res?.originalFile === 'string') || c.isNew || /has been updated/.test(text);
        }
      }
    }
  }
  return { calls: [...calls.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)), firsts, bad };
}

export async function collect(opts) {
  const since = parseSince(opts.since);
  const files = findLogs({ ...opts, since });
  const { calls, firsts, bad } = await readCalls(files, since);
  const items = new Map(), web = {};
  let looked = 0, refused = 0, temp = 0;
  const add = (key, make) => { let it = items.get(key); if (!it) items.set(key, (it = { n: items.size + 1, count: 0, notes: [], ...make() })); it.count++; return it; };

  for (const c of calls) {
    if (c.state === 'refused') { refused++; continue; }
    // Edit and Write either work completely or do nothing; a failed command may be half done.
    if (c.state === 'failed' && !/^(Bash|PowerShell)$/.test(c.name) && !c.name.startsWith('mcp__')) continue;
    // One command this tool cannot read must not hide everything else.
    let effects;
    try { effects = toolEffects(c.name, c.input ?? {}, { cwd: c.cwd ?? process.cwd(), web }); } catch { effects = [{ cat: 'unsure', key: 'unread:' + c.name, what: `Used ${c.name} in a way this tool could not read`, undo: 'unknown', how: 'Ask Claude what that step did' }]; }
    if (!effects.some((e) => e.cat !== 'looked')) { looked++; continue; }
    for (const e of effects) {
      if (e.cat === 'looked') continue;
      if (e.cat === 'temp') { temp++; continue; }
      let p = e.path;
      if (p && e.op === 'copy' && stat(p)?.isDirectory()) p = path.join(p, e.srcName ?? '');
      const it = add(p ? 'path:' + p.replace(/\\/g, '/').toLowerCase() : e.key, () => (p ? { cat: 'files', path: p, ops: [], at: c.at } : { cat: e.cat, what: e.what, undo: e.undo, how: e.how, at: c.at }));
      if (c.state === 'failed') it.failed = (it.failed ?? 0) + 1;
      if (c.state === 'unknown') it.unfinished = true;
      if (e.note && it.notes.length < 5 && !it.notes.includes(e.note)) it.notes.push(e.note);
      if (!p) continue;
      if (!it.ops.length) {
        it.isNew = e.tool ? c.isNew : undefined;
        if (e.tool && c.known && !c.isNew && typeof c.res?.originalFile === 'string') it.before = c.res.originalFile;
      }
      if (e.tool) {
        const h = firsts.get(pathKey(p));
        if (it.before === undefined && !it.isNew && it.ops.every((o) => o === 'mkdir') && h && h.at <= +c.at + 5000 && !(since && h.at < since)) {
          if (!h.file) it.isNew = true;
          else try { it.before = fs.readFileSync(h.file, 'utf8'); } catch { /* cleaned up */ }
        }
      }
      (it.patches ??= []).push(e.tool && c.res?.structuredPatch?.length ? c.res.structuredPatch : null);
      it.ops.push(e.op); it.from ??= e.from;
      it.expect = e.tool ? after(e.tool, c.input, c.res) : null;
      if (e.op === 'delete') it.trash = e.trash;
    }
  }
  const list = [...items.values()].map(finish);
  return { items: list, temp, looked, refused, bad, since, sessions: new Set(files.filter((f) => !/[\\/]subagents[\\/]/.test(f))).size };
}

/** Compare the story in the log with what is on the disk right now. */
function finish(it) {
  if (!it.path) return it;
  const p = it.path, st = stat(p), last = it.ops.at(-1), first = it.ops[0], name = nice(p);
  it.exists = Boolean(st); it.isDir = st?.isDirectory() ?? false;
  const special = settingsFile(p);
  if (special) it.cat = 'settings';
  if (first === 'download') it.cat = 'files';
  const kind = it.isDir || first === 'mkdir' ? 'folder' : 'file';
  it.temp = isTemp(p);
  const edits = it.ops.filter((o) => o !== 'mkdir').length;
  const times = edits > 1 ? ` (${edits} changes)` : '';
  const tag = special ? ` (${special})` : '';
  if (!it.exists) {
    if (it.isNew || (first !== 'delete' && first !== 'edit' && first !== 'append' && it.before === undefined && last === 'delete')) { it.gone = true; it.what = `Made ${name}, which is no longer there`; it.undo = 'yes'; it.how = 'Nothing left to undo'; return it; }
    if (last === 'delete') {
      it.what = `Deleted ${name}${tag}`;
      if (it.before !== undefined) { it.undo = 'yes'; it.how = `undo ${it.n}`; it.auto = 'restore'; }
      else { it.undo = it.trash ? 'yes' : 'no'; it.how = it.trash ? 'It is in the Trash' : 'Not in the Recycle Bin; try OneDrive, a backup or Git'; }
      return it;
    }
    it.what = `Changed ${name}${tag}, which is no longer there`;
    if (it.before !== undefined) { it.undo = 'yes'; it.how = `undo ${it.n}`; it.auto = 'restore'; } else { it.undo = 'unknown'; it.how = 'It was moved or deleted some other way'; }
    return it;
  }
  if (it.before === undefined && !it.isNew && !it.isDir && it.patches.every(Boolean)) {
    try { const back = st.size < 2e7 ? rollBack(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''), it.patches) : null; if (back !== null) { it.before = back; it.rolled = true; } } catch { /* unreadable */ }
  }
  if (it.before !== undefined) { it.what = `Edited ${name}${tag}${times}`; it.undo = 'yes'; it.how = `undo ${it.n}`; it.auto = 'restore'; }
  else if (it.isNew) { it.what = `Created ${name}${tag}${times}`; it.undo = 'yes'; it.how = `undo ${it.n}`; it.auto = 'remove'; }
  else if (first === 'download') { it.what = `Downloaded ${name}${it.from ? ` from ${it.from}` : ''}`; it.undo = 'yes'; it.how = 'Delete it'; }
  else if (first === 'mkdir') { it.what = `Made the folder ${name}`; it.undo = 'yes'; it.how = 'Delete the folder if you do not want what is inside'; }
  else if (first === 'delete') { it.what = `Deleted or replaced ${name}${tag}`; it.undo = 'partly'; it.how = 'Something is there now, but the earlier version was not recorded'; }
  else if (first === 'copy') { it.what = `Copied a ${kind} to ${name}${tag}`; it.undo = 'partly'; it.how = 'Delete the copy; anything it replaced was not recorded'; }
  else { it.what = `${first === 'edit' ? 'Edited' : 'Wrote to'} ${name}${tag}${times}`; it.undo = 'partly'; it.how = 'No earlier version in the log; try Git, OneDrive or File History'; }
  if (it.rolled) it.touched = false; // rolling back keeps anything added elsewhere in the file
  else if (it.auto && it.expect != null && !it.isDir) {
    try { it.touched = st.size > 2e7 ? undefined : lf(fs.readFileSync(p, 'utf8')).replace(/^\uFEFF/, '') !== lf(it.expect).replace(/^\uFEFF/, ''); } catch { /* unreadable */ }
  } else if (it.auto) it.touched = undefined;
  if (it.auto && it.touched !== false) it.notes.push(it.touched ? 'It has changed again since Claude last edited it' : 'I cannot confirm it is unchanged since');
  return it;
}

export { short, nice, lf };
