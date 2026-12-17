'use strict';
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { WebSocketServer } = require('ws');
const cookie = require('cookie');
const AdmZip = require('adm-zip');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const USERNAME = process.env.PANEL_USERNAME || 'KYAMZ';
const PASSWORD_HASH = process.env.PANEL_PASSWORD_HASH || 'scrypt$3fc273cf4c1896a0f6c0f45d358a61c1$92f3f6bfd89ddd0c16cb2e1add5bfa176becfdc3030c283b527258fefae949a865cb36e265034eadd461f65c3072a8a8d2273cea6246fedc825488a93d893f39';
const SESSION_SECRET = process.env.SESSION_SECRET;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '.data'));
const SERVERS_DIR = path.join(DATA_DIR, 'servers');
const execFileAsync = promisify(execFile);
async function verifyPassword(password, encoded) {
  try {
    const parts = String(encoded).split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex'), expected = Buffer.from(parts[2], 'hex');
    const actual = await new Promise((resolve, reject) => crypto.scrypt(password, salt, expected.length, (err, key) => err ? reject(err) : resolve(key)));
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error('Set SESSION_SECRET (32+ chars) in Railway Variables.');
  process.exit(1);
}
fs.mkdirSync(SERVERS_DIR, { recursive: true });
const WORKER_MARKER = '[[KYAMZ_WORKER:HUTAOBOT]]';
const WORKER_PORT = 18787;
const WORKER_TOKEN_FILE = path.join(DATA_DIR, '.hutao-worker-token');
let WORKER_TOKEN;
try {
  WORKER_TOKEN = fs.readFileSync(WORKER_TOKEN_FILE, 'utf8').trim();
  if (WORKER_TOKEN.length < 32) throw new Error('invalid worker token');
} catch {
  WORKER_TOKEN = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(WORKER_TOKEN_FILE, WORKER_TOKEN, { mode: 0o600 });
}

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
const sessionMiddleware = session({
  name: 'kyamz.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: 12 * 60 * 60 * 1000 }
});
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false }));

const running = new Map();
const sockets = new Map();
const MAX_UPLOAD = 10 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD, files: 1 } });

