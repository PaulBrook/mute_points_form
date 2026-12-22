require('dotenv').config();
const express  = require('express');
const { Pool } = require('pg');
const nodemailer   = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { rateLimit } = require('express-rate-limit');
const { randomUUID } = require('crypto');
const path = require('path');
const fs = require('fs');

const app            = express();
const PORT           = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ORGANISER_EMAIL = process.env.ORGANISER_EMAIL || '';
const SITE_URL       = (process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

if (!ADMIN_PASSWORD) {
  console.error('ERROR: ADMIN_PASSWORD must be set in environment. See .env.example');
  process.exit(1);
}

// ── Database ──────────────────────────────────────────────────────────────────

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS challenges (
      id                  TEXT PRIMARY KEY,
      title               TEXT NOT NULL,
      position_a          TEXT NOT NULL,
      position_b          TEXT NOT NULL,
      challenger_position TEXT NOT NULL CHECK(challenger_position IN ('A','B')),
      challenger_name     TEXT NOT NULL,
      challenger_email    TEXT NOT NULL,
      challenger_links    JSONB NOT NULL DEFAULT '[]',
      status              TEXT NOT NULL DEFAULT 'pending'
                            CHECK(status IN ('pending','open','matched','closed','deleted','completed')),
      verify_token        TEXT UNIQUE,
      verify_expires      TIMESTAMPTZ,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS acceptances (
      id              TEXT PRIMARY KEY,
      challenge_id    TEXT NOT NULL UNIQUE,
      acceptor_name   TEXT NOT NULL,
      acceptor_email  TEXT NOT NULL,
      acceptor_links  JSONB NOT NULL DEFAULT '[]',
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS pending_acceptances (
      id              TEXT PRIMARY KEY,
      challenge_id    TEXT NOT NULL UNIQUE,
      acceptor_name   TEXT NOT NULL,
      acceptor_email  TEXT NOT NULL,
      acceptor_links  JSONB NOT NULL DEFAULT '[]',
      verify_token    TEXT NOT NULL UNIQUE,
      verify_expires  TIMESTAMPTZ NOT NULL,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE pending_acceptances ADD COLUMN IF NOT EXISTS acceptor_position TEXT;
    ALTER TABLE challenges ALTER COLUMN challenger_position DROP NOT NULL;

    -- Migrate status CHECK constraint to include 'completed'
    ALTER TABLE challenges DROP CONSTRAINT IF EXISTS challenges_status_check;
    ALTER TABLE challenges ADD CONSTRAINT challenges_status_check
      CHECK(status IN ('pending','open','matched','closed','deleted','completed'));
    ALTER TABLE challenges ADD COLUMN IF NOT EXISTS scheduling_invite TEXT DEFAULT '';
    ALTER TABLE challenges ADD COLUMN IF NOT EXISTS scheduling_result TEXT DEFAULT '';
    ALTER TABLE challenges ADD COLUMN IF NOT EXISTS acceptor_name  TEXT DEFAULT '';
    ALTER TABLE challenges ADD COLUMN IF NOT EXISTS acceptor_email TEXT DEFAULT '';
    ALTER TABLE challenges ADD COLUMN IF NOT EXISTS acceptor_links JSONB DEFAULT '[]';

    CREATE TABLE IF NOT EXISTS verified_debaters (
      email        TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      added_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE verified_debaters ALTER COLUMN display_name SET DEFAULT '';
  `);
  console.log('Schema ready.');
}

// ── Cleanup expired tokens ────────────────────────────────────────────────────

async function cleanup() {
  await pool.query(`DELETE FROM pending_acceptances WHERE verify_expires < NOW()`);
}

setInterval(() => cleanup().catch(console.error), 5 * 60 * 1000);

// ── Admin sessions ────────────────────────────────────────────────────────────

const adminSessions = new Map(); // token → expiry ms

function createAdminSession() {
  const token = randomUUID();
  adminSessions.set(token, Date.now() + 24 * 60 * 60 * 1000);
  return token;
}

setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of adminSessions) if (exp < now) adminSessions.delete(t);
}, 60 * 60 * 1000);

// ── Email ─────────────────────────────────────────────────────────────────────

const mailer = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
  : null;

function sendMail(to, subject, text, html, bcc) {
  if (!mailer) {
    console.log('[EMAIL skipped — no SMTP configured]');
    console.log(`  To: ${to}\n  Subject: ${subject}\n  ---\n${text}\n`);
    return Promise.resolve();
  }
  const msg = { from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text };
  if (html) msg.html = html;
  if (bcc) msg.bcc = bcc;
  return mailer
    .sendMail(msg)
    .catch(err => console.error('Email failed:', err.message));
}

function buildMimeMessage({ from, to, bcc, subject, text, html }) {
  const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const encSubject = /[^\x20-\x7E]/.test(subject)
    ? `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`
    : subject;
  const b64 = s => Buffer.from(s).toString('base64').match(/.{1,76}/g).join('\r\n');

  let msg = `From: ${from}\r\n`;
  if (to) msg += `To: ${to}\r\n`;
  if (bcc) {
    const bccList = Array.isArray(bcc) ? bcc.filter(Boolean).join(', ') : bcc;
    if (bccList) msg += `Bcc: ${bccList}\r\n`;
  }
  msg += `Subject: ${encSubject}\r\nMIME-Version: 1.0\r\n`;
  msg += `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n`;
  if (text) msg += `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(text)}\r\n`;
  if (html) msg += `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(html)}\r\n`;
  msg += `--${boundary}--\r\n`;
  return Buffer.from(msg);
}

async function createDraft(to, subject, text, html, bcc) {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  const raw = buildMimeMessage({ from, to, bcc, subject, text, html });

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log('[DRAFT skipped — no IMAP configured]');
    console.log(`  To: ${to}\n  Subject: ${subject}\n  ---\n${text}\n`);
    return;
  }

  const client = new ImapFlow({
    host:   process.env.IMAP_HOST   || 'imap.gmail.com',
    port:   parseInt(process.env.IMAP_PORT || '993'),
    secure: true,
    auth:   { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    logger: false,
  });

  await client.connect();
  try {
    const folder = process.env.IMAP_DRAFTS_FOLDER || '[Gmail]/Drafts';
    await client.append(folder, raw, ['\\Draft'], new Date());
  } finally {
    await client.logout();
  }
}

// ── Middleware ────────────────────────────────────────────────────────────────

app.set('trust proxy', 1);

app.use((req, res, next) => {
  if (req.headers['x-forwarded-proto'] === 'http') {
    return res.redirect(301, `https://${req.headers.host}${req.url}`);
  }
  res.set({
    'X-Content-Type-Options':  'nosniff',
    'X-Frame-Options':         'DENY',
    'Referrer-Policy':         'strict-origin-when-cross-origin',
    'Permissions-Policy':      'geolocation=(), camera=(), microphone=()',
  });
  next();
});

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const submitLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many submissions from this IP. Please try again in an hour.' },
});

const reportLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many reports from this IP.' },
});

