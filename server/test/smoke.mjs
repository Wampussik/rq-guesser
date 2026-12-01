// Прогон API на запущенном сервере (npm run dev): вход, задание дня, дуэль двух игроков до конца.
// Запуск: node test/smoke.mjs [http://127.0.0.1:8787]   — нужны DEV_LOGIN=1 и ADMIN_KEY в .dev.vars
// (ключ — из переменной окружения ADMIN_KEY или local-dev-only-admin, как в .dev.vars.example)
import assert from 'node:assert/strict';
import POOL from '../src/pool.json' with { type: 'json' };
import { unveil } from '../src/util.js';
const ADMIN_KEY = process.env.ADMIN_KEY || 'local-dev-only-admin';
// точка раунда под вуалью: снять, как это делает клиент
const open = r => ({ ...r, ...unveil(r.v) });

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const ORIGIN = 'http://127.0.0.1:8765';
const byId = new Map(POOL.map(l => [l.id, l]));

async function api(path, { token, body, method } = {}) {
  const r = await fetch(BASE + path, { method: method || (body ? 'POST' : 'GET'),
    headers: { Origin: ORIGIN, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  return { status: r.status, j, cors: r.headers.get('access-control-allow-origin') };
}
const ok = async (...a) => { const r = await api(...a); assert.equal(r.status, 200, `${a[0]}: ${r.status} ${JSON.stringify(r.j)}`); return r.j; };
const step = s => console.log('•', s);

// ---------- вход ----------
const cfg = await api('/api/config');
assert.equal(cfg.cors, ORIGIN, 'CORS для локальной страницы');
assert.equal(cfg.j.auth.dev, true, 'нужен DEV_LOGIN=1');
assert.equal(cfg.j.auth.telegram, null); assert.equal(cfg.j.auth.vk, false);
step('config: Telegram и VK не настроены, тестовый вход есть');

const tg = await api('/api/auth/telegram', { body: { id: 1, hash: 'x', auth_date: 1 } });
assert.equal(tg.status, 501); step('Telegram без секрета → 501');

const guest = await ok('/api/auth/guest', { body: {} });
assert.ok(guest.token && guest.player.guest); step(`гость: ${guest.player.name}`);
const tag = Math.random().toString(36).slice(2, 7);
const a = await ok('/api/auth/dev', { body: { name: 'Тест А ' + tag } });
const b = await ok('/api/auth/dev', { body: { name: 'Тест Б ' + tag } });
assert.ok(!a.player.guest);
const again = await ok('/api/auth/dev', { body: { name: 'тест а ' + tag } });
assert.equal(again.player.id, a.player.id, 'повторный вход — тот же профиль');
step('тестовый вход: два игрока, повторный вход в тот же профиль');

// гость привязывает вход и становится постоянным с тем же ID
const up = await ok('/api/auth/dev', { token: guest.token, body: { name: 'Бывший гость ' + tag } });
assert.equal(up.player.id, guest.player.id); assert.equal(up.player.guest, false); assert.equal(up.token, null);
step('гость → постоянный профиль, ID тот же');
assert.equal((await api('/api/me')).status, 401);
await ok('/api/me', { token: a.token, body: { name: 'Игрок А ' + tag } });
assert.equal((await api('/api/me', { token: a.token, body: { name: 'x' } })).status, 400);
step('переименование и проверка имени');
// имена уникальны без регистра, пробелов и похожих латинских букв; служебные и автоматические — нельзя
for (const nm of ['ИГРОК a ' + tag.toUpperCase(), 'игрок а' + tag, 'Admin', 'Гость 5555'])
  assert.equal((await api('/api/me', { token: b.token, body: { name: nm } })).status, 409, 'имя занято: ' + nm);
step('занятые, похожие, служебные и «гостевые» имена не дать');

// ---------- задание дня ----------
const info = await ok('/api/daily', { token: a.token });
let rd = await ok('/api/daily/round', { token: a.token, body: {} });
if (rd.done) step('задание дня уже сыграно этим профилем — пропускаю');
else {
  assert.ok(!('spot' in rd) && !('loc' in rd), 'точка раунда не уходит открытым текстом');
  rd = open(rd);
  const rd2 = open(await ok('/api/daily/round', { token: b.token, body: {} }));
  assert.deepEqual([rd.loc, rd.spot], [rd2.loc, rd2.spot], 'одинаковые раунды у всех');
  let total = 0;
  for (let i = rd.i; i < info.settings.rounds; i++) {
    const r = open(await ok('/api/daily/round', { token: a.token, body: {} }));
    assert.equal(r.i, i);
    // первый раунд — точно в точку, остальные — с промахом 30
    const g = { loc: r.loc, x: r.spot[0] + (i ? 30 : 0), y: r.spot[1] };
    const res = await ok('/api/daily/guess', { token: a.token, body: { i, guess: g } });
    if (i === 0) assert.equal(res.pts, 5000);
    total += res.pts;
    const dup = await api('/api/daily/guess', { token: a.token, body: { i, guess: g } });
    assert.equal(dup.status, 409, 'повторный ответ на тот же раунд не принимается');
  }
  const fin = await ok('/api/daily', { token: a.token });
  assert.ok(fin.run.finished); assert.equal(fin.run.total, total);
  const board = await ok('/api/daily/board', { token: a.token });
  assert.ok(board.mine.place >= 1);
  step(`задание дня: ${total} очков, место ${board.mine.place} из ${board.count}; повторы отклонены`);

  // B отвечает каждый раз ровно в точку — так отвечает только тот, кто списал: попытка уходит на проверку
  for (let i = 0; i < info.settings.rounds; i++) {
    const r = open(await ok('/api/daily/round', { token: b.token, body: {} }));
    await ok('/api/daily/guess', { token: b.token, body: { i, guess: { loc: r.loc, x: r.spot[0], y: r.spot[1] } } });
  }
  let bb = await ok('/api/daily/board', { token: b.token });
  assert.equal(bb.mine.review, 'pending'); assert.equal(bb.mine.place, null);
  assert.ok(!bb.rows.some(r => r.id === b.player.id), 'попытка на проверке не в таблице');
  assert.equal((await api('/api/admin/review')).status, 401, 'без ключа — отказ');
  const list = await ok('/api/admin/review', { token: ADMIN_KEY });
  assert.ok(list.daily.some(r => r.player_id === b.player.id));
  await ok('/api/admin/review', { token: ADMIN_KEY, body: { kind: 'daily', date: bb.date, player: b.player.id, action: 'ok' } });
  bb = await ok('/api/daily/board', { token: b.token });
  assert.ok(bb.mine.place >= 1);
  step(`задание дня «в точку»: на проверке, после «засчитать» — место ${bb.mine.place}`);
}

// ---------- дуэль ----------
const code = (await ok('/api/duel', { token: a.token, body: { settings: { rounds: 3, time: 60, hard: true } } })).code;
assert.match(code, /^[A-Z2-9]{6}$/); step(`дуэль ${code}`);

function client(token, name) {
  const c = { states: [], last: null, waiters: [] };
  c.ready = (async () => {
    const { ticket } = await ok(`/api/duel/${code}/ticket`, { token, body: {} });
    c.ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/api/duel/${code}/ws?ticket=${encodeURIComponent(ticket)}`);
    c.ws.onmessage = e => {
      const m = JSON.parse(e.data); if (m.t !== 'state') { if (m.t === 'error') console.log(name, 'ошибка', m.msg); return; }
      c.last = m; c.states.push(m);
      c.waiters = c.waiters.filter(w => !w.f(m) || (w.res(m), false));
    };
    await new Promise((res, rej) => { c.ws.onopen = res; c.ws.onerror = rej; });
  })();
  c.send = m => c.ws.send(JSON.stringify(m));
  c.until = (f, ms = 8000) => c.last && f(c.last) ? Promise.resolve(c.last)
    : new Promise((res, rej) => { const w = { f, res }; c.waiters.push(w); setTimeout(() => rej(new Error(`${name}: не дождался состояния, последнее: ${c.last?.phase} ${c.last?.i}`)), ms); });
  return c;
}
const A = client(a.token, 'A'); await A.ready;
await A.until(s => s.phase === 'lobby' && s.players.length === 1);
const B = client(b.token, 'B'); await B.ready;
await A.until(s => s.players.length === 2 && s.players.every(p => p.online));
step('оба в лобби');
B.send({ t: 'start' });   // не хозяин — игнорируется
A.send({ t: 'settings', settings: { time: 120 } });
await B.until(s => s.settings.time === 120);
A.send({ t: 'start' });
let s = await B.until(s => s.phase === 'load');
assert.equal(s.of, 3); step('хозяин начал, настройки дошли');

const sum = { A: 0, B: 0 };
for (let i = 0; i < 3; i++) {
  s = await A.until(x => x.phase === 'load' && x.i === i);
  const sb = await B.until(x => x.phase === 'load' && x.i === i);
  assert.deepEqual(unveil(s.round.v), unveil(sb.round.v), 'один и тот же раунд у обоих');
  A.send({ t: 'loaded', i }); B.send({ t: 'loaded', i });
  s = await A.until(x => x.phase === 'play' && x.i === i);
  const left = s.deadline - s.now; assert.ok(left > 115000 && left <= 120000, 'таймер 120 с');
  const rv = unveil(s.round.v), loc = byId.get(rv.loc), [x, y] = rv.spot;
  // A — точно; B — в первом раунде не та локация, дальше промах 40
  const other = POOL.find(l => l.id !== loc.id);
  A.send({ t: 'guess', i, guess: { loc: loc.id, x, y } });
  const sb2 = await B.until(x => x.phase === 'play' && x.players.find(p => p.id === a.player.id).guessed);
  assert.ok(sb2.deadline - sb2.now <= 15000, 'после первого ответа второму осталось ≤ 15 с');
  assert.equal(sb2.results.length, i, 'чужая отметка до конца раунда не видна');
  B.send({ t: 'guess', i, guess: i === 0 ? { loc: other.id, x, y } : { loc: loc.id, x: x + 40, y } });
  s = await A.until(x => x.phase === 'reveal' && x.i === i);
  const res = s.results[i];
  assert.equal(res.by[a.player.id].pts, 5000);
  if (i === 0) assert.equal(res.by[b.player.id].pts, 0);
  sum.A += res.by[a.player.id].pts; sum.B += res.by[b.player.id].pts;
  A.send({ t: 'next', i }); B.send({ t: 'next', i });
  step(`раунд ${i + 1}: A ${res.by[a.player.id].pts}, B ${res.by[b.player.id].pts}`);
}
s = await A.until(x => x.phase === 'end');
assert.equal(s.winner, a.player.id);
assert.equal(s.players.find(p => p.id === a.player.id).total, sum.A);
// A отвечал ровно в точку — дуэль на проверке, рейтинг пока не начислен
assert.equal(s.review, true); assert.equal(s.rating, null);
const before = (await ok('/api/me', { token: a.token })).player.rating;
const pend = (await ok('/api/admin/review', { token: ADMIN_KEY })).duels.find(d => d.code === code);
assert.ok(pend, 'дуэль в списке проверки');
await ok('/api/admin/review', { token: ADMIN_KEY, body: { kind: 'duel', id: pend.id, action: 'ok' } });
assert.equal((await api('/api/admin/review', { token: ADMIN_KEY, body: { kind: 'duel', id: pend.id, action: 'ok' } })).status, 409, 'второй раз не засчитывается');
const ra = (await ok('/api/me', { token: a.token })).player.rating, rb = (await ok('/api/me', { token: b.token })).player.rating;
assert.ok(ra > before && rb < 1000 && ra - before === pend.ra_after - pend.ra_before);
step(`итог: победил A (${sum.A} : ${sum.B}), дуэль на проверке; засчитана — рейтинг A ${before} → ${ra}, B → ${rb}`);

// реванш
A.send({ t: 'rematch' }); B.send({ t: 'rematch' });
s = await A.until(x => x.phase === 'load' && x.i === 0 && x.results.length === 0);
step('реванш: новая партия началась');

// переподключение: B закрывает сокет и заходит заново — видит ту же партию
B.ws.close();
await A.until(x => !x.players.find(p => p.id === b.player.id).online);
const B2 = client(b.token, 'B2'); await B2.ready;
const s2 = await B2.until(x => x.phase === 'load');
assert.deepEqual(unveil(s2.round.v), unveil(s.round.v));
step('переподключение: та же партия, тот же раунд');

// третий лишний
const c3 = await ok('/api/auth/dev', { body: { name: 'Тест В ' + tag } });
const { ticket } = await ok(`/api/duel/${code}/ticket`, { token: c3.token, body: {} });
const ws3 = new WebSocket(`${BASE.replace(/^http/, 'ws')}/api/duel/${code}/ws?ticket=${encodeURIComponent(ticket)}`);
const closed = await new Promise(res => { ws3.onclose = e => res(e.code); });
assert.equal(closed, 4403); step('третий игрок не пускается (4403)');
const bad = await new Promise(res => { const w = new WebSocket(`${BASE.replace(/^http/, 'ws')}/api/duel/${code}/ws?ticket=bad`); w.onerror = () => res('отказ'); w.onclose = () => res('отказ'); });
step('поддельный билет: ' + bad);

const top = await ok('/api/top');
assert.ok(top.rows.some(r => r.id === a.player.id)); step('рейтинг дуэлей: A в таблице');

// партия без ошибок, где оба мажут (не попадает на проверку)
async function quickGame(P, Q) {
  for (let i = 0; i < 3; i++) {
    const st = await P.until(x => x.phase === 'load' && x.i === i && x.results.length === i);
    P.send({ t: 'loaded', i }); Q.send({ t: 'loaded', i });
    await P.until(x => x.phase === 'play' && x.i === i);
    const rv = unveil(st.round.v), [x, y] = rv.spot;
    P.send({ t: 'guess', i, guess: { loc: rv.loc, x: x + 30, y } }); Q.send({ t: 'guess', i, guess: { loc: rv.loc, x: x + 50, y } });
    await P.until(x => x.phase === 'reveal' && x.i === i);
    P.send({ t: 'next', i }); Q.send({ t: 'next', i });
  }
  return P.until(x => x.phase === 'end' && x.results.length === 3);
}
// одна пара: не больше 3 рейтинговых дуэлей за сутки, дальше без рейтинга
let e = await quickGame(A, B2);   // реванш выше — вторая рейтинговая
assert.ok(e.rating && !e.unrated, 'вторая дуэль пары — рейтинговая');
A.send({ t: 'rematch' }); B2.send({ t: 'rematch' });
e = await quickGame(A, B2);
assert.ok(e.rating && !e.unrated, 'третья дуэль пары — рейтинговая');
A.send({ t: 'rematch' }); B2.send({ t: 'rematch' });
e = await quickGame(A, B2);
assert.equal(e.unrated, 'pair'); assert.equal(e.rating, null);
step('четвёртая дуэль пары за сутки — без рейтинга');

A.ws.close(); B2.ws.close();
console.log('\nВсё прошло.');
process.exit(0);
