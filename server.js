require('dotenv').config();
const express = require('express');
const OpenAI = require('openai');
const path = require('node:path');

const app = express();
const port = Number(process.env.PORT) || 3000;

// --- Security & middleware ---
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self)');
  next();
});
// Keep JSON limit compatible with Vercel serverless payload limits (4.5 MB max)
app.use(express.json({ limit: '4.5mb' }));

// --- Helpers ---
function isConfiguredKey(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length < 10) return false;
  if (/^(PASTE_|YOUR_|REPLACE_|CHANGE_ME|EXAMPLE_|sk-\.\.\.|gsk_\.\.\.|tvly-\.\.\.)/i.test(trimmed)) {
    return false;
  }
  return true;
}

function getProviderErrorMessage(error, contextLabel) {
  const status = error?.status || error?.response?.status;
  const rawMessage = String(error?.message || '').toLowerCase();

  if (error?.name === 'AbortError' || rawMessage.includes('timeout') || rawMessage.includes('aborted')) {
    return { status: 504, message: `${contextLabel} timed out. Please try again.` };
  }
  if (status === 401 || rawMessage.includes('invalid api key') || rawMessage.includes('unauthorized')) {
    return { status: 401, message: `${contextLabel} failed: invalid API key. Check your .env or Vercel environment variables.` };
  }
  if (status === 403) {
    return { status: 403, message: `${contextLabel} access denied. Check your API key permissions or model terms.` };
  }
  if (status === 404 || rawMessage.includes('model') && rawMessage.includes('not found')) {
    return { status: 404, message: `${contextLabel} model was not found. Check the model name in your environment variables.` };
  }
  if (status === 429 || rawMessage.includes('rate limit')) {
    return { status: 429, message: `${contextLabel} rate limit reached. Wait a moment and try again.` };
  }
  return { status: 502, message: `NEXA could not complete the ${contextLabel.toLowerCase()} request. Please try again.` };
}

function stripMarkdownForSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSafeHttpUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

// --- AI Configuration ---
const rawProvider = (process.env.AI_PROVIDER || 'groq').trim().toLowerCase();
const provider = rawProvider === 'openai' ? 'openai' : 'groq';

const groqKey = isConfiguredKey(process.env.GROQ_API_KEY) ? process.env.GROQ_API_KEY.trim() : '';
const openaiKey = isConfiguredKey(process.env.OPENAI_API_KEY) ? process.env.OPENAI_API_KEY.trim() : '';
const tavilyKey = isConfiguredKey(process.env.TAVILY_API_KEY) ? process.env.TAVILY_API_KEY.trim() : '';
const elevenLabsKey = isConfiguredKey(process.env.ELEVENLABS_API_KEY) ? process.env.ELEVENLABS_API_KEY.trim() : '';

const chatKey = provider === 'groq' ? groqKey : openaiKey;

// Providers have shut these models down. Old names left in .env or Vercel
// settings are swapped for their replacements.
const RETIRED_MODELS = {
  'llama-3.3-70b-versatile': 'openai/gpt-oss-120b',
  'llama-3.1-8b-instant': 'openai/gpt-oss-20b',
  'meta-llama/llama-4-scout-17b-16e-instruct': 'qwen/qwen3.8-27b',
  'qwen/qwen3.6-27b': 'qwen/qwen3.8-27b',
  'gpt-image-1': 'gpt-image-2.5-flare',
};

