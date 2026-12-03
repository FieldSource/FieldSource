// netlify/functions/client-portal.js
// Client-facing project pages (fieldsourcetracker.netlify.app/portal/<name>).
// Clients never get a tracker account. They sign in here with the username and password staff set in the tracker;
// this checks it against client_portal_logins (server-only table) and returns a signed session that unlocks ONLY that
// project's published renderings, documents and updates (and its phase timeline, if turned on).
// Files stay private in Supabase storage; clients get short-lived links.
//
// Client actions:  brand {slug}  ·  login {slug, username, password}  ·  content {token}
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

// Phases of the linked design project: title, dates and how much is done (only titles, dates and %; nothing internal)
async function timeline(projectId) {
  const items = await sb('GET', `pm_items?project_id=eq.${projectId}&select=id,parent_id,type,title,status,start_date,due_date,sort&order=sort.asc`) || [];
  const kids = {}; items.forEach(i => (kids[i.parent_id || 'root'] = kids[i.parent_id || 'root'] || []).push(i));
  const leaves = id => { const k = kids[id] || []; return k.length ? k.flatMap(c => (kids[c.id] || []).length ? leaves(c.id) : [c]) : []; };
  return (kids.root || []).filter(i => i.type === 'phase').map(ph => {
    const l = leaves(ph.id), done = l.filter(x => x.status === 'done').length;
    const dates = [ph.start_date, ph.due_date, ...l.flatMap(x => [x.start_date, x.due_date])].filter(Boolean).sort();
    const pct = l.length ? Math.round(done / l.length * 100) : (ph.status === 'done' ? 100 : 0);
    return { title: ph.title, start: ph.start_date || dates[0] || null, end: ph.due_date || dates[dates.length - 1] || null, pct,
      status: pct === 100 ? 'Complete' : (pct > 0 || l.some(x => x.status === 'in_progress') || ph.status === 'in_progress') ? 'In progress' : 'Upcoming' };
  });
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
      const items = await sb('GET', `client_portal_items?portal_id=eq.${p.id}&published=is.true&select=id,kind,title,body,item_date,file_path,file_name,mime,size_bytes,sort,created_at&order=sort.asc,created_at.asc`) || [];
      const urls = await signUrls([p.logo_path, ...items.map(i => i.file_path)], 3600);
      const pick = k => items.filter(i => i.kind === k);
      return json(200, {
        preview: !!t.pv,
        portal: { org_name: p.org_name || (proj && proj.client) || '', title: p.title || (proj && proj.name) || 'Project', welcome: p.welcome || '', colors: p.colors,
          logo_url: urls[p.logo_path] || null, contact: { name: p.contact_name, email: p.contact_email, phone: p.contact_phone } },
        renderings: pick('rendering').map(i => ({ id: i.id, title: i.title, caption: i.body, url: urls[i.file_path] || null })),
        documents: pick('document').map(i => ({ id: i.id, title: i.title || i.file_name, caption: i.body, file_name: i.file_name, size: i.size_bytes, mime: i.mime, date: i.item_date || (i.created_at || '').slice(0, 10), url: urls[i.file_path] || null })),
        updates: pick('update').map(i => ({ id: i.id, title: i.title, body: i.body, date: i.item_date || (i.created_at || '').slice(0, 10) })).sort((a, c) => String(c.date).localeCompare(String(a.date))),
        timeline: p.show_timeline ? await timeline(p.project_id) : [],
      });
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
exports._test = { hashPassword, checkPassword, makeToken, readToken, timeline };
