// TEMPORARY one-shot helper: adds the upload CORS rule that a browser PUT to Backblaze needs.
// The Backblaze web console can only generate download-only CORS rules, and b2_update_bucket
// needs a key with writeBuckets, so this runs once with the deployment's own key.
// Delete this file in the next commit once the rule is in place.

const B2_KEY_ID = process.env.B2_KEY_ID || '';
const B2_APP_KEY = process.env.B2_APP_KEY || '';
const B2_BUCKET_ID = process.env.B2_BUCKET_ID || '';
const AUTH = 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account';
const SITE = 'https://kero-ai-six.vercel.app';

const RULES = [
  {
    corsRuleName: 'downloadFromThisOneOrigin',
    allowedOrigins: [SITE],
    allowedOperations: ['b2_download_file_by_id', 'b2_download_file_by_name'],
    allowedHeaders: ['authorization', 'range'],
    exposeHeaders: [],
    maxAgeSeconds: 3600
  },
  {
    corsRuleName: 's3DownloadFromThisOneOrigin',
    allowedOrigins: [SITE],
    allowedOperations: ['s3_head', 's3_get'],
    allowedHeaders: ['authorization', 'range'],
    exposeHeaders: [],
    maxAgeSeconds: 3600
  },
  {
    corsRuleName: 'uploadFromThisOneOrigin',
    allowedOrigins: [SITE],
    allowedOperations: ['b2_upload_file', 'b2_upload_part'],
    allowedHeaders: ['authorization', 'content-type', 'x-bz-file-name', 'x-bz-content-sha1', 'x-bz-part-number'],
    exposeHeaders: [],
    maxAgeSeconds: 3600
  }
];

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'method' }); return; }
  if (!(B2_KEY_ID && B2_APP_KEY && B2_BUCKET_ID)) { res.status(200).json({ ok: false, error: 'no-env' }); return; }

  try {
    const az = await fetch(AUTH, {
      headers: { Authorization: 'Basic ' + Buffer.from(B2_KEY_ID + ':' + B2_APP_KEY, 'utf8').toString('base64') }
    });
    const A = await az.json().catch(() => null);
    if (!az.ok || !A) { res.status(502).json({ ok: false, error: 'authorize', status: az.status, body: A }); return; }
    const S = (A.apiInfo && A.apiInfo.storageApi) || A;
    if (!S.apiUrl) { res.status(502).json({ ok: false, error: 'authorize-shape', shape: Object.keys(A) }); return; }

    const upd = await fetch(String(S.apiUrl).replace(/\/+$/, '') + '/b2api/v3/b2_update_bucket', {
      method: 'POST',
      headers: { Authorization: A.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: A.accountId, bucketId: B2_BUCKET_ID, corsRules: RULES })
    });
    const out = await upd.json().catch(() => null);
    res.status(upd.ok ? 200 : 502).json({
      ok: upd.ok,
      status: upd.status,
      error: out && (out.code || out.message || out.status),
      corsRules: out && out.corsRules
    });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'network', detail: String((e && e.message) || e) });
  }
};

module.exports.config = { maxDuration: 30 };
