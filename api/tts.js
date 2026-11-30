// Kero AI: text-to-speech in Egyptian Arabic.
// The Gemini key lives only in the GEMINI_API_KEY environment variable on
// Vercel. It is never sent to the browser.
// Docs: https://ai.google.dev/gemini-api/docs/speech-generation

const TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
const VOICE = process.env.GEMINI_TTS_VOICE || 'Kore';
const MAX_CHARS = 1200; // per request; the page splits long replies into chunks
const PER_MINUTE = 60;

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

  const text = String((req.body && req.body.text) || '').trim();
  if (!text) { res.status(400).json({ error: 'empty' }); return; }
  if (text.length > MAX_CHARS) { res.status(413).json({ error: 'too-long' }); return; }

  let upstream;
  try {
    upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        model: TTS_MODEL,
        input: [{
          type: 'user_input',
          content: [{
            type: 'text',
            text: text,
            annotations: [{
              type: 'speech_metadata',
              style: 'Egyptian Arabic colloquial dialect (عامية مصرية). A warm, friendly Egyptian teacher talking to his student. Natural conversational pace.'
            }]
          }]
        }],
        response_format: { type: 'audio' },
        generation_config: { speech_config: [{ voice: VOICE }] }
      })
    });
  } catch (e) {
    res.status(502).json({ error: 'fetch-failed' });
    return;
  }

  if (!upstream.ok) { res.status(502).json({ error: 'upstream', status: upstream.status }); return; }

  let data;
  try { data = await upstream.json(); } catch (e) { res.status(502).json({ error: 'bad-json' }); return; }

  // REST responses store base64 audio in steps[].content[] (type "audio"); take the last one.
  let b64 = null;
  for (const step of (data.steps || [])) {
    if (step.type !== 'model_output') continue;
    for (const c of (step.content || [])) {
      if (c.type === 'audio' && c.data) b64 = c.data;
    }
  }
  if (!b64) { res.status(502).json({ error: 'no-audio' }); return; }

  res.status(200).json({ audio: b64, mimeType: 'audio/wav' });
};

module.exports.config = { maxDuration: 60 };
