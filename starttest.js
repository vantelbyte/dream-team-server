// Kickoff race test: everyone in the room must receive kickoff, even if start races or they join late.
const WebSocket = require('ws');
const URL = process.argv[2];
const CODE = process.argv[3] || '';

function client(name) {
  const ws = new WebSocket(URL);
  const c = { ws, name, kickoffs: [], snaps: 0, rooms: [], state: null, authOk: false };
  ws.on('open', () => { if (CODE) ws.send(JSON.stringify({ t: 'auth', code: CODE })); });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'auth_ok') { c.authOk = true; ws.send(JSON.stringify({ t: 'hello', name })); }
    else if (m.t === 'room') { c.rooms.push(m.room); c.state = m.room.state; }
    else if (m.t === 'kickoff') { c.kickoffs.push({ left: m.left, resume: !!m.resume, vsBot: !!m.vsBot, state: m.room.state }); c.state = 'playing'; }
    else if (m.t === 'snap') c.snaps++;
  });
  return c;
}
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const results = {};

  // --- 1) late joiner ---
  {
    const a = client('A'); await wait(CODE ? 900 : 300);
    a.ws.send(JSON.stringify({ t: 'create', name: 'A', roomName: 'race' })); await wait(500);
    const room = a.rooms[a.rooms.length - 1].id;
    a.ws.send(JSON.stringify({ t: 'start' }));          // starts alone
    await wait(250);
    const b = client('B'); await wait(CODE ? 900 : 300);
    b.ws.send(JSON.stringify({ t: 'join', room, name: 'B' }));  // joins a running match
    await wait(1500);
    results.late_joiner = { b_kickoffs: b.kickoffs, b_snaps: b.snaps, room_state: b.state };
    a.ws.close(); b.ws.close(); await wait(400);
  }

  // --- 2) simultaneous starts, 5 rounds ---
  const rounds = [];
  for (let i = 0; i < 5; i++) {
    const a = client('A'); await wait(CODE ? 900 : 300);
    a.ws.send(JSON.stringify({ t: 'create', name: 'A', roomName: 'race' + i })); await wait(500);
    const room = a.rooms[a.rooms.length - 1].id;
    const b = client('B'); await wait(CODE ? 900 : 300);
    b.ws.send(JSON.stringify({ t: 'join', room, name: 'B' })); await wait(600);
    a.kickoffs.length = 0; b.kickoffs.length = 0; a.snaps = 0; b.snaps = 0;
    a.ws.send(JSON.stringify({ t: 'start' }));
    b.ws.send(JSON.stringify({ t: 'start' }));
    await wait(1500);
    rounds.push({ a_kickoffs: a.kickoffs.length, b_kickoffs: b.kickoffs.length, a_snaps: a.snaps > 0, b_snaps: b.snaps > 0 });
    a.ws.close(); b.ws.close(); await wait(300);
  }
  results.simultaneous_starts = rounds;

  // --- 3) double start ---
  {
    const a = client('A'); await wait(CODE ? 900 : 300);
    a.ws.send(JSON.stringify({ t: 'create', name: 'A', roomName: 'double' })); await wait(500);
    a.kickoffs.length = 0;
    a.ws.send(JSON.stringify({ t: 'start' })); await wait(300);
    a.ws.send(JSON.stringify({ t: 'start' })); await wait(800);
    results.double_start = { kickoffs: a.kickoffs };
    a.ws.close();
  }

  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
})();
