// Kero AI: account recovery with a 6-digit code. No email is ever sent.
// The Supabase secret key lives only in the SUPABASE_SECRET_KEY environment
// variable on Vercel. It is never sent to the browser.
// Table: public.account_recovery (see the SQL file the admin runs in Supabase).

const crypto = require('crypto');

const SUPA = 'https://avurkgprptfpyxmyvrif.supabase.co';
const PUB = 'sb_publishable_rK4v7yQAXdXFF70i0oarUw_BpdJHVR-';

// بصمة إيميل الأدمن الأساسي (sha256) — الإيميل نفسه مش مكتوب في الكود عشان الريبو عام
const ADMIN_EMAIL_SHA = 'a23ac80c697de0a2f416f0c7ca73c360cf78715d08e38a90ee5cbb7ed656dcde';

const MAX_FAILS = 5;          // محاولات غلط قبل القفل
const LOCK_MINUTES = 15;      // مدة القفل
const PW_MIN = 6;

// best-effort limit per server instance (like api/chat.js)
const hits = new Map();
function limited(ip, max) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > max;
}

function secret() {
  return process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}

function rest(path, opts) {
  const k = secret();
  return fetch(SUPA + '/rest/v1/' + path, Object.assign({}, opts, {
    headers: Object.assign(
      { apikey: k, Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' },
      (opts && opts.headers) || {}
    )
  }));
}

function normEmail(v) { return String(v == null ? '' : v).trim().toLowerCase(); }

// توحيد الاسم العربي: تشكيل، تطويل، همزات، ى/ي، ة/ه، أرقام عربية، مسافات وعلامات
function normName(v) {
  return String(v == null ? '' : v)
    .replace(/[\u064B-\u0652\u0670]/g, '')
    .replace(/\u0640/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/[\u0649\u064A]/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/\u0624/g, '\u0648')
    .replace(/\u0626/g, '\u064A')
    .replace(/[\u0660-\u0669]/g, d => String('\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669'.indexOf(d)))
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();
}

function hash(code, salt) {
  return crypto.scryptSync(String(code), String(salt), 64).toString('hex');
}

function sameHash(a, b) {
  try {
    const A = Buffer.from(String(a), 'hex');
    const B = Buffer.from(String(b), 'hex');
    return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
  } catch (e) { return false; }
}

async function userFromToken(token) {
  if (!token) return null;
  try {
    const r = await fetch(SUPA + '/auth/v1/user', { headers: { apikey: PUB, Authorization: 'Bearer ' + token } });
    if (!r.ok) return null;
    const u = await r.json();
    return (u && u.id) ? u : null;
  } catch (e) { return null; }
}

async function setPassword(userId, password) {
  const k = secret();
  try {
    const r = await fetch(SUPA + '/auth/v1/admin/users/' + encodeURIComponent(userId), {
      method: 'PUT',
      headers: { apikey: k, Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password })
    });
    return r.ok;
  } catch (e) { return false; }
}

let USER_CACHE = { at: 0, list: null };

async function allAuthUsers() {
  if (USER_CACHE.list && (Date.now() - USER_CACHE.at) < 120000) return USER_CACHE.list;
  const k = secret();
  const byId = {};
  let authN = 0, profN = 0;
  for (let page = 1; page <= 20; page++) {
    let arr = [];
    try {
      const r = await fetch(SUPA + '/auth/v1/admin/users?page=' + page + '&per_page=1000', {
        headers: { apikey: k, Authorization: 'Bearer ' + k }
      });
      if (!r.ok) break;
      const j = await r.json();
      arr = (j && j.users) || [];
    } catch (e) { break; }
    arr.forEach(function (u) {
      byId[u.id] = {
        id: u.id,
        email: u.email || '',
        name: (u.user_metadata && u.user_metadata.name) || '',
        created_at: u.created_at || ''
      };
      authN++;
    });
    if (arr.length < 1000) break;
  }
  try {
    const r2 = await rest('profiles?select=id,name,created_at&limit=10000');
    if (r2.ok) {
      const a2 = await r2.json();
      (Array.isArray(a2) ? a2 : []).forEach(function (x) {
        if (!x || !x.id) return;
        profN++;
        if (byId[x.id]) {
          if (!byId[x.id].name && x.name) byId[x.id].name = x.name;
        } else {
          byId[x.id] = { id: x.id, email: '', name: x.name || '', created_at: x.created_at || '' };
        }
      });
    }
  } catch (e) {}
  const users = Object.keys(byId).map(function (id) { return byId[id]; });
  users.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
  if (users.length) USER_CACHE = { at: Date.now(), list: users, authN: authN, profN: profN };
  return users;
}

