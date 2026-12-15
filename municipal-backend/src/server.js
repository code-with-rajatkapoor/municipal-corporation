const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const compression = require('compression');
const sharp = require('sharp');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { z } = require('zod');
require('dotenv').config();

// Import database instance & helper methods from db.js
const db = require('./db');
const loginGuard = require('./loginGuard');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 4000;

// Upload size limit in MB (default 5).
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) > 0 ? Number(process.env.MAX_UPLOAD_MB) : 5;

// Browsers that may call the API from another address. The live site serves the
// page and the API from one address, so it needs no entry here.
const CORS_ORIGINS = [
  'https://code-with-rajatkapoor.github.io',
  'https://municipal-corporation-byteamdebuggers.netlify.app',
  'http://localhost:4000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
].concat((process.env.CORS_ORIGIN || '').split(',').map((origin) => origin.trim()).filter(Boolean));

// ==========================================
// 1. GLOBAL MIDDLEWARE
// ==========================================
// A fixed list, never a wildcard, so cookies and tokens stay safe.
app.use(cors({
  origin(origin, callback) {
    if (!origin || CORS_ORIGINS.includes(origin)) return callback(null, true);
    return callback(null, false);
  }
}));
// Every answer carries these headers, so a browser cannot guess a file type,
// frame the page, or send our address as a referrer. The page is one file with
// inline script and style, so the policy allows inline code. No outside source
// is allowed, because the page loads no outside script, font or image.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://municipal-corporation.onrender.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  // An API answer is private and may change at any moment. A photo route sets
  // its own long cache below, and that setting wins.
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});

// Send the page and the JSON answers compressed. The library picks brotli when
// the browser asks for it and gzip otherwise, so a phone downloads less.
app.use(compression({ threshold: 256 }));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve the page and its small files from the repo root, so one address holds
// the app and the API.
const REPO_ROOT = path.join(__dirname, '../..');
app.use(express.static(REPO_ROOT, {
  index: 'index.html',
  setHeaders(res, filePath) {
    // The page, the service worker and the manifest must be checked on every
    // visit, so nobody keeps an old copy of the app. A small file such as the
    // icon can stay for a day.
    if (/\.html$/i.test(filePath) || /\.webmanifest$/i.test(filePath) || /[\\/]sw\.js$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  }
}));

// JWT_SECRET is checked in db.js at startup, so it is required in every environment.

// ==========================================
// 2. SECURITY: RATE LIMITING
// ==========================================
// The host sits in front of the app and puts the real address in a header.
// Trust one proxy, so Express reads the forwarding header.
app.set('trust proxy', 1);

// The site sits behind Render and Cloudflare. They add the visitor as the first
// entry of X-Forwarded-For, so that entry is the visitor's own address. The
// direct connection address is only a fallback for a call with no header.
function clientAddress(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  return req.ip ? ipKeyGenerator(req.ip) : 'unknown';
}

function answerTooMany(message) {
  return (req, res) => res.status(429).json({ ok: false, error: message });
}

// Limits are per address. A normal visitor sends far fewer calls than the cap:
// one page load is about ten calls, and a complaint with photos is one call.
const READ_LIMIT = 900; // per address per 10 minutes, every API call
const WRITE_LIMIT = 60; // per address per 10 minutes, calls that save data
const AUTH_LIMIT = 20; // per address per 15 minutes, login and register

const apiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: READ_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientAddress,
  handler: answerTooMany('Too many requests. Please wait a few minutes and try again.')
});

const writeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: WRITE_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientAddress,
  handler: answerTooMany('Too many requests. Please wait a few minutes and try again.')
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: AUTH_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientAddress,
  handler: answerTooMany('Too many authentication attempts. Please try again after 15 minutes.')
});

// Every API call meets the read limit. Calls that are not reads also meet the
// stricter write limit.
app.use('/api', apiLimiter);
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  return writeLimiter(req, res, next);
});

app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

// ==========================================
// 3. FILE UPLOAD CONFIGURATION (MULTER)
// ==========================================
// Photos stay in memory for a moment, then go into the database as bytes.
const storage = multer.memoryStorage();

// Only photos are accepted. The name and the type the browser reports can be
// faked, so the bytes are checked too, in imageKind below.
const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|webp/;
  const mimeType = allowedTypes.test(file.mimetype);
  const extName = allowedTypes.test(path.extname(file.originalname).toLowerCase());

  if (mimeType && extName) {
    return cb(null, true);
  }
  cb(new Error('That file is not a photo. Use a JPG, PNG or WEBP image.'));
};

// Read the first bytes of the file. A photo really starts with the bytes of a
// JPEG, PNG or WEBP image, so a text file renamed to .png fails here.
function imageKind(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

const NOT_A_PHOTO = 'That file is not a photo. Use a JPG, PNG or WEBP image.';

// A small copy for lists and cards: at most 800 px on the long side, JPEG
// quality 75. The full photo stays for the complaint sheet. A copy that would
// not be smaller than the original is skipped, and the full photo is used.
async function makeListCopy(buffer) {
  try {
    const out = await sharp(buffer)
      .rotate()
      .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75, mozjpeg: true })
      .toBuffer();
    if (!out || out.length >= buffer.length) return null;
    return { mime: 'image/jpeg', bytes: out };
  } catch (err) {
    // A photo the library cannot read keeps the full copy only.
    return null;
  }
}

