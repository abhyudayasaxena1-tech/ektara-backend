/**
 * Ektara — backend
 * ---------------------------------------------------------------
 * One job: take a raw spoken/typed journal transcript and return
 *   1) formatted   — same wording & meaning, lightly cleaned up
 *   2) summary     — a genuine 2nd-person summary, written in OpenAI's GPT
 *
 * The OpenAI API key lives ONLY here, in this server's environment.
 * It is never sent to, or visible from, the browser.
 * ---------------------------------------------------------------
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const OpenAI = require('openai');

const app = express();
const PORT = process.env.PORT || 3001;

const USE_GEMINI = !!process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY;
if (!USE_GEMINI && !process.env.OPENAI_API_KEY) {
  console.error('Missing GEMINI_API_KEY or OPENAI_API_KEY. Set one in your environment or a .env file before starting the server.');
  process.exit(1);
}

const openai = USE_GEMINI
  ? new OpenAI({
      apiKey: process.env.GEMINI_API_KEY,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      timeout: 20000,
    })
  : new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: 'https://openrouter.ai/api/v1',
      timeout: 20000,
      defaultHeaders: {
        'HTTP-Referer': 'https://ektara-backend.onrender.com',
        'X-Title': 'Ektara',
      },
    });

const TEXT_MODEL = USE_GEMINI ? 'gemini-2.5-flash' : 'openai/gpt-4o-mini';
const MULTIMODAL_MODEL = USE_GEMINI ? 'gemini-2.5-flash' : 'google/gemini-2.5-flash';

const ALLOWED_ORIGINS = new Set([
  'https://trackbacked-pine.space.fast',
  'https://trackbacked-pine--v1.space.fast',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.has(origin) || /^https:\/\/trackbacked-pine--v\d+\.space\.fast$/.test(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origin not allowed by CORS'));
  },
}));
app.use(express.json({ limit: '50mb' }));

// Lightweight shared-secret check. Not real user auth — just stops randoms who
// find your backend URL from spending your OpenAI credits. Set APP_SHARED_SECRET
// in your environment, and send the same value as 'x-app-secret' from the frontend.
const SHARED_SECRET = process.env.APP_SHARED_SECRET || null;
app.use((req, res, next) => {
  if (req.path === '/health') return next(); // health checks stay open
  if (!SHARED_SECRET) return next(); // not configured — allow through (dev convenience)
  if (req.get('x-app-secret') !== SHARED_SECRET) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  next();
});

// simple request logging, useful while debugging deploys
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} ${req.method} ${req.path}`);
  next();
});

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'ektara-backend' });
});

/**
 * POST /process-entry
 * body: { raw: string }
 * returns: { formatted: string, summary: string }
 */
app.post('/process-entry', async (req, res) => {
  const raw = (req.body && req.body.raw ? String(req.body.raw) : '').trim();

  if (!raw) {
    return res.status(400).json({ error: 'Missing "raw" text in request body.' });
  }
  if (raw.length > 8000) {
    return res.status(400).json({ error: 'Entry is too long for this prototype (max ~8000 characters).' });
  }

  try {
    const completion = await openai.chat.completions.create({
      model: TEXT_MODEL,
      temperature: 0,
      max_tokens: 2048,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            'You process personal voice-journal transcripts for a private journaling app.',
            'You will receive RAW text: the exact verbatim of an entry (Original Entry).',
            '',
            'Produce exactly two outputs:',
            '',
            '1. "formatted":',
            '   - Process the entirety of RAW verbatim. Make each sentence merely grammatically correct (Oxford English Dictionary guidelines: punctuation and basic English fixes only), without changing the context, meaning, or tone.',
            '   - STRICT ANTI-HALLUCINATION RULE: Never add any content, events, feelings, or sentences that are not in RAW. If RAW is "i like school", "formatted" MUST be "I like school." — nothing more.',
            '   - Split into smaller paragraphs of plain prose — never bullet points, never numbered lists, just blank lines (two newlines) between paragraphs. Ideally 10 to 50 words per paragraph (tentative; never cut a sentence short or pad text to hit this).',
            '   - Keep first-person ("I").',
            '',
            '2. "summary":',
            '   - Never exceed 100 words, and NEVER add any content that is not in RAW. If RAW is short, keep the summary equally short.',
            '   - Write in 2nd person directly without changing from direct to reported speech (e.g. "I felt really bad today" -> "You felt really bad today", "I like school" -> "You like school.").',
            '   - Only mention feelings/emotions explicitly stated in RAW; never infer or determine an emotion the user did not state.',
            '   - Do not include a date heading (the app adds the day and date on the first line separately).',
            '',
            'Respond ONLY with a JSON object of the exact shape: {"formatted": "...", "summary": "..."}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: raw,
        },
      ],
    });

    const content = completion.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Empty response from model.');
    }

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      throw new Error('Model did not return valid JSON.');
    }

    if (typeof parsed.formatted !== 'string' || typeof parsed.summary !== 'string') {
      throw new Error('Model response missing expected fields.');
    }

    // Hard backstop on the 100-word summary cap — don't just trust the prompt,
    // since the rule is a strict product requirement, not a soft preference.
    let summary = parsed.summary.trim();
    const summaryWords = summary.split(/\s+/).filter(Boolean);
    if (summaryWords.length > 100) {
      summary = summaryWords.slice(0, 100).join(' ') + '…';
    }

    res.json({ formatted: parsed.formatted.trim(), summary });
  } catch (err) {
    console.error('process-entry error:', err.message);
    res.status(502).json({ error: 'Could not process this entry right now. Please try again in a moment.' });
  }
});