function modelFromEnv(name, fallback) {
  // Ignore stray quotes or spaces pasted into the settings.
  const wanted = (process.env[name] || '').replace(/["']/g, '').trim() || fallback;
  return RETIRED_MODELS[wanted] || wanted;
}

const chatModel = provider === 'groq'
  ? modelFromEnv('GROQ_MODEL', 'openai/gpt-oss-120b')
  : modelFromEnv('OPENAI_MODEL', 'gpt-4o-mini');
const visionModel = provider === 'groq'
  ? modelFromEnv('GROQ_VISION_MODEL', 'qwen/qwen3.8-27b')
  : modelFromEnv('OPENAI_MODEL', 'gpt-4o-mini');
const imageModel = modelFromEnv('OPENAI_IMAGE_MODEL', 'gpt-image-2.5-flare');

// These models "think" before answering; keep that short and out of the reply.
function reasoningOptions(model) {
  if (provider !== 'groq') return {};
  if (model.startsWith('openai/gpt-oss')) return { reasoning_effort: 'low', include_reasoning: false };
  if (model.startsWith('qwen/')) return { reasoning_effort: 'none' };
  return {};
}

const ai = chatKey
  ? new OpenAI({
      apiKey: chatKey,
      timeout: 30000,
      maxRetries: 1,
      ...(provider === 'groq' ? { baseURL: 'https://api.groq.com/openai/v1' } : {}),
    })
  : null;

// --- Natural AI TTS Configuration ---
const GROQ_ENGLISH_VOICES = new Set(['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy']);
const rawTtsProvider = (process.env.TTS_PROVIDER || 'auto').trim().toLowerCase();

function resolveTtsConfig() {
  const groqTtsModel = (process.env.GROQ_TTS_MODEL || 'canopylabs/orpheus-v1-english').trim();
  const requestedGroqVoice = (process.env.GROQ_TTS_VOICE || 'autumn').trim().toLowerCase();
  const groqTtsVoice = GROQ_ENGLISH_VOICES.has(requestedGroqVoice) ? requestedGroqVoice : 'autumn';

  const openaiTtsModel = (process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts').trim();
  const openaiTtsVoice = (process.env.OPENAI_TTS_VOICE || 'nova').trim();

  const elevenLabsVoiceId = (process.env.ELEVENLABS_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL').trim(); // Sarah (natural default)
  const elevenLabsModel = (process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5').trim();

  if (rawTtsProvider === 'browser') {
    return { provider: 'browser', configured: false, voice: 'browser', model: '' };
  }
  if (rawTtsProvider === 'elevenlabs' && elevenLabsKey) {
    return { provider: 'elevenlabs', configured: true, voice: elevenLabsVoiceId, model: elevenLabsModel };
  }
  if (rawTtsProvider === 'openai' && openaiKey) {
    return { provider: 'openai', configured: true, voice: openaiTtsVoice, model: openaiTtsModel };
  }
  if (rawTtsProvider === 'groq' && groqKey) {
    return { provider: 'groq', configured: true, voice: groqTtsVoice, model: groqTtsModel };
  }
  if (rawTtsProvider === 'auto') {
    if (elevenLabsKey) {
      return { provider: 'elevenlabs', configured: true, voice: elevenLabsVoiceId, model: elevenLabsModel };
    }
    if (openaiKey) {
      return { provider: 'openai', configured: true, voice: openaiTtsVoice, model: openaiTtsModel };
    }
    if (groqKey) {
      return { provider: 'groq', configured: true, voice: groqTtsVoice, model: groqTtsModel };
    }
  }
  return { provider: 'browser', configured: false, voice: 'browser', model: '' };
}

// --- Static routes (explicit allowlist so .env is never exposed) ---
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="16" fill="#070b16"/>
  <path d="M32 6v8" stroke="#68e5f4" stroke-width="3" stroke-linecap="round"/>
  <circle cx="32" cy="6" r="4" fill="#b9faff"/>
  <path d="M12 25c3-8 10-11 18-11h4c8 0 15 3 18 11v20c-3 8-10 11-18 11h-4c-8 0-15-3-18-11z" fill="#d9fbff"/>
  <rect x="18" y="26" width="28" height="19" rx="9" fill="#0e172a"/>
  <circle cx="26" cy="35" r="3" fill="#68e5f4"/>
  <circle cx="38" cy="35" r="3" fill="#68e5f4"/>
</svg>`;

app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(FAVICON_SVG);
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'web2'), {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
});

app.get('/features.js', (_req, res) => {
  res.sendFile(path.join(__dirname, 'features.js'), {
    headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
  });
});

// --- Status route (never returns secrets) ---
app.get('/api/status', (_req, res) => {
  const tts = resolveTtsConfig();
  res.json({
    ok: true,
    aiConfigured: Boolean(ai),
    provider,
    model: chatModel,
    visionModel,
    imageConfigured: cloudflareImages || Boolean(openaiKey),
    imageModel: cloudflareImages ? 'flux-1-schnell' : imageModel,
    searchConfigured: Boolean(tavilyKey),
    ttsConfigured: tts.configured,
    ttsProvider: tts.provider,
    ttsVoice: tts.voice,
    ttsMaxChunkChars: tts.provider === 'groq' ? 180 : 1200,
    invalidProviderConfigured: !['groq', 'openai'].includes(rawProvider),
  });
});

function requireAI(res) {
  if (ai) return true;
  const keyName = provider === 'groq' ? 'GROQ_API_KEY' : 'OPENAI_API_KEY';
  res.status(503).json({
    error: `AI is not configured yet. Add a valid ${keyName} to your .env file (or Vercel Environment Variables) and restart NEXA.`,
  });
  return false;
}

// --- Chat & Vision route ---
const CHAT_SYSTEM_PROMPT =
  'You are NEXA, a friendly, intelligent, capable general-purpose AI assistant created by Rox. Help with learning, coding, writing, creativity, planning, image understanding, and everyday tasks. Be accurate, clear, well-structured, and honest about uncertainty. Do not claim to have performed actions you cannot perform.';

const VOICE_SYSTEM_PROMPT =
  'You are NEXA, a warm, natural, intelligent AI assistant created by Rox, speaking live with the user on a real-time voice call. Respond concisely in natural spoken English (typically 1 to 3 crisp sentences unless the user asks for detail). Do not use markdown formatting, bullet lists, asterisks, hashtags, emojis, or raw URLs because your answer is being read aloud. Sound conversational, human, and engaging, like a helpful friend on a phone call.';

app.post('/api/chat', async (req, res) => {
  if (!requireAI(res)) return;

  const incoming = req.body?.messages;
  const mode = req.body?.mode === 'voice' ? 'voice' : 'chat';

  if (!Array.isArray(incoming) || incoming.length === 0 || incoming.length > 24) {
    return res.status(400).json({ error: 'Send between 1 and 24 conversation messages.' });
  }

  const messages = [];
  for (const item of incoming) {
    if (!item || !['user', 'assistant'].includes(item.role)) {
      return res.status(400).json({ error: 'Invalid message role.' });
    }
    if (typeof item.content === 'string') {
      const text = item.content.trim();
      if (!text || text.length > 14000) {
        return res.status(400).json({ error: 'A message is empty or too long.' });
      }
      messages.push({ role: item.role, content: text });
      continue;
    }
    if (item.role === 'user' && Array.isArray(item.content) && item.content.length > 0 && item.content.length <= 3) {
      const parts = [];
      for (const part of item.content) {
        if (!part || typeof part !== 'object') {
          return res.status(400).json({ error: 'Invalid message content part.' });
        }
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length <= 12000) {
          parts.push({ type: 'text', text: part.text.trim() || 'Please describe this image.' });
        } else if (
          part.type === 'image_url' &&
          typeof part.image_url?.url === 'string' &&
          /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(part.image_url.url) &&
          part.image_url.url.length <= 4 * 1024 * 1024
        ) {
          parts.push({ type: 'image_url', image_url: { url: part.image_url.url, detail: 'auto' } });
        } else {
          return res.status(400).json({ error: 'Invalid image format or image exceeds size limit (use JPG, PNG, or WebP under ~3 MB).' });
        }
      }
      if (parts.length > 0) {
        messages.push({ role: item.role, content: parts });
        continue;
      }
    }
    return res.status(400).json({ error: 'A message is empty, invalid, or too long.' });
  }

  // Ensure the conversation starts cleanly with a user message
  while (messages.length > 1 && messages[0].role === 'assistant') {
    messages.shift();
  }

  const hasImage = messages.some((m) => Array.isArray(m.content));
  const selectedModel = hasImage ? visionModel : chatModel;
  const systemContent = mode === 'voice' ? VOICE_SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT;

  const params = {
    model: selectedModel,
    messages: [{ role: 'system', content: systemContent }, ...messages],
    max_tokens: mode === 'voice' ? 900 : 1800,
    ...reasoningOptions(selectedModel),
    temperature: mode === 'voice' ? 0.65 : 0.5,
  };

  try {
    // Live typing: send the answer in pieces, one JSON object per line.
    if (req.body?.stream === true) {
      const controller = new AbortController();
      res.on('close', () => controller.abort()); // stop if the browser leaves
      const stream = await ai.chat.completions.create({ ...params, stream: true }, { signal: controller.signal });

      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      const send = (data) => res.write(`${JSON.stringify(data)}\n`);
      let sent = '';
      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) {
          sent += delta;
          send({ delta });
        }
      }
      send(sent.trim() ? { done: true, provider } : { error: 'NEXA received an empty answer. Please try again.' });
      return res.end();
    }

    const result = await ai.chat.completions.create(params);
    const answer = result?.choices?.[0]?.message?.content;
    if (typeof answer !== 'string' || !answer.trim()) {
      throw new Error('Empty response from AI provider.');
    }

    res.json({
      answer: answer.trim(),
      model: selectedModel,
      provider,
    });
  } catch (error) {
    console.error('Chat request failed:', error?.status || '', error?.message || error);
    const mapped = getProviderErrorMessage(error, 'AI chat');
    if (res.headersSent) {
      return res.end(`${JSON.stringify({ error: mapped.message })}\n`);
    }
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// --- Natural AI Text-to-Speech route ---
app.post('/api/tts', async (req, res) => {
  const tts = resolveTtsConfig();
  if (!tts.configured) {
    return res.status(503).json({
      error: 'No cloud TTS provider is configured. Using browser voice fallback.',
      code: 'TTS_NOT_CONFIGURED',
      fallback: 'browser',
    });
  }

  const rawText = req.body?.text;
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return res.status(400).json({ error: 'Provide text to convert to speech.' });
  }

  const cleaned = stripMarkdownForSpeech(rawText);
  if (!cleaned) {
    return res.status(400).json({ error: 'No speakable text found.' });
  }

  const maxChars = tts.provider === 'groq' ? 195 : 1500;
  const input = cleaned.length > maxChars ? cleaned.slice(0, maxChars).replace(/\s+\S*$/, '').trim() || cleaned.slice(0, maxChars) : cleaned;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20000);
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    let upstream;

    if (tts.provider === 'elevenlabs') {
      upstream = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(tts.voice)}`, {
        method: 'POST',
        headers: {
          'xi-api-key': elevenLabsKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: input,
          model_id: tts.model,
          voice_settings: { stability: 0.45, similarity_boost: 0.78 },
        }),
        signal: controller.signal,
      });
    } else if (tts.provider === 'openai') {
      upstream = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: tts.model,
          voice: tts.voice,
          input,
          response_format: 'mp3',
        }),
        signal: controller.signal,
      });
    } else if (tts.provider === 'groq') {
      upstream = await fetch('https://api.groq.com/openai/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: tts.model,
          voice: tts.voice,
          input,
          response_format: 'wav',
        }),
        signal: controller.signal,
      });
    } else {
      clearTimeout(timeoutId);
      return res.status(503).json({
        error: 'Cloud TTS is disabled.',
        code: 'TTS_DISABLED',
        fallback: 'browser',
      });
    }

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      let detail = `HTTP ${upstream.status}`;
      try {
        const parsed = JSON.parse(errText);
        detail = parsed?.error?.message || parsed?.detail?.message || detail;
      } catch {
        if (errText) detail = errText.slice(0, 180);
      }
      console.error(`TTS (${tts.provider}) failed:`, upstream.status, detail);
      return res.status(upstream.status === 429 ? 429 : 502).json({
        error: `Cloud voice (${tts.provider}) unavailable: ${detail}`,
        code: 'TTS_UPSTREAM_ERROR',
        fallback: 'browser',
        provider: tts.provider,
      });
    }

    const arrayBuffer = await upstream.arrayBuffer();
    const audioBuffer = Buffer.from(arrayBuffer);
    if (audioBuffer.length < 100) {
      throw new Error('TTS returned empty audio.');
    }

    const contentType = upstream.headers.get('content-type') || (tts.provider === 'groq' ? 'audio/wav' : 'audio/mpeg');
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-NEXA-TTS-Provider', tts.provider);
    res.setHeader('X-NEXA-TTS-Voice', tts.voice);
    res.setHeader('Cache-Control', 'no-store');
    res.send(audioBuffer);
  } catch (error) {
    if (controller.signal.aborted && res.destroyed) return;
    console.error(`TTS (${tts.provider}) error:`, error?.message || error);
    const mapped = getProviderErrorMessage(error, `Voice (${tts.provider})`);
    if (!res.headersSent) {
      res.status(mapped.status).json({
        error: mapped.message,
        code: 'TTS_REQUEST_FAILED',
        fallback: 'browser',
        provider: tts.provider,
      });
    }
  } finally {
    clearTimeout(timeoutId);
  }
});

