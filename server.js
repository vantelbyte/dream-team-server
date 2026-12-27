// Dream Team 2027 - online prototype server
// Node + ws. Lobby + rooms + 10 Hz authoritative match relay.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
// كود الدخول: لو المتغير ده متظبط على Render، مفيش حد يقدر يعمل غرفة أو يدخلها من غيره
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();
const MAX_TRIES = 5;
const TICK_HZ = Number(process.env.TICK_HZ || 10);
const ROOM_CAPACITY = Number(process.env.ROOM_CAPACITY || 60); // 50 players + headroom
const MATCH_SECONDS = Number(process.env.MATCH_SECONDS || 120); // مدة الماتش الأونلاين دقيقتين
// ماتش ميكينج: مفيش بوت أوتوماتيك. الطابور يستنى لحد ما يجي حد، واللعبة تعرض زرار «العب ضد ذكاء اصطناعي» بعد AI_OFFER_SECONDS
const QUEUE_BOT_SECONDS = Math.max(0, Number(process.env.QUEUE_BOT_SECONDS ?? 0));
// بعد الثواني دي اللعبة تعرض زرار البوت (السيرفر بس بيقول الرقم في waited/aiAfter)
const AI_OFFER_SECONDS = Math.max(1, Number(process.env.AI_OFFER_SECONDS || 60));
const QUEUE_MAX = Number(process.env.QUEUE_MAX || 500);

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

// ---- طابور الماتش ميكينج: أول اتنين يدخلوا يتجمعوا أوتوماتيك في غرفة ----
const queue = []; // [{ id, at }] أول واحد في الأول
const mmStats = { joins: 0, cancels: 0, matches: 0, botMatches: 0, waitTotalMs: 0, waitMaxMs: 0, lastMatchAt: null };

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
    bots: new Map(),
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

// تشكيلة اللاعب: ١١ عنصر كحد أقصى، اسم لحد ٤٠ حرف، مركز من الأربعة، تقييم ١-٩٩
const POSITIONS = new Set(['GK', 'DF', 'MF', 'FW']);
function sanitizeSquad(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw.slice(0, 11)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const n = typeof item.n === 'string' ? item.n.trim().slice(0, 40) : '';
    if (!n) continue;
    const pos = typeof item.p === 'string' ? item.p.trim().toUpperCase() : '';
    if (!POSITIONS.has(pos)) continue;
    const rv = Number(item.r);
    if (!Number.isFinite(rv) || Math.round(rv) !== rv || rv < 1 || rv > 99) continue;
    out.push({ n, p: pos, r: Math.round(rv) });
  }
  return out.length ? out : null;
}

function othersInRoom(r, exceptId) {
  const out = [];
  for (const p of r.players.values()) {
    if (p.id === exceptId) continue;
    const c = clients.get(p.id);
    if (c) out.push(c);
  }
  return out;
}

function remainingSeconds(r) {
  if (!r.startedAt) return MATCH_SECONDS;
  return Math.max(0, MATCH_SECONDS - Math.floor((Date.now() - r.startedAt) / 1000));
}

function kickoffMsg(r, extra) {
  return Object.assign({ t: 'kickoff', room: roomView(r), seconds: MATCH_SECONDS, left: remainingSeconds(r), startedAt: r.startedAt }, extra || {});
}

function roomView(r) {
  const humans = [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, ready: p.ready, isBot: false, squad: p.squad || null }));
  const bots = [...r.bots.values()].map(p => ({ id: p.id, name: p.name, team: p.team, ready: true, isBot: true, squad: p.squad || null }));
  return {
    id: r.id,
    name: r.name,
    state: r.state,
    count: r.players.size + r.bots.size,
    humans: r.players.size,
    bots: r.bots.size,
    cap: ROOM_CAPACITY,
    score: r.score,
    players: humans.concat(bots),
  };
}

// بوت واحد بياخد الفريق التاني لما الغرفة فيها لاعب حقيقي واحد بس
function spawnBot(r) {
  const human = [...r.players.values()][0];
  if (!human) return null;
  const team = human.team === 'h' ? 'a' : 'h';
  const bot = {
    id: 'bot-' + r.id,
    name: 'بوت',
    team,
    isBot: true,
    x: team === 'h' ? -20 : 20,
    y: 0,
    ix: 0,
    iy: 0,
    kickAt: 0,
  };
  r.bots.clear();
  r.bots.set(bot.id, bot);
  return bot;
}

function clearBots(r) {
  if (!r.bots.size) return false;
  r.bots.clear();
  return true;
}