const upload = multer({
  storage: storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: fileFilter
});

// Max number of evidence files on one complaint (default 5).
const MAX_EVIDENCE_FILES = Number(process.env.MAX_EVIDENCE_FILES) > 0 ? Number(process.env.MAX_EVIDENCE_FILES) : 5;
// Max number of work done photos on one status change.
const MAX_PROOF_FILES = 3;

// Categories and wards come from the form in index.html. Kept in one place here.
const COMPLAINT_CATEGORIES = [
  'Garbage / Sanitation', 'Street Light', 'Road Damage',
  'Water Supply / Leakage', 'Drainage / Sewage', 'Public Toilet',
  'Stray Animals', 'Illegal Dumping'
];
const COMPLAINT_WARDS = [
  'Ward 12 — Civil Lines', 'Ward 8 — Swaroop Nagar',
  'Ward 4 — Kidwai Nagar', 'Ward 17 — Kalyanpur'
];

// Run a zod schema on req.body. On failure, answer 400 with a fields map.
function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body || {});
    if (result.success) {
      req.body = result.data;
      return next();
    }
    const fields = {};
    for (const issue of result.error.issues) {
      const key = issue.path.length ? issue.path.join('.') : '_';
      if (!fields[key]) fields[key] = issue.message;
    }
    return res.status(400).json({ ok: false, error: 'Please check the highlighted fields.', fields });
  };
}

// One rule for every new password: 8 characters, at least one letter and at
// least one number. A login never uses this rule, so an older weak password
// still works for the accounts that already have one.
const PASSWORD_RULE = 'Use a password with at least 8 characters, one letter and one number.';
const passwordSchema = z.string()
  .min(8, PASSWORD_RULE)
  .regex(/[A-Za-z]/, PASSWORD_RULE)
  .regex(/[0-9]/, PASSWORD_RULE);

// --- Validation schemas ---
const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be 2 to 60 letters and spaces.').max(60, 'Name must be 2 to 60 letters and spaces.')
    .regex(/^[A-Za-z ]+$/, 'Name must be 2 to 60 letters and spaces.'),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.'),
  password: passwordSchema,
  phone: z.string().trim().optional().refine((v) => !v || /^\d{10}$/.test(v), 'Phone must be exactly 10 digits.')
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Enter a valid email address.').email('Enter a valid email address.'),
  password: z.string().min(1, 'Password is required.')
});

// Account settings. Each field is optional, so a user can change one thing.
// The email is not here, because a user cannot change the login name.
const profileUpdateSchema = z.object({
  name: z.string().trim().min(2, 'Name must be 2 to 60 letters and spaces.').max(60, 'Name must be 2 to 60 letters and spaces.')
    .regex(/^[A-Za-z ]+$/, 'Name must be 2 to 60 letters and spaces.').optional(),
  phone: z.string().trim().optional().refine((v) => !v || /^\d{10}$/.test(v), 'Phone must be exactly 10 digits.'),
  ward: z.string().trim().optional().refine((v) => !v || COMPLAINT_WARDS.includes(v), 'Choose a valid ward.')
});

// The new password follows the same rules as registration.
const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password.'),
  newPassword: passwordSchema,
  confirmPassword: z.string().min(1, 'Enter the new password again.')
}).refine((d) => d.newPassword === d.confirmPassword, {
  message: 'The new passwords do not match.',
  path: ['confirmPassword']
});

const complaintSchema = z.object({
  description: z.string().trim().min(10, 'Description must be 10 to 2000 characters.').max(2000, 'Description must be 10 to 2000 characters.'),
  category: z.enum(COMPLAINT_CATEGORIES, { errorMap: () => ({ message: 'Choose a valid category.' }) }),
  ward: z.enum(COMPLAINT_WARDS, { errorMap: () => ({ message: 'Choose a valid ward.' }) }),
  address: z.string().trim().min(1, 'Address is required.').max(200, 'Address must be at most 200 characters.')
});

const pickupSchema = z.object({
  address: z.string().trim().min(1, 'Address is required.').max(200, 'Address must be at most 200 characters.'),
  wasteType: z.string().trim().min(1, 'Waste type is required.').max(200, 'Waste type is too long.'),
  scheduledDate: z.string().trim().refine((v) => {
    const day = String(v).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const d = new Date(day + 'T00:00:00');
    if (isNaN(d.getTime())) return false;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return d >= today;
  }, 'Enter a valid date that is not in the past.')
});

const feedbackSchema = z.object({
  rating: z.coerce.number().int().min(1, 'Rating must be 1 to 5.').max(5, 'Rating must be 1 to 5.'),
  comment: z.string().trim().max(1000, 'Comment is too long.').optional()
});

const correctionSchema = z.object({
  complaintId: z.coerce.number().int().positive().optional(),
  complaintCode: z.string().trim().optional(),
  message: z.string().trim().min(1, 'Message is required.').max(2000, 'Message is too long.')
}).refine((d) => d.complaintId || d.complaintCode, { message: 'Complaint is required.' });

