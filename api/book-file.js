// Kero AI: the student opens /api/book-file?f=books/<file>, this mints a short-lived
// Backblaze download token for that one file and redirects to the signed URL.
// The bucket stays private, and no key or token ever reaches the page.
//
// Env vars (Vercel, same ones the upload function uses):
//   B2_KEY_ID        or B2_KEY_ID_READ   application key id
//   B2_APP_KEY                           application key (needs readFiles + shareFiles)
//   B2_BUCKET_ID                         bucket id
//   B2_BUCKET_NAME   optional, default kero-books
//   B2_DOWNLOAD_HOST optional, default is whatever b2_authorize_account returns
//   B2_DOWNLOAD_TTL  optional, seconds the link stays valid, default 3600

const B2_KEY_ID = process.env.B2_KEY_ID_READ || process.env.B2_KEY_ID || '';
const B2_APP_KEY = process.env.B2_APP_KEY || '';
const B2_BUCKET_ID = process.env.B2_BUCKET_ID || '';
const B2_BUCKET_NAME = process.env.B2_BUCKET_NAME || 'kero-books';
const B2_DOWNLOAD_HOST = String(process.env.B2_DOWNLOAD_HOST || '').replace(/\/+$/, '');
const TTL = Math.min(604800, Math.max(60, parseInt(process.env.B2_DOWNLOAD_TTL || '3600', 10) || 3600));
const AUTH_URL = 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account';

// the account token is reused between requests instead of asking Backblaze every time
let account = { token: '', apiUrl: '', downloadUrl: '', until: 0 };

async function getAccount() {
  if (account.token && account.until > Date.now()) return account;
  const basic = Buffer.from(B2_KEY_ID + ':' + B2_APP_KEY, 'utf8').toString('base64');
  const r = await fetch(AUTH_URL, { headers: { Authorization: 'Basic ' + basic } });
  if (!r.ok) throw new Error('authorize ' + r.status);
  const a = await r.json();
  // v3 nests the storage fields under apiInfo.storageApi, older shapes keep them at the top
  const S = (a.apiInfo && a.apiInfo.storageApi) || a;
  if (!S.apiUrl) throw new Error('authorize shape ' + Object.keys(a).join(','));
  account = {
    token: a.authorizationToken,
    apiUrl: S.apiUrl,
    downloadUrl: S.downloadUrl || a.downloadUrl,
    bucketName: S.bucketName || (a.allowed && a.allowed.bucketName) || '',
    until: Date.now() + 20 * 60 * 60 * 1000
  };
  return account;
}

// only a plain file name inside books/ is allowed, so nobody can walk the bucket
function cleanName(raw) {
  let n = String(raw || '').trim();
  if (!n || n.length > 300) return '';
  try { n = decodeURIComponent(n); } catch (e) { return ''; }
  if (n.indexOf('\\') >= 0) return '';
  if (/[\u0000-\u001f]/.test(n)) return '';
  if (n.indexOf('..') >= 0) return '';
  if (/[?#]/.test(n)) return '';
  if (!/^books\/[^\/]+$/.test(n)) return '';
  return n;
}

function q(req, key) {
  if (req.query && typeof req.query[key] === 'string') return req.query[key];
  try { return new URL(String(req.url || ''), 'https://kero.invalid').searchParams.get(key) || ''; } catch (e) { return ''; }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.status(405).json({ error: 'method' }); return; }

  const name = cleanName(q(req, 'f') || q(req, 'file'));
  if (!name) { res.status(400).json({ error: 'bad_name' }); return; }

  if (!(B2_KEY_ID && B2_APP_KEY && B2_BUCKET_ID)) { res.status(503).json({ error: 'not_configured' }); return; }

  try {
    const A = await getAccount();
    const r = await fetch(A.apiUrl + '/b2api/v4/b2_get_download_authorization', {
      method: 'POST',
      headers: { Authorization: A.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucketId: B2_BUCKET_ID, fileNamePrefix: name, validDurationInSeconds: TTL })
    });
    if (!r.ok) { res.status(502).json({ error: 'token', status: r.status }); return; }
    const d = await r.json();
    if (!d || !d.authorizationToken) { res.status(502).json({ error: 'token' }); return; }

    const host = B2_DOWNLOAD_HOST || A.downloadUrl;
    if (!host) { res.status(502).json({ error: 'no_download_url' }); return; }
    const path = name.split('/').map(encodeURIComponent).join('/');
    const url = String(host).replace(/\/+$/, '') + '/file/' + encodeURIComponent(B2_BUCKET_NAME) + '/' + path +
      '?Authorization=' + encodeURIComponent(d.authorizationToken);

    res.statusCode = 302;
    res.setHeader('Location', url);
    res.end();
  } catch (e) {
    res.status(502).json({ error: 'network' });
  }
};

module.exports.config = { maxDuration: 20 };
