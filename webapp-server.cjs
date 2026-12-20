// TestForge Web Server (Cloud Run + Local Hub, zero external runtime deps)
// - Serves the built Vite SPA from DIST (default ./dist)
// - Enforces a timing-safe STAGING_PIN gate when STAGING_PIN env var is set
//   (mounted from GCP Secret Manager `staging-pin` on hub3 staging)
// - Exposes /healthz for Cloud Run probes and handles SIGTERM gracefully
// - Proxies backend routes to MCP_SERVER_URL (attaching Cloud Run IAM OIDC
//   ID tokens automatically when calling private *.run.app MCP services)

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || process.env.TESTFORGE_WEB_PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DIST = path.resolve(process.env.TESTFORGE_DIST_DIR || path.join(__dirname, 'dist'));
const MCP_BASE = (process.env.MCP_SERVER_URL || `http://127.0.0.1:${Number(process.env.TESTFORGE_MCP_PORT) || 9990}`).replace(/\/+$/, '');
const STAGING_PIN = (process.env.STAGING_PIN || '').trim();
const PIN_GATE_ENABLED = STAGING_PIN.length > 0;
const COOKIE_NAME = 'tf_hub3_gate';
const SESSION_TTL_SEC = 86400; // 24h
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 min
const RATE_MAX_FAILURES = 10;
const RATE_MAX_ENTRIES = 10_000;

// Derive an HMAC signing key without ever storing or exposing raw STAGING_PIN
const HMAC_KEY = PIN_GATE_ENABLED
  ? crypto.createHmac('sha256', process.env.STAGING_PIN_HMAC_KEY || 'hub3-staging-gate-v1').update(STAGING_PIN).digest()
  : null;
const EXPECTED_PIN_HASH = PIN_GATE_ENABLED
  ? crypto.createHash('sha256').update(STAGING_PIN).digest()
  : null;

const failedAttempts = new Map(); // ip -> { count, resetAt }

// Periodic eviction so distributed scanners cannot grow failedAttempts unbounded
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of failedAttempts) {
    if (now > entry.resetAt) failedAttempts.delete(ip);
  }
}, 5 * 60 * 1000).unref();

const PROXY = [
  '/clone-and-analyze', '/analyze', '/generate-and-run', '/simulate',
  '/status', '/config', '/dimension-meta.json', '/health', '/report-view', '/reports', '/test',
];
const API_MAP = { '/api/generate-and-run': '/generate-and-run', '/api/analyze': '/analyze' };
const API_STUB = ['/api/save-results', '/api/history', '/api/reports'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

function logJson(level, msg, extra = {}) {
  console.log(JSON.stringify({ severity: level, message: msg, service: 'testforge-web', ...extra }));
}

function getClientIp(req) {
  // Cloud Run / GCP LB appends the true client IP as the right-most X-Forwarded-For entry;
  // left-most entries can be spoofed by callers.
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry) return false;
  if (now > entry.resetAt) {
    failedAttempts.delete(ip);
    return false;
  }
  return entry.count >= RATE_MAX_FAILURES;
}

