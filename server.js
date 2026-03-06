'use strict';
const express = require('express');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { SESClient, SendEmailCommand, ListIdentitiesCommand } = require('@aws-sdk/client-ses');
const path = require('path');
const fs = require('fs');

// ── PATHS ──
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'mailer.db');

// ── DATABASE ──
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    from_name TEXT DEFAULT '',
    from_email TEXT DEFAULT '',
    aws_access_key TEXT DEFAULT '',
    aws_secret_key TEXT DEFAULT '',
    aws_region TEXT DEFAULT 'eu-west-1',
    resend_api_key TEXT DEFAULT '',
    default_provider TEXT DEFAULT 'ses',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    name TEXT DEFAULT '',
    status TEXT DEFAULT 'active',
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(list_id, email)
  );

  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    from_name TEXT DEFAULT '',
    from_email TEXT DEFAULT '',
    list_id INTEGER REFERENCES lists(id),
    provider TEXT DEFAULT 'ses',
    status TEXT DEFAULT 'draft',
    total INTEGER DEFAULT 0,
    sent INTEGER DEFAULT 0,
    errors INTEGER DEFAULT 0,
    delay_ms INTEGER DEFAULT 300,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    status TEXT NOT NULL,
    message TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

// Migrate: add columns if missing (safe to run every time)
const migrate = (table, col, def) => {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); } catch(e) { /* column exists, ignore */ }
};
migrate('users', 'resend_api_key', "TEXT DEFAULT ''");
migrate('users', 'default_provider', "TEXT DEFAULT 'ses'");
migrate('campaigns', 'provider', "TEXT DEFAULT 'ses'");

// Default admin
if (!db.prepare('SELECT id FROM users LIMIT 1').get()) {
  db.prepare('INSERT INTO users (email, password) VALUES (?, ?)').run('admin@example.com', bcrypt.hashSync('admin123', 10));
  console.log('\n⚠️  Pierwsze uruchomienie!');
  console.log('   Login: admin@example.com');
  console.log('   Hasło: admin123');
  console.log('   Zmień dane w Ustawieniach!\n');
}

// ── EXPRESS ──
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  store: new SQLiteStore({ db: 'sessions.db', dir: DATA_DIR }),
  secret: process.env.SESSION_SECRET || 'mailer-dev-secret-change-in-prod',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 3600 * 1000 }
}));

const auth = (req, res, next) => req.session.uid ? next() : res.status(401).json({ ok: false, error: 'Nie zalogowany' });
const getUser = (uid) => db.prepare('SELECT * FROM users WHERE id = ?').get(uid);

// ── HELPERS ──
function personalize(text, contact) {
  const name = contact.name || contact.email.split('@')[0];
  return text
    .replace(/\{\{imie\}\}/g, name)
    .replace(/\{\{nazwa\}\}/g, contact.name || name)
    .replace(/\{\{email\}\}/g, contact.email);
}

async function sendViaSES(user, fromStr, contact, subject, body) {
  const ses = new SESClient({
    region: user.aws_region || 'eu-west-1',
    credentials: { accessKeyId: user.aws_access_key, secretAccessKey: user.aws_secret_key }
  });
  await ses.send(new SendEmailCommand({
    Source: fromStr,
    Destination: { ToAddresses: [contact.email] },
    Message: {
      Subject: { Data: subject, Charset: 'UTF-8' },
      Body: {
        Html: { Data: body, Charset: 'UTF-8' },
        Text: { Data: body.replace(/<[^>]+>/g, ''), Charset: 'UTF-8' }
      }
    }
  }));
}

async function sendViaResend(user, fromName, fromEmail, contact, subject, body) {
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${user.resend_api_key}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: fromName ? `${fromName} <${fromEmail}>` : fromEmail,
      to: [contact.email],
      subject,
      html: body,
      text: body.replace(/<[^>]+>/g, '')
    })
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.message || `HTTP ${resp.status}`);
  }
}

