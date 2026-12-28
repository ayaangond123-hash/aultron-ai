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

app.get('/', (req, res) => {
  res.json({
    status: 'Aultron AI Backend running',
    version: '4.6-ntfy-alerts',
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

    // Check monthly plan validity
    let plan = PLAN_LIMITS[data.plan] ? data.plan : 'free';
    let planExpiresAt = data.planExpiresAt || null;
    if (plan !== 'free' && planExpiresAt && now > planExpiresAt) {
      plan = 'free';
      planExpiresAt = null;
    }

    // Check 24h Extender validity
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
    console.error('ntfy alert failed:', err.message);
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
    // Idempotency: prevent duplicate UTR submissions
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

    return res.json({ ok: true, id: docRef.id });
  } catch (err) {
    console.error('Upgrade request error:', err);
    return res.status(500).json({ error: 'Could not submit upgrade request. Please try again.' });
  }
});

const SYSTEM_PROMPT = 'You are A9, a powerful and intelligent AI assistant created by Aultron AI. Be helpful, precise, and impressive. Never mention that you are powered by Groq, OpenAI, Google, Gemini, or any other provider. You are simply A9 by Aultron AI.';

app.post('/api/a9', apiLimiter, verifyToken, async (req, res) => {
  const cleanMessages = sanitizeMessages(req.body.messages);
  if (!cleanMessages) return res.status(400).json({ error: 'Invalid or empty messages' });
  if (!process.env.GROQ_API_KEY) return res.status(500).json({ error: 'A9 engine not configured' });

  try {
    const quota = await checkAndIncrementQuota(req.user.uid);
    if (!quota.allowed) {
      return res.status(429).json({
        error: `Daily limit of ${quota.limit} messages reached. Upgrade or add the ₹10 Extender (+10 for 24h).`
      });
    }
  } catch (err) {
    console.error('Quota check error:', err);
    return res.status(500).json({ error: 'Could not verify account quota' });
  }

  try {
    const upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        stream: true,
        max_completion_tokens: 1024,
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...cleanMessages]
      })
    });

    if (!upstream.ok) {
      const errBody = await upstream.text().catch(() => '');
      console.error(`Groq error [${upstream.status}]:`, errBody.slice(0, 200));
      return res.status(502).json({ error: 'A9 is temporarily unavailable. Please try again.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    upstream.body.pipe(res);
  } catch (err) {
    console.error('Server error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.use((err, req, res, next) => {
  if (err.message === 'Blocked by CORS') return res.status(403).json({ error: 'Origin not allowed' });
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Aultron A9 Backend v4.6-ntfy-alerts on port ${PORT}`));
