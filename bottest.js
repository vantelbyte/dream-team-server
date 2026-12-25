// Bot test: one human vs bot, then a second human joins and the bot must stop.
const WebSocket = require('ws');
const URL = process.argv[2] || 'ws://127.0.0.1:8091';

const log = [];
function connect(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL);
    const c = { ws, name, room: null, snaps: 0, lastSnap: null, bots: null };
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', name })); resolve(c); });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'room') { c.room = m.room; c.bots = m.room.bots; }
      if (m.t === 'kickoff') { c.bots = m.room.bots; }
      if (m.t === 'snap') { c.snaps++; c.lastSnap = m; }
    });
  });
}

(async () => {
  const a = await connect('Adam');
  a.ws.send(JSON.stringify({ t: 'create', name: 'Adam', roomName: 'قصاد بوت' }));
  await new Promise(r => setTimeout(r, 800));
  const roomId = a.room.id;

  a.ws.send(JSON.stringify({ t: 'playbot' }));
  await new Promise(r => setTimeout(r, 800));

  const botAtStart = a.bots;
  const firstSnap = a.lastSnap;

  // human moves toward the ball a bit (input 10 Hz) for 15s
  const timer = setInterval(() => a.ws.send(JSON.stringify({ t: 'input', x: 1, y: 0 })), 100);
  await new Promise(r => setTimeout(r, 15000));
  clearInterval(timer);

  const scoreAfter = a.lastSnap ? a.lastSnap.s : null;
  const ballStart = firstSnap ? firstSnap.b : null;
  const ballEnd = a.lastSnap ? a.lastSnap.b : null;
  const playersInSnap = a.lastSnap ? a.lastSnap.p.length : 0;

  // second real player joins: bot must stop
  const b = await connect('Friend');
  b.ws.send(JSON.stringify({ t: 'join', room: roomId, name: 'Friend' }));
  await new Promise(r => setTimeout(r, 2500));

  const out = {
    room: roomId,
    bot_joined: botAtStart,
    ball_start: ballStart,
    ball_end: ballEnd,
    ball_moved: ballStart && ballEnd ? Math.hypot(ballEnd[0] - ballStart[0], ballEnd[1] - ballStart[1]).toFixed(1) : null,
    score_after_15s: scoreAfter,
    players_in_snapshot_with_bot: playersInSnap,
    snapshots_received: a.snaps,
    after_human_joined: { humans: b.room ? b.room.humans : null, bots: b.room ? b.room.bots : null, players: b.room ? b.room.players.map(p => p.name + (p.isBot ? '(bot)' : '')) : null },
    snapshot_after_join_players: a.lastSnap ? a.lastSnap.p.length : null,
  };
  console.log(JSON.stringify(out, null, 2));
  a.ws.terminate(); b.ws.terminate();
  process.exit(0);
})();