async function adminCheck(userId, me) {
  const out = { ok: false, diag: '' };
  // app_metadata بس آمن لأنه مش بيتكتب من المتصفح. user_metadata مرفوض: أي طالب يقدر يحطه لنفسه.
  const am = (me && me.app_metadata) || {};
  if (am.is_admin === true || am.role === 'admin') { out.ok = true; out.diag = 'meta'; return out; }
  try {
    const em = normEmail(me && me.email);
    if (em && crypto.createHash('sha256').update(em).digest('hex') === ADMIN_EMAIL_SHA) {
      out.ok = true; out.diag = 'owner'; return out;
    }
    out.diag += 'email:no;';
  } catch (e) { out.diag += 'email:err;'; }
  try {
    const r = await rest('admins?select=user_id&user_id=eq.' + encodeURIComponent(userId) + '&limit=1');
    if (r.ok) {
      const a = await r.json();
      if (Array.isArray(a) && a.length) { out.ok = true; out.diag = 'admins.user_id'; return out; }
      out.diag += 'admins:' + a.length + ';';
    } else out.diag += 'admins:' + r.status + ';';
  } catch (e) { out.diag += 'admins:err;'; }
  try {
    const r = await rest('admins?select=*&limit=50');
    if (r.ok) {
      const a = await r.json();
      const arr = Array.isArray(a) ? a : [];
      const hit = arr.some(function (row) {
        if (!row) return false;
        return row.id === userId || row.uid === userId || row.user === userId || row.admin_id === userId;
      });
      if (hit) { out.ok = true; out.diag += 'admins.other'; return out; }
      out.diag += 'adminsAll:' + arr.length + ';';
    } else out.diag += 'adminsAll:' + r.status + ';';
  } catch (e) { out.diag += 'adminsAll:err;'; }
  return out;
}

async function isAdmin(userId) {
  try {
    const r = await rest('admins?select=user_id&user_id=eq.' + encodeURIComponent(userId) + '&limit=1');
    if (!r.ok) return false;
    const a = await r.json();
    return Array.isArray(a) && a.length > 0;
  } catch (e) { return false; }
}

async function rowByUser(userId) {
  try {
    const r = await rest('account_recovery?select=*&user_id=eq.' + encodeURIComponent(userId) + '&limit=1');
    if (!r.ok) return null;
    const a = await r.json();
    return Array.isArray(a) && a[0] ? a[0] : null;
  } catch (e) { return null; }
}

async function rowByEmail(email) {
  try {
    const r = await rest('account_recovery?select=*&email_norm=eq.' + encodeURIComponent(email) + '&limit=1');
    if (!r.ok) return null;
    const a = await r.json();
    return Array.isArray(a) && a[0] ? a[0] : null;
  } catch (e) { return null; }
}

// إيميل أو اسم. الاسم لازم يطابق حساب واحد بس، وإلا نرجّع null.
async function findAccount(ident) {
  const s = String(ident == null ? '' : ident).trim();
  if (!s) return null;
  if (s.indexOf('@') > -1) return await rowByEmail(normEmail(s));
  const n = normName(s);
  if (n.length < 3) return null;
  let list = [];
  try {
    const r = await rest('profiles?select=id,name&limit=1000');
    if (!r.ok) return null;
    const a = await r.json();
    list = Array.isArray(a) ? a : [];
  } catch (e) { return null; }
  const ids = list.filter(x => normName(x && x.name) === n).map(x => x.id).filter(Boolean);
  if (ids.length !== 1) return null;
  return await rowByUser(ids[0]);
}

function genPassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  const b = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) out += abc[b[i] % abc.length];
  return out;
}

