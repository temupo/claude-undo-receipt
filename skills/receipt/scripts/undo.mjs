#!/usr/bin/env node
// Undo file changes from the list. Shows a plan unless you add --yes.
// Nothing is ever destroyed: the current version is always kept in a backup folder first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collect, parseArgs, lf, nice } from './session.mjs';

const o = parseArgs(process.argv.slice(2));
const wanted = o._.flatMap((x) => x.split(',')).filter(Boolean).map(Number);

/** Keep the file's own line endings and byte-order mark. */
function encode(text, current) {
  const bom = current?.length >= 3 && current[0] === 0xef && current[1] === 0xbb && current[2] === 0xbf;
  const crlf = /\r\n/.test(text) || (current ? current.includes('\r\n') : false);
  let t = lf(text).replace(/^\uFEFF/, '');
  if (crlf) t = t.replace(/\n/g, '\r\n');
  return (bom || text.startsWith('\uFEFF') ? '\uFEFF' : '') + t;
}

try {
  if (!wanted.length || wanted.some((n) => !Number.isInteger(n))) throw new Error('Say which numbers to undo, for example: undo.mjs 3 5 [--yes] [--force]');
  // "24h" means something different a minute later, which would renumber the list.
  if (o.since && !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(o.since)) throw new Error('Use the exact --since time printed at the top of the list, so the numbers match.');
  const { items } = await collect(o);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const box = path.join(os.homedir(), '.receipt', 'backups', stamp);
  let did = 0, skipped = 0;
  for (const n of [...new Set(wanted)]) {
    const it = items.find((i) => i.n === n);
    const no = (why) => { skipped++; console.log(`${n}. SKIPPED: ${why}`); };
    if (!it) { no('there is no item with that number'); continue; }
    if (!it.auto) { no(`${it.what}. This one needs doing by hand. ${it.how || ''}`); continue; }
    if (it.isDir) { no(`${nice(it.path)} is a folder now, so I left it alone`); continue; }
    if (it.exists && it.touched !== false && !o.force) { no(`${nice(it.path)} ${it.touched ? 'has changed since Claude last edited it' : 'may have changed since Claude last edited it'}. Undoing would drop those newer changes too. Add --force to do it anyway (a backup is still kept)`); continue; }
    const current = it.exists ? fs.readFileSync(it.path) : null;
    if (it.auto === 'restore' && current && ((current[0] === 0xff && current[1] === 0xfe) || (current[0] === 0xfe && current[1] === 0xff) || current.includes(0))) { no(`${nice(it.path)} is not a plain text file`); continue; }
    const verb = it.auto === 'remove' ? 'move the new file away' : it.exists ? 'put back the version from before' : 'bring back the deleted file';
    if (!o.yes) { console.log(`${n}. WOULD ${verb}: ${nice(it.path)}`); continue; }
    if (current) {
      const keep = path.join(box, `${n}-${path.basename(it.path)}`);
      fs.mkdirSync(box, { recursive: true });
      fs.writeFileSync(keep, current);
      if (!fs.readFileSync(keep).equals(current)) throw new Error('The backup did not save correctly, so nothing was changed.');
      fs.appendFileSync(path.join(box, 'where-these-came-from.txt'), `${path.basename(keep)}  <-  ${it.path}\n`);
    }
    if (it.auto === 'remove') fs.unlinkSync(it.path);
    else { fs.mkdirSync(path.dirname(it.path), { recursive: true }); fs.writeFileSync(it.path, encode(it.before, current)); }
    did++; console.log(`${n}. DONE: ${verb}: ${nice(it.path)}`);
  }
  if (!o.yes) console.log('Nothing has been changed yet. Add --yes to go ahead.');
  else if (fs.existsSync(box)) console.log(`Previous versions are kept in ${nice(box)}`);
  if (o.yes) console.log(`${did} undone, ${skipped} skipped.`);
} catch (e) { console.error(`receipt: ${e.message}`); process.exitCode = 1; }
