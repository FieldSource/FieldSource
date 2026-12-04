// netlify/functions/weekly-task-email.js
// Monday 9 AM Eastern: emails each person what needs them this week. Four kinds of items:
//   1. Time-off requests still pending, to whoever approves them (same rules as the tracker's bell:
//      Jake for Luanne and Ali, Matt for everyone else, Ryan for everyone)
//   2. Vendor invoices pending or on hold, to the project's approver (from Invoice Approvals rules),
//      whoever put it on hold, and Jake (who sees every invoice in the bell)
//   3. Design team work that's overdue or due this week: tasks, questions to chase and coordination items,
//      to the person they belong to, plus "On projects you manage" for each project's Project manager
//   4. Vendor documents needed, to Ali: new vendors to review, missing or expired W-9 / COI / BWC, and documents expiring within 30 days
//   5. Pipeline, to the people who use it (CRM_USERS, same as index.html): follow-ups overdue and due this week, board meetings
//      and other important dates in the next 14 days, organizations with open work that have gone quiet, and new renewals
// People with nothing get no email. Sent from Jake's connected Gmail (Ryan's if Jake's isn't connected).
// Also runs on demand from the tracker ("Email me my Monday email" in My work): sends only to the person who clicked.

const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const TRACKER_URL = 'https://fieldsourcetracker.netlify.app';
const SENDERS = ['jake@fieldsourceohio.com', 'ryan@fieldsourceohio.com'];
// Design team: same list as PM_OWNERS in index.html (tasks are stored by first name).
const DESIGN = [
  { name: 'Ryan', email: 'ryan@fieldsourceohio.com' },
  { name: 'Brian', email: 'brian@fieldsourceohio.com' },
  { name: 'Wes', email: 'wes@fieldsourceohio.com' },
  { name: 'Robert', email: 'gilpin@fieldsourceohio.com' },
  { name: 'Jake', email: 'jake@fieldsourceohio.com' },
];
const NAMES = { 'jake@fieldsourceohio.com': 'Jake', 'ryan@fieldsourceohio.com': 'Ryan', 'brian@fieldsourceohio.com': 'Brian', 'wes@fieldsourceohio.com': 'Wes', 'gilpin@fieldsourceohio.com': 'Robert',
  'matt@fieldsourceohio.com': 'Matt', 'gibson@fieldsourceohio.com': 'Ali', 'haller@fieldsourceohio.com': 'Dan', 'luanne@fieldsourceohio.com': 'Luanne' };