function auth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  return res.status(401).json({ error: 'Sesi tidak valid. Silakan login kembali.' });
}
function safeId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(id);
}
function serverDir(id) { if (!safeId(id)) throw new Error('ID server tidak valid'); return path.join(SERVERS_DIR, id); }
function metaPath(id) { return path.join(serverDir(id), 'panel.json'); }
function readMeta(id) { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); }
function writeMeta(meta) { fs.writeFileSync(metaPath(meta.id), JSON.stringify(meta, null, 2)); }
function isHutaoWorker(meta) { return String(meta?.note || '').includes(WORKER_MARKER); }
function installHutaoWorker(id) {
  const meta = readMeta(id);
  if (!isHutaoWorker(meta)) throw new Error('Server ini bukan Worker HutaoBot.');
  if (running.get(id)?.child && running.get(id).child.exitCode === null) throw new Error('Stop Worker sebelum memasang atau memperbarui runtime.');
  const templateDir = path.join(__dirname, 'templates', 'hutaobot-worker');
  fs.writeFileSync(path.join(serverDir(id), 'worker.js'), fs.readFileSync(path.join(templateDir, 'worker.js'), 'utf8'));
  fs.writeFileSync(path.join(serverDir(id), 'package.json'), fs.readFileSync(path.join(templateDir, 'package.json'), 'utf8'));
  meta.runtime = 'node';
  meta.startup = 'if [ ! -d node_modules/ffmpeg-static ]; then npm install --omit=dev; fi; npm start';
  writeMeta(meta);
  return meta;
}
function resolveFile(id, rel = '') {
  const root = serverDir(id);
  const normalized = String(rel).replace(/\\/g, '/');
  if (normalized.includes('\0') || normalized.split('/').some(p => p === '..')) throw new Error('Path tidak diizinkan');
  const target = path.resolve(root, normalized);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('Path tidak diizinkan');
  return target;
}
function listServers() {
  return fs.readdirSync(SERVERS_DIR, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => {
    try {
      const m = readMeta(x.name);
      // Folder name is the canonical server ID. Older or manually restored
      // panel.json files can contain a stale ID, which makes detail routes 404.
      if (m.id !== x.name) {
        m.id = x.name;
        writeMeta(m);
      }
      const proc = running.get(x.name);
      return { ...m, id: x.name, status: proc && proc.child && proc.child.exitCode === null ? 'running' : 'stopped', pid: proc?.child?.pid || null };
    } catch { return null; }
  }).filter(Boolean);
}
function sendLog(id, text) {
  const set = sockets.get(id); if (!set) return;
  const msg = JSON.stringify({ type: 'log', text: String(text).slice(0, 5000) });
  for (const ws of set) if (ws.readyState === 1) ws.send(msg);
}
function getStats(id) {
  const proc = running.get(id);
  let memoryMB = 0;
  if (proc?.child?.pid) {
    try {
      const stat = fs.readFileSync(`/proc/${proc.child.pid}/status`, 'utf8');
      const m = stat.match(/VmRSS:\s+(\d+)\s+kB/); if (m) memoryMB = Math.round(Number(m[1]) / 1024 * 10) / 10;
    } catch {}
  }
  return { memoryMB, uptime: proc?.startedAt ? Math.floor((Date.now() - proc.startedAt) / 1000) : 0 };
}
function signalProcessGroup(proc, signal) {
  const pid = proc?.child?.pid;
  if (!pid) return false;
  try {
    // Child dijalankan detached sehingga PID-nya menjadi process-group ID.
    // Kirim sinyal ke seluruh group: shell, npm, dan node bot sekaligus.
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') {
      try { proc.child.kill(signal); return true; } catch {}
    }
    return false;
  }
}
function stopServer(id, force = false) {
  const p = running.get(id); if (!p || !p.child) return false;
  p.autoStopping = true;
  p.stopping = true;
  signalProcessGroup(p, force ? 'SIGKILL' : 'SIGTERM');
  if (!force) {
    clearTimeout(p.forceKillTimer);
    p.forceKillTimer = setTimeout(() => {
      if (p.child && p.child.exitCode === null) {
        sendLog(id, '[panel] Proses belum berhenti; mengirim SIGKILL ke seluruh process group.\n');
        signalProcessGroup(p, 'SIGKILL');
      }
    }, 5000);
    p.forceKillTimer.unref();
  }
  return true;
}
function startServer(id) {
  const meta = readMeta(id);
  const existing = running.get(id);
  if (existing?.child && existing.child.exitCode === null) throw new Error('Server sedang berjalan');
  const cwd = serverDir(id);
  const cmd = String(meta.startup || '').trim();
  if (!cmd) throw new Error('Perintah startup belum diatur');
  const proc = { child: null, startedAt: Date.now(), autoStopping: false, stopping: false, restartCount: 0, forceKillTimer: null };
  // This command is intentionally owner-configurable: only the authenticated personal panel can call it.
  const child = spawn('/bin/sh', ['-lc', cmd], {
    cwd, shell: false, env: {
      ...process.env,
      PORT: String(isHutaoWorker(meta) ? WORKER_PORT : (meta.port || process.env.PORT || 3000)),
      PANEL_SERVER_ID: id,
      HUTAOBOT_WORKER_TOKEN: WORKER_TOKEN,
      HUTAOBOT_WORKER_URL: isHutaoWorker(meta) ? '' : `http://127.0.0.1:${WORKER_PORT}`,
      HUTAOBOT_WORKER_PORT: String(WORKER_PORT),
      HUTAOBOT_WORKER_HOST: '127.0.0.1'
    },
    stdio: ['pipe', 'pipe', 'pipe'], detached: true
  });
  proc.child = child; running.set(id, proc);
  sendLog(id, `[panel] Menjalankan: ${cmd}\n`);
  child.stdout.on('data', b => sendLog(id, b.toString()));
  child.stderr.on('data', b => sendLog(id, b.toString()));
  child.on('error', e => sendLog(id, `[error] ${e.message}\n`));
  child.on('exit', (code, signal) => {
    clearTimeout(proc.forceKillTimer);
    sendLog(id, `\n[panel] Proses berhenti (code=${code}, signal=${signal || '-'})\n`);
    const latest = running.get(id);
    if (latest === proc) {
      running.delete(id);
      let current; try { current = readMeta(id); } catch { return; }
      if (current.autoRestart && !proc.autoStopping) {
        setTimeout(() => { try { sendLog(id, '[panel] Auto-restart...\n'); startServer(id); } catch (e) { sendLog(id, `[panel] Restart gagal: ${e.message}\n`); } }, 2500).unref();
      }
    }
  });
  return child.pid;
}

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const validPassword = await verifyPassword(String(password || ''), PASSWORD_HASH);
  if (typeof username !== 'string' || typeof password !== 'string' || username !== USERNAME || !validPassword) {
    return res.status(401).json({ error: 'Username atau password salah.' });
  }
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: 'Gagal membuat sesi.' });
    req.session.authenticated = true;
    req.session.save(() => res.json({ ok: true, username: USERNAME }));
  });
});
app.post('/api/logout', auth, (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', (req, res) => res.json({ authenticated: !!req.session?.authenticated, username: USERNAME }));


const hutaobotWebUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 2, fields: 20 } });
const usedHutaoUploadTickets = new Map();
function hutaobotWebCors(req, res, next) {
  const origin = String(req.headers.origin || '');
  const allowed = String(process.env.HUTAOBOT_WEB_ORIGIN || '').split(',').map(x => x.trim()).filter(Boolean);
  if (origin && !allowed.includes(origin)) return res.status(403).json({ error: 'Origin web HutaoBot tidak diizinkan. Atur HUTAOBOT_WEB_ORIGIN di Railway.' });
  if (origin) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
}
function hutaobotWebAuth(req, res, next) {
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (req.method === 'POST') {
    const parts = supplied.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return res.status(401).json({ error: 'Tiket upload HutaoBot tidak valid.' });
    let payload, actual;
    try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); actual = Buffer.from(parts[1], 'base64url'); }
    catch { return res.status(401).json({ error: 'Tiket upload HutaoBot rusak.' }); }
    const expected = crypto.createHmac('sha256', WORKER_TOKEN).update(parts[0]).digest();
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected) ||
        payload.scope !== 'job:create' || !Number.isFinite(payload.exp) || payload.exp < Math.floor(Date.now() / 1000) ||
        typeof payload.nonce !== 'string' || usedHutaoUploadTickets.has(payload.nonce)) {
      return res.status(401).json({ error: 'Tiket upload kedaluwarsa atau sudah digunakan.' });
    }
    usedHutaoUploadTickets.set(payload.nonce, payload.exp);
    for (const [nonce, exp] of usedHutaoUploadTickets) if (exp < Math.floor(Date.now() / 1000)) usedHutaoUploadTickets.delete(nonce);
    return next();
  }
  const expected = Buffer.from(WORKER_TOKEN), actual = Buffer.from(supplied);
  if (!supplied || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return res.status(401).json({ error: 'Token HutaoBot tidak valid.' });
  }
  next();
}
// Browser uploads go straight to this gateway so large media never passes
// through a Vercel Function request body. The Worker stays private on loopback.
app.options('/api/hutaobot/api/jobs', hutaobotWebCors);
app.post('/api/hutaobot/api/jobs', hutaobotWebCors, hutaobotWebAuth, hutaobotWebUpload.fields([{ name: 'audio', maxCount: 1 }, { name: 'visual', maxCount: 1 }]), async (req, res) => {
  try {
    const audio = req.files?.audio?.[0], visual = req.files?.visual?.[0];
    if (!audio || !visual) return res.status(400).json({ error: 'File audio dan visual wajib diunggah.' });
    const form = new FormData();
    form.append('audio', new Blob([audio.buffer], { type: audio.mimetype || 'application/octet-stream' }), audio.originalname);
    form.append('visual', new Blob([visual.buffer], { type: visual.mimetype || 'application/octet-stream' }), visual.originalname);
    for (const key of ['style', 'packname', 'author', 'duration', 'fps', 'quality', 'volume', 'fade', 'static']) {
      if (typeof req.body?.[key] === 'string') form.append(key, req.body[key]);
    }
    const upstream = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/jobs`, {
      method: 'POST', headers: { authorization: `Bearer ${WORKER_TOKEN}` }, body: form,
      cache: 'no-store', signal: AbortSignal.timeout(120000)
    });
    const payload = await upstream.json().catch(() => ({}));
    return res.status(upstream.status).json(payload);
  } catch (error) {
    return res.status(502).json({ error: error.message || 'Worker HutaoBot tidak dapat dijangkau.' });
  }
});
app.get('/api/hutaobot/api/jobs/:id', hutaobotWebAuth, async (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(String(req.params.id || ''))) return res.status(400).json({ error: 'ID pekerjaan tidak valid.' });
  try {
    const upstream = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/jobs/${encodeURIComponent(req.params.id)}`, {
      headers: { authorization: `Bearer ${WORKER_TOKEN}` }, cache: 'no-store', signal: AbortSignal.timeout(15000)
    });
    const payload = await upstream.json().catch(() => ({}));
    return res.status(upstream.status).json(payload);
  } catch {
    return res.status(502).json({ error: 'Worker HutaoBot tidak dapat dijangkau.' });
  }
});