const correctionUpdateSchema = z.object({
  status: z.enum(['Approved', 'Rejected'], { errorMap: () => ({ message: 'Status must be Approved or Rejected.' }) }),
  adminNote: z.string().trim().max(1000, 'Note is too long.').optional()
});

const replySchema = z.object({
  message: z.string().trim().min(1, 'Message is required.').max(2000, 'Message is too long.')
});

const ANNOUNCEMENT_CATEGORIES = ['Notice', 'Water', 'Road', 'Sanitation', 'Health'];

const announcementSchema = z.object({
  title: z.string().trim().min(4, 'Title must be 4 to 120 characters.').max(120, 'Title must be 4 to 120 characters.'),
  body: z.string().trim().min(10, 'Body must be 10 to 2000 characters.').max(2000, 'Body must be 10 to 2000 characters.'),
  category: z.enum(ANNOUNCEMENT_CATEGORIES, { errorMap: () => ({ message: 'Choose a valid category.' }) })
});

const announcementUpdateSchema = z.object({
  title: z.string().trim().min(4, 'Title must be 4 to 120 characters.').max(120, 'Title must be 4 to 120 characters.').optional(),
  body: z.string().trim().min(10, 'Body must be 10 to 2000 characters.').max(2000, 'Body must be 10 to 2000 characters.').optional(),
  category: z.enum(ANNOUNCEMENT_CATEGORIES, { errorMap: () => ({ message: 'Choose a valid category.' }) }).optional(),
  active: z.coerce.number().int().min(0).max(1).optional()
});

// ==========================================
// 3b. AUTH MIDDLEWARE
// ==========================================
// Read the Bearer token, verify it, and put the user on req.user.
// A missing, expired or bad token always answers 401, never 500.
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
  if (!token) {
    return res.status(401).json({ ok: false, error: 'Please login again.' });
  }
  try {
    const payload = db.verifyToken(token);
    req.user = { id: payload.id, email: payload.email, role: payload.role, name: payload.name };
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, error: 'Please login again.' });
  }
}

// Allow only the roles listed. Anything else is 403.
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, error: 'You do not have permission for this action.' });
    }
    next();
  };
}

// ==========================================
// 4. API ROUTES
// ==========================================

// --- System Health Check ---
// The host checks this address without a token.
app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// --- Photo routes ---
// Evidence and pickup photos are public, like the complaint code they belong to.
// A work done photo is private: only the owner of the complaint, an officer or
// an admin can read it.
app.get('/api/files/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(404).json({ ok: false, error: 'File not found.' });
    }
    const meta = await db.getFileMeta(id);
    if (!meta) {
      return res.status(404).json({ ok: false, error: 'File not found.' });
    }
    const isProof = meta.role === 'proof';
    if (isProof) {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
      let user = null;
      if (token) {
        try {
          user = db.verifyToken(token);
        } catch (err) {
          user = null;
        }
      }
      if (!user) {
        return res.status(401).json({ ok: false, error: 'Please login again.' });
      }
      const staff = user.role === 'officer' || user.role === 'admin';
      const owner = String(user.email || '').toLowerCase() === String(meta.owner || '').toLowerCase();
      if (!staff && !owner) {
        return res.status(403).json({ ok: false, error: 'You cannot view this photo.' });
      }
    }
    // ?size=list asks for the small copy. An older photo has no small copy,
    // so the full photo is sent instead and the page still shows it.
    let file = null;
    if (req.query.size === 'list') file = await db.getFileListCopy(id);
    if (!file) file = await db.getFile(id);
    if (!file || !file.bytes) {
      return res.status(404).json({ ok: false, error: 'File not found.' });
    }
    const body = Buffer.isBuffer(file.bytes) ? file.bytes : Buffer.from(file.bytes);
    res.set('Content-Type', file.mime || 'application/octet-stream');
    res.set('Cache-Control', isProof ? 'private, max-age=31536000, immutable' : 'public, max-age=31536000, immutable');
    res.set('Content-Length', String(body.length));
    res.status(200).send(body);
  } catch (err) {
    next(err);
  }
});

// --- Authentication Routes ---
app.post('/api/auth/register', validate(registerSchema), async (req, res, next) => {
  try {
    const { name, email, password, phone } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ ok: false, error: 'Name, email, and password are required.' });
    }

    const result = await db.registerUser({ name, email, password, phone });
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    if (/UNIQUE constraint failed: users\.email/i.test(err.message)) {
      return res.status(409).json({ ok: false, error: 'This email is already registered. Please login.' });
    }
    next(err);
  }
});

