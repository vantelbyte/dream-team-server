// Load test: N real WebSocket clients, one room, input at HZ, RTT measured via app-level ping.
// usage: node loadtest.js wss://host 50 30 10
const WebSocket = require('ws');

const URL = process.argv[2] || 'ws://127.0.0.1:8080';
const N = Number(process.argv[3] || 50);
const SECONDS = Number(process.argv[4] || 30);
const HZ = Number(process.argv[5] || 10);

const rtt = [];
const connectMs = [];
let msgsIn = 0, msgsOut = 0, snaps = 0, errors = 0, closed = 0, joined = 0;
const pending = new Map();
const sockets = [];

const pct = (arr, p) => {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  return +a[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(1);
};

function open(index, roomId, isHost) {
  return new Promise(resolve => {
    const ws = new WebSocket(URL, { perMessageDeflate: false });
    sockets.push(ws);
    const t = Date.now();
    let settled = false;
    ws.on('open', () => {
      connectMs.push(Date.now() - t);
      ws.send(JSON.stringify({ t: 'hello', name: 'bot' + index }));
      if (isHost) ws.send(JSON.stringify({ t: 'create', name: 'bot0', roomName: 'load test' }));
      else ws.send(JSON.stringify({ t: 'join', room: roomId, name: 'bot' + index }));
    });
    ws.on('message', raw => {
      msgsIn++;
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'snap') snaps++;
      else if (m.t === 'pong') {
        const sent = pending.get(m.id);
        if (sent) { rtt.push(Date.now() - sent); pending.delete(m.id); }
      } else if (m.t === 'room') {
        if (!ws.__joined) { ws.__joined = true; joined++; }
        if (isHost && !settled) { settled = true; resolve(m.room.id); }
      } else if (m.t === 'welcome' && !isHost && !settled) { settled = true; resolve(null); }
    });
    ws.on('error', () => { errors++; if (!settled) { settled = true; resolve(null); } });
    ws.on('close', () => { closed++; });
    setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, 15000);
  });
}

async function main() {
  const hostRoom = await open(0, null, true);
  if (!hostRoom) { console.log(JSON.stringify({ ok: false, reason: 'host could not create room' })); process.exit(1); }

  // remaining clients join in batches so the server is not hit by 50 handshakes at once (real app: players trickle in)
  const batch = 10;
  for (let i = 1; i < N; i += batch) {
    const group = [];
    for (let j = i; j < Math.min(N, i + batch); j++) group.push(open(j, hostRoom, false));
    await Promise.all(group);
  }

  await new Promise(r => setTimeout(r, 1500));
  // host kicks off the match so the server runs its 10 Hz simulation + broadcast load
  sockets[0].send(JSON.stringify({ t: 'start' }));
  await new Promise(r => setTimeout(r, 800));

  let seq = 0;
  const inputTimer = setInterval(() => {
    const x = Math.sin(seq / 7), y = Math.cos(seq / 5);
    const msg = JSON.stringify({ t: 'input', x: +x.toFixed(2), y: +y.toFixed(2) });
    for (const ws of sockets) if (ws.readyState === 1) { ws.send(msg); msgsOut++; }
    seq++;
  }, 1000 / HZ);

  const pingTimer = setInterval(() => {
    const id = 'p' + Date.now() + Math.random().toString(36).slice(2, 6);
    pending.set(id, Date.now());
    const msg = JSON.stringify({ t: 'ping', id });
    for (const ws of sockets) if (ws.readyState === 1) { ws.send(msg); msgsOut++; }
  }, 1000);

  const t0 = Date.now();
  await new Promise(r => setTimeout(r, SECONDS * 1000));
  clearInterval(inputTimer); clearInterval(pingTimer);
  const elapsed = (Date.now() - t0) / 1000;

  const statsRes = await fetch(URL.replace(/^ws/, 'http') + '/stats').then(r => r.json()).catch(() => null);
  const openAtEnd = sockets.filter(s => s.readyState === 1).length;

  console.log(JSON.stringify({
    target: URL,
    clients_requested: N,
    clients_in_room: joined,
    sockets_open_at_end: openAtEnd,
    errors, closed,
    duration_s: +elapsed.toFixed(1),
    input_hz_per_client: HZ,
    rtt_ms: { samples: rtt.length, p50: pct(rtt, .5), p95: pct(rtt, .95), p99: pct(rtt, .99), max: rtt.length ? Math.max(...rtt) : null, mean: rtt.length ? +(rtt.reduce((a, b) => a + b, 0) / rtt.length).toFixed(1) : null },
    connect_ms: { p50: pct(connectMs, .5), p95: pct(connectMs, .95), max: connectMs.length ? Math.max(...connectMs) : null },
    client_msgs_sent: msgsOut,
    client_msgs_received: msgsIn,
    client_msgs_per_s: Math.round((msgsOut + msgsIn) / elapsed),
    snapshots_received: snaps,
    server: statsRes,
  }, null, 2));
  for (const s of sockets) s.terminate();
  process.exit(0);
}

main();
