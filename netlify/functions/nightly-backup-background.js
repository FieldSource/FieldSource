// netlify/functions/nightly-backup-background.js
// The nightly backup itself. Started by nightly-backup.js; as a background function it can run up to 15 minutes.
//
// Saves to Dropbox, /Field Source Ohio/Tracker Backups/:
//   <YYYY-MM-DD>/<table>.csv          every tracker table (opens in Excel)
//   <YYYY-MM-DD>/_all-tables.json.gz  the same data in one file, exact, for restoring
//   <YYYY-MM-DD>/_backup-summary.txt  what was saved, row counts, anything that failed
//   Files/<bucket>/<path>             every uploaded file (proposals, logos, invoices, photos…), copied once.
//                                      A file changed in the tracker is copied again; Dropbox keeps the earlier version.
// Keeps 30 days of nightly folders, plus the 1st of each month for a year.
// Skips tables that hold passwords or connection tokens. Emails Jake if anything fails.
const crypto = require('crypto');
const zlib = require('zlib');

const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const ROOT = '/Field Source Ohio/Tracker Backups';
const KEEP_DAYS = 30, KEEP_MONTHLY_DAYS = 365;
const SKIP = new Set(['app_settings', 'server_secrets', 'gmail_tokens', 'client_portal_logins']);   // secrets, never copied out
const ALERT_TO = 'jake@fieldsourceohio.com';

const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };
async function getSetting(key) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?key=eq.${key}&select=value`, { headers: sbH });
  const rows = await r.json().catch(() => []);
  return rows && rows[0] ? rows[0].value : null;
}
async function setSetting(key, value) {
  await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, { method: 'POST',
    headers: { ...sbH, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }) }).catch(() => {});
}
async function rpc(fn) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { ...sbH, 'Content-Type': 'application/json' }, body: '{}' });
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${(await r.text()).slice(0, 150)}`);
  return r.json();
}
async function dropboxToken() {
  const refresh = await getSetting('DROPBOX_REFRESH_TOKEN');
  if (!refresh) throw new Error('Dropbox is not connected.');
  const creds = Buffer.from(`${process.env.DROPBOX_APP_KEY}:${process.env.DROPBOX_APP_SECRET}`).toString('base64');
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST',
    headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }).toString() });
  const t = await r.json().catch(() => ({}));
  if (!t.access_token) throw new Error('Dropbox refused the saved token. Reconnect Dropbox.');
  return t.access_token;
}
// Dropbox-API-Arg must be ASCII: escape anything else
const dbxArg = o => JSON.stringify(o).replace(/[\u007f-￿]/g, c => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
async function upload(token, path, buf) {
  const r = await fetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': dbxArg({ path, mode: 'overwrite', mute: true }) },
    body: buf });
  if (!r.ok) throw new Error(`Dropbox upload ${path} failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
}
async function dbx(token, endpoint, body) {
  const r = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Dropbox ${endpoint} failed (${r.status}): ${JSON.stringify(d).slice(0, 200)}`);
  return d;
}
async function readTable(table) {
  const rows = [];
  for (let from = 0; from < 500000; from += 1000) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${encodeURIComponent(table)}?select=*`, { headers: { ...sbH, Range: `${from}-${from + 999}`, 'Range-Unit': 'items' } });
    if (!r.ok && r.status !== 206) throw new Error(`${r.status} ${(await r.text()).slice(0, 150)}`);
    const page = await r.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows;
}
function toCsv(rows) {
  if (!rows.length) return '';
  const cols = [...rows.reduce((s, r) => { Object.keys(r).forEach(k => s.add(k)); return s; }, new Set())];
  const cell = v => { if (v === null || v === undefined) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\r\n');
}
async function alertJake(subject, text) {
  try {
    const key = encodeURIComponent(ALERT_TO);
    const [tok] = await (await fetch(`${SUPABASE_URL}/rest/v1/gmail_tokens?user_email=eq.${key}&select=refresh_token,google_email`, { headers: sbH })).json();
    if (!tok || !process.env.GOOGLE_CLIENT_ID) return;
    const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: tok.refresh_token, grant_type: 'refresh_token' }).toString() })).json();
    if (!t.access_token) return;
    const raw = [`From: ${tok.google_email}`, `To: ${ALERT_TO}`, `Subject: ${subject}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', '', text].join('\r\n');
    await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw: Buffer.from(raw).toString('base64url') }) });
  } catch (e) { console.error('alert failed', e.message); }
}