app.post('/api/auth/login', validate(loginSchema), async (req, res, next) => {
  const { email, password } = req.body;
  const ip = clientAddress(req);
  try {
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'Email and password are required.' });
    }

    // A blocked email or IP may not try again until the wait has passed.
    const blockedUntil = loginGuard.blockEnd(email, ip);
    if (blockedUntil) {
      return res.status(429).json({ ok: false, error: loginGuard.waitMessage(blockedUntil) });
    }

    const result = await db.loginUser({ email, password });
    loginGuard.clearFailures(email, ip);
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    if (err.statusCode === 403) {
      return res.status(403).json({ ok: false, error: err.message });
    }
    if (/Invalid email or password/i.test(err.message)) {
      loginGuard.recordFailure(email, ip);
      return res.status(401).json({ ok: false, error: 'Invalid email or password.' });
    }
    next(err);
  }
});

app.get('/api/me', requireAuth, async (req, res, next) => {
  try {
    // Read the stored row so the profile can show the phone and join date.
    const user = (await db.getUserById(req.user.id)) || req.user;
    res.status(200).json({ ok: true, user });
  } catch (err) {
    next(err);
  }
});

// Save a new name, phone or ward for the signed-in user.
app.patch('/api/me', requireAuth, validate(profileUpdateSchema), async (req, res, next) => {
  try {
    const { name, phone, ward } = req.body;
    if (name === undefined && phone === undefined && ward === undefined) {
      return res.status(400).json({ ok: false, error: 'There is nothing to save.' });
    }
    const user = await db.updateProfile(req.user.id, { name, phone, ward });
    res.status(200).json({ ok: true, user });
  } catch (err) {
    next(err);
  }
});

// Change the password of the signed-in user. The current session stays valid.
app.post('/api/me/password', requireAuth, validate(passwordChangeSchema), async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (currentPassword === newPassword) {
      return res.status(400).json({ ok: false, error: 'Choose a new password that is different from your current one.' });
    }
    await db.changePassword(req.user.id, currentPassword, newPassword);
    res.status(200).json({ ok: true, message: 'Password updated.' });
  } catch (err) {
    // A wrong current password is the user's mistake, not a server fault.
    if (err.statusCode === 400 || err.statusCode === 404) {
      return res.status(err.statusCode).json({ ok: false, error: err.message });
    }
    next(err);
  }
});

// --- Complaints Routes ---
app.post('/api/complaints', requireAuth, upload.array('evidence', MAX_EVIDENCE_FILES), validate(complaintSchema), async (req, res, next) => {
  try {
    const { description, category, ward, address } = req.body;

    if (!description || !category) {
      return res.status(400).json({ ok: false, error: 'Description and category are required.' });
    }

    // Keep every photo, in the order the citizen sent them. A file whose bytes
    // are not a photo is refused, even if its name ends in .png.
    const evidenceFiles = [];
    for (const file of req.files || []) {
      const mime = imageKind(file.buffer);
      if (!mime) {
        return res.status(400).json({ ok: false, error: NOT_A_PHOTO });
      }
      evidenceFiles.push({ mime, bytes: file.buffer, list: await makeListCopy(file.buffer) });
    }
    const complaint = await db.createComplaint({
      description,
      category,
      ward,
      address,
      citizenEmail: req.user.email,
      evidenceFiles
    });

    res.status(201).json({ ok: true, complaint });
  } catch (err) {
    next(err);
  }
});

app.get('/api/complaints', requireAuth, async (req, res, next) => {
  try {
    // Citizens only see their own complaints, matched from the token.
    // Officers and admins see all; they may filter by status or ward.
    const { status, ward } = req.query;
    const complaints = await db.getComplaints({
      email: req.user.email,
      role: req.user.role,
      status,
      ward
    });
    res.status(200).json({ ok: true, complaints });
  } catch (err) {
    next(err);
  }
});

// Complaints that look the same, for the quiet hint shown before a send.
// Same category, same ward, still open, made in the last 14 days. The answer
// holds at most 3 short rows and no personal data. A signed-in user only.
const similarQuerySchema = z.object({
  category: z.enum(COMPLAINT_CATEGORIES, { errorMap: () => ({ message: 'Choose a valid category.' }) }),
  ward: z.enum(COMPLAINT_WARDS, { errorMap: () => ({ message: 'Choose a valid ward.' }) })
});

app.get('/api/complaints/similar', requireAuth, async (req, res, next) => {
  try {
    const value = (key) => (typeof req.query[key] === 'string' ? req.query[key].trim() : '');
    const result = similarQuerySchema.safeParse({ category: value('category'), ward: value('ward') });
    if (!result.success) {
      return res.status(400).json({ ok: false, error: result.error.issues[0].message });
    }
    const complaints = await db.similarComplaints(result.data);
    res.status(200).json({ ok: true, complaints });
  } catch (err) {
    next(err);
  }
});

// Filters for the admin complaint table. Every value is optional, so an empty
// query string simply returns every complaint.
const adminFilterSchema = z.object({
  q: z.string().trim().max(80, 'Search text is too long.').optional(),
  status: z.enum(['Pending', 'In Progress', 'Resolved', 'Rejected'], { errorMap: () => ({ message: 'Choose a valid status.' }) }).optional(),
  ward: z.enum(COMPLAINT_WARDS, { errorMap: () => ({ message: 'Choose a valid ward.' }) }).optional(),
  category: z.enum(COMPLAINT_CATEGORIES, { errorMap: () => ({ message: 'Choose a valid category.' }) }).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01.').optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01.').optional(),
  late: z.enum(['1'], { errorMap: () => ({ message: 'Choose a valid late filter.' }) }).optional()
});

