(() => {
  'use strict';

  if (window.__nexaInitialized) return;
  window.__nexaInitialized = true;

  const STORAGE_KEY = 'nexa_chat_history_v2';
  const MAX_HISTORY_MESSAGES = 200;
  const CHATS_KEY = 'nexa_chats_v1';
  const MAX_CHATS = 50;
  const WELCOME_TEXT = 'Hi, I’m NEXA. Ask me anything, upload a photo to analyze, generate an image, search the web, or press the blue wave button for a live voice conversation.';
  const WAVE_BAR_COUNT = 15;
  const SPEECH_SILENCE_MS = 1050;
  const MAX_IMAGE_INPUT_BYTES = 8 * 1024 * 1024;
  const MAX_IMAGE_EDGE = 1440;
  const TARGET_DATA_URL_MAX_CHARS = 3.2 * 1024 * 1024; // safe under Vercel 4.5 MB limit

  const ICON_SPEAKER = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
  const ICON_STOP = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`;
  const ICON_MIC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>`;
  const ICON_MIC_OFF = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1" y1="1" x2="23" y2="23"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>`;

  // Shared state
  let history = [];
  let serverStatus = {
    aiConfigured: false,
    provider: 'groq',
    ttsConfigured: false,
    ttsProvider: 'browser',
    ttsVoice: 'browser',
    ttsMaxChunkChars: 180,
    searchConfigured: false,
    imageConfigured: false,
  };
  let chatBusy = false;
  let currentChat = null;   // { id, title, folder, updated, messages }
  let chatEpoch = 0;        // changes when you switch chats, so late replies are dropped
  let replyController = null;
  let memoryStore = null;   // used only if the browser blocks storage
  let webSearchMode = false;
  let selectedImage = null; // { dataUrl, name, sizeBytes }

  // System 1 (Normal Chat Dictation & Read Aloud)
  let dictationRecognition = null;
  let readAloudController = null;
  let readAloudAudio = null;
  let readAloudActiveBtn = null;
  let readAloudSessionId = 0;

  // System 2 (Full-Screen Speak-to-Speak Voice Call)
  const voiceCall = {
    open: false,
    state: 'idle', // idle | connecting | listening | thinking | speaking | muted | error
    sessionId: 0,
    muted: false,
    recognition: null,
    recognitionActive: false,
    mediaStream: null,
    audioContext: null,
    micAnalyser: null,
    micSource: null,
    playbackAnalyser: null,
    playbackAudio: null,
    playbackSource: null,
    rafId: null,
    restartTimer: null,
    silenceTimer: null,
    abortController: null,
    ttsAbortController: null,
    pendingTranscript: '',
    usingFallbackVoice: false,
    lastUserTranscript: '',
    lastAssistantReply: '',
    speakPhase: 0,
  };

  function getSpeechRecognitionCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isSafeUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function renderMarkdownSafe(text) {
    const raw = String(text || '');
    const codeBlocks = [];

    // Extract fenced code blocks safely first
    let work = raw.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
      const idx = codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`) - 1;
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    work = escapeHtml(work);

    // Inline code
    work = work.replace(/`([^`\n]+)`/g, '<code>$1</code>');

    // Markdown links (http/https only)
    work = work.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
      const decodedUrl = url.replace(/&amp;/g, '&');
      if (!isSafeUrl(decodedUrl)) return label;
      return `<a href="${escapeHtml(decodedUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    // Bold & italic
    work = work.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    work = work.replace(/(^|[^\*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

    // Paragraphs & line breaks
    const paragraphs = work
      .split(/\n{2,}/)
      .map((para) => para.trim())
      .filter(Boolean)
      .map((para) => {
        if (/^\u0000CODEBLOCK_\d+\u0000$/.test(para)) return para;
        return `<p>${para.replace(/\n/g, '<br>')}</p>`;
      })
      .join('');

    return paragraphs.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] || '');
  }

  function stripTextForSpeech(text) {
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

  function splitIntoSpeechChunks(text, maxChars = 180) {
    const clean = stripTextForSpeech(text);
    if (!clean) return [];
    if (clean.length <= maxChars) return [clean];

    const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
    const chunks = [];
    let current = '';

    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;

      if ((current ? `${current} ${sentence}` : sentence).length <= maxChars) {
        current = current ? `${current} ${sentence}` : sentence;
        continue;
      }

      if (current) {
        chunks.push(current);
        current = '';
      }

      if (sentence.length <= maxChars) {
        current = sentence;
      } else {
        // Hard-split very long sentence by words
        const words = sentence.split(/\s+/);
        let piece = '';
        for (const word of words) {
          const next = piece ? `${piece} ${word}` : word;
          if (next.length <= maxChars) {
            piece = next;
          } else {
            if (piece) chunks.push(piece);
            piece = word.slice(0, maxChars);
          }
        }
        if (piece) current = piece;
      }
    }

    if (current) chunks.push(current);
    return chunks;
  }

  function pickNaturalBrowserVoice() {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;

    const langPrefix = (navigator.language || 'en-US').slice(0, 2).toLowerCase();
    const preferredPatterns = [
      /natural/i,
      /neural/i,
      /aria|jenny|sonia|libby|ava|emma|andrew|brian|guy/i,
      /google us english|google uk english female|samantha|serena|daniel|karen/i,
    ];

    const matching = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(langPrefix));
    const pool = matching.length ? matching : voices;

    for (const rx of preferredPatterns) {
      const found = pool.find((v) => rx.test(v.name));
      if (found) return found;
    }

    const englishFallback = voices.find((v) => /^en[-_]/i.test(v.lang));
    return englishFallback || pool[0] || voices[0];
  }

  function dataUrlToBlobUrl(dataUrl) {
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (!match) return null;
    const mime = match[1];
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  }

  function compressImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read that image file.'));
      reader.onload = () => {
        const originalDataUrl = String(reader.result || '');
        if (originalDataUrl.length <= 1.2 * 1024 * 1024 && file.type !== 'image/png') {
          resolve({ dataUrl: originalDataUrl, sizeBytes: file.size });
          return;
        }
        const img = new Image();
        img.onerror = () => reject(new Error('Could not decode that image. Choose a valid JPG, PNG, or WebP photo.'));
        img.onload = () => {
          let { width, height } = img;
          const longest = Math.max(width, height);
          if (longest > MAX_IMAGE_EDGE) {
            const scale = MAX_IMAGE_EDGE / longest;
            width = Math.round(width * scale);
            height = Math.round(height * scale);
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve({ dataUrl: originalDataUrl, sizeBytes: file.size });
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);

          const outType = file.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
          let quality = 0.85;
          let result = canvas.toDataURL(outType, quality);

          while (result.length > TARGET_DATA_URL_MAX_CHARS && quality > 0.45) {
            quality -= 0.1;
            result = canvas.toDataURL('image/jpeg', quality);
          }

          if (result.length > TARGET_DATA_URL_MAX_CHARS) {
            reject(new Error('Image is still too large after resizing. Try a smaller photo.'));
            return;
          }

          const estimatedBytes = Math.round(((result.split(',')[1] || '').length * 3) / 4);
          resolve({ dataUrl: result, sizeBytes: estimatedBytes });
        };
        img.src = originalDataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  function sanitizeHistoryForApi(rawHistory) {
    // Keep only recent messages; replace older image blobs with a text note
    // so follow-up messages stay lightweight and Vercel-safe.
    const recent = rawHistory.slice(-20);
    const lastImageIndex = recent.reduce(
      (idx, item, i) => (Array.isArray(item.content) ? i : idx),
      -1
    );

    const sanitized = recent.map((item, idx) => {
      if (Array.isArray(item.content) && idx !== lastImageIndex) {
        const textPart = item.content.find((p) => p.type === 'text')?.text || 'Shared a photo.';
        return { role: item.role, content: `${textPart} [Earlier photo attached]` };
      }
      return item;
    });

    while (sanitized.length > 1 && sanitized[0].role === 'assistant') {
      sanitized.shift();
    }
    return sanitized;
  }

  function newChatRecord(messages = []) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return { id, title: '', folder: '', updated: Date.now(), messages };
  }

  function loadStore() {
    if (memoryStore) return memoryStore;
    try {
      const data = JSON.parse(localStorage.getItem(CHATS_KEY));
      if (data && Array.isArray(data.chats)) return data;
    } catch { /* missing or unreadable */ }
    return { chats: [], currentId: '' };
  }

  function writeStore(store) {
    store.chats.sort((a, b) => b.updated - a.updated);
    store.chats = store.chats.slice(0, MAX_CHATS);
    // If the browser is full, drop the oldest chats until it fits.
    for (;;) {
      try {
        localStorage.setItem(CHATS_KEY, JSON.stringify(store));
        memoryStore = null;
        return;
      } catch {
        if (store.chats.length <= 1) { memoryStore = store; return; }
        store.chats.pop();
      }
    }
  }

  // Photos are too large to keep, so only a note is saved.
  function compactMessage(item) {
    if (!Array.isArray(item.content)) return item;
    const text = item.content.find((p) => p.type === 'text')?.text || 'Uploaded a photo.';
    return { ...item, content: `${text} [Photo attached]` };
  }

  function chatTitle(messages) {
    const first = messages.find((m) => m.role === 'user');
    if (!first) return 'New chat';
    const text = compactMessage(first).content.replace(' [Photo attached]', '').trim();
    return text.length > 42 ? `${text.slice(0, 42)}…` : text;
  }

  function saveHistoryToStorage() {
    if (!history.length) return;
    currentChat.messages = history;
    currentChat.title = chatTitle(history);
    currentChat.updated = Date.now();
    const store = loadStore();
    const record = { ...currentChat, messages: history.map(compactMessage) };
    store.chats = [record, ...store.chats.filter((x) => x.id !== currentChat.id)];
    store.currentId = currentChat.id;
    writeStore(store);
    announceChat(record);
  }

  function announceChat(detail) {
    window.dispatchEvent(new CustomEvent('nexa:chat', { detail }));
  }

  function initChats() {
    const store = loadStore();
    // Bring over the single conversation saved by the previous version.
    try {
      const old = JSON.parse(localStorage.getItem(STORAGE_KEY));
      const messages = Array.isArray(old)
        ? old.filter((x) => x && ['user', 'assistant'].includes(x.role) && typeof x.content === 'string' && x.content.trim())
        : [];
      if (messages.length) {
        const chat = newChatRecord(messages);
        chat.title = chatTitle(messages);
        store.chats.unshift(chat);
        store.currentId = chat.id;
        writeStore(store);
      }
      localStorage.removeItem(STORAGE_KEY);
    } catch { /* nothing to bring over */ }

    currentChat = store.chats.find((x) => x.id === store.currentId) || newChatRecord();
    history = currentChat.messages;
  }

  function extractImagePrompt(text) {
    const trimmed = String(text || '').trim();
    if (/^\/image\s+/i.test(trimmed)) {
      return trimmed.replace(/^\/image\s+/i, '').trim();
    }
    if (/^\/image$/i.test(trimmed)) return '';

    // Avoid hijacking questions like "How do I generate an image in CSS?"
    if (/^(?:how|what|why|when|where|can you explain|help me understand|write code)\b/i.test(trimmed)) {
      return null;
    }

    const match = /^(?:please\s+)?(?:generate|create|make|draw|render)\s+(?:me\s+)?(?:an?\s+)?(?:ai\s+)?(?:image|picture|photo|illustration|artwork|logo)\s*(?:of|:|-|,)\s*(.+)$/i.exec(trimmed);
    if (match && match[1]?.trim()) {
      return match[1].trim();
    }

    const bareMatch = /^(?:please\s+)?(?:generate|create)\s+image\s*(?::|-)?\s*(.*)$/i.exec(trimmed);
    if (bareMatch) return bareMatch[1].trim();

    return null;
  }

  function extractSearchQuery(text) {
    const trimmed = String(text || '').trim();
    if (/^\/search\s+/i.test(trimmed)) {
      return trimmed.replace(/^\/search\s+/i, '').trim();
    }
    if (/^\/search$/i.test(trimmed)) return '';
    return null;
  }

  function providerFriendlyName(p) {
    if (p === 'elevenlabs') return 'ElevenLabs AI';
    if (p === 'openai') return 'OpenAI AI Voice';
    if (p === 'groq') return 'Groq Orpheus AI';
    return 'Browser fallback';
  }

  document.addEventListener('DOMContentLoaded', () => {
    const input = document.getElementById('userInput');
    const chatMessages = document.getElementById('chatMessages');
    const sendBtn = document.getElementById('sendButton');
    const micBtn = document.getElementById('microphoneButton');
    const cameraBtn = document.getElementById('cameraButton');
    const imageInput = document.getElementById('nexaImageInput');
    const voiceCallBtn = document.getElementById('nexaVoiceCallBtn');
    const webSearchToggle = document.getElementById('webSearchToggle');
    const resetBtn = document.getElementById('resetChatBtn');
    const statusEl = document.getElementById('toolStatus');
    const typingEl = document.getElementById('typingIndicator');
    const typingLabel = document.getElementById('typingLabel');
    const apiStatusDot = document.getElementById('apiStatusDot');
    const apiStatusSubtitle = document.getElementById('apiStatusSubtitle');
    const voiceEngineBadge = document.getElementById('voiceEngineBadge');

    // Attachment preview elements
    const attachPreview = document.getElementById('attachmentPreview');
    const attachThumb = document.getElementById('attachmentThumb');
    const attachName = document.getElementById('attachmentName');
    const attachMeta = document.getElementById('attachmentMeta');
    const attachRemove = document.getElementById('attachmentRemove');

    // Voice call overlay elements
    const overlay = document.getElementById('nexaVoiceOverlay');
    const overlayEngine = document.getElementById('voiceOverlayEngine');
    const voiceOrb = document.getElementById('voiceOrb');
    const voiceStatusText = document.getElementById('voiceStatusText');
    const voiceWaveform = document.getElementById('voiceWaveform');
    const voiceCaption = document.getElementById('voiceCaption');
    const voiceMuteBtn = document.getElementById('voiceMuteBtn');
    const voiceMuteLabel = document.getElementById('voiceMuteLabel');
    const voiceEndBtn = document.getElementById('voiceEndBtn');
    const voiceReconnectBtn = document.getElementById('voiceReconnectBtn');
    const voiceFooterNote = document.getElementById('voiceFooterNote');

    if (!input || !chatMessages || !sendBtn || !micBtn || !cameraBtn || !imageInput || !voiceCallBtn || !overlay) {
      return;
    }

    // Build dynamic blue waveform bars
    const waveBars = [];
    voiceWaveform.replaceChildren();
    for (let i = 0; i < WAVE_BAR_COUNT; i++) {
      const bar = document.createElement('span');
      bar.className = 'voice-wave-bar';
      voiceWaveform.appendChild(bar);
      waveBars.push(bar);
    }

    // Warm up browser voices list for fallback
    if ('speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
        window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();
      }
    }

    function setToolStatus(text, isError = false) {
      statusEl.textContent = text || '';
      statusEl.classList.toggle('error', Boolean(isError));
    }

    function setTyping(visible, label = 'NEXA is thinking...') {
      typingLabel.textContent = label;
      typingEl.classList.toggle('visible', Boolean(visible));
    }

    function scrollToBottom() {
      chatMessages.scrollTop = chatMessages.scrollHeight;
    }

    function updateVoiceBadges(usingFallback = false) {
      const isAi = serverStatus.ttsConfigured && !usingFallback;
      const label = isAi ? providerFriendlyName(serverStatus.ttsProvider) : 'Browser fallback';

      if (voiceEngineBadge) {
        voiceEngineBadge.hidden = false;
        voiceEngineBadge.textContent = isAi ? `AI Voice · ${serverStatus.ttsProvider}` : 'Browser voice fallback';
        voiceEngineBadge.classList.toggle('fallback', !isAi);
      }

      if (overlayEngine) {
        overlayEngine.textContent = isAi ? 'AI Voice' : 'Browser Fallback';
        overlayEngine.classList.toggle('fallback', !isAi);
      }

      if (voiceFooterNote) {
        voiceFooterNote.textContent = isAi
          ? `Powered by ${label} · Hands-free auto-listen active`
          : 'Using browser voice fallback · Set Groq/OpenAI/ElevenLabs TTS in .env for AI voice';
      }
    }

    async function fetchServerStatus() {
      try {
        const res = await fetch('/api/status', { cache: 'no-store' });
        if (!res.ok) throw new Error('Status check failed');
        const data = await res.json();
        serverStatus = { ...serverStatus, ...data };

        if (data.aiConfigured) {
          apiStatusDot?.classList.remove('warn');
          apiStatusDot?.setAttribute('title', `Connected via ${data.provider}`);
        } else {
          apiStatusDot?.classList.add('warn');
          apiStatusDot?.setAttribute('title', 'API key not configured yet');
        }
        if (apiStatusSubtitle) apiStatusSubtitle.textContent = 'Your personal AI assistant';
        updateVoiceBadges(false);
      } catch {
        apiStatusDot?.classList.add('warn');
        apiStatusDot?.setAttribute('title', 'Server unreachable');
        if (apiStatusSubtitle) apiStatusSubtitle.textContent = 'Your personal AI assistant';
      }
    }

    // --- Message Rendering ---
    function appendMessageRow(role, text, options = {}) {
      const row = document.createElement('div');
      row.className = `message-row ${role === 'user' ? 'user' : 'bot'}`;

      const bubble = document.createElement('div');
      bubble.className = `message ${role === 'user' ? 'user-message' : 'bot-message'}`;
      if (options.isError) bubble.classList.add('message-error');

      if (role === 'user') {
        bubble.textContent = text;
      } else {
        bubble.innerHTML = options.rawHtml || renderMarkdownSafe(text);
      }

      if (options.imageDataUrl) {
        const img = document.createElement('img');
        img.src = options.imageDataUrl;
        img.alt = role === 'user' ? 'Uploaded photo' : 'Generated image';
        img.className = role === 'user' ? 'nexa-preview-image' : 'nexa-generated-image';
        bubble.appendChild(img);
      }

      row.appendChild(bubble);

      // System 1: Per-message Read Aloud button for assistant messages
      if (role === 'bot' && !options.isError && !options.hideActions && stripTextForSpeech(text)) {
        const actions = document.createElement('div');
        actions.className = 'message-actions';

        const speakBtn = document.createElement('button');
        speakBtn.type = 'button';
        speakBtn.className = 'msg-action-btn';
        speakBtn.setAttribute('aria-label', 'Read response aloud');
        speakBtn.innerHTML = `${ICON_SPEAKER}<span>Read aloud</span>`;
        speakBtn.addEventListener('click', () => toggleReadAloud(text, speakBtn));
        actions.appendChild(speakBtn);
        actions.appendChild(actionButton('Copy', (btn) => copyText(text, btn)));

        if (options.meta) {
          const meta = document.createElement('span');
          meta.className = 'msg-meta';
          meta.textContent = options.meta;
          actions.appendChild(meta);
        }

        row.appendChild(actions);
      } else if (options.meta) {
        const actions = document.createElement('div');
        actions.className = 'message-actions';
        const meta = document.createElement('span');
        meta.className = 'msg-meta';
        meta.textContent = options.meta;
        actions.appendChild(meta);
        row.appendChild(actions);
      }

      chatMessages.appendChild(row);
      scrollToBottom();
      return { row, bubble };
    }

    function appendGeneratedImage(imageUrl, prompt) {
      const { bubble } = appendMessageRow('bot', `Generated image: ${prompt}`, {
        hideActions: true,
        meta: 'AI Image',
      });

      const img = document.createElement('img');
      img.src = imageUrl;
      img.alt = prompt;
      img.className = 'nexa-generated-image';
      bubble.appendChild(img);

      const btnRow = document.createElement('div');
      btnRow.className = 'generated-image-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'generated-image-btn';
      openBtn.textContent = 'Open image';
      openBtn.addEventListener('click', () => {
        if (imageUrl.startsWith('data:')) {
          const blobUrl = dataUrlToBlobUrl(imageUrl);
          if (blobUrl) {
            window.open(blobUrl, '_blank', 'noopener,noreferrer');
            setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
          }
        } else if (isSafeUrl(imageUrl)) {
          window.open(imageUrl, '_blank', 'noopener,noreferrer');
        }
      });

      const saveLink = document.createElement('a');
      saveLink.className = 'generated-image-btn';
      saveLink.href = imageUrl;
      saveLink.download = 'nexa-generated-image.png';
      saveLink.textContent = 'Save PNG';

      btnRow.appendChild(openBtn);
      btnRow.appendChild(saveLink);
      bubble.appendChild(btnRow);
      scrollToBottom();
    }

    function appendSearchResults(data) {
      const summary = data.answer?.trim() || `Here are web search results for "${data.query}":`;
      const { bubble } = appendMessageRow('bot', summary, { meta: 'Tavily web search' });

      if (Array.isArray(data.results) && data.results.length > 0) {
        const list = document.createElement('div');
        list.className = 'search-results-list';
        for (const item of data.results) {
          if (!isSafeUrl(item.url)) continue;
          const card = document.createElement('a');
          card.className = 'search-result-card';
          card.href = item.url;
          card.target = '_blank';
          card.rel = 'noopener noreferrer';

          const title = document.createElement('div');
          title.className = 'search-result-title';
          title.textContent = item.title || item.url;

          const urlEl = document.createElement('div');
          urlEl.className = 'search-result-url';
          urlEl.textContent = item.url;

          const snippet = document.createElement('div');
          snippet.className = 'search-result-snippet';
          snippet.textContent = item.content || '';

          card.appendChild(title);
          card.appendChild(urlEl);
          if (item.content) card.appendChild(snippet);
          list.appendChild(card);
        }
        bubble.appendChild(list);
      }
      scrollToBottom();
    }

    // --- Copy, regenerate and live typing ---
    function actionButton(label, onClick, className = '') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `msg-action-btn ${className}`.trim();
      btn.textContent = label;
      btn.addEventListener('click', () => onClick(btn));
      return btn;
    }

    async function copyText(text, btn) {
      let ok = true;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand('copy');
        area.remove();
      }
      btn.textContent = ok ? 'Copied ✓' : 'Copy failed';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    }

    // "Regenerate" appears only under the newest chat answer.
    function updateRegenerateButton() {
      chatMessages.querySelector('.regen-btn')?.remove();
      const last = history.at(-1);
      const question = history.at(-2);
      if (last?.role !== 'assistant' || last.kind === 'image' || last.kind === 'search' || question?.role !== 'user') return;
      // A photo from an earlier visit is gone, so that answer can't be redone.
      if (typeof question.content === 'string' && question.content.includes('[Photo attached]')) return;
      const actions = [...chatMessages.querySelectorAll('.message-row.bot .message-actions')].pop();
      actions?.appendChild(actionButton('Regenerate', regenerate, 'regen-btn'));
    }

    // Ask for an answer and show it word by word as it arrives.
    async function streamReply(messages) {
      const controller = new AbortController();
      replyController = controller;
      let row = null;
      let bubble = null;
      let answer = '';
      let provider = '';
      let finished = false;
      let timer = null;

      const draw = () => {
        timer = null;
        if (!row) return;
        const atBottom = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 80;
        bubble.innerHTML = renderMarkdownSafe(answer);
        if (atBottom) scrollToBottom();
      };

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages, mode: 'chat', stream: true }),
          signal: controller.signal,
        });
        const type = res.headers.get('content-type') || '';
        if (!res.ok || !type.includes('ndjson')) {
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.answer) throw new Error(data.error || 'NEXA could not respond.');
          return data;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const data = JSON.parse(line);
            if (data.error) throw new Error(data.error);
            if (data.done) { finished = true; provider = data.provider; }
            if (data.delta) {
              answer += data.delta;
              if (!row) {
                setTyping(false);
                ({ row, bubble } = appendMessageRow('bot', '', { hideActions: true }));
                row.classList.add('streaming');
              }
              timer = timer || setTimeout(draw, 50);
            }
          }
        }
        if (!finished) throw new Error('The connection was interrupted. Please try again.');
        return { answer: answer.trim(), provider };
      } finally {
        clearTimeout(timer);
        row?.remove();
        if (replyController === controller) replyController = null;
      }
    }

    async function regenerate() {
      if (chatBusy) return;
      stopReadAloud();
      const epoch = chatEpoch;
      const oldRow = [...chatMessages.querySelectorAll('.message-row.bot:not(.streaming)')].pop();
      setChatBusy(true);
      setToolStatus('');
      oldRow.hidden = true;
      setTyping(true, 'NEXA is trying again...');
      try {
        const data = await streamReply(sanitizeHistoryForApi(history.slice(0, -1)));
        if (epoch !== chatEpoch) return;
        history[history.length - 1] = { role: 'assistant', content: data.answer, kind: 'chat' };
        saveHistoryToStorage();
        oldRow.remove();
        appendMessageRow('bot', data.answer);
      } catch (err) {
        if (epoch !== chatEpoch) return;
        oldRow.hidden = false; // keep the previous answer
        setToolStatus(err.message || 'Could not regenerate.', true);
      } finally {
        if (epoch === chatEpoch) {
          setTyping(false);
          setChatBusy(false);
          updateRegenerateButton();
        }
      }
    }

    // --- Saved chats ---
    function renderChat() {
      chatMessages.replaceChildren();
      if (!history.length) {
        appendMessageRow('bot', WELCOME_TEXT, { hideActions: true });
        return;
      }
      for (const item of history) {
        appendMessageRow(item.role === 'user' ? 'user' : 'bot', compactMessage(item).content);
      }
      updateRegenerateButton();
    }

    // Stop anything still running before showing another chat.
    function leaveChat() {
      chatEpoch += 1;
      replyController?.abort();
      replyController = null;
      stopReadAloud();
      stopDictation();
      clearSelectedImage();
      setTyping(false);
      setChatBusy(false);
      setToolStatus('');
      input.value = '';
    }

    function showChat(chat) {
      leaveChat();
      currentChat = chat;
      history = chat.messages;
      const store = loadStore();
      store.currentId = chat.id;
      writeStore(store);
      renderChat();
      closeDrawer();
    }

    function openDrawer() {
      chatSearch.value = '';
      renderChatList();
      drawer.hidden = false;
      chatSearch.focus({ preventScroll: true });
    }

    function closeDrawer() {
      drawer.hidden = true;
    }

    function exportChat(chat) {
      const messages = chat.id === currentChat.id ? history : chat.messages;
      if (!messages.length) { setToolStatus('This chat is empty.', true); return; }
      const body = messages
        .map((m) => `## ${m.role === 'user' ? 'You' : 'NEXA'}\n\n${compactMessage(m).content}`)
        .join('\n\n');
      const url = URL.createObjectURL(new Blob([`# ${chat.title || 'NEXA chat'}\n\n${body}\n`], { type: 'text/markdown' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(chat.title || 'nexa-chat').replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 40) || 'nexa-chat'}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function moveChat(chat) {
      const name = window.prompt('Folder name (leave empty to remove from its folder):', chat.folder || '');
      if (name === null) return;
      const store = loadStore();
      const saved = store.chats.find((x) => x.id === chat.id);
      if (!saved) return;
      saved.folder = name.trim().slice(0, 30);
      saved.updated = Date.now();
      if (chat.id === currentChat.id) Object.assign(currentChat, { folder: saved.folder, updated: saved.updated });
      writeStore(store);
      announceChat(saved);
      renderChatList();
    }

    function deleteChat(chat) {
      if (!window.confirm(`Delete "${chat.title}"? This cannot be undone.`)) return;
      const store = loadStore();
      store.chats = store.chats.filter((x) => x.id !== chat.id);
      writeStore(store);
      announceChat({ id: chat.id, deleted: true, updated: Date.now() });
      if (chat.id === currentChat.id) {
        leaveChat();
        currentChat = newChatRecord();
        history = currentChat.messages;
        renderChat();
      }
      renderChatList();
    }

    function chatItem(chat) {
      const item = document.createElement('div');
      item.className = `chat-item${chat.id === currentChat.id ? ' current' : ''}`;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'chat-open';
      open.textContent = chat.title || 'New chat';
      open.addEventListener('click', () => (chat.id === currentChat.id ? closeDrawer() : showChat(chat)));
      item.appendChild(open);
      [['📁', 'Move to folder', moveChat], ['⬇', 'Export chat', exportChat], ['🗑', 'Delete chat', deleteChat]].forEach(([icon, label, run]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chat-tool';
        btn.textContent = icon;
        btn.title = label;
        btn.setAttribute('aria-label', `${label}: ${chat.title}`);
        btn.addEventListener('click', () => run(chat));
        item.appendChild(btn);
      });
      return item;
    }

    function renderChatList() {
      const query = chatSearch.value.trim().toLowerCase();
      const chats = loadStore().chats.filter((chat) => !query
        || chat.title.toLowerCase().includes(query)
        || chat.folder.toLowerCase().includes(query)
        || chat.messages.some((m) => String(m.content).toLowerCase().includes(query)));

      chatList.replaceChildren();
      if (!chats.length) {
        const empty = document.createElement('p');
        empty.className = 'chat-empty';
        empty.textContent = query ? 'No chats match your search.' : 'No saved chats yet.';
        chatList.appendChild(empty);
        return;
      }
      const folders = [...new Set(chats.map((x) => x.folder).filter(Boolean))].sort();
      for (const folder of folders) {
        const group = document.createElement('details');
        group.open = true;
        const heading = document.createElement('summary');
        heading.textContent = `📁 ${folder}`;
        group.appendChild(heading);
        chats.filter((x) => x.folder === folder).forEach((x) => group.appendChild(chatItem(x)));
        chatList.appendChild(group);
      }
      chats.filter((x) => !x.folder).forEach((x) => chatList.appendChild(chatItem(x)));
    }

    const drawer = document.getElementById('chatDrawer');
    const chatList = document.getElementById('chatList');
    const chatSearch = document.getElementById('chatSearch');
    document.getElementById('chatsButton').addEventListener('click', openDrawer);
    document.getElementById('drawerClose').addEventListener('click', closeDrawer);
    document.getElementById('drawerShade').addEventListener('click', closeDrawer);
    document.getElementById('drawerNew').addEventListener('click', () => resetChat());
    document.getElementById('drawerExport').addEventListener('click', () => exportChat(currentChat));
    chatSearch.addEventListener('input', renderChatList);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !drawer.hidden && !voiceCall.open) closeDrawer();
    });

    initChats();
    if (history.length) renderChat();

    // --- System 1: Read Aloud (Normal Chat TTS) ---
    function stopReadAloud() {
      readAloudSessionId += 1;
      if (readAloudController) {
        readAloudController.abort();
        readAloudController = null;
      }
      if (readAloudAudio) {
        try {
          readAloudAudio.pause();
          readAloudAudio.src = '';
        } catch { /* ignore */ }
        readAloudAudio = null;
      }
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      if (readAloudActiveBtn) {
        readAloudActiveBtn.classList.remove('playing');
        readAloudActiveBtn.innerHTML = `${ICON_SPEAKER}<span>Read aloud</span>`;
        readAloudActiveBtn.setAttribute('aria-label', 'Read response aloud');
        readAloudActiveBtn = null;
      }
    }

    function speakWithBrowser(text, shouldContinue) {
      return new Promise((resolve) => {
        if (!('speechSynthesis' in window) || !shouldContinue()) {
          resolve();
          return;
        }
        try {
          window.speechSynthesis.cancel();
          const utterance = new SpeechSynthesisUtterance(stripTextForSpeech(text));
          const voice = pickNaturalBrowserVoice();
          if (voice) utterance.voice = voice;
          utterance.rate = 1.02;
          utterance.pitch = 1.0;

          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          utterance.onend = finish;
          utterance.onerror = finish;
          window.speechSynthesis.speak(utterance);

          // Safety guard in case Chrome stalls speechSynthesis onend
          const maxWait = Math.min(45000, Math.max(4000, text.length * 110));
          setTimeout(finish, maxWait);
        } catch {
          resolve();
        }
      });
    }

    async function fetchTtsChunk(text, signal) {
      const res = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const err = new Error(errData.error || `TTS HTTP ${res.status}`);
        err.fallback = errData.fallback === 'browser';
        throw err;
      }

      const blob = await res.blob();
      return {
        blob,
        provider: res.headers.get('X-NEXA-TTS-Provider') || serverStatus.ttsProvider,
      };
    }

    async function toggleReadAloud(text, btn) {
      const wasSameBtn = readAloudActiveBtn === btn;
      stopReadAloud();
      if (wasSameBtn) return;

      if (voiceCall.open) {
        endVoiceCall();
      }

      const mySession = ++readAloudSessionId;
      const isCurrent = () => mySession === readAloudSessionId;

      readAloudActiveBtn = btn;
      btn.classList.add('playing');
      btn.innerHTML = `${ICON_STOP}<span>Stop</span>`;
      btn.setAttribute('aria-label', 'Stop reading aloud');

      const controller = new AbortController();
      readAloudController = controller;

      try {
        if (serverStatus.ttsConfigured) {
          const maxChunk = serverStatus.ttsMaxChunkChars || 180;
          const chunks = splitIntoSpeechChunks(text, maxChunk).slice(0, 12);

          for (const chunk of chunks) {
            if (!isCurrent()) return;
            const { blob } = await fetchTtsChunk(chunk, controller.signal);
            if (!isCurrent()) return;

            const url = URL.createObjectURL(blob);
            await new Promise((resolve) => {
              const audio = new Audio(url);
              readAloudAudio = audio;
              const done = () => {
                URL.revokeObjectURL(url);
                if (readAloudAudio === audio) readAloudAudio = null;
                resolve();
              };
              audio.onended = done;
              audio.onerror = done;
              audio.play().catch(done);
            });
          }
        } else {
          await speakWithBrowser(text, isCurrent);
        }
      } catch (err) {
        if (!isCurrent() || err.name === 'AbortError') return;
        updateVoiceBadges(true);
        setToolStatus('Cloud voice unavailable — using browser voice fallback.');
        await speakWithBrowser(text, isCurrent);
      } finally {
        if (isCurrent()) stopReadAloud();
      }
    }

    // --- System 1: Normal Chat Mic Dictation ---
    function stopDictation() {
      if (dictationRecognition) {
        try {
          dictationRecognition.onresult = null;
          dictationRecognition.onerror = null;
          dictationRecognition.onend = null;
          dictationRecognition.stop();
        } catch { /* ignore */ }
        dictationRecognition = null;
      }
      micBtn.classList.remove('recording');
      micBtn.setAttribute('aria-pressed', 'false');
      micBtn.title = 'Dictate message with microphone';
    }

    function toggleDictation() {
      if (voiceCall.open) return;

      if (dictationRecognition) {
        stopDictation();
        setToolStatus('');
        return;
      }

      const SpeechCtor = getSpeechRecognitionCtor();
      if (!SpeechCtor) {
        setToolStatus('Speech recognition is not supported in this browser. Try Chrome or Edge.', true);
        return;
      }

      const rec = new SpeechCtor();
      rec.lang = navigator.language || 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      dictationRecognition = rec;

      const baseText = input.value.trim();

      rec.onresult = (event) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0]?.transcript || '';
        }
        transcript = transcript.trim();
        if (transcript) {
          input.value = baseText ? `${baseText} ${transcript}` : transcript;
        }
      };

      rec.onerror = (event) => {
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          setToolStatus('Microphone permission denied. Allow mic access in browser settings.', true);
        } else if (event.error === 'audio-capture') {
          setToolStatus('No microphone found. Connect a mic and try again.', true);
        } else if (event.error !== 'aborted' && event.error !== 'no-speech') {
          setToolStatus(`Microphone error: ${event.error}.`, true);
        }
      };

      rec.onend = () => {
        if (dictationRecognition === rec) {
          stopDictation();
          if (statusEl.textContent === 'Listening for dictation...') setToolStatus('');
          input.focus();
        }
      };

      try {
        rec.start();
        micBtn.classList.add('recording');
        micBtn.setAttribute('aria-pressed', 'true');
        micBtn.title = 'Stop dictation';
        setToolStatus('Listening for dictation...');
      } catch {
        stopDictation();
        setToolStatus('Could not start microphone. Check browser permissions.', true);
      }
    }

    // --- Image Upload & Preview ---
    function clearSelectedImage() {
      selectedImage = null;
      imageInput.value = '';
      attachPreview.classList.remove('visible');
      attachThumb.removeAttribute('src');
    }

    cameraBtn.addEventListener('click', () => imageInput.click());
    attachRemove.addEventListener('click', () => {
      clearSelectedImage();
      setToolStatus('');
    });

    imageInput.addEventListener('change', async () => {
      const file = imageInput.files?.[0];
      if (!file) return;

      if (!/^image\/(jpeg|jpg|png|webp)$/i.test(file.type)) {
        setToolStatus('Unsupported file type. Choose a JPG, PNG, or WebP image.', true);
        imageInput.value = '';
        return;
      }

      if (file.size > MAX_IMAGE_INPUT_BYTES) {
        setToolStatus('Image is too large (max 8 MB before compression).', true);
        imageInput.value = '';
        return;
      }

      setToolStatus('Preparing photo...');
      try {
        const { dataUrl, sizeBytes } = await compressImageFile(file);
        selectedImage = { dataUrl, name: file.name, sizeBytes };
        attachThumb.src = dataUrl;
        attachName.textContent = file.name;
        attachMeta.textContent = `${formatBytes(sizeBytes)} · Ready to analyze`;
        attachPreview.classList.add('visible');
        setToolStatus('Photo ready. Ask a question or press Send.');
        input.focus();
      } catch (err) {
        clearSelectedImage();
        setToolStatus(err.message || 'Could not process that image.', true);
      }
    });

    // --- Web Search Toggle ---
    webSearchToggle?.addEventListener('click', () => {
      webSearchMode = !webSearchMode;
      webSearchToggle.classList.toggle('active', webSearchMode);
      webSearchToggle.setAttribute('aria-pressed', String(webSearchMode));
      input.placeholder = webSearchMode ? 'Search the web with Tavily...' : 'Message NEXA...';
      setToolStatus(
        webSearchMode
          ? (serverStatus.searchConfigured ? 'Web search mode on.' : '')
          : ''
      );
      input.focus();
    });

    // --- Send Message (Chat / Vision / Image Gen / Web Search) ---
    function setChatBusy(busy) {
      chatBusy = busy;
      sendBtn.disabled = busy;
      micBtn.disabled = busy;
      cameraBtn.disabled = busy;
    }

    async function sendMessage() {
      if (chatBusy) return;
      stopDictation();

      const text = input.value.trim();
      const imageObj = selectedImage;

      if (!text && !imageObj) return;

      setChatBusy(true);
      chatMessages.querySelector('.regen-btn')?.remove();
      const epoch = chatEpoch;
      input.value = '';
      clearSelectedImage();
      setToolStatus('');

      // 1. Web Search (/search or Search toggle)
      const explicitSearch = extractSearchQuery(text);
      if (!imageObj && (explicitSearch !== null || webSearchMode)) {
        const query = explicitSearch !== null ? explicitSearch : text;
        if (!query) {
          setToolStatus('Type a search query after /search.', true);
          setChatBusy(false);
          input.focus();
          return;
        }
        appendMessageRow('user', query);
        setTyping(true, 'Searching the web...');
        try {
          const res = await fetch('/api/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
          });
          const data = await res.json().catch(() => ({}));
          if (epoch !== chatEpoch) return;
          if (!res.ok) throw new Error(data.error || 'Web search failed.');
          appendSearchResults(data);
          const links = (data.results || []).filter((r) => isSafeUrl(r.url)).map((r) => `- [${r.title || r.url}](${r.url})`).join('\n');
          history.push({ role: 'user', content: query });
          history.push({ role: 'assistant', content: `${data.answer || 'Web results:'}\n\n${links}`.slice(0, 6000), kind: 'search' });
          saveHistoryToStorage();
        } catch (err) {
          if (epoch !== chatEpoch) return;
          appendMessageRow('bot', err.message || 'Web search failed.', { isError: true });
          setToolStatus(err.message || 'Web search failed.', true);
        } finally {
          if (epoch === chatEpoch) {
            setTyping(false);
            setChatBusy(false);
            updateRegenerateButton();
            input.focus();
          }
        }
        return;
      }

      // 2. AI Image Generation (/image or "generate an image of...")
      const imagePrompt = !imageObj ? extractImagePrompt(text) : null;
      if (imagePrompt !== null) {
        if (!imagePrompt) {
          appendMessageRow('bot', 'Describe the image you want NEXA to create. Example: `/image futuristic blue cyberpunk city`', { isError: true });
          setChatBusy(false);
          input.focus();
          return;
        }
        appendMessageRow('user', text);
        setTyping(true, 'Generating image...');
        try {
          const res = await fetch('/api/generate-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: imagePrompt }),
          });
          const data = await res.json().catch(() => ({}));
          if (epoch !== chatEpoch) return;
          if (!res.ok) throw new Error(data.error || 'Image generation failed.');
          appendGeneratedImage(data.image, imagePrompt);
          history.push({ role: 'user', content: text });
          history.push({ role: 'assistant', content: `Generated an image: ${imagePrompt} (pictures are not saved)`, kind: 'image' });
          saveHistoryToStorage();
        } catch (err) {
          if (epoch !== chatEpoch) return;
          appendMessageRow('bot', err.message || 'Image generation failed.', { isError: true });
          setToolStatus(err.message || 'Image generation failed.', true);
        } finally {
          if (epoch === chatEpoch) {
            setTyping(false);
            setChatBusy(false);
            updateRegenerateButton();
            input.focus();
          }
        }
        return;
      }

      // 3. Normal Chat or Vision Analysis
      const displayUserText = text || 'Please analyze this photo.';
      appendMessageRow('user', displayUserText, imageObj ? { imageDataUrl: imageObj.dataUrl } : {});
      setTyping(true, imageObj ? 'NEXA is analyzing your photo...' : 'NEXA is thinking...');

      const userMessage = imageObj
        ? {
            role: 'user',
            content: [
              { type: 'text', text: displayUserText },
              { type: 'image_url', image_url: { url: imageObj.dataUrl } },
            ],
          }
        : { role: 'user', content: displayUserText };

      const payloadMessages = sanitizeHistoryForApi([...history, userMessage]);

      try {
        const data = await streamReply(payloadMessages);
        if (epoch !== chatEpoch) return;

        history.push(userMessage);
        history.push({ role: 'assistant', content: data.answer, kind: 'chat' });
        if (history.length > MAX_HISTORY_MESSAGES) {
          history = history.slice(-MAX_HISTORY_MESSAGES);
        }
        saveHistoryToStorage();

        appendMessageRow('bot', data.answer, {
          meta: imageObj ? 'Vision' : '',
        });
      } catch (err) {
        if (epoch !== chatEpoch) return;
        appendMessageRow('bot', err.message || 'Something went wrong. Please try again.', { isError: true });
        setToolStatus(err.message || 'Request failed.', true);
      } finally {
        if (epoch === chatEpoch) {
          setTyping(false);
          setChatBusy(false);
          updateRegenerateButton();
          input.focus();
        }
      }
    }

    // --- New chat (earlier chats stay in the sidebar) ---
    function resetChat() {
      if (voiceCall.open) endVoiceCall();
      leaveChat();
      currentChat = newChatRecord();
      history = currentChat.messages;
      const store = loadStore();
      store.currentId = currentChat.id;
      writeStore(store);
      renderChat();
      closeDrawer();
      input.focus();
    }

    // =====================================================================
    // SYSTEM 2 — FULL-SCREEN REAL SPEAK-TO-SPEAK VOICE CALL ENGINE
    // =====================================================================
    function setVoiceState(newState, statusText, captionText) {
      voiceCall.state = newState;
      overlay.dataset.state = newState;
      if (typeof statusText === 'string') voiceStatusText.textContent = statusText;
      if (typeof captionText === 'string') voiceCaption.textContent = captionText;
    }

    function setVoiceCaptionRich(label, text) {
      voiceCaption.replaceChildren();
      if (label) {
        const strong = document.createElement('strong');
        strong.textContent = `${label}: `;
        voiceCaption.appendChild(strong);
      }
      voiceCaption.appendChild(document.createTextNode(text || ''));
    }

    function ensureAudioContext() {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!voiceCall.audioContext || voiceCall.audioContext.state === 'closed') {
        voiceCall.audioContext = new AudioCtx();
      }
      if (voiceCall.audioContext.state === 'suspended') {
        voiceCall.audioContext.resume().catch(() => {});
      }
      return voiceCall.audioContext;
    }

    function connectMicAnalyser(stream) {
      const ctx = ensureAudioContext();
      if (!ctx || !stream) return;
      try {
        if (voiceCall.micSource) {
          voiceCall.micSource.disconnect();
        }
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        const source = ctx.createMediaStreamSource(stream);
        source.connect(analyser);
        voiceCall.micSource = source;
        voiceCall.micAnalyser = analyser;
      } catch {
        voiceCall.micAnalyser = null;
      }
    }

    function stopMicStream() {
      if (voiceCall.micSource) {
        try { voiceCall.micSource.disconnect(); } catch { /* ignore */ }
        voiceCall.micSource = null;
      }
      voiceCall.micAnalyser = null;
      if (voiceCall.mediaStream) {
        for (const track of voiceCall.mediaStream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
        voiceCall.mediaStream = null;
      }
    }

    function stopVoiceRecognition() {
      if (voiceCall.silenceTimer) {
        clearTimeout(voiceCall.silenceTimer);
        voiceCall.silenceTimer = null;
      }
      if (voiceCall.restartTimer) {
        clearTimeout(voiceCall.restartTimer);
        voiceCall.restartTimer = null;
      }
      voiceCall.recognitionActive = false;
      if (voiceCall.recognition) {
        const rec = voiceCall.recognition;
        voiceCall.recognition = null;
        try {
          rec.onresult = null;
          rec.onerror = null;
          rec.onend = null;
          rec.onstart = null;
          rec.abort();
        } catch { /* ignore */ }
      }
    }

    function stopVoicePlayback() {
      if (voiceCall.ttsAbortController) {
        voiceCall.ttsAbortController.abort();
        voiceCall.ttsAbortController = null;
      }
      if (voiceCall.playbackSource) {
        try { voiceCall.playbackSource.disconnect(); } catch { /* ignore */ }
        voiceCall.playbackSource = null;
      }
      voiceCall.playbackAnalyser = null;
      if (voiceCall.playbackAudio) {
        try {
          voiceCall.playbackAudio.pause();
          voiceCall.playbackAudio.src = '';
        } catch { /* ignore */ }
        voiceCall.playbackAudio = null;
      }
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    }

    function startWaveLoop() {
      if (voiceCall.rafId) cancelAnimationFrame(voiceCall.rafId);

      const dataBuf = new Uint8Array(32);

      const tick = (now) => {
        if (!voiceCall.open) {
          voiceCall.rafId = null;
          return;
        }

        const state = voiceCall.state;
        const center = (WAVE_BAR_COUNT - 1) / 2;

        if (state === 'listening') {
          let hasEnergy = false;
          let avg = 0;

          if (voiceCall.micAnalyser) {
            voiceCall.micAnalyser.getByteFrequencyData(dataBuf);
            let sum = 0;
            for (let i = 0; i < dataBuf.length; i++) sum += dataBuf[i];
            avg = sum / dataBuf.length / 255;
            hasEnergy = avg > 0.035;
          }

          for (let i = 0; i < WAVE_BAR_COUNT; i++) {
            const dist = Math.abs(i - center) / center;
            const envelope = 1 - dist * 0.55;
            let heightPx;
            if (hasEnergy) {
              const binIdx = Math.min(dataBuf.length - 1, Math.floor((Math.abs(i - center) / center) * 14) + 1);
              const val = dataBuf[binIdx] / 255;
              heightPx = 10 + val * 58 * envelope;
            } else {
              // Subtle calm alive idle wave when waiting for user to speak
              const breath = 0.5 + 0.5 * Math.sin(now * 0.0036 - i * 0.48);
              heightPx = 10 + breath * 22 * envelope;
            }
            waveBars[i].style.height = `${Math.round(heightPx)}px`;
          }
          voiceOrb.style.setProperty('--orb-scale', (1 + Math.min(0.11, avg * 0.25)).toFixed(3));
        } else if (state === 'speaking') {
          let avg = 0;
          let useReal = false;

          if (voiceCall.playbackAnalyser) {
            voiceCall.playbackAnalyser.getByteFrequencyData(dataBuf);
            let sum = 0;
            for (let i = 0; i < dataBuf.length; i++) sum += dataBuf[i];
            avg = sum / dataBuf.length / 255;
            useReal = avg > 0.015;
          }

          voiceCall.speakPhase += 0.095;
          for (let i = 0; i < WAVE_BAR_COUNT; i++) {
            const dist = Math.abs(i - center) / center;
            const envelope = 1 - dist * 0.42;
            let heightPx;
            if (useReal) {
              const binIdx = Math.min(dataBuf.length - 1, Math.floor(dist * 16) + 1);
              const val = dataBuf[binIdx] / 255;
              heightPx = 12 + val * 60 * envelope;
            } else {
              // Smooth rhythmic speech cadence animation (used for browser speechSynthesis fallback)
              const w1 = Math.sin(voiceCall.speakPhase * 1.4 + i * 0.65);
              const w2 = Math.cos(voiceCall.speakPhase * 0.85 - i * 0.38);
              const level = Math.abs(w1 * 0.6 + w2 * 0.4);
              heightPx = 12 + level * 52 * envelope;
            }
            waveBars[i].style.height = `${Math.round(heightPx)}px`;
          }
          const scale = useReal ? 1 + Math.min(0.13, avg * 0.32) : 1 + 0.04 * (0.5 + 0.5 * Math.sin(voiceCall.speakPhase));
          voiceOrb.style.setProperty('--orb-scale', scale.toFixed(3));
        } else if (state === 'connecting') {
          for (let i = 0; i < WAVE_BAR_COUNT; i++) {
            const dist = Math.abs(i - center) / center;
            const wave = 0.5 + 0.5 * Math.sin(now * 0.004 - dist * 2.8);
            waveBars[i].style.height = `${Math.round(9 + wave * 16)}px`;
          }
          voiceOrb.style.setProperty('--orb-scale', '1');
        } else {
          voiceOrb.style.setProperty('--orb-scale', '1');
        }

        voiceCall.rafId = requestAnimationFrame(tick);
      };

      voiceCall.rafId = requestAnimationFrame(tick);
    }

    function stopWaveLoop() {
      if (voiceCall.rafId) {
        cancelAnimationFrame(voiceCall.rafId);
        voiceCall.rafId = null;
      }
      voiceOrb.style.setProperty('--orb-scale', '1');
    }

    async function ensureMicrophoneAccess(sessionId) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(new Error('Microphone API is unavailable in this browser or context. Use HTTPS or localhost in Chrome/Edge.'), { code: 'UNSUPPORTED_MIC' });
      }
      const existingLive = voiceCall.mediaStream?.getAudioTracks().some((t) => t.readyState === 'live');
      if (existingLive) {
        voiceCall.mediaStream.getAudioTracks().forEach((t) => { t.enabled = !voiceCall.muted; });
        return voiceCall.mediaStream;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (sessionId !== voiceCall.sessionId || !voiceCall.open) {
        stream.getTracks().forEach((t) => t.stop());
        return null;
      }

      // Android cannot share the microphone between this page and Google's speech
      // service. Keep only the permission and leave the microphone to recognition.
      if (/Android/i.test(navigator.userAgent)) {
        stream.getTracks().forEach((t) => t.stop());
        return stream;
      }

      voiceCall.mediaStream = stream;
      stream.getAudioTracks().forEach((t) => { t.enabled = !voiceCall.muted; });
      connectMicAnalyser(stream);
      return stream;
    }

    function scheduleListenResume(sessionId, delayMs = 280) {
      if (voiceCall.restartTimer) clearTimeout(voiceCall.restartTimer);
      voiceCall.restartTimer = setTimeout(() => {
        voiceCall.restartTimer = null;
        if (!voiceCall.open || voiceCall.muted || sessionId !== voiceCall.sessionId) return;
        startVoiceListening(sessionId);
      }, delayMs);
    }

    function startVoiceListening(sessionId) {
      if (!voiceCall.open || voiceCall.muted || sessionId !== voiceCall.sessionId) return;

      const SpeechCtor = getSpeechRecognitionCtor();
      if (!SpeechCtor) {
        setVoiceState(
          'error',
          'Browser speech recognition unavailable',
          'Please open NEXA in the latest Chrome or Edge on HTTPS / localhost for hands-free voice calls.'
        );
        return;
      }

      // Prevent duplicate recognition sessions
      stopVoiceRecognition();
      voiceCall.pendingTranscript = '';

      if (voiceCall.mediaStream) {
        voiceCall.mediaStream.getAudioTracks().forEach((t) => { t.enabled = true; });
      }

      const rec = new SpeechCtor();
      rec.lang = navigator.language || 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      voiceCall.recognition = rec;

      let committed = false;

      const commitTranscript = (rawText) => {
        if (committed) return;
        const cleaned = String(rawText || '').trim();
        if (!cleaned) return;
        committed = true;
        stopVoiceRecognition();
        if (!voiceCall.open || voiceCall.muted || sessionId !== voiceCall.sessionId) return;
        processVoiceTurn(cleaned, sessionId);
      };

      rec.onstart = () => {
        if (sessionId !== voiceCall.sessionId || voiceCall.recognition !== rec) return;
        voiceCall.recognitionActive = true;
        setVoiceState('listening', 'Listening...', 'Speak naturally. NEXA is listening.');
      };

      rec.onresult = (event) => {
        if (sessionId !== voiceCall.sessionId || voiceCall.muted || committed) return;

        let interim = '';
        let finalText = '';
        for (let i = 0; i < event.results.length; i++) {
          const piece = event.results[i][0]?.transcript || '';
          if (event.results[i].isFinal) {
            finalText += piece;
          } else {
            interim += piece;
          }
        }

        const combined = `${finalText} ${interim}`.trim();
        if (combined) {
          voiceCall.pendingTranscript = combined;
          setVoiceCaptionRich('You', combined);
        }

        if (voiceCall.silenceTimer) clearTimeout(voiceCall.silenceTimer);
        if (finalText.trim()) {
          voiceCall.silenceTimer = setTimeout(() => commitTranscript(combined), 260);
        } else if (combined) {
          // Commit if user pauses naturally during interim recognition
          voiceCall.silenceTimer = setTimeout(() => commitTranscript(combined), SPEECH_SILENCE_MS);
        }
      };

      rec.onerror = (event) => {
        if (sessionId !== voiceCall.sessionId || voiceCall.recognition !== rec) return;
        const code = event.error;

        if (code === 'no-speech' || code === 'aborted') {
          return;
        }
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          stopVoiceRecognition();
          setVoiceState(
            'error',
            'Microphone permission denied',
            'Allow microphone access in your browser address bar, then press Reconnect.'
          );
          return;
        }
        if (code === 'audio-capture') {
          stopVoiceRecognition();
          setVoiceState(
            'error',
            'No microphone detected',
            'Connect a working microphone and press Reconnect.'
          );
          return;
        }
        if (code === 'network') {
          stopVoiceRecognition();
          setVoiceState(
            'error',
            'Speech service disconnected',
            'Check your internet connection and press Reconnect.'
          );
          return;
        }
        stopVoiceRecognition();
        setVoiceState('error', `Microphone issue (${code})`, 'Press Reconnect to try again.');
      };

      rec.onend = () => {
        if (sessionId !== voiceCall.sessionId || voiceCall.recognition !== rec) return;
        voiceCall.recognitionActive = false;
        voiceCall.recognition = null;

        if (committed || voiceCall.muted || !voiceCall.open || voiceCall.state === 'error') {
          return;
        }

        if (voiceCall.pendingTranscript.trim()) {
          commitTranscript(voiceCall.pendingTranscript);
          return;
        }

        // Harmless silence end — auto-resume listening cleanly
        if (voiceCall.state === 'listening' || voiceCall.state === 'connecting') {
          scheduleListenResume(sessionId, 220);
        }
      };

      try {
        setVoiceState('listening', 'Listening...', 'Speak naturally. NEXA is listening.');
        rec.start();
      } catch (err) {
        if (err?.name === 'InvalidStateError') {
          scheduleListenResume(sessionId, 300);
        } else {
          setVoiceState('error', 'Could not start microphone', 'Press Reconnect to restart voice recognition.');
        }
      }
    }

    async function playAudioBlobWithAnalyser(blob, sessionId) {
      return new Promise((resolve) => {
        if (sessionId !== voiceCall.sessionId || !voiceCall.open) {
          resolve();
          return;
        }
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        voiceCall.playbackAudio = audio;

        try {
          const ctx = ensureAudioContext();
          if (ctx) {
            const src = ctx.createMediaElementSource(audio);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 64;
            analyser.smoothingTimeConstant = 0.72;
            src.connect(analyser);
            analyser.connect(ctx.destination);
            voiceCall.playbackSource = src;
            voiceCall.playbackAnalyser = analyser;
          }
        } catch {
          voiceCall.playbackAnalyser = null;
        }

        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          URL.revokeObjectURL(url);
          if (voiceCall.playbackSource) {
            try { voiceCall.playbackSource.disconnect(); } catch { /* ignore */ }
            voiceCall.playbackSource = null;
          }
          voiceCall.playbackAnalyser = null;
          if (voiceCall.playbackAudio === audio) voiceCall.playbackAudio = null;
          resolve();
        };

        audio.onended = finish;
        audio.onerror = finish;
        audio.play().catch(finish);
      });
    }

    async function speakVoiceReply(text, sessionId) {
      const isCurrent = () => sessionId === voiceCall.sessionId && voiceCall.open;
      if (!isCurrent()) return;

      setVoiceState('speaking', 'NEXA is speaking...', '');
      setVoiceCaptionRich('NEXA', text);

      if (serverStatus.ttsConfigured && !voiceCall.usingFallbackVoice) {
        const controller = new AbortController();
        voiceCall.ttsAbortController = controller;

        try {
          const maxChunk = serverStatus.ttsMaxChunkChars || 180;
          const chunks = splitIntoSpeechChunks(text, maxChunk).slice(0, 10);
          if (!chunks.length) return;

          // Pre-fetch next chunk while current chunk plays for zero dead air!
          let nextPromise = fetchTtsChunk(chunks[0], controller.signal);

          for (let i = 0; i < chunks.length; i++) {
            if (!isCurrent()) return;
            const currentAudio = await nextPromise;
            if (!isCurrent()) return;

            if (i + 1 < chunks.length) {
              nextPromise = fetchTtsChunk(chunks[i + 1], controller.signal).catch((err) => ({ error: err }));
            }

            if (currentAudio?.error) throw currentAudio.error;
            await playAudioBlobWithAnalyser(currentAudio.blob, sessionId);
          }
          return;
        } catch (err) {
          if (!isCurrent() || err.name === 'AbortError') return;
          // Clearly indicate fallback instead of pretending it's AI voice
          voiceCall.usingFallbackVoice = true;
          updateVoiceBadges(true);
        } finally {
          if (voiceCall.ttsAbortController === controller) voiceCall.ttsAbortController = null;
        }
      }

      // Browser speechSynthesis fallback (honestly badged as fallback)
      voiceCall.playbackAnalyser = null;
      await speakWithBrowser(text, isCurrent);
    }

    async function processVoiceTurn(transcript, sessionId) {
      if (!voiceCall.open || sessionId !== voiceCall.sessionId) return;

      voiceCall.lastUserTranscript = transcript;
      setVoiceState('thinking', 'Thinking...', '');
      setVoiceCaptionRich('You', transcript);

      const userMessage = { role: 'user', content: transcript };
      const payloadMessages = sanitizeHistoryForApi([...history, userMessage]);

      const controller = new AbortController();
      voiceCall.abortController = controller;

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: payloadMessages, mode: 'voice' }),
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (sessionId !== voiceCall.sessionId || !voiceCall.open) return;

        if (!res.ok) {
          throw new Error(data.error || 'Could not reach NEXA AI.');
        }

        const answer = String(data.answer || '').trim();
        if (!answer) throw new Error('NEXA returned an empty response.');

        // Save into shared conversation history and main chat UI
        history.push(userMessage);
        history.push({ role: 'assistant', content: answer, kind: 'chat' });
        if (history.length > MAX_HISTORY_MESSAGES) {
          history = history.slice(-MAX_HISTORY_MESSAGES);
        }
        saveHistoryToStorage();

        appendMessageRow('user', transcript, { meta: 'Voice' });
        appendMessageRow('bot', answer, { meta: 'Voice' });
        updateRegenerateButton();

        voiceCall.lastAssistantReply = answer;
        await speakVoiceReply(answer, sessionId);

        if (sessionId !== voiceCall.sessionId || !voiceCall.open) return;
        if (voiceCall.muted) {
          setVoiceState('muted', 'Microphone muted.', 'Tap Unmute to continue speaking.');
          return;
        }

        // Automatically listen again!
        scheduleListenResume(sessionId, 260);
      } catch (err) {
        if (sessionId !== voiceCall.sessionId || !voiceCall.open || err.name === 'AbortError') return;
        setVoiceState('error', 'Could not get AI response', err.message || 'Press Reconnect to continue.');
      } finally {
        if (voiceCall.abortController === controller) {
          voiceCall.abortController = null;
        }
      }
    }

    function updateMuteButtonUI() {
      voiceMuteBtn.classList.toggle('active', voiceCall.muted);
      voiceMuteBtn.setAttribute('aria-pressed', String(voiceCall.muted));
      voiceMuteBtn.setAttribute('aria-label', voiceCall.muted ? 'Unmute microphone' : 'Mute microphone');
      voiceMuteIcon.outerHTML = voiceCall.muted
        ? ICON_MIC_OFF.replace('<svg ', '<svg id="voiceMuteIcon" ')
        : ICON_MIC.replace('<svg ', '<svg id="voiceMuteIcon" ');
      voiceMuteLabel.textContent = voiceCall.muted ? 'Unmute' : 'Mute';
    }

    async function startVoiceCall() {
      stopReadAloud();
      stopDictation();

      if (voiceCall.open) return;

      const sessionId = ++voiceCall.sessionId;
      voiceCall.open = true;
      voiceCall.muted = false;
      voiceCall.usingFallbackVoice = false;
      voiceCall.pendingTranscript = '';

      // Refresh mute button icon safely without stale reference
      const muteIconEl = document.getElementById('voiceMuteIcon');
      if (muteIconEl) muteIconEl.outerHTML = ICON_MIC.replace('<svg ', '<svg id="voiceMuteIcon" ');
      voiceMuteBtn.classList.remove('active');
      voiceMuteBtn.setAttribute('aria-pressed', 'false');
      voiceMuteBtn.setAttribute('aria-label', 'Mute microphone');
      voiceMuteLabel.textContent = 'Mute';

      overlay.hidden = false;
      // Trigger CSS transition on next frame
      requestAnimationFrame(() => overlay.classList.add('open'));

      updateVoiceBadges(false);
      setVoiceState('connecting', 'Connecting...', 'Preparing microphone and voice session...');
      startWaveLoop();

      // Unlock Web Audio inside user gesture
      ensureAudioContext();

      // Check speech recognition first
      if (!getSpeechRecognitionCtor()) {
        setVoiceState(
          'error',
          'Browser speech recognition unavailable',
          'Full hands-free voice calls require Chrome or Edge over HTTPS or localhost.'
        );
        return;
      }

      try {
        const stream = await ensureMicrophoneAccess(sessionId);
        if (!stream || sessionId !== voiceCall.sessionId || !voiceCall.open) return;
        startVoiceListening(sessionId);
      } catch (err) {
        if (sessionId !== voiceCall.sessionId || !voiceCall.open) return;
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
          setVoiceState(
            'error',
            'Microphone permission denied',
            'Allow microphone access in your browser settings, then press Reconnect.'
          );
        } else if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
          setVoiceState(
            'error',
            'No microphone found',
            'Connect a microphone to your device and press Reconnect.'
          );
        } else {
          setVoiceState(
            'error',
            'Could not access microphone',
            err.message || 'Check your browser microphone settings and press Reconnect.'
          );
        }
      }
    }

    function toggleVoiceMute() {
      if (!voiceCall.open) return;
      voiceCall.muted = !voiceCall.muted;

      const iconEl = document.getElementById('voiceMuteIcon');
      if (iconEl) {
        iconEl.outerHTML = (voiceCall.muted ? ICON_MIC_OFF : ICON_MIC).replace('<svg ', '<svg id="voiceMuteIcon" ');
      }
      voiceMuteBtn.classList.toggle('active', voiceCall.muted);
      voiceMuteBtn.setAttribute('aria-pressed', String(voiceCall.muted));
      voiceMuteBtn.setAttribute('aria-label', voiceCall.muted ? 'Unmute microphone' : 'Mute microphone');
      voiceMuteLabel.textContent = voiceCall.muted ? 'Unmute' : 'Mute';

      if (voiceCall.muted) {
        stopVoiceRecognition();
        if (voiceCall.mediaStream) {
          voiceCall.mediaStream.getAudioTracks().forEach((t) => { t.enabled = false; });
        }
        setVoiceState('muted', 'Microphone muted.', 'Tap Unmute whenever you are ready to speak.');
      } else {
        if (voiceCall.mediaStream) {
          voiceCall.mediaStream.getAudioTracks().forEach((t) => { t.enabled = true; });
        }
        if (voiceCall.state !== 'thinking' && voiceCall.state !== 'speaking') {
          startVoiceListening(voiceCall.sessionId);
        }
      }
    }

    async function reconnectVoiceCall() {
      if (!voiceCall.open) return;

      const sessionId = ++voiceCall.sessionId;
      if (voiceCall.abortController) {
        voiceCall.abortController.abort();
        voiceCall.abortController = null;
      }
      stopVoiceRecognition();
      stopVoicePlayback();
      voiceCall.muted = false;
      voiceCall.usingFallbackVoice = false;

      const iconEl = document.getElementById('voiceMuteIcon');
      if (iconEl) iconEl.outerHTML = ICON_MIC.replace('<svg ', '<svg id="voiceMuteIcon" ');
      voiceMuteBtn.classList.remove('active');
      voiceMuteBtn.setAttribute('aria-pressed', 'false');
      voiceMuteBtn.setAttribute('aria-label', 'Mute microphone');
      voiceMuteLabel.textContent = 'Mute';

      updateVoiceBadges(false);
      setVoiceState('connecting', 'Connecting...', 'Restarting microphone...');
      ensureAudioContext();

      try {
        const stream = await ensureMicrophoneAccess(sessionId);
        if (!stream || sessionId !== voiceCall.sessionId || !voiceCall.open) return;
        startVoiceListening(sessionId);
      } catch (err) {
        if (sessionId !== voiceCall.sessionId || !voiceCall.open) return;
        setVoiceState(
          'error',
          'Reconnect failed',
          err?.name === 'NotAllowedError'
            ? 'Microphone permission is still blocked. Enable it in browser settings.'
            : (err?.message || 'Could not restart microphone.')
        );
      }
    }

    function endVoiceCall() {
      voiceCall.sessionId += 1;
      voiceCall.open = false;
      voiceCall.muted = false;

      if (voiceCall.abortController) {
        voiceCall.abortController.abort();
        voiceCall.abortController = null;
      }
      stopVoiceRecognition();
      stopVoicePlayback();
      stopMicStream();
      stopWaveLoop();

      if (voiceCall.audioContext && voiceCall.audioContext.state !== 'closed') {
        voiceCall.audioContext.close().catch(() => {});
        voiceCall.audioContext = null;
      }

      overlay.classList.remove('open');
      overlay.dataset.state = 'idle';
      setTimeout(() => {
        if (!voiceCall.open) overlay.hidden = true;
      }, 260);
      input.focus();
    }

    // --- Event Bindings (Single listener per control, NO duplicates!) ---
    sendBtn.addEventListener('click', sendMessage);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendMessage();
      }
    });
    micBtn.addEventListener('click', toggleDictation);
    resetBtn?.addEventListener('click', resetChat);
    voiceCallBtn.addEventListener('click', startVoiceCall);
    voiceMuteBtn.addEventListener('click', toggleVoiceMute);
    voiceEndBtn.addEventListener('click', endVoiceCall);
    voiceReconnectBtn.addEventListener('click', reconnectVoiceCall);

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && voiceCall.open) {
        event.preventDefault();
        endVoiceCall();
      }
    });

    window.addEventListener('beforeunload', () => {
      if (voiceCall.open) endVoiceCall();
      stopReadAloud();
      stopDictation();
    });

    // Clean globals for compatibility
    window.sendMessage = sendMessage;
    window.resetChat = resetChat;

    // --- Account sync (used by the sign-in script in web2) ---
    function startBlankChat() {
      leaveChat();
      currentChat = newChatRecord();
      history = currentChat.messages;
      renderChat();
    }

    window.NexaSync = {
      chats: () => loadStore().chats,
      owner: () => loadStore().owner || '',
      setOwner(uid) {
        const store = loadStore();
        store.owner = uid;
        writeStore(store);
      },
      // Forget this browser's copy, for sign-out or a change of account.
      clear() {
        writeStore({ chats: [], currentId: '' });
        if (voiceCall.open) endVoiceCall();
        startBlankChat();
        renderChatList();
      },
      // Apply chats that arrived from the account. The newer copy wins.
      merge(remote) {
        const store = loadStore();
        let replaced = null;
        let removedCurrent = false;
        for (const item of remote) {
          const isCurrent = item.id === currentChat.id;
          if (isCurrent && (chatBusy || voiceCall.open)) continue;
          const local = store.chats.find((x) => x.id === item.id);
          if (item.deleted) {
            if (local && local.updated <= item.updated) {
              store.chats = store.chats.filter((x) => x.id !== item.id);
              if (isCurrent) removedCurrent = true;
            }
          } else if (!local || item.updated > local.updated) {
            const messages = (Array.isArray(item.messages) ? item.messages : [])
              .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string');
            const chat = {
              id: item.id,
              title: String(item.title || ''),
              folder: String(item.folder || ''),
              updated: Number(item.updated) || 0,
              messages
            };
            store.chats = [chat, ...store.chats.filter((x) => x.id !== chat.id)];
            if (isCurrent) replaced = { ...chat, messages: [...messages] };
          }
        }
        writeStore(store);
        if (removedCurrent) startBlankChat();
        if (replaced) {
          currentChat = replaced;
          history = replaced.messages;
          renderChat();
        }
        if (!drawer.hidden) renderChatList();
      }
    };
    window.dispatchEvent(new Event('nexa:ready'));

    // Fetch backend config status on load
    fetchServerStatus();
  });
})();
