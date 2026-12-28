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
app.use(express.json({ limit: '32kb' }));

function logEvent(event, meta = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...meta }));
}

app.get('/', (req, res) => {
  res.json({
    status: 'Aultron AI Backend running',
    version: '4.7-multi-model-timeout',
    engines: {
      fast: 'groq',
      think: process.env.NVIDIA_API_KEY ? 'nvidia-nim' : 'groq-fallback'
    },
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

async function checkAndIncrementQuota(uid) {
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

    if (currentCount >= dailyLimit) {
      return { allowed: false, plan, limit: dailyLimit, remaining: 0 };
    }

    tx.set(userRef, {
      plan,
      planExpiresAt,
      extenderBonus,
      extenderExpiresAt,
      dailyCount: currentCount + 1,
      lastMessageDate: today
    }, { merge: true });

    return { allowed: true, plan, limit: dailyLimit, remaining: dailyLimit - (currentCount + 1) };
  });
}

async function refundQuota(uid) {
  const userRef = db.collection('users').doc(uid);
  const today = new Date().toISOString().slice(0, 10);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) return;
      const data = snap.data();
      if (data.lastMessageDate === today && (data.dailyCount || 0) > 0) {
        tx.update(userRef, { dailyCount: data.dailyCount - 1 });
      }
    });
  } catch (err) {
    logEvent('quota_refund_error', { uid, error: err.message });
  }
}

function sanitizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const cleaned = messages
    .slice(-20)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 4000) }))
    .filter((m) => m.content.length > 0);
  return cleaned.length > 0 ? cleaned : null;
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

// --- Circuit Breaker & Multi-Provider Upstream (Groq + NVIDIA NIM) ---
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
    circuit[provider].openUntil = Date.now() + 2 * 60 * 1000; // 2 min cooldown
    logEvent('circuit_opened', { provider, cooldownSec: 120 });
  }
}

const SYSTEM_PROMPT_FAST = 'You are A9, a powerful and intelligent AI assistant created by Aultron AI. Be helpful, precise, and impressive. Never mention that you are powered by Groq, NVIDIA, OpenAI, Google, Gemini, or any other provider. You are simply A9 by Aultron AI.';
const SYSTEM_PROMPT_THINK = 'You are A9 Think, the deep reasoning mode of Aultron AI. Think step-by-step carefully before giving a clear, accurate, well-structured answer. Never mention Groq, NVIDIA, Nemotron, OpenAI, Google, or any third-party provider. You are simply A9 by Aultron AI.';

const UPSTREAM_TIMEOUT_MS = 15000; // Strict 15-second timeout

async function callProviderWithTimeout(provider, cleanMessages, isThink) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    if (provider === 'nvidia') {
      const nvidiaModel = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
      const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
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
          reasoning_effort: 'high',
          messages: [{ role: 'system', content: SYSTEM_PROMPT_THINK }, ...cleanMessages]
        })
      });
      return res;
    }

    // Default: Groq
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
        stream: true,
        max_completion_tokens: 1536,
        messages: [
          { role: 'system', content: isThink ? SYSTEM_PROMPT_THINK : SYSTEM_PROMPT_FAST },
          ...cleanMessages
        ]
      })
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/a9', apiLimiter, verifyToken, async (req, res) => {
  const startTime = Date.now();
  const cleanMessages = sanitizeMessages(req.body.messages);
  if (!cleanMessages) return res.status(400).json({ error: 'Invalid or empty messages' });

  const requestedMode = req.body.mode === 'think' ? 'think' : 'fast';
  const hasGroq = Boolean(process.env.GROQ_API_KEY);
  const hasNvidia = Boolean(process.env.NVIDIA_API_KEY);

  if (!hasGroq && !hasNvidia) {
    return res.status(500).json({ error: 'A9 engine not configured' });
  }

  try {
    const quota = await checkAndIncrementQuota(req.user.uid);
    if (!quota.allowed) {
      return res.status(429).json({
        error: `Daily limit of ${quota.limit} messages reached. Upgrade or add the ₹10 Extender (+10 for 24h).`
      });
    }
  } catch (err) {
    logEvent('quota_check_error', { uid: req.user.uid, error: err.message });
    return res.status(500).json({ error: 'Could not verify account quota' });
  }

  // Pick primary & backup provider based on mode + circuit breaker
  let candidates = [];
  if (requestedMode === 'think') {
    if (hasNvidia && !isCircuitOpen('nvidia')) candidates.push('nvidia');
    if (hasGroq && !isCircuitOpen('groq')) candidates.push('groq');
  } else {
    if (hasGroq && !isCircuitOpen('groq')) candidates.push('groq');
    if (hasNvidia && !isCircuitOpen('nvidia')) candidates.push('nvidia');
  }
  // If all circuits open, still try available provider
  if (candidates.length === 0) {
    if (requestedMode === 'think' && hasNvidia) candidates.push('nvidia');
    if (hasGroq) candidates.push('groq');
    if (hasNvidia && !candidates.includes('nvidia')) candidates.push('nvidia');
  }

  let upstream = null;
  let usedProvider = null;
  let timedOut = false;

  for (const provider of candidates) {
    try {
      const attempt = await callProviderWithTimeout(provider, cleanMessages, requestedMode === 'think');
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
        timeout: err.name === 'AbortError',
        error: err.message
      });
    }
  }

  if (!upstream) {
    await refundQuota(req.user.uid);
    const latencyMs = Date.now() - startTime;
    logEvent('a9_failed', { uid: req.user.uid, mode: requestedMode, timedOut, latencyMs });
    if (timedOut) {
      return res.status(504).json({ error: 'A9 took too long to respond (15s timeout). Tap Try Again.' });
    }
    return res.status(502).json({ error: 'A9 is temporarily busy. Tap Try Again.' });
  }

  logEvent('a9_stream_start', {
    uid: req.user.uid,
    mode: requestedMode,
    provider: usedProvider,
    latencyMs: Date.now() - startTime
  });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-A9-Mode', requestedMode);
  upstream.body.pipe(res);
});

app.use((err, req, res, next) => {
  if (err.message === 'Blocked by CORS') return res.status(403).json({ error: 'Origin not allowed' });
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Aultron A9 Backend v4.7-multi-model-timeout on port ${PORT}`));
