#!/usr/bin/env node
// receipt: list what Claude did to this computer. Read-only, offline, no dependencies.
// The one thing it can write is the page you ask for with --html, and only over its own pages.
import fs from 'node:fs';
import path from 'node:path';
import { collect, parseArgs, nice } from './session.mjs';

const CATS = [
  ['online', 'LEFT YOUR COMPUTER', 'Left your computer'],
  ['installs', 'INSTALLED OR REMOVED', 'Installed or removed'],
  ['settings', 'SETTINGS CHANGED', 'Settings changed'],
  ['files', 'FILES', 'Files'],
  ['running', 'STARTED OR STOPPED', 'Started or stopped'],
  ['unsure', 'NOT SURE', 'Not sure'],
];
const UNDO = { yes: 'can undo', partly: 'partly undoable', no: 'CANNOT UNDO', unknown: 'unknown' };
const MARK = '<!-- made by receipt -->';
const HELP = `Usage: node scan.mjs [--session ID | --since today|yesterday|24h|7d|DATE] [--full] [--json] [--html PAGE.html]`;

/** Long folder names drown the list, so pull out the one most files share. */
function shorten(data) {
  const seen = {};
  for (const i of data.items) if (i.path && !i.temp && !i.gone) {
    const parts = nice(i.path).split('/').slice(0, -1);
    for (let k = 3; k <= parts.length; k++) { const d = parts.slice(0, k).join('/') + '/'; seen[d] = (seen[d] ?? 0) + 1; }
  }
  const files = data.items.filter((i) => i.path && !i.temp && !i.gone).length;
  const best = Object.entries(seen).filter(([, n]) => n >= 3 && n >= files / 2).sort((a, b) => b[1] * b[0].length - a[1] * a[0].length)[0]?.[0];
  if (!best) return;
  data.base = best;
  for (const i of data.items) for (const k of ['what', 'how']) if (i[k]) i[k] = i[k].split(best).join('…/');
}

const line = (i) => {
  const extra = [i.count > 1 && !i.path ? `${i.count} times` : '', i.failed ? (i.failed === i.count ? 'reported an error; may be partly done' : `${i.failed} of ${i.count} tries reported an error`) : '', i.unfinished ? 'the log does not show if it finished' : '', ...i.notes].filter(Boolean);
  return `${i.n}. ${i.what} [${UNDO[i.undo]}${i.how ? ': ' + i.how : ''}]${extra.length ? ' {' + extra.join('; ') + '}' : ''}`;
};

function split(data) {
  const main = data.items.filter((i) => !i.gone && !(i.temp && i.path));
  return { main, gone: data.items.filter((i) => i.gone).length, temp: data.temp + data.items.filter((i) => !i.gone && i.temp && i.path).length };
}

