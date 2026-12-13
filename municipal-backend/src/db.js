const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me';

// Database file comes from DATABASE_FILE. Relative paths are resolved from the backend folder.
const databaseFile = process.env.DATABASE_FILE || './data/municipal.db';
const dbPath = path.resolve(__dirname, '..', databaseFile);

// SQLite cannot create a missing folder, so create it first.
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

// Initialize SQLite database
const db = new Database(dbPath);

// Enable Foreign Keys
db.pragma('foreign_keys = ON');

// Initialize database schema
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    phone TEXT,
    role TEXT DEFAULT 'citizen',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS complaints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_code TEXT UNIQUE NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    ward TEXT,
    address TEXT,
    citizen_email TEXT,
    status TEXT DEFAULT 'Pending',
    evidence_url TEXT,
    evidence_urls TEXT,
    officer_response TEXT,
    officer_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS pickups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address TEXT NOT NULL,
    waste_type TEXT NOT NULL,
    scheduled_date TEXT NOT NULL,
    citizen_email TEXT,
    status TEXT DEFAULT 'Scheduled',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Older database files do not have the evidence_urls column yet.
const complaintColumns = db.prepare('PRAGMA table_info(complaints)').all().map((column) => column.name);
if (!complaintColumns.includes('evidence_urls')) {
  db.exec('ALTER TABLE complaints ADD COLUMN evidence_urls TEXT');
}

// --- Authentication Helper Functions ---
async function registerUser({ name, email, password, phone }) {
  const hashedPassword = await bcrypt.hash(password, 10);
  const stmt = db.prepare(`
    INSERT INTO users (name, email, password, phone)
    VALUES (?, ?, ?, ?)
  `);
  const info = stmt.run(name, email, hashedPassword, phone || null);
  const user = { id: info.lastInsertRowid, name, email, role: 'citizen' };
  const token = jwt.sign(user, JWT_SECRET, { expiresIn: '7d' });
  return { user, token };
}

async function loginUser({ email, password }) {
  const stmt = db.prepare('SELECT * FROM users WHERE email = ?');
  const user = stmt.get(email);
  if (!user) {
    throw new Error('Invalid email or password.');
  }

  const valid = await bcrypt.compare(password, user.password);
  if (!valid) {
    throw new Error('Invalid email or password.');
  }

  const userPayload = { id: user.id, name: user.name, email: user.email, role: user.role };
  const token = jwt.sign(userPayload, JWT_SECRET, { expiresIn: '7d' });
  return { user: userPayload, token };
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

// --- Complaint Helper Functions ---
// A complaint stores all evidence paths as a JSON list. The first path also goes
// into evidence_url so older code still finds one file.
function publicComplaint(row) {
  if (!row) return row;
  let urls = [];
  if (row.evidence_urls) {
    try {
      const parsed = JSON.parse(row.evidence_urls);
      if (Array.isArray(parsed)) urls = parsed.filter(Boolean);
    } catch (err) {
      urls = [];
    }
  }
  if (!urls.length && row.evidence_url) urls = [row.evidence_url];
  const { evidence_urls, ...rest } = row;
  return { ...rest, evidence_url: urls[0] || null, evidence_urls: urls };
}

async function createComplaint({ description, category, ward, address, citizenEmail, evidenceUrl, evidenceUrls }) {
  const complaintCode = `MCC-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
  const urls = Array.isArray(evidenceUrls) ? evidenceUrls.filter(Boolean) : (evidenceUrl ? [evidenceUrl] : []);
  const stmt = db.prepare(`
    INSERT INTO complaints (complaint_code, description, category, ward, address, citizen_email, evidence_url, evidence_urls)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = stmt.run(complaintCode, description, category, ward || null, address || null, citizenEmail || null, urls[0] || null, urls.length ? JSON.stringify(urls) : null);

  return publicComplaint(db.prepare('SELECT * FROM complaints WHERE id = ?').get(info.lastInsertRowid));
}

async function getComplaints({ email, role } = {}) {
  if (role === 'officer' || role === 'admin') {
    return db.prepare('SELECT * FROM complaints ORDER BY created_at DESC').all().map(publicComplaint);
  }
  if (email) {
    return db.prepare('SELECT * FROM complaints WHERE citizen_email = ? ORDER BY created_at DESC').all(email).map(publicComplaint);
  }
  return db.prepare('SELECT * FROM complaints ORDER BY created_at DESC').all().map(publicComplaint);
}

async function updateComplaintStatus({ id, status, officerResponse, officerId }) {
  const stmt = db.prepare(`
    UPDATE complaints
    SET status = COALESCE(?, status),
        officer_response = COALESCE(?, officer_response),
        officer_id = COALESCE(?, officer_id)
    WHERE id = ? OR complaint_code = ?
  `);
  stmt.run(status || null, officerResponse || null, officerId || null, id, id);
  return publicComplaint(db.prepare('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?').get(id, id));
}

// --- Pickup Helper Functions ---
async function schedulePickup({ address, wasteType, scheduledDate, citizenEmail }) {
  const stmt = db.prepare(`
    INSERT INTO pickups (address, waste_type, scheduled_date, citizen_email)
    VALUES (?, ?, ?, ?)
  `);
  const info = stmt.run(address, wasteType, scheduledDate, citizenEmail || null);
  return db.prepare('SELECT * FROM pickups WHERE id = ?').get(info.lastInsertRowid);
}

async function getPickups(email) {
  if (email) {
    return db.prepare('SELECT * FROM pickups WHERE citizen_email = ? ORDER BY created_at DESC').all(email);
  }
  return db.prepare('SELECT * FROM pickups ORDER BY created_at DESC').all();
}

// --- Admin Analytics Helper Functions ---
async function getAdminStats() {
  const total = db.prepare('SELECT COUNT(*) as count FROM complaints').get().count;
  const pending = db.prepare("SELECT COUNT(*) as count FROM complaints WHERE status = 'Pending'").get().count;
  const inProgress = db.prepare("SELECT COUNT(*) as count FROM complaints WHERE status = 'In Progress'").get().count;
  const resolved = db.prepare("SELECT COUNT(*) as count FROM complaints WHERE status = 'Resolved'").get().count;

  return { totalComplaints: total, pending, inProgress, resolved };
}

// Export database instance and helper functions required by server.js
module.exports = {
  db,
  dbPath,
  registerUser,
  loginUser,
  verifyToken,
  createComplaint,
  getComplaints,
  updateComplaintStatus,
  schedulePickup,
  getPickups,
  getAdminStats
};