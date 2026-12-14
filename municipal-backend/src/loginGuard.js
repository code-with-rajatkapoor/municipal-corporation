// Failed logins are counted in memory, not in the database. The list is small,
// it needs no table, and a restart of the server starts clean.
// The cost: a restart clears every count, so a restart also lifts a block.
// That is acceptable, because a restart is rare and an attacker cannot cause it.

const WINDOW_MS = Number(process.env.LOGIN_WINDOW_MS) > 0 ? Number(process.env.LOGIN_WINDOW_MS) : 15 * 60 * 1000;
const BLOCK_MS = Number(process.env.LOGIN_BLOCK_MS) > 0 ? Number(process.env.LOGIN_BLOCK_MS) : WINDOW_MS;
const MAX_FAILS = Number(process.env.LOGIN_MAX_FAILS) > 0 ? Number(process.env.LOGIN_MAX_FAILS) : 5;
// One account is blocked after MAX_FAILS tries. The address it came from needs
// more failures, because many people can share one address (an office, a
// school, a mobile network). One stuck account must not lock them all out.
const IP_MAX_FAILS = Number(process.env.LOGIN_IP_MAX_FAILS) > 0 ? Number(process.env.LOGIN_IP_MAX_FAILS) : 15;

// A hard cap, so a flood of different emails cannot grow the list without end.
const MAX_KEYS = 5000;

// key -> { times: [ms], blockedUntil: ms }
const FAILS = new Map();

function keysFor(email, ip) {
  const list = [];
  if (email) list.push('email:' + String(email).trim().toLowerCase());
  if (ip) list.push('ip:' + ip);
  return list;
}

function entry(key) {
  let row = FAILS.get(key);
  if (!row) {
    row = { times: [], blockedUntil: 0 };
    FAILS.set(key, row);
  }
  return row;
}

// Drop old times and lift a block that has run out.
function prune(row, now) {
  row.times = row.times.filter((time) => now - time < WINDOW_MS);
  if (row.blockedUntil && row.blockedUntil <= now) row.blockedUntil = 0;
  return row;
}

// Remove rows that hold nothing useful any more.
function sweep(now) {
  for (const [key, row] of FAILS) {
    prune(row, now);
    if (!row.blockedUntil && row.times.length === 0) FAILS.delete(key);
  }
}

// The time (ms) until this email or IP may try again. 0 means "not blocked".
function blockEnd(email, ip) {
  const now = Date.now();
  let end = 0;
  for (const key of keysFor(email, ip)) {
    const row = FAILS.get(key);
    if (!row) continue;
    prune(row, now);
    if (row.blockedUntil > end) end = row.blockedUntil;
  }
  return end;
}

// Count one failed try. Returns the block end, or 0 when no block is set yet.
function recordFailure(email, ip) {
  const now = Date.now();
  let end = 0;
  for (const key of keysFor(email, ip)) {
    const row = prune(entry(key), now);
    row.times.push(now);
    const limit = key.startsWith('ip:') ? IP_MAX_FAILS : MAX_FAILS;
    if (row.times.length >= limit) {
      row.blockedUntil = now + BLOCK_MS;
      row.times = [];
      end = Math.max(end, row.blockedUntil);
    }
  }
  if (FAILS.size > MAX_KEYS) sweep(now);
  return end;
}

// A good login forgets the earlier failures for that email and IP.
function clearFailures(email, ip) {
  for (const key of keysFor(email, ip)) FAILS.delete(key);
}

function waitMessage(end) {
  const minutes = Math.max(1, Math.ceil((end - Date.now()) / 60000));
  return 'Too many failed tries. Please wait ' + minutes + (minutes === 1 ? ' minute' : ' minutes') + ' and try again.';
}

// Used by the local tests only, to start from a clean state.
function reset() {
  FAILS.clear();
}

module.exports = { blockEnd, recordFailure, clearFailures, waitMessage, reset, MAX_FAILS, IP_MAX_FAILS, WINDOW_MS, BLOCK_MS };
