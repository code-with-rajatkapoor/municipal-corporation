const { createClient } = require('@libsql/client');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// JWT_SECRET is required in every environment. Stop at startup if it is missing.
if (!process.env.JWT_SECRET) {
  console.error('FATAL ERROR: JWT_SECRET is missing. Set it in the environment before starting the server.');
  process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET;

// The database is a libsql database. TURSO_DATABASE_URL points either at a local
// file (file:./data/municipal.db) or at a hosted database. DATABASE_FILE is still
// used as the old way to pick a local file.
function resolveDatabase() {
  const fromEnv = String(process.env.TURSO_DATABASE_URL || '').trim();
  if (fromEnv) {
    return fromEnv;
  }
  const file = process.env.DATABASE_FILE || './data/municipal.db';
  return 'file:' + path.resolve(__dirname, '..', file);
}

const databaseUrl = resolveDatabase();
const isFile = databaseUrl.startsWith('file:');

// A local file needs its folder. A hosted database does not.
if (isFile) {
  const filePath = databaseUrl.slice('file:'.length);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

const client = createClient({
  url: databaseUrl,
  authToken: process.env.TURSO_AUTH_TOKEN || undefined
});

// Small wrappers, so every query reads like the old code.
async function all(sql, args = []) {
  const result = await client.execute({ sql, args });
  return result.rows;
}

async function get(sql, args = []) {
  const rows = await all(sql, args);
  return rows[0] || null;
}

async function run(sql, args = []) {
  return client.execute({ sql, args });
}

// libsql may return a bigint id. JSON and JWT need a normal number.
function insertedId(result) {
  return Number(result.lastInsertRowid || 0);
}

// The schema is created once at startup, then small migrations follow.
async function initDatabase() {
  await client.executeMultiple(`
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

  CREATE TABLE IF NOT EXISTS complaint_status_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    changed_by TEXT NOT NULL DEFAULT 'System',
    proof_urls TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (complaint_id) REFERENCES complaints(id) ON DELETE CASCADE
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

  CREATE TABLE IF NOT EXISTS complaint_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_id INTEGER NOT NULL,
    citizen_email TEXT NOT NULL,
    rating INTEGER NOT NULL,
    comment TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(complaint_id)
  );

  CREATE TABLE IF NOT EXISTS correction_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_id INTEGER NOT NULL,
    citizen_email TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT DEFAULT 'Pending',
    admin_note TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS officer_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_id INTEGER NOT NULL,
    officer_email TEXT NOT NULL,
    officer_name TEXT,
    message TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_id INTEGER,
    pickup_id INTEGER,
    mime TEXT NOT NULL,
    bytes BLOB NOT NULL,
    role TEXT DEFAULT 'evidence',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS file_list_copies (
    file_id INTEGER PRIMARY KEY,
    mime TEXT NOT NULL,
    bytes BLOB NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    category TEXT NOT NULL,
    published_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    author_email TEXT,
    active INTEGER DEFAULT 1
  );
`);

  // A local file is the only place that can hold the foreign key setting.
  if (isFile) {
    try {
      await client.execute('PRAGMA foreign_keys = ON');
    } catch (err) {
      // A hosted database may ignore this pragma. The tables still work.
    }
  }

  // Older database files do not have the evidence_urls column yet.
  const complaintColumns = (await all('PRAGMA table_info(complaints)')).map((column) => column.name);
  if (!complaintColumns.includes('evidence_urls')) {
    await client.execute('ALTER TABLE complaints ADD COLUMN evidence_urls TEXT');
  }

  // Older database files do not have photo_url on pickups yet.
  const pickupColumns = (await all('PRAGMA table_info(pickups)')).map((column) => column.name);
  if (!pickupColumns.includes('photo_url')) {
    await client.execute('ALTER TABLE pickups ADD COLUMN photo_url TEXT');
  }

  // Older database files have no role on a photo yet. Every old photo is evidence.
  const fileColumns = (await all('PRAGMA table_info(files)')).map((column) => column.name);
  if (!fileColumns.includes('role')) {
    await client.execute("ALTER TABLE files ADD COLUMN role TEXT DEFAULT 'evidence'");
  }

  // Work done photos sit on the status history entry they were saved with.
  const historyColumns = (await all('PRAGMA table_info(complaint_status_history)')).map((column) => column.name);
  if (!historyColumns.includes('proof_urls')) {
    await client.execute('ALTER TABLE complaint_status_history ADD COLUMN proof_urls TEXT');
  }

  // Duplicate marks (B18): the code of the complaint a complaint copies, and a
  // short note on a status history entry that needs one.
  if (!complaintColumns.includes('duplicate_of')) {
    await client.execute('ALTER TABLE complaints ADD COLUMN duplicate_of TEXT');
  }
  if (!historyColumns.includes('note')) {
    await client.execute('ALTER TABLE complaint_status_history ADD COLUMN note TEXT');
  }
  await client.execute('CREATE INDEX IF NOT EXISTS idx_complaints_duplicate_of ON complaints(duplicate_of)');

  // Older database files do not have ward, department or active on users yet.
  const userColumns = (await all('PRAGMA table_info(users)')).map((column) => column.name);
  if (!userColumns.includes('ward')) {
    await client.execute('ALTER TABLE users ADD COLUMN ward TEXT');
  }
  if (!userColumns.includes('department')) {
    await client.execute('ALTER TABLE users ADD COLUMN department TEXT');
  }
  if (!userColumns.includes('active')) {
    await client.execute('ALTER TABLE users ADD COLUMN active INTEGER DEFAULT 1');
  }
}

// --- Authentication Helper Functions ---
async function registerUser({ name, email, password, phone }) {
  return createUser({ name, email, password, phone, role: 'citizen' });
}

async function createUser({ name, email, password, phone, role, ward, department }) {
  const hashedPassword = await bcrypt.hash(password, 10);
  const info = await run(`
    INSERT INTO users (name, email, password, phone, role, ward, department, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `, [name, email, hashedPassword, phone || null, role || 'citizen', ward || null, department || null]);
  const user = { id: insertedId(info), name, email, role: role || 'citizen', ward: ward || null, department: department || null };
  const token = jwt.sign({ id: user.id, name: user.name, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
  return { user, token };
}

async function loginUser({ email, password }) {
  const user = await get('SELECT * FROM users WHERE email = ?', [email]);
  if (!user) {
    throw new Error('Invalid email or password.');
  }

  const valid = await bcrypt.compare(password, user.password);
  if (!valid) {
    throw new Error('Invalid email or password.');
  }

  // A deactivated officer or admin cannot log in.
  if ((user.role === 'officer' || user.role === 'admin') && user.active === 0) {
    const err = new Error('This account has been deactivated.');
    err.statusCode = 403;
    throw err;
  }

  const userPayload = { id: Number(user.id), name: user.name, email: user.email, role: user.role, ward: user.ward || null, department: user.department || null };
  const token = jwt.sign(userPayload, JWT_SECRET, { expiresIn: '7d' });
  return { user: userPayload, token };
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

// The token keeps only id, name, email and role, so the profile reads the row.
async function getUserById(id) {
  return get('SELECT id, name, email, phone, role, ward, department, active, created_at FROM users WHERE id = ?', [id]);
}

// Officers are managed by admins.
async function getOfficers() {
  return all('SELECT id, name, email, ward, department, created_at FROM users WHERE role = ? ORDER BY created_at DESC', ['officer']);
}

// An admin may turn an existing citizen into an officer. A second officer with
// the same email is refused, because the email is the login name.
async function createOfficer({ name, email, password, ward, department }) {
  const existing = await get('SELECT id, role, name FROM users WHERE email = ?', [email]);
  if (existing && existing.role === 'officer') {
    const err = new Error('This person is already an officer.');
    err.statusCode = 409;
    throw err;
  }
  if (existing) {
    const hashed = await bcrypt.hash(password, 10);
    await run("UPDATE users SET name = ?, password = ?, role = 'officer', ward = ?, department = ?, active = 1 WHERE id = ?",
      [name || existing.name, hashed, ward || null, department || null, existing.id]);
    return getUserById(existing.id);
  }
  return createUser({ name, email, password, role: 'officer', ward, department });
}

async function updateOfficer(id, { ward, department, active }) {
  const fields = [];
  const params = [];
  if (ward !== undefined) { fields.push('ward = ?'); params.push(ward); }
  if (department !== undefined) { fields.push('department = ?'); params.push(department); }
  if (active !== undefined) { fields.push('active = ?'); params.push(active ? 1 : 0); }
  if (!fields.length) return getUserById(id);
  params.push(id);
  await run('UPDATE users SET ' + fields.join(', ') + ' WHERE id = ? AND role = ?', params.concat('officer'));
  return getUserById(id);
}

// --- Account settings ---
// A signed-in user may change only the name, phone and ward.
// The email stays as it is, because it is the login name.
async function updateProfile(id, { name, phone, ward }) {
  const fields = [];
  const params = [];
  if (name !== undefined) { fields.push('name = ?'); params.push(name); }
  if (phone !== undefined) { fields.push('phone = ?'); params.push(phone || null); }
  if (ward !== undefined) { fields.push('ward = ?'); params.push(ward || null); }
  if (!fields.length) return getUserById(id);
  params.push(id);
  await run('UPDATE users SET ' + fields.join(', ') + ' WHERE id = ?', params);
  return getUserById(id);
}

// Check the current password, then store a fresh hash.
// The JWT stays valid, so the user keeps the current session.
async function changePassword(id, currentPassword, newPassword) {
  const row = await get('SELECT id, password FROM users WHERE id = ?', [id]);
  if (!row) {
    const err = new Error('Account not found.');
    err.statusCode = 404;
    throw err;
  }
  const ok = await bcrypt.compare(currentPassword, row.password);
  if (!ok) {
    const err = new Error('Your current password is not correct.');
    err.statusCode = 400;
    throw err;
  }
  const hashed = await bcrypt.hash(newPassword, 10);
  await run('UPDATE users SET password = ? WHERE id = ?', [hashed, id]);
  return true;
}

// An admin sets a new password for one officer. Citizens and admins are refused.
async function resetOfficerPassword(id, newPassword) {
  const hashed = await bcrypt.hash(newPassword, 10);
  const info = await run("UPDATE users SET password = ? WHERE id = ? AND role = 'officer'", [hashed, id]);
  if (Number(info.rowsAffected || 0) === 0) return null;
  return getUserById(id);
}

// An admin may set a new password for any citizen or officer, by email. The
// admin account itself stays out of this route.
async function resetPasswordByEmail(email, newPassword) {
  const user = await get('SELECT id, role FROM users WHERE email = ?', [email]);
  if (!user || user.role === 'admin') return null;
  const hashed = await bcrypt.hash(newPassword, 10);
  await run('UPDATE users SET password = ? WHERE id = ?', [hashed, user.id]);
  return getUserById(user.id);
}

// Create the first admin from env if none exists. Never hardcode a password.
async function bootstrapAdmin() {
  const row = await get("SELECT COUNT(*) c FROM users WHERE role = 'admin'");
  const count = Number(row ? row.c : 0);
  if (count > 0) return;
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) {
    console.warn('WARNING: No admin user exists and ADMIN_EMAIL/ADMIN_PASSWORD are not set. Set them in the environment to create an admin.');
    return;
  }
  const hashed = await bcrypt.hash(password, 10);
  const info = await run('INSERT INTO users (name, email, password, role, active) VALUES (?, ?, ?, ?, 1)', ['Admin', email, hashed, 'admin']);
  console.log('Created admin user:', email, '(id ' + insertedId(info) + ')');
}

// --- File Helper Functions ---
// Photos live in the database, so a free host can restart without losing them.
async function saveFile({ complaintId, pickupId, mime, bytes, list, role }) {
  // A photo is either citizen evidence (the default, also for old rows with no
  // value) or the officer's work done proof.
  const kind = role === 'proof' ? 'proof' : 'evidence';
  const info = await run('INSERT INTO files (complaint_id, pickup_id, mime, bytes, role) VALUES (?, ?, ?, ?, ?)', [
    complaintId || null,
    pickupId || null,
    mime || 'application/octet-stream',
    bytes,
    kind
  ]);
  const id = insertedId(info);
  // The small copy is optional. An older photo has none, and the page then
  // uses the full one.
  if (list && list.bytes) {
    await run('INSERT OR REPLACE INTO file_list_copies (file_id, mime, bytes) VALUES (?, ?, ?)', [
      id,
      list.mime || 'image/jpeg',
      list.bytes
    ]);
  }
  return id;
}

async function getFile(id) {
  return get('SELECT id, mime, bytes FROM files WHERE id = ?', [id]);
}

// The kind of photo and, for a work done photo, who owns the complaint.
async function getFileMeta(id) {
  return get(`
    SELECT f.id, f.complaint_id, COALESCE(f.role, 'evidence') AS role, c.citizen_email AS owner
    FROM files f
    LEFT JOIN complaints c ON c.id = f.complaint_id
    WHERE f.id = ?
  `, [id]);
}

async function getFileListCopy(id) {
  return get('SELECT file_id AS id, mime, bytes FROM file_list_copies WHERE file_id = ?', [id]);
}

// --- Complaint Helper Functions ---
// Status changes are kept in complaint_status_history, oldest first.
async function getStatusHistory(complaintId) {
  const rows = await all(`
    SELECT status, changed_by, created_at, proof_urls, note
    FROM complaint_status_history
    WHERE complaint_id = ?
    ORDER BY created_at ASC, id ASC
  `, [complaintId]);
  return rows.map((row) => {
    let proofs = [];
    if (row.proof_urls) {
      try {
        const parsed = JSON.parse(row.proof_urls);
        if (Array.isArray(parsed)) proofs = parsed.filter(Boolean);
      } catch (err) {
        proofs = [];
      }
    }
    const { proof_urls, ...rest } = row;
    return { ...rest, proof_urls: proofs };
  });
}

// A status change may carry work done photos. They hang on its history entry.
async function addStatusHistory(complaintId, status, changedBy, proofUrls, note) {
  const proofs = Array.isArray(proofUrls) && proofUrls.length ? JSON.stringify(proofUrls) : null;
  const info = await run(`
    INSERT INTO complaint_status_history (complaint_id, status, changed_by, proof_urls, note)
    VALUES (?, ?, ?, ?, ?)
  `, [complaintId, status, changedBy || 'System', proofs, note || null]);
  return insertedId(info);
}

// The work done photos of one complaint, oldest first.
async function getProofUrls(complaintId) {
  const rows = await all("SELECT id FROM files WHERE complaint_id = ? AND COALESCE(role, 'evidence') = 'proof' ORDER BY id ASC", [complaintId]);
  return rows.map((row) => '/api/files/' + row.id);
}

// B16: target days to fix a complaint, by category. This is the one place to
// change the rule; a category not in the list gets the default of 3 days.
const TARGET_DAYS = {
  'Garbage / Sanitation': 2,
  'Street Light': 3,
  'Road Damage': 7,
  'Water Supply / Leakage': 1,
  'Drainage / Sewage': 3,
  'Public Toilet': 2,
  'Stray Animals': 3,
  'Illegal Dumping': 2
};
const DEFAULT_TARGET_DAYS = 3;

function targetDaysFor(category) {
  return Object.prototype.hasOwnProperty.call(TARGET_DAYS, category) ? TARGET_DAYS[category] : DEFAULT_TARGET_DAYS;
}

// The same table as SQL, so the database works out the due date itself and no
// list of complaints ever has to come to the phone for counting.
function targetDaysSql(column) {
  const whens = Object.keys(TARGET_DAYS)
    .map((name) => "WHEN '" + name.replace(/'/g, "''") + "' THEN " + TARGET_DAYS[name])
    .join(' ');
  return 'CASE ' + column + ' ' + whens + ' ELSE ' + DEFAULT_TARGET_DAYS + ' END';
}

// The due date of a complaint row: created_at + target days of its category.
function dueDateSql(alias) {
  return "date(" + alias + ".created_at, '+' || (" + targetDaysSql(alias + '.category') + ") || ' days')";
}

// Whole days late for an unsolved complaint whose due date has passed, else 0.
// Solved means Resolved, Closed or Rejected.
function daysLateSql(alias) {
  const due = dueDateSql(alias);
  return "(CASE WHEN LOWER(COALESCE(" + alias + ".status, 'Pending')) NOT IN ('resolved', 'closed', 'rejected')"
    + " AND date('now') > " + due
    + " THEN CAST(julianday(date('now')) - julianday(" + due + ") AS INTEGER) ELSE 0 END)";
}

// The same two values in JavaScript, for one complaint at a time. Nothing is
// stored, so a due date can never go stale.
function dueFields(createdAt, category, status) {
  const targetDays = targetDaysFor(category);
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(createdAt || '').trim());
  if (!match) return { target_days: targetDays, due_date: null, days_late: 0 };
  const created = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const due = created + targetDays * 86400000;
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const solved = ['resolved', 'closed', 'rejected'].includes(String(status || 'Pending').trim().toLowerCase());
  const daysLate = solved ? 0 : Math.max(0, Math.floor((today - due) / 86400000));
  return { target_days: targetDays, due_date: new Date(due).toISOString().slice(0, 10), days_late: daysLate };
}

// How many complaints were marked as copies of this one. A count only.
async function duplicateCountFor(code) {
  const row = await get('SELECT COUNT(*) AS count FROM complaints WHERE duplicate_of = ?', [code]);
  return Number(row ? row.count : 0);
}

// The short public view of the complaint a duplicate copies, so a citizen can
// open its Track even when that complaint belongs to someone else.
async function duplicateMainFor(code) {
  const row = await get('SELECT complaint_code, category, ward, status, created_at FROM complaints WHERE complaint_code = ?', [code]);
  if (!row) return null;
  return {
    complaint_code: row.complaint_code,
    category: row.category,
    ward: row.ward,
    status: row.status,
    created_at: row.created_at,
    duplicate_count: await duplicateCountFor(row.complaint_code),
    ...dueFields(row.created_at, row.category, row.status)
  };
}

// A complaint stores all evidence paths as a JSON list. The first path also goes
// into evidence_url so older code still finds one file.
async function publicComplaint(row) {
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
  return {
    ...rest,
    evidence_url: urls[0] || null,
    evidence_urls: urls,
    proof_urls: await getProofUrls(row.id),
    status_history: await getStatusHistory(row.id),
    ...dueFields(row.created_at, row.category, row.status),
    duplicate_of: row.duplicate_of || null,
    duplicate_count: await duplicateCountFor(row.complaint_code),
    duplicate_main: row.duplicate_of ? await duplicateMainFor(row.duplicate_of) : null
  };
}

async function createComplaint({ description, category, ward, address, citizenEmail, evidenceFiles }) {
  const files = Array.isArray(evidenceFiles) ? evidenceFiles.filter((file) => file && file.bytes) : [];
  const year = new Date().getFullYear();
  // The six random digits can collide with an existing code. Retry a few times.
  for (let attempt = 0; attempt < 5; attempt++) {
    const complaintCode = `MCC-${year}-${Math.floor(100000 + Math.random() * 900000)}`;
    try {
      const info = await run(`
        INSERT INTO complaints (complaint_code, description, category, ward, address, citizen_email)
        VALUES (?, ?, ?, ?, ?, ?)
      `, [complaintCode, description, category, ward || null, address || null, citizenEmail || null]);
      const newId = insertedId(info);
      // Save each photo as a row, then keep its /api/files path on the complaint.
      const paths = [];
      for (const file of files) {
        const fileId = await saveFile({ complaintId: newId, mime: file.mime, bytes: file.bytes, list: file.list });
        paths.push('/api/files/' + fileId);
      }
      if (paths.length) {
        await run('UPDATE complaints SET evidence_url = ?, evidence_urls = ? WHERE id = ?', [paths[0], JSON.stringify(paths), newId]);
      }
      await addStatusHistory(newId, 'Pending', 'System');
      return publicComplaint(await get('SELECT * FROM complaints WHERE id = ?', [newId]));
    } catch (err) {
      if (!/UNIQUE constraint failed/i.test(err.message || '') || attempt === 4) {
        if (/UNIQUE constraint failed/i.test(err.message || '')) {
          const e = new Error('Could not create a unique complaint code. Please try again.');
          e.statusCode = 409;
          throw e;
        }
        throw err;
      }
    }
  }
}

async function getComplaints({ email, role, status, ward } = {}) {
  // Officers and admins see every complaint; they may filter by status or ward.
  if (role === 'officer' || role === 'admin') {
    const clauses = [];
    const params = [];
    if (status) { clauses.push('status = ?'); params.push(status); }
    if (ward) { clauses.push('ward = ?'); params.push(ward); }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const rows = await all('SELECT * FROM complaints ' + where + ' ORDER BY created_at DESC', params);
    return Promise.all(rows.map(publicComplaint));
  }
  // A citizen only ever sees their own complaints, matched from the token.
  const rows = await all('SELECT * FROM complaints WHERE citizen_email = ? ORDER BY created_at DESC', [email]);
  return Promise.all(rows.map(publicComplaint));
}

// Complaints that look the same: same category, same ward, still open, made
// in the last 14 days. Only the short fields the hint needs come back, so no
// personal data leaves the database. At most 3 rows.
async function similarComplaints({ category, ward, limit = 3 } = {}) {
  if (!category || !ward) return [];
  const rows = await all(`
    SELECT complaint_code, status, created_at, description
    FROM complaints
    WHERE category = ? AND ward = ?
      AND LOWER(COALESCE(status, 'Pending')) NOT IN ('resolved', 'closed', 'rejected')
      AND created_at >= datetime('now', '-14 days')
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `, [category, ward, Math.min(3, Math.max(1, Number(limit) || 3))]);
  return rows.map((row) => ({
    complaint_code: row.complaint_code,
    status: row.status || 'Pending',
    created_at: row.created_at,
    description: String(row.description || '').replace(/\s+/g, ' ').trim().slice(0, 60)
  }));
}

// A complaint has no title of its own. The first line of the description works
// as one and stays short enough for a table row.
function complaintTitle(description) {
  const line = String(description || '').split(/\r?\n/)[0].trim();
  if (!line) return 'Complaint';
  return line.length > 80 ? line.slice(0, 77) + '...' : line;
}

// Build the WHERE part once, so the admin list and the CSV use the same rows.
function adminComplaintWhere({ q, status, ward, category, from, to, late }) {
  const clauses = [];
  const params = [];
  // A duplicate is closed by its mark, so it is never late.
  if (late === '1' || late === 1 || late === true) { clauses.push("COALESCE(c.duplicate_of, '') = '' AND " + daysLateSql('c') + ' > 0'); }
  if (status) { clauses.push('c.status = ?'); params.push(status); }
  if (ward) { clauses.push('c.ward = ?'); params.push(ward); }
  if (category) { clauses.push('c.category = ?'); params.push(category); }
  if (from) { clauses.push('date(c.created_at) >= ?'); params.push(from); }
  if (to) { clauses.push('date(c.created_at) <= ?'); params.push(to); }
  if (q) {
    // Escape % and _ so a search for "50%" does not match every row.
    const like = '%' + String(q).replace(/[\\%_]/g, (m) => '\\' + m) + '%';
    clauses.push("(c.complaint_code LIKE ? ESCAPE '\\' OR c.description LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
}

// Admin complaint list: search, filters and one page at a time.
// total counts the matches; allTotal counts every complaint in the table.
async function adminComplaints(filters = {}) {
  const { where, params } = adminComplaintWhere(filters);
  const totalRow = await get(
    'SELECT COUNT(*) AS count FROM complaints c LEFT JOIN users u ON u.email = c.citizen_email ' + where,
    params
  );
  const allRow = await get('SELECT COUNT(*) AS count FROM complaints');
  const limit = Number(filters.limit) > 0 ? Number(filters.limit) : 20;
  const offset = Number(filters.offset) > 0 ? Number(filters.offset) : 0;

  const rows = await all(`
    SELECT c.*, u.name AS citizen_name, u.phone AS citizen_phone,
      COALESCE((SELECT MAX(h.created_at) FROM complaint_status_history h WHERE h.complaint_id = c.id), c.created_at) AS last_update,
      ${dueDateSql('c')} AS due_date,
      ${daysLateSql('c')} AS days_late
    FROM complaints c
    LEFT JOIN users u ON u.email = c.citizen_email
    ${where}
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT ? OFFSET ?
  `, params.concat([limit, offset]));

  const withHistory = filters.history !== false;
  const complaints = [];
  for (const row of rows) {
    let item;
    if (withHistory) {
      item = await publicComplaint(row);
    } else {
      // The CSV needs no history, so skip one query per row.
      let urls = [];
      try {
        const parsed = JSON.parse(row.evidence_urls || '[]');
        if (Array.isArray(parsed)) urls = parsed.filter(Boolean);
      } catch (err) {
        urls = [];
      }
      const { evidence_urls, ...rest } = row;
      item = { ...rest, evidence_url: urls[0] || row.evidence_url || null };
    }
    item.title = complaintTitle(row.description);
    complaints.push(item);
  }

  return {
    complaints,
    total: Number(totalRow ? totalRow.count : 0),
    allTotal: Number(allRow ? allRow.count : 0)
  };
}

async function updateComplaintStatus({ id, status, officerResponse, officerId, officerName, proofFiles }) {
  const before = await get('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?', [id, id]);
  if (!before) return null;

  await run(`
    UPDATE complaints
    SET status = COALESCE(?, status),
        officer_response = COALESCE(?, officer_response),
        officer_id = COALESCE(?, officer_id)
    WHERE id = ? OR complaint_code = ?
  `, [status || null, officerResponse || null, officerId || null, id, id]);

  // Work done photos are saved as proof, with the same small list copy as the
  // citizen photos. With no photo this is the same as before.
  const proofs = Array.isArray(proofFiles) ? proofFiles.filter((file) => file && file.bytes) : [];
  const paths = [];
  for (const file of proofs) {
    const fileId = await saveFile({ complaintId: before.id, mime: file.mime, bytes: file.bytes, list: file.list, role: 'proof' });
    paths.push('/api/files/' + fileId);
  }

  const changedTo = String(status || '').trim();
  const sameStatus = changedTo && changedTo.toLowerCase() === String(before.status || '').toLowerCase();
  if (changedTo && !sameStatus) {
    await addStatusHistory(before.id, changedTo, officerName || officerId || 'System', paths);
  } else if (paths.length) {
    // Same status: keep the work done photos with the last entry in the history.
    const last = await get('SELECT id, proof_urls FROM complaint_status_history WHERE complaint_id = ? ORDER BY id DESC LIMIT 1', [before.id]);
    if (last) {
      let old = [];
      try {
        const parsed = JSON.parse(last.proof_urls || '[]');
        if (Array.isArray(parsed)) old = parsed.filter(Boolean);
      } catch (err) {
        old = [];
      }
      await run('UPDATE complaint_status_history SET proof_urls = ? WHERE id = ?', [JSON.stringify(old.concat(paths)), last.id]);
    } else {
      await addStatusHistory(before.id, changedTo || before.status || 'Pending', officerName || officerId || 'System', paths);
    }
  }

  return publicComplaint(await get('SELECT * FROM complaints WHERE id = ? OR complaint_code = ?', [id, id]));
}

// --- Pickup Helper Functions ---
async function schedulePickup({ address, wasteType, scheduledDate, citizenEmail, photo }) {
  const info = await run(`
    INSERT INTO pickups (address, waste_type, scheduled_date, citizen_email)
    VALUES (?, ?, ?, ?)
  `, [address, wasteType, scheduledDate, citizenEmail || null]);
  const id = insertedId(info);
  if (photo && photo.bytes) {
    const fileId = await saveFile({ pickupId: id, mime: photo.mime, bytes: photo.bytes, list: photo.list });
    await run('UPDATE pickups SET photo_url = ? WHERE id = ?', ['/api/files/' + fileId, id]);
  }
  return get('SELECT * FROM pickups WHERE id = ?', [id]);
}

async function getPickups(email, role) {
  // Officers and admins see every pickup request.
  if (role === 'officer' || role === 'admin') {
    return all('SELECT * FROM pickups ORDER BY created_at DESC');
  }
  // A citizen only sees their own pickup requests.
  return all('SELECT * FROM pickups WHERE citizen_email = ? ORDER BY created_at DESC', [email]);
}

// Remove one pickup request and its photo. An admin may remove any row; a
// citizen may remove only their own.
async function deletePickup(id, email, role) {
  const row = await get('SELECT * FROM pickups WHERE id = ?', [id]);
  if (!row) return false;
  if (role !== 'admin' && row.citizen_email !== email) return false;
  await run('DELETE FROM files WHERE pickup_id = ?', [id]);
  await run('DELETE FROM pickups WHERE id = ?', [id]);
  return true;
}

// Admin analytics: one object with counts, ward/category splits, average resolve time and a 7-day series.
// All counting happens in SQL so the whole table is never loaded into JavaScript.
async function getAdminStats() {
  const STATUSES = ['Pending', 'In Progress', 'Resolved', 'Rejected'];

  // Total is the real row count, not the length of a filtered list.
  const totalRow = await get('SELECT COUNT(*) AS count FROM complaints');
  const total = Number(totalRow ? totalRow.count : 0);

  // Counts per status, filled to zero for every status the app uses.
  const byStatus = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const row of await all('SELECT status, COUNT(*) AS count FROM complaints GROUP BY status')) {
    if (Object.prototype.hasOwnProperty.call(byStatus, row.status)) {
      byStatus[row.status] = Number(row.count);
    }
  }

  // Counts per ward and per category, from SQL aggregates.
  const byWard = {};
  for (const row of await all("SELECT COALESCE(NULLIF(ward, ''), 'Not given') AS ward, COUNT(*) AS count FROM complaints GROUP BY ward")) {
    byWard[row.ward] = Number(row.count);
  }
  const byCategory = {};
  for (const row of await all("SELECT COALESCE(NULLIF(category, ''), 'Other') AS category, COUNT(*) AS count FROM complaints GROUP BY category")) {
    byCategory[row.category] = Number(row.count);
  }

  // Average time from created to the moment the status became Resolved, from status history.
  const avgRow = await get(`
    SELECT AVG(julianday(rh.created_at) - julianday(c.created_at)) AS avg_days
    FROM complaints c
    JOIN (
      SELECT complaint_id, MIN(created_at) AS created_at
      FROM complaint_status_history
      WHERE status = 'Resolved'
      GROUP BY complaint_id
    ) rh ON rh.complaint_id = c.id
    WHERE c.status = 'Resolved'
  `);
  const avgResolveDays = avgRow && avgRow.avg_days !== null ? Number(avgRow.avg_days) : null;

  // Count of complaints created on each of the last 7 days.
  const dayRows = await all(`
    SELECT date(created_at) AS d, COUNT(*) AS count
    FROM complaints
    WHERE date(created_at) >= date('now', '-6 days')
    GROUP BY date(created_at)
  `);
  const dayMap = new Map(dayRows.map((row) => [row.d, Number(row.count)]));
  const last7Days = [];
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    const letters = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
    last7Days.push({ date: key, day: letters[d.getUTCDay()], count: dayMap.get(key) || 0 });
  }

  // Complaints past their target date and not solved yet, counted in the
  // database. A duplicate is closed, so it is left out.
  const lateRow = await get('SELECT COUNT(*) AS count FROM complaints c WHERE COALESCE(c.duplicate_of, \'\') = \'\' AND ' + daysLateSql('c') + ' > 0');
  const lateNow = Number(lateRow ? lateRow.count : 0);

  return { total, byStatus, byWard, byCategory, avgResolveDays, last7Days, lateNow };
}

// --- Feedback on resolved complaints ---
async function addFeedback({ complaintId, citizenEmail, rating, comment }) {
  const info = await run(`
    INSERT INTO complaint_feedback (complaint_id, citizen_email, rating, comment)
    VALUES (?, ?, ?, ?)
  `, [complaintId, citizenEmail, rating, comment || null]);
  return get('SELECT * FROM complaint_feedback WHERE id = ?', [insertedId(info)]);
}

async function getFeedback(complaintId) {
  return get('SELECT * FROM complaint_feedback WHERE complaint_id = ?', [complaintId]);
}

// --- Correction requests ---
async function addCorrection({ complaintId, citizenEmail, message }) {
  const info = await run(`
    INSERT INTO correction_requests (complaint_id, citizen_email, message)
    VALUES (?, ?, ?)
  `, [complaintId, citizenEmail, message]);
  return get('SELECT * FROM correction_requests WHERE id = ?', [insertedId(info)]);
}

async function getCorrections({ citizenEmail, all: allRows }) {
  if (allRows) {
    return all('SELECT * FROM correction_requests ORDER BY created_at DESC');
  }
  return all('SELECT * FROM correction_requests WHERE citizen_email = ? ORDER BY created_at DESC', [citizenEmail]);
}

async function updateCorrection(id, { status, adminNote }) {
  const fields = [];
  const params = [];
  if (status !== undefined) { fields.push('status = ?'); params.push(status); }
  if (adminNote !== undefined) { fields.push('admin_note = ?'); params.push(adminNote); }
  if (!fields.length) return get('SELECT * FROM correction_requests WHERE id = ?', [id]);
  params.push(id);
  await run('UPDATE correction_requests SET ' + fields.join(', ') + ' WHERE id = ?', params);
  return get('SELECT * FROM correction_requests WHERE id = ?', [id]);
}

// --- Officer replies ---
async function addReply({ complaintId, officerEmail, officerName, message }) {
  const info = await run(`
    INSERT INTO officer_replies (complaint_id, officer_email, officer_name, message)
    VALUES (?, ?, ?, ?)
  `, [complaintId, officerEmail, officerName || null, message]);
  // Keep officer_response as the latest reply on the complaint.
  await run('UPDATE complaints SET officer_response = ? WHERE id = ?', [message, complaintId]);
  return get('SELECT * FROM officer_replies WHERE id = ?', [insertedId(info)]);
}

async function getReplies(complaintId) {
  return all('SELECT * FROM officer_replies WHERE complaint_id = ? ORDER BY created_at ASC', [complaintId]);
}

// --- Announcements ---
// The public list shows only active announcements, newest first, at most 30.
async function getAnnouncements() {
  return all('SELECT * FROM announcements WHERE active = 1 ORDER BY published_at DESC, id DESC LIMIT 30');
}

async function createAnnouncement({ title, body, category, authorEmail }) {
  const info = await run('INSERT INTO announcements (title, body, category, author_email, active) VALUES (?, ?, ?, ?, 1)', [title, body, category, authorEmail || null]);
  return get('SELECT * FROM announcements WHERE id = ?', [insertedId(info)]);
}

async function updateAnnouncement(id, { title, body, category, active }) {
  const fields = [];
  const params = [];
  if (title !== undefined) { fields.push('title = ?'); params.push(title); }
  if (body !== undefined) { fields.push('body = ?'); params.push(body); }
  if (category !== undefined) { fields.push('category = ?'); params.push(category); }
  if (active !== undefined) { fields.push('active = ?'); params.push(active ? 1 : 0); }
  if (!fields.length) return get('SELECT * FROM announcements WHERE id = ?', [id]);
  params.push(id);
  await run('UPDATE announcements SET ' + fields.join(', ') + ' WHERE id = ?', params);
  return get('SELECT * FROM announcements WHERE id = ?', [id]);
}

// ==========================================
// 16b. DUPLICATE COMPLAINTS
// ==========================================
// A duplicate keeps the code of the complaint it copies. It takes the portal's
// solved status at once, so open and late counts drop; the status it had before
// is written on the history entry so nothing is lost.
async function markComplaintDuplicate({ code, of, changedBy }) {
  const target = await get('SELECT * FROM complaints WHERE complaint_code = ?', [code]);
  if (!target) return { error: 'Complaint not found.', status: 404 };
  const main = await get('SELECT * FROM complaints WHERE complaint_code = ?', [of]);
  if (!main) return { error: 'The complaint to copy was not found.', status: 400 };
  if (main.id === target.id) return { error: 'A complaint cannot be a duplicate of itself.', status: 400 };
  if (main.duplicate_of) return { error: 'That complaint is itself a duplicate. Pick the main complaint.', status: 400 };
  if (target.duplicate_of === main.complaint_code) return { error: 'Already marked as a duplicate of ' + main.complaint_code + '.', status: 400 };

  const oldStatus = target.status || 'Pending';
  await run("UPDATE complaints SET duplicate_of = ?, status = 'Resolved' WHERE id = ?", [main.complaint_code, target.id]);
  await addStatusHistory(target.id, 'Resolved', changedBy || 'System', null,
    'Duplicate of ' + main.complaint_code + '. Was ' + oldStatus + ' before the mark.');
  return { complaint: await publicComplaint(await get('SELECT * FROM complaints WHERE id = ?', [target.id])) };
}

// Take the mark off: the complaint is open again and the old link stays in history.
async function removeComplaintDuplicate({ code, changedBy }) {
  const target = await get('SELECT * FROM complaints WHERE complaint_code = ?', [code]);
  if (!target) return { error: 'Complaint not found.', status: 404 };
  if (!target.duplicate_of) return { error: 'This complaint is not marked as a duplicate.', status: 400 };

  const was = target.duplicate_of;
  await run("UPDATE complaints SET duplicate_of = NULL, status = 'Pending' WHERE id = ?", [target.id]);
  await addStatusHistory(target.id, 'Pending', changedBy || 'System', null,
    'Duplicate mark removed. Was a duplicate of ' + was + ' and is open again.');
  return { complaint: await publicComplaint(await get('SELECT * FROM complaints WHERE id = ?', [target.id])) };
}

// Up to five complaints for the "mark as duplicate" search. The main complaint
// is never itself a copy, so duplicates are left out.
async function searchComplaints(q, limit = 5) {
  const words = String(q || '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const params = [];
  const clauses = words.map((word) => {
    const like = '%' + word.replace(/[%_]/g, '') + '%';
    params.push(like, like, like, like);
    return "(LOWER(complaint_code) LIKE ? OR LOWER(description) LIKE ? OR LOWER(COALESCE(category, '')) LIKE ? OR LOWER(COALESCE(ward, '')) LIKE ?)";
  });
  params.push(Math.min(5, Math.max(1, Number(limit) || 5)));
  const rows = await all(`
    SELECT complaint_code, category, ward, created_at, status
    FROM complaints
    WHERE COALESCE(duplicate_of, '') = '' AND ${clauses.join(' AND ')}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `, params);
  return rows.map((row) => ({
    complaint_code: row.complaint_code,
    category: row.category || 'Other',
    ward: row.ward || 'Not given',
    created_at: row.created_at,
    status: row.status || 'Pending'
  }));
}

// ==========================================
// 16c. BULK CHANGES
// ==========================================
// The admin table sends up to 50 complaint codes at a time. Each code is
// checked on its own, so one bad code does not stop the rest.
async function bulkChangeStatus({ codes, status, changedBy }) {
  const changed = [];
  const failed = [];
  for (const code of codes) {
    const row = await get('SELECT id FROM complaints WHERE complaint_code = ?', [code]);
    if (!row) { failed.push(code); continue; }
    await run('UPDATE complaints SET status = ? WHERE id = ?', [status, row.id]);
    await addStatusHistory(row.id, status, changedBy, null, 'Bulk change by ' + changedBy + '.');
    changed.push(code);
  }
  return { changed, failed };
}

async function bulkAssignOfficer({ codes, officerId, changedBy }) {
  const officer = await get("SELECT id, name FROM users WHERE id = ? AND role = 'officer'", [officerId]);
  if (!officer) return { error: 'Choose an officer.' };
  const changed = [];
  const failed = [];
  for (const code of codes) {
    const row = await get('SELECT id, status FROM complaints WHERE complaint_code = ?', [code]);
    if (!row) { failed.push(code); continue; }
    await run('UPDATE complaints SET officer_id = ? WHERE id = ?', [String(officer.id), row.id]);
    // The status does not change here, but the timeline still records the hand-over.
    await addStatusHistory(row.id, row.status || 'Pending', changedBy, null, 'Bulk change by ' + changedBy + '.');
    changed.push(code);
  }
  return { changed, failed, officer: officer.name || 'the officer' };
}

// ==========================================
// 17. MONTH REPORT
// ==========================================
// Open means not solved yet: anything other than Resolved, Closed or Rejected.
// Resolved counts the portal's Resolved status only.
// Duplicates are counted on their own line, so they never show up as open,
// late or newly resolved work.
const REPORT_DUPLICATE_SQL = "COALESCE(c.duplicate_of, '') <> ''";
const REPORT_OPEN_SQL = "COALESCE(c.duplicate_of, '') = '' AND LOWER(COALESCE(c.status, 'pending')) NOT IN ('resolved', 'closed', 'rejected')";
const REPORT_RESOLVED_SQL = "c.status = 'Resolved' AND COALESCE(c.duplicate_of, '') = ''";

function reportMonthRange(month) {
  const parts = String(month).split('-').map(Number);
  const next = parts[1] === 12 ? (parts[0] + 1) + '-01' : parts[0] + '-' + String(parts[1] + 1).padStart(2, '0');
  return [month + '-01', next + '-01'];
}

function istDay() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

// The report for one month, for the whole corporation or one ward. Every count
// is a SQL aggregate; the browser only prints what it gets back.
async function getReportSummary({ month, ward }) {
  const range = reportMonthRange(month);
  const where = ['c.created_at >= ?', 'c.created_at < ?'];
  const params = [range[0], range[1]];
  if (ward) { where.push('c.ward = ?'); params.push(ward); }
  const whereSql = where.join(' AND ');
  const closeDays = 'julianday(rh.resolved_at) - julianday(c.created_at)';
  const aggSelect = `
    COUNT(*) AS received,
    SUM(CASE WHEN ${REPORT_OPEN_SQL} THEN 1 ELSE 0 END) AS open_count,
    SUM(CASE WHEN ${REPORT_RESOLVED_SQL} THEN 1 ELSE 0 END) AS resolved_count,
    SUM(CASE WHEN ${REPORT_DUPLICATE_SQL} THEN 1 ELSE 0 END) AS duplicate_count,
    SUM(CASE WHEN ${daysLateSql('c')} > 0 THEN 1 ELSE 0 END) AS late_count,
    AVG(CASE WHEN ${REPORT_RESOLVED_SQL} THEN ${closeDays} END) AS avg_days`;
  // A resolved complaint is timed to its first Resolved entry in the history.
  const fromSql = `
    FROM complaints c
    LEFT JOIN (
      SELECT complaint_id, MIN(created_at) AS resolved_at
      FROM complaint_status_history
      WHERE status = 'Resolved'
      GROUP BY complaint_id
    ) rh ON rh.complaint_id = c.id
    WHERE ${whereSql}`;

  const shape = (row) => ({
    name: row.name,
    received: Number(row.received) || 0,
    open: Number(row.open_count) || 0,
    resolved: Number(row.resolved_count) || 0,
    duplicates: Number(row.duplicate_count) || 0,
    late: Number(row.late_count) || 0,
    avgResolveDays: row.avg_days === null || row.avg_days === undefined ? null : Math.round(Number(row.avg_days) * 10) / 10
  });

  const totalRow = (await get('SELECT ' + aggSelect + ' ' + fromSql, params)) || {};
  const totals = shape(Object.assign({ name: '' }, totalRow));

  const byCategory = (await all(
    'SELECT COALESCE(NULLIF(c.category, \'\'), \'Other\') AS name, ' + aggSelect + ' ' + fromSql
    + ' GROUP BY name ORDER BY received DESC, name ASC', params)).map(shape);
  const byWard = (await all(
    'SELECT COALESCE(NULLIF(c.ward, \'\'), \'Not given\') AS name, ' + aggSelect + ' ' + fromSql
    + ' GROUP BY name ORDER BY received DESC, name ASC', params)).map(shape);

  // Only what the office needs to chase: no names, phones or addresses.
  const oldestOpen = (await all(`
    SELECT c.complaint_code, c.category, c.ward, ${daysLateSql('c')} AS days_late
    FROM complaints c
    WHERE ${whereSql} AND ${REPORT_OPEN_SQL}
    ORDER BY c.created_at ASC, c.id ASC
    LIMIT 5`, params)).map((row) => ({
      complaint_code: row.complaint_code,
      category: row.category || 'Other',
      ward: row.ward || 'Not given',
      days_late: Number(row.days_late) || 0
    }));

  return {
    month,
    ward: ward || null,
    generated_on: istDay(),
    totals: {
      received: totals.received,
      open: totals.open,
      resolved: totals.resolved,
      duplicates: totals.duplicates,
      late: totals.late,
      avgResolveDays: totals.avgResolveDays
    },
    byCategory,
    byWard,
    oldestOpen
  };
}

// A tiny async stand-in for the old prepare().get()/.all()/.run() calls in server.js.
const db = {
  prepare(sql) {
    return {
      get: (...params) => get(sql, params),
      all: (...params) => all(sql, params),
      run: (...params) => run(sql, params)
    };
  }
};

// Export database instance and helper functions required by server.js
module.exports = {
  db,
  dbPath: databaseUrl,
  databaseUrl,
  initDatabase,
  registerUser,
  loginUser,
  verifyToken,
  getUserById,
  updateProfile,
  changePassword,
  resetOfficerPassword,
  resetPasswordByEmail,
  createComplaint,
  getComplaints,
  similarComplaints,
  adminComplaints,
  complaintTitle,
  TARGET_DAYS,
  DEFAULT_TARGET_DAYS,
  updateComplaintStatus,
  schedulePickup,
  getPickups,
  deletePickup,
  getAdminStats,
  getReportSummary,
  markComplaintDuplicate,
  removeComplaintDuplicate,
  bulkChangeStatus,
  bulkAssignOfficer,
  searchComplaints,
  saveFile,
  getFile,
  getFileMeta,
  getFileListCopy,
  getOfficers,
  createOfficer,
  updateOfficer,
  bootstrapAdmin,
  addFeedback,
  getFeedback,
  addCorrection,
  getCorrections,
  updateCorrection,
  addReply,
  getReplies,
  getAnnouncements,
  createAnnouncement,
  updateAnnouncement
};