function msgFor(res, status, body) {
  res.status(status).json(body);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return msgFor(res, 405, { ok: false, msg: 'method' });
  if (!secret()) return msgFor(res, 500, { ok: false, msg: 'السيرفر مش متظبط. جرب تاني بعد شوية.' });

  const ip = String((req.headers['x-forwarded-for'] || '') + '').split(',')[0].trim() || 'local';
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  b = b || {};
  const action = String(b.action || '');

  try {
    // ---- اختيار الكود أو تغييره (محتاج جلسة) ----
    if (action === 'set') {
      if (limited(ip, 40)) return msgFor(res, 429, { ok: false, msg: 'محاولات كتير. استنى دقيقة وجرب تاني.' });
      const u = await userFromToken(b.token);
      if (!u) return msgFor(res, 401, { ok: false, msg: 'الجلسة انتهت. اعمل تحديث للصفحة وادخل تاني.' });
      const code = String(b.code == null ? '' : b.code).trim();
      if (!/^[0-9]{6}$/.test(code)) return msgFor(res, 400, { ok: false, msg: 'الكود لازم ٦ أرقام.' });
      const email = normEmail(u.email);
      if (!email) return msgFor(res, 400, { ok: false, msg: 'الحساب ده مش عليه إيميل.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const h = hash(code, salt);
      const r = await rest('account_recovery?on_conflict=user_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{
          user_id: u.id, email_norm: email, code_salt: salt, code_hash: h,
          fails: 0, locked_until: null, updated_at: new Date().toISOString()
        }])
      });
      if (!r.ok) return msgFor(res, 500, { ok: false, msg: 'مش قادرين نحفظ الكود دلوقتي. جرب تاني.' });
      return msgFor(res, 200, { ok: true });
    }

    // ---- هل الحساب عنده كود؟ (محتاج جلسة) ----
    if (action === 'status') {
      if (limited(ip, 40)) return msgFor(res, 429, { ok: false, msg: 'محاولات كتير.' });
      const u = await userFromToken(b.token);
      if (!u) return msgFor(res, 401, { ok: false, msg: 'الجلسة انتهت.' });
      const row = await rowByUser(u.id);
      const locked = !!(row && row.locked_until && new Date(row.locked_until).getTime() > Date.now());
      return msgFor(res, 200, { ok: true, hasCode: !!row, locked: locked });
    }

    // ---- نسيت كلمة السر: إيميل/اسم + كود + باسورد جديد ----
    if (action === 'forgot') {
      if (limited(ip, 40)) return msgFor(res, 429, { ok: false, msg: 'محاولات كتير. استنى دقيقة وجرب تاني.' });
      const code = String(b.code == null ? '' : b.code).trim();
      const pw = String(b.password == null ? '' : b.password);
      if (!/^[0-9]{6}$/.test(code)) return msgFor(res, 400, { ok: false, msg: 'الكود لازم ٦ أرقام.' });
      if (pw.length < PW_MIN) return msgFor(res, 400, { ok: false, msg: 'كلمة السر لازم ٦ حروف أو أرقام على الأقل.' });

      const row = await findAccount(b.ident);
      if (!row) return msgFor(res, 404, {
        ok: false,
        msg: 'مفيش حساب بالبيانات دي، أو الحساب ده لسه مفيش عليه كود استرجاع. كلم كيرو على واتساب وهو يرجعلك حسابك.'
      });

      const now = Date.now();
      if (row.locked_until && new Date(row.locked_until).getTime() > now) {
        const mins = Math.max(1, Math.ceil((new Date(row.locked_until).getTime() - now) / 60000));
        return msgFor(res, 423, { ok: false, msg: 'الكود اتقفل مؤقتًا بعد ٥ محاولات غلط. جرب تاني بعد ' + mins + ' دقيقة.' });
      }

      if (!sameHash(hash(code, row.code_salt), row.code_hash)) {
        const fails = (Number(row.fails) || 0) + 1;
        const lock = fails >= MAX_FAILS;
        const patch = lock
          ? { fails: 0, locked_until: new Date(now + LOCK_MINUTES * 60000).toISOString(), updated_at: new Date(now).toISOString() }
          : { fails: fails, updated_at: new Date(now).toISOString() };
        await rest('account_recovery?user_id=eq.' + encodeURIComponent(row.user_id), {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch)
        });
        if (lock) return msgFor(res, 423, { ok: false, msg: 'الكود غلط ٥ مرات، فقفلنا المحاولات ' + LOCK_MINUTES + ' دقيقة. جرب بعد كده.' });
        return msgFor(res, 401, { ok: false, msg: 'الإيميل أو الكود غلط. فاضلك ' + (MAX_FAILS - fails) + ' محاولة.' });
      }

      const done = await setPassword(row.user_id, pw);
      if (!done) return msgFor(res, 500, { ok: false, msg: 'مش قادرين نغيّر كلمة السر دلوقتي. جرب تاني.' });
      await rest('account_recovery?user_id=eq.' + encodeURIComponent(row.user_id), {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ fails: 0, locked_until: null, updated_at: new Date().toISOString() })
      });
      return msgFor(res, 200, { ok: true });
    }

    // ---- الأدمن: باسورد جديد لأي طالب ----
    if (action === 'admin-reset') {
      if (limited(ip, 30)) return msgFor(res, 429, { ok: false, msg: 'محاولات كتير.' });
      const me = await userFromToken(b.token);
      if (!me) return msgFor(res, 401, { ok: false, msg: 'الجلسة انتهت. اعمل تحديث للصفحة.' });
      const ad2 = await adminCheck(me.id, me);
      if (!ad2.ok) return msgFor(res, 403, { ok: false, msg: 'الحساب ده مش أدمن.', diag: ad2.diag });
      const userId = String(b.userId || '').trim();
      if (!userId) return msgFor(res, 400, { ok: false, msg: 'اختار الطالب الأول.' });
      const pw = (typeof b.password === 'string' && b.password.length >= PW_MIN) ? b.password : genPassword();
      const done = await setPassword(userId, pw);
      if (!done) return msgFor(res, 500, { ok: false, msg: 'مش قادر أغيّر الباسورد دلوقتي. جرب تاني.' });
      let name = '';
      try {
        const r = await rest('profiles?select=name&id=eq.' + encodeURIComponent(userId) + '&limit=1');
        const a = await r.json();
        if (Array.isArray(a) && a[0]) name = a[0].name || '';
      } catch (e) {}
      await rest('account_recovery?user_id=eq.' + encodeURIComponent(userId), {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ fails: 0, locked_until: null, updated_at: new Date().toISOString() })
      }).catch(() => {});
      return msgFor(res, 200, { ok: true, password: pw, name: name });
    }

    // ---- الأدمن: قايمة كل الحسابات (اسم + إيميل) مع بحث ----
    if (action === 'admin-users') {
      if (limited(ip, 150)) return msgFor(res, 429, { ok: false, msg: 'محاولات كتير.' });
      const me = await userFromToken(b.token);
      if (!me) return msgFor(res, 401, { ok: false, msg: 'الجلسة انتهت. اعمل تحديث للصفحة.' });
      const ad0 = await adminCheck(me.id, me);
      if (!ad0.ok) return msgFor(res, 403, { ok: false, msg: 'الحساب ده مش أدمن.', diag: ad0.diag });
      const all = await allAuthUsers();
      const q = String(b.q == null ? '' : b.q).trim();
      let out = all;
      if (q) {
        const nq = normName(q);
        const eq = q.toLowerCase();
        out = all.filter(function (u) {
          if (nq && normName(u.name).indexOf(nq) >= 0) return true;
          if (eq && String(u.email || '').toLowerCase().indexOf(eq) >= 0) return true;
          return false;
        });
      }
      return msgFor(res, 200, {
        ok: true, total: all.length, count: out.length,
        auth: USER_CACHE.authN || 0, prof: USER_CACHE.profN || 0,
        users: out.slice(0, 60)
      });
    }

    // ---- الأدمن: تغيير اسم طالب ----
    if (action === 'admin-rename') {
      if (limited(ip, 60)) return msgFor(res, 429, { ok: false, msg: 'محاولات كتير.' });
      const me = await userFromToken(b.token);
      if (!me) return msgFor(res, 401, { ok: false, msg: 'الجلسة انتهت. اعمل تحديث للصفحة.' });
      const ad1 = await adminCheck(me.id, me);
      if (!ad1.ok) return msgFor(res, 403, { ok: false, msg: 'الحساب ده مش أدمن.', diag: ad1.diag });
      const userId = String(b.userId || '').trim();
      if (!userId) return msgFor(res, 400, { ok: false, msg: 'اختار الطالب الأول.' });
      const name = String(b.name == null ? '' : b.name).replace(/\s+/g, ' ').trim();
      if (name.length < 2) return msgFor(res, 400, { ok: false, msg: 'الاسم قصير أوي.' });
      if (name.length > 40) return msgFor(res, 400, { ok: false, msg: 'الاسم طويل أوي (٤٠ حرف كحد أقصى).' });
      if (!normName(name)) return msgFor(res, 400, { ok: false, msg: 'الاسم لازم يبقى فيه حروف.' });
      let patched = 0;
      try {
        const r = await rest('profiles?id=eq.' + encodeURIComponent(userId), {
          method: 'PATCH', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ name: name })
        });
        if (r.ok) { const a = await r.json(); patched = Array.isArray(a) ? a.length : 0; }
      } catch (e) {}
      if (!patched) {
        try {
          await rest('profiles', {
            method: 'POST', headers: { Prefer: 'return=minimal' },
            body: JSON.stringify([{ id: userId, name: name }])
          });
        } catch (e) {}
      }
      return msgFor(res, 200, { ok: true, name: name });
    }

    return msgFor(res, 400, { ok: false, msg: 'طلب مش معروف.' });
  } catch (e) {
    return msgFor(res, 500, { ok: false, msg: 'حصلت مشكلة في السيرفر. جرب تاني.' });
  }
};
