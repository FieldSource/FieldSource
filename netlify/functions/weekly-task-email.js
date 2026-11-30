// netlify/functions/weekly-task-email.js
// Monday 9 AM Eastern: emails each person their week from the tracker.
//   - Their tasks, questions to chase and coordination items that are overdue or due this week (through Sunday)
//   - On projects where they're the Project manager: everyone else's items that are overdue or due this week
//   - Invoices on hold that they put on hold or are the approver for, with the remind-me date
// People with nothing get no email. Sent from Jake's connected Gmail (Ryan's if Jake's isn't connected).
// Also runs on demand from the tracker ("Email me my Monday email" in My work): sends only to the person who clicked.

const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const TRACKER_URL = 'https://fieldsourcetracker.netlify.app';
const SENDERS = ['jake@fieldsourceohio.com', 'ryan@fieldsourceohio.com'];
// Same list as PM_OWNERS in index.html: these people get their tasks. Robert has no tracker email yet, so he gets no email.
const PEOPLE = [
  { name: 'Ryan', email: 'ryan@fieldsourceohio.com' },
  { name: 'Brian', email: 'brian@fieldsourceohio.com' },
  { name: 'Wes', email: 'wes@fieldsourceohio.com' },
  { name: 'Robert', email: '' },
  { name: 'Jake', email: 'jake@fieldsourceohio.com' },
];

