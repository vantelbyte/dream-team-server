// اختبار الماتش ميكينج: اتصالين حقيقيين يدخلوا الطابور ويتجمعوا أوتوماتيك
// الاستخدام: node mmtest.js [url] [code]
const WebSocket = require('ws');

const URL = process.argv[2] || 'ws://localhost:8080';
const CODE = process.argv[3] || process.env.ACCESS_CODE || '';

function player(label, opts = {}) {
  const ws = new WebSocket(URL);
  const st = {
    label, ws, id: null, matched: null, kickoff: null, queueMsgs: [], states: 0, snaps: 0,
    t0: Date.now(), matchedAt: null, kickoffAt: null, errs: [], sent: 0, cancelled: false,
  };
  ws.on('open', () => {
    if (CODE) ws.send(JSON.stringify({ t: 'auth', code: CODE }));
  });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'welcome') { st.id = m.id; if (!m.locked) start(); }
    else if (m.t === 'auth_ok') start();
    else if (m.t === 'queue') {
      st.queueMsgs.push({ at: Date.now() - st.t0, ...m });
      if (m.status === 'cancelled') st.cancelled = true;
    }
    else if (m.t === 'matched') { st.matched = m; st.matchedAt = Date.now() - st.t0; }
    else if (m.t === 'kickoff') { st.kickoff = m; st.kickoffAt = Date.now() - st.t0; }
    else if (m.t === 'state') st.states++;
    else if (m.t === 'snap') st.snaps++;
    else if (m.t === 'score') st.score = { h: m.h, a: m.a };
    else if (m.t === 'fulltime') st.fulltime = { at: Date.now() - st.t0, score: m.score };
    else if (m.t === 'err') { st.errs.push(m.msg + (m.auth ? ' [auth]' : '')); }
  });
  ws.on('error', e => st.errs.push('ws: ' + e.message));

  function start() {
    const hello = { t: 'hello', name: label };
    if (opts.squad) hello.squad = opts.squad;
    ws.send(JSON.stringify(hello));
    if (opts.delayMs) setTimeout(() => ws.send(JSON.stringify({ t: 'queue', name: label, squad: opts.squad })), opts.delayMs);
    else ws.send(JSON.stringify({ t: 'queue', name: label, squad: opts.squad }));
  }

  st.input = (x, y, k) => { if (ws.readyState === 1) { ws.send(JSON.stringify({ t: 'state', x, y, vx: x, vy: y, anim: 'run', k })); st.sent++; } };
  st.score = (goal) => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'score', goal })); };
  st.cancel = () => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'queue', cancel: true })); };
  st.playbot = () => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'playbot', name: label, squad: opts.squad })); };
  st.close = () => ws.close();
  return st;
}

const wait = ms => new Promise(r => setTimeout(r, ms));
const squad = (tag) => Array.from({ length: 11 }, (_, i) => ({ n: tag + 'P' + (i + 1), p: i === 0 ? 'GK' : i < 5 ? 'DF' : i < 8 ? 'MF' : 'FW', r: 80 + i }));

