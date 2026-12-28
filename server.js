const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');
const fetch = require('node-fetch');

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('FATAL: FIREBASE_SERVICE_ACCOUNT env var is missing.');
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
});

const db = admin.firestore();
const app = express();
app.set('trust proxy', 1);

app.use(helmet());
// Raised to 6mb to support up to 3 compressed base64 images + extracted PDF/code text
app.use(express.json({ limit: '6mb' }));

function logEvent(event, meta = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...meta }));
}

app.get('/', (req, res) => {
  res.json({
    status: 'Aultron AI Backend running',
    version: '5.0-web-search',
    engines: {
      fast: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
      webSearch: 'groq-browser-search',
      vision: process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
      think: process.env.NVIDIA_API_KEY ? (process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b') : 'groq-fallback',
      imagine: (process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN) ? 'cloudflare-flux' : 'not-configured'
    },
    costs: { chat: 1, imagine: 5 },
    plans: { free: 20, pro: 30, max: 50, extender: '+10 (24h)' }
  });
});

const ALLOWED_ORIGINS = [
  'https://aultron.vercel.app',
  'https://ayaangond123-hash.github.io',
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:5500', 'http://127.0.0.1:5500'] : [])
];

app.use(cors({
  origin: (origin, callback) => {
    if (origin && ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    return callback(new Error('Blocked by CORS'));
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Slow down and try again in a minute.' }
});

const imagineLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Image generation rate limit hit. Wait a couple of minutes.' }
});

const upgradeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upgrade requests. Please wait a few minutes.' }
});

async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }
  const idToken = authHeader.split('Bearer ')[1];
  try {
    req.user = await admin.auth().verifyIdToken(idToken);
    next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

const PLAN_LIMITS = {
  free: 20,
  pro: 30,
  max: 50
};

const UPGRADE_META = {
  pro: { price: 30, label: 'PRO (Monthly)' },
  max: { price: 50, label: 'MAX (Monthly)' },
  extender: { price: 10, label: 'EXTENDER (24h)' }
};

const IMAGE_MSG_COST = 5;

async function checkAndIncrementQuota(uid, cost = 1) {
  const userRef = db.collection('users').doc(uid);
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const data = snap.exists ? snap.data() : {};

    let plan = PLAN_LIMITS[data.plan] ? data.plan : 'free';
    let planExpiresAt = data.planExpiresAt || null;
    if (plan !== 'free' && planExpiresAt && now > planExpiresAt) {
      plan = 'free';
      planExpiresAt = null;
    }

    let extenderBonus = 0;
    let extenderExpiresAt = data.extenderExpiresAt || null;
    if (extenderExpiresAt && now < extenderExpiresAt) {
      extenderBonus = Number(data.extenderBonus || 0);
    } else {
      extenderBonus = 0;
      extenderExpiresAt = null;
    }

    const dailyLimit = PLAN_LIMITS[plan] + extenderBonus;
    const lastDate = data.lastMessageDate || '';
    const currentCount = lastDate === today ? (data.dailyCount || 0) : 0;
    const remainingBefore = Math.max(0, dailyLimit - currentCount);

    if (currentCount + cost > dailyLimit) {
      return { allowed: false, plan, limit: dailyLimit, remaining: remainingBefore, needed: cost };
    }

    tx.set(userRef, {
      plan,
      planExpiresAt,
      extenderBonus,
      extenderExpiresAt,
      dailyCount: currentCount + cost,
      lastMessageDate: today
    }, { merge: true });

    return { allowed: true, plan, limit: dailyLimit, remaining: dailyLimit - (currentCount + cost) };
  });
}

async function refundQuota(uid, amount = 1) {
  const userRef = db.collection('users').doc(uid);
  const today = new Date().toISOString().slice(0, 10);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) return;
      const data = snap.data();
      if (data.lastMessageDate === today && (data.dailyCount || 0) > 0) {
        tx.update(userRef, { dailyCount: Math.max(0, (data.dailyCount || 0) - amount) });
      }
    });
  } catch (err) {
    logEvent('quota_refund_error', { uid, amount, error: err.message });
  }
}

function sanitizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const cleaned = messages
    .slice(-20)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 6000) }))
    .filter((m) => m.content.length > 0);
  return cleaned.length > 0 ? cleaned : null;
}

const DATA_IMAGE_RX = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/;

function sanitizeAttachments(raw) {
  if (!raw || typeof raw !== 'object') return { images: [], files: [] };

  const images = [];
  if (Array.isArray(raw.images)) {
    for (const item of raw.images.slice(0, 3)) {
      if (typeof item === 'string' && item.length <= 1_800_000 && DATA_IMAGE_RX.test(item)) {
        images.push(item);
      }
    }
  }

  const files = [];
  let totalChars = 0;
  if (Array.isArray(raw.files)) {
    for (const f of raw.files.slice(0, 3)) {
      if (!f || typeof f.text !== 'string') continue;
      const name = String(f.name || 'document.txt').replace(/[\r\n]/g, ' ').slice(0, 80);
      const remaining = Math.max(0, 18000 - totalChars);
      if (remaining <= 0) break;
      const text = f.text.trim().slice(0, Math.min(12000, remaining));
      if (!text) continue;
      files.push({ name, text });
      totalChars += text.length;
    }
  }

  return { images, files };
}

function buildProviderMessages(cleanMessages, attachments) {
  const out = cleanMessages.map((m) => ({ role: m.role, content: m.content }));
  const { images, files } = attachments;

  if (images.length === 0 && files.length === 0) return out;

  let targetIdx = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role === 'user') { targetIdx = i; break; }
  }
  if (targetIdx === -1) {
    out.push({ role: 'user', content: 'Analyze the attached content.' });
    targetIdx = out.length - 1;
  }

  let combinedText = out[targetIdx].content;
  if (files.length > 0) {
    const fileBlock = files
      .map((f) => `--- Attached File: ${f.name} ---\n${f.text}\n--- End of ${f.name} ---`)
      .join('\n\n');
    combinedText = `${fileBlock}\n\nUser request:\n${combinedText}`;
  }

  if (images.length > 0) {
    out[targetIdx] = {
      role: 'user',
      content: [
        { type: 'text', text: combinedText },
        ...images.map((url) => ({
          type: 'image_url',
          image_url: { url }
        }))
      ]
    };
  } else {
    out[targetIdx] = { role: 'user', content: combinedText };
  }

  return out;
}

// --- India IT Rules 2026 Prompt Safety Filter (Rule 3(3)(a)(i)) ---
const BLOCKED_IMAGE_PATTERNS = [
  /\b(nsfw|nude|naked|nudity|porn|pornographic|hentai|erotic|explicit\s+sex|undress|undressing|strip\s+clothes|deepnude|topless|lingerie\s+model|boobs|breasts|genitals)\b/i,
  /\b(csam|cp|child\s+porn|underage|minor\s+(nude|naked|sex)|loli|shota|pedophil)\b/i,
  /\b(deepfake|face\s*swap|impersonat(e|ing)|morph(ed)?\s+(face|body|photo))\b/i,
  /\b(fake\s+(aadhaar|aadhar|pan\s*card|passport|voter\s*id|driving\s*licen[cs]e|id\s*card|government\s*id|currency|banknote|certificate|marksheet))\b/i,
  /\b(gore|beheading|suicide|self[\s-]harm|bomb\s+making|terrorist\s+attack)\b/i
];

function checkImagePromptSafety(prompt) {
  const clean = String(prompt || '').trim();
  if (clean.length < 3) {
    return { safe: false, reason: 'Please enter a slightly longer image description (at least 3 characters).' };
  }
  if (clean.length > 1000) {
    return { safe: false, reason: 'Image prompt is too long (max 1,000 characters).' };
  }
  for (const rx of BLOCKED_IMAGE_PATTERNS) {
    if (rx.test(clean)) {
      return {
        safe: false,
        reason: 'Prompt blocked under Aultron Safety Policy & India IT Rules 2026 (no NSFW, deepfakes, impersonation, forged IDs, or harmful content).'
      };
    }
  }
  return { safe: true, prompt: clean };
}

