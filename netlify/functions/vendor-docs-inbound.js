// netlify/functions/vendor-docs-inbound.js
// Vendors reply to document requests at billing@fieldsourceohio.com. A small Google Apps Script ("Tracker vendor documents",
// running in the Google account of someone who gets billing@ email) checks every 10 minutes and posts each new email with
// attachments here as JSON.
// We keep only attachments that look like W-9s, COIs or BWC certificates from a vendor we know (or that answer a
// request by its "Ref V-xxxxxx"), save them, and hand them to vendor-docs-read-background so Claude can read them.
// Everything else on billing@ (invoices, statements, newsletters) is ignored and nothing from it is stored.
// Nothing is filed on a vendor until someone checks it in Vendors → "Documents received by email".
const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const SITE = process.env.URL || 'https://fieldsourcetracker.netlify.app';
const GROUP = 'billing@fieldsourceohio.com';
const FREE_MAIL = /@(gmail|yahoo|outlook|hotmail|aol|icloud|me|live|msn|comcast|att|sbcglobal|bellsouth|verizon|charter|frontier|protonmail)\./i;
const DOC_HINT = /\bw-?9\b|\bcoi\b|certificate|insurance|acord|\bbwc\b|workers'? ?comp|compensation|liability/i;
const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
async function sb(method, path, body, prefer) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: prefer || 'return=representation' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
const emails = s => String(s || '').toLowerCase().match(/[^\s<>,;"']+@[^\s<>,;"']+\.[a-z]{2,}/g) || [];
const domainOf = e => (String(e).split('@')[1] || '').toLowerCase();

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  if (!SB_KEY) return json(500, { error: 'Missing SUPABASE_SERVICE_KEY' });
  const token = (event.queryStringParameters || {}).token || '';
  const set = await sb('GET', `tracker_settings?key=eq.inbound_email_token&select=value`).catch(() => []);
  if (!token || !set || !set[0] || set[0].value !== token) return json(403, { error: 'Bad token' });
  let m; try { m = JSON.parse(event.body || '{}'); } catch (e) { return json(400, { error: 'Bad JSON' }); }

  // Google Groups may rewrite From to the group ("Vendor via billing"); the real sender is then in Reply-To or X-Original-Sender
  const hdr = n => ((m.Headers || []).find(h => String(h.Name).toLowerCase() === n) || {}).Value || '';
  let from = ((m.FromFull && m.FromFull.Email) || m.From || '').toLowerCase();
  if (!from || from === GROUP) from = emails(hdr('x-original-sender'))[0] || emails(m.ReplyTo || hdr('reply-to'))[0] || from;
  const fromName = (m.FromFull && m.FromFull.Name) || m.FromName || '';
  const subject = String(m.Subject || '').slice(0, 300);
  const messageId = String(m.MessageID || hdr('message-id') || `${from}-${m.Date || Date.now()}`);

  const files = (m.Attachments || []).filter(a => /pdf|jpe?g|png/i.test(a.ContentType || a.Name || '') && Number(a.ContentLength || 0) > 15000);   // skip signature logos
  if (!files.length) return json(200, { ignored: 'no documents attached' });

  // Which vendor? 1) the Ref on our request  2) the sender's address  3) the sender's company domain
  const vendors = await sb('GET', 'vendors?archived=not.is.true&select=id,name,contact_email,billing_email');
  let vendor = null, how = 'none';
  const ref = (subject.match(/Ref\s*V-([0-9a-f]{6})/i) || [])[1];
  if (ref) { vendor = vendors.find(v => v.id.toLowerCase().startsWith(ref.toLowerCase())) || null; if (vendor) how = 'ref'; }
  if (!vendor) { vendor = vendors.find(v => emails(`${v.contact_email} ${v.billing_email}`).includes(from)) || null; if (vendor) how = 'sender'; }
  if (!vendor && from && !FREE_MAIL.test(from)) {
    const hits = vendors.filter(v => emails(`${v.contact_email} ${v.billing_email}`).some(e => domainOf(e) === domainOf(from)));
    if (hits.length === 1) { vendor = hits[0]; how = 'domain'; }
  }
  // Not answering a request and nothing says W-9 / COI / BWC: it's ordinary billing mail, leave it alone
  const hinted = DOC_HINT.test(subject) || files.some(a => DOC_HINT.test(a.Name || ''));
  if (how !== 'ref' && !hinted) return json(200, { ignored: 'not a document reply' });

  const saved = [];
  for (const a of files) {
    const name = String(a.Name || 'document').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    const path = `vendors/inbox/${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${name}`;
    const up = await fetch(`${SUPABASE_URL}/storage/v1/object/project-files/${path.split('/').map(encodeURIComponent).join('/')}`, { method: 'POST',
      headers: { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY, 'Content-Type': a.ContentType || 'application/octet-stream', 'x-upsert': 'true' }, body: Buffer.from(a.Content || '', 'base64') });
    if (!up.ok) { console.error('upload', up.status, await up.text()); continue; }
    try {
      const row = await sb('POST', 'vendor_doc_inbox?on_conflict=message_id,file_name', { message_id: messageId, from_email: from, from_name: fromName, subject, ref: ref || null,
        vendor_id: vendor ? vendor.id : null, match_how: how, file_name: name, file_path: path }, 'resolution=ignore-duplicates,return=representation');
      if (row && row[0]) saved.push(row[0].id);
    } catch (e) { console.error('inbox row', e.message); }
  }
  // Claude reads them in the background (can take longer than this request is allowed to run)
  if (saved.length) await fetch(`${SITE}/.netlify/functions/vendor-docs-read-background`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, ids: saved }) }).catch(e => console.error('reader', e.message));
  return json(200, { saved: saved.length, vendor: vendor ? vendor.name : null, matched_by: how });
};