function recordFailure(ip) {
  const now = Date.now();
  const entry = failedAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    if (failedAttempts.size >= RATE_MAX_ENTRIES) {
      const oldestKey = failedAttempts.keys().next().value;
      if (oldestKey !== undefined) failedAttempts.delete(oldestKey);
    }
    failedAttempts.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function signGateCookie() {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const sig = crypto.createHmac('sha256', HMAC_KEY).update(String(exp)).digest('base64url');
  return `${exp}.${sig}`;
}

function verifyGateCookie(req) {
  if (!PIN_GATE_ENABLED) return true;
  const raw = req.headers.cookie;
  if (!raw) return false;
  const parts = raw.split(';');
  let val = '';
  for (const part of parts) {
    const [k, ...rest] = part.trim().split('=');
    if (k === COOKIE_NAME) {
      val = rest.join('=');
      break;
    }
  }
  if (!val || !val.includes('.')) return false;
  const [expStr, sig] = val.split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = crypto.createHmac('sha256', HMAC_KEY).update(expStr).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function pinGatePage(errorMsg = '') {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>hub3 Staging — PIN Required</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1020;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif}
  .card{width:min(360px,90vw);padding:28px;border-radius:14px;background:#111827;border:1px solid #1f2937;box-shadow:0 20px 50px rgba(0,0,0,.45)}
  h1{margin:0 0 8px;font-size:18px;font-weight:600}
  p{margin:0 0 18px;font-size:13px;color:#9ca3af}
  input{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:8px;border:1px solid #374151;background:#030712;color:#fff;font-size:16px;letter-spacing:2px}
  button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
  button:hover{background:#1d4ed8}
  .err{margin-bottom:12px;padding:8px 10px;border-radius:6px;background:#450a0a;color:#fecaca;font-size:13px}
</style></head><body>
<form class="card" method="POST" action="/__pin_gate" autocomplete="off">
  <h1>hub3 Staging Gate</h1>
  <p>Enter the staging PIN to access TestForge.</p>
  ${errorMsg ? `<div class="err">${errorMsg}</div>` : ''}
  <input type="password" name="pin" placeholder="PIN" autofocus required />
  <button type="submit">Unlock Staging</button>
</form></body></html>`;
}

function handlePinGatePost(req, res) {
  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    logJson('WARNING', 'Staging PIN rate limit triggered', { ip });
    res.writeHead(429, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '600' });
    return res.end(pinGatePage('Too many failed attempts. Please wait 10 minutes.'));
  }

  let body = '';
  req.on('data', (chunk) => {
    body += chunk.toString('utf8');
    if (body.length > 4096) req.destroy();
  });
  req.on('end', () => {
    const params = new URLSearchParams(body);
    const submitted = (params.get('pin') || '').trim();
    const submittedHash = crypto.createHash('sha256').update(submitted).digest();
    if (crypto.timingSafeEqual(submittedHash, EXPECTED_PIN_HASH)) {
      failedAttempts.delete(ip);
      const isHttps = req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
      const cookie = `${COOKIE_NAME}=${signGateCookie()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SEC}${isHttps ? '; Secure' : ''}`;
      res.writeHead(303, { 'set-cookie': cookie, location: '/' });
      return res.end();
    }
    recordFailure(ip);
    logJson('WARNING', 'Invalid staging PIN attempt', { ip });
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pinGatePage('Invalid PIN.'));
  });
}

// Cached Google Cloud Metadata OIDC ID token for private Cloud Run MCP calls
let cachedIdToken = { token: '', exp: 0 };
async function getCloudRunIdToken(audience) {
  if (!audience.startsWith('https://') || !audience.includes('.run.app')) return null;
  const now = Date.now();
  if (cachedIdToken.token && cachedIdToken.exp > now + 60_000) return cachedIdToken.token;
  return new Promise((resolve) => {
    const url = `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}`;
    const req = http.get(url, { headers: { 'Metadata-Flavor': 'Google' }, timeout: 2000 }, (r) => {
      let data = '';
      r.on('data', (c) => { data += c; });
      r.on('end', () => {
        if (r.statusCode === 200 && data) {
          cachedIdToken = { token: data.trim(), exp: Date.now() + 45 * 60 * 1000 };
          resolve(cachedIdToken.token);
        } else {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function proxy(req, res, mcpPath) {
  const target = new URL(mcpPath, MCP_BASE);
  const client = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host };
  delete headers.cookie; // Never forward staging gate cookie to backend MCP

  const idToken = await getCloudRunIdToken(target.origin);
  if (idToken) headers.authorization = `Bearer ${idToken}`;

  const opt = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: `${target.pathname}${target.search}`,
    method: req.method,
    headers,
  };
  const up = client.request(opt, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on('error', (e) => {
    logJson('ERROR', 'MCP upstream proxy error', { error: e.message, target: target.origin });
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'mcp unreachable' }));
  });
  req.pipe(up);
}

function serveStatic(res, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400);
    return res.end('bad request');
  }
  const f = path.resolve(DIST, '.' + (decoded === '/' ? '/index.html' : decoded));
  if (f !== DIST && !f.startsWith(DIST + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) {
      const idx = path.join(DIST, 'index.html');
      return fs.readFile(idx, (e, buf) => {
        if (e) {
          res.writeHead(404);
          res.end('not found');
        } else {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
          res.end(buf);
        }
      });
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const u = (req.url || '/').split('?')[0];

  // Unauthenticated health probe for Cloud Run
  if (u === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, service: 'testforge-web', pinGate: PIN_GATE_ENABLED }));
  }

  // Staging PIN Gate endpoints & enforcement
  if (PIN_GATE_ENABLED) {
    if (u === '/__pin_gate' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(pinGatePage());
    }
    if (u === '/__pin_gate' && req.method === 'POST') {
      return handlePinGatePost(req, res);
    }
    if (u === '/__pin_logout' && req.method === 'POST') {
      res.writeHead(303, { 'set-cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`, location: '/__pin_gate' });
      return res.end();
    }
    if (!verifyGateCookie(req)) {
      const acceptsHtml = (req.headers.accept || '').includes('text/html');
      if (acceptsHtml && req.method === 'GET' && !u.startsWith('/api/')) {
        res.writeHead(302, { location: '/__pin_gate', 'cache-control': 'no-store' });
        return res.end();
      }
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'staging pin required' }));
    }
  }

  if (API_STUB.some((p) => u.startsWith(p))) {
    res.writeHead(u.startsWith('/api/reports') ? 404 : 200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(u.startsWith('/api/history') ? { runs: [] } : { ok: true, local: true }));
  }
  for (const [api, mcp] of Object.entries(API_MAP)) {
    if (u === api || u.startsWith(api + '/')) return proxy(req, res, mcp + req.url.slice(api.length));
  }
  if (PROXY.some((p) => u === p || u.startsWith(p + '/'))) return proxy(req, res, req.url);
  serveStatic(res, u);
});

server.listen(PORT, HOST, () => {
  logJson('INFO', 'testforge-web listening', { host: HOST, port: PORT, dist: DIST, mcpBase: MCP_BASE, pinGate: PIN_GATE_ENABLED });
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    logJson('INFO', `received ${sig}, shutting down gracefully`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
