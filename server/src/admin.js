// Проверка партий, похожих на списанные (game.js, suspicious). Доступ — по секрету ADMIN_KEY
// (npx wrangler secret put ADMIN_KEY), заголовок Authorization: Bearer <ключ>. Пока ключ не задан — 404.
// Страница проверки — GET /api/admin (admin-page.js): ключ вводится один раз и хранится в браузере.
//
// Решения:
//  - ok:    задание дня попадает в таблицу; дуэль — начисляется рейтинг, посчитанный в момент окончания;
//  - annul: задание дня остаётся вне таблицы; дуэль — рейтинг не меняется (счёт и победа в профиле остаются).
import { same, fail, now } from './util.js';
import { SUS } from './game.js';

export function needAdmin(env, req) {
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  if (!env.ADMIN_KEY) fail(404, 'нет такого адреса');
  if (!m || !same(m[1], env.ADMIN_KEY)) fail(401, 'неверный ключ');
}

export async function reviewList(env) {
  const daily = await env.DB.prepare(`SELECT r.date, r.player_id, p.name, r.total, r.started, r.finished, r.log FROM daily_runs r
    JOIN players p ON p.id = r.player_id WHERE r.review = 'pending' ORDER BY r.finished DESC LIMIT 200`).all();
  const duels = await env.DB.prepare(`SELECT d.id, d.code, d.a, d.b, pa.name AS name_a, pb.name AS name_b, d.score_a, d.score_b, d.winner, d.finished,
    d.ra_before, d.rb_before, d.ra_after, d.rb_after, d.log FROM duels d JOIN players pa ON pa.id = d.a JOIN players pb ON pb.id = d.b
    WHERE d.review = 'pending' ORDER BY d.finished DESC LIMIT 200`).all();
  return {
    rules: SUS,
    daily: daily.results.map(r => ({ ...r, log: JSON.parse(r.log) })),
    duels: duels.results.map(r => ({ ...r, log: JSON.parse(r.log) })),
  };
}

export async function reviewDecide(env, b) {
  const ok = b.action === 'ok';
  if (!ok && b.action !== 'annul') fail(400, 'action: ok или annul');
  const mark = ok ? 'ok' : 'annulled';
  if (b.kind === 'daily') {
    const u = await env.DB.prepare(`UPDATE daily_runs SET review = ? WHERE date = ? AND player_id = ? AND review = 'pending'`).bind(mark, String(b.date), +b.player).run();
    if (!u.meta.changes) fail(409, 'уже решено или не найдено');
    return { ok: true };
  }
  if (b.kind === 'duel') {
    const d = await env.DB.prepare(`SELECT * FROM duels WHERE id = ? AND review = 'pending'`).bind(+b.id).first() || fail(409, 'уже решено или не найдено');
    // пакет атомарный; рейтинг меняется только пока дуэль ещё 'pending' — двойное «засчитать» не начислит дважды
    const st = [];
    if (ok && d.rated) for (const [id, delta] of [[d.a, d.ra_after - d.ra_before], [d.b, d.rb_after - d.rb_before]])
      st.push(env.DB.prepare(`UPDATE players SET rating = rating + ?, rated_duels = rated_duels + 1 WHERE id = ?
        AND (SELECT review FROM duels WHERE id = ?) = 'pending'`).bind(delta, id, d.id));
    st.push(env.DB.prepare(`UPDATE duels SET review = ? WHERE id = ? AND review = 'pending'`).bind(mark, d.id));
    const res = await env.DB.batch(st);
    if (!res.at(-1).meta.changes) fail(409, 'уже решено');
    return { ok: true, at: now() };
  }
  fail(400, 'kind: daily или duel');
}