async function runBackup(day) {
  const folder = `${ROOT}/${day}`, started = Date.now();
  const summary = [`Field Source Tracker backup - ${day}`, `Started ${new Date().toISOString()}`, ''], problems = [];
  const token = await dropboxToken();

  // 1. Every table
  const tables = (await rpc('backup_tables')).map(x => typeof x === 'string' ? x : Object.values(x)[0]).filter(t => !SKIP.has(t));
  const all = {}; let rowsTotal = 0;
  for (const t of tables) {
    try {
      const rows = await readTable(t);
      all[t] = rows; rowsTotal += rows.length;
      await upload(token, `${folder}/${t}.csv`, Buffer.from('﻿' + toCsv(rows), 'utf8'));
      summary.push(`${t}: ${rows.length} rows`);
    } catch (e) { summary.push(`${t}: FAILED - ${e.message}`); problems.push(`table ${t}: ${e.message}`); }
  }
  try { await upload(token, `${folder}/_all-tables.json.gz`, zlib.gzipSync(Buffer.from(JSON.stringify({ day, saved_at: new Date().toISOString(), tables: all })))); }
  catch (e) { problems.push(`all-tables file: ${e.message}`); }
  summary.push('', `${tables.length} tables, ${rowsTotal} rows. Skipped on purpose (passwords/tokens): ${[...SKIP].join(', ')}`);

  // 2. Every uploaded file, copied once (again if it changed)
  let copied = 0, failed = 0, bytes = 0;
  try {
    const files = await rpc('backup_files');
    let manifest = {};
    try { manifest = JSON.parse((await getSetting('BACKUP_FILES_MANIFEST')) || '{}'); } catch (e) {}
    for (const f of files) {
      const id = `${f.bucket}/${f.path}`, stamp = String(f.updated_at);
      if (manifest[id] === stamp) continue;
      if (Date.now() - started > 12 * 60 * 1000) { summary.push('Stopped copying files to stay under the time limit; the rest go tomorrow night.'); break; }
      try {
        const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(f.bucket)}/${f.path.split('/').map(encodeURIComponent).join('/')}`, { headers: sbH });
        if (!r.ok) throw new Error(`download ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        await upload(token, `${ROOT}/Files/${id}`, buf);
        manifest[id] = stamp; copied++; bytes += buf.length;
      } catch (e) { failed++; problems.push(`file ${id}: ${e.message}`); }
    }
    await setSetting('BACKUP_FILES_MANIFEST', JSON.stringify(manifest));
    summary.push(`Files: ${files.length} in the tracker; ${copied} new or changed copied today (${(bytes / 1048576).toFixed(1)} MB)${failed ? `, ${failed} FAILED` : ''}.`);
  } catch (e) { problems.push(`files: ${e.message}`); summary.push(`Files: FAILED - ${e.message}`); }

  // 3. Clean up: 30 days of nightly folders, plus the 1st of each month for a year
  try {
    const now = Date.now(), list = await dbx(token, 'files/list_folder', { path: ROOT });
    for (const e of (list.entries || [])) {
      if (e['.tag'] !== 'folder' || !/^\d{4}-\d{2}-\d{2}$/.test(e.name)) continue;
      const age = (now - new Date(e.name + 'T12:00:00Z').getTime()) / 864e5;
      const monthly = e.name.endsWith('-01');
      if (age > KEEP_DAYS && (!monthly || age > KEEP_MONTHLY_DAYS)) { await dbx(token, 'files/delete_v2', { path: e.path_lower }); summary.push(`Removed old backup ${e.name}`); }
    }
  } catch (e) { summary.push(`Cleanup of old backups failed - ${e.message}`); }
  // Change log: keep 2 years (the backups above still hold older copies for a while)
  try { const n = await rpc('audit_prune'); if (n) summary.push(`Removed ${n} change-log entries older than 2 years`); } catch (e) { summary.push(`Change-log cleanup failed - ${e.message}`); }

  summary.push('', `Finished ${new Date().toISOString()} (${Math.round((Date.now() - started) / 1000)}s)`, problems.length ? `PROBLEMS: ${problems.length}` : 'No problems.');
  await upload(token, `${folder}/_backup-summary.txt`, Buffer.from(summary.join('\n'), 'utf8'));
  await setSetting('LAST_BACKUP', JSON.stringify({ day, at: new Date().toISOString(), ok: !problems.length, tables: tables.length, rows: rowsTotal, files_copied: copied, problems: problems.slice(0, 20) }));
  return { summary, problems };
}

exports.handler = async function (event) {
  const day = new Date().toISOString().slice(0, 10);
  try {
    if (!SB_KEY) throw new Error('Missing SUPABASE_SERVICE_KEY');
    const want = crypto.createHmac('sha256', SB_KEY).update('backup:' + day).digest('hex');
    const got = (event.headers || {})['x-backup-sig'] || '';
    if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) { console.warn('backup: bad signature'); return { statusCode: 401 }; }
    const local = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const { summary, problems } = await runBackup(local);
    console.log(summary.join('\n'));
    if (problems.length) await alertJake(`Tracker backup ${local}: ${problems.length} problem${problems.length === 1 ? '' : 's'}`, summary.join('\n'));
    return { statusCode: 200 };
  } catch (e) {
    console.error('Backup failed:', e.message);
    await setSetting('LAST_BACKUP', JSON.stringify({ day, at: new Date().toISOString(), ok: false, problems: [e.message] }));
    await alertJake('Tracker backup FAILED', `Last night's tracker backup didn't run:\n\n${e.message}\n\nThe tracker itself is fine; this is only the copy to Dropbox.`);
    return { statusCode: 500 };
  }
};
