// Hayden Lane website: serves the static site and emails form requests to the office.
// No dependencies. Needs Node 18+ (uses the built-in fetch).
//
// Settings (Railway variables):
//   RESEND_API_KEY  key for the Resend email service (required to send)
//   MAIL_FROM       sender, e.g. "Hayden Lane website <website@send.haydenlane.com>"
//   MAIL_TO         where requests go (default scheduling@haydenlane.com)
//   CANONICAL_HOST  optional, e.g. www.haydenlane.com: other hosts (except *.railway.app) redirect here
//   PORT            set by Railway

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.join(__dirname, 'public');
const MAIL_TO = process.env.MAIL_TO || 'scheduling@haydenlane.com';
const MAIL_FROM = process.env.MAIL_FROM || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const CANONICAL_HOST = (process.env.CANONICAL_HOST || '').toLowerCase();

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};

function send(res, code, body, headers = {}) {
  res.writeHead(code, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
function json(res, code, obj) {
  send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}

// ---------- static files ----------
function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { return send(res, 400, 'Bad request'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT + path.sep)) return send(res, 403, 'Forbidden');

  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) return send(res, 301, '', { Location: urlPath.replace(/\/?$/, '/') });
    if (err || !st.isFile()) {
      // "/careers" -> careers.html
      if (!path.extname(file) && fs.existsSync(file + '.html')) return serveFile(req, res, file + '.html');
      return notFound(req, res);
    }
    serveFile(req, res, file, st);
  });
}
// Text files (HTML, SVG, ...) are sent compressed; results are kept in memory per file version.
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg', '.txt', '.xml']);
const packed = new Map();
function compressed(file, etag, enc) {
  const key = file + etag + enc;
  if (!packed.has(key)) {
    const raw = fs.readFileSync(file);
    packed.set(key, enc === 'br'
      ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } })
      : zlib.gzipSync(raw, { level: 9 }));
  }
  return packed.get(key);
}
function cacheFor(ext) {
  if (ext === '.html') return 'no-cache';
  if (ext === '.woff2' || ext === '.woff') return 'public, max-age=31536000, immutable';
  return 'public, max-age=2592000'; // 30 days for images and icons
}
function serveFile(req, res, file, st) {
  st = st || fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Cache-Control': cacheFor(ext),
    ETag: etag,
  };
  const zip = COMPRESSIBLE.has(ext);
  if (zip) headers.Vary = 'Accept-Encoding';
  if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
  const accept = req.headers['accept-encoding'] || '';
  const enc = !zip ? '' : /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : '';
  if (enc) {
    const body = compressed(file, etag, enc);
    headers['Content-Encoding'] = enc;
    headers['Content-Length'] = body.length;
    res.writeHead(200, { ...SECURITY_HEADERS, ...headers });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  headers['Content-Length'] = st.size;
  res.writeHead(200, { ...SECURITY_HEADERS, ...headers });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
function notFound(req, res) {
  // Unknown pages go home rather than showing a bare error.
  if (req.method === 'GET' && (req.headers.accept || '').includes('text/html')) return send(res, 302, '', { Location: '/' });
  send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
}

// ---------- form handler ----------
const KINDS = { bid: 'Bid request', warranty: 'Warranty request', careers: 'Job application' };
const hits = new Map(); // ip -> [timestamps]

function clientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => t > now - 10 * 60 * 1000);
  if (list.length >= 5) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}
const field = (o, k, max = 300) => String(o[k] ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const oneLine = v => v.replace(/[\r\n]+/g, ' ').trim();
const validEmail = v => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v);

function arizonaTime() {
  return new Date().toLocaleString('en-US', {
    timeZone: 'America/Phoenix', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function buildEmail(input) {
  const form = field(input, 'form', 20);
  if (!KINDS[form]) return { error: 400 };
  const name = oneLine(field(input, 'name', 120));
  const phone = oneLine(field(input, 'phone', 40));
  const email = oneLine(field(input, 'email', 160));
  const details = field(input, 'details', 5000);
  const emailOk = validEmail(email);
  if (!name) return { error: 422 };
  if (phone.replace(/\D/g, '').length < 10 && !emailOk) return { error: 422 };

  const rows = [['Name', name], ['Phone', phone], ['Email', email]];
  let company = '';
  if (form === 'bid') {
    company = oneLine(field(input, 'company', 160));
    rows.push(['Builder / company', company], ['City', oneLine(field(input, 'city', 60))]);
  } else if (form === 'warranty') {
    rows.push(['Home address', oneLine(field(input, 'address', 200))], ['City', oneLine(field(input, 'city', 60))],
      ['What they see', oneLine(field(input, 'issues', 200))]);
  } else {
    rows.push(['Position', oneLine(field(input, 'position', 60))]);
  }
  const lines = [`${KINDS[form]} from haydenlane.com`, ''];
  for (const [k, v] of rows) lines.push(`${(k + ':').padEnd(20)}${v || '-'}`);
  lines.push('', `${form === 'careers' ? 'Experience' : 'Details'}:`, details || '-', '', `Sent ${arizonaTime()} (Arizona time)`);

  const who = name + (form === 'bid' && company ? ` (${company})` : '');
  return { subject: `${KINDS[form]}: ${who}`, text: lines.join('\n'), replyTo: emailOk ? email : '' };
}

async function deliver(mail) {
  if (!RESEND_API_KEY || !MAIL_FROM) throw new Error('email not configured (RESEND_API_KEY / MAIL_FROM)');
  const body = { from: MAIL_FROM, to: [MAIL_TO], subject: mail.subject, text: mail.text };
  if (mail.replyTo) body.reply_to = mail.replyTo;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

function handleForm(req, res) {
  if (req.method !== 'POST') return json(res, 405, { ok: false });
  let size = 0; const chunks = [];
  req.on('data', c => {
    size += c.length;
    if (size > 20000) { json(res, 413, { ok: false }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', async () => {
    if (res.writableEnded) return;
    let input;
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { ok: false }); }
    if (!input || typeof input !== 'object') return json(res, 400, { ok: false });
    if (field(input, 'website')) return json(res, 200, { ok: true }); // spam trap, pretend success

    const mail = buildEmail(input);
    if (mail.error) return json(res, mail.error, { ok: false });
    if (tooMany(clientIp(req))) return json(res, 429, { ok: false });

    try {
      await deliver(mail);
      console.log(`form sent: ${mail.subject}`);
      json(res, 200, { ok: true });
    } catch (e) {
      console.error(`form FAILED: ${mail.subject} :: ${e.message}`);
      json(res, 502, { ok: false });
    }
  });
}

// ---------- router ----------
const server = http.createServer((req, res) => {
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });

  if (CANONICAL_HOST && host && host !== CANONICAL_HOST && !host.endsWith('.railway.app') && host !== 'localhost' && !/^[\d.]+$/.test(host)) {
    return send(res, 301, '', { Location: `https://${CANONICAL_HOST}${url.pathname}${url.search}` });
  }

  if (url.pathname === '/api/form') return handleForm(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  serveStatic(req, res, url.pathname);
});

server.listen(PORT, () => console.log(`Hayden Lane site on :${PORT}${RESEND_API_KEY ? '' : ' (email NOT configured)'}`));
