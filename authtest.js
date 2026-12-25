// Auth gate test: no code / wrong code / right code, then bot.
const WebSocket = require('ws');
const URL = process.argv[2];
const CODE = process.argv[3];

function open() {
  return new Promise(res => {
    const ws = new WebSocket(URL);
    const state = { ws, msgs: [], welcome: null, closed: false };
    ws.on('open', () => res(state));
    ws.on('message', raw => { try { state.msgs.push(JSON.parse(raw)); } catch (e) {} });
    ws.on('close', () => { state.closed = true; });
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 1) no code, try to create a room
  const a = await open();
  await wait(300);
  a.ws.send(JSON.stringify({ t: 'create', name: 'NoCode' }));
  await wait(800);
  const rejected = a.msgs.filter(m => m.t === 'err').map(m => m.msg);
  const welcomeLocked = a.msgs.find(m => m.t === 'welcome') || {};

  // 2) wrong codes until the server hangs up
  const b = await open();
  await wait(300);
  for (let i = 0; i < 6; i++) { b.ws.send(JSON.stringify({ t: 'auth', code: 'WRONG' + i })); await wait(700); }
  const bErrors = b.msgs.filter(m => m.t === 'err').length;
  const bClosed = b.closed;

  // 3) right code, then create a room and start vs bot
  const c = await open();
  await wait(300);
  c.ws.send(JSON.stringify({ t: 'auth', code: CODE }));
  await wait(800);
  const okMsg = c.msgs.find(m => m.t === 'auth_ok');
  c.ws.send(JSON.stringify({ t: 'create', name: 'Adam', roomName: 'auth test' }));
  await wait(800);
  const roomMsg = c.msgs.filter(m => m.t === 'room').pop();
  c.ws.send(JSON.stringify({ t: 'playbot' }));
  await wait(1200);
  const kick = c.msgs.filter(m => m.t === 'kickoff').pop();
  const snaps = c.msgs.filter(m => m.t === 'snap').length;

  console.log(JSON.stringify({
    welcome_locked: welcomeLocked.locked,
    welcome_authed: welcomeLocked.authed,
    rooms_visible_before_auth: (welcomeLocked.rooms || []).length,
    no_code_create_rejected: rejected,
    wrong_code_errors: bErrors,
    wrong_code_connection_closed: bClosed,
    right_code_ok: !!okMsg,
    room_created: roomMsg ? roomMsg.room.id : null,
    bot_kickoff: kick ? { bots: kick.room.bots, vsBot: !!kick.vsBot } : null,
    snapshots_after_bot: snaps,
  }, null, 2));
  process.exit(0);
})();