// Invoice approvers who aren't in the list above still get an email about invoices on hold. First names for the greeting:
const OTHER_NAMES = { 'haller@fieldsourceohio.com': 'Dan', 'matt@fieldsourceohio.com': 'Matt', 'gibson@fieldsourceohio.com': 'Ali' };
const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
async function sb(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
  const t = await r.text(); if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : [];
}
async function gmailToken() {
  for (const email of SENDERS) {
    const rows = await sb(`gmail_tokens?user_email=eq.${encodeURIComponent(email)}&select=refresh_token,google_email`);
    if (!rows || !rows.length) continue;
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: rows[0].refresh_token, grant_type: 'refresh_token' }).toString() });
    const t = await r.json().catch(() => ({}));
    if (t.access_token) return { token: t.access_token, from: rows[0].google_email };
  }
  return null;
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = n => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt = d => d ? new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '';
function etToday() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
function addDays(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function weekEnd(today) { const dow = new Date(today + 'T12:00:00Z').getUTCDay(); return addDays(today, dow === 0 ? 0 : 7 - dow); } // through Sunday
const qOpen = q => !['Resolved', 'Answered', 'Dropped'].includes(q.status);

async function loadData() {
  const [projects, items, questions, coord, held, rules] = await Promise.all([
    sb('pm_projects?status=neq.Complete&select=id,name,status,manager'),
    sb('pm_items?status=neq.done&type=neq.phase&select=id,project_id,parent_id,type,title,owner,assigned_to,start_date,due_date,party,party_name,status'),
    sb('pm_questions?select=id,project_id,question,asked_of,owner,due_date,status'),
    sb('coordination_items?status=neq.complete&select=id,project_id,title,due_date,assigned_to,created_by,priority'),
    sb('invoice_files?approval_status=eq.on_hold&select=id,project_name,vendor_name,amount,invoice_num,hold_until,hold_note,held_by'),
    sb('invoice_approvers?select=project,approver_email,active'),
  ]);
  // Only leaf tasks (no children), like My work in the tracker
  const allParents = new Set((await sb('pm_items?select=parent_id&parent_id=not.is.null')).map(r => r.parent_id));
  return { projects, items: items.filter(i => !allParents.has(i.id)), questions: questions.filter(qOpen), coord, held, rules };
}

// The approval rule that covers a project: the longest rule name contained in it (same as the tracker)
function ruleFor(rules, projectName) {
  const n = String(projectName || '').trim().toLowerCase(); if (!n) return null;
  return rules.filter(r => r.active !== false && r.project && n.includes(String(r.project).toLowerCase())).sort((a, b) => b.project.length - a.project.length)[0] || null;
}

function buildFor(person, data, today) {
  const wkEnd = weekEnd(today);
  const proj = new Map(data.projects.map(p => [p.id, p]));
  const nameByEmail = e => (PEOPLE.find(p => p.email && p.email.toLowerCase() === String(e || '').toLowerCase()) || {}).name || OTHER_NAMES[String(e || '').toLowerCase()] || '';
  const all = [];
  for (const i of data.items) { const p = proj.get(i.project_id); if (!p) continue; const date = i.due_date || i.start_date;
    all.push({ kind: 'task', who: i.owner || i.assigned_to || '', also: i.assigned_to, title: i.title, project: p, date, ext: i.party === 'client' || i.party === 'sub' ? (i.party_name || (i.party === 'client' ? 'client' : 'sub')) : '' }); }
  for (const q of data.questions) { const p = proj.get(q.project_id); if (!p) continue;
    all.push({ kind: 'question', who: q.owner || '', title: q.question, project: p, date: q.due_date, ext: q.asked_of || '' }); }
  for (const c of data.coord) { const p = proj.get(c.project_id); if (!p) continue;
    all.push({ kind: 'coord', who: c.assigned_to || nameByEmail(c.created_by), title: c.title, project: p, date: c.due_date, high: c.priority === 'high' }); }

  const inWindow = x => x.date && x.date <= wkEnd;           // overdue or due this week
  const mineTest = x => x.who === person.name || x.also === person.name;
  const mine = all.filter(x => mineTest(x) && inWindow(x));
  const team = all.filter(x => x.project.manager === person.name && !mineTest(x) && inWindow(x));
  const held = data.held.filter(f => String(f.held_by || '').toLowerCase() === person.email.toLowerCase()
    || String((ruleFor(data.rules, f.project_name) || {}).approver_email || '').toLowerCase() === person.email.toLowerCase())
    .sort((a, b) => (a.hold_until || '9').localeCompare(b.hold_until || '9'));

  const overdue = l => l.filter(x => x.date < today).sort((a, b) => a.date.localeCompare(b.date));
  const thisWeek = l => l.filter(x => x.date >= today).sort((a, b) => a.date.localeCompare(b.date));
  const counts = { overdue: overdue(mine).length, week: thisWeek(mine).length, team: team.length, held: held.length };
  if (!counts.overdue && !counts.week && !counts.team && !counts.held) return null;

  const icon = { task: '', question: '❓ ', coord: '🤝 ' };
  const label = { task: 'Task', question: 'Question to chase', coord: 'Coordination' };
  const td = 'padding:7px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;vertical-align:top';
  const rows = (l, showWho) => l.map(x => `<tr>
      <td style="${td};width:92px;white-space:nowrap;${x.date < today ? 'color:#b91c1c;font-weight:600' : ''}">${fmt(x.date)}</td>
      <td style="${td}">${icon[x.kind]}${esc(x.title)}${x.high ? ' <span style="color:#991b1b;font-size:11px;font-weight:700">HIGH</span>' : ''}
        <div style="font-size:11px;color:#6b7280">${esc(x.project.name)} · ${label[x.kind]}${x.ext ? ' · waiting on ' + esc(x.ext) : ''}${showWho ? ' · ' + esc(x.who || 'no owner') : ''}</div></td></tr>`).join('');
  const section = (title, color, l, showWho) => l.length ? `<h3 style="font-size:14px;margin:20px 0 6px;color:${color}">${title} (${l.length})</h3>
    <table style="border-collapse:collapse;width:100%">${rows(l, showWho)}</table>` : '';
  const heldRows = held.map(f => { const due = f.hold_until && f.hold_until <= wkEnd;
    return `<tr><td style="${td}"><b>${esc(f.vendor_name || 'Invoice')}</b>${f.invoice_num ? ' · #' + esc(f.invoice_num) : ''}
      <div style="font-size:11px;color:#6b7280">${esc(f.project_name)}${f.hold_note ? ' · ' + esc(f.hold_note) : ''}${nameByEmail(f.held_by) && nameByEmail(f.held_by) !== person.name ? ' · held by ' + esc(nameByEmail(f.held_by)) : ''}</div></td>
      <td style="${td};text-align:right;font-weight:600;white-space:nowrap">${money(f.amount)}</td>
      <td style="${td};white-space:nowrap;${due ? 'color:#b91c1c;font-weight:600' : 'color:#6b7280'}">${f.hold_until ? (due ? '⏰ remind ' : 'remind ') + fmt(f.hold_until) : 'no reminder'}</td></tr>`; }).join('');

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:720px">
    <p>Good morning${person.name ? ' ' + esc(person.name) : ''},</p>
    <p>Here's your week in the tracker, ${fmt(today)} through ${fmt(wkEnd)}.</p>
    ${section('⚠ Overdue', '#b91c1c', overdue(mine), false)}
    ${section('Due this week', '#1e5631', thisWeek(mine), false)}
    ${section('On projects you manage', '#1d4ed8', [...overdue(team), ...thisWeek(team)], true)}
    ${held.length ? `<h3 style="font-size:14px;margin:20px 0 6px;color:#6d28d9">⏸ Invoices on hold (${held.length})</h3>
      <table style="border-collapse:collapse;width:100%">${heldRows}</table>` : ''}
    <p style="margin-top:22px"><a href="${TRACKER_URL}" style="background:#1e5631;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;font-size:13px;font-weight:600">Open the tracker</a></p>
    <p style="font-size:12px;color:#6b7280">Only items with a date show here. Anything without a due date is in My work in the tracker.</p></div>`;
  const bits = [counts.overdue && `${counts.overdue} overdue`, counts.week && `${counts.week} due this week`, counts.team && `${counts.team} on your projects`, counts.held && `${counts.held} invoice${counts.held === 1 ? '' : 's'} on hold`].filter(Boolean);
  return { to: person.email, name: person.name, subject: `Your week: ${bits.join(', ')}`, html, counts };
}

async function sendGmail(g, e) {
  const alt = 'alt_' + Date.now().toString(36);
  const msg = [`From: ${g.from}`, `To: ${e.to}`, `Subject: =?UTF-8?B?${Buffer.from(e.subject).toString('base64')}?=`, 'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${alt}"`, '',
    `--${alt}`, 'Content-Type: text/plain; charset="UTF-8"', '', `${e.subject}. Open the tracker: ${TRACKER_URL}`, '',
    `--${alt}`, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', Buffer.from(e.html).toString('base64').replace(/(.{76})/g, '$1\r\n'), '', `--${alt}--`].join('\r\n');
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: { Authorization: `Bearer ${g.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw: Buffer.from(msg).toString('base64url') }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gmail didn't send to ${e.to}: ${(d.error && d.error.message) || r.status}`);
}

async function run({ onlyEmail = null, preview = false } = {}) {
  const today = etToday();
  const data = await loadData();
  // Everyone in PEOPLE, plus anyone who holds or approves an invoice that's on hold
  const people = PEOPLE.filter(p => p.email).map(p => ({ ...p }));
  const add = e => { e = String(e || '').toLowerCase(); if (e && !people.some(p => p.email.toLowerCase() === e)) people.push({ name: OTHER_NAMES[e] || '', email: e }); };
  for (const f of data.held) { add(f.held_by); add((ruleFor(data.rules, f.project_name) || {}).approver_email); }
  const targets = people.filter(p => !onlyEmail || p.email.toLowerCase() === onlyEmail.toLowerCase());
  const emails = targets.map(p => buildFor(p, data, today)).filter(Boolean);
  if (preview) return { today, emails };
  if (!emails.length) return { sent: 0, reason: onlyEmail ? 'Nothing overdue, due this week, or on hold for you.' : 'Nothing to send this week.' };
  const g = await gmailToken();
  if (!g) return { sent: 0, reason: 'Neither Jake nor Ryan has connected Gmail in the tracker.' };
  const results = [];
  for (const e of emails) { try { await sendGmail(g, e); results.push({ to: e.to, ok: true }); } catch (err) { results.push({ to: e.to, ok: false, error: err.message }); } }
  return { sent: results.filter(r => r.ok).length, from: g.from, results };
}

exports.handler = async function (event) {
  if (!SB_KEY) return json(500, { error: 'Missing SUPABASE_SERVICE_KEY' });
  try {
    const scheduled = !event.httpMethod || /next_run/.test(event.body || '');
    if (scheduled) {
      // Scheduled at 13:00 and 14:00 UTC; only the run that lands at 9 AM Eastern sends (handles daylight saving time)
      const hourET = Number(new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }));
      if (hourET !== 9) return json(200, { skipped: `It's ${hourET}:00 Eastern; the email goes at 9.` });
      return json(200, await run());
    }
    const token = ((event.headers.authorization || event.headers.Authorization || '').match(/^Bearer\s+(.+)$/) || [])[1];
    const u = token ? await (await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } })).json().catch(() => null) : null;
    if (!u || !u.email) return json(401, { error: 'Sign in to the tracker first.' });
    const preview = /preview=1/.test(event.rawQuery || '') || (event.queryStringParameters || {}).preview === '1';
    return json(200, await run({ onlyEmail: u.email, preview }));   // on demand: only ever your own email
  } catch (e) { return json(500, { error: e.message }); }
};

exports._test = { buildFor, weekEnd, run };