app.use('/api', auth);

app.get('/api/hutaobot/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, workerUrl: `${req.protocol}://${req.get('host')}/api/hutaobot`, token: WORKER_TOKEN });
});


function readContainerMemoryMB() {
  // Prefer the container's cgroup memory limits/usage (Railway), not the
  // underlying host's RAM. Fall back to Node's host memory values.
  try {
    const limitRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    const usedRaw = fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim();
    if (limitRaw !== 'max') {
      const limit = Number(limitRaw), used = Number(usedRaw);
      if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
        const totalMemoryMB = Math.max(1, Math.round(limit / 1024 / 1024));
        const usedMemoryMB = Math.max(0, Math.round(used / 1024 / 1024));
        return { totalMemoryMB, freeMemoryMB: Math.max(0, totalMemoryMB - usedMemoryMB) };
      }
    }
  } catch {}
  try {
    const limitRaw = fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim();
    const usedRaw = fs.readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8').trim();
    const limit = Number(limitRaw), used = Number(usedRaw);
    if (Number.isFinite(limit) && limit > 0 && limit < 1e15 && Number.isFinite(used)) {
      const totalMemoryMB = Math.max(1, Math.round(limit / 1024 / 1024));
      const usedMemoryMB = Math.max(0, Math.round(used / 1024 / 1024));
      return { totalMemoryMB, freeMemoryMB: Math.max(0, totalMemoryMB - usedMemoryMB) };
    }
  } catch {}
  return { totalMemoryMB: Math.round(os.totalmem()/1024/1024), freeMemoryMB: Math.round(os.freemem()/1024/1024) };
}
app.get('/api/overview', (req, res) => {
  const servers = listServers();
  const memory = readContainerMemoryMB();
  res.json({ servers, host: { hostname: os.hostname(), cpuCount: os.cpus().length, load: os.loadavg()[0], ...memory, node: process.version, python: 'Python 3 (available if installed)' } });
});
app.post('/api/servers', (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 60);
    const runtime = req.body.runtime === 'python' ? 'python' : 'node';
    const note = String(req.body.note || '').slice(0, 180);
    const isWorker = note.includes(WORKER_MARKER);
    if (!name) return res.status(400).json({ error: 'Nama server wajib diisi.' });
    if (isWorker && listServers().some(isHutaoWorker)) return res.status(409).json({ error: 'Worker HutaoBot sudah ada. Gunakan Worker yang sudah tersedia.' });
    const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const dir = serverDir(id); fs.mkdirSync(dir, { recursive: true });
    const meta = { id, name, runtime: isWorker ? 'node' : runtime, startup: isWorker ? 'npm start' : String(req.body.startup || (runtime === 'python' ? 'python3 main.py' : 'node index.js')).slice(0, 300), note, memoryMB: Number(req.body.memoryMB || 512), cpuPercent: Number(req.body.cpuPercent || 10), port: 0, autoRestart: !!req.body.autoRestart, createdAt: new Date().toISOString() };
    writeMeta(meta);
    if (isWorker) installHutaoWorker(id);
    else fs.writeFileSync(path.join(dir, runtime === 'python' ? 'main.py' : 'index.js'), runtime === 'python' ? 'print("Bot berjalan")\\n' : 'console.log("Bot berjalan");\\n');
    res.json({ ok: true, server: readMeta(id) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/servers/:id/install-worker', async (req, res) => {
  try {
    const proc = running.get(req.params.id);
    if (proc?.child && proc.child.exitCode === null) {
      stopServer(req.params.id);
      await Promise.race([
        new Promise(resolve => proc.child.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 6500))
      ]);
      if (proc.child.exitCode === null) return res.status(504).json({ error: 'Worker belum berhenti. Tekan Stop, tunggu sampai Stopped, lalu coba lagi.' });
    }
    const meta = installHutaoWorker(req.params.id);
    res.json({ ok: true, server: meta, message: 'Runtime HutaoBot terpasang. Start Worker untuk mengaktifkannya.' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/servers/:id', (req, res) => {
  try { const m = readMeta(req.params.id); res.json({ ...m, status: running.has(m.id) ? 'running' : 'stopped', stats: getStats(m.id) }); }
  catch (e) { res.status(404).json({ error: 'Server tidak ditemukan.' }); }
});
app.patch('/api/servers/:id', (req, res) => {
  try {
    const m = readMeta(req.params.id);
    if (running.has(m.id)) return res.status(409).json({ error: 'Stop server sebelum mengubah pengaturan.' });
    if (req.body.name !== undefined) m.name = String(req.body.name).trim().slice(0, 60) || m.name;
    if (req.body.startup !== undefined) m.startup = String(req.body.startup).slice(0, 300);
    if (req.body.note !== undefined) m.note = String(req.body.note).slice(0, 180);
    if (req.body.memoryMB !== undefined) m.memoryMB = Math.max(128, Math.min(4096, Number(req.body.memoryMB) || 512));
    if (req.body.cpuPercent !== undefined) m.cpuPercent = Math.max(5, Math.min(100, Number(req.body.cpuPercent) || 10));
    if (req.body.autoRestart !== undefined) m.autoRestart = !!req.body.autoRestart;
    writeMeta(m); res.json({ ok: true, server: m });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/servers/:id/start', (req, res) => { try { res.json({ ok: true, pid: startServer(req.params.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/servers/:id/stop', (req, res) => res.json({ ok: stopServer(req.params.id) }));
app.post('/api/servers/:id/kill', (req, res) => res.json({ ok: stopServer(req.params.id, true) }));
app.post('/api/servers/:id/restart', async (req, res) => {
  const id = req.params.id;
  const proc = running.get(id);
  if (proc?.child && proc.child.exitCode === null) {
    stopServer(id);
    await Promise.race([
      new Promise(resolve => proc.child.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 6500))
    ]);
    if (proc.child.exitCode === null) {
      return res.status(504).json({ error: 'Proses lama belum berhenti. Gunakan Kill lalu coba Start kembali.' });
    }
  }
  try { const pid = startServer(id); res.json({ ok: true, pid }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/servers/:id', (req, res) => {
  try { const id = req.params.id; stopServer(id, true); fs.rmSync(serverDir(id), { recursive: true, force: true }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/servers/:id/files', (req, res) => {
  try {
    const dir = resolveFile(req.params.id, req.query.path || '');
    const entries = fs.readdirSync(dir, { withFileTypes: true }).map(d => {
      const full = path.join(dir, d.name); let size = 0; try { size = d.isFile() ? fs.statSync(full).size : 0; } catch {}
      return { name: d.name, type: d.isDirectory() ? 'directory' : 'file', size };
    }).filter(x => x.name !== 'panel.json').sort((a,b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1);
    res.json({ path: String(req.query.path || ''), entries });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/servers/:id/file', (req, res) => {
  try {
    const file = resolveFile(req.params.id, req.query.path || '');
    if (!fs.statSync(file).isFile()) return res.status(400).json({ error: 'Bukan file.' });
    if (fs.statSync(file).size > 2 * 1024 * 1024) return res.status(413).json({ error: 'File terlalu besar untuk editor (maks 2 MB).' });
    res.json({ content: fs.readFileSync(file, 'utf8') });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.put('/api/servers/:id/file', (req, res) => {
  try { const file = resolveFile(req.params.id, req.body.path || ''); if (!req.body.path || path.basename(file) === 'panel.json') return res.status(400).json({ error: 'Path file tidak valid.' }); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, String(req.body.content ?? ''), 'utf8'); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/servers/:id/upload', upload.single('file'), (req, res) => {
  try { if (!req.file) return res.status(400).json({ error: 'Pilih file.' }); const dir = resolveFile(req.params.id, req.body.path || ''); const name = path.basename(req.file.originalname); if (name === 'panel.json') return res.status(400).json({ error: 'Nama file tidak diizinkan.' }); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), req.file.buffer); res.json({ ok: true, name }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// Extract ZIP archives safely inside the selected server directory.
app.post('/api/servers/:id/extract', (req, res) => {
  try {
    const archivePath = resolveFile(req.params.id, req.body.path || '');
    const stat = fs.statSync(archivePath);
    if (!stat.isFile() || path.extname(archivePath).toLowerCase() !== '.zip') {
      return res.status(400).json({ error: 'Pilih file ZIP yang valid.' });
    }
    if (stat.size > 10 * 1024 * 1024) {
      return res.status(413).json({ error: 'File ZIP melebihi batas 10 MB.' });
    }
    const parent = path.dirname(archivePath);
    const requested = String(req.body.destination || path.basename(archivePath, '.zip')).trim();
    if (!requested || requested.includes('/') || requested.includes('\\') || requested === '.' || requested === '..') {
      return res.status(400).json({ error: 'Nama folder tujuan tidak valid.' });
    }
    const destination = resolveFile(req.params.id, path.relative(serverDir(req.params.id), path.join(parent, requested)));
    if (fs.existsSync(destination)) return res.status(409).json({ error: 'Folder tujuan sudah ada. Ganti nama folder tujuan.' });

    const zip = new AdmZip(archivePath);
    const entries = zip.getEntries();
    if (!entries.length || entries.length > 3000) return res.status(400).json({ error: 'Jumlah isi ZIP tidak valid (maksimal 3000 item).' });
    let expandedBytes = 0;
    const root = path.resolve(destination);
    for (const entry of entries) {
      const entryName = String(entry.entryName || '').replace(/\\/g, '/');
      if (!entryName || entryName.startsWith('/') || /^[a-zA-Z]:/.test(entryName) ||
          entryName.split('/').some(part => part === '..' || part === '')) {
        // Empty segments are tolerated only for a trailing directory slash.
        if (!(entryName.endsWith('/') && entryName.split('/').slice(0, -1).every(part => part && part !== '..'))) {
          return res.status(400).json({ error: 'ZIP berisi path yang tidak aman.' });
        }
      }
      const target = path.resolve(root, entryName);
      if (target !== root && !target.startsWith(root + path.sep)) return res.status(400).json({ error: 'ZIP berisi path di luar folder tujuan.' });
      expandedBytes += Number(entry.header?.size || 0);
      if (expandedBytes > 200 * 1024 * 1024) return res.status(413).json({ error: 'Ukuran hasil ekstrak melebihi batas 200 MB.' });
    }
    fs.mkdirSync(destination, { recursive: false });
    try {
      for (const entry of entries) {
        const entryName = String(entry.entryName || '').replace(/\\/g, '/');
        const target = path.resolve(root, entryName);
        if (entry.isDirectory) fs.mkdirSync(target, { recursive: true });
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, entry.getData());
        }
      }
    } catch (err) {
      fs.rmSync(destination, { recursive: true, force: true });
      throw err;
    }
    res.json({ ok: true, destination: path.relative(serverDir(req.params.id), destination).replace(/\\/g, '/') });
  } catch (e) { res.status(400).json({ error: e.message || 'Gagal mengekstrak ZIP.' }); }
});

// Move multiple selected files/folders. Destination "../" is a shortcut to this server's root.
app.post('/api/servers/:id/move', (req, res) => {
  try {
    const id = req.params.id;
    const root = serverDir(id);
    const items = Array.isArray(req.body.paths) ? req.body.paths : [];
    const destinationInput = String(req.body.destination || '').trim();
    if (!items.length || items.length > 500) return res.status(400).json({ error: 'Pilih 1 sampai 500 item.' });
    if (!destinationInput) return res.status(400).json({ error: 'Masukkan folder tujuan.' });
    const destination = destinationInput === '../' || destinationInput === '..' ? root : resolveFile(id, destinationInput.replace(/^\.\//, ''));
    if (!fs.existsSync(destination) || !fs.statSync(destination).isDirectory()) return res.status(400).json({ error: 'Folder tujuan tidak ditemukan.' });

    const sources = [...new Set(items.map(v => String(v)))].map(rel => {
      const source = resolveFile(id, rel);
      if (source === root || path.basename(source) === 'panel.json' || !fs.existsSync(source)) throw new Error(`Item tidak valid: ${rel}`);
      const st = fs.lstatSync(source);
      if (st.isSymbolicLink()) throw new Error('Symbolic link tidak dapat dipindahkan.');
      if (st.isDirectory() && (destination === source || destination.startsWith(source + path.sep))) throw new Error('Folder tidak bisa dipindahkan ke dalam dirinya sendiri.');
      const target = path.join(destination, path.basename(source));
      if (fs.existsSync(target)) throw new Error(`Tujuan sudah memiliki item bernama ${path.basename(source)}.`);
      return { source, target };
    });
    for (const item of sources) fs.renameSync(item.source, item.target);
    res.json({ ok: true, moved: sources.length, destination: path.relative(root, destination).replace(/\\/g, '/') || '/' });
  } catch (e) { res.status(400).json({ error: e.message || 'Gagal memindahkan item.' }); }
});

app.post('/api/servers/:id/mkdir', (req, res) => {
  try { const name = String(req.body.name || '').trim(); if (!name || name.includes('/') || name.includes('\\')) return res.status(400).json({ error: 'Nama folder tidak valid.' }); fs.mkdirSync(resolveFile(req.params.id, path.join(req.body.path || '', name)), { recursive: false }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/servers/:id/touch', (req, res) => {
  try { const name = String(req.body.name || '').trim(); if (!name || name.includes('/') || name.includes('\\') || name === 'panel.json') return res.status(400).json({ error: 'Nama file tidak valid.' }); fs.writeFileSync(resolveFile(req.params.id, path.join(req.body.path || '', name)), ''); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/servers/:id/file', (req, res) => {
  try { const file = resolveFile(req.params.id, req.body.path || ''); if (!req.body.path || path.basename(file) === 'panel.json') return res.status(400).json({ error: 'Path tidak valid.' }); fs.rmSync(file, { recursive: true, force: false }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/servers/:id/files/bulk-delete', (req, res) => {
  try {
    const paths = Array.isArray(req.body.paths) ? req.body.paths : [];
    if (!paths.length) return res.status(400).json({ error: 'Pilih minimal satu file atau folder.' });
    if (paths.length > 1000) return res.status(413).json({ error: 'Maksimal 1.000 item sekali hapus.' });
    const root = serverDir(req.params.id);
    const targets = [...new Set(paths.map(value => String(value || ''))) ].map(rel => {
      if (!rel || path.basename(rel.replace(/\\/g, '/')) === 'panel.json') throw new Error('Path kosong atau file sistem tidak boleh dihapus.');
      const target = resolveFile(req.params.id, rel);
      if (target === root) throw new Error('Root server tidak boleh dihapus.');
      if (!fs.existsSync(target)) throw new Error(`Item tidak ditemukan: ${rel}`);
      return { rel, target };
    });
    // Cegah pengiriman path induk dan anak sekaligus agar hitungan hasil tetap jelas.
    for (let i = 0; i < targets.length; i++) for (let j = i + 1; j < targets.length; j++) {
      if (targets[i].target.startsWith(targets[j].target + path.sep) || targets[j].target.startsWith(targets[i].target + path.sep)) {
        throw new Error('Jangan pilih folder dan isi folder tersebut secara bersamaan.');
      }
    }
    for (const item of targets) fs.rmSync(item.target, { recursive: true, force: false });
    res.json({ ok: true, deleted: targets.length });
  } catch (e) { res.status(400).json({ error: e.message || 'Gagal menghapus item.' }); }
});

app.post('/api/servers/:id/command', (req, res) => {
  const p = running.get(req.params.id); const command = String(req.body.command || '').slice(0, 2000);
  if (!p?.child || p.child.exitCode !== null) return res.status(409).json({ error: 'Server sedang offline.' });
  try { p.child.stdin.write(command + '\n'); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/servers/:id/stats', (req, res) => { try { res.json(getStats(req.params.id)); } catch { res.status(404).json({ error: 'Tidak ditemukan.' }); } });

const server = app.listen(PORT, '0.0.0.0', () => console.log(`KYAMZ Panel listening on ${PORT}`));
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const match = pathname.match(/^\/ws\/servers\/([a-zA-Z0-9_-]{1,48})$/);
  if (!match) return socket.destroy();
  const cookies = cookie.parse(request.headers.cookie || '');
  const sid = cookies['kyamz.sid'];
  if (!sid) return socket.destroy();
  sessionMiddleware(request, { headersSent: false, statusCode: 200, getHeader: () => undefined, setHeader: () => {}, end: () => {}, writeHead: () => {} }, () => {
    // express-session attaches the loaded session; cookie parser/session middleware validates it.
    if (!request.session?.authenticated) return socket.destroy();
    wss.handleUpgrade(request, socket, head, ws => {
      const id = match[1]; let set = sockets.get(id); if (!set) sockets.set(id, set = new Set()); set.add(ws);
      ws.send(JSON.stringify({ type: 'log', text: `[panel] Console tersambung.\n` }));
      ws.on('close', () => { set.delete(ws); if (!set.size) sockets.delete(id); });
    });
  });
});
