// netlify/functions/urgent-task-email.js
// When someone marks a task 🚨 Urgent in the Design tab, this emails the person doing it right away
// (instead of waiting for the Monday email). Sent through the sender's connected Gmail, or Jake's if theirs isn't connected.
// POST { item_id }  with the tracker sign-in token. Records pm_items.urgent_sent_at.
// POST { item_id, kind:'new_job' }: an accepted estimate was just sent to the design team (Estimates → 🎨 Send to design team).
const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const SITE = process.env.URL || 'https://fieldsourcetracker.netlify.app';
// Same people as PM_OWNERS in the tracker.
const PEOPLE = { Ryan: 'ryan@fieldsourceohio.com', Brian: 'brian@fieldsourceohio.com', Wes: 'wes@fieldsourceohio.com', Jake: 'jake@fieldsourceohio.com', Robert: 'gilpin@fieldsourceohio.com' };

const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });
async function sb(method, path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
const encHdr = x => /[^\x20-\x7E]/.test(x) ? '=?UTF-8?B?' + Buffer.from(x).toString('base64') + '?=' : x;

async function gmailSend(senderEmail, { to, replyTo, subject, text }) {
  if (!process.env.GOOGLE_CLIENT_ID) return false;
  const key = encodeURIComponent(String(senderEmail).toLowerCase());
  const [tok] = await sb('GET', `gmail_tokens?user_email=eq.${key}&select=refresh_token,google_email`) || [];
  if (!tok) return false;
  const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: tok.refresh_token, grant_type: 'refresh_token' }).toString() })).json().catch(() => ({}));
  if (!t.access_token) return false;
  const b64 = x => Buffer.from(x).toString('base64').replace(/(.{76})/g, '$1\r\n');
  const lines = [`From: ${tok.google_email}`, `To: ${to.join(', ')}`, ...(replyTo ? [`Reply-To: ${replyTo}`] : []), `Subject: ${encHdr(subject)}`, 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', b64(text)];
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw: Buffer.from(lines.join('\r\n')).toString('base64url') }) });
  if (!r.ok) throw new Error(`Gmail ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return true;
}
const fmt = d => d ? new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '';

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  if (!SB_KEY) return json(500, { error: 'Missing SUPABASE_SERVICE_KEY' });
  try {
    const token = ((event.headers.authorization || event.headers.Authorization || '').match(/^Bearer\s+(.+)$/) || [])[1];
    const u = token && await (await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } })).json().catch(() => null);
    if (!u || !/@fieldsourceohio\.com$/i.test(u.email || '')) return json(401, { error: 'Sign in to the tracker first' });
    const { item_id, kind } = JSON.parse(event.body || '{}');
    const newJob = kind === 'new_job';
    if (!item_id) return json(400, { error: 'item_id missing' });
    const [it] = await sb('GET', `pm_items?id=eq.${encodeURIComponent(item_id)}&select=*`) || [];
    if (!it) return json(404, { error: 'Task not found' });
    if (!it.urgent && !newJob) return json(400, { error: 'Task is not marked urgent' });
    const name = it.assigned_to || it.owner;
    const to = PEOPLE[name] || (/@/.test(name || '') ? name : '');
    if (!to) return json(400, { error: `no email on file for ${name || 'nobody assigned'}` });
    const [proj] = await sb('GET', `pm_projects?id=eq.${it.project_id}&select=name`) || [];
    const sender = u.email.toLowerCase(), fromName = Object.keys(PEOPLE).find(k => PEOPLE[k] === sender) || sender.split('@')[0];
    const text = (newJob ? `${fromName} sent you a newly accepted job to schedule:\n\n` : `${fromName} marked this task urgent for you:\n\n`) +
      `${it.title}\n` +
      (proj ? `Project: ${proj.name}\n` : '') +
      (it.due_date ? `${newJob ? 'Schedule it by' : 'Due'}: ${fmt(it.due_date)}\n` : '') +
      (it.description ? `\n${it.description}\n` : '') +
      `\nOpen the tracker: ${SITE} → Design → My Work.\nReply to this email to answer ${fromName}.\n`;
    const mail = { to: [to], replyTo: sender, subject: newJob ? `New job to schedule: ${String(it.title).replace(/^Schedule:\s*/i, "")}${proj ? ' (' + proj.name + ')' : ''}` : `🚨 Urgent: ${it.title}`, text };
    let sent = false;
    for (const s of [...new Set([sender, 'jake@fieldsourceohio.com'])]) {
      try { if (await gmailSend(s, mail)) { sent = true; break; } } catch (e) { console.error('urgent', e.message); }
    }
    if (!sent) return json(502, { error: 'no connected Gmail to send from (connect yours with the ✉ Connect Gmail button at the top of the tracker)' });
    if (!newJob) await sb('PATCH', `pm_items?id=eq.${it.id}`, { urgent_sent_at: new Date().toISOString() });
    return json(200, { sent: true, to });
  } catch (e) {
    console.error(e);
    return json(500, { error: e.message });
  }
};
