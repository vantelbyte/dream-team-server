// Relay + referee test: state relay, authoritative score, no snap in human matches, snap still in bot matches.
const WebSocket = require('ws');
const URL = process.argv[2];
const CODE = process.argv[3] || '';

function client(name) {
  const ws = new WebSocket(URL);
  const c = { ws, name, states: [], scores: [], snaps: 0, kickoffs: [], rooms: [], errs: [] };
  ws.on('open', () => { if (CODE) ws.send(JSON.stringify({ t: 'auth', code: CODE })); });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'auth_ok') ws.send(JSON.stringify({ t: 'hello', name }));
    else if (m.t === 'room') c.rooms.push(m.room);
    else if (m.t === 'kickoff') c.kickoffs.push(m);
    else if (m.t === 'state') c.states.push(m);
    else if (m.t === 'score') c.scores.push(m);
    else if (m.t === 'snap') c.snaps++;
    else if (m.t === 'err') c.errs.push(m.msg);
  });
  return c;
}
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const boot = CODE ? 900 : 300;
  const a = client('A'); await wait(boot);
  a.ws.send(JSON.stringify({ t: 'create', name: 'A', roomName: 'relay' })); await wait(500);
  const room = a.rooms[a.rooms.length - 1].id;
  const b = client('B'); await wait(boot);
  b.ws.send(JSON.stringify({ t: 'join', room, name: 'B' })); await wait(600);
  a.ws.send(JSON.stringify({ t: 'start' })); await wait(500);

  // 1) 12 Hz for 3 seconds from A
  const t0 = Date.now();
  let k = 0;
  const iv = setInterval(() => {
    k++;
    a.ws.send(JSON.stringify({ t: 'state', x: Math.sin(k / 5) * 20, y: Math.cos(k / 7) * 10, vx: 1.5, vy: -0.5, anim: 'run', k }));
  }, 1000 / 12);
  await wait(3000);
  clearInterval(iv);
  const sentByA = k;
  const statesAtB = b.states.length;
  const sample = b.states[b.states.length - 1];
  const statesAtA = a.states.length;

  // 2) junk states
  b.states.length = 0;
  a.ws.send(JSON.stringify({ t: 'state', x: 'abc', y: null, vx: 1e9, vy: NaN, anim: 'x'.repeat(100), k: 1.5 }));
  a.ws.send(JSON.stringify({ t: 'state' }));
  await wait(500);
  const junkSeenByB = b.states.map(s => ({ x: s.x, y: s.y, vx: s.vx, vy: s.vy, anim: s.anim, k: s.k }));

  // 3) score referee
  a.scores.length = 0; b.scores.length = 0;
  a.ws.send(JSON.stringify({ t: 'score', goal: 'h' })); await wait(400);
  const afterGoal = { a: a.scores[a.scores.length - 1], b: b.scores[b.scores.length - 1] };
  b.ws.send(JSON.stringify({ t: 'score', h: 1, a: 1 })); await wait(400);
  const afterIncrement = { a: a.scores[a.scores.length - 1], b: b.scores[b.scores.length - 1] };
  b.ws.send(JSON.stringify({ t: 'score', h: 9, a: 9 })); await wait(400);
  const afterBogus = { a: a.scores[a.scores.length - 1], b: b.scores[b.scores.length - 1] };
  b.ws.send(JSON.stringify({ t: 'score', h: 'x', a: -5 })); await wait(400);
  const afterInvalid = { a: a.scores[a.scores.length - 1] };

  // 4) snaps in a human match
  const snapsHuman = { a: a.snaps, b: b.snaps };

  // 5) bot match still gets snap
  const d = client('D'); await wait(boot);
  d.ws.send(JSON.stringify({ t: 'create', name: 'D', roomName: 'botroom' })); await wait(500);
  d.ws.send(JSON.stringify({ t: 'playbot' })); await wait(1500);
  const botRoom = { snaps: d.snaps, kickoff: d.kickoffs[d.kickoffs.length - 1] ? { seconds: d.kickoffs[d.kickoffs.length - 1].seconds, bots: d.kickoffs[d.kickoffs.length - 1].room.bots } : null };

  console.log(JSON.stringify({
    room,
    relay: { sent_by_A: sentByA, received_by_B: statesAtB, received_by_A: statesAtA, sample },
    junk: junkSeenByB,
    score: { after_goal: afterGoal, after_client_increment: afterIncrement, after_bogus: afterBogus, after_invalid: afterInvalid },
    snaps_human_match: snapsHuman,
    bot_room: botRoom,
    errors: { a: a.errs, b: b.errs },
  }, null, 2));
  process.exit(0);
})();