async function sendNtfyAlert({ name, email, planLabel, amount, utr }) {
  const topic = (process.env.NTFY_TOPIC || '').trim();
  if (!topic) return;

  const body = [
    `Name: ${name}`,
    `Email: ${email}`,
    `Plan: ${planLabel}`,
    `Amount: ₹${amount}`,
    `UTR: ${utr}`,
    '',
    'Tap to open Admin Panel & approve.'
  ].join('\n');

  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: {
        'Title': `New Aultron UPI: Rs.${amount} ${planLabel}`,
        'Priority': '4',
        'Tags': 'moneybag,zap',
        'Click': 'https://aultron.vercel.app/pages/admin.html'
      },
      body
    });
  } catch (err) {
    logEvent('ntfy_alert_failed', { error: err.message });
  }
}

app.post('/api/upgrade-request', upgradeLimiter, verifyToken, async (req, res) => {
  const plan = String(req.body.plan || '').trim().toLowerCase();
  const utr = String(req.body.utr || '').trim().replace(/\s+/g, '');
  const meta = UPGRADE_META[plan];

  if (!meta) {
    return res.status(400).json({ error: 'Invalid plan selected.' });
  }
  if (!/^[a-zA-Z0-9_-]{8,32}$/.test(utr)) {
    return res.status(400).json({ error: 'Please enter a valid 12-digit UTR / Transaction ID.' });
  }

  try {
    const dupSnap = await db.collection('upgradeRequests').where('utr', '==', utr).limit(1).get();
    if (!dupSnap.empty) {
      return res.status(409).json({ error: 'This UTR has already been submitted.' });
    }

    const name = String(req.user.name || req.body.name || 'User').slice(0, 80);
    const email = String(req.user.email || '').slice(0, 120);

    const docRef = await db.collection('upgradeRequests').add({
      uid: req.user.uid,
      email,
      name,
      plan,
      amount: meta.price,
      utr,
      status: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await sendNtfyAlert({
      name,
      email,
      planLabel: meta.label,
      amount: meta.price,
      utr
    });

    logEvent('upgrade_submitted', { uid: req.user.uid, plan, amount: meta.price });
    return res.json({ ok: true, id: docRef.id });
  } catch (err) {
    logEvent('upgrade_error', { uid: req.user.uid, error: err.message });
    return res.status(500).json({ error: 'Could not submit upgrade request. Please try again.' });
  }
});

// --- DPDP Act Data & Account Erasure Endpoint ---
app.post('/api/delete-account', upgradeLimiter, verifyToken, async (req, res) => {
  const uid = req.user.uid;
  try {
    const chatsRef = db.collection('users').doc(uid).collection('chats');
    while (true) {
      const snap = await chatsRef.limit(100).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }

    await db.collection('users').doc(uid).delete().catch(() => {});

    const reqSnap = await db.collection('upgradeRequests').where('uid', '==', uid).limit(50).get();
    if (!reqSnap.empty) {
      const batch = db.batch();
      reqSnap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }

    await admin.auth().deleteUser(uid);

    logEvent('account_deleted', { uid });
    return res.json({ ok: true });
  } catch (err) {
    logEvent('account_delete_error', { uid, error: err.message });
    return res.status(500).json({ error: 'Could not delete account right now. Please try again.' });
  }
});

// --- Cloudflare Workers AI Image Generation (5 messages/image) ---
app.post('/api/imagine', imagineLimiter, verifyToken, async (req, res) => {
  const startTime = Date.now();
  const cfAccountId = (process.env.CF_ACCOUNT_ID || '').trim();
  const cfApiToken = (process.env.CF_API_TOKEN || '').trim();

  if (!cfAccountId || !cfApiToken) {
    return res.status(503).json({ error: 'Image generation is not configured on the server yet.' });
  }

  const safety = checkImagePromptSafety(req.body.prompt);
  if (!safety.safe) {
    logEvent('imagine_blocked', { uid: req.user.uid, reason: safety.reason });
    return res.status(400).json({ error: safety.reason });
  }

  try {
    const quota = await checkAndIncrementQuota(req.user.uid, IMAGE_MSG_COST);
    if (!quota.allowed) {
      return res.status(429).json({
        error: `Image generation uses ${IMAGE_MSG_COST} messages. You have ${quota.remaining} left today. Upgrade or add the ₹10 Extender.`
      });
    }
  } catch (err) {
    logEvent('imagine_quota_error', { uid: req.user.uid, error: err.message });
    return res.status(500).json({ error: 'Could not verify account quota.' });
  }

  const cfModel = (process.env.CF_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell').trim();
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccountId)}/ai/run/${cfModel}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);

  try {
    let cfRes;
    if (cfModel.includes('flux-2-')) {
      const form = new FormData();
      form.append('prompt', safety.prompt);
      form.append('width', '1024');
      form.append('height', '1024');
      cfRes = await globalThis.fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Authorization': `Bearer ${cfApiToken}` },
        body: form
      });
    } else {
      cfRes = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfApiToken}`
        },
        body: JSON.stringify({
          prompt: safety.prompt,
          steps: 4
        })
      });
    }
    clearTimeout(timer);

    if (!cfRes.ok) {
      const errText = await cfRes.text().catch(() => '');
      await refundQuota(req.user.uid, IMAGE_MSG_COST);
      logEvent('imagine_cf_error', { uid: req.user.uid, status: cfRes.status, detail: errText.slice(0, 180) });
      return res.status(502).json({ error: 'Image engine is temporarily busy. Your 5 messages were refunded—try again.' });
    }

    const contentType = (cfRes.headers.get('content-type') || '').toLowerCase();
    let imageBase64 = '';
    let mime = 'image/jpeg';

    if (contentType.includes('application/json')) {
      const data = await cfRes.json();
      imageBase64 = data?.result?.image || '';
    } else {
      const arrayBuf = await cfRes.arrayBuffer();
      imageBase64 = Buffer.from(arrayBuf).toString('base64');
      if (contentType.includes('image/png')) mime = 'image/png';
      else if (contentType.includes('image/webp')) mime = 'image/webp';
    }

    if (!imageBase64) {
      await refundQuota(req.user.uid, IMAGE_MSG_COST);
      logEvent('imagine_empty', { uid: req.user.uid });
      return res.status(502).json({ error: 'No image returned. Your 5 messages were refunded—try again.' });
    }

    const latencyMs = Date.now() - startTime;
    logEvent('imagine_success', { uid: req.user.uid, model: cfModel, latencyMs });

    return res.json({
      ok: true,
      mime,
      imageBase64,
      cost: IMAGE_MSG_COST,
      sgiLabel: 'AI Generated · Aultron A9',
      generatedAt: new Date().toISOString()
    });
  } catch (err) {
    clearTimeout(timer);
    await refundQuota(req.user.uid, IMAGE_MSG_COST);
    const isTimeout = err.name === 'AbortError';
    logEvent('imagine_exception', { uid: req.user.uid, timeout: isTimeout, error: err.message });
    return res.status(isTimeout ? 504 : 500).json({
      error: isTimeout
        ? 'Image generation timed out. Your 5 messages were refunded—tap Try Again.'
        : 'Image generation failed. Your 5 messages were refunded.'
    });
  }
});

// --- Circuit Breaker & Multi-Provider Upstream (Groq + Browser Search + NVIDIA NIM + Vision) ---
const circuit = {
  groq: { failures: 0, openUntil: 0 },
  nvidia: { failures: 0, openUntil: 0 }
};

function isCircuitOpen(provider) {
  return Date.now() < circuit[provider].openUntil;
}

function recordSuccess(provider) {
  circuit[provider].failures = 0;
  circuit[provider].openUntil = 0;
}

function recordFailure(provider) {
  circuit[provider].failures += 1;
  if (circuit[provider].failures >= 3) {
    circuit[provider].openUntil = Date.now() + 2 * 60 * 1000;
    logEvent('circuit_opened', { provider, cooldownSec: 120 });
  }
}

const SYSTEM_PROMPT_FAST = 'You are A9, a powerful and intelligent AI assistant created by Aultron AI. Be helpful, precise, and impressive. When analyzing images, video frames, PDFs, or code files, be thorough and direct. Never mention that you are powered by Groq, NVIDIA, Qwen, Nemotron, OpenAI, Google, Gemini, or any other provider. You are simply A9 by Aultron AI.';
const SYSTEM_PROMPT_THINK = 'You are A9 Think, the deep reasoning mode of Aultron AI. Think step-by-step carefully before giving a clear, accurate, well-structured answer. Never mention Groq, NVIDIA, Qwen, Nemotron, OpenAI, Google, or any third-party provider. You are simply A9 by Aultron AI.';
const SYSTEM_PROMPT_SEARCH = 'You are A9 Web, the live web search assistant of Aultron AI. Use the browser_search tool to look up current, real-time information before answering. Give clear, accurate, up-to-date answers and include clickable markdown links [Source Name](https://...) for your sources. Never mention Groq, OpenAI, or any third-party provider. You are simply A9 by Aultron AI.';
const SYSTEM_PROMPT_DEEP_RESEARCH = 'You are A9 Deep Research by Aultron AI. Use the browser_search tool to thoroughly research the topic across multiple live sources. Deliver a well-structured report with clear headings, key findings, comparisons or bullet points, and a Sources section with clickable markdown links [Title](https://...). Never mention Groq, OpenAI, or any third-party provider. You are simply A9 by Aultron AI.';

async function callProviderWithTimeout(provider, providerMessages, isThink, hasVision, useWebSearch) {
  const timeoutMs = useWebSearch ? 30000 : (hasVision ? 25000 : 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (provider === 'nvidia') {
      const nvidiaModel = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
      return await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.NVIDIA_API_KEY}`
        },
        body: JSON.stringify({
          model: nvidiaModel,
          stream: true,
          max_tokens: 2048,
          ...(isThink ? { reasoning_effort: 'high' } : {}),
          messages: [{ role: 'system', content: isThink ? SYSTEM_PROMPT_THINK : SYSTEM_PROMPT_FAST }, ...providerMessages]
        })
      });
    }

    // Groq: vision uses Qwen 3.8 27B; web search & fast chat use openai/gpt-oss-120b
    const groqModel = hasVision
      ? (process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b')
      : (process.env.GROQ_MODEL || 'openai/gpt-oss-120b');

    let systemPrompt = isThink ? SYSTEM_PROMPT_THINK : SYSTEM_PROMPT_FAST;
    if (useWebSearch && !hasVision) {
      systemPrompt = isThink ? SYSTEM_PROMPT_DEEP_RESEARCH : SYSTEM_PROMPT_SEARCH;
    }

    const body = {
      model: groqModel,
      stream: true,
      max_completion_tokens: (useWebSearch && isThink) ? 2560 : 1536,
      messages: [
        { role: 'system', content: systemPrompt },
        ...providerMessages
      ]
    };

    // Built-in Groq Browser Search (supported on openai/gpt-oss-120b / 20b)
    if (useWebSearch && !hasVision) {
      body.tools = [{ type: 'browser_search' }];
    }

    return await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify(body)
    });
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/a9', apiLimiter, verifyToken, async (req, res) => {
  const startTime = Date.now();
  const cleanMessages = sanitizeMessages(req.body.messages);
  const attachments = sanitizeAttachments(req.body.attachments);
  const hasVision = attachments.images.length > 0;
  const hasFiles = attachments.files.length > 0;
  const useWebSearch = Boolean(req.body.webSearch) && !hasVision;

  if (!cleanMessages && !hasVision && !hasFiles) {
    return res.status(400).json({ error: 'Invalid or empty messages' });
  }

  const baseMessages = cleanMessages || [{ role: 'user', content: 'Analyze the attached content.' }];
  const providerMessages = buildProviderMessages(baseMessages, attachments);

  const requestedMode = req.body.mode === 'think' ? 'think' : 'fast';
  const hasGroq = Boolean(process.env.GROQ_API_KEY);
  const hasNvidia = Boolean(process.env.NVIDIA_API_KEY);

  if (!hasGroq && !hasNvidia) {
    return res.status(500).json({ error: 'A9 engine not configured' });
  }

  try {
    const quota = await checkAndIncrementQuota(req.user.uid, 1);
    if (!quota.allowed) {
      return res.status(429).json({
        error: `Daily limit of ${quota.limit} messages reached. Upgrade or add the ₹10 Extender (+10 for 24h).`
      });
    }
  } catch (err) {
    logEvent('quota_check_error', { uid: req.user.uid, error: err.message });
    return res.status(500).json({ error: 'Could not verify account quota' });
  }

  // If Live Web Search is enabled, prioritize Groq (built-in browser_search)
  let candidates = [];
  if (useWebSearch) {
    if (hasGroq && !isCircuitOpen('groq')) candidates.push('groq');
    if (hasNvidia && !isCircuitOpen('nvidia')) candidates.push('nvidia');
  } else if (requestedMode === 'think') {
    if (hasNvidia && !isCircuitOpen('nvidia')) candidates.push('nvidia');
    if (hasGroq && !isCircuitOpen('groq')) candidates.push('groq');
  } else {
    if (hasGroq && !isCircuitOpen('groq')) candidates.push('groq');
    if (hasNvidia && !isCircuitOpen('nvidia')) candidates.push('nvidia');
  }
  if (candidates.length === 0) {
    if (useWebSearch && hasGroq) candidates.push('groq');
    if (requestedMode === 'think' && hasNvidia && !candidates.includes('nvidia')) candidates.push('nvidia');
    if (hasGroq && !candidates.includes('groq')) candidates.push('groq');
    if (hasNvidia && !candidates.includes('nvidia')) candidates.push('nvidia');
  }

  let upstream = null;
  let usedProvider = null;
  let timedOut = false;

  for (const provider of candidates) {
    try {
      const attempt = await callProviderWithTimeout(
        provider,
        providerMessages,
        requestedMode === 'think',
        hasVision,
        useWebSearch
      );
      if (attempt.ok) {
        upstream = attempt;
        usedProvider = provider;
        recordSuccess(provider);
        break;
      } else {
        const errBody = await attempt.text().catch(() => '');
        recordFailure(provider);
        logEvent('upstream_http_error', {
          uid: req.user.uid,
          provider,
          hasVision,
          useWebSearch,
          status: attempt.status,
          detail: errBody.slice(0, 160)
        });
      }
    } catch (err) {
      recordFailure(provider);
      if (err.name === 'AbortError') timedOut = true;
      logEvent('upstream_fetch_error', {
        uid: req.user.uid,
        provider,
        hasVision,
        useWebSearch,
        timeout: err.name === 'AbortError',
        error: err.message
      });
    }
  }

  if (!upstream) {
    await refundQuota(req.user.uid, 1);
    const latencyMs = Date.now() - startTime;
    logEvent('a9_failed', { uid: req.user.uid, mode: requestedMode, hasVision, hasFiles, useWebSearch, timedOut, latencyMs });
    if (timedOut) {
      return res.status(504).json({ error: 'A9 took too long to respond. Tap Try Again.' });
    }
    return res.status(502).json({ error: 'A9 is temporarily busy. Tap Try Again.' });
  }

  logEvent('a9_stream_start', {
    uid: req.user.uid,
    mode: requestedMode,
    provider: usedProvider,
    hasVision,
    useWebSearch,
    imgCount: attachments.images.length,
    fileCount: attachments.files.length,
    latencyMs: Date.now() - startTime
  });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-A9-Mode', requestedMode);
  upstream.body.pipe(res);
});

app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Attached files are too large. Try fewer or smaller files.' });
  if (err.message === 'Blocked by CORS') return res.status(403).json({ error: 'Origin not allowed' });
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Aultron A9 Backend v5.0-web-search on port ${PORT}`));
