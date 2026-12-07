// netlify/functions/qb-customers.js
// GET: active QuickBooks customers for the quote builder's client dropdown (name, email, billing address).
//      Cached for an hour in app_settings. Logged-in tracker users only. Add ?refresh=1 to bypass the cache.
// POST { customer: { name, email, phone, street, city, state, zip } }: adds a new customer to QuickBooks
//      (Field Source staff only). Refuses if a customer with that exact name already exists.

const SUPABASE_URL = 'https://pldlvtlbgxizbppaliag.supabase.co';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const QB_API = 'https://quickbooks.api.intuit.com';
const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };

async function requireUser(event) {
  const token = ((event.headers || {}).authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u && u.id ? u : null;
}
async function getSetting(key) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?key=eq.${key}&select=value`, { headers: sbH });
  const rows = await r.json().catch(() => []);
  return rows && rows[0] ? rows[0].value : null;
}
async function setSetting(key, value) {
  await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, {
    method: 'POST',
    headers: { ...sbH, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }),
  });
}
async function qbAccess() {
  const refresh = await getSetting('QB_REFRESH_TOKEN');
  if (!refresh) throw new Error('QuickBooks is not connected.');
  // Reuse the saved QuickBooks access token (good for an hour) instead of refreshing on every run
  try { const _c = JSON.parse((await getSetting('QB_ACCESS_TOKEN')) || 'null'); if (_c && _c.t && _c.exp > Date.now() + 5 * 60 * 1000) return _c.t; } catch (e) {}
  const creds = Buffer.from(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`).toString('base64');
  const r = await fetch('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
    method: 'POST',
    headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }).toString(),
  });
  const t = await r.json().catch(() => ({}));
  if (!t.access_token) throw new Error('QuickBooks refused the saved token. A QuickBooks admin needs to reconnect.');
  if (t.refresh_token && t.refresh_token !== refresh) await setSetting('QB_REFRESH_TOKEN', t.refresh_token);
  await setSetting('QB_ACCESS_TOKEN', JSON.stringify({ t: t.access_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 })).catch(() => {});
  return t.access_token;
}

const shape = c => { const a = c.BillAddr || {}; return {
  id: String(c.Id), name: c.DisplayName,
  email: (c.PrimaryEmailAddr && c.PrimaryEmailAddr.Address) || '',
  street: [a.Line1, a.Line2].filter(Boolean).join(', '),
  city_line: a.City ? `${a.City}, ${a.CountrySubDivisionCode || ''} ${a.PostalCode || ''}`.trim() : '',
}; };

async function createCustomer(event, user) {
  if (!/@fieldsourceohio\.com$/i.test(user.email || '')) return json(403, { error: 'Only Field Source staff can add QuickBooks customers.' });
  const c = (JSON.parse(event.body || '{}').customer) || {};
  const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
  const name = clean(c.name).replace(/\s*:\s*/g, ' - ').slice(0, 100);   // QuickBooks names: no colons, 100 characters max
  if (!name) return json(400, { error: 'Add the customer name.' });
  const email = clean(c.email);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(400, { error: 'That email address doesn’t look right.' });
  const realm = (await getSetting('QB_REALM_ID')) || process.env.QB_REALM_ID;
  const token = await qbAccess();
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
  // Same name already there (active or not)? Don't make a duplicate.
  const q = encodeURIComponent(`SELECT * FROM Customer WHERE DisplayName = '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
  const ex = await (await fetch(`${QB_API}/v3/company/${realm}/query?query=${q}&minorversion=73`, { headers: H })).json().catch(() => ({}));
  const found = (ex.QueryResponse && ex.QueryResponse.Customer) || [];
  if (found.length) return json(409, { error: found[0].Active === false ? `"${found[0].DisplayName}" is already in QuickBooks but marked inactive. Make it active in QuickBooks instead of adding it again.` : `"${found[0].DisplayName}" is already in QuickBooks.`, existing: shape(found[0]) });
  const body = { DisplayName: name, CompanyName: name };
  if (email) body.PrimaryEmailAddr = { Address: email };
  if (clean(c.phone)) body.PrimaryPhone = { FreeFormNumber: clean(c.phone) };
  if (clean(c.street) || clean(c.city)) body.BillAddr = { Line1: clean(c.street) || undefined, City: clean(c.city) || undefined, CountrySubDivisionCode: clean(c.state).toUpperCase() || undefined, PostalCode: clean(c.zip) || undefined, Country: 'USA' };
  if (clean(c.notes)) body.Notes = clean(c.notes).slice(0, 2000);
  const r = await fetch(`${QB_API}/v3/company/${realm}/customer?minorversion=73`, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.Fault) {
    const e = (d.Fault && d.Fault.Error && d.Fault.Error[0]) || {};
    return json(r.status >= 400 && r.status < 500 ? 400 : 502, { error: `QuickBooks said no: ${e.Detail || e.Message || r.status}` });
  }
  const made = shape(d.Customer);
  // Put it straight into the cached list so it shows in the quote builder right away
  try { const cached = JSON.parse((await getSetting('QB_CUSTOMERS_CACHE')) || 'null');
    if (cached && cached.customers) { cached.customers.push(made); cached.customers.sort((a, b) => a.name.localeCompare(b.name)); await setSetting('QB_CUSTOMERS_CACHE', JSON.stringify(cached)); } } catch (e) {}
  console.log('qb customer added', made.id, made.name, 'by', user.email);
  return json(200, { customer: made });
}

exports.handler = async function (event) {
  if (!SB_KEY) return json(500, { error: 'Missing SUPABASE_SERVICE_KEY in Netlify' });
  try {
    const user = await requireUser(event);
    if (!user) return json(401, { error: 'Please log in to the tracker again.' });
    if (event.httpMethod === 'POST') return await createCustomer(event, user);
    const refresh = (event.queryStringParameters || {}).refresh === '1';
    if (!refresh) {
      const cached = await getSetting('QB_CUSTOMERS_CACHE');
      if (cached) { try { const c = JSON.parse(cached); if (Date.now() - c.at < 60 * 60 * 1000) return json(200, { customers: c.customers }); } catch (e) {} }
    }
    const realm = (await getSetting('QB_REALM_ID')) || process.env.QB_REALM_ID;
    const token = await qbAccess();
    const customers = [];
    for (let start = 1; start < 5000; start += 1000) {
      const q = encodeURIComponent(`SELECT * FROM Customer WHERE Active = true ORDERBY DisplayName STARTPOSITION ${start} MAXRESULTS 1000`);
      const r = await fetch(`${QB_API}/v3/company/${realm}/query?query=${q}&minorversion=73`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      const d = await r.json().catch(() => ({}));
      if (d.Fault) throw new Error('QuickBooks customer lookup failed');
      const page = (d.QueryResponse && d.QueryResponse.Customer) || [];
      page.forEach(c => customers.push(shape(c)));
      if (page.length < 1000) break;
    }
    await setSetting('QB_CUSTOMERS_CACHE', JSON.stringify({ at: Date.now(), customers }));
    return json(200, { customers });
  } catch (e) {
    return json(500, { error: e.message });
  }
};