/**
 * POST /find-entries
 * Used by "Help Me Reflect" when the person describes an incident rather
 * than naming an exact date. Searches over FORMATTED entries only (never raw).
 * The model's ONLY job is to pick which entry id(s), if any, match — it never
 * writes new summary text. The app always displays the entry's own pre-existing
 * Summarized Entry, never anything generated fresh by this endpoint.
 *
 * body: { query: string, entries: [{id, date, formatted}] }
 * returns: { matchedIds: string[] }
 */
app.post('/find-entries', async (req, res) => {
  const query = (req.body && req.body.query ? String(req.body.query) : '').trim();
  const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];

  if (!query) {
    return res.status(400).json({ error: 'Missing "query" in request body.' });
  }
  if (entries.length === 0) {
    return res.json({ matchedIds: [] });
  }
  if (entries.length > 500) {
    return res.status(400).json({ error: 'Too many entries for this prototype to search at once.' });
  }

  try {
    const completion = await openai.chat.completions.create({
      model: TEXT_MODEL,
      temperature: 0,
      max_tokens: 2048,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            'You help find which journal entries match what someone is trying to recall, for a "Help Me Reflect" search feature.',
            'You will receive a QUERY describing an incident or day (possibly vague, e.g. "the day of my exam" or "when I had that fight"), and a list of journal entries, each with an id, a date, and its formatted text.',
            'Your ONLY job is to decide which entry id(s), if any, plausibly match the query — based on keyword overlap and contextual interpretation of the formatted text. You do not write summaries, descriptions, or any new text about the entries.',
            'If the query plainly names a specific date, match the entry(ies) from that date.',
            'If multiple entries genuinely match equally well, return all of their ids.',
            'If nothing plausibly matches, return an empty array — never force a weak match.',
            '',
            'Respond ONLY with a JSON object of the exact shape: {"matchedIds": ["id1", "id2", ...]}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: JSON.stringify({ query, entries }),
        },
      ],
    });

    const content = completion.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty response from model.');

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      throw new Error('Model did not return valid JSON.');
    }

    const matchedIds = Array.isArray(parsed.matchedIds) ? parsed.matchedIds.filter(id => typeof id === 'string') : [];
    // safety: only ever return ids that were actually in the candidate set sent in,
    // so a model slip-up can never reference an entry id that doesn't exist.
    const validIds = new Set(entries.map(e => e.id));
    res.json({ matchedIds: matchedIds.filter(id => validIds.has(id)) });
  } catch (err) {
    console.error('find-entries error:', err.message);
    res.status(502).json({ error: 'Could not search entries right now. Please try again in a moment.' });
  }
});

/**
 * POST /transcribe
 * body: { audio: string (base64), mimeType?: string }
 * returns: { transcript: string }
 *
 * Uses:
 *   - ElevenLabs Scribe (scribe_v1) if ELEVENLABS_API_KEY is set
 *   - Groq whisper-large-v3-turbo if GROQ_API_KEY is set
 *   - OpenAI gpt-4o-transcribe if OPENAI_API_KEY is a direct OpenAI key (not sk-or-)
 *   - OpenRouter / Gemini multimodal audio otherwise
 */
