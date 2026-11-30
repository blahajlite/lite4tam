#!/usr/bin/env node
/*
 * Imposter game server
 * ---------------------
 * Two ways to run the same program (no dependencies):
 *
 *  1) LAN (one game, same Wi-Fi). Run it on ONE device; friends open the join link it prints.
 *       node server.js                        (default port 8080)
 *       node server.js --port 9000 --key MYKEY
 *
 *  2) ONLINE (many games at once, for a hosted website). Players make a room, share the room
 *     code or link, and anyone on the internet can join. Put this on a host that runs Node.
 *       node server.js --online               (or set ONLINE=1; the host sets PORT)
 *
 * The program serves the game page and passes messages between phones. The host's own device
 * runs the game itself.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');

const STATIC_FILES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/manifest.json': 'manifest.json',
  '/sw.js': 'sw.js',
  '/vendor/tailwind.js': 'vendor/tailwind.js',
  '/icons/icon-180.png': 'icons/icon-180.png',
  '/icons/icon-192.png': 'icons/icon-192.png',
  '/icons/icon-512.png': 'icons/icon-512.png'
};
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png' };

function makeKey() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let k = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) k += alphabet[bytes[i] % alphabet.length];
  return k;
}

function lanAddresses(port) {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach(name => {
    (nets[name] || []).forEach(n => {
      if (n.family === 'IPv4' && !n.internal) out.push(`http://${n.address}:${port}`);
    });
  });
  return out;
}

function isLoopback(req) {
  const a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 20 ? s.slice(0, 20).trim() : s;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- styling file (Tailwind): download once, then serve it to every phone ----------
// The game's look comes from Tailwind. We keep a copy next to the page so it works with NO internet.
const TAILWIND_URL = 'https://cdn.tailwindcss.com';

function download(url, redirects = 5, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'imposter-lan' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).href, redirects - 1, timeoutMs));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

async function fetchTailwind(dir, opts = {}) {
  const url = opts.url || process.env.TAILWIND_URL || TAILWIND_URL;
  const out = path.join(dir, 'vendor', 'tailwind.js');
  try { if (fs.existsSync(out) && fs.statSync(out).size > 50000) return { ok: true, cached: true, file: out }; } catch (e) { /* fall through */ }
  try {
    const buf = await download(url, 5, opts.timeoutMs || 12000);
    if (buf.length < 50000 || !/tailwind/i.test(buf.toString('utf8', 0, Math.min(buf.length, 400000)))) {
      return { ok: false, reason: 'the download was not the expected file' };
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = out + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, out);
    return { ok: true, bytes: buf.length, file: out };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// One game (lobby + players). LAN mode has exactly one; online mode has one per room code.
function createRoom(opts = {}) {
  const hostKey = opts.hostKey || makeKey();
  const allowLocal = opts.allowLocal !== false;   // host-without-key from the server machine: LAN only
  const MAX_PLAYERS = opts.maxPlayers || 16;
  const HEARTBEAT_MS = opts.heartbeatMs || 15000;
  const TAKEOVER_MS = opts.takeoverMs === undefined ? 20000 : opts.takeoverMs;   // how long a player must be gone before their name can be taken

  const state = { phase: 'lobby', locked: false, pub: null, clients: new Map(), nextId: 1, hostId: null, port: 0, lastActive: Date.now(), everConnected: false };
  const touch = () => { state.lastActive = Date.now(); };

  // ---------- helpers ----------
  function lobbyPayload() {
    const players = [];
    state.clients.forEach(c => {
      if (c.playing) players.push({ id: c.id, name: c.name, online: c.online, ready: c.ready, isHost: c.isHost });
    });
    const host = state.hostId ? state.clients.get(state.hostId) : null;
    return { players, phase: state.phase, locked: state.locked, hostOnline: !!(host && host.online), hostId: state.hostId };
  }

  function sse(client, event, data) {
    if (!client || !client.res) return;
    try { client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* closed */ }
  }

  function broadcast(event, data) { state.clients.forEach(c => sse(c, event, data)); }
  function broadcastLobby() { broadcast('lobby', lobbyPayload()); }

  function authClient(body) {
    const c = state.clients.get(Number(body.id));
    return (c && typeof body.token === 'string' && safeEqual(c.token, body.token)) ? c : null;
  }

  function publicYou(c) { return { id: c.id, name: c.name, isHost: c.isHost, playing: c.playing }; }

  // ---------- routes ----------
  function handleInfo(req, res, extra) {
    sendJson(res, 200, Object.assign({
      app: 'imposter-lan', protocol: 1, phase: state.phase, locked: state.locked,
      players: lobbyPayload().players.length, hostClaimed: !!state.hostId
    }, extra || {}));
  }

  function handleJoin(req, res) {
    touch();
    readJson(req, res, body => {
      // 1) coming back with an id + token: reconnect
      const existing = authClient(body);
      if (existing) { return sendJson(res, 200, publicYou(existing)); }

      // the host key, or simply being on the server machine itself (loopback) with local:true
      const wantsHost = (typeof body.hostKey === 'string' && safeEqual(body.hostKey, hostKey)) || (allowLocal && body.local === true && isLoopback(req));
      const playing = body.playing !== false;
      let name = cleanName(body.name);
      if (!name && wantsHost && !playing) name = 'Host';
      if (!name) return sendJson(res, 400, { error: 'Type a name first.' });

      if (!wantsHost) {
        if (state.phase !== 'lobby' || state.locked) return sendJson(res, 403, { error: 'This game already started. Ask the host to open a new lobby.' });
      }
      if (playing) {
        let count = 0; state.clients.forEach(c => { if (c.playing) count++; });
        if (count >= MAX_PLAYERS) return sendJson(res, 403, { error: 'The lobby is full.' });
      }

      // name conflict (a left-behind offline entry in the lobby can be taken over)
      let clash = null;
      state.clients.forEach(c => { if (c.name.toLowerCase() === name.toLowerCase()) clash = c; });
      if (clash) {
        if (state.phase === 'lobby' && !clash.online && !clash.isHost && Date.now() - clash.lastSeen > TAKEOVER_MS) { state.clients.delete(clash.id); }
        else return sendJson(res, 409, { error: 'That name is taken. Try another.' });
      }

      if (wantsHost && state.hostId) {
        const old = state.clients.get(state.hostId);
        if (old) { if (old.playing) old.isHost = false; else { sse(old, 'kicked', { reason: 'host-replaced' }); state.clients.delete(old.id); } }
      }

      const c = { id: state.nextId++, token: crypto.randomBytes(12).toString('hex'), name, isHost: wantsHost, playing, online: false, ready: false, res: null, priv: null, lastSeen: Date.now() };
      state.clients.set(c.id, c);
      if (wantsHost) state.hostId = c.id;
      sendJson(res, 200, Object.assign(publicYou(c), { token: c.token }));
      broadcastLobby();
    });
  }

  function handleEvents(req, res, url) {
    const c = authClient({ id: url.searchParams.get('id'), token: url.searchParams.get('token') });
    if (!c) return sendJson(res, 401, { error: 'Unknown player. Join again.' });

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    if (c.res && c.res !== res) { try { c.res.end(); } catch (e) { /* ignore */ } }
    c.res = res; c.online = true; c.lastSeen = Date.now(); state.everConnected = true; touch();
    sse(c, 'hello', { you: publicYou(c), lobby: lobbyPayload(), pub: state.pub, priv: c.priv });
    broadcastLobby();

    const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* closed */ } }, HEARTBEAT_MS);
    req.on('close', () => {
      clearInterval(beat);
      if (c.res === res) { c.res = null; c.online = false; c.lastSeen = Date.now(); touch(); broadcastLobby(); }
    });
  }

  function handleHost(req, res) {
    touch();
    readJson(req, res, body => {
      const c = authClient(body);
      if (!c) return sendJson(res, 401, { error: 'Unknown player.' });
      if (!c.isHost) return sendJson(res, 403, { error: 'Only the host can do that.' });

      if (body.op === 'pub') {
        state.pub = body.data === undefined ? null : body.data;
        broadcast('pub', state.pub);
      } else if (body.op === 'priv') {
        const map = body.map && typeof body.map === 'object' ? body.map : {};
        Object.keys(map).forEach(id => {
          const t = state.clients.get(Number(id));
          if (t) { t.priv = map[id]; sse(t, 'priv', map[id]); }
        });
      } else if (body.op === 'phase') {
        if (body.phase === 'lobby' || body.phase === 'playing') state.phase = body.phase;
        if (typeof body.locked === 'boolean') state.locked = body.locked;
        broadcastLobby();
      } else if (body.op === 'self') {
        // the host changes their own name and/or whether they are playing
        if (typeof body.name === 'string') {
          const nm = cleanName(body.name);
          if (!nm) return sendJson(res, 400, { error: 'Type a name first.' });
          let clash = false; state.clients.forEach(x => { if (x.id !== c.id && x.name.toLowerCase() === nm.toLowerCase()) clash = true; });
          if (clash) return sendJson(res, 409, { error: 'That name is taken. Try another.' });
          c.name = nm;
        }
        if (typeof body.playing === 'boolean') {
          if (body.playing && !c.playing) {
            let count = 0; state.clients.forEach(x => { if (x.playing) count++; });
            if (count >= MAX_PLAYERS) return sendJson(res, 403, { error: 'The lobby is full.' });
          }
          c.playing = body.playing;
        }
        broadcastLobby();
        return sendJson(res, 200, { ok: true, name: c.name, playing: c.playing });
      } else if (body.op === 'kick') {
        const t = state.clients.get(Number(body.targetId));
        if (t && !t.isHost) { sse(t, 'kicked', { reason: 'removed' }); try { if (t.res) t.res.end(); } catch (e) { /* ignore */ } state.clients.delete(t.id); broadcastLobby(); }
      } else if (body.op === 'reset') {
        // playing:true = re-deal with the same people (stay locked); otherwise reopen the lobby
        state.pub = null; state.phase = body.playing === true ? 'playing' : 'lobby'; state.locked = body.playing === true;
        state.clients.forEach(x => { x.priv = null; x.ready = false; });
        broadcast('reset', {});
        broadcastLobby();
      } else {
        return sendJson(res, 400, { error: 'Unknown action.' });
      }
      sendJson(res, 200, { ok: true });
    });
  }

  function handleReady(req, res) {
    touch();
    readJson(req, res, body => {
      const c = authClient(body);
      if (!c) return sendJson(res, 401, { error: 'Unknown player.' });
      c.ready = body.ready !== false;
      broadcastLobby();
      sendJson(res, 200, { ok: true });
    });
  }

  function handleLeave(req, res) {
    readJson(req, res, body => {
      const c = authClient(body);
      if (!c) return sendJson(res, 200, { ok: true });
      try { if (c.res) c.res.end(); } catch (e) { /* ignore */ }
      state.clients.delete(c.id);
      if (state.hostId === c.id) state.hostId = null;
      broadcastLobby();
      sendJson(res, 200, { ok: true });
    });
  }

  function closeAll() {
    state.clients.forEach(c => { try { if (c.res) c.res.end(); } catch (e) { /* ignore */ } });
  }
  function onlineCount() { let n = 0; state.clients.forEach(c => { if (c.online) n++; }); return n; }

  return { state, hostKey, handleInfo, handleJoin, handleEvents, handleHost, handleReady, handleLeave, closeAll, onlineCount, touch };
}

