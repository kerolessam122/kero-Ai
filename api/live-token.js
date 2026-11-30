// Kero AI: mints a short-lived ephemeral token for Gemini Live API voice calls.
// The browser connects straight to Google with this token; the GEMINI_API_KEY
// never leaves the server. Docs: https://ai.google.dev/gemini-api/docs/live-api/ephemeral-tokens

const PER_MINUTE = 6;

const hits = new Map(); // best-effort limit per server instance
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > PER_MINUTE;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'method' }); return; }
  const key = process.env.GEMINI_API_KEY;
  if (!key) { res.status(500).json({ error: 'no-key' }); return; }
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'anon';
  if (limited(ip)) { res.status(429).json({ error: 'rate' }); return; }

  const now = Date.now();
  let upstream;
  try {
    upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(now + 30 * 60000).toISOString(),
        newSessionExpireTime: new Date(now + 60000).toISOString()
      })
    });
  } catch (e) {
    res.status(502).json({ error: 'fetch-failed' });
    return;
  }

  if (!upstream.ok) { res.status(502).json({ error: 'upstream', status: upstream.status }); return; }

  let data;
  try { data = await upstream.json(); } catch (e) { res.status(502).json({ error: 'bad-json' }); return; }
  if (!data || !data.name) { res.status(502).json({ error: 'no-token' }); return; }

  res.status(200).json({ token: data.name });
};

module.exports.config = { maxDuration: 30 };