// ── AUTH ROUTES ──
app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.json({ ok: false, error: 'Podaj email i hasło' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user || !bcrypt.compareSync(password, user.password))
    return res.json({ ok: false, error: 'Nieprawidłowy email lub hasło' });
  req.session.uid = user.id;
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => { req.session.destroy(); res.json({ ok: true }); });

app.get('/api/me', auth, (req, res) => {
  const u = getUser(req.session.uid);
  res.json({
    id: u.id, email: u.email,
    from_name: u.from_name, from_email: u.from_email,
    aws_region: u.aws_region,
    has_aws: !!(u.aws_access_key),
    has_resend: !!(u.resend_api_key),
    default_provider: u.default_provider || 'ses'
  });
});

// ── SETTINGS ──
app.post('/api/settings', auth, (req, res) => {
  const u = getUser(req.session.uid);
  const { email, password, from_name, from_email, aws_access_key, aws_secret_key, aws_region, resend_api_key, default_provider } = req.body;

  const newHash = (password && password.length >= 6) ? bcrypt.hashSync(password, 10) : u.password;
  const newAK = (aws_access_key && !aws_access_key.includes('•')) ? aws_access_key.trim() : u.aws_access_key;
  const newSK = (aws_secret_key && !aws_secret_key.includes('•')) ? aws_secret_key.trim() : u.aws_secret_key;
  const newRK = (resend_api_key && !resend_api_key.includes('•')) ? resend_api_key.trim() : u.resend_api_key;

  db.prepare(`UPDATE users SET
    email=?, password=?, from_name=?, from_email=?,
    aws_access_key=?, aws_secret_key=?, aws_region=?,
    resend_api_key=?, default_provider=?
    WHERE id=?`).run(
    (email || u.email).trim().toLowerCase(),
    newHash, from_name || '', from_email || '',
    newAK || '', newSK || '', aws_region || u.aws_region,
    newRK || '', default_provider || u.default_provider,
    req.session.uid
  );
  res.json({ ok: true });
});