// ---------- ماتش ميكينج ----------
function queueIndex(id) {
  for (let i = 0; i < queue.length; i++) if (queue[i].id === id) return i;
  return -1;
}

function queueRemove(id) {
  const i = queueIndex(id);
  if (i === -1) return false;
  queue.splice(i, 1);
  return true;
}

function queueState(c) {
  const i = queueIndex(c.id);
  const entry = i === -1 ? null : queue[i];
  return {
    t: 'queue',
    status: entry ? 'waiting' : 'idle',
    pos: i + 1,
    waited: entry ? Math.round((Date.now() - entry.at) / 1000) : 0,
    players: queue.length,
    botIn: QUEUE_BOT_SECONDS, // 0 = مفيش بوت أوتوماتيك
    aiAfter: AI_OFFER_SECONDS, // بعد الثواني دي اللعبة تعرض «العب ضد ذكاء اصطناعي»
  };
}

function pruneQueue() {
  for (let i = queue.length - 1; i >= 0; i--) {
    const c = clients.get(queue[i].id);
    if (!c || !c.authed) queue.splice(i, 1);
  }
}

function addPlayerToRoom(r, c, team) {
  const p = {
    id: c.id, name: c.name, team, ready: true,
    x: team === 'h' ? -20 : 20, y: 0, ix: 0, iy: 0,
    squad: c.squad || null,
  };
  r.players.set(c.id, p);
  c.room = r.id;
  return p;
}

function startMatch(r) {
  r.state = 'playing';
  r.startedAt = Date.now();
  r.score = { h: 0, a: 0 };
  r.ball = { x: 0, y: 0, vx: 0, vy: 0 };
  for (const p of [...r.players.values(), ...r.bots.values()]) { p.x = p.team === 'h' ? -20 : 20; p.y = 0; }
  return r.startedAt;
}

function matchedMsg(c, r, opponent, waitedMs, vsBot) {
  return {
    t: 'matched',
    you: c.id,
    room: roomView(r),
    opponent: { id: opponent.id, name: opponent.name, team: opponent.team, isBot: !!opponent.isBot, squad: opponent.squad || null },
    seconds: MATCH_SECONDS,
    left: remainingSeconds(r),
    startedAt: r.startedAt,
    vsBot: !!vsBot,
    waitedSec: Math.round(waitedMs / 1000),
  };
}

// لاعبين حقيقيين: غرفة واحدة، فريقين، والماتش يبدأ على طول
function pairPlayers(cA, cB, waitA, waitB) {
  const r = newRoom('ماتش سريع');
  r.mm = true;
  const pA = addPlayerToRoom(r, cA, 'h');
  const pB = addPlayerToRoom(r, cB, 'a');
  startMatch(r);
  send(cA, matchedMsg(cA, r, pB, waitA, false));
  send(cB, matchedMsg(cB, r, pA, waitB, false));
  send(cA, kickoffMsg(r));
  send(cB, kickoffMsg(r));
  mmStats.matches++;
  mmStats.waitTotalMs += waitA + waitB;
  mmStats.waitMaxMs = Math.max(mmStats.waitMaxMs, waitA, waitB);
  mmStats.lastMatchAt = new Date().toISOString();
  broadcastLobby();
  return r;
}

// مفيش لاعب تاني: اللاعب يتجمع مع بوت عشان ميقعدش مستني
function pairWithBot(c, waitedMs) {
  const r = newRoom('ماتش تدريب');
  r.mm = true;
  addPlayerToRoom(r, c, 'h');
  const bot = spawnBot(r);
  if (!bot) return null;
  startMatch(r);
  send(c, matchedMsg(c, r, bot, waitedMs, true));
  send(c, kickoffMsg(r, { vsBot: true }));
  mmStats.botMatches++;
  mmStats.waitTotalMs += waitedMs;
  mmStats.waitMaxMs = Math.max(mmStats.waitMaxMs, waitedMs);
  mmStats.lastMatchAt = new Date().toISOString();
  broadcastLobby();
  return r;
}

function tryMatch() {
  pruneQueue();
  while (queue.length >= 2) {
    const a = queue.shift();
    const b = queue.shift();
    const ca = clients.get(a.id);
    const cb = clients.get(b.id);
    if (!ca || !cb) {
      if (cb) queue.unshift(b);
      if (ca) queue.unshift(a);
      continue;
    }
    pairPlayers(ca, cb, Date.now() - a.at, Date.now() - b.at);
  }
}