function requireAdmin(req, res, next) {
  // Accept session cookie (set after initial Basic Auth login)
  const cookieHeader = req.headers.cookie || '';
  const m = cookieHeader.match(/(?:^|;\s*)admin_session=([^;]+)/);
  if (m) {
    const exp = adminSessions.get(m[1]);
    if (exp && exp > Date.now()) return next();
  }

  // Fall back to Basic Auth
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) {
    return res.set('WWW-Authenticate', 'Basic realm="Mute Points Admin"').status(401).end('Unauthorized');
  }
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const colon   = decoded.indexOf(':');
  if (decoded.slice(0, colon) === 'paul.brook@gmail.com' && decoded.slice(colon + 1) === ADMIN_PASSWORD) return next();
  res.set('WWW-Authenticate', 'Basic realm="Mute Points Admin"').status(401).end('Unauthorized');
}

// ── Input sanitization ────────────────────────────────────────────────────────

function trimStr(str, max = 500) {
  if (typeof str !== 'string') return '';
  return str.replace(/[<>]/g, '').trim().slice(0, max);
}

function parseEmail(str) {
  const s = trimStr(str, 254).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : '';
}

function parseUrl(str) {
  const s = trimStr(str, 500);
  if (!s) return '';
  const prefixed = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(prefixed);
    return ['http:', 'https:'].includes(u.protocol) ? u.href : '';
  } catch { return ''; }
}

function parseLinks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 3)
    .map(l => ({ label: trimStr(l?.label || '', 80), url: parseUrl(l?.url || '') }))
    .filter(l => l.url);
}

// Normalise links from DB — column may be TEXT or JSONB depending on when
// the table was first created (CREATE TABLE IF NOT EXISTS won't alter columns).
function normalizeLinks(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') { try { return JSON.parse(raw); } catch { return []; } }
  return [];
}

// ── Verification page helper ──────────────────────────────────────────────────

function verifyPage(heading, body, isError = false) {
  const colour = isError ? '#8a0000' : '#1f7a45';
  const icon   = isError
    ? `<svg viewBox="0 0 24 24" width="26" height="26" stroke="#fff" fill="none" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`
    : `<svg viewBox="0 0 24 24" width="26" height="26" stroke="#fff" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mute Points — ${heading}</title>
  <link href="https://fonts.googleapis.com/css2?family=Josefin+Sans:wght@300;400;700&display=swap" rel="stylesheet">
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Josefin Sans',sans-serif;background:#4C0000;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
    .card{background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 12px 48px rgba(0,0,0,.35);max-width:480px;width:100%;text-align:center}
    .card-top{background:#4C0000;padding:40px 36px 36px}
    .mark{width:52px;height:52px;background:${colour};border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 20px}
    .card-top h1{font-size:22px;font-weight:700;letter-spacing:.04em;color:#fff;margin-bottom:8px}
    .brand{font-size:11px;font-weight:700;letter-spacing:.3em;text-transform:uppercase;color:rgba(255,255,255,.55);margin-bottom:18px}
    .card-body{padding:32px 36px 40px}
    .card-body p{font-size:15px;font-weight:300;color:#555;line-height:1.75;margin-bottom:24px}
    a.btn{display:inline-block;background:#4C0000;color:#fff;font-family:'Josefin Sans',sans-serif;font-size:12px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;padding:13px 36px;border-radius:4px;text-decoration:none}
    a.btn:hover{background:#6B0000}
  </style>
</head>
<body>
  <div class="card">
    <div class="card-top">
      <p class="brand">Mute Points</p>
      <div class="mark">${icon}</div>
      <h1>${heading}</h1>
    </div>
    <div class="card-body">
      <p>${body}</p>
      <a href="${SITE_URL}" class="btn">View the noticeboard</a>
    </div>
  </div>
</body>
</html>`;
}

// ── Public API ────────────────────────────────────────────────────────────────

