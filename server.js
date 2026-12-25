// Dream Team 2027 - online prototype server
// Node + ws. Lobby + rooms + 10 Hz authoritative match relay.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const TICK_HZ = Number(process.env.TICK_HZ || 10);
const ROOM_CAPACITY = Number(process.env.ROOM_CAPACITY || 60); // 50 players + headroom
const MATCH_SECONDS = Number(process.env.MATCH_SECONDS || 180);

const t0 = Date.now();
const stats = {
  startedAt: new Date().toISOString(),
  connectionsTotal: 0,
  connectionsNow: 0,
  msgsIn: 0,
  msgsOut: 0,
  bytesIn: 0,
  bytesOut: 0,
  ticks: 0,
  tickMsTotal: 0,
  tickMsMax: 0,
  peakConcurrent: 0,
};

const clients = new Map(); // id -> client
const rooms = new Map();   // id -> room
let nextId = 1;

function roomId() {
  let s;
  do { s = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(s));
  return s;
}

function newRoom(name) {
  const id = roomId();
  const r = {
    id,
    name: name || `غرفة ${id}`,
    state: 'lobby',
    players: new Map(),
    ball: { x: 0, y: 0, vx: 0, vy: 0 },
    score: { h: 0, a: 0 },
    tick: 0,
    startedAt: 0,
    createdAt: Date.now(),
  };
  rooms.set(id, r);
  return r;
}

function send(c, obj) {
  if (c.ws.readyState !== 1) return;
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
  c.ws.send(s);
  stats.msgsOut++;
  stats.bytesOut += Buffer.byteLength(s);
}

function broadcast(room, obj, exceptId) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.id === exceptId) continue;
    const ws = clients.get(p.id)?.ws;
    if (ws && ws.readyState === 1) {
      ws.send(s);
      stats.msgsOut++;
      stats.bytesOut += Buffer.byteLength(s);
    }
  }
}

function roomView(r) {
  return {
    id: r.id,
    name: r.name,
    state: r.state,
    count: r.players.size,
    cap: ROOM_CAPACITY,
    score: r.score,
    players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, ready: p.ready })),
  };
}

function lobbyList() {
  return [...rooms.values()]
    .filter(r => r.players.size > 0 || Date.now() - r.createdAt < 10 * 60 * 1000)
    .map(r => ({ id: r.id, name: r.name, state: r.state, count: r.players.size, cap: ROOM_CAPACITY }));
}

function broadcastLobby() {
  const list = lobbyList();
  for (const c of clients.values()) {
    if (!c.room) send(c, { t: 'lobby', rooms: list });
  }
}

function joinRoom(c, id) {
  const r = rooms.get(id);
  if (!r) { send(c, { t: 'err', msg: 'الغرفة مش موجودة' }); return; }
  if (r.players.size >= ROOM_CAPACITY) { send(c, { t: 'err', msg: 'الغرفة مليانة' }); return; }
  leaveRoom(c);
  const team = [...r.players.values()].filter(p => p.team === 'h').length <=
               [...r.players.values()].filter(p => p.team === 'a').length ? 'h' : 'a';
  const p = {
    id: c.id, name: c.name, team, ready: false,
    x: team === 'h' ? -20 : 20, y: 0, ix: 0, iy: 0,
  };
  r.players.set(c.id, p);
  c.room = r.id;
  send(c, { t: 'room', room: roomView(r), you: c.id });
  broadcast(r, { t: 'room', room: roomView(r) }, c.id);
  broadcastLobby();
}

