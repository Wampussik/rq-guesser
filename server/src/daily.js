// Задание дня: одни и те же раунды для всех на сутки (по Москве), одна попытка на профиль.
//
// Раунды не хранятся — они выводятся из даты (зерно = SHA-256 «daily:дата:DAILY_SALT»), поэтому
// одинаковы для всех и не меняются при перезапуске сервера. DAILY_SALT задаётся секретом, чтобы раунды
// будущих дней нельзя было посчитать заранее по исходникам.
//
// Раунды выдаются по одному: следующий — только после ответа на текущий. Ответ проверяет и оценивает сервер.
// Перезагрузка страницы посреди задания вернёт тот же раунд (не новый). Времени на раунд не ограничиваем.
// В таблицу дня попадают только постоянные игроки (не гости): гостей можно наплодить сколько угодно.
// Гости играют на своём наборе раундов (другое зерно): иначе можно сыграть гостем, запомнить ответы
// и пройти задание основным профилем. Какой набор у попытки — помнит daily_runs.guest.

import { poolFor, pickRounds, rng, seedOf, judge, cleanGuess, cleanSettings, flagged } from './game.js';
import { now, dayOf, fail, veil } from './util.js';

export const DAILY = cleanSettings({ rounds: 5, hard: false, walk: true, n: '123', p: '123' });

// кэш раундов: нужны только сегодняшние и вчерашние (доигрывание после полуночи), остальное выбрасываем
const cache = new Map();
export async function dailyRounds(env, date, guest = false) {
  const key = `${date}:${guest ? 'g' : 'p'}`;
  if (!cache.has(key)) {
    for (const k of cache.keys()) if (!k.startsWith(dayOf() + ':') && !k.startsWith(yesterday() + ':')) cache.delete(k);
    cache.set(key, pickRounds(poolFor(DAILY), DAILY.rounds, rng(await seedOf(`daily:${guest ? 'guest:' : ''}${date}:${env.DAILY_SALT}`))));
  }
  return cache.get(key);
}
const yesterday = () => dayOf(now() - 86400_000);

// Дата, на которую играет клиент. Задание, начатое до полуночи по Москве, можно доиграть после неё:
// клиент присылает дату своего задания, и вчерашняя принимается, если попытка на неё уже заведена и не закончена.
// Новые попытки заводятся только на сегодня.
async function playDate(env, p, b) {
  const today = dayOf();
  if (b?.date !== yesterday()) return today;
  const r = await getRun(env, b.date, p.id);
  if (r && !r.finished) return b.date;
  fail(409, 'задание того дня уже закончилось — открой сегодняшнее');
}

const getRun = (env, date, pid) => env.DB.prepare('SELECT * FROM daily_runs WHERE date = ? AND player_id = ?').bind(date, pid).first();
const runOut = r => r && { round: r.round, total: r.total, finished: !!r.finished, review: r.review || null, log: JSON.parse(r.log) };
// в таблицу дня не попадают попытки на проверке и аннулированные
const COUNTED = "r.guest = 0 AND (r.review IS NULL OR r.review = 'ok')";

export async function dailyInfo(env, p) {
  const date = dayOf();
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM daily_runs WHERE date = ? AND finished IS NOT NULL').bind(date).first();
  return { date, settings: DAILY, ids: poolFor(DAILY).map(l => l.id), run: p ? runOut(await getRun(env, date, p.id)) : null, played: cnt.n };
}

// текущий раунд (заводит попытку при первом вызове)
export async function dailyRound(env, p, b) {
  const date = await playDate(env, p, b);
  let r = await getRun(env, date, p.id);
  if (!r) {
    await env.DB.prepare('INSERT OR IGNORE INTO daily_runs (date, player_id, round, total, log, started, guest) VALUES (?, ?, 0, 0, ?, ?, ?)').bind(date, p.id, '[]', now(), p.guest ? 1 : 0).run();
    r = await getRun(env, date, p.id);
  }
  const rounds = await dailyRounds(env, date, !!r.guest);
  if (r.finished) return { date, done: true, ...runOut(r) };
  // время выдачи раунда — для проверки скорости ответа; перезагрузка страницы его не сбрасывает
  if (!r.round_at) await env.DB.prepare('UPDATE daily_runs SET round_at = ? WHERE date = ? AND player_id = ? AND round = ? AND round_at IS NULL').bind(now(), date, p.id, r.round).run();
  const rd = rounds[r.round];
  return { date, i: r.round, of: rounds.length, v: veil({ loc: rd.loc, spot: rd.spot }), total: r.total };
}

export async function dailyGuess(env, p, b) {
  const date = await playDate(env, p, b);
  const r = await getRun(env, date, p.id) || fail(409, 'задание не начато');
  const rounds = await dailyRounds(env, date, !!r.guest);
  if (r.finished) fail(409, 'задание дня уже сыграно');
  if (+b.i !== r.round) fail(409, 'это не текущий раунд');
  const rd = rounds[r.round], g = cleanGuess(b.guess) || fail(400, 'неверная отметка');
  const res = judge(rd, g), log = JSON.parse(r.log), t = now();
  log.push({ loc: rd.loc, spot: rd.spot, guess: g, pts: res.pts, d: res.d, ms: r.round_at ? t - r.round_at : null });
  const total = r.total + res.pts, next = r.round + 1, done = next >= rounds.length;
  const review = done && !r.guest && flagged(log) ? 'pending' : null;   // гостевую попытку проверять незачем: в таблицу она не идёт
  // условие на round — защита от двойной отправки
  const u = await env.DB.prepare('UPDATE daily_runs SET round = ?, total = ?, log = ?, finished = ?, round_at = NULL, review = ? WHERE date = ? AND player_id = ? AND round = ?')
    .bind(next, total, JSON.stringify(log), done ? t : null, review, date, p.id, r.round).run();
  if (!u.meta.changes) fail(409, 'ответ уже принят');
  return { date, i: r.round, ...res, loc: rd.loc, spot: rd.spot, total, done, review };
}

export async function dailyBoard(env, p, date) {
  date = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : dayOf();
  const top = await env.DB.prepare(`SELECT p.id, p.name, r.total, r.finished - r.started AS ms FROM daily_runs r JOIN players p ON p.id = r.player_id
    WHERE r.date = ? AND r.finished IS NOT NULL AND p.guest = 0 AND ${COUNTED} ORDER BY r.total DESC, ms ASC LIMIT 100`).bind(date).all();
  const rows = top.results.map((x, i) => ({ place: i + 1, id: x.id, name: x.name, total: x.total, ms: x.ms }));
  let mine = null;
  if (p) {
    const r = await getRun(env, date, p.id);
    if (r?.finished) {
      const ms = r.finished - r.started;
      const better = await env.DB.prepare(`SELECT COUNT(*) AS n FROM daily_runs r JOIN players p ON p.id = r.player_id
        WHERE r.date = ? AND r.finished IS NOT NULL AND p.guest = 0 AND ${COUNTED} AND (r.total > ? OR (r.total = ? AND r.finished - r.started < ?))`).bind(date, r.total, r.total, ms).first();
      const counted = !r.guest && (!r.review || r.review === 'ok');
      mine = { place: p.guest || !counted ? null : better.n + 1, total: r.total, ms, guest: !!(p.guest || r.guest), review: r.review || null };
    }
  }
  const all = await env.DB.prepare(`SELECT COUNT(*) AS n FROM daily_runs r JOIN players p ON p.id = r.player_id WHERE r.date = ? AND r.finished IS NOT NULL AND p.guest = 0 AND ${COUNTED}`).bind(date).first();
  return { date, rows, mine, count: all.n };
}