function parseAdminFilters(query) {
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const raw = {};
  for (const key of ['q', 'status', 'ward', 'category', 'from', 'to', 'late']) {
    const value = text(query[key]);
    if (value) raw[key] = value;
  }
  const result = adminFilterSchema.safeParse(raw);
  if (!result.success) {
    return { error: result.error.issues[0].message };
  }
  const filters = result.data;
  if (filters.from && filters.to && filters.from > filters.to) {
    return { error: 'The From date must be before the To date.' };
  }
  return { filters };
}

// The admin table reads one page here. It never asks for the whole table.
app.get('/api/complaints/admin', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const parsed = parseAdminFilters(req.query);
    if (parsed.error) {
      return res.status(400).json({ ok: false, error: parsed.error });
    }
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const pageSize = 20;
    const result = await db.adminComplaints({
      ...parsed.filters,
      limit: pageSize,
      offset: (page - 1) * pageSize
    });
    res.status(200).json({
      ok: true,
      complaints: result.complaints,
      total: result.total,
      allTotal: result.allTotal,
      page,
      pageSize
    });
  } catch (err) {
    next(err);
  }
});

// A date written the Indian way, as the sheet shows it: 17 Dec 2026.
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function indianDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!match) return '';
  const month = SHORT_MONTHS[Number(match[2]) - 1];
  return month ? Number(match[3]) + ' ' + month + ' ' + match[1] : '';
}

// Escape one CSV value. Text fields are quoted, so a comma in an address does
// not break the file and a phone number stays text.
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

// CSV of the current filter, for the admin only.
app.get('/api/complaints/admin/export.csv', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const parsed = parseAdminFilters(req.query);
    if (parsed.error) {
      return res.status(400).json({ ok: false, error: parsed.error });
    }
    const result = await db.adminComplaints({ ...parsed.filters, limit: 100000, offset: 0, history: false });
    const day = (value) => (value ? String(value).slice(0, 10) : '');
    const lines = [[
      'Complaint Code', 'Title', 'Category', 'Ward', 'Address', 'Status',
      'Citizen Name', 'Citizen Phone', 'Created Date', 'Last Update',
      'Target date', 'Days late'
    ].map(csvCell).join(',')];
    for (const complaint of result.complaints) {
      lines.push([
        complaint.complaint_code,
        complaint.title,
        complaint.category,
        complaint.ward,
        complaint.address,
        complaint.status,
        complaint.citizen_name,
        complaint.citizen_phone,
        day(complaint.created_at),
        day(complaint.last_update),
        indianDay(complaint.due_date),
        Number(complaint.days_late) > 0 ? String(Number(complaint.days_late)) : ''
      ].map(csvCell).join(','));
    }
    // Use the Indian date, so the file shows today even just after midnight.
    const stamp = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="complaints-' + stamp + '.csv"');
    // The byte order mark helps Excel read the em dash in a ward name.
    res.status(200).send('\uFEFF' + lines.join('\r\n') + '\r\n');
  } catch (err) {
    next(err);
  }
});

app.patch('/api/complaints/:id/status', requireAuth, requireRole('officer', 'admin'), upload.array('proof', MAX_PROOF_FILES), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, officerResponse } = req.body;

    const allowed = ['Pending', 'In Progress', 'Resolved', 'Rejected'];
    if (!status || !allowed.includes(status)) {
      return res.status(400).json({ ok: false, error: 'Invalid status. Use Pending, In Progress, Resolved or Rejected.' });
    }

    // Work done photos follow the same rules as the citizen photos: a real
    // JPG, PNG or WEBP, at most 5 MB each, with a small copy for lists.
    const proofFiles = [];
    for (const file of req.files || []) {
      const mime = imageKind(file.buffer);
      if (!mime) {
        return res.status(400).json({ ok: false, error: NOT_A_PHOTO });
      }
      proofFiles.push({ mime, bytes: file.buffer, list: await makeListCopy(file.buffer) });
    }

    // Officer id and name come from the token, not the request body.
    const updated = await db.updateComplaintStatus({
      id,
      status,
      officerResponse,
      officerId: req.user.id,
      officerName: req.user.name || req.user.email,
      proofFiles
    });
    if (!updated) {
      return res.status(404).json({ ok: false, error: 'Complaint not found.' });
    }
    res.status(200).json({ ok: true, complaint: updated });
  } catch (err) {
    next(err);
  }
});

// --- Duplicate complaints (B18) ---
// A complaint can be marked as a copy of one main complaint, and the mark can
// be taken off again. Both are for officers and admins only.
const duplicateSchema = z.object({
  of: z.string().trim().min(3, 'Choose the complaint it copies.').max(40, 'Complaint code is too long.')
});

// Search for the main complaint: a code or a few words, at most five results.
app.get('/api/complaints/lookup', requireAuth, requireRole('officer', 'admin'), async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    const complaints = await db.searchComplaints(q, 5);
    res.status(200).json({ ok: true, complaints });
  } catch (err) {
    next(err);
  }
});

