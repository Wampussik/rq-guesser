// Игроки и вход.
//
// Сессия — случайный токен (32 байта); в D1 лежит только его SHA-256. Клиент хранит токен в localStorage
// и шлёт в заголовке Authorization: Bearer … (без cookie — значит, без CSRF).
//
// Способы входа:
//  - гость: профиль без привязки, сразу играть. Позже вход через Telegram/VK превращает этот же профиль
//    в постоянный (история и рейтинг сохраняются). В таблицах дня и рейтинга гостей нет;
//  - бот Telegram (tgbot.js): ссылка t.me/<бот>?start=… и кнопка подтверждения в чате — основной способ;
//  - Telegram Login Widget: данные виджета проверяются подписью HMAC-SHA256 с ключом SHA-256(токена бота)
//    (core.telegram.org/widgets/login). Нужны секрет TG_BOT_TOKEN и переменная TG_BOT_NAME;
//  - VK ID: OAuth 2.1 с PKCE (S256), обмен кода на сервере. Нужны VK_APP_ID, секрет VK_CLIENT_SECRET (если
//    приложение его требует) и VK_REDIRECT_URI. Адреса VK ID ниже — сверить с документацией id.vk.com при подключении;
//  - тестовый вход по нику: только при DEV_LOGIN = "1" (локально, в .dev.vars), на сайте выключен.
// Пока секреты не заданы, Telegram и VK отвечают 501 «не настроено», а клиент показывает их неактивными.
//
// Привязка: если вход через провайдера выполнен с действующей сессией, новый способ привязывается к текущему
// профилю (гость становится постоянным игроком). Способ, уже привязанный к другому профилю, — ошибка 409.

import { now, randToken, sha256hex, sha256, hmac, hex, same, cleanName, nameKey, fail, b64u } from './util.js';

const SESSION_DAYS = 180;
const VK = { authorize: 'https://id.vk.com/authorize', token: 'https://id.vk.com/oauth2/auth', userInfo: 'https://id.vk.com/oauth2/user_info' };

// telegramId — числовой ID бота (часть токена до «:», публичная): по нему клиент открывает окно входа
// Telegram.Login.auth со своей кнопкой, а не рисует виджет telegram.org
export const providers = env => ({
  telegram: env.TG_BOT_TOKEN && env.TG_BOT_NAME ? env.TG_BOT_NAME : null,
  telegramId: env.TG_BOT_TOKEN && env.TG_BOT_NAME ? (/^(\d+):/.exec(env.TG_BOT_TOKEN) || [])[1] || null : null,
  vk: !!(env.VK_APP_ID && env.VK_REDIRECT_URI),
  dev: env.DEV_LOGIN === '1',
  guest: true,
});

const publicPlayer = p => p && { id: p.id, name: p.name, guest: !!p.guest, rating: p.rating, duels: p.duels, wins: p.wins, created: p.created };

// игрок по заголовку Authorization; null — нет или токен не действует
export async function sessionPlayer(env, req) {
  const m = /^Bearer ([\w-]{20,100})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const h = await sha256hex(m[1]);
  const p = await env.DB.prepare(`SELECT p.*, s.created AS s_created FROM sessions s JOIN players p ON p.id = s.player_id WHERE s.token_hash = ?`).bind(h).first();
  if (!p) return null;
  if (p.s_created < now() - SESSION_DAYS * 86400_000) { await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(h).run(); return null; }
  return p;
}
export async function needPlayer(env, req) {
  return (await sessionPlayer(env, req)) || fail(401, 'нужно войти');
}

async function newSession(env, playerId) {
  const token = randToken();
  await env.DB.prepare('INSERT INTO sessions (token_hash, player_id, created) VALUES (?, ?, ?)').bind(await sha256hex(token), playerId, now()).run();
  return token;
}
async function createPlayer(env, name, guest) {
  const r = await env.DB.prepare('INSERT INTO players (name, guest, created) VALUES (?, ?, ?) RETURNING *').bind(name, guest ? 1 : 0, now()).first();
  return r;
}
// Имена уникальны по ключу nameKey (util.js): players.name_key с уникальным индексом. У автоматических имён
// («Гость 1234», «Игрок 1234») ключа нет — они могут повторяться, а выбрать такое имя самому нельзя,
// как и служебные слова из RESERVED.
const AUTO = /^(гость|игрок)[\diзбо]*$/;   // цифры в ключе частично стали буквами: 1 → i, 3 → з, 6 → б, 0 → о
const RESERVED = new Set(['admin', 'administrator', 'админ', 'администратор', 'moderator', 'модератор', 'support', 'поддержка',
  'rqguesser', 'rqgeoguesser', 'royalquest'].map(nameKey));