app.get('/api/challenges', async (req, res) => {
  cleanup().catch(console.error);
  try {
    const { rows } = await pool.query(`
      SELECT
        c.id, c.title, c.position_a, c.position_b, c.challenger_position,
        c.challenger_name, c.challenger_links, c.status, c.created_at,
        a.acceptor_name, a.acceptor_links, a.created_at AS accepted_at,
        CASE WHEN vd1.email IS NOT NULL THEN true ELSE false END AS challenger_verified,
        CASE WHEN vd2.email IS NOT NULL THEN true ELSE false END AS acceptor_verified,
        pa.acceptor_position AS pending_position,
        pa.verify_expires AS pending_expires
      FROM challenges c
      LEFT JOIN acceptances a ON a.challenge_id = c.id
      LEFT JOIN verified_debaters vd1 ON LOWER(vd1.email) = LOWER(c.challenger_email)
      LEFT JOIN verified_debaters vd2 ON LOWER(vd2.email) = LOWER(a.acceptor_email)
      LEFT JOIN pending_acceptances pa ON pa.challenge_id = c.id AND pa.verify_expires > NOW()
      WHERE c.status IN ('open', 'matched', 'closed')
      ORDER BY
        CASE c.status WHEN 'open' THEN 0 WHEN 'matched' THEN 1 ELSE 2 END,
        CASE WHEN c.status = 'open' AND c.challenger_position IS NOT NULL AND c.challenger_position != '' THEN 0 ELSE 1 END,
        c.created_at DESC
    `);

    res.json(rows.map(r => ({
      id:                   r.id,
      title:                r.title,
      position_a:           r.position_a,
      position_b:           r.position_b,
      challenger_position:  r.challenger_position,
      challenger_name:      r.challenger_name,
      challenger_links:     normalizeLinks(r.challenger_links),
      challenger_verified:  r.challenger_verified,
      status:               r.status,
      created_at:           r.created_at,
      acceptor_name:        r.acceptor_name  ?? null,
      acceptor_links:       normalizeLinks(r.acceptor_links),
      acceptor_verified:    r.acceptor_verified,
      accepted_at:          r.accepted_at    ?? null,
      pending_position:     r.pending_position ?? null,
      pending_expires:      r.pending_expires  ?? null,
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Create a challenge — saves as pending, sends verification email
app.post('/api/challenges', submitLimit, async (req, res) => {
  const b = req.body;
  if (b._hp) return res.status(400).json({ error: 'Invalid submission.' });

  const title  = trimStr(b.title, 200);
  const posA   = trimStr(b.position_a, 100);
  const posB   = trimStr(b.position_b, 100);
  const defPos = b.challenger_position === 'A' || b.challenger_position === 'B' ? b.challenger_position : null;
  const firstName = trimStr(b.first_name || b.name, 100);
  const lastName  = trimStr(b.last_name, 100);
  const name = firstName + (lastName ? ' ' + lastName : '');
  const email  = parseEmail(b.email);
  const links  = parseLinks(b.links);

  if (!title)     return res.status(400).json({ error: 'Debate title is required.' });
  if (!posA)      return res.status(400).json({ error: 'Position A is required.' });
  if (!posB)      return res.status(400).json({ error: 'Position B is required.' });
  if (!defPos)    return res.status(400).json({ error: 'Please select which position you will defend.' });
  if (!firstName) return res.status(400).json({ error: 'Your first name is required.' });
  if (!email)  return res.status(400).json({ error: 'A valid email address is required.' });

  const id    = randomUUID();
  const token = randomUUID();

  try {
    await pool.query(`
      INSERT INTO challenges
        (id, title, position_a, position_b, challenger_position,
         challenger_name, challenger_email, challenger_links,
         status, verify_token, verify_expires)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9, NOW() + INTERVAL '24 hours')
    `, [id, title, posA, posB, defPos, name, email, JSON.stringify(links), token]);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error.' });
  }

  const defLabel = defPos === 'A' ? posA : posB;
  sendMail(
    email,
    `Verify your Mute Points debate challenge`,
    `Hi ${name.split(' ')[0]},\n\n` +
    `You've posted a debate challenge on Mute Points:\n\n` +
    `"${title}"\n` +
    `Your position: ${defLabel}\n\n` +
    `Please click the link below to verify your email and publish your challenge:\n\n` +
    `${SITE_URL}/verify/challenge/${token}\n\n` +
    `This link expires in 24 hours. If you didn't post this challenge, you can ignore this email.\n\n` +
    `Mute Points`
  );

  res.json({ success: true, pendingVerification: true });
});

// Accept a challenge — saves as pending_acceptance, sends verification email
app.post('/api/challenges/:id/accept', submitLimit, async (req, res) => {
  const { id } = req.params;
  const b = req.body;
  if (b._hp) return res.status(400).json({ error: 'Invalid submission.' });

  cleanup().catch(console.error);

  try {
    const { rows } = await pool.query(
      `SELECT * FROM challenges WHERE id = $1 AND status = 'open'`, [id]
    );
    const challenge = rows[0];
    if (!challenge) return res.status(409).json({ error: 'This challenge is no longer available.' });

    const existing = await pool.query(
      `SELECT id FROM pending_acceptances WHERE challenge_id = $1 AND verify_expires > NOW()`, [id]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: "Someone else has just claimed this position — if they don't confirm within 24 hours it will become available again.",
      });
    }

    const firstName = trimStr(b.first_name || b.name, 100);
    const lastName  = trimStr(b.last_name, 100);
    const name     = firstName + (lastName ? ' ' + lastName : '');
    const email    = parseEmail(b.email);
    const links    = parseLinks(b.links);
    const position = trimStr(b.position, 100) || null;

    if (!firstName) return res.status(400).json({ error: 'Your first name is required.' });
    if (!email)     return res.status(400).json({ error: 'A valid email address is required.' });

    const pendingId = randomUUID();
    const token     = randomUUID();

    try {
      await pool.query(`
        INSERT INTO pending_acceptances
          (id, challenge_id, acceptor_name, acceptor_email, acceptor_links,
           acceptor_position, verify_token, verify_expires)
        VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() + INTERVAL '24 hours')
      `, [pendingId, id, name, email, JSON.stringify(links), position, token]);
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({
          error: "Someone else has just claimed this position — if they don't confirm within 24 hours it will become available again.",
        });
      }
      throw err;
    }

    const acceptorPos = position || (challenge.challenger_position === 'A' ? challenge.position_b : challenge.position_a);
    sendMail(
      email,
      `Confirm your place in a Mute Points debate`,
      `Hi ${name.split(' ')[0]},\n\n` +
      `You've signed up for a debate on Mute Points:\n\n` +
      `"${challenge.title}"\n` +
      `Your position: ${acceptorPos}\n\n` +
      `Please click the link below to confirm your place:\n\n` +
      `${SITE_URL}/verify/accept/${token}\n\n` +
      `This link expires in 24 hours. If you didn't sign up for this, you can ignore this email.\n\n` +
      `Mute Points`
    );

    res.json({ success: true, pendingVerification: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── Verification endpoints ────────────────────────────────────────────────────

function confirmPage(heading, detail, postUrl, buttonLabel) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mute Points — ${heading}</title>
  <link href="https://fonts.googleapis.com/css2?family=Josefin+Sans:wght@300;400;700&display=swap" rel="stylesheet">
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Josefin Sans',sans-serif;background:#4C0000;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
    .card{background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 12px 48px rgba(0,0,0,.35);max-width:480px;width:100%;text-align:center}
    .card-top{background:#4C0000;padding:40px 36px 36px}
    .card-top h1{font-size:22px;font-weight:700;letter-spacing:.04em;color:#fff;margin-bottom:8px}
    .brand{font-size:11px;font-weight:700;letter-spacing:.3em;text-transform:uppercase;color:rgba(255,255,255,.55);margin-bottom:18px}
    .card-body{padding:32px 36px 40px}
    .card-body p{font-size:15px;font-weight:300;color:#555;line-height:1.75;margin-bottom:24px}
    button{background:#4C0000;color:#fff;font-family:'Josefin Sans',sans-serif;font-size:12px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;padding:13px 36px;border-radius:4px;border:none;cursor:pointer}
    button:hover{background:#6B0000}
  </style>
</head>
<body>
  <div class="card">
    <div class="card-top">
      <p class="brand">Mute Points</p>
      <h1>${heading}</h1>
    </div>
    <div class="card-body">
      <p>${detail}</p>
      <form method="POST" action="${postUrl}">
        <button type="submit">${buttonLabel}</button>
      </form>
    </div>
  </div>
</body>
</html>`;
}

app.get('/verify/challenge/:token', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT title FROM challenges
      WHERE verify_token = $1 AND status = 'pending' AND verify_expires > NOW()
    `, [req.params.token]);
    if (!rows[0]) {
      return res.send(verifyPage('Link expired or invalid', 'This verification link has expired or has already been used. Please post your challenge again.', true));
    }
    res.send(confirmPage(
      'Publish your challenge',
      `Click below to publish "<strong>${rows[0].title}</strong>" on the noticeboard.`,
      `/verify/challenge/${req.params.token}`,
      'Publish challenge'
    ));
  } catch (err) {
    console.error(err);
    res.status(500).send(verifyPage('Something went wrong', 'Please try again later.', true));
  }
});

app.post('/verify/challenge/:token', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT * FROM challenges
      WHERE verify_token = $1 AND status = 'pending' AND verify_expires > NOW()
    `, [req.params.token]);
    const challenge = rows[0];

    if (!challenge) {
      return res.send(verifyPage('Link expired or invalid', 'This verification link has expired or has already been used. Please post your challenge again.', true));
    }

    await pool.query(
      `UPDATE challenges SET status = 'open', verify_token = NULL, verify_expires = NULL WHERE id = $1`,
      [challenge.id]
    );

    const defLabel = challenge.challenger_position === 'A' ? challenge.position_a : challenge.position_b;
    const oppLabel = challenge.challenger_position === 'A' ? challenge.position_b : challenge.position_a;

    if (ORGANISER_EMAIL) {
      sendMail(ORGANISER_EMAIL,
        `New verified debate challenge: "${challenge.title}"`,
        `A new debate challenge has been verified and published.\n\n` +
        `Debate:     ${challenge.title}\n` +
        `Challenger: ${challenge.challenger_name} (${challenge.challenger_email})\n` +
        `Defending:  ${defLabel}\n` +
        `Seeking:    ${oppLabel}\n\n` +
        `View: ${SITE_URL}\n` +
        `Admin: ${SITE_URL}/admin`
      );
    }

    res.send(verifyPage('Challenge published!', `Your debate challenge "<strong>${challenge.title}</strong>" is now live on the noticeboard.`));
  } catch (err) {
    console.error(err);
    res.status(500).send(verifyPage('Something went wrong', 'Please try again later.', true));
  }
});

app.get('/verify/accept/:token', async (req, res) => {
  try {
    const { rows: pRows } = await pool.query(`
      SELECT pa.acceptor_position, c.title FROM pending_acceptances pa
      JOIN challenges c ON c.id = pa.challenge_id
      WHERE pa.verify_token = $1 AND pa.verify_expires > NOW()
    `, [req.params.token]);
    if (!pRows[0]) {
      return res.send(verifyPage('Link expired or invalid', 'This verification link has expired or has already been used. Please return to the noticeboard and try again.', true));
    }
    const { title, acceptor_position } = pRows[0];
    res.send(confirmPage(
      'Confirm your place',
      `Click below to confirm your place arguing <strong>${acceptor_position}</strong> in "<strong>${title}</strong>".`,
      `/verify/accept/${req.params.token}`,
      'Confirm my place'
    ));
  } catch (err) {
    console.error(err);
    res.status(500).send(verifyPage('Something went wrong', 'Please try again later.', true));
  }
});

app.post('/verify/accept/:token', async (req, res) => {
  try {
    const { rows: pRows } = await pool.query(`
      SELECT * FROM pending_acceptances
      WHERE verify_token = $1 AND verify_expires > NOW()
    `, [req.params.token]);
    const pending = pRows[0];

    if (!pending) {
      return res.send(verifyPage(
        'Link expired or invalid',
        'This verification link has expired or has already been used. Please return to the noticeboard and try accepting the challenge again.',
        true
      ));
    }

    const { rows: cRows } = await pool.query(
      `SELECT * FROM challenges WHERE id = $1 AND status = 'open'`, [pending.challenge_id]
    );
    const challenge = cRows[0];

    if (!challenge) {
      await pool.query(`DELETE FROM pending_acceptances WHERE id = $1`, [pending.id]);
      return res.send(verifyPage(
        'Challenge no longer available',
        'This challenge has already been matched or removed. Please check the noticeboard for other open challenges.',
        true
      ));
    }

    const bothOpen = !challenge.challenger_position;
    const acceptorPos = pending.acceptor_position || (challenge.challenger_position === 'A' ? challenge.position_b : challenge.position_a);

    // Atomic update
    const client = await pool.connect();
    let raceCondition = false;
    try {
      await client.query('BEGIN');

      if (bothOpen) {
        // First person to confirm claims their side — convert to a normal open challenge
        const claimedA = pending.acceptor_position === challenge.position_a;
        const newPos = claimedA ? 'A' : 'B';
        const result = await client.query(
          `UPDATE challenges
           SET challenger_name = $1, challenger_email = $2, challenger_links = $3, challenger_position = $4
           WHERE id = $5 AND status = 'open' AND (challenger_position IS NULL OR challenger_position = '')`,
          [pending.acceptor_name, pending.acceptor_email, JSON.stringify(pending.acceptor_links), newPos, challenge.id]
        );
        if (result.rowCount === 0) {
          raceCondition = true;
          await client.query('ROLLBACK');
        } else {
          await client.query(`DELETE FROM pending_acceptances WHERE id = $1`, [pending.id]);
          await client.query('COMMIT');
        }
      } else {
        const result = await client.query(
          `UPDATE challenges SET status = 'matched' WHERE id = $1 AND status = 'open'`,
          [challenge.id]
        );
        if (result.rowCount === 0) {
          raceCondition = true;
          await client.query('ROLLBACK');
        } else {
          await client.query(`
            INSERT INTO acceptances (id, challenge_id, acceptor_name, acceptor_email, acceptor_links)
            VALUES ($1,$2,$3,$4,$5)
          `, [randomUUID(), challenge.id, pending.acceptor_name, pending.acceptor_email, JSON.stringify(pending.acceptor_links)]);
          await client.query(`DELETE FROM pending_acceptances WHERE id = $1`, [pending.id]);
          await client.query('COMMIT');
        }
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (raceCondition) {
      return res.send(verifyPage(
        'Position already taken',
        'Someone else confirmed just before you. Please check the noticeboard for other open sides.',
        true
      ));
    }

    if (bothOpen) {
      if (ORGANISER_EMAIL) {
        sendMail(
          ORGANISER_EMAIL,
          `Side claimed: "${challenge.title}"`,
          `Someone has claimed a side on Mute Points!\n\n` +
          `Debate: ${challenge.title}\n` +
          `${pending.acceptor_name} will argue: ${acceptorPos}\n\n` +
          `Contact: ${pending.acceptor_name} (${pending.acceptor_email})\n\n` +
          `Admin: ${SITE_URL}/admin`
        );
      }
      res.send(verifyPage(
        'You\'re on!',
        `You've claimed the <strong>${acceptorPos}</strong> side of "<strong>${challenge.title}</strong>". ` +
        `We'll be in touch once an opponent signs up for the other side.`
      ));
    } else {
      const challengerPos = challenge.challenger_position === 'A' ? challenge.position_a : challenge.position_b;
      if (ORGANISER_EMAIL) {
        sendMail(
          ORGANISER_EMAIL,
          `Debate matched: "${challenge.title}"`,
          `A debate has been matched on Mute Points!\n\n` +
          `Debate:    ${challenge.title}\n\n` +
          `${challenge.challenger_name} will argue: ${challengerPos}\n` +
          `${pending.acceptor_name} will argue: ${acceptorPos}\n\n` +
          `Challenger: ${challenge.challenger_name} (${challenge.challenger_email})\n` +
          `Acceptor:   ${pending.acceptor_name} (${pending.acceptor_email})\n\n` +
          `Admin: ${SITE_URL}/admin`
        );
      }
      res.send(verifyPage(
        'Acceptance confirmed!',
        `You're confirmed to debate "<strong>${challenge.title}</strong>", arguing ${acceptorPos}. ` +
        `Mute Points will be in touch to arrange the debate.`
      ));
    }
  } catch (err) {
    console.error(err);
    res.status(500).send(verifyPage('Something went wrong', 'Please try again later.', true));
  }
});

// ── Report a challenge ────────────────────────────────────────────────────────

app.post('/api/report', reportLimit, async (req, res) => {
  const b = req.body;
  if (b._hp) return res.status(400).json({ error: 'Invalid submission.' });

  const challengeId = trimStr(b.challenge_id, 36);
  const reason      = trimStr(b.reason, 500);

  try {
    const { rows } = await pool.query(`SELECT title FROM challenges WHERE id = $1`, [challengeId]);
    if (!rows[0]) return res.status(404).json({ error: 'Challenge not found.' });

    if (ORGANISER_EMAIL) {
      sendMail(
        ORGANISER_EMAIL,
        `Report: "${rows[0].title}"`,
        `A challenge has been reported on Mute Points.\n\n` +
        `Challenge: ${rows[0].title}\n` +
        `Reason: ${reason || '(none given)'}\n\n` +
        `Admin: ${SITE_URL}/admin`
      );
    }

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── Admin API ─────────────────────────────────────────────────────────────────

app.get('/admin/api/challenges', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        c.*,
        COALESCE(NULLIF(a.acceptor_name,''), NULLIF(c.acceptor_name,''))   AS acceptor_name,
        COALESCE(NULLIF(a.acceptor_email,''), NULLIF(c.acceptor_email,'')) AS acceptor_email,
        COALESCE(a.acceptor_links, c.acceptor_links)                       AS acceptor_links,
        a.created_at AS accepted_at,
        pa.id AS pending_id, pa.acceptor_name AS pending_name, pa.acceptor_email AS pending_email,
        pa.acceptor_links AS pending_links, pa.acceptor_position AS pending_position,
        pa.verify_expires AS pending_expires
      FROM challenges c
      LEFT JOIN acceptances a ON a.challenge_id = c.id
      LEFT JOIN pending_acceptances pa ON pa.challenge_id = c.id
      ORDER BY
        CASE c.status WHEN 'open' THEN 0 WHEN 'matched' THEN 1 ELSE 2 END,
        CASE WHEN c.status = 'open' AND c.challenger_position IS NOT NULL AND c.challenger_position != '' THEN 0 ELSE 1 END,
        c.created_at DESC
    `);
    res.json(rows.map(r => ({
      ...r,
      challenger_links: normalizeLinks(r.challenger_links),
      acceptor_links:   normalizeLinks(r.acceptor_links),
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges', requireAdmin, async (req, res) => {
  const title = trimStr(req.body.title, 200);
  const posA  = trimStr(req.body.position_a, 100);
  const posB  = trimStr(req.body.position_b, 100);
  if (!title || !posA || !posB) {
    return res.status(400).json({ error: 'Title and both positions are required.' });
  }
  const name  = trimStr(req.body.challenger_name,  100) || '';
  const email = trimStr(req.body.challenger_email, 200) || '';
  const pos   = req.body.challenger_position === 'B' ? 'B' : (name ? 'A' : null);
  const links = parseLinks(Array.isArray(req.body.challenger_links) ? req.body.challenger_links : []);
  const id = randomUUID();
  try {
    await pool.query(`
      INSERT INTO challenges
        (id, title, position_a, position_b, challenger_position, challenger_name, challenger_email, challenger_links, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open')
    `, [id, title, posA, posB, pos, name, email, JSON.stringify(links)]);
    res.json({ success: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/challenger', requireAdmin, async (req, res) => {
  const name     = trimStr(req.body.name,     100) || '';
  const email    = trimStr(req.body.email,    200) || '';
  const position = trimStr(req.body.position, 100) || null;
  const links = parseLinks(Array.isArray(req.body.links) ? req.body.links : []);
  const id = req.params.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: cRows } = await client.query(
      `SELECT challenger_position FROM challenges WHERE id = $1`, [id]
    );
    const posCol = cRows[0]?.challenger_position === 'A' ? 'position_a' : 'position_b';
    const posUpdate = position !== null ? `, ${posCol} = $5` : '';
    const params = position !== null
      ? [name, email, JSON.stringify(links), id, position]
      : [name, email, JSON.stringify(links), id];
    await client.query(
      `UPDATE challenges SET challenger_name = $1, challenger_email = $2, challenger_links = $3${posUpdate} WHERE id = $4`,
      params
    );
    if (!name) {
      await client.query(`DELETE FROM acceptances WHERE challenge_id = $1`, [id]);
      await client.query(`UPDATE challenges SET status = 'open' WHERE id = $1`, [id]);
    } else {
      const { rows } = await client.query(
        `SELECT c.status, a.acceptor_name FROM challenges c LEFT JOIN acceptances a ON a.challenge_id = c.id WHERE c.id = $1`,
        [id]
      );
      if (rows[0] && rows[0].status === 'open' && rows[0].acceptor_name && rows[0].acceptor_name.trim()) {
        await client.query(`UPDATE challenges SET status = 'matched' WHERE id = $1`, [id]);
      }
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  } finally {
    client.release();
  }
});

app.post('/admin/api/challenges/:id/title', requireAdmin, async (req, res) => {
  const title = trimStr(req.body.title, 200);
  if (!title) return res.status(400).json({ error: 'Title is required.' });
  try {
    await pool.query(`UPDATE challenges SET title = $1 WHERE id = $2`, [title, req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/schedule-time', requireAdmin, async (req, res) => {
  const val = req.body.scheduled_at;
  try {
    if (!val) {
      await pool.query(`UPDATE challenges SET scheduled_at = NULL WHERE id = $1`, [req.params.id]);
    } else {
      // val is a local datetime string (YYYY-MM-DDTHH:MM) in Europe/London time
      await pool.query(
        `UPDATE challenges SET scheduled_at = timezone('Europe/London', $1::TIMESTAMP) WHERE id = $2`,
        [val, req.params.id]
      );
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/status', requireAdmin, async (req, res) => {
  const { status } = req.body;
  if (!['open', 'closed', 'completed'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  try {
    await pool.query('UPDATE challenges SET status = $1 WHERE id = $2', [status, req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/confirm-acceptance', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try {
    const { rows: pRows } = await pool.query(
      `SELECT * FROM pending_acceptances WHERE challenge_id = $1 AND verify_expires > NOW()`, [id]
    );
    const pending = pRows[0];
    if (!pending) return res.status(404).json({ error: 'No pending acceptance found.' });

    const { rows: cRows } = await pool.query(
      `SELECT * FROM challenges WHERE id = $1 AND status = 'open'`, [id]
    );
    const challenge = cRows[0];
    if (!challenge) return res.status(400).json({ error: 'Challenge not open.' });

    const bothOpen = !challenge.challenger_position;
    const acceptorPos = pending.acceptor_position || (challenge.challenger_position === 'A' ? challenge.position_b : challenge.position_a);

    const client = await pool.connect();
    let raceCondition = false;
    try {
      await client.query('BEGIN');
      if (bothOpen) {
        const claimedA = pending.acceptor_position === challenge.position_a;
        const newPos = claimedA ? 'A' : 'B';
        const result = await client.query(
          `UPDATE challenges
           SET challenger_name = $1, challenger_email = $2, challenger_links = $3, challenger_position = $4
           WHERE id = $5 AND status = 'open' AND (challenger_position IS NULL OR challenger_position = '')`,
          [pending.acceptor_name, pending.acceptor_email, JSON.stringify(pending.acceptor_links), newPos, id]
        );
        if (result.rowCount === 0) { raceCondition = true; await client.query('ROLLBACK'); }
        else { await client.query(`DELETE FROM pending_acceptances WHERE id = $1`, [pending.id]); await client.query('COMMIT'); }
      } else {
        const result = await client.query(
          `UPDATE challenges SET status = 'matched' WHERE id = $1 AND status = 'open'`, [id]
        );
        if (result.rowCount === 0) { raceCondition = true; await client.query('ROLLBACK'); }
        else {
          await client.query(`
            INSERT INTO acceptances (id, challenge_id, acceptor_name, acceptor_email, acceptor_links)
            VALUES ($1,$2,$3,$4,$5)
          `, [randomUUID(), id, pending.acceptor_name, pending.acceptor_email, JSON.stringify(pending.acceptor_links)]);
          await client.query(`DELETE FROM pending_acceptances WHERE id = $1`, [pending.id]);
          await client.query('COMMIT');
        }
      }
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (raceCondition) return res.status(409).json({ error: 'Race condition — challenge already matched.' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/initiate-scheduling', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try {
    const { rows } = await pool.query(`SELECT title FROM challenges WHERE id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Challenge not found.' });

    const today = new Date();
    const startDate = new Date(today); startDate.setDate(today.getDate() + 7);
    const endDate   = new Date(today); endDate.setDate(today.getDate() + 21);
    const fmtDate = d => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

    const SGEND = 'https://www.schedulegend.com';

    const schedRes = await fetch(`${SGEND}/schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date_range: `${fmtDate(startDate)} to ${fmtDate(endDate)}`,
        time_window: 'all day',
        exclusions: '',
        timezone: 'Europe/London',
        lenient: true,
      }),
    });
    if (!schedRes.ok) {
      const err = await schedRes.json().catch(() => ({}));
      return res.status(502).json({ error: 'Schedulegend error: ' + (err.detail || schedRes.status) });
    }
    const { share_code, view_code } = await schedRes.json();

    // Set the debate title on the poll (non-critical)
    await fetch(`${SGEND}/api/events/title/${encodeURIComponent(view_code)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: rows[0].title }),
    }).catch(() => {});

    const invite = `${SGEND}/invite/${share_code}`;
    const result = `${SGEND}/results/${view_code}`;

    await pool.query(
      `UPDATE challenges SET scheduling_invite = $1, scheduling_result = $2 WHERE id = $3`,
      [invite, result, id]
    );
    res.json({ success: true, invite, result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/scheduling', requireAdmin, async (req, res) => {
  const invite = trimStr(req.body.invite || '', 500);
  const result = trimStr(req.body.result || '', 500);
  try {
    await pool.query(
      `UPDATE challenges SET scheduling_invite = $1, scheduling_result = $2 WHERE id = $3`,
      [invite, result, req.params.id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/acceptor', requireAdmin, async (req, res) => {
  const name     = trimStr(req.body.name,     100) || '';
  const email    = trimStr(req.body.email,    200) || '';
  const position = trimStr(req.body.position, 100) || null;
  const links = parseLinks(Array.isArray(req.body.links) ? req.body.links : []);
  const id = req.params.id;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: aRows } = await client.query(
      `SELECT id FROM acceptances WHERE challenge_id = $1`, [id]
    );

    if (aRows.length > 0) {
      if (!name) {
        await client.query(`DELETE FROM acceptances WHERE challenge_id = $1`, [id]);
        await client.query(`UPDATE challenges SET status = 'open' WHERE id = $1`, [id]);
        await client.query('COMMIT');
        return res.json({ success: true });
      }
      await client.query(
        `UPDATE acceptances SET acceptor_name = $1, acceptor_email = $2, acceptor_links = $3 WHERE challenge_id = $4`,
        [name, email, JSON.stringify(links), id]
      );
    } else {
      if (!name) { await client.query('ROLLBACK'); return res.json({ success: true }); }
      await client.query(
        `INSERT INTO acceptances (id, challenge_id, acceptor_name, acceptor_email, acceptor_links) VALUES ($1,$2,$3,$4,$5)`,
        [randomUUID(), id, name, email, JSON.stringify(links)]
      );
    }

    // Save position label for the acceptor's slot (opposite of challenger's)
    if (position !== null) {
      const { rows: pRows } = await client.query(
        `SELECT challenger_position FROM challenges WHERE id = $1`, [id]
      );
      const posCol = pRows[0]?.challenger_position === 'A' ? 'position_b' : 'position_a';
      await client.query(`UPDATE challenges SET ${posCol} = $1 WHERE id = $2`, [position, id]);
    }

    // After upsert: match the debate if both sides now have names and it's still open
    if (name) {
      const { rows: cRows } = await client.query(
        `SELECT status, challenger_position, challenger_name FROM challenges WHERE id = $1`, [id]
      );
      const ch = cRows[0];
      if (ch && ch.status === 'open' && ch.challenger_name && ch.challenger_name.trim()) {
        const bothOpen = !ch.challenger_position;
        await client.query(
          `UPDATE challenges SET status = 'matched'${bothOpen ? ", challenger_position = 'B'" : ''} WHERE id = $1`,
          [id]
        );
        await client.query(`DELETE FROM pending_acceptances WHERE challenge_id = $1`, [id]);
      }
    }

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  } finally {
    client.release();
  }
});


app.post('/admin/api/challenges/:id/unmatch', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE challenges SET status = 'open' WHERE id = $1 AND status = 'matched'`, [id]
      );
      if (result.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Challenge is not matched.' });
      }
      await client.query('DELETE FROM acceptances WHERE challenge_id = $1', [id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.delete('/admin/api/challenges/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM acceptances WHERE challenge_id = $1', [req.params.id]);
    await pool.query('DELETE FROM pending_acceptances WHERE challenge_id = $1', [req.params.id]);
    await pool.query('DELETE FROM challenges WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.get('/admin/api/verified-debaters', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM verified_debaters ORDER BY added_at DESC`);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/verified-debaters', requireAdmin, async (req, res) => {
  const email = parseEmail(req.body.email);
  if (!email) return res.status(400).json({ error: 'Valid email required.' });
  try {
    await pool.query(
      `INSERT INTO verified_debaters (email) VALUES ($1) ON CONFLICT (email) DO NOTHING`,
      [email]
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.delete('/admin/api/verified-debaters/:email', requireAdmin, async (req, res) => {
  try {
    await pool.query(`DELETE FROM verified_debaters WHERE email = $1`, [req.params.email]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ── Admin page ────────────────────────────────────────────────────────────────

// ── Scheduling email template ─────────────────────────────────────────────────

function loadEmailTemplate(filename) {
  const raw = fs.readFileSync(path.join(__dirname, filename), 'utf8')
    .replace(/‘|’/g, "'")  // normalize curly apostrophes/quotes
    .replace(/“|”/g, '"'); // normalize curly double-quotes
  const firstNewline = raw.indexOf('\n');
  return {
    subject: raw.slice(0, firstNewline).replace(/^Subject:\s*/i, '').trim(),
    body: raw.slice(firstNewline + 1).replace(/^\n+/, ''),
  };
}

let schedulingEmailTemplate = null;
try {
  schedulingEmailTemplate = loadEmailTemplate('scheduling_email.txt');
} catch (err) {
  console.warn('Could not load scheduling_email.txt:', err.message);
}

let confirmEmailTemplate = null;
try {
  confirmEmailTemplate = loadEmailTemplate('date_confirm_email.txt');
} catch (err) {
  console.warn('Could not load date_confirm_email.txt:', err.message);
}

// ── Confirmation email builder ────────────────────────────────────────────────

const TZ2_PLACEHOLDER = "<Debate Time in Timezone 2 from the schedulegend results page or only 1 timezone is listed if there is only 1 timezone on the schedulegend results page>";
const TZ1_PLACEHOLDER = "<Debate Time in Timezone 1 from the schedulegend results page>";

function formatDebateDateUK(utcIso) {
  return new Date(utcIso).toLocaleString('en-GB', {
    timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });
}

function formatTimeInTz(utcIso, tz) {
  const d = new Date(utcIso);
  const getParts = (timezone) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric',
    }).formatToParts(d);
    return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
  };
  const ukParts = getParts('Europe/London');
  const tzParts = getParts(tz);
  const timeStr = d.toLocaleString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true });
  if (ukParts.day !== tzParts.day || ukParts.month !== tzParts.month || ukParts.year !== tzParts.year) {
    const dateStr = d.toLocaleString('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric' });
    return `${timeStr} on ${dateStr} (${tz})`;
  }
  return `${timeStr} (${tz})`;
}

function buildConfirmHtml(body, subs) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Escape body first, then replace escaped placeholders with HTML values
  let html = esc(body);
  for (const { placeholder, value, bold, color } of subs) {
    const htmlVal = bold
      ? `<strong${color ? ` style="color:${color}"` : ''}>${esc(value)}</strong>`
      : esc(value);
    html = html.replaceAll(esc(placeholder), htmlVal);
  }

  // Linkify bare URLs
  html = html.replace(/(https?:\/\/[^\s<]+|(?:youtube\.com)\/[^\s<]+)/g, url => {
    const href = url.startsWith('http') ? url : 'https://' + url;
    return `<a href="${href}">${url}</a>`;
  });

  // Parse line by line: detect Rules recap / Notes sections → underlined header + <ul>
  const lines = html.split('\n');
  let result = '';
  let inBullets = false;
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length) {
      result += `<p>${paraLines.join('<br>')}</p>\n`;
      paraLines = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === 'Rules recap:' || trimmed === 'Notes:') {
      flushPara();
      if (inBullets) { result += '</ul>\n'; inBullets = false; }
      result += `<p><u>${trimmed}</u></p>\n<ul>\n`;
      inBullets = true;
    } else if (trimmed === 'Date &amp; Time:' || trimmed === 'Title:') {
      flushPara();
      paraLines.push(`<u>${trimmed}</u>`);
    } else if (!trimmed) {
      if (inBullets) { result += '</ul>\n'; inBullets = false; }
      else { flushPara(); }
    } else if (inBullets) {
      result += `<li>${trimmed}</li>\n`;
    } else {
      paraLines.push(trimmed);
    }
  }
  if (inBullets) result += '</ul>\n';
  flushPara();

  return `<!DOCTYPE html><html><body>${result}</body></html>`;
}

function buildConfirmationEmail({ firstName1, firstName2, debateTitle, debateDate, tz1Time, tz2Time, position1, position2 }) {
  if (!confirmEmailTemplate) return null;

  const subject = confirmEmailTemplate.subject.replace('<debate title>', debateTitle);

  // Plain text substitutions
  let body = confirmEmailTemplate.body
    .replace('<first name 1>', firstName1)
    .replace('<first name 2>', firstName2)
    .replaceAll('<debate title>', debateTitle)
    .replace('<Day and Debate Date>', debateDate)
    .replace(TZ1_PLACEHOLDER, tz1Time)
    .replace('<DEBATE POSITION 1 IN UPPER CASE>', position1.toUpperCase())
    .replace('<DEBATE POSITION 2 IN UPPER CASE>', position2.toUpperCase());

  if (tz2Time) {
    body = body.replace(TZ2_PLACEHOLDER, tz2Time);
  } else {
    body = body.replace(` / ${TZ2_PLACEHOLDER}`, '');
  }

  // HTML substitutions
  const subs = [
    { placeholder: '<first name 1>',                   value: firstName1,              bold: false },
    { placeholder: '<first name 2>',                   value: firstName2,              bold: false },
    { placeholder: '<debate title>',                   value: debateTitle,             bold: true  },
    { placeholder: '<Day and Debate Date>',            value: debateDate,              bold: true  },
    { placeholder: TZ1_PLACEHOLDER,                    value: tz1Time,                 bold: true, color: 'red'  },
    { placeholder: '<DEBATE POSITION 1 IN UPPER CASE>', value: position1.toUpperCase(), bold: true, color: 'red'  },
    { placeholder: '<DEBATE POSITION 2 IN UPPER CASE>', value: position2.toUpperCase(), bold: true, color: 'blue' },
  ];

  if (tz2Time) {
    subs.push({ placeholder: TZ2_PLACEHOLDER, value: tz2Time, bold: true, color: 'blue' });
  } else {
    // Remove the " / <tz2 placeholder>" from the body before passing to HTML builder
    body = body.replace(` / ${TZ2_PLACEHOLDER}`, '');
    // For HTML, we need to remove it from the template body passed to buildConfirmHtml
    // Handle via a no-bold empty substitution that removes it
    subs.push({ placeholder: ` / ${TZ2_PLACEHOLDER}`, value: '', bold: false });
  }

  const html = buildConfirmHtml(confirmEmailTemplate.body, subs);

  return { subject, body, html };
}

function buildSchedulingEmail({ firstName, debateTitle, opponentName, opponentLinks, opponentPosition, recipientPosition, schedulingLink }) {
  if (!schedulingEmailTemplate) return null;
  const links = (opponentLinks || []).filter(l => l.url);
  const linksText = links.length
    ? links.map(l => l.label ? `${l.label}: ${l.url}` : l.url).join('\n')
    : null;

  const opponentFirstName = (opponentName || '').split(' ')[0];

  // ── Plain text ──
  let body = schedulingEmailTemplate.body
    .replaceAll('<first name>', firstName)
    .replaceAll('<debate title>', debateTitle)
    .replaceAll("<opponent's full name>", opponentName)
    .replaceAll("<opponent's first name>", opponentFirstName)
    .replaceAll("<opponent's name>", opponentName)
    .replaceAll("<opponent's position>", opponentPosition)
    .replaceAll("<recipient's position>", recipientPosition)
    .replaceAll('<scheduling link>', schedulingLink);

  if (linksText) {
    body = body.replaceAll("<opponent's links>", linksText);
  } else {
    body = body.replace(
      /You can find out a little more about [^\n]* using the following links:\r?\n\r?\n<opponent's links>\r?\n/,
      '\n'
    );
  }

  // ── HTML ──
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const b   = s => `<strong>${esc(s)}</strong>`;
  const linksHtml = links.length
    ? links.map(l => l.label ? `${esc(l.label)}: <a href="${esc(l.url)}">${esc(l.url)}</a>` : `<a href="${esc(l.url)}">${esc(l.url)}</a>`).join('<br>')
    : null;

  let htmlBody = schedulingEmailTemplate.body
    .replaceAll('<first name>', esc(firstName))
    .replaceAll('<debate title>', b(debateTitle))
    .replaceAll("<opponent's full name>", b(opponentName))
    .replaceAll("<opponent's first name>", b(opponentFirstName))
    .replaceAll("<opponent's name>", b(opponentName))
    .replaceAll("<opponent's position>", b(opponentPosition))
    .replaceAll("<recipient's position>", b(recipientPosition))
    .replaceAll('<scheduling link>', `<a href="${esc(schedulingLink)}">${esc(schedulingLink)}</a>`);

  if (linksHtml) {
    htmlBody = htmlBody.replaceAll("<opponent's links>", linksHtml);
  } else {
    htmlBody = htmlBody.replace(
      /You can find out a little more about [^\n]* using the following links:\r?\n\r?\n<opponent's links>\r?\n/,
      '\n'
    );
  }

  // Convert plain-text line breaks to paragraphs, no wrapper styling
  const htmlContent = htmlBody
    .split(/\n\n+/)
    .map(para => `<p>${para.trim().replace(/\n/g, '<br>')}</p>`)
    .join('\n');

  const html = `<!DOCTYPE html><html><body>${htmlContent}</body></html>`;

  return { subject: schedulingEmailTemplate.subject, body, html };
}

app.post('/admin/api/challenges/:id/send-scheduling-emails', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try {
    const { rows } = await pool.query(`
      SELECT c.title, c.position_a, c.position_b, c.challenger_position,
             c.challenger_name, c.challenger_email, c.challenger_links,
             c.scheduling_invite,
             COALESCE(NULLIF(a.acceptor_name,''), NULLIF(c.acceptor_name,''))   AS acceptor_name,
             COALESCE(NULLIF(a.acceptor_email,''), NULLIF(c.acceptor_email,'')) AS acceptor_email,
             COALESCE(a.acceptor_links, c.acceptor_links)                       AS acceptor_links
      FROM challenges c
      LEFT JOIN acceptances a ON a.challenge_id = c.id
      WHERE c.id = $1 AND c.status = 'matched'
    `, [id]);

    const ch = rows[0];
    if (!ch) return res.status(404).json({ error: 'Matched challenge not found.' });
    if (!ch.scheduling_invite) return res.status(400).json({ error: 'No scheduling invite link set.' });
    if (!schedulingEmailTemplate) return res.status(500).json({ error: 'Email template not loaded.' });

    const challengerPos = ch.challenger_position === 'A' ? ch.position_a : ch.position_b;
    const acceptorPos   = ch.challenger_position === 'A' ? ch.position_b : ch.position_a;

    const challengerEmail = buildSchedulingEmail({
      firstName:        (ch.challenger_name || '').split(' ')[0],
      debateTitle:      ch.title,
      opponentName:     ch.acceptor_name,
      opponentLinks:    normalizeLinks(ch.acceptor_links),
      opponentPosition: acceptorPos,
      recipientPosition: challengerPos,
      schedulingLink:   ch.scheduling_invite,
    });

    const acceptorEmail = buildSchedulingEmail({
      firstName:        (ch.acceptor_name || '').split(' ')[0],
      debateTitle:      ch.title,
      opponentName:     ch.challenger_name,
      opponentLinks:    normalizeLinks(ch.challenger_links),
      opponentPosition: challengerPos,
      recipientPosition: acceptorPos,
      schedulingLink:   ch.scheduling_invite,
    });

    await Promise.all([
      createDraft(ch.challenger_email, challengerEmail.subject, challengerEmail.body, challengerEmail.html),
      createDraft(ch.acceptor_email,   acceptorEmail.subject,   acceptorEmail.body,   acceptorEmail.html),
    ]);

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.post('/admin/api/challenges/:id/send-confirmation-email', requireAdmin, async (req, res) => {
  const id = req.params.id;
  try {
    const { rows } = await pool.query(`
      SELECT c.title, c.position_a, c.position_b, c.challenger_position,
             c.challenger_name, c.challenger_email,
             c.scheduled_at, c.scheduling_result,
             COALESCE(NULLIF(a.acceptor_name,''), NULLIF(c.acceptor_name,''))   AS acceptor_name,
             COALESCE(NULLIF(a.acceptor_email,''), NULLIF(c.acceptor_email,'')) AS acceptor_email
      FROM challenges c
      LEFT JOIN acceptances a ON a.challenge_id = c.id
      WHERE c.id = $1 AND c.status = 'matched'
    `, [id]);

    const ch = rows[0];
    if (!ch) return res.status(404).json({ error: 'Matched challenge not found.' });
    if (!ch.scheduled_at) return res.status(400).json({ error: 'No debate time set.' });
    if (!confirmEmailTemplate) return res.status(500).json({ error: 'Confirmation email template not loaded.' });

    // Fetch participant timezones from schedulegend results page
    let tz1 = null, tz2 = null;
    const resultUrl = ch.scheduling_result || '';
    const viewCode = resultUrl.match(/\/results\/([^/?#]+)/)?.[1];
    if (viewCode) {
      try {
        const sgRes = await fetch(`https://www.schedulegend.com/api/events/view/${encodeURIComponent(viewCode)}`);
        if (sgRes.ok) {
          const sgData = await sgRes.json();
          const tzs = [...new Set((sgData.participant_responses || []).map(p => p.timezone).filter(Boolean))];
          tz1 = tzs[0] || null;
          tz2 = tzs[1] || null;
        }
      } catch (e) {
        console.warn('Could not fetch schedulegend timezones:', e.message);
      }
    }
    if (!tz1) tz1 = 'Europe/London';

    const challengerPos = ch.challenger_position === 'A' ? ch.position_a : ch.position_b;
    const acceptorPos   = ch.challenger_position === 'A' ? ch.position_b : ch.position_a;

    const email = buildConfirmationEmail({
      firstName1:  (ch.challenger_name || '').split(' ')[0],
      firstName2:  (ch.acceptor_name   || '').split(' ')[0],
      debateTitle: ch.title,
      debateDate:  formatDebateDateUK(ch.scheduled_at),
      tz1Time:     formatTimeInTz(ch.scheduled_at, tz1),
      tz2Time:     tz2 && tz2 !== tz1 ? formatTimeInTz(ch.scheduled_at, tz2) : null,
      position1:   challengerPos,
      position2:   acceptorPos,
    });

    if (!email) return res.status(500).json({ error: 'Failed to build email.' });

    await createDraft(
      null,
      email.subject,
      email.body,
      email.html,
      [ch.challenger_email, ch.acceptor_email].filter(Boolean),
    );

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

app.get('/admin/logout', (req, res) => {
  const cookieHeader = req.headers.cookie || '';
  const m = cookieHeader.match(/(?:^|;\s*)admin_session=([^;]+)/);
  if (m) adminSessions.delete(m[1]);
  res.clearCookie('admin_session', { path: '/admin' });
  res.set('WWW-Authenticate', 'Basic realm="Mute Points Admin"').status(401).end('Logged out');
});

app.get('/admin', requireAdmin, (req, res) => {
  // Set a session cookie so fetch() calls from the admin page don't need to
  // re-send Basic Auth credentials (browsers often skip that for POST).
  const token = createAdminSession();
  const secure = SITE_URL.startsWith('https://');
  res.cookie('admin_session', token, {
    httpOnly: true,
    sameSite: 'Strict',
    secure,
    path: '/admin',
    maxAge: 24 * 60 * 60 * 1000,
  });
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ── Start ─────────────────────────────────────────────────────────────────────

initSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Mute Points Debates running at http://localhost:${PORT}`);
      if (!mailer) console.log('  (Email disabled — set SMTP_* vars in .env to enable)');
    });
  })
  .catch(err => {
    console.error('Failed to initialise database:', err);
    process.exit(1);
  });
