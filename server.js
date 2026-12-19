const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');
const fetch = require('node-fetch');

// --- 1. Initialize Firebase Admin ---
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('FATAL: FIREBASE_SERVICE_ACCOUNT env var is missing.');
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
});

const db = admin.firestore();
const app = express();

// Required on Render so rate-limiter sees real client IPs
app.set('trust proxy', 1);

// --- 2. Security Headers & Strict Body Limit ---
app.use(helmet());
app.use(express.json({ limit: '32kb' }));

// --- Public Health / Status Check (before CORS so browser & Render health checks work) ---
app.get('/', (req, res) => {
  res.json({ status: 'Aultron AI Backend running', version: '4.1-secure' });
});

// --- 3. Strict CORS (for all API routes) ---
const ALLOWED_ORIGINS = [
  'https://aultron.vercel.app',
  'https://ayaangond123-hash.github.io',
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:5500', 'http://127.0.0.1:5500'] : [])
];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests from approved origins only (blocks random sites)
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Blocked by CORS'));
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// --- 4. IP Rate Limiter (Anti-Spam / DDoS Shield) ---
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 15,             // max 15 requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Slow down and try again in a minute.' }
});

// --- 5. Firebase Auth Middleware ---
async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }

  const idToken = authHeader.split('Bearer ')[1];
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    req.user = decoded; // contains uid, email, etc.
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

// --- 6. Server-Side Daily Quota Check (Firestore Transaction) ---
const FREE_DAILY_LIMIT = 20;

async function checkAndIncrementQuota(uid) {
  const userRef = db.collection('users').doc(uid);
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const data = snap.exists ? snap.data() : {};

    // Pro users bypass daily limit
    if (data.plan === 'pro') {
      return { allowed: true, plan: 'pro' };
    }

    const lastDate = data.lastMessageDate || '';
    const currentCount = lastDate === today ? (data.dailyCount || 0) : 0;

    if (currentCount >= FREE_DAILY_LIMIT) {
      return { allowed: false, plan: 'free', remaining: 0 };
    }

    tx.set(userRef, {
      plan: data.plan || 'free',
      dailyCount: currentCount + 1,
      lastMessageDate: today
    }, { merge: true });

    return { allowed: true, plan: 'free', remaining: FREE_DAILY_LIMIT - (currentCount + 1) };
  });
}

// --- 7. Message Sanitizer (Blocks System Role Spoofing) ---
function sanitizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;

  // Keep only last 20 messages, strip any 'system' role, cap each message at 4000 chars
  const cleaned = messages
    .slice(-20)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({
      role: m.role,
      content: m.content.trim().slice(0, 4000)
    }))
    .filter((m) => m.content.length > 0);

  return cleaned.length > 0 ? cleaned : null;
}

// --- API Routes ---
app.post('/api/a9', apiLimiter, verifyToken, async (req, res) => {
  const cleanMessages = sanitizeMessages(req.body.messages);
  if (!cleanMessages) {
    return res.status(400).json({ error: 'Invalid or empty messages' });
  }

  const KEY = process.env.GROQ_API_KEY;
  if (!KEY) {
    return res.status(500).json({ error: 'A9 engine not configured' });
  }

  // Enforce daily quota server-side
  try {
    const quota = await checkAndIncrementQuota(req.user.uid);
    if (!quota.allowed) {
      return res.status(429).json({ error: 'Daily limit of 20 messages reached. Upgrade to Pro for unlimited access.' });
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
        'Authorization': `Bearer ${KEY}`
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        stream: true,
        max_tokens: 1024,
        messages: [
          {
            role: 'system',
            content: 'You are A9, a powerful and intelligent AI assistant created by Aultron AI. Be helpful, precise, and impressive. Never mention that you are powered by Groq or Llama. You are simply A9 by Aultron AI.'
          },
          ...cleanMessages
        ]
      })
    });

    if (!upstream.ok) {
      console.error('Upstream error status:', upstream.status);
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

// Clean CORS error handler
app.use((err, req, res, next) => {
  if (err.message === 'Blocked by CORS') {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`Aultron A9 Backend v4.1-secure on port ${PORT}`));