const ALI = 'gibson@fieldsourceohio.com';
const SEES_ALL_INVOICES = 'jake@fieldsourceohio.com';
// Time-off approvers (same as TO_NOTIFY_RULES in index.html)
const TO_JAKE_PEOPLE = ['luanne', 'ali', 'gibson'];
const TIME_OFF_RULES = {
  'jake@fieldsourceohio.com': p => TO_JAKE_PEOPLE.includes(String(p || '').trim().toLowerCase()),
  'matt@fieldsourceohio.com': p => !TO_JAKE_PEOPLE.includes(String(p || '').trim().toLowerCase()),
  'ryan@fieldsourceohio.com': () => true,
};
const VEND_KINDS = { w9: 'W-9', coi: 'COI', bwc: 'BWC' };
const CRM_USERS = ['jake@fieldsourceohio.com'];   // same as CRM_USERS in index.html; add Joel to both when he starts
const CRM_OPEN = ['Lead', 'Qualified', 'Site visit / scoping', 'Proposal sent', 'Board approval pending'];
const CRM_QUIET_DAYS = 60;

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
    // mark it so the tracker shows that person a red Reconnect Gmail button
    if (t.error) await fetch(`${SUPABASE_URL}/rest/v1/gmail_tokens?user_email=eq.${encodeURIComponent(email)}`, { method: 'PATCH',
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ broken_at: new Date().toISOString(), broken_reason: String(t.error_description || t.error) }) }).catch(() => {});
  }
  return null;
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = n => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt = d => d ? new Date(String(d).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '';
const low = s => String(s || '').trim().toLowerCase();
function etToday() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
function addDays(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function weekEnd(today) { const dow = new Date(today + 'T12:00:00Z').getUTCDay(); return addDays(today, dow === 0 ? 0 : 7 - dow); } // through Sunday
const qOpen = q => !['Resolved', 'Answered', 'Dropped'].includes(q.status);

async function loadData() {
  const [projects, items, parents, questions, coord, invoices, rules, timeOff, vendors, vendorDocs, crmOrgs, crmOpps, crmInts, crmDates] = await Promise.all([
    sb('pm_projects?status=neq.Complete&select=id,name,status,manager'),
    sb('pm_items?status=neq.done&type=neq.phase&select=id,project_id,type,title,owner,assigned_to,start_date,due_date,party,party_name'),
    sb('pm_items?select=parent_id&parent_id=not.is.null'),
    sb('pm_questions?select=id,project_id,question,asked_of,owner,due_date,status'),
    sb('coordination_items?status=neq.complete&select=id,project_id,title,due_date,assigned_to,created_by,priority'),
    sb('invoice_files?approval_status=in.(pending,on_hold)&select=id,project_name,vendor_name,amount,invoice_num,invoice_date,uploaded_at,approval_status,hold_until,hold_note,held_by'),
    sb('invoice_approvers?select=project,approver_email,active'),
    sb('time_off?status=eq.Pending&select=id,person,start_date,end_date,note,requested_by'),
    sb('vendors?archived=not.is.true&select=id,name,reviewed_at,needs_w9,needs_coi,needs_bwc,last_requested_at,contact_email'),
    sb('vendor_docs?select=vendor_id,kind,expires_on,created_at'),
    sb('crm_orgs?archived=not.is.true&select=id,name,next_followup,followup_note,created_at'),
    sb('crm_opps?select=id,org_id,title,status,value,next_followup,followup_note,created_at,created_by,renewal_date'),
    sb('crm_interactions?select=org_id,happened_on,kind'),
    sb('crm_dates?select=org_id,opp_id,title,kind,on_date'),
  ]);
  const parentIds = new Set(parents.map(r => r.parent_id));   // only leaf tasks, like My work
  return { projects, items: items.filter(i => !parentIds.has(i.id)), questions: questions.filter(qOpen), coord, invoices, rules, timeOff, vendors, vendorDocs,
    crm: { orgs: crmOrgs, opps: crmOpps, ints: crmInts, dates: crmDates } };
}

// The approval rule that covers a project: the longest rule name contained in it (same as the tracker)
function ruleFor(rules, projectName) {
  const n = low(projectName); if (!n) return null;
  return rules.filter(r => r.active !== false && r.project && n.includes(low(r.project))).sort((a, b) => b.project.length - a.project.length)[0] || null;
}
// Same as vendDocState / vendStatus in index.html
function vendorNeeds(v, docs, today) {
  if (!v.reviewed_at) return { status: 'review', issues: ['new vendor: confirm what they need'] };
  const issues = []; let expiring = false;
  for (const k of Object.keys(VEND_KINDS)) {
    if (!v['needs_' + k]) continue;
    const d = docs.filter(x => x.vendor_id === v.id && x.kind === k).sort((a, b) => String(b.expires_on || '9999').localeCompare(String(a.expires_on || '9999')) || String(b.created_at).localeCompare(String(a.created_at)))[0];
    if (!d) { issues.push(`missing ${VEND_KINDS[k]}`); continue; }
    if (k === 'w9' || !d.expires_on) continue;
    const days = Math.round((new Date(d.expires_on + 'T12:00:00') - new Date(today + 'T12:00:00')) / 864e5);
    if (days < 0) issues.push(`${VEND_KINDS[k]} expired ${fmt(d.expires_on)}`);
    else if (days <= 30) { issues.push(`${VEND_KINDS[k]} expires ${fmt(d.expires_on)}`); expiring = true; }
  }
  if (!issues.length) return null;
  return { status: issues.some(i => /missing|expired/.test(i)) ? 'missing' : 'expiring', issues };
}

function buildFor(person, data, today) {
  const me = low(person.email), wkEnd = weekEnd(today);
  const nameOf = e => NAMES[low(e)] || (DESIGN.find(p => low(p.email) === low(e)) || {}).name || '';
  const td = 'padding:7px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;vertical-align:top';
  const sub = 'font-size:11px;color:#6b7280';
  const h3 = (title, color, n) => `<h3 style="font-size:14px;margin:22px 0 6px;color:${color}">${title} (${n})</h3>`;
  const table = rows => `<table style="border-collapse:collapse;width:100%">${rows}</table>`;
  const parts = [], subject = [];

  // 1. Time off waiting on this person
  const toRule = TIME_OFF_RULES[me];
  const timeOff = toRule ? data.timeOff.filter(e => toRule(e.person)).sort((a, b) => String(a.start_date).localeCompare(String(b.start_date))) : [];
  if (timeOff.length) {
    parts.push(h3('🗓 Time off waiting for your approval', '#b91c1c', timeOff.length) + table(timeOff.map(e => { const started = e.start_date && e.start_date <= today;
      return `<tr><td style="${td}"><b>${esc(e.person)}</b>${e.note ? `<div style="${sub}">${esc(e.note)}</div>` : ''}${e.requested_by && e.requested_by !== e.person ? `<div style="${sub}">Requested by ${esc(e.requested_by)}</div>` : ''}</td>
        <td style="${td};white-space:nowrap;${started ? 'color:#b91c1c;font-weight:600' : ''}">${fmt(e.start_date)}${e.end_date && e.end_date !== e.start_date ? ' – ' + fmt(e.end_date) : ''}${started ? '<div style="font-size:11px">already started</div>' : ''}</td></tr>`; }).join('')));
    subject.push(`${timeOff.length} time-off request${timeOff.length === 1 ? '' : 's'}`);
  }

  // 2. Invoices pending or on hold
  const invs = data.invoices.filter(f => me === SEES_ALL_INVOICES || low((ruleFor(data.rules, f.project_name) || {}).approver_email) === me || low(f.held_by) === me);
  const pend = invs.filter(f => f.approval_status === 'pending').sort((a, b) => String(a.uploaded_at).localeCompare(String(b.uploaded_at)));
  const held = invs.filter(f => f.approval_status === 'on_hold').sort((a, b) => (a.hold_until || '9').localeCompare(b.hold_until || '9'));
  const invRow = (f, right) => `<tr><td style="${td}"><b>${esc(f.vendor_name || 'Invoice')}</b>${f.invoice_num ? ' · #' + esc(f.invoice_num) : ''}<div style="${sub}">${esc(f.project_name)}${(() => { const a = nameOf((ruleFor(data.rules, f.project_name) || {}).approver_email); return a && me === SEES_ALL_INVOICES && low((ruleFor(data.rules, f.project_name) || {}).approver_email) !== me ? ' · approver: ' + esc(a) : ''; })()}${f.hold_note ? ' · ' + esc(f.hold_note) : ''}</div></td>
      <td style="${td};text-align:right;font-weight:600;white-space:nowrap">${money(f.amount)}</td><td style="${td};white-space:nowrap">${right}</td></tr>`;
  if (pend.length) {
    parts.push(h3('🧾 Invoices waiting for approval', '#b45309', pend.length) + table(pend.map(f => invRow(f, `<span style="color:#6b7280">in since ${fmt(f.uploaded_at)}</span>`)).join('')));
    subject.push(`${pend.length} invoice${pend.length === 1 ? '' : 's'} to approve`);
  }
  if (held.length) {
    parts.push(h3('⏸ Invoices on hold', '#6d28d9', held.length) + table(held.map(f => { const due = f.hold_until && f.hold_until <= wkEnd;
      return invRow(f, `<span style="${due ? 'color:#b91c1c;font-weight:600' : 'color:#6b7280'}">${f.hold_until ? (due ? '⏰ remind ' : 'remind ') + fmt(f.hold_until) : 'no reminder'}</span>${nameOf(f.held_by) && low(f.held_by) !== me ? `<div style="${sub}">held by ${esc(nameOf(f.held_by))}</div>` : ''}`); }).join('')));
    subject.push(`${held.length} invoice${held.length === 1 ? '' : 's'} on hold`);
  }

  // 3. Design team work
  const designName = (DESIGN.find(p => low(p.email) === me) || {}).name;
  if (designName) {
    const proj = new Map(data.projects.map(p => [p.id, p]));
    const all = [];
    for (const i of data.items) { const p = proj.get(i.project_id); if (!p) continue;
      all.push({ kind: 'task', who: i.owner || i.assigned_to || '', also: i.assigned_to, title: i.title, project: p, date: i.due_date || i.start_date, ext: i.party === 'client' || i.party === 'sub' ? (i.party_name || (i.party === 'client' ? 'client' : 'sub')) : '' }); }
    for (const q of data.questions) { const p = proj.get(q.project_id); if (!p) continue; all.push({ kind: 'question', who: q.owner || '', title: q.question, project: p, date: q.due_date, ext: q.asked_of || '' }); }
    for (const c of data.coord) { const p = proj.get(c.project_id); if (!p) continue; all.push({ kind: 'coord', who: c.assigned_to || nameOf(c.created_by), title: c.title, project: p, date: c.due_date, high: c.priority === 'high' }); }
    const inWindow = x => x.date && x.date <= wkEnd;
    const isMine = x => x.who === designName || x.also === designName;
    const mine = all.filter(x => isMine(x) && inWindow(x)), team = all.filter(x => x.project.manager === designName && !isMine(x) && inWindow(x));
    const byDate = (a, b) => a.date.localeCompare(b.date);
    const overdue = mine.filter(x => x.date < today).sort(byDate), week = mine.filter(x => x.date >= today).sort(byDate);
    const teamList = [...team.filter(x => x.date < today).sort(byDate), ...team.filter(x => x.date >= today).sort(byDate)];
    const icon = { task: '', question: '❓ ', coord: '🤝 ' }, label = { task: 'Task', question: 'Question to chase', coord: 'Coordination' };
    const rows = (l, showWho) => l.map(x => `<tr><td style="${td};width:92px;white-space:nowrap;${x.date < today ? 'color:#b91c1c;font-weight:600' : ''}">${fmt(x.date)}</td>
      <td style="${td}">${icon[x.kind]}${esc(x.title)}${x.high ? ' <span style="color:#991b1b;font-size:11px;font-weight:700">HIGH</span>' : ''}<div style="${sub}">${esc(x.project.name)} · ${label[x.kind]}${x.ext ? ' · waiting on ' + esc(x.ext) : ''}${showWho ? ' · ' + esc(x.who || 'no owner') : ''}</div></td></tr>`).join('');
    if (overdue.length) parts.push(h3('⚠ Your overdue work', '#b91c1c', overdue.length) + table(rows(overdue)));
    if (week.length) parts.push(h3('Your work due this week', '#1e5631', week.length) + table(rows(week)));
    if (teamList.length) parts.push(h3('On projects you manage', '#1d4ed8', teamList.length) + table(rows(teamList, true)));
    if (overdue.length) subject.push(`${overdue.length} overdue`);
    if (week.length) subject.push(`${week.length} due this week`);
    if (teamList.length) subject.push(`${teamList.length} on your projects`);
  }

  // 4. Vendor documents needed (Ali)
  if (me === ALI) {
    const order = { review: 0, missing: 1, expiring: 2 };
    const vend = data.vendors.map(v => ({ v, n: vendorNeeds(v, data.vendorDocs, today) })).filter(x => x.n)
      .sort((a, b) => order[a.n.status] - order[b.n.status] || a.v.name.localeCompare(b.v.name));
    if (vend.length) {
      parts.push(h3('📄 Vendor documents needed', '#b45309', vend.length) + table(vend.map(({ v, n }) => `<tr><td style="${td}"><b>${esc(v.name)}</b><div style="${sub}">${esc(n.issues.join(', '))}</div></td>
        <td style="${td};white-space:nowrap;${!v.last_requested_at && n.status !== 'review' ? 'color:#b91c1c;font-weight:600' : 'color:#6b7280'}">${n.status === 'review' ? 'review in tracker' : v.last_requested_at ? 'requested ' + fmt(v.last_requested_at) : 'not requested yet'}</td></tr>`).join('')));
      subject.push(`${vend.length} vendor${vend.length === 1 ? '' : 's'} need documents`);
    }
  }

  // 5. Pipeline
  if (CRM_USERS.includes(me)) {
    const c = data.crm, org = id => c.orgs.find(o => o.id === id), days = d => Math.round((new Date(today + 'T12:00:00') - new Date(String(d).slice(0, 10) + 'T12:00:00')) / 864e5);
    const last = id => c.ints.filter(i => i.org_id === id).map(i => i.happened_on).sort().pop();
    const fus = [...c.opps.filter(o => CRM_OPEN.includes(o.status) && o.next_followup && org(o.org_id)).map(o => ({ date: o.next_followup, org: org(o.org_id), opp: o, note: o.followup_note })),
      ...c.orgs.filter(o => o.next_followup).map(o => ({ date: o.next_followup, org: o, note: o.followup_note }))].filter(f => f.date <= wkEnd).sort((a, b) => a.date.localeCompare(b.date));
    const dates = c.dates.filter(d => d.on_date >= today && d.on_date <= addDays(today, 14) && org(d.org_id)).sort((a, b) => a.on_date.localeCompare(b.on_date));
    const quiet = c.orgs.map(o => { const opn = c.opps.filter(x => x.org_id === o.id && CRM_OPEN.includes(x.status)); if (!opn.length) return null;
      const l = last(o.id), d = l ? days(l) : Math.max(...opn.map(x => days(x.created_at))); return d >= CRM_QUIET_DAYS ? { o, l, d, opn } : null; }).filter(Boolean).sort((a, b) => b.d - a.d);
    const renew = c.opps.filter(o => o.created_by === 'renewal' && o.status === 'Lead' && days(o.created_at) <= 7 && org(o.org_id));
    if (fus.length) { parts.push(h3('🔔 Pipeline follow-ups', '#b45309', fus.length) + table(fus.map(f => `<tr><td style="${td};width:92px;white-space:nowrap;${f.date < today ? 'color:#b91c1c;font-weight:600' : ''}">${fmt(f.date)}</td>
        <td style="${td}"><b>${esc(f.org.name)}</b>${f.opp ? ' › ' + esc(f.opp.title) : ''}<div style="${sub}">${esc(f.note || '')}${last(f.org.id) ? `${f.note ? ' · ' : ''}last talked ${fmt(last(f.org.id))}` : ''}</div></td></tr>`).join('')));
      subject.push(`${fus.length} pipeline follow-up${fus.length === 1 ? '' : 's'}`); }
    if (dates.length) parts.push(h3('📅 Board meetings and other dates, next 2 weeks', '#9333ea', dates.length) + table(dates.map(d => `<tr><td style="${td};width:92px;white-space:nowrap">${fmt(d.on_date)}</td>
        <td style="${td}"><b>${esc(org(d.org_id).name)}</b> · ${esc(d.title)}<div style="${sub}">${esc(d.kind)}${d.opp_id && c.opps.find(o => o.id === d.opp_id) ? ' · ' + esc(c.opps.find(o => o.id === d.opp_id).title) : ''}</div></td></tr>`).join('')));
    if (quiet.length) parts.push(h3(`🤫 Gone quiet (${CRM_QUIET_DAYS}+ days, with open work)`, '#b45309', quiet.length) + table(quiet.slice(0, 15).map(q => `<tr><td style="${td}"><b>${esc(q.o.name)}</b><div style="${sub}">${q.opn.length} open: ${esc(q.opn.map(x => x.title).join(', '))}</div></td>
        <td style="${td};white-space:nowrap;color:#6b7280">${q.l ? 'last talked ' + fmt(q.l) : 'nothing logged'} · ${q.d} days</td></tr>`).join('')));
    if (renew.length) parts.push(h3('🔁 New renewals added to the pipeline', '#0ea5e9', renew.length) + table(renew.map(o => `<tr><td style="${td}"><b>${esc(org(o.org_id).name)}</b> › ${esc(o.title)}</td><td style="${td};white-space:nowrap">${o.value ? money(o.value) : ''}${o.renewal_date ? ' · renews ' + fmt(o.renewal_date) : ''}</td></tr>`).join('')));
  }

  if (!parts.length) return null;
  const greet = person.name || nameOf(person.email);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:720px">
    <p>Good morning${greet ? ' ' + esc(greet) : ''},</p>
    <p>Here's what's waiting on you in the tracker this week (${fmt(today)} – ${fmt(wkEnd)}).</p>
    ${parts.join('\n')}
    <p style="margin-top:24px"><a href="${TRACKER_URL}" style="background:#1e5631;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;font-size:13px;font-weight:600">Open the tracker</a></p>
    ${designName ? '<p style="font-size:12px;color:#6b7280">Design work shows here only when it has a date. Anything without a date is in My work in the tracker.</p>' : ''}</div>`;
  return { to: person.email, name: greet, subject: `Your week: ${subject.join(', ')}`, html };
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
  // Everyone who could have something: design team, time-off approvers, Ali, invoice approvers and whoever put invoices on hold
  const emails = new Set([...DESIGN.map(p => p.email), ...Object.keys(TIME_OFF_RULES), ALI, SEES_ALL_INVOICES].filter(Boolean).map(low));
  for (const f of data.invoices) { if (f.held_by) emails.add(low(f.held_by)); const r = ruleFor(data.rules, f.project_name); if (r && r.approver_email) emails.add(low(r.approver_email)); }
  const targets = [...emails].filter(e => !onlyEmail || e === low(onlyEmail)).map(e => ({ email: e, name: NAMES[e] || '' }));
  const out = targets.map(p => buildFor(p, data, today)).filter(Boolean);
  if (preview) return { today, emails: out };
  if (!out.length) return { sent: 0, reason: onlyEmail ? 'Nothing is waiting on you this week, so there is no email to send.' : 'Nothing to send this week.' };
  const g = await gmailToken();
  if (!g) return { sent: 0, reason: 'Neither Jake nor Ryan has connected Gmail in the tracker.' };
  const results = [];
  for (const e of out) { try { await sendGmail(g, e); results.push({ to: e.to, ok: true }); } catch (err) { results.push({ to: e.to, ok: false, error: err.message }); } }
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
    const preview = (event.queryStringParameters || {}).preview === '1';
    return json(200, await run({ onlyEmail: u.email, preview }));   // on demand: only ever your own email
  } catch (e) { return json(500, { error: e.message }); }
};

exports._test = { buildFor, weekEnd, run, vendorNeeds };