// --- AI Image Generation route ---
// Free option: Cloudflare Workers AI (used first when both of its values are set).
const cfAccountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').replace(/["'\s]/g, '');
const cfToken = (process.env.CLOUDFLARE_API_TOKEN || '').replace(/["'\s]/g, '');
const cloudflareImages = Boolean(cfAccountId && cfToken);

async function generateWithCloudflare(prompt) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, steps: 4 }),
      signal: AbortSignal.timeout(45000),
    },
  );
  const data = await response.json().catch(() => ({}));
  const image = data.result?.image;
  if (response.ok && image) return `data:image/jpeg;base64,${image}`;

  console.error('Cloudflare image failed:', response.status, JSON.stringify(data.errors || []));
  if ([401, 403, 404].includes(response.status)) {
    throw Object.assign(new Error('Check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.'), { status: 502 });
  }
  if (response.status === 429) {
    throw Object.assign(new Error('The free daily image limit is used up. Try again tomorrow.'), { status: 429 });
  }
  throw Object.assign(new Error('Image generation failed. Try a different description.'), { status: 502 });
}

app.post('/api/generate-image', async (req, res) => {
  if (!openaiKey && !cloudflareImages) {
    return res.status(503).json({
      error: 'Image generation needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (free), or OPENAI_API_KEY, in your .env file or Vercel Environment Variables.',
    });
  }

  const prompt = req.body?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 1800) {
    return res.status(400).json({ error: 'Enter an image prompt up to 1,800 characters.' });
  }

  if (cloudflareImages) {
    try {
      const image = await generateWithCloudflare(prompt.trim());
      return res.json({ image, model: 'flux-1-schnell' });
    } catch (error) {
      const message = error.status ? error.message : 'Image generation timed out or could not connect. Please try again.';
      return res.status(error.status || 504).json({ error: message });
    }
  }

  try {
    const client = new OpenAI({ apiKey: openaiKey, timeout: 45000, maxRetries: 1 });
    const result = await client.images.generate({
      model: imageModel,
      prompt: prompt.trim(),
      size: '1024x1024',
    });

    const item = result?.data?.[0];
    if (item?.b64_json) {
      return res.json({ image: `data:image/png;base64,${item.b64_json}`, model: imageModel });
    }
    if (item?.url) {
      return res.json({ image: item.url, model: imageModel });
    }
    throw new Error('No image returned from OpenAI.');
  } catch (error) {
    console.error('Image generation failed:', error?.status || '', error?.message || error);
    const mapped = getProviderErrorMessage(error, 'Image generation');
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// --- Optional Tavily Web Search route ---
app.post('/api/search', async (req, res) => {
  if (!tavilyKey) {
    return res.status(503).json({
      error: 'Web search requires TAVILY_API_KEY in your .env file (or Vercel Environment Variables).',
    });
  }

  const query = req.body?.query;
  if (typeof query !== 'string' || !query.trim() || query.length > 500) {
    return res.status(400).json({ error: 'Enter a search query up to 500 characters.' });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: tavilyKey,
        query: query.trim(),
        search_depth: 'basic',
        max_results: 5,
        include_answer: true,
      }),
      signal: controller.signal,
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(data?.message || data?.detail || `Tavily HTTP ${response.status}`), {
        status: response.status,
      });
    }

    res.json({
      query: query.trim(),
      answer: typeof data.answer === 'string' ? data.answer : '',
      results: (Array.isArray(data.results) ? data.results : [])
        .filter((x) => x && isSafeHttpUrl(x.url))
        .map((x) => ({
          title: String(x.title || x.url).slice(0, 200),
          url: x.url,
          content: String(x.content || '').slice(0, 500),
        })),
    });
  } catch (error) {
    console.error('Web search failed:', error?.message || error);
    const mapped = getProviderErrorMessage(error, 'Web search');
    res.status(mapped.status).json({ error: mapped.message });
  } finally {
    clearTimeout(timeoutId);
  }
});

// --- Unknown API route handler ---
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// --- Error handler ---
app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Request body must contain valid JSON.' });
  }
  if (error?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That image is too large. Choose a smaller JPG, PNG, or WebP image.' });
  }
  console.error('Server error:', error?.message || error);
  res.status(500).json({ error: 'The server could not complete the request.' });
});

if (require.main === module) {
  app.listen(port, () => {
    const tts = resolveTtsConfig();
    console.log(`NEXA AI running at http://localhost:${port}`);
    console.log(`  Chat provider: ${provider} (${ai ? chatModel : 'NOT CONFIGURED'})`);
    console.log(`  Vision model:  ${ai ? visionModel : 'NOT CONFIGURED'}`);
    console.log(`  Voice (TTS):   ${tts.configured ? `${tts.provider} (${tts.voice})` : 'Browser fallback (no cloud TTS key)'}`);
    console.log(`  Image gen:     ${cloudflareImages ? 'Cloudflare flux-1-schnell' : openaiKey ? imageModel : 'Disabled (no image key)'}`);
    console.log(`  Web search:    ${tavilyKey ? 'Tavily enabled' : 'Disabled (no TAVILY_API_KEY)'}`);
  });
}

module.exports = app;