app.post('/api/test-ses', auth, async (req, res) => {
  const u = getUser(req.session.uid);
  if (!u.aws_access_key) return res.json({ ok: false, error: 'Brak kluczy AWS — ustaw je w Ustawieniach' });
  try {
    const ses = new SESClient({ region: u.aws_region, credentials: { accessKeyId: u.aws_access_key, secretAccessKey: u.aws_secret_key } });
    await ses.send(new ListIdentitiesCommand({ MaxItems: 1 }));
    res.json({ ok: true, msg: `Połączono z SES (${u.aws_region})` });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

app.post('/api/test-resend', auth, async (req, res) => {
  const u = getUser(req.session.uid);
  if (!u.resend_api_key) return res.json({ ok: false, error: 'Brak klucza Resend API — ustaw go w Ustawieniach' });
  try {
    const r = await fetch('https://api.resend.com/domains', {
      headers: { Authorization: `Bearer ${u.resend_api_key}` }
    });
    if (r.ok) res.json({ ok: true, msg: 'Resend API działa poprawnie' });
    else { const d = await r.json().catch(() => ({})); res.json({ ok: false, error: d.message || `HTTP ${r.status}` }); }
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// ── LISTS ──
app.get('/api/lists', auth, (req, res) => {
  res.json(db.prepare(`
    SELECT l.*, COUNT(c.id) as contact_count
    FROM lists l LEFT JOIN contacts c ON c.list_id = l.id
    WHERE l.user_id = ? GROUP BY l.id ORDER BY l.created_at DESC
  `).all(req.session.uid));
});

app.post('/api/lists', auth, (req, res) => {
  const { name, description } = req.body;
  if (!name || !name.trim()) return res.json({ ok: false, error: 'Podaj nazwę listy' });
  const r = db.prepare('INSERT INTO lists (user_id, name, description) VALUES (?,?,?)').run(req.session.uid, name.trim(), description || '');
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.delete('/api/lists/:id', auth, (req, res) => {
  db.prepare('DELETE FROM lists WHERE id=? AND user_id=?').run(req.params.id, req.session.uid);
  res.json({ ok: true });
});

// ── CONTACTS ──
app.get('/api/lists/:id/contacts', auth, (req, res) => {
  const list = db.prepare('SELECT id FROM lists WHERE id=? AND user_id=?').get(req.params.id, req.session.uid);
  if (!list) return res.status(403).json({ ok: false, error: 'Brak dostępu' });
  res.json(db.prepare('SELECT * FROM contacts WHERE list_id=? ORDER BY created_at DESC').all(req.params.id));
});

app.post('/api/lists/:id/contacts', auth, (req, res) => {
  const list = db.prepare('SELECT id FROM lists WHERE id=? AND user_id=?').get(req.params.id, req.session.uid);
  if (!list) return res.status(403).json({ ok: false, error: 'Brak dostępu' });
  const raw = req.body.emails || '';
  const lines = (typeof raw === 'string' ? raw : raw.join('\n')).split('\n').map(l => l.trim()).filter(Boolean);
  const insert = db.prepare('INSERT OR IGNORE INTO contacts (list_id, email, name) VALUES (?,?,?)');
  let added = 0;
  db.transaction(() => {
    for (const line of lines) {
      const [rawEmail, rawName] = line.split(',');
      const email = (rawEmail || '').trim().toLowerCase();
      const name = (rawName || '').trim();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { insert.run(req.params.id, email, name); added++; }
    }
  })();
  res.json({ ok: true, added });
});

app.delete('/api/contacts/:id', auth, (req, res) => {
  db.prepare('DELETE FROM contacts WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── TEMPLATES ──
app.get('/api/templates', auth, (req, res) => {
  res.json(db.prepare('SELECT * FROM templates WHERE user_id=? ORDER BY created_at DESC').all(req.session.uid));
});

app.post('/api/templates', auth, (req, res) => {
  const { id, name, subject, body } = req.body;
  if (!name || !subject || !body) return res.json({ ok: false, error: 'Wypełnij wszystkie pola' });
  if (id) {
    db.prepare('UPDATE templates SET name=?,subject=?,body=? WHERE id=? AND user_id=?').run(name, subject, body, id, req.session.uid);
    return res.json({ ok: true, id });
  }
  const r = db.prepare('INSERT INTO templates (user_id,name,subject,body) VALUES (?,?,?,?)').run(req.session.uid, name, subject, body);
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.delete('/api/templates/:id', auth, (req, res) => {
  db.prepare('DELETE FROM templates WHERE id=? AND user_id=?').run(req.params.id, req.session.uid);
  res.json({ ok: true });
});

// ── CAMPAIGNS ──
app.get('/api/campaigns', auth, (req, res) => {
  res.json(db.prepare(`
    SELECT c.*, l.name as list_name FROM campaigns c
    LEFT JOIN lists l ON l.id = c.list_id
    WHERE c.user_id=? ORDER BY c.created_at DESC
  `).all(req.session.uid));
});

app.post('/api/campaigns', auth, (req, res) => {
  const { name, subject, body, list_id, delay_ms, from_name, from_email, provider } = req.body;
  if (!name || !subject || !body || !list_id) return res.json({ ok: false, error: 'Wypełnij wymagane pola' });
  const u = getUser(req.session.uid);
  const total = db.prepare("SELECT COUNT(*) as c FROM contacts WHERE list_id=? AND status='active'").get(list_id).c;
  const r = db.prepare(`
    INSERT INTO campaigns (user_id,name,subject,body,list_id,delay_ms,from_name,from_email,total,provider)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    req.session.uid, name, subject, body, list_id,
    parseInt(delay_ms) || 300,
    from_name || u.from_name || '',
    from_email || u.from_email || '',
    total,
    provider || u.default_provider || 'ses'
  );
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.delete('/api/campaigns/:id', auth, (req, res) => {
  db.prepare('DELETE FROM campaigns WHERE id=? AND user_id=?').run(req.params.id, req.session.uid);
  res.json({ ok: true });
});

app.get('/api/campaigns/:id/logs', auth, (req, res) => {
  res.json(db.prepare('SELECT * FROM logs WHERE campaign_id=? ORDER BY created_at DESC LIMIT 500').all(req.params.id));
});

app.get('/api/campaigns/:id/progress', auth, (req, res) => {
  const c = db.prepare('SELECT id,status,total,sent,errors FROM campaigns WHERE id=? AND user_id=?').get(req.params.id, req.session.uid);
  res.json(c || {});
});

// ── SEND ──
const active = new Map();

app.post('/api/campaigns/:id/send', auth, async (req, res) => {
  const cid = parseInt(req.params.id);
  if (active.has(cid)) return res.json({ ok: false, error: 'Kampania już w toku' });

  const campaign = db.prepare('SELECT * FROM campaigns WHERE id=? AND user_id=?').get(cid, req.session.uid);
  if (!campaign) return res.status(403).json({ ok: false, error: 'Brak dostępu' });

  const u = getUser(req.session.uid);
  const provider = campaign.provider || 'ses';

  if (provider === 'ses' && !u.aws_access_key) return res.json({ ok: false, error: 'Brak kluczy AWS SES w Ustawieniach' });
  if (provider === 'resend' && !u.resend_api_key) return res.json({ ok: false, error: 'Brak klucza Resend API w Ustawieniach' });
  if (!campaign.from_email) return res.json({ ok: false, error: 'Brak adresu nadawcy — ustaw w Ustawieniach lub przy kampanii' });

  const contacts = db.prepare("SELECT * FROM contacts WHERE list_id=? AND status='active'").all(campaign.list_id);
  if (!contacts.length) return res.json({ ok: false, error: 'Lista nie ma aktywnych kontaktów' });

  db.prepare("UPDATE campaigns SET status='sending',started_at=datetime('now'),total=?,sent=0,errors=0 WHERE id=?").run(contacts.length, cid);
  res.json({ ok: true, total: contacts.length, provider });

  // Run in background
  active.set(cid, true);
  const fromStr = campaign.from_name ? `${campaign.from_name} <${campaign.from_email}>` : campaign.from_email;
  const logInsert = db.prepare('INSERT INTO logs (campaign_id,email,status,message) VALUES (?,?,?,?)');
  let sent = 0, errors = 0;

  for (const contact of contacts) {
    if (!active.has(cid)) break;
    const subject = personalize(campaign.subject, contact);
    const body = personalize(campaign.body, contact);
    try {
      if (provider === 'resend') {
        await sendViaResend(u, campaign.from_name, campaign.from_email, contact, subject, body);
      } else {
        await sendViaSES(u, fromStr, contact, subject, body);
      }
      sent++;
      logInsert.run(cid, contact.email, 'ok', `Wysłano via ${provider}`);
    } catch(e) {
      errors++;
      logInsert.run(cid, contact.email, 'err', e.message);
    }
    db.prepare('UPDATE campaigns SET sent=?,errors=? WHERE id=?').run(sent, errors, cid);
    await new Promise(r => setTimeout(r, campaign.delay_ms));
  }

  active.delete(cid);
  db.prepare("UPDATE campaigns SET status='done',finished_at=datetime('now') WHERE id=?").run(cid);
});

app.post('/api/campaigns/:id/stop', auth, (req, res) => {
  const cid = parseInt(req.params.id);
  active.delete(cid);
  db.prepare("UPDATE campaigns SET status='stopped' WHERE id=? AND user_id=?").run(cid, req.session.uid);
  res.json({ ok: true });
});

// ── STATS ──
app.get('/api/stats', auth, (req, res) => {
  const uid = req.session.uid;
  res.json({
    campaigns: db.prepare('SELECT COUNT(*) as n FROM campaigns WHERE user_id=?').get(uid).n,
    sent:      db.prepare('SELECT COALESCE(SUM(sent),0) as n FROM campaigns WHERE user_id=?').get(uid).n,
    errors:    db.prepare('SELECT COALESCE(SUM(errors),0) as n FROM campaigns WHERE user_id=?').get(uid).n,
    contacts:  db.prepare('SELECT COUNT(*) as n FROM contacts c JOIN lists l ON l.id=c.list_id WHERE l.user_id=?').get(uid).n,
  });
});

// SPA fallback
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`\n✅ Mailer: http://localhost:${PORT}\n`));
