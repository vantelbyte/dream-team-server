// Squad test: valid squad, invalid squads, and the room must keep working.
const WebSocket = require('ws');
const URL = process.argv[2];
const CODE = process.argv[3] || '';

const mk = (n, p, r) => ({ n, p, r });
const valid = [
  mk('كريم بلال', 'GK', 70), mk('أحمد سامي', 'DF', 66), mk('محمد حسن', 'DF', 72),
  mk('يوسف علي', 'DF', 64), mk('عمر خالد', 'DF', 68), mk('زياد فتحي', 'MF', 75),
  mk('حسن نبيل', 'MF', 71), mk('مصطفى عادل', 'MF', 69), mk('سيف الدين', 'FW', 80),
  mk('طارق منير', 'FW', 77), mk('كريم وليد', 'FW', 74),
];

function connect(name, squad) {
  return new Promise(resolve => {
    const ws = new WebSocket(URL);
    const c = { ws, name, rooms: [], welcome: null, errs: [] };
    ws.on('open', () => {
      if (CODE) ws.send(JSON.stringify({ t: 'auth', code: CODE }));
      setTimeout(() => ws.send(JSON.stringify({ t: 'hello', name, squad })), CODE ? 500 : 100);
    });
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'welcome') c.welcome = m;
      if (m.t === 'room') c.rooms.push(m.room);
      if (m.t === 'err') c.errs.push(m.msg);
      if (m.t === 'auth_ok' && !c.sentHello) { c.sentHello = true; ws.send(JSON.stringify({ t: 'hello', name, squad })); }
    });
    setTimeout(() => resolve(c), 1200);
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // A: valid squad, creates the room
  const a = await connect('Adam', valid);
  a.ws.send(JSON.stringify({ t: 'create', name: 'Adam', roomName: 'squad', squad: valid }));
  await wait(1200);
  const roomId = a.rooms[a.rooms.length - 1].id;

  // B: valid squad, joins
  const b = await connect('Friend', valid);
  b.ws.send(JSON.stringify({ t: 'join', room: roomId, name: 'Friend', squad: valid }));
  await wait(1500);

  const viewAfterB = a.rooms[a.rooms.length - 1];
  const squadOf = (view, name) => (view.players.find(p => p.name === name) || {}).squad;

  // C: garbage squads
  const junk = [
    { label: 'not-array', squad: 'hello' },
    { label: '15-items', squad: Array.from({ length: 15 }, (_, i) => mk('P' + i, 'MF', 50)) },
    { label: 'bad-pos', squad: [mk('A', 'XX', 50), mk('B', 'gk', 50)] },
    { label: 'bad-rating', squad: [mk('A', 'DF', 0), mk('B', 'DF', 100), mk('C', 'DF', 7.5), mk('D', 'DF', 55)] },
    { label: 'long-name', squad: [mk('X'.repeat(100), 'FW', 60)] },
    { label: 'null-items', squad: [null, 5, [], mk('سالم', 'GK', 40)] },
  ];
  const junkResults = [];
  for (const j of junk) {
    const c = await connect('Junk-' + j.label, j.squad);
    c.ws.send(JSON.stringify({ t: 'join', room: roomId, name: 'Junk-' + j.label, squad: j.squad }));
    await wait(900);
    const v = a.rooms[a.rooms.length - 1];
    const sq = squadOf(v, 'Junk-' + j.label);
    junkResults.push({
      label: j.label,
      stored: sq === null ? null : { count: sq.length, first: sq[0], last: sq[sq.length - 1] },
      room_still_ok: !!v && v.players.length > 0,
      errors: c.errs,
    });
    c.ws.close();
    await wait(400);
  }

  // D: no squad at all
  const d = await connect('NoSquad', undefined);
  d.ws.send(JSON.stringify({ t: 'join', room: roomId, name: 'NoSquad' }));
  await wait(1000);
  const v = a.rooms[a.rooms.length - 1];

  console.log(JSON.stringify({
    room: roomId,
    adam_squad_count: (squadOf(viewAfterB, 'Adam') || []).length,
    adam_squad_first: (squadOf(viewAfterB, 'Adam') || [])[0],
    friend_squad_count: (squadOf(viewAfterB, 'Friend') || []).length,
    friend_squad_sample: (squadOf(viewAfterB, 'Friend') || []).slice(0, 2),
    junk_results: junkResults,
    no_squad_stored: squadOf(v, 'NoSquad'),
    players_in_room_at_end: v.players.length,
  }, null, 2));
  process.exit(0);
})();
