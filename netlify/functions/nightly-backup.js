// netlify/functions/nightly-backup.js
// Runs every night at 07:00 UTC (see netlify.toml). Scheduled functions are cut off after a few seconds,
// so this only starts the real backup (nightly-backup-background, which may run up to 15 minutes) and returns.
const crypto = require('crypto');

exports.handler = async function () {
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!key) return { statusCode: 500, body: 'Missing SUPABASE_SERVICE_KEY' };
  const day = new Date().toISOString().slice(0, 10);
  const sig = crypto.createHmac('sha256', key).update('backup:' + day).digest('hex');
  const site = process.env.URL || 'https://fieldsourcetracker.netlify.app';
  const r = await fetch(`${site}/.netlify/functions/nightly-backup-background`, { method: 'POST', headers: { 'x-backup-sig': sig, 'Content-Type': 'application/json' }, body: JSON.stringify({ day }) });
  console.log('backup started:', r.status);
  return { statusCode: 200, body: 'Backup started (' + r.status + ')' };
};
