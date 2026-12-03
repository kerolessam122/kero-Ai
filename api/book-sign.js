// Kero AI: gives the admin panel a short-lived Backblaze B2 upload URL, so a big book
// goes from the phone straight to storage and never passes through this function
// (Vercel caps a function body at 4.5MB, a textbook is 100-300MB).
//
// Keys live only in Vercel environment variables. Nothing here reaches the browser
// except one upload URL and its token, and only after the caller is proven to be an admin.
//   B2_KEY_ID        application key id      (Backblaze -> Application Keys)
//   B2_APP_KEY       application key         (shown once when the key is created)
//   B2_BUCKET_ID     the bucket's id         (Backblaze -> Buckets -> bucket id)
//   B2_BUCKET_NAME   optional, for the public link
//   B2_PUBLIC_BASE   optional, e.g. https://books.keroai.com (a bucket's friendly URL)
//   SUPABASE_URL / SUPABASE_KEY   optional, default to the site's public project values

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://avurkgprptfpyxmyvrif.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_rK4v7yQAXdXFF70i0oarUw_BpdJHVR-';
const B2_KEY_ID = process.env.B2_KEY_ID || '';
const B2_APP_KEY = process.env.B2_APP_KEY || '';
const B2_BUCKET_ID = process.env.B2_BUCKET_ID || '';
const B2_BUCKET_NAME = process.env.B2_BUCKET_NAME || '';
const B2_PUBLIC_BASE = String(process.env.B2_PUBLIC_BASE || '').replace(/\/+$/, '');
const B2_AUTH = 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account';

function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function encPath(p) { return String(p).split('/').map(encodeURIComponent).join('/'); }
function safeName(raw) {
  let n = String(raw || 'book.pdf').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim();
  if (n.length > 120) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 ? n.slice(dot) : '';
    n = n.slice(0, 120 - ext.length) + ext;
  }
  return n || 'book.pdf';
}

// the caller must be a real signed-in admin (or a books-only admin), proven against Supabase
async function callerIsAdmin(token) {
  if (!token) return false;
  const h = { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + token };
  const who = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: h });
  if (!who.ok) return false;
  const u = await who.json().catch(() => null);
  const id = u && u.id;
  if (!id) return false;
  for (const table of ['admins', 'book_admins']) {
    const r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?select=user_id&user_id=eq.' + encodeURIComponent(id) + '&limit=1', { headers: h });
    if (!r.ok) continue;
    const rows = await r.json().catch(() => []);
    if (Array.isArray(rows) && rows.length) return true;
  }
  return false;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'method' }); return; }

  if (!(B2_KEY_ID && B2_APP_KEY && B2_BUCKET_ID)) { res.status(200).json({ configured: false }); return; }

  const auth = String(req.headers.authorization || '');
  const token = auth.indexOf('Bearer ') === 0 ? auth.slice(7) : '';
  let admin = false;
  try { admin = await callerIsAdmin(token); } catch (e) { admin = false; }
  if (!admin) { res.status(403).json({ error: 'forbidden' }); return; }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const name = safeName(body.name);

  try {
    const az = await fetch(B2_AUTH, { headers: { Authorization: 'Basic ' + b64(B2_KEY_ID + ':' + B2_APP_KEY) } });
    if (!az.ok) { res.status(502).json({ error: 'authorize', status: az.status }); return; }
    const A = await az.json();
    // v3 nests the storage fields under apiInfo.storageApi, older shapes keep them at the top
    const S = (A.apiInfo && A.apiInfo.storageApi) || A;
    if (!S.apiUrl) { res.status(502).json({ error: 'authorize', shape: Object.keys(A) }); return; }

    const up = await fetch(String(S.apiUrl).replace(/\/+$/, '') + '/b2api/v3/b2_get_upload_url', {
      method: 'POST',
      headers: { Authorization: A.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucketId: B2_BUCKET_ID })
    });
    if (!up.ok) { res.status(502).json({ error: 'upload-url', status: up.status }); return; }
    const U = await up.json();

    const key = 'books/' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '-' + name;
    const bucketName = B2_BUCKET_NAME || S.bucketName || (A.allowed && A.allowed.bucketName) || '';
    let publicUrl = '';
    if (B2_PUBLIC_BASE) publicUrl = B2_PUBLIC_BASE + '/' + encPath(key);
    else if (bucketName && (S.downloadUrl || A.downloadUrl)) publicUrl = String(S.downloadUrl || A.downloadUrl).replace(/\/+$/, '') + '/file/' + encodeURIComponent(bucketName) + '/' + encPath(key);

    res.status(200).json({ configured: true, uploadUrl: U.uploadUrl, token: U.authorizationToken, fileName: key, publicUrl: publicUrl });
  } catch (e) {
    res.status(502).json({ error: 'network' });
  }
};

module.exports.config = { maxDuration: 30 };
