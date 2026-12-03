// netlify/functions/client-portal.js
// Client-facing project pages (fieldsourcetracker.netlify.app/portal/<name>).
// Clients never get a tracker account. They sign in here with the username and password staff set in the tracker;
// this checks it against client_portal_logins (server-only table) and returns a signed session that unlocks ONLY that
// project's published renderings, documents, updates and progress steps (staff pick each one; nothing is pulled from the
// internal schedule). Files stay private in Supabase storage; clients get short-lived links.
// Clients can send messages; they're saved in client_portal_messages and emailed to the page's contact and the project manager.
//
// Client actions:  brand {slug}  ·  login {slug, username, password}  ·  content {token}  ·  send_message {token, name, email, body}
// Staff actions (signed into the tracker): set_login {portal_id, username, password}  ·  preview {portal_id}
const crypto = require('crypto');
const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const BUCKET = 'project-files';
const SESSION_DAYS = 14, PREVIEW_HOURS = 2, MAX_TRIES = 8, LOCK_MIN = 15;

const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });
async function sb(method, path, body, prefer) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: prefer || 'return=representation' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
let secretCache = null;
async function secret() {
  if (secretCache) return secretCache;
  const r = await sb('GET', 'server_secrets?key=eq.portal_session_secret&select=value');
  if (!r || !r[0]) throw new Error('Portal secret missing');
  return (secretCache = r[0].value);
}
const b64u = b => Buffer.from(b).toString('base64url');
async function makeToken(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(crypto.createHmac('sha256', await secret()).update(body).digest())}`;
}
async function readToken(tok) {
  const [body, sig] = String(tok || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', await secret()).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString());
  return p.exp > Date.now() ? p : null;
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored || '').split('$'); if (!salt || !hash) return false;
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64), want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
async function signUrls(paths, seconds) {
  const list = [...new Set(paths.filter(Boolean))]; if (!list.length) return {};
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}`, { method: 'POST', headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: seconds, paths: list }) });
  const d = await r.json().catch(() => []);
  const out = {}; (Array.isArray(d) ? d : []).forEach(x => { if (x.signedURL) out[x.path] = `${SUPABASE_URL}/storage/v1${x.signedURL}`; });
  return out;
}
async function staffUser(event) {
  const token = ((event.headers.authorization || event.headers.Authorization || '').match(/^Bearer\s+(.+)$/) || [])[1];
  if (!token) return null;
  const u = await (await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } })).json().catch(() => null);
  return u && /@fieldsourceohio\.com$/i.test(u.email || '') ? u : null;
}
const portalBySlug = async slug => (await sb('GET', `client_portals?slug=eq.${encodeURIComponent(String(slug || '').toLowerCase())}&select=*`) || [])[0] || null;

// Project managers (pm_projects.manager holds the name); same list as PM_OWNERS in the tracker
const PM_EMAILS = { Ryan: 'ryan@fieldsourceohio.com', Brian: 'brian@fieldsourceohio.com', Wes: 'wes@fieldsourceohio.com', Jake: 'jake@fieldsourceohio.com' };
const MAX_MSG_PER_HOUR = 15;