// чем плохо имя для профиля selfId (null — можно брать)
export async function nameProblem(env, name, selfId = 0) {
  const k = nameKey(name);
  if (k.length < 2) return 'в имени нужны хотя бы две буквы или цифры';
  if (AUTO.test(k) || RESERVED.has(k)) return 'это имя занято';
  const row = await env.DB.prepare('SELECT id FROM players WHERE name_key = ? AND id != ?').bind(k, selfId).first();
  return row ? 'это имя уже занято (или очень похожее)' : null;
}

const getPlayer = (env, id) => env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(id).first();

export async function me(env, p) {
  const ids = await env.DB.prepare('SELECT provider, name FROM identities WHERE player_id = ?').bind(p.id).all();
  return { player: publicPlayer(p), links: ids.results.map(r => ({ provider: r.provider, name: r.name })) };
}

export async function guestLogin(env) {
  const p = await createPlayer(env, `Гость ${1000 + Math.floor(Math.random() * 9000)}`, true);
  return { token: await newSession(env, p.id), ...(await me(env, p)) };
}

// вход или привязка через провайдера: (provider, sub) — внешний ID, name — имя оттуда
async function providerLogin(env, current, provider, sub, name) {
  sub = String(sub);
  const id = await env.DB.prepare('SELECT player_id FROM identities WHERE provider = ? AND sub = ?').bind(provider, sub).first();
  let p;
  if (id) {
    if (current && !current.guest && current.id !== id.player_id) fail(409, 'этот вход уже привязан к другому профилю');
    p = await getPlayer(env, id.player_id);
  } else {
    // новый профиль и способ входа создаются одним пакетом (атомарно): при двух одновременных первых входах
    // (двойной клик, две вкладки) второй пакет откатывается целиком и не оставляет пустого профиля
    const nm = String(name || '').slice(0, 64);
    try {
      if (current) {
        await env.DB.batch([
          env.DB.prepare('INSERT INTO identities (provider, sub, player_id, name, created) VALUES (?, ?, ?, ?, ?)').bind(provider, sub, current.id, nm, now()),
          env.DB.prepare('UPDATE players SET guest = 0 WHERE id = ?').bind(current.id),
        ]);
        p = await getPlayer(env, current.id);
      } else {
        // имя из Telegram/VK — если свободно; иначе автоматическое (игрок сменит его в профиле)
        let own = cleanName(name);
        if (own && await nameProblem(env, own)) own = null;
        const [r] = await env.DB.batch([
          env.DB.prepare('INSERT INTO players (name, name_key, guest, created) VALUES (?, ?, 0, ?) RETURNING id')
            .bind(own || `Игрок ${1000 + Math.floor(Math.random() * 9000)}`, own ? nameKey(own) : null, now()),
          env.DB.prepare('INSERT INTO identities (provider, sub, player_id, name, created) VALUES (?, ?, last_insert_rowid(), ?, ?)').bind(provider, sub, nm, now()),
        ]);
        p = await getPlayer(env, r.results[0].id);
      }
    } catch (e) {
      // тот же вход только что создан параллельным запросом — берём его профиль
      const again = await env.DB.prepare('SELECT player_id FROM identities WHERE provider = ? AND sub = ?').bind(provider, sub).first();
      if (!again) throw e;
      if (current && !current.guest && current.id !== again.player_id) fail(409, 'этот вход уже привязан к другому профилю');
      p = await getPlayer(env, again.player_id);
    }
  }
  // сессия та же, если игрок не сменился; иначе новая
  const token = current && current.id === p.id ? null : await newSession(env, p.id);
  return { token, ...(await me(env, p)) };
}

export async function devLogin(env, current, b) {
  if (env.DEV_LOGIN !== '1') fail(404, 'нет такого адреса');
  const name = cleanName(b.name) || fail(400, 'имя: от 2 до 24 символов');
  return providerLogin(env, current, 'dev', name.toLowerCase(), name);
}

// Telegram Login Widget: hash = HMAC-SHA256(data_check_string, SHA-256(bot_token)), строки key=value по алфавиту через \n
export async function telegramLogin(env, current, b) {
  if (!env.TG_BOT_TOKEN) fail(501, 'вход через Telegram ещё не настроен');
  const data = {};
  for (const k of ['id', 'first_name', 'last_name', 'username', 'photo_url', 'auth_date']) if (b[k] !== undefined && b[k] !== null) data[k] = String(b[k]);
  const check = Object.keys(data).sort().map(k => `${k}=${data[k]}`).join('\n');
  const sig = hex(await hmac(new Uint8Array(await sha256(env.TG_BOT_TOKEN)), check));
  if (!data.id || !same(sig, String(b.hash || ''))) fail(401, 'подпись Telegram не сходится');
  if (now() / 1000 - +data.auth_date > 86400) fail(401, 'данные Telegram устарели, войди ещё раз');
  const name = [data.first_name, data.last_name].filter(Boolean).join(' ') || data.username;
  return providerLogin(env, current, 'telegram', data.id, name);
}