async function main() {
  const mode = process.env.MM_MODE || 'pair';
  const t0 = Date.now();
  console.log('mode=' + mode + ' url=' + URL + ' locked=' + !!CODE);

  if (mode === 'authgate') {
    // من غير كود دخول: لازم الطابور يترفض
    const p = player('بدون-كود', { squad: squad('X') });
    await wait(800);
    // حتى لو بعت الطابور من غير auth، السيرفر لازم يرفض
    try { p.ws.send(JSON.stringify({ t: 'queue', name: 'بدون-كود' })); } catch (e) {}
    await wait(2000);
    console.log('errs:', JSON.stringify(p.errs), 'queueMsgs:', p.queueMsgs.length, 'matched:', !!p.matched);
    p.close(); process.exit(0);
  }

  if (mode === 'cancel') {
    const p = player('ملغي', { squad: squad('C') });
    await wait(1500);
    p.cancel();
    await wait(1500);
    console.log('cancelled:', p.cancelled, 'queueMsgs:', p.queueMsgs.map(q => q.status).join(','), 'matched:', !!p.matched);
    p.close(); process.exit(0);
  }

  if (mode === 'bot') {
    // مفيش بوت أوتوماتيك: لازم يفضل مستني بعد المهلة
    const p = player('لوحده', { squad: squad('B') });
    for (let i = 0; i < 36 && !p.kickoff; i++) await wait(500);
    console.log(JSON.stringify({
      gotMatch: !!p.kickoff, waited: p.queueMsgs.length ? p.queueMsgs[p.queueMsgs.length - 1].waited : 0,
      aiAfter: p.queueMsgs.length ? p.queueMsgs[p.queueMsgs.length - 1].aiAfter : null,
      botIn: p.queueMsgs.length ? p.queueMsgs[p.queueMsgs.length - 1].botIn : null,
      errs: p.errs,
    }, null, 1));
    p.close(); process.exit(0);
  }

  if (mode === 'ai') {
    // اللاعب بيدوس «العب ضد ذكاء اصطناعي» وهو في الطابور
    const p = player('عايز-بوت', { squad: squad('I') });
    await wait(3500);
    const beforeQueue = p.queueMsgs.length;
    p.playbot();
    for (let i = 0; i < 30 && !p.kickoff; i++) await wait(300);
    console.log(JSON.stringify({
      queueMsgsBeforePlaybot: beforeQueue,
      matchedAt: p.matchedAt, kickoffAt: p.kickoffAt,
      opponent: p.matched && p.matched.opponent, vsBot: p.matched && p.matched.vsBot,
      seconds: p.kickoff && p.kickoff.seconds, errs: p.errs,
      queueMsgsAfter: p.queueMsgs.length,
    }, null, 1));
    p.close(); process.exit(0);
  }

  // الافتراضي: اتنين لاعبين حقيقيين
  const a = player('سامح', { squad: squad('A') });
  await wait(700);
  const b = player('آدم', { squad: squad('B'), delayMs: 0 });
  for (let i = 0; i < 40 && (!a.kickoff || !b.kickoff); i++) await wait(500);

  // بعد الـkickoff: الاتنين يبعتوا حركة ٥ ثواني ونشوف الرسايل وصلت ولا لأ
  let ticks = 0;
  const iv = setInterval(() => {
    ticks++;
    a.input(Math.sin(ticks / 5), Math.cos(ticks / 7), ticks);
    b.input(Math.cos(ticks / 6), Math.sin(ticks / 4), ticks);
    if (ticks === 20) a.score('h');
  }, 100);
  await wait(5200);
  clearInterval(iv);

  const out = {
    totalMs: Date.now() - t0,
    a: { matchedAt: a.matchedAt, kickoffAt: a.kickoffAt, waitedSec: a.matched && a.matched.waitedSec, opp: a.matched && a.matched.opponent && a.matched.opponent.name, team: a.matched && a.matched.opponent && a.matched.opponent.team, statesRecv: a.states, sent: a.sent, score: a.score, errs: a.errs },
    b: { matchedAt: b.matchedAt, kickoffAt: b.kickoffAt, waitedSec: b.matched && b.matched.waitedSec, opp: b.matched && b.matched.opponent && b.matched.opponent.name, team: b.matched && b.matched.opponent && b.matched.opponent.team, statesRecv: b.states, sent: b.sent, score: b.score, errs: b.errs },
    roomId: a.matched && a.matched.room && a.matched.room.id,
    sameRoom: a.matched && b.matched && a.matched.room.id === b.matched.room.id,
    seconds: a.kickoff && a.kickoff.seconds,
    queueMsgsA: a.queueMsgs.length,
  };
  console.log(JSON.stringify(out, null, 1));

  // استنى الماتش يخلص (١٢٠ ثانية) لو مطلوب
  if (process.env.MM_WAIT_FULL === '1') {
    for (let i = 0; i < 140 && !a.fulltime; i++) await wait(1000);
    console.log('fulltime:', JSON.stringify(a.fulltime), 'states A/B:', a.states, b.states);
  }
  a.close(); b.close(); process.exit(0);
}

main();