app.post('/api/complaints/:id/duplicate', requireAuth, requireRole('officer', 'admin'), validate(duplicateSchema), async (req, res, next) => {
  try {
    const result = await db.markComplaintDuplicate({
      code: req.params.id,
      of: req.body.of,
      changedBy: req.user.name || req.user.email
    });
    if (result.error) {
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    res.status(200).json({ ok: true, complaint: result.complaint });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/complaints/:id/duplicate', requireAuth, requireRole('officer', 'admin'), async (req, res, next) => {
  try {
    const result = await db.removeComplaintDuplicate({
      code: req.params.id,
      changedBy: req.user.name || req.user.email
    });
    if (result.error) {
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    res.status(200).json({ ok: true, complaint: result.complaint });
  } catch (err) {
    next(err);
  }
});

// --- Bulk changes (B19) ---
// Up to 50 complaints in one go, for officers and admins. Each code is checked
// on its own, so the answer can say how many went through.
const bulkIdsSchema = z.object({
  ids: z.array(z.string().trim().min(3, 'Choose at least one complaint.').max(40))
    .min(1, 'Choose at least one complaint.')
    .max(50, 'Choose 50 complaints or fewer.')
});
const bulkStatusSchema = bulkIdsSchema.extend({
  status: z.enum(['Pending', 'In Progress', 'Resolved', 'Rejected'], { errorMap: () => ({ message: 'Choose a valid status.' }) })
});
const bulkAssignSchema = bulkIdsSchema.extend({
  officerId: z.coerce.number().int().min(1, 'Choose an officer.')
});

// The schema message is enough for the form, but the list is long, so the
// limit gets its own plain answer.
function bulkLimit(req, res, next) {
  if (Array.isArray(req.body && req.body.ids) && req.body.ids.length > 50) {
    return res.status(400).json({ ok: false, error: 'Choose 50 complaints or fewer.' });
  }
  next();
}

app.post('/api/complaints/bulk/status', requireAuth, requireRole('officer', 'admin'), bulkLimit, validate(bulkStatusSchema), async (req, res, next) => {
  try {
    const result = await db.bulkChangeStatus({
      codes: req.body.ids,
      status: req.body.status,
      changedBy: req.user.name || req.user.email
    });
    res.status(200).json({ ok: true, changed: result.changed.length, failed: result.failed, total: req.body.ids.length });
  } catch (err) {
    next(err);
  }
});

app.post('/api/complaints/bulk/assign', requireAuth, requireRole('officer', 'admin'), bulkLimit, validate(bulkAssignSchema), async (req, res, next) => {
  try {
    const result = await db.bulkAssignOfficer({
      codes: req.body.ids,
      officerId: req.body.officerId,
      changedBy: req.user.name || req.user.email
    });
    if (result.error) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    res.status(200).json({ ok: true, changed: result.changed.length, failed: result.failed, total: req.body.ids.length, officer: result.officer });
  } catch (err) {
    next(err);
  }
});

// --- Pickups Routes ---
app.post('/api/pickups', requireAuth, upload.single('photo'), validate(pickupSchema), async (req, res, next) => {
  try {
    const { address, wasteType, scheduledDate } = req.body;
    let photo = null;
    if (req.file) {
      const mime = imageKind(req.file.buffer);
      if (!mime) return res.status(400).json({ ok: false, error: NOT_A_PHOTO });
      photo = { mime, bytes: req.file.buffer, list: await makeListCopy(req.file.buffer) };
    }
    const pickup = await db.schedulePickup({ address, wasteType, scheduledDate, citizenEmail: req.user.email, photo });
    res.status(201).json({ ok: true, pickup });
  } catch (err) {
    next(err);
  }
});

app.get('/api/pickups', requireAuth, async (req, res, next) => {
  try {
    const pickups = await db.getPickups(req.user.email, req.user.role);
    res.status(200).json({ ok: true, pickups });
  } catch (err) {
    next(err);
  }
});

// An admin may remove a pickup request. The owner may remove their own.
app.delete('/api/pickups/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(404).json({ ok: false, error: 'Pickup not found.' });
    }
    const removed = await db.deletePickup(id, req.user.email, req.user.role);
    if (!removed) return res.status(404).json({ ok: false, error: 'Pickup not found.' });
    res.status(200).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// --- Feedback on a resolved complaint ---
app.post('/api/complaints/:id/feedback', requireAuth, validate(feedbackSchema), async (req, res, next) => {
  try {
    const row = await db.db.prepare('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?').get(req.params.id, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'Complaint not found.' });
    if (row.citizen_email !== req.user.email) return res.status(403).json({ ok: false, error: 'You can only rate your own complaint.' });
    if (row.status !== 'Resolved') return res.status(400).json({ ok: false, error: 'You can rate a complaint only after it is resolved.' });
    const { rating, comment } = req.body;
    try {
      const feedback = await db.addFeedback({ complaintId: row.id, citizenEmail: req.user.email, rating, comment });
      return res.status(201).json({ ok: true, feedback });
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        return res.status(409).json({ ok: false, error: 'Feedback already submitted for this complaint.' });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

app.get('/api/complaints/:id/feedback', requireAuth, async (req, res, next) => {
  try {
    const row = await db.db.prepare('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?').get(req.params.id, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'Complaint not found.' });
    const isOwner = row.citizen_email === req.user.email;
    const isStaff = req.user.role === 'officer' || req.user.role === 'admin';
    if (!isOwner && !isStaff) return res.status(403).json({ ok: false, error: 'You do not have permission for this.' });
    const feedback = await db.getFeedback(row.id);
    res.status(200).json({ ok: true, feedback });
  } catch (err) {
    next(err);
  }
});

// --- Correction requests ---
app.post('/api/corrections', requireAuth, validate(correctionSchema), async (req, res, next) => {
  try {
    let complaintId = req.body.complaintId;
    if (!complaintId && req.body.complaintCode) {
      const found = await db.db.prepare('SELECT id FROM complaints WHERE complaint_code = ?').get(req.body.complaintCode);
      complaintId = found ? found.id : null;
    }
    const message = req.body.message;
    const row = complaintId ? await db.db.prepare('SELECT * FROM complaints WHERE id = ?').get(complaintId) : null;
    if (!row) return res.status(404).json({ ok: false, error: 'Complaint not found.' });
    if (row.citizen_email !== req.user.email) return res.status(403).json({ ok: false, error: 'You can only correct your own complaint.' });
    const correction = await db.addCorrection({ complaintId, citizenEmail: req.user.email, message });
    res.status(201).json({ ok: true, correction });
  } catch (err) {
    next(err);
  }
});

app.get('/api/corrections', requireAuth, async (req, res, next) => {
  try {
    const all = req.user.role === 'admin';
    const corrections = await db.getCorrections({ citizenEmail: req.user.email, all });
    res.status(200).json({ ok: true, corrections });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/corrections/:id', requireAuth, requireRole('admin'), validate(correctionUpdateSchema), async (req, res, next) => {
  try {
    const { status, adminNote } = req.body;
    const updated = await db.updateCorrection(req.params.id, { status, adminNote });
    if (!updated) return res.status(404).json({ ok: false, error: 'Correction not found.' });
    res.status(200).json({ ok: true, correction: updated });
  } catch (err) {
    next(err);
  }
});

// --- Officer replies on a complaint ---
app.post('/api/complaints/:id/replies', requireAuth, requireRole('officer', 'admin'), validate(replySchema), async (req, res, next) => {
  try {
    const row = await db.db.prepare('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?').get(req.params.id, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'Complaint not found.' });
    const { message } = req.body;
    const reply = await db.addReply({ complaintId: row.id, officerEmail: req.user.email, officerName: req.user.name, message });
    res.status(201).json({ ok: true, reply });
  } catch (err) {
    next(err);
  }
});

app.get('/api/complaints/:id/replies', requireAuth, async (req, res, next) => {
  try {
    const row = await db.db.prepare('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?').get(req.params.id, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'Complaint not found.' });
    const isOwner = row.citizen_email === req.user.email;
    const isStaff = req.user.role === 'officer' || req.user.role === 'admin';
    if (!isOwner && !isStaff) return res.status(403).json({ ok: false, error: 'You do not have permission for this.' });
    const replies = await db.getReplies(row.id);
    res.status(200).json({ ok: true, replies });
  } catch (err) {
    next(err);
  }
});

// --- Admin Analytics Routes ---
app.get('/api/admin/stats', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const stats = await db.getAdminStats();
    res.status(200).json({ ok: true, stats });
  } catch (err) {
    next(err);
  }
});

// --- Month report (admin and officer) ---
// Month is YYYY-MM; a missing month means the current month in India.
const reportQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12.').optional(),
  ward: z.enum(COMPLAINT_WARDS, { errorMap: () => ({ message: 'Choose a valid ward.' }) }).optional()
});