// ---------- small shared helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req, res, cb) {
  let size = 0; const chunks = [];
  req.on('data', ch => {
    size += ch.length;
    if (size > 64 * 1024) { sendJson(res, 413, { error: 'Too big' }); req.destroy(); return; }
    chunks.push(ch);
  });
  req.on('end', () => {
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
    catch (e) { return sendJson(res, 400, { error: 'Bad JSON' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'Bad JSON' });
    cb(body);
  });
}

// "At most `max` hits per `windowMs` for this key" (used to slow down abuse)
function makeLimiter(max, windowMs) {
  const hits = new Map();
  return key => {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) { hits.set(key, arr); return false; }
    arr.push(now); hits.set(key, arr);
    if (hits.size > 5000) { for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k); }
    return true;
  };
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeRoomCode() {
  const bytes = crypto.randomBytes(5);
  let c = '';
  for (let i = 0; i < 5; i++) c += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  return c;
}

// Static files the page needs
function makeStatic(dir) {
  return function serveStatic(req, res, pathname) {
    const rel = STATIC_FILES[pathname];
    if (!rel) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    fs.readFile(path.join(dir, rel), (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  };
}

function createLanServer(opts = {}) {
  const dir = opts.dir || __dirname;
  const online = !!opts.online;
  const quiet = !!opts.quiet;
  const log = (...a) => { if (!quiet) console.log(...a); };
  const serveStatic = makeStatic(dir);
  const roomOpts = { maxPlayers: opts.maxPlayers, heartbeatMs: opts.heartbeatMs, takeoverMs: opts.takeoverMs };

  // ---- LAN mode: one room, the host key is printed in the terminal ----
  const lanRoom = online ? null : createRoom(Object.assign({ hostKey: opts.hostKey, allowLocal: true }, roomOpts));
  const hostKey = lanRoom ? lanRoom.hostKey : null;
  const state = lanRoom ? lanRoom.state : { clients: new Map(), port: 0 };

  // ---- online mode: many rooms, each with its own host key ----
  const rooms = new Map();
  const MAX_ROOMS = opts.maxRooms || 500;
  const ROOM_IDLE_MS = opts.roomIdleMs || 2 * 60 * 60 * 1000;          // nobody connected and nothing happened for 2 h
  const ROOM_UNUSED_MS = opts.roomUnusedMs || 15 * 60 * 1000;          // created but nobody ever connected
  const createLimit = makeLimiter(opts.createPerWindow || 8, opts.createWindowMs || 10 * 60 * 1000);
  const missLimit = makeLimiter(opts.missPerWindow || 40, opts.missWindowMs || 60 * 1000);
  const trustProxy = opts.trustProxy !== false;
  const ipOf = req => {
    if (trustProxy) { const f = req.headers['x-forwarded-for']; if (f) return String(f).split(',')[0].trim(); }
    return (req.socket && req.socket.remoteAddress) || 'unknown';
  };

  function sweepRooms() {
    const now = Date.now();
    rooms.forEach((room, code) => {
      const idle = now - room.state.lastActive;
      const empty = room.onlineCount() === 0;
      if ((empty && idle > ROOM_IDLE_MS) || (!room.state.everConnected && idle > ROOM_UNUSED_MS)) { room.closeAll(); rooms.delete(code); }
    });
  }
  const sweeper = online ? setInterval(sweepRooms, opts.sweepMs || 60 * 1000) : null;
  if (sweeper && sweeper.unref) sweeper.unref();

  function newRoomCode() { for (let i = 0; i < 20; i++) { const c = makeRoomCode(); if (!rooms.has(c)) return c; } return null; }

  function handleCreateRoom(req, res) {
    if (!createLimit(ipOf(req))) return sendJson(res, 429, { error: 'Too many rooms from your connection. Try again in a few minutes.' });
    sweepRooms();
    if (rooms.size >= MAX_ROOMS) return sendJson(res, 503, { error: 'The server is busy. Try again in a little while.' });
    const code = newRoomCode();
    if (!code) return sendJson(res, 503, { error: 'Could not make a room. Try again.' });
    const room = createRoom(Object.assign({ hostKey: makeKey(), allowLocal: false }, roomOpts));
    rooms.set(code, room);
    sendJson(res, 200, { code, hostKey: room.hostKey });
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end(); }
    const p = url.pathname;

    if (!online) {
      const room = lanRoom;
      if (req.method === 'GET' && p === '/api/info') return room.handleInfo(req, res, { mode: 'lan', port: state.port, addresses: lanAddresses(state.port), isLocal: isLoopback(req) });
      if (req.method === 'GET' && p === '/api/events') return room.handleEvents(req, res, url);
      if (req.method === 'POST' && p === '/api/join') return room.handleJoin(req, res);
      if (req.method === 'POST' && p === '/api/host') return room.handleHost(req, res);
      if (req.method === 'POST' && p === '/api/ready') return room.handleReady(req, res);
      if (req.method === 'POST' && p === '/api/leave') return room.handleLeave(req, res);
    } else {
      if (req.method === 'GET' && p === '/api/info') return sendJson(res, 200, { app: 'imposter-lan', protocol: 1, mode: 'rooms', rooms: rooms.size });
      if (req.method === 'POST' && p === '/api/rooms') return handleCreateRoom(req, res);
      const m = /^\/api\/r\/([A-Za-z0-9]{3,12})\/(info|events|join|host|ready|leave)$/.exec(p);
      if (m) {
        const room = rooms.get(m[1].toUpperCase());
        if (!room) {
          if (!missLimit(ipOf(req))) return sendJson(res, 429, { error: 'Too many wrong room codes. Wait a minute.' });
          return sendJson(res, 404, { error: 'Room not found. Check the code.' });
        }
        const route = m[2], method = req.method;
        if (route === 'info' && method === 'GET') return room.handleInfo(req, res, { mode: 'rooms', room: m[1].toUpperCase() });
        if (route === 'events' && method === 'GET') return room.handleEvents(req, res, url);
        if (route === 'join' && method === 'POST') return room.handleJoin(req, res);
        if (route === 'host' && method === 'POST') return room.handleHost(req, res);
        if (route === 'ready' && method === 'POST') return room.handleReady(req, res);
        if (route === 'leave' && method === 'POST') return room.handleLeave(req, res);
        res.writeHead(405); return res.end();
      }
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
    res.writeHead(405); res.end();
  });

  function listen(port, host) {
    return new Promise((resolve, reject) => {
      const tryPort = (p, left) => {
        const onError = err => {
          if (err.code === 'EADDRINUSE' && left > 0 && p !== 0) { server.removeListener('error', onError); tryPort(p + 1, left - 1); }
          else reject(err);
        };
        server.once('error', onError);
        server.listen(p, host || '0.0.0.0', () => {
          server.removeListener('error', onError);
          state.port = server.address().port;
          resolve(state.port);
        });
      };
      tryPort(port === undefined ? 8080 : port, 10);
    });
  }

  function close() {
    if (sweeper) clearInterval(sweeper);
    if (lanRoom) lanRoom.closeAll();
    rooms.forEach(r => r.closeAll());
    return new Promise(r => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); });
  }

  return { server, state, hostKey, rooms, listen, close, log, online, sweepRooms };
}

