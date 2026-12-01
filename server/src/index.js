// Геогессер целиком — один Cloudflare Worker: статику сайта вместе с файлами локаций (dist/site) раздаёт сам
// Cloudflare (см. [assets] в wrangler.toml), этот код — только API под /api/. Описание — server/README.md.

import { json, body, fail, HttpError, corsHeaders, signTicket, readTicket, now } from './util.js';
import { providers, sessionPlayer, needPlayer, me, guestLogin, devLogin, telegramLogin, vkStart, vkCallback, logout, rename, publicPlayer } from './auth.js';
import { dailyInfo, dailyRound, dailyGuess, dailyBoard } from './daily.js';
import { cleanSettings, poolFor } from './game.js';
import { needAdmin, reviewList, reviewDecide } from './admin.js';
import { ADMIN_PAGE } from './admin-page.js';
import { tgBotStart, tgBotPoll, tgWebhook, tgSetWebhook } from './tgbot.js';
export { DuelRoom } from './duel.js';

const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // без 0/O, 1/I
const newCode = () => [...crypto.getRandomValues(new Uint8Array(6))].map(b => CODE_ABC[b % CODE_ABC.length]).join('');
const room = (env, code) => env.DUEL.get(env.DUEL.idFromName(code));
const okCode = c => /^[A-Z2-9]{6}$/.test(c || '');

// адрес возврата после VK ID: только страницы с разрешённых источников
const allowedReturn = env => u => { try { return String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).includes(new URL(u).origin); } catch { return false; } };

// Ограничение частоты с одного IP (привязки RL_API и RL_STRICT в wrangler.toml). Без него скрипт, создающий гостей
// или заявки на вход, за минуты съест бесплатные лимиты D1 и Workers — и API ляжет у всех.
// Webhook Telegram не ограничиваем: он приходит с адресов Telegram и проверяется секретом.
const STRICT = new Set(['/api/auth/guest', '/api/auth/dev', '/api/auth/telegram', '/api/auth/tgbot/start', '/api/auth/vk/start', '/api/duel']);
async function limit(env, req, p) {
  if (p === '/api/tg/webhook') return;
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  const over = async (rl, key) => rl && !(await rl.limit({ key })).success;
  if (await over(env.RL_API, ip) || (req.method === 'POST' && STRICT.has(p) && await over(env.RL_STRICT, `${p}:${ip}`)))
    fail(429, 'слишком много запросов — подожди минуту');
}