app.get('/api/reports/summary', requireAuth, requireRole('admin', 'officer'), async (req, res, next) => {
  try {
    const raw = {};
    for (const key of ['month', 'ward']) {
      const value = typeof req.query[key] === 'string' ? req.query[key].trim() : '';
      if (value) raw[key] = value;
    }
    const parsed = reportQuerySchema.safeParse(raw);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: parsed.error.issues[0].message });
    }
    const month = parsed.data.month || new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit'
    }).format(new Date());
    const report = await db.getReportSummary({ month, ward: parsed.data.ward || null });
    res.status(200).json({ ok: true, report });
  } catch (err) {
    next(err);
  }
});

// --- Announcements (public read, admin write) ---
app.get('/api/announcements', async (req, res, next) => {
  try {
    const announcements = await db.getAnnouncements();
    res.status(200).json({ ok: true, announcements });
  } catch (err) {
    next(err);
  }
});

app.post('/api/announcements', requireAuth, requireRole('admin'), validate(announcementSchema), async (req, res, next) => {
  try {
    const { title, body, category } = req.body;
    const announcement = await db.createAnnouncement({ title, body, category, authorEmail: req.user.email });
    res.status(201).json({ ok: true, announcement });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/announcements/:id', requireAuth, requireRole('admin'), validate(announcementUpdateSchema), async (req, res, next) => {
  try {
    const { title, body, category, active } = req.body;
    const updated = await db.updateAnnouncement(req.params.id, { title, body, category, active });
    if (!updated) return res.status(404).json({ ok: false, error: 'Announcement not found.' });
    res.status(200).json({ ok: true, announcement: updated });
  } catch (err) {
    next(err);
  }
});

// --- Admin: officer management ---
app.get('/api/admin/officers', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const officers = await db.getOfficers();
    res.status(200).json({ ok: true, officers });
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/officers', requireAuth, requireRole('admin'), validate(z.object({
  name: z.string().trim().min(2, 'Name must be 2 to 60 letters and spaces.').max(60, 'Name must be 2 to 60 letters and spaces.')
    .regex(/^[A-Za-z ]+$/, 'Name must be 2 to 60 letters and spaces.'),
  email: z.string().trim().toLowerCase().email('Enter a valid email address.'),
  password: passwordSchema,
  ward: z.string().trim().optional(),
  department: z.string().trim().optional()
})), async (req, res, next) => {
  try {
    const { name, email, password, ward, department } = req.body;
    const result = await db.createOfficer({ name, email, password, ward, department });
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    if (err.statusCode === 409) {
      return res.status(409).json({ ok: false, error: err.message });
    }
    if (/UNIQUE constraint failed: users\.email/i.test(err.message)) {
      return res.status(409).json({ ok: false, error: 'This email is already registered. Please login.' });
    }
    next(err);
  }
});