function lobbyList() {
  return [...rooms.values()]
    .filter(r => r.players.size > 0 || Date.now() - r.createdAt < 10 * 60 * 1000)
    .map(r => ({ id: r.id, name: r.name, state: r.state, count: r.players.size + r.bots.size, cap: ROOM_CAPACITY }));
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
    squad: c.squad || null,
  };
  // لاعب حقيقي دخل: البوت يقف ويسيب مكانه
  const hadBot = clearBots(r);
  r.players.set(c.id, p);
  if (hadBot) broadcast(r, { t: 'chat', from: 'السيرفر', m: 'البوت خرج، اللاعب الحقيقي دخل مكانه' });
  c.room = r.id;
  send(c, { t: 'room', room: roomView(r), you: c.id });
  broadcast(r, { t: 'room', room: roomView(r) }, c.id);
  // لو الماتش شغال بالفعل، اللاعب الجديد لازم يستلم kickoff عشان يبدأ يعرض الماتش
  if (r.state === 'playing') send(c, kickoffMsg(r, { resume: true }));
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
      version: 7,
      queued: queue.length,
      matchmaking: {
        joins: mmStats.joins,
        cancels: mmStats.cancels,
        matches: mmStats.matches,
        botMatches: mmStats.botMatches,
        avgWaitSec: (mmStats.matches + mmStats.botMatches) ? +((mmStats.waitTotalMs / 1000) / (mmStats.matches + mmStats.botMatches)).toFixed(1) : 0,
        maxWaitSec: +(mmStats.waitMaxMs / 1000).toFixed(1),
        lastMatchAt: mmStats.lastMatchAt,
        botFallbackSec: QUEUE_BOT_SECONDS,
        aiOfferSec: AI_OFFER_SECONDS,
      },
      locked: !!ACCESS_CODE,
      bots: [...rooms.values()].reduce((a, r) => a + r.bots.size, 0),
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
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  const id = nextId++;
  const c = { id, name: 'Player' + id, ws, room: null, connectedAt: Date.now(), rttLast: null, authed: !ACCESS_CODE, tries: 0 };
  clients.set(id, c);
  stats.connectionsTotal++;
  stats.connectionsNow = clients.size;
  if (clients.size > stats.peakConcurrent) stats.peakConcurrent = clients.size;

  send(c, { t: 'welcome', id, locked: !!ACCESS_CODE, authed: c.authed, rooms: c.authed ? lobbyList() : [], tickHz: TICK_HZ });

  ws.on('message', (raw) => {
    stats.msgsIn++;
    stats.bytesIn += raw.length;
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    // ---- بوابة كود الدخول ----
    if (ACCESS_CODE && !c.authed) {
      if (m.t === 'auth') {
        const given = String(m.code || '').trim();
        if (given && given === ACCESS_CODE) {
          c.authed = true;
          send(c, { t: 'auth_ok', rooms: lobbyList(), tickHz: TICK_HZ });
        } else {
          c.tries++;
          setTimeout(() => {
            send(c, { t: 'err', msg: 'الكود غلط', auth: true, triesLeft: Math.max(0, MAX_TRIES - c.tries) });
            if (c.tries >= MAX_TRIES) {
              try { c.ws.close(); } catch (e) {}
              setTimeout(() => { try { c.ws.terminate(); } catch (e) {} }, 800);
            }
          }, 400);
        }
        return;
      }
      if (m.t === 'ping') { send(c, { t: 'pong', id: m.id, srv: Date.now() }); return; }
      send(c, { t: 'err', msg: 'محتاج كود الدخول الأول', auth: true });
      return;
    }

    switch (m.t) {
      case 'hello': {
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        const sq = sanitizeSquad(m.squad);
        if (sq) c.squad = sq;
        // لو اللاعب في غرفة، التشكيلة الجديدة تظهر للي في الغرفة على طول
        const hr = rooms.get(c.room);
        if (hr) {
          const hp = hr.players.get(c.id);
          if (hp && sq) { hp.squad = sq; broadcast(hr, { t: 'room', room: roomView(hr) }); }
        }
        send(c, { t: 'lobby', rooms: lobbyList() });
        break;
      }
      case 'create': {
        queueRemove(c.id);
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        { const sq = sanitizeSquad(m.squad); if (sq) c.squad = sq; }
        const r = newRoom(m.roomName);
        joinRoom(c, r.id);
        break;
      }
      case 'join':
        queueRemove(c.id);
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        { const sq = sanitizeSquad(m.squad); if (sq) c.squad = sq; }
        joinRoom(c, String(m.room));
        break;
      case 'leave':
        queueRemove(c.id);
        leaveRoom(c);
        send(c, { t: 'lobby', rooms: lobbyList() });
        break;
      case 'queue': {
        // {t:'queue'} = ابحثلي عن خصم، {t:'queue', cancel:true} = بطّل البحث
        if (m.cancel) {
          if (queueRemove(c.id)) { mmStats.cancels++; send(c, { t: 'queue', status: 'cancelled' }); }
          break;
        }
        if (typeof m.name === 'string' && m.name.trim()) c.name = m.name.trim().slice(0, 20);
        { const sq = sanitizeSquad(m.squad); if (sq) c.squad = sq; }
        if (c.room) leaveRoom(c);
        queueRemove(c.id);
        if (queue.length >= QUEUE_MAX) { send(c, { t: 'err', msg: 'الطابور مليان دلوقتي، جرّب تاني بعد شوية' }); break; }
        queue.push({ id: c.id, at: Date.now() });
        mmStats.joins++;
        send(c, queueState(c));
        tryMatch();
        break;
      }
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
        if (!r) break;
        if (r.state === 'playing') {
          // الماتش بدأ خلاص (ممكن يكون لاعب تاني سبق): نبعتله kickoff هو كمان بدل ما نطنشه
          send(c, kickoffMsg(r, { resume: true }));
          break;
        }
        r.state = 'playing';
        r.startedAt = Date.now();
        r.score = { h: 0, a: 0 };
        r.ball = { x: 0, y: 0, vx: 0, vy: 0 };
        for (const p of [...r.players.values(), ...r.bots.values()]) { p.x = p.team === 'h' ? -20 : 20; p.y = 0; }
        broadcast(r, kickoffMsg(r));
        break;
      }
      case 'playbot': {
        // من غير غرفة (واقف في الطابور مثلًا): يطلع من الطابور ويبدأ ماتش بوت على طول
        let r = rooms.get(c.room);
        if (!r) {
          const qi = queueIndex(c.id);
          const waitedMs = qi === -1 ? 0 : Date.now() - queue[qi].at;
          if (qi !== -1) queue.splice(qi, 1);
          { const sq = sanitizeSquad(m.squad); if (sq) c.squad = sq; }
          const nr = newRoom('ماتش تدريب');
          nr.mm = true;
          addPlayerToRoom(nr, c, 'h');
          const nb = spawnBot(nr);
          if (!nb) { send(c, { t: 'err', msg: 'مش قادر أبدأ ماتش بوت دلوقتي' }); break; }
          startMatch(nr);
          send(c, matchedMsg(c, nr, nb, waitedMs, true));
          send(c, kickoffMsg(nr, { vsBot: true }));
          mmStats.botMatches++;
          broadcastLobby();
          break;
        }
        if (r.state === 'playing' && r.bots.size) { send(c, kickoffMsg(r, { resume: true, vsBot: true })); break; }
        if (r.players.size !== 1) { send(c, { t: 'err', msg: 'البوت بيدخل لما تكون لوحدك في الغرفة' }); break; }
        const bot = spawnBot(r);
        if (!bot) break;
        startMatch(r);
        broadcast(r, kickoffMsg(r, { vsBot: true }));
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
      case 'state': {
        // حركة اللاعب: بتتبعت للطرف التاني زي ما هي (السيرفر مش بيحسب ماتش اللاعبين)
        const r = rooms.get(c.room);
        if (!r || r.state !== 'playing') break;
        const num = v => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-500, Math.min(500, Math.round(v * 100) / 100)) : 0);
        const msg = {
          t: 'state',
          id: c.id,
          x: num(m.x), y: num(m.y), vx: num(m.vx), vy: num(m.vy),
          anim: (typeof m.anim === 'string' ? m.anim.trim().slice(0, 16) : ''),
          k: (Number.isInteger(m.k) && m.k >= 0 ? m.k : 0),
        };
        for (const oc of othersInRoom(r, c.id)) send(oc, msg);
        stats.statesRelayed = (stats.statesRelayed || 0) + 1;
        break;
      }
      case 'score': {
        // السيرفر هو الحكم: بيجمع الأهداف ويبعت السكور المؤكد للطرفين
        const r = rooms.get(c.room);
        if (!r) break;
        let changed = false;
        if (m.goal === 'h' || m.goal === 'a') {
          if (r.score[m.goal] < 99) { r.score[m.goal]++; changed = true; }
        } else if (Number.isInteger(m.h) && Number.isInteger(m.a) && m.h >= 0 && m.a >= 0) {
          // قبول السكور من العميل بس لو زايد هدف واحد بالظبط عن اللي عند السيرفر
          if (m.h === r.score.h + 1 && m.a === r.score.a) { r.score.h = m.h; changed = true; }
          else if (m.a === r.score.a + 1 && m.h === r.score.h) { r.score.a = m.a; changed = true; }
        }
        broadcast(r, { t: 'score', h: r.score.h, a: r.score.a, changed });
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
    queueRemove(c.id);
    leaveRoom(c);
    clients.delete(id);
    stats.connectionsNow = clients.size;
    broadcastLobby();
  });
  ws.on('error', () => {});
});