module.exports = { createLanServer, lanAddresses, makeKey, fetchTailwind };

// ---------- run from the command line ----------
if (require.main === module) {
  const args = process.argv.slice(2);
  const get = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
  const online = args.includes('--online') || /^(1|true|yes)$/i.test(process.env.ONLINE || '');
  const portArg = get('port') || process.env.PORT;
  const lan = createLanServer({ online, hostKey: (get('key') || process.env.HOST_KEY || '').toUpperCase() || undefined });
  const line = '-'.repeat(58);

  function downloadStyling() {              // one-time download of the styling file so phones never need the internet
    const have = fs.existsSync(path.join(__dirname, 'vendor', 'tailwind.js'));
    if (!have) console.log('  Downloading the game styling (one time)...');
    fetchTailwind(__dirname).then(r => {
      if (r.ok && !r.cached) console.log('  Done. The game now loads its styling from this server.\n');
      else if (!r.ok) console.log('  Could not download it (' + r.reason + '). Players will load the styling from the internet instead.\n');
    });
  }

  lan.listen(portArg ? parseInt(portArg, 10) : 8080).then(port => {
    if (online) {
      console.log('\n' + line);
      console.log('  Imposter ONLINE server is running on port ' + port);
      console.log(line);
      console.log('\n  Players open your site, press Online, and make or join a room.');
      console.log('  Locally you can try it at:  http://localhost:' + port + '/');
      console.log('  (On a real host, use the address the host gives you, with https.)');
      console.log('\n  Stop with Ctrl+C.\n' + line + '\n');
    } else {
      const addrs = lanAddresses(port);
      console.log('\n' + line);
      console.log('  Imposter LAN server is running!');
      console.log(line);
      console.log('\n  1) HOST (you): open this on the device you will play on');
      (addrs.length ? addrs : [`http://localhost:${port}`]).forEach(a => console.log(`       ${a}/?host=${lan.hostKey}`));
      console.log('\n  2) FRIENDS: open this on their phones (same Wi-Fi)');
      (addrs.length ? addrs : [`http://localhost:${port}`]).forEach(a => console.log(`       ${a}/`));
      if (!addrs.length) console.log('\n  No network found. Connect to Wi-Fi or turn on a hotspot, then run this again.');
      console.log('\n  Host key: ' + lan.hostKey + '   (keep it to yourself)');
      console.log('  Stop with Ctrl+C.\n' + line + '\n');
    }
    downloadStyling();
  }).catch(err => {
    console.error('Could not start the server: ' + err.message);
    process.exit(1);
  });

  // hosting platforms stop the program with SIGTERM when they redeploy
  const bye = () => { lan.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}