// An admin may reset the password of a citizen or an officer, by email.
app.post('/api/admin/password-reset', requireAuth, requireRole('admin'), validate(z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address.'),
  password: passwordSchema
})), async (req, res, next) => {
  try {
    const user = await db.resetPasswordByEmail(req.body.email, req.body.password);
    if (!user) return res.status(404).json({ ok: false, error: 'No citizen or officer uses this email.' });
    res.status(200).json({ ok: true, user });
  } catch (err) {
    next(err);
  }
});

// An admin may also set a new password for an officer. A new password goes
// through the same rules as registration.
const officerUpdateSchema = z.object({
  ward: z.string().trim().optional(),
  department: z.string().trim().optional(),
  active: z.coerce.number().int().min(0).max(1).optional(),
  password: passwordSchema.optional()
});

app.patch('/api/admin/officers/:id', requireAuth, requireRole('admin'), validate(officerUpdateSchema), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { ward, department, active, password } = req.body || {};
    // A password change alone must not touch the ward or the active flag.
    if (password !== undefined) {
      const officer = await db.resetOfficerPassword(id, password);
      if (!officer) {
        return res.status(404).json({ ok: false, error: 'Officer not found.' });
      }
      return res.status(200).json({ ok: true, user: officer, message: 'Password updated.' });
    }
    const updated = await db.updateOfficer(id, { ward, department, active });
    if (!updated) {
      return res.status(404).json({ ok: false, error: 'Officer not found.' });
    }
    res.status(200).json({ ok: true, user: updated });
  } catch (err) {
    next(err);
  }
});

// ==========================================
// 5. 404 & CENTRALIZED ERROR HANDLING
// ==========================================

// Catch-all for undefined routes
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Route not found' });
});

// Centralized Express Error Handler
app.use(async (err, req, res, next) => {
  console.error('API Error:', err.message || err);

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        ok: false,
        error: `Each photo must be ${MAX_UPLOAD_MB} MB or smaller. Please remove the big file and try again.`
      });
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE') {
      if (err.field === 'proof') {
        return res.status(400).json({ ok: false, error: `You can add up to ${MAX_PROOF_FILES} work done photos.` });
      }
      return res.status(400).json({
        ok: false,
        error: `Use the "evidence" field and send at most ${MAX_EVIDENCE_FILES} files.`
      });
    }
    return res.status(400).json({ ok: false, error: `File upload error: ${err.message}` });
  }

  // A broken JSON body is a client mistake. Answer in plain words, not with
  // the parser's own message.
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'The request could not be read. Please try again.' });
  }

  if (/Invalid file type|not a photo/i.test(err.message || '')) {
    return res.status(400).json({ ok: false, error: err.message });
  }

  const statusCode = err.statusCode || err.status || 500;
  // A server fault never reaches the browser as a stack trace or a database
  // message. The full error stays in the server log.
  const shown = statusCode >= 500
    ? 'Something went wrong on our side. Please try again.'
    : (err.message || 'Internal Server Error');
  res.status(statusCode).json({ ok: false, error: shown });
});

// ==========================================
// 6. START SERVER
// ==========================================
db.initDatabase()
  .then(() => db.bootstrapAdmin())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`🚀 Server running on http://localhost:${PORT}`);
      console.log(`   Database: ${db.dbPath}`);
      console.log(`   Max upload: ${MAX_UPLOAD_MB} MB`);
      console.log(`   CORS origins: ${CORS_ORIGINS.length ? CORS_ORIGINS.join(', ') : 'any'}`);
    });
  })
  .catch((err) => {
    console.error('Database startup failed:', err.message);
    process.exit(1);
  });