function text(data, full) {
  const { main, gone, temp } = split(data);
  const count = (u) => main.filter((i) => i.undo === u).length;
  const out = [`${main.length} changes: ${count('yes')} can be undone, ${count('partly')} partly, ${count('no')} cannot, ${count('unknown')} unknown.`];
  if (data.since) out.push(`Covers ${data.sessions} session(s) since ${data.since.toLocaleString()}. To undo from this list, use --since ${data.since.toISOString()}`);
  if (data.base) out.push(`"…/" means ${data.base}`);
  for (const [cat, title] of CATS) {
    const all = main.filter((i) => i.cat === cat); if (!all.length) continue;
    const order = { no: 0, unknown: 1, partly: 2, yes: 3 };
    // When space is tight, keep the changes that matter most.
    const cap = full ? Infinity : cat === 'files' ? 40 : 25;
    const show = [...all].sort((a, b) => order[a.undo] - order[b.undo] || a.n - b.n).slice(0, cap);
    out.push('', `${title} (${all.length})`, ...show.map(line));
    if (all.length > show.length) out.push(`...and ${all.length - show.length} more (add --full to see them)`);
  }
  out.push('');
  if (temp) out.push(`Also left ${temp} temporary file(s) in the system temp folder.`);
  if (gone) out.push(`${gone} thing(s) were made and are already gone.`);
  out.push(`${data.looked} other steps only looked at things or changed nothing on this computer. ${data.refused} were refused and never ran.`);
  if (data.bad) out.push(`${data.bad} log line(s) could not be read, so something may be missing.`);
  return out.join('\n');
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function page(data) {
  const { main, gone, temp } = split(data);
  const c = (u) => main.filter((i) => i.undo === u).length;
  const label = { yes: 'Can undo', partly: 'Partly', no: 'Can’t undo', unknown: 'Check' };
  const how = (i) => (/^undo \d+$/.test(i.how ?? '') ? `Type /receipt ${i.how}` : i.how);
  const sec = CATS.map(([cat, , title]) => {
    const all = main.filter((i) => i.cat === cat); if (!all.length) return '';
    const row = (i) => `<li><span class="n">${i.n}</span><div><p>${esc(i.what)}</p><small>${esc([how(i), ...i.notes].filter(Boolean).join('. '))}</small></div><b class="${i.undo}">${label[i.undo]}</b></li>`;
    return `<section><h2>${title}<span>${all.length}</span></h2><ul>${all.slice(0, 12).map(row).join('')}</ul>${all.length > 12 ? `<details><summary>Show ${all.length - 12} more</summary><ul>${all.slice(12).map(row).join('')}</ul></details>` : ''}</section>`;
  }).join('');
  return `<!DOCTYPE html>${MARK}<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>What Claude changed</title>
<style>:root{--bg:#e9edf0;--card:#fff;--ink:#17212b;--dim:#5b6975;--line:#d5dce2;--yes:#176b45;--partly:#855200;--no:#b3261e;--unknown:#4a5a8a}
@media(prefers-color-scheme:dark){:root{--bg:#11171d;--card:#1a222a;--ink:#e8edf1;--dim:#9aa8b4;--line:#2d3842;--yes:#6fd3a2;--partly:#f0b85c;--no:#ff9289;--unknown:#a9b9ee}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,"Segoe UI",sans-serif}main{max-width:720px;margin:0 auto;padding:40px 16px}
h1{font-size:clamp(28px,6vw,42px);line-height:1.1;margin:0 0 4px;letter-spacing:-.02em}header>p{color:var(--dim);margin:0 0 24px}
.sum{display:flex;background:var(--card);border:1px solid var(--line);border-radius:8px}.sum div{flex:1;padding:14px 12px;border-left:1px solid var(--line);min-width:0}.sum div:first-child{border:0}.sum strong{display:block;font-size:28px;line-height:1.1;font-variant-numeric:tabular-nums}.sum span{font-size:13px;color:var(--dim)}
section{margin-top:32px}h2{font-size:18px;margin:0 0 8px;display:flex;justify-content:space-between}h2 span{color:var(--dim);font-weight:400}ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
li{display:grid;grid-template-columns:28px 1fr auto;gap:8px;padding:12px 0;border-bottom:1px solid var(--line)}li p{margin:0;overflow-wrap:anywhere}small{color:var(--dim);overflow-wrap:anywhere}.n{color:var(--dim);font-variant-numeric:tabular-nums}
b{font-size:13px;white-space:nowrap;padding-top:2px}.yes{color:var(--yes)}.partly{color:var(--partly)}.no{color:var(--no)}.unknown{color:var(--unknown)}summary{cursor:pointer;padding:10px 0;color:var(--dim)}footer{margin-top:32px;color:var(--dim);font-size:14px}</style>
<main><header><h1>What Claude changed</h1><p>${esc(data.since ? 'Since ' + data.since.toLocaleString() : 'In this session')} · made ${esc(new Date().toLocaleString())}${data.base ? `<br>“…/” means ${esc(data.base)}` : ''}</p></header>
<div class="sum"><div><strong class="yes">${c('yes')}</strong><span>can undo</span></div><div><strong class="partly">${c('partly')}</strong><span>partly</span></div><div><strong class="no">${c('no')}</strong><span>can’t undo</span></div><div><strong class="unknown">${c('unknown')}</strong><span>to check</span></div></div>
${sec || '<section><p>Nothing on this computer was changed.</p></section>'}<footer><p>${data.looked} other steps only looked at things or changed nothing here.${temp ? ` ${temp} temporary file(s) left in the temp folder.` : ''}${gone ? ` ${gone} thing(s) were made and already removed.` : ''}</p><p>Built from Claude’s own log on this computer. Programs Claude ran may have done more than the log shows. This page may name private files, so look before sharing it.</p></footer></main></html>`;
}

try {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(HELP); process.exit(0); }
  const data = await collect(o);
  shorten(data);
  if (o.html) {
    const p = path.resolve(o.html);
    if (!/\.html?$/i.test(p)) throw new Error('The page name must end in .html');
    if (fs.existsSync(p) && !fs.readFileSync(p, 'utf8').slice(0, 200).includes(MARK)) throw new Error(`${p} already exists and is not one of my pages, so I left it alone.`);
    fs.writeFileSync(p, page(data)); console.log(`Saved the page to ${p}`);
  } else if (o.json) console.log(JSON.stringify({ ...data, items: data.items.map(({ before, expect, ops, ...i }) => i) }, null, 1));
  else console.log(text(data, o.full));
} catch (e) { console.error(`receipt: ${e.message}`); process.exitCode = 1; }