function leaveRoom(c) {
  if (!c.room) return;
  const r = rooms.get(c.room);
  c.room = null;
  if (!r) return;
  r.players.delete(c.id);
  if (r.players.size === 0) {
    rooms.delete(r.id);
  } else {
    broadcast(r, { t: 'room', room: roomView(r) });
  }
  broadcastLobby();
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/stats') {
    const body = JSON.stringify({
      ...stats,
      uptimeSec: Math.round((Date.now() - t0) / 1000),
      avgTickMs: stats.ticks ? +(stats.tickMsTotal / stats.ticks).toFixed(3) : 0,
      tickMsMax: +stats.tickMsMax.toFixed(3),
      rooms: rooms.size,
      playersInRooms: [...rooms.values()].reduce((a, r) => a + r.players.size, 0),
      tickHz: TICK_HZ,
      roomCapacity: ROOM_CAPACITY,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      region: process.env.RENDER_REGION || null,
    });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(body);
  }
  if (url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  const file = url === '/' ? 'index.html' : url.replace(/^\//, '');
  const p = path.join(__dirname, file);
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(p);
    const type = ext === '.html' ? 'text/html; charset=utf-8' : ext === '.js' ? 'text/javascript' : 'text/plain';
    res.writeHead(200, { 'content-type': type });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const id = nextId++;
  const c = { id, name: 'Player' + id, ws, room: null, connectedAt: Date.now(), rttLast: null };
  clients.set(id, c);
  stats.connectionsTotal++;
  stats.connectionsNow = clients.size;
  if (clients.size > stats.peakConcurrent) stats.peakConcurrent = clients.size;

  send(c, { t: 'welcome', id, rooms: lobbyList(), tickHz: TICK_HZ });

  ws.on('message', (raw) => {
    stats.msgsIn++;
    stats.bytesIn += raw.length;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.t) {
      case 'hello':
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        send(c, { t: 'lobby', rooms: lobbyList() });
        break;
      case 'create': {
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        const r = newRoom(m.roomName);
        joinRoom(c, r.id);
        break;
      }
      case 'join':
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        joinRoom(c, String(m.room));
        break;
      case 'leave':
        leaveRoom(c);
        send(c, { t: 'lobby', rooms: lobbyList() });
        break;
      case 'ready': {
        const r = rooms.get(c.room);
        if (!r) break;
        const p = r.players.get(c.id);
        if (!p) break;
        p.ready = !!m.v;
        broadcast(r, { t: 'room', room: roomView(r) });
        break;
      }
      case 'start': {
        const r = rooms.get(c.room);
        if (!r || r.state === 'playing') break;
        r.state = 'playing';
        r.startedAt = Date.now();
        r.score = { h: 0, a: 0 };
        r.ball = { x: 0, y: 0, vx: 0, vy: 0 };
        for (const p of r.players.values()) { p.x = p.team === 'h' ? -20 : 20; p.y = 0; }
        broadcast(r, { t: 'kickoff', room: roomView(r), seconds: MATCH_SECONDS });
        break;
      }
      case 'input': {
        const r = rooms.get(c.room);
        if (!r) break;
        const p = r.players.get(c.id);
        if (!p) break;
        p.ix = Math.max(-1, Math.min(1, Number(m.x) || 0));
        p.iy = Math.max(-1, Math.min(1, Number(m.y) || 0));
        if (m.shoot) {
          const d = Math.hypot(r.ball.x - p.x, r.ball.y - p.y);
          if (d < 3) { r.ball.vx += (r.ball.x - p.x) * 6; r.ball.vy += (r.ball.y - p.y) * 6; }
        }
        break;
      }
      case 'ping':
        send(c, { t: 'pong', id: m.id, srv: Date.now() });
        break;
      case 'chat':
        if (c.room && typeof m.m === 'string') {
          const r = rooms.get(c.room);
          broadcast(r, { t: 'chat', from: c.name, m: m.m.slice(0, 120) });
        }
        break;
    }
  });

  ws.on('close', () => {
    leaveRoom(c);
    clients.delete(id);
    stats.connectionsNow = clients.size;
    broadcastLobby();
  });
  ws.on('error', () => {});
});

// ---- match simulation + snapshot loop ----
const dt = 1 / TICK_HZ;
setInterval(() => {
  const start = process.hrtime.bigint();
  for (const r of rooms.values()) {
    if (r.state !== 'playing') continue;
    const b = r.ball;
    // player movement
    for (const p of r.players.values()) {
      p.x = Math.max(-52, Math.min(52, p.x + p.ix * 18 * dt));
      p.y = Math.max(-34, Math.min(34, p.y + p.iy * 18 * dt));
      const dx = b.x - p.x, dy = b.y - p.y;
      const d = Math.hypot(dx, dy);
      if (d < 1.6 && d > 0.001) {
        b.vx += (dx / d) * 14 * dt;
        b.vy += (dy / d) * 14 * dt;
      }
    }
    b.x += b.vx * dt; b.y += b.vy * dt;
    b.vx *= 0.985; b.vy *= 0.985;
    if (b.y > 34) { b.y = 34; b.vy *= -0.6; }
    if (b.y < -34) { b.y = -34; b.vy *= -0.6; }
    if (b.x > 52) { r.score.h++; b.x = 0; b.y = 0; b.vx = 0; b.vy = 0; }
    if (b.x < -52) { r.score.a++; b.x = 0; b.y = 0; b.vx = 0; b.vy = 0; }
    r.tick++;
    const snap = {
      t: 'snap',
      k: r.tick,
      b: [Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10],
      s: [r.score.h, r.score.a],
      p: [...r.players.values()].map(p => [p.id, Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]),
      left: Math.max(0, MATCH_SECONDS - Math.floor((Date.now() - r.startedAt) / 1000)),
    };
    broadcast(r, snap);
    if (snap.left === 0) {
      r.state = 'lobby';
      broadcast(r, { t: 'fulltime', score: r.score, room: roomView(r) });
    }
  }
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  stats.ticks++;
  stats.tickMsTotal += ms;
  if (ms > stats.tickMsMax) stats.tickMsMax = ms;
}, 1000 / TICK_HZ);

server.listen(PORT, () => {
  console.log(`dream-team server on ${PORT} tick=${TICK_HZ}Hz cap=${ROOM_CAPACITY}`);
});
