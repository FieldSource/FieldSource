// netlify/functions/vendor-docs-read-background.js
// Started by vendor-docs-inbound for each document a vendor emailed in. Claude reads it (type, dates, additional insured;
// never a W-9's tax ID). If it isn't a W-9, COI or BWC certificate and wasn't a reply to one of our requests, it is
// dismissed and the file deleted. If the sender wasn't matched to a vendor, the insured name on the document is tried.
const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const MODEL = process.env.QUOTE_MODEL || 'claude-sonnet-4-6';
async function sb(method, path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`Supabase ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
// same reading instructions as vendor-ai.js (read_doc)
const READ_DOC = `This is a vendor document sent to Field Source LLC (an Ohio company). Identify it and read it. Return ONLY JSON:
{"doc_type":"coi|bwc|w9|other","insured_name":"","effective_date":"YYYY-MM-DD","expires_on":"YYYY-MM-DD",
"policies":[{"type":"General liability|Auto|Umbrella|Workers comp|Other","policy_no":"","expires":"YYYY-MM-DD","each_occurrence":0}],
"additional_insured_field_source":null,"certificate_holder":"","w9_entity_type":"","w9_signed_date":"YYYY-MM-DD","notes":""}
Rules: copy dates exactly; never guess. For a COI, expires_on is the EARLIEST expiration among its policies, and additional_insured_field_source is true only if Field Source is named as additional insured (or the ADDL INSD box is marked and Field Source is the certificate holder), else false, or null if unclear.
For an Ohio BWC certificate, use its coverage period. For a W-9: give the federal tax classification checked (Individual/sole proprietor, C corporation, S corporation, Partnership, Trust/estate, LLC with its tax letter) and the signature date; NEVER return the SSN or EIN; expires_on is "".
An invoice, statement, quote or anything else is doc_type "other". List anything unclear in notes.`;
async function claude(content) {
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01',
      ...(process.env.ANTHROPIC_WORKSPACE_ID ? { 'anthropic-workspace-id': process.env.ANTHROPIC_WORKSPACE_ID } : {}) },
    body: JSON.stringify({ model: MODEL, max_tokens: 900, messages: [{ role: 'user', content }] }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude error ${r.status}: ${(d.error && d.error.message) || ''}`);
  const text = ((d.content || []).find(x => x.type === 'text') || {}).text || '';
  const m = text.replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error('Claude did not return a readable answer.');
  return JSON.parse(m[0]);
}
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\b(llc|inc|co|corp|corporation|company|ltd|the|and)\b/g, ' ').replace(/\s+/g, ' ').trim();
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

exports.handler = async function (event) {
  let b; try { b = JSON.parse(event.body || '{}'); } catch (e) { return; }
  const set = await sb('GET', 'tracker_settings?key=eq.inbound_email_token&select=value').catch(() => []);
  if (!b.token || !set || !set[0] || set[0].value !== b.token) return;
  const ids = (b.ids || []).filter(x => /^[0-9a-f-]{36}$/i.test(x)); if (!ids.length) return;
  const rows = await sb('GET', `vendor_doc_inbox?id=in.(${ids.join(',')})&select=*`);
  const vendors = await sb('GET', 'vendors?archived=not.is.true&select=id,name');
  for (const row of rows || []) {
    try {
      const f = await fetch(`${SUPABASE_URL}/storage/v1/object/project-files/${row.file_path.split('/').map(encodeURIComponent).join('/')}`, { headers: { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY } });
      if (!f.ok) throw new Error(`file ${f.status}`);
      const buf = Buffer.from(await f.arrayBuffer());
      const n = row.file_name.toLowerCase(), media = n.endsWith('.pdf') ? 'application/pdf' : n.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const block = media === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: media, data: buf.toString('base64') } } : { type: 'image', source: { type: 'base64', media_type: media, data: buf.toString('base64') } };
      const doc = await claude([block, { type: 'text', text: READ_DOC }]);
      delete doc.tin; delete doc.ein; delete doc.ssn;
      const kind = ['coi', 'bwc', 'w9'].includes(doc.doc_type) ? doc.doc_type : 'other';
      if (kind === 'other' && row.match_how !== 'ref') {   // an invoice or something else: don't keep it
        await fetch(`${SUPABASE_URL}/storage/v1/object/project-files/${row.file_path.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', headers: { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY } }).catch(() => {});
        await sb('DELETE', `vendor_doc_inbox?id=eq.${row.id}`);
        continue;
      }
      const upd = { kind, doc, effective_date: isDate(doc.effective_date) ? doc.effective_date : null, expires_on: isDate(doc.expires_on) ? doc.expires_on : null };
      if (!row.vendor_id && doc.insured_name) {
        const ins = norm(doc.insured_name);
        const hits = vendors.filter(v => { const vn = norm(v.name); return vn.length > 3 && (ins.includes(vn) || vn.includes(ins)); });
        if (hits.length === 1) { upd.vendor_id = hits[0].id; upd.match_how = 'name'; }
      }
      await sb('PATCH', `vendor_doc_inbox?id=eq.${row.id}`, upd);
    } catch (e) {
      console.error('read', row.id, e.message);
      await sb('PATCH', `vendor_doc_inbox?id=eq.${row.id}`, { doc: { notes: `Claude couldn't read it (${e.message}). Check it by hand.` } }).catch(() => {});
    }
  }
};
