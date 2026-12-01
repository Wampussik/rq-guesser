// Вход через бота Telegram — без окна oauth.telegram.org и без ввода номера телефона.
//
// 1) POST /api/auth/tgbot/start → { url, poll }: сайт открывает url = t.me/<бот>?start=<code> (приложение Telegram
//    или web.telegram.org) и раз в пару секунд спрашивает POST /api/auth/tgbot/poll { poll };
// 2) Telegram присылает на webhook /api/tg/webhook сообщение «/start <code>» — бот отвечает кнопками
//    «Подтвердить вход» / «Это не я». Подтверждение обязательно: иначе чужую ссылку входа можно подсунуть
//    в чат, и человек, нажавший «Начать», впустил бы на сайт под своим именем того, кто ссылку создал;
// 3) кнопка подтверждения записывает в заявку Telegram ID нажавшего; следующий poll выдаёт сессию
//    (тот же способ входа 'telegram', что у виджета, — профиль один и тот же).
// Заявка живёт 5 минут и срабатывает один раз. Webhook проверяется заголовком X-Telegram-Bot-Api-Secret-Token:
// секрет выводится из токена бота (HMAC), отдельный секрет заводить не нужно.
// Подключение webhook — POST /api/admin/tg-webhook с ключом ADMIN_KEY (один раз после выкладки и при смене адреса).

import { now, randToken, sha256hex, hmac, hex, same, fail } from './util.js';
import { providerLogin, getPlayer } from './auth.js';

const TTL = 5 * 60_000;
const SITE_NAME = 'RQ GeoGuesser';

const site = env => String(env.ALLOWED_ORIGINS || '').split(',')[0].trim();
const hookSecret = async env => hex(await hmac(env.TG_BOT_TOKEN, 'rq-guesser webhook'));
const enabled = env => !!(env.TG_BOT_TOKEN && env.TG_BOT_NAME);

async function tg(env, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.warn('telegram', method, r.status, j.description);
  return j;
}

export async function tgBotStart(env, current) {
  if (!enabled(env)) fail(501, 'вход через Telegram ещё не настроен');
  const code = randToken(18), poll = randToken(32);   // code — 24 знака [A-Za-z0-9_-], годится для ?start=
  await env.DB.batch([
    env.DB.prepare('DELETE FROM tg_logins WHERE created < ?').bind(now() - 2 * TTL),
    env.DB.prepare('INSERT INTO tg_logins (code, poll_hash, link_player, created) VALUES (?, ?, ?, ?)')
      .bind(code, await sha256hex(poll), current?.id ?? null, now()),
  ]);
  return { url: `https://t.me/${env.TG_BOT_NAME}?start=${code}`, poll, ttl: TTL };
}

export async function tgBotPoll(env, b) {
  if (!enabled(env)) fail(501, 'вход через Telegram ещё не настроен');
  const h = await sha256hex(String(b.poll || ''));
  const row = await env.DB.prepare('SELECT * FROM tg_logins WHERE poll_hash = ?').bind(h).first();
  if (!row || row.created < now() - TTL) fail(410, 'время на вход вышло — нажми «Войти через Telegram» ещё раз');
  if (row.status === 'wait') return { wait: true };
  // заявка одноразовая: удаляем до выдачи сессии; если её уже забрал параллельный запрос — changes = 0
  const del = await env.DB.prepare('DELETE FROM tg_logins WHERE poll_hash = ?').bind(h).run();
  if (!del.meta.changes) fail(410, 'вход уже выполнен');
  if (row.status !== 'ok') fail(403, 'вход отклонён в Telegram');
  const current = row.link_player ? await getPlayer(env, row.link_player) : null;
  return providerLogin(env, current, 'telegram', row.tg_id, row.tg_name);
}

// ---------- webhook ----------
export async function tgWebhook(env, req) {
  if (!enabled(env) || !same(req.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', await hookSecret(env))) fail(404, 'нет такого адреса');
  let u; try { u = await req.json(); } catch { return { ok: true }; }
  // ошибки внутри не возвращаем Telegram: иначе он будет повторять то же сообщение
  try {
    if (u.message) await onMessage(env, u.message);
    else if (u.callback_query) await onButton(env, u.callback_query);
  } catch (e) { console.error(e); }
  return { ok: true };
}

const fullName = f => [f.first_name, f.last_name].filter(Boolean).join(' ') || f.username || '';

async function onMessage(env, m) {
  if (m.chat?.type !== 'private') return;
  const say = (text, extra = {}) => tg(env, 'sendMessage', { chat_id: m.chat.id, text, link_preview_options: { is_disabled: true }, ...extra });
  const code = (/^\/start\s+([\w-]{8,64})$/.exec(m.text || '') || [])[1];
  if (!code) return say(`Это бот для входа в ${SITE_NAME}: ${site(env)}\n\nНа сайте нажми «Войти через Telegram» — сюда придёт кнопка подтверждения.`);
  const row = await env.DB.prepare('SELECT status, created FROM tg_logins WHERE code = ?').bind(code).first();
  if (!row || row.status !== 'wait' || row.created < now() - TTL)
    return say('Эта ссылка для входа устарела или уже использована. Нажми «Войти через Telegram» на сайте ещё раз.');
  return say(`Вход в ${SITE_NAME} (${site(env)}) под именем «${fullName(m.from)}».\n\nПодтверждай, только если сам только что нажал «Войти через Telegram» на этом сайте.`
    + '\n\n⚠️ Если эту ссылку тебе кто-то прислал — нажми «Это не я»: подтвердив, ты впустишь его в свой профиль.', {
    reply_markup: { inline_keyboard: [[{ text: 'Подтвердить вход', callback_data: `ok:${code}` }, { text: 'Это не я', callback_data: `no:${code}` }]] } });
}

async function onButton(env, q) {
  const [, act, code] = /^(ok|no):([\w-]{8,64})$/.exec(q.data || '') || [];
  const done = text => Promise.all([
    tg(env, 'answerCallbackQuery', { callback_query_id: q.id }),
    q.message && tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text }),
  ]);
  if (!act || q.message?.chat?.type !== 'private') return tg(env, 'answerCallbackQuery', { callback_query_id: q.id });
  const r = await env.DB.prepare(`UPDATE tg_logins SET status = ?, tg_id = ?, tg_name = ? WHERE code = ? AND status = 'wait' AND created >= ?`)
    .bind(act, String(q.from.id), fullName(q.from).slice(0, 64), code, now() - TTL).run();
  if (!r.meta.changes) return done('Эта ссылка для входа устарела или уже использована. Нажми «Войти через Telegram» на сайте ещё раз.');
  return done(act === 'ok' ? `✅ Готово! Возвращайся на сайт — вход выполнится сам.\n${site(env)}` : 'Вход отменён. Если это был не ты — ничего делать не нужно.');
}

// подключить webhook бота к этому серверу (вызывает админ: POST /api/admin/tg-webhook)
export async function tgSetWebhook(env, origin) {
  if (!enabled(env)) fail(501, 'не задан TG_BOT_TOKEN или TG_BOT_NAME');
  const r = await tg(env, 'setWebhook', { url: `${origin}/api/tg/webhook`, secret_token: await hookSecret(env),
    allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  if (!r.ok) fail(502, 'Telegram: ' + (r.description || 'ошибка'));
  const info = await tg(env, 'getWebhookInfo', {});
  return { ok: true, url: info.result?.url, pending: info.result?.pending_update_count };
}