async function route(req, env, url) {
  const p = url.pathname, M = req.method, GET = M === 'GET', POST = M === 'POST';
  await limit(env, req, p);
  const player = () => needPlayer(env, req), maybe = () => sessionPlayer(env, req);

  if (GET && p === '/api/config') return { auth: providers(env), version: 1 };
  if (GET && p === '/api/health') return { ok: true, now: now() };

  // ---------- вход ----------
  if (POST && p === '/api/auth/guest') return guestLogin(env);
  if (POST && p === '/api/auth/dev') return devLogin(env, await maybe(), await body(req));
  if (POST && p === '/api/auth/telegram') return telegramLogin(env, await maybe(), await body(req));
  if (POST && p === '/api/auth/tgbot/start') return tgBotStart(env, await maybe());
  if (POST && p === '/api/auth/tgbot/poll') return tgBotPoll(env, await body(req));
  if (POST && p === '/api/tg/webhook') return tgWebhook(env, req);
  if (POST && p === '/api/auth/vk/start') return vkStart(env, await maybe(), await body(req), allowedReturn(env));
  if (GET && p === '/api/auth/vk/callback') {
    const r = await vkCallback(env, url);
    return r.redirect ? Response.redirect(r.redirect, 302) : new Response(r.error, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (POST && p === '/api/auth/logout') return logout(env, req);
  if (GET && p === '/api/me') return me(env, await player());
  if (POST && p === '/api/me') return rename(env, await player(), await body(req));

  // ---------- задание дня ----------
  if (GET && p === '/api/daily') return dailyInfo(env, await maybe());
  if (POST && p === '/api/daily/round') return dailyRound(env, await player(), await body(req));
  if (POST && p === '/api/daily/guess') return dailyGuess(env, await player(), await body(req));
  if (GET && p === '/api/daily/board') return dailyBoard(env, await maybe(), url.searchParams.get('date'));

  // ---------- рейтинг дуэлей: только постоянные игроки, сыгравшие хотя бы одну рейтинговую дуэль ----------
  if (GET && p === '/api/top') {
    const r = await env.DB.prepare('SELECT * FROM players WHERE guest = 0 AND rated_duels > 0 ORDER BY rating DESC, wins DESC LIMIT 100').all();
    return { rows: r.results.map((x, i) => ({ place: i + 1, ...publicPlayer(x) })) };
  }

  // ---------- проверка партий (admin.js) ----------
  if (GET && p === '/api/admin') {
    if (!env.ADMIN_KEY) fail(404, 'нет такого адреса');
    return new Response(ADMIN_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" } });
  }
  if (GET && p === '/api/admin/review') { needAdmin(env, req); return reviewList(env); }
  if (POST && p === '/api/admin/review') { needAdmin(env, req); return reviewDecide(env, await body(req)); }
  if (POST && p === '/api/admin/tg-webhook') { needAdmin(env, req); return tgSetWebhook(env, url.origin); }

  // ---------- дуэли ----------
  if (POST && p === '/api/duel') {
    const pl = await player(), b = await body(req), settings = cleanSettings(b.settings);
    if (!poolFor(settings).length) fail(400, 'под эти настройки не подходит ни одна локация');
    for (let k = 0; k < 5; k++) {
      const code = newCode();
      const r = await room(env, code).fetch('https://room/init', { method: 'POST',
        body: JSON.stringify({ code, settings, player: { id: pl.id, name: pl.name, guest: !!pl.guest, rating: pl.rating } }) });
      if (r.ok) return { code };
    }
    fail(500, 'не удалось создать комнату');
  }
  let m;
  if (GET && (m = /^\/api\/duel\/([A-Z2-9]{6})$/.exec(p))) {
    const r = await (await room(env, m[1]).fetch('https://room/info')).json();
    return r || fail(404, 'комната не найдена');
  }
  // билет на подключение к комнате: WebSocket из браузера не может передать заголовок Authorization
  if (POST && (m = /^\/api\/duel\/([A-Z2-9]{6})\/ticket$/.exec(p))) {
    const pl = await player();
    return { ticket: await signTicket(env.TICKET_SECRET, { code: m[1], id: pl.id, name: pl.name, guest: !!pl.guest, rating: pl.rating, exp: now() + 60_000 }) };
  }
  if (GET && (m = /^\/api\/duel\/([A-Z2-9]{6})\/ws$/.exec(p))) {
    const t = await readTicket(env.TICKET_SECRET, url.searchParams.get('ticket'));
    if (!t || t.code !== m[1] || !okCode(t.code)) fail(401, 'билет не подходит');
    const h = new Headers(req.headers);
    h.set('X-Player', JSON.stringify({ id: t.id, name: t.name, guest: t.guest, rating: t.rating }));
    return room(env, m[1]).fetch(new Request('https://room/ws', { headers: h }));
  }
  fail(404, 'нет такого адреса');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), cors = corsHeaders(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!env.TICKET_SECRET) return json({ error: 'на сервере не задан TICKET_SECRET' }, 500, cors);
    // без соли раунды будущих дней считаются заранее по исходникам — лучше не работать совсем
    if (!env.DAILY_SALT) return json({ error: 'на сервере не задан DAILY_SALT' }, 500, cors);
    try {
      const r = await route(req, env, url);
      if (r instanceof Response) {
        if (r.status === 101 || r.status === 302) return r;
        const h = new Headers(r.headers); for (const [k, v] of Object.entries(cors)) h.set(k, v);
        return new Response(r.body, { status: r.status, headers: h });
      }
      return json(r, 200, cors);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status, cors);
      console.error(e);
      return json({ error: 'ошибка сервера' }, 500, cors);
    }
  },
};