// Email staff about a new client message, sent through a connected Gmail (the contact's, the manager's or Jake's) to themselves.
async function notifyStaff(p, proj, msg) {
  const to = [...new Set([p.contact_email, proj && PM_EMAILS[proj.manager]].filter(Boolean).map(e => e.toLowerCase()))];
  if (!to.length) to.push('jake@fieldsourceohio.com');
  if (!process.env.GOOGLE_CLIENT_ID) return;
  for (const sender of [...to, 'jake@fieldsourceohio.com']) {
    try {
      const [tok] = await sb('GET', `gmail_tokens?user_email=eq.${encodeURIComponent(sender)}&broken_at=is.null&select=refresh_token,google_email`) || [];
      if (!tok) continue;
      const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: tok.refresh_token, grant_type: 'refresh_token' }).toString() })).json().catch(() => ({}));
      if (!t.access_token) continue;
      const enc = x => /[^\x20-\x7E]/.test(x) ? '=?UTF-8?B?' + Buffer.from(x).toString('base64') + '?=' : x;
      const who = msg.author_name || 'Someone', org = p.org_name || (proj && proj.client) || 'a client';
      const body = `${who}${msg.author_email ? ` (${msg.author_email})` : ''} sent a message on the ${org} client page (${p.title || (proj && proj.name) || ''}):\n\n${msg.body}\n\n` +
        `Reply in the tracker: Design → ${proj ? proj.name : 'the project'} → 🌐 Client page → Messages. Your reply shows on their page.\n` +
        (msg.author_email ? `Or email them back at ${msg.author_email}.\n` : '');
      const raw = Buffer.from([`From: ${tok.google_email}`, `To: ${to.join(', ')}`, ...(msg.author_email ? [`Reply-To: ${msg.author_email}`] : []), `Subject: ${enc(`Client message: ${org} — ${who}`)}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64')].join('\r\n')).toString('base64url');
      const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }) });
      if (r.ok) return;
    } catch (e) { console.error('notify', e.message); }
  }
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  if (!SB_KEY) return json(500, { error: 'Missing SUPABASE_SERVICE_KEY' });
  let b; try { b = JSON.parse(event.body || '{}'); } catch (e) { return json(400, { error: 'Bad request' }); }
  try {
    // ---------- what the sign-in screen shows (logo, name, colors) ----------
    if (b.action === 'brand') {
      const p = await portalBySlug(b.slug);
      const pv = b.token ? await readToken(b.token) : null;
      if (!p || (!p.enabled && !(pv && pv.p === p.id && pv.pv))) return json(404, { error: 'This page isn’t available.' });
      const urls = await signUrls([p.logo_path], 3600);
      return json(200, { org_name: p.org_name, title: p.title, colors: p.colors, logo_url: urls[p.logo_path] || null });
    }

    // ---------- client sign-in ----------
    if (b.action === 'login') {
      const p = await portalBySlug(b.slug);
      const fail = msg => json(401, { error: msg || 'That username and password don’t match.' });
      if (!p || !p.enabled || !p.username) return fail();
      const [lg] = await sb('GET', `client_portal_logins?portal_id=eq.${p.id}&select=*`) || [];
      if (!lg) return fail();
      if (lg.locked_until && new Date(lg.locked_until) > new Date()) return fail(`Too many tries. Please wait ${LOCK_MIN} minutes and try again.`);
      const ok = String(b.username || '').trim().toLowerCase() === String(p.username).toLowerCase() && checkPassword(String(b.password || ''), lg.password_hash);
      if (!ok) {
        const n = (lg.failed_count || 0) + 1;
        await sb('PATCH', `client_portal_logins?portal_id=eq.${p.id}`, n >= MAX_TRIES ? { failed_count: 0, locked_until: new Date(Date.now() + LOCK_MIN * 60000).toISOString() } : { failed_count: n }, 'return=minimal');
        return fail();
      }
      await sb('PATCH', `client_portal_logins?portal_id=eq.${p.id}`, { failed_count: 0, locked_until: null }, 'return=minimal');
      await sb('PATCH', `client_portals?id=eq.${p.id}`, { last_login_at: new Date().toISOString() }, 'return=minimal');
      return json(200, { token: await makeToken({ p: p.id, v: lg.session_version, exp: Date.now() + SESSION_DAYS * 864e5 }) });
    }

    // ---------- the page itself: published content only ----------
    if (b.action === 'content') {
      const t = await readToken(b.token);
      if (!t) return json(401, { error: 'Please sign in again.' });
      const [p] = await sb('GET', `client_portals?id=eq.${t.p}&select=*`) || [];
      if (!p || (!p.enabled && !t.pv)) return json(401, { error: 'This page isn’t available right now.' });
      if (!t.pv) {   // changing the password signs everyone out
        const [lg] = await sb('GET', `client_portal_logins?portal_id=eq.${p.id}&select=session_version`) || [];
        if (!lg || lg.session_version !== t.v) return json(401, { error: 'Please sign in again.' });
      }
      const [proj] = await sb('GET', `pm_projects?id=eq.${p.project_id}&select=name,client`) || [];
      const items = await sb('GET', `client_portal_items?portal_id=eq.${p.id}&published=is.true&select=id,kind,title,body,status,item_date,file_path,file_name,mime,size_bytes,sort,created_at&order=sort.asc,created_at.asc`) || [];
      const msgs = await sb('GET', `client_portal_messages?portal_id=eq.${p.id}&select=id,from_client,author_name,body,created_at&order=created_at.desc&limit=100`) || [];
      const urls = await signUrls([p.logo_path, ...items.map(i => i.file_path)], 3600);
      const pick = k => items.filter(i => i.kind === k);
      return json(200, {
        preview: !!t.pv,
        portal: { org_name: p.org_name || (proj && proj.client) || '', title: p.title || (proj && proj.name) || 'Project', welcome: p.welcome || '', colors: p.colors,
          logo_url: urls[p.logo_path] || null, contact: { name: p.contact_name, email: p.contact_email, phone: p.contact_phone } },
        renderings: pick('rendering').map(i => ({ id: i.id, title: i.title, caption: i.body, url: urls[i.file_path] || null })),
        documents: pick('document').map(i => ({ id: i.id, title: i.title || i.file_name, caption: i.body, file_name: i.file_name, size: i.size_bytes, mime: i.mime, date: i.item_date || (i.created_at || '').slice(0, 10), url: urls[i.file_path] || null })),
        updates: pick('update').map(i => ({ id: i.id, title: i.title, body: i.body, date: i.item_date || (i.created_at || '').slice(0, 10) })).sort((a, c) => String(c.date).localeCompare(String(a.date))),
        progress: pick('milestone').map(i => ({ title: i.title, when: i.body || '', status: i.status || 'upcoming' })),
        messages: msgs.reverse().map(m => ({ from_client: m.from_client, name: m.author_name || (m.from_client ? '' : 'Field Source'), body: m.body, at: m.created_at })),
      });
    }

    // ---------- a message from the client ----------
    if (b.action === 'send_message') {
      const t = await readToken(b.token);
      if (!t) return json(401, { error: 'Please sign in again.' });
      if (t.pv) return json(400, { error: 'This is a preview, so messages aren’t sent. Clients can send them from their own sign-in.' });
      const [p] = await sb('GET', `client_portals?id=eq.${t.p}&select=*`) || [];
      const [lg] = p ? await sb('GET', `client_portal_logins?portal_id=eq.${p.id}&select=session_version`) || [] : [];
      if (!p || !p.enabled || !lg || lg.session_version !== t.v) return json(401, { error: 'Please sign in again.' });
      const body = String(b.body || '').trim().slice(0, 5000), name = String(b.name || '').trim().slice(0, 80), email = String(b.email || '').trim().slice(0, 120);
      if (!body) return json(400, { error: 'Type a message first.' });
      if (!name) return json(400, { error: 'Please add your name so we know who it’s from.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(400, { error: 'That email address doesn’t look right.' });
      const recent = await sb('GET', `client_portal_messages?portal_id=eq.${p.id}&from_client=is.true&created_at=gte.${new Date(Date.now() - 3600e3).toISOString()}&select=id`) || [];
      if (recent.length >= MAX_MSG_PER_HOUR) return json(429, { error: 'Lots of messages in the last hour. Please try again a little later, or call us.' });
      const msg = { portal_id: p.id, from_client: true, author_name: name, author_email: email || null, body };
      const [saved] = await sb('POST', 'client_portal_messages', msg) || [];
      const [proj] = await sb('GET', `pm_projects?id=eq.${p.project_id}&select=name,client,manager`) || [];
      await notifyStaff(p, proj, msg);
      return json(200, { ok: true, message: { from_client: true, name, body, at: saved ? saved.created_at : new Date().toISOString() } });
    }

    // ---------- staff (signed into the tracker) ----------
    if (b.action === 'set_login' || b.action === 'preview') {
      const u = await staffUser(event); if (!u) return json(401, { error: 'Sign in to the tracker first.' });
      const [p] = await sb('GET', `client_portals?id=eq.${encodeURIComponent(b.portal_id || '')}&select=id`) || [];
      if (!p) return json(404, { error: 'Client page not found.' });
      if (b.action === 'preview')
        return json(200, { token: await makeToken({ p: p.id, pv: 1, by: u.email, exp: Date.now() + PREVIEW_HOURS * 3600e3 }) });
      const username = String(b.username || '').trim(), pw = String(b.password || '');
      if (!/^[A-Za-z0-9._@-]{3,40}$/.test(username)) return json(400, { error: 'Username: 3–40 letters, numbers, dots, dashes or @.' });
      if (pw.length < 8) return json(400, { error: 'Use a password of at least 8 characters.' });
      const [lg] = await sb('GET', `client_portal_logins?portal_id=eq.${p.id}&select=session_version`) || [];
      await sb('POST', 'client_portal_logins?on_conflict=portal_id', { portal_id: p.id, password_hash: hashPassword(pw), session_version: (lg ? lg.session_version : 0) + 1, failed_count: 0, locked_until: null, updated_at: new Date().toISOString() }, 'resolution=merge-duplicates,return=minimal');
      await sb('PATCH', `client_portals?id=eq.${p.id}`, { username, updated_at: new Date().toISOString() }, 'return=minimal');
      return json(200, { ok: true, username });
    }
    return json(400, { error: 'Unknown action' });
  } catch (e) { console.error(e); return json(500, { error: 'Something went wrong. Please try again.' }); }
};
exports._test = { hashPassword, checkPassword, makeToken, readToken };