// ---------- VK ID ----------
// 1) POST /api/auth/vk/start { return } → { url }: state и code_verifier запоминаются в D1 на 10 минут,
//    вместе с текущим игроком (для привязки) и адресом, куда вернуть;
// 2) VK возвращает на VK_REDIRECT_URI = …/api/auth/vk/callback?code&state&device_id;
// 3) сервер меняет код на access_token, берёт профиль и отправляет на страницу игры с #rq_token=… (фрагмент
//    не уходит на сервер и в логи). Ошибка — #rq_auth_error=….
export async function vkStart(env, current, b, allowedReturn) {
  if (!providers(env).vk) fail(501, 'вход через VK ID ещё не настроен');
  const ret = String(b.return || ''); if (!allowedReturn(ret)) fail(400, 'недопустимый адрес возврата');
  const state = randToken(24), verifier = randToken(48), challenge = b64u(await sha256(verifier));
  await env.DB.prepare('DELETE FROM oauth_states WHERE created < ?').bind(now() - 600_000).run();
  await env.DB.prepare('INSERT INTO oauth_states (state, verifier, return_to, link_player, created) VALUES (?, ?, ?, ?, ?)')
    .bind(state, verifier, ret, current?.id ?? null, now()).run();
  const q = new URLSearchParams({ response_type: 'code', client_id: env.VK_APP_ID, redirect_uri: env.VK_REDIRECT_URI, state,
    code_challenge: challenge, code_challenge_method: 'S256', scope: 'vkid.personal_info' });
  return { url: `${VK.authorize}?${q}` };
}
export async function vkCallback(env, url) {
  const st = url.searchParams.get('state') || '';
  const row = await env.DB.prepare('SELECT * FROM oauth_states WHERE state = ?').bind(st).first();
  if (!row) return { redirect: null, error: 'вход устарел, попробуй ещё раз' };
  await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(st).run();
  const back = (frag) => ({ redirect: `${row.return_to.split('#')[0]}#${frag}` });
  try {
    if (row.created < now() - 600_000) fail(400, 'вход устарел, попробуй ещё раз');
    const code = url.searchParams.get('code'), device = url.searchParams.get('device_id');
    if (!code) fail(400, url.searchParams.get('error_description') || 'VK не вернул код');
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: row.verifier, client_id: env.VK_APP_ID,
      redirect_uri: env.VK_REDIRECT_URI, state: st, ...(device ? { device_id: device } : {}), ...(env.VK_CLIENT_SECRET ? { client_secret: env.VK_CLIENT_SECRET } : {}) });
    const t = await (await fetch(VK.token, { method: 'POST', body: form })).json();
    if (!t.access_token) fail(401, t.error_description || t.error || 'VK не выдал токен');
    const u = await (await fetch(VK.userInfo, { method: 'POST', body: new URLSearchParams({ client_id: env.VK_APP_ID, access_token: t.access_token }) })).json();
    const user = u.user || {}, sub = user.user_id || t.user_id;
    if (!sub) fail(401, 'VK не вернул профиль');
    const current = row.link_player ? await getPlayer(env, row.link_player) : null;
    const r = await providerLogin(env, current, 'vk', sub, [user.first_name, user.last_name].filter(Boolean).join(' '));
    return back(r.token ? `rq_token=${r.token}` : 'rq_linked=vk');
  } catch (e) {
    return back(`rq_auth_error=${encodeURIComponent(e.message || 'ошибка входа')}`);
  }
}

export async function logout(env, req) {
  const m = /^Bearer ([\w-]{20,100})$/.exec(req.headers.get('Authorization') || '');
  if (m) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256hex(m[1])).run();
  return { ok: true };
}

export async function rename(env, p, b) {
  const name = cleanName(b.name) || fail(400, 'имя: от 2 до 24 символов');
  const bad = await nameProblem(env, name, p.id); if (bad) fail(409, bad);
  try { await env.DB.prepare('UPDATE players SET name = ?, name_key = ? WHERE id = ?').bind(name, nameKey(name), p.id).run(); }
  catch { fail(409, 'это имя уже занято (или очень похожее)'); }   // то же имя только что занял другой (уникальный индекс)
  return me(env, { ...p, name });
}
export { publicPlayer, getPlayer, providerLogin };