app.post('/transcribe', async (req, res) => {
  const audioBase64 = (req.body && req.body.audio ? String(req.body.audio) : '').trim();
  const mimeType = (req.body && req.body.mimeType ? String(req.body.mimeType) : 'audio/webm').toLowerCase();

  if (!audioBase64) {
    return res.status(400).json({ error: 'Missing "audio" data in request body.' });
  }

  const format = mimeType.includes('mp4') ? 'mp4'
    : mimeType.includes('ogg') ? 'ogg'
    : mimeType.includes('wav') ? 'wav'
    : mimeType.includes('mp3') || mimeType.includes('mpeg') ? 'mp3'
    : 'webm';

  try {
    let transcript = '';
    const apiKey = process.env.OPENAI_API_KEY || '';

    if (process.env.ELEVENLABS_API_KEY) {
      const buf = Buffer.from(audioBase64, 'base64');
      const form = new FormData();
      form.append('model_id', 'scribe_v1');
      form.append('file', new Blob([buf], { type: mimeType }), `recording.${format}`);
      const elRes = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
        method: 'POST',
        headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY },
        body: form,
      });
      if (!elRes.ok) {
        const errBody = await elRes.text();
        throw new Error(`ElevenLabs STT error ${elRes.status}: ${errBody}`);
      }
      const elData = await elRes.json();
      transcript = (elData.text || '').trim();
    } else if (process.env.GROQ_API_KEY) {
      const groq = new OpenAI({
        apiKey: process.env.GROQ_API_KEY,
        baseURL: 'https://api.groq.com/openai/v1',
      });
      const buf = Buffer.from(audioBase64, 'base64');
      const file = await OpenAI.toFile(buf, `recording.${format}`, { type: mimeType });
      const result = await groq.audio.transcriptions.create({
        model: 'whisper-large-v3-turbo',
        file,
      });
      transcript = (result.text || '').trim();
    } else if (apiKey && !apiKey.startsWith('sk-or-')) {
      const directOpenAI = new OpenAI({ apiKey });
      const buf = Buffer.from(audioBase64, 'base64');
      const file = await OpenAI.toFile(buf, `recording.${format}`, { type: mimeType });
      const result = await directOpenAI.audio.transcriptions.create({
        model: 'gpt-4o-transcribe',
        file,
      });
      transcript = (result.text || '').trim();
    } else {
      const completion = await openai.chat.completions.create({
        model: MULTIMODAL_MODEL,
        temperature: 0,
        max_tokens: 2048,
        messages: [
          {
            role: 'system',
            content: 'Transcribe the spoken audio verbatim with accurate punctuation and capitalization. Preserve the speaker\'s exact words (including Indian-English or mixed phrasing). Output ONLY the transcript text, with no commentary or quotes.',
          },
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: { data: audioBase64, format },
              },
            ],
          },
        ],
      });
      transcript = (completion.choices?.[0]?.message?.content || '').trim();
    }

    res.json({ transcript });
  } catch (err) {
    console.error('transcribe error:', err.message);
    res.status(502).json({ error: 'Could not transcribe audio right now. Please try again.' });
  }
});

/**
 * POST /ocr-handwriting
 * body: { image: string (data URL or base64 PNG) }
 * returns: { text: string }
 */
app.post('/ocr-handwriting', async (req, res) => {
  const rawImg = (req.body && req.body.image ? String(req.body.image) : '').trim();
  if (!rawImg) {
    return res.status(400).json({ error: 'Missing "image" in request body.' });
  }
  const imageUrl = rawImg.startsWith('data:') ? rawImg : `data:image/png;base64,${rawImg}`;

  try {
    const completion = await openai.chat.completions.create({
      model: TEXT_MODEL,
      temperature: 0,
      max_tokens: 1024,
      messages: [
        {
          role: 'system',
          content: 'You are a handwriting-to-text OCR engine for personal journal pages. Read the handwritten notes in the image carefully and transcribe them verbatim as plain text. Pay close attention to word spacing, punctuation, and line breaks so words are never merged together. Output ONLY the transcribed text with no commentary. If the page has no legible handwriting, return an empty string.',
        },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageUrl } },
          ],
        },
      ],
    });
    const text = (completion.choices?.[0]?.message?.content || '').trim();
    res.json({ text });
  } catch (err) {
    console.error('ocr-handwriting error:', err.message);
    res.status(502).json({ error: 'Could not read handwriting right now.' });
  }
});

app.listen(PORT, () => {
  console.log(`Ektara backend listening on port ${PORT}`);
});
