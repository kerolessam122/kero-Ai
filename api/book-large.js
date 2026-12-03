// Kero AI: a big book goes to Backblaze B2 in 8MB parts. The browser sends every part
// straight to storage; this function only mints the part upload URL and finishes the file.
// A dropped connection costs one part, and the parts already sent are remembered by the
// panel so reopening the page continues instead of starting again.
//
// POST /api/book-large?op=start   { name }                        -> { fileId, fileName }
// POST /api/book-large?op=parturl { fileId }                      -> { uploadUrl, token }
// POST /api/book-large?op=finish  { fileId, parts: [sha1, ...] }  -> { fileName }
// POST /api/book-large?op=cancel  { fileId }                      -> { cancelled: true }
//
// Same env vars as book-sign.js: B2_KEY_ID, B2_APP_KEY, B2_BUCKET_ID.

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://avurkgprptfpyxmyvrif.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_rK4v7yQAXdXFF70i0oarUw_BpdJHVR-';
const B2_KEY_ID = process.env.B2_KEY_ID || '';
const B2_APP_KEY = process.env.B2_APP_KEY || '';
const B2_BUCKET_ID = process.env.B2_BUCKET_ID || '';
const B2_AUTH = 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account';

function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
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

async function account() {
  const az = await fetch(B2_AUTH, { headers: { Authorization: 'Basic ' + b64(B2_KEY_ID + ':' + B2_APP_KEY) } });
  if (!az.ok) { const e = new Error('authorize'); e.status = az.status; throw e; }
  const A = await az.json();
  // v3 nests the storage fields under apiInfo.storageApi, older shapes keep them at the top
  const S = (A.apiInfo && A.apiInfo.storageApi) || A;
  if (!S.apiUrl) { const e = new Error('authorize-shape'); e.status = 502; throw e; }
  return { token: A.authorizationToken, apiUrl: String(S.apiUrl).replace(/\/+$/, '') };
}

async function b2call(acc, path, body) {
  const r = await fetch(acc.apiUrl + '/b2api/v3/' + path, {
    method: 'POST',
    headers: { Authorization: acc.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const e = new Error((j && (j.code || j.message)) || path);
    e.status = r.status;
    e.code = j && j.code;
    throw e;
  }
  return j || {};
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

  const op = String((req.query && req.query.op) || body.op || '');
  const fileId = String(body.fileId || '');

  try {
    const acc = await account();

    if (op === 'start') {
      const name = safeName(body.name);
      const key = 'books/' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '-' + name;
      const st = await b2call(acc, 'b2_start_large_file', { bucketId: B2_BUCKET_ID, fileName: key, contentType: 'application/octet-stream' });
      res.status(200).json({ configured: true, fileId: st.fileId, fileName: st.fileName || key });
      return;
    }

    if (op === 'parturl') {
      if (!fileId) { res.status(400).json({ error: 'no-file' }); return; }
      const u = await b2call(acc, 'b2_get_upload_part_url', { fileId: fileId });
      res.status(200).json({ uploadUrl: u.uploadUrl, token: u.authorizationToken });
      return;
    }

    if (op === 'finish') {
      if (!fileId) { res.status(400).json({ error: 'no-file' }); return; }
      const parts = Array.isArray(body.parts) ? body.parts : [];
      if (!parts.length) { res.status(400).json({ error: 'no-parts' }); return; }
      const f = await b2call(acc, 'b2_finish_large_file', { fileId: fileId, partSha1Array: parts });
      res.status(200).json({ fileName: f.fileName, size: f.contentLength });
      return;
    }

    if (op === 'cancel') {
      if (!fileId) { res.status(400).json({ error: 'no-file' }); return; }
      await b2call(acc, 'b2_cancel_large_file', { fileId: fileId });
      res.status(200).json({ cancelled: true });
      return;
    }

    res.status(400).json({ error: 'op' });
  } catch (e) {
    res.status(502).json({ error: String((e && (e.code || e.message)) || 'network'), status: (e && e.status) || 0 });
  }
};

module.exports.config = { maxDuration: 30 };