// ---- طابور الماتش ميكينج: تجميع + بوت بعد مهلة + تحديث الانتظار للاعبين ----
setInterval(() => {
  tryMatch();
  pruneQueue();
  const now = Date.now();
  // لو فاضل واحد بس في الطابور وعدّت المهلة، هاته مع بوت
  if (QUEUE_BOT_SECONDS > 0 && queue.length === 1 && now - queue[0].at >= QUEUE_BOT_SECONDS * 1000) {
    const entry = queue.shift();
    const c = clients.get(entry.id);
    if (c) pairWithBot(c, now - entry.at);
  }
  // كل ثانية: قول لكل واحد في الطابور هو مستني قد إيه
  for (const entry of queue) {
    const c = clients.get(entry.id);
    if (c) send(c, queueState(c));
  }
}, 1000);

// ---- match simulation + snapshot loop ----
const dt = 1 / TICK_HZ;
setInterval(() => {
  const start = process.hrtime.bigint();
  for (const r of rooms.values()) {
    if (r.state !== 'playing') continue;
    // ماتش لاعبين حقيقيين: الموبايل بيشغّل الماتش، فالسيرفر مش بيحسب مواقع ولا بيبعت snap
    if (r.bots.size === 0) {
      if (remainingSeconds(r) === 0) {
        r.state = 'lobby';
        broadcast(r, { t: 'fulltime', score: r.score, room: roomView(r) });
      }
      continue;
    }
    const b = r.ball;
    const now = Date.now();
    if (r.freezeUntil && now < r.freezeUntil) { r.tick++; broadcast(r, { t: 'snap', k: r.tick, b: [0, 0], s: [r.score.h, r.score.a], p: [...r.players.values(), ...r.bots.values()].map(p => [p.id, Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]), left: Math.max(0, MATCH_SECONDS - Math.floor((now - r.startedAt) / 1000)) }); continue; }
    // عقل البوت: يجري ورا الكورة، ولما يوصله يشوطها ناحية مرمى الخصم
    for (const bot of r.bots.values()) {
      const goalX = bot.team === 'h' ? 52 : -52;
      const dx = b.x - bot.x, dy = b.y - bot.y;
      const dist = Math.hypot(dx, dy) || 0.001;
      if (dist > 2) {
        bot.ix = dx / dist;
        bot.iy = dy / dist;
      } else {
        // قريب من الكورة: يزقها ناحية المرمى
        bot.ix = Math.sign(goalX - bot.x) || 1;
        bot.iy = (-bot.y) / 40;
        if (now - bot.kickAt > 700) {
          const kx = goalX - b.x, ky = -b.y;
          const kn = Math.hypot(kx, ky) || 1;
          b.vx += (kx / kn) * 18;
          b.vy += (ky / kn) * 18;
          bot.kickAt = now;
        }
      }
      bot.x = Math.max(-52, Math.min(52, bot.x + bot.ix * 17 * dt));
      bot.y = Math.max(-34, Math.min(34, bot.y + bot.iy * 17 * dt));
      const bdx = b.x - bot.x, bdy = b.y - bot.y;
      const bd = Math.hypot(bdx, bdy);
      if (bd < 1.6 && bd > 0.001) {
        b.vx += (bdx / bd) * 14 * dt;
        b.vy += (bdy / bd) * 14 * dt;
      }
    }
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
    b.vx *= 0.975; b.vy *= 0.975;
    if (b.y > 34) { b.y = 34; b.vy *= -0.6; }
    if (b.y < -34) { b.y = -34; b.vy *= -0.6; }
    if (b.x > 52) { r.score.h++; b.x = 0; b.y = 0; b.vx = 0; b.vy = 0; r.freezeUntil = now + 1500; }
    if (b.x < -52) { r.score.a++; b.x = 0; b.y = 0; b.vx = 0; b.vy = 0; r.freezeUntil = now + 1500; }
    r.tick++;
    const snap = {
      t: 'snap',
      k: r.tick,
      b: [Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10],
      s: [r.score.h, r.score.a],
      p: [...r.players.values(), ...r.bots.values()].map(p => [p.id, Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]),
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
