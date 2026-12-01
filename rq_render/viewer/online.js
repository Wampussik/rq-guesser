// Связь с сервером (server/ — Cloudflare Worker): вход, задание дня, таблицы, дуэли по WebSocket.
// Без DOM: интерфейс — в geo.html.
//
// Адрес API — window.RQ_API из config.js ('' — тот же сайт). Нет сервера — Net.ok = false, онлайн-режимы
// выключены, одиночная игра работает как раньше.
// Токен сессии — в localStorage (rqgeo:token); после входа через VK ID сервер возвращает его во фрагменте
// адреса (#rq_token=…), фрагмент сразу убирается из адресной строки.

const BASE = String(window.RQ_API ?? '').replace(/\/$/, '');
const TK = 'rqgeo:token';
const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { } } };

// Точка раунда приходит под «вуалью» (строка v) — снять её. Тот же алгоритм — в server/src/util.js (veil).
// Не шифрование: просто ответ не лежит открытым текстом в ответах сервера.
const VEIL_SALT = 0x5f3a91c7;
export function unveil(v) {
  const t = atob(v.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((v.length + 3) % 4)), b = Uint8Array.from(t, c => c.charCodeAt(0));
  let a = ((b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) ^ VEIL_SALT) >>> 0;
  const ks = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) & 255; };
  return JSON.parse(new TextDecoder().decode(b.subarray(4).map(x => x ^ ks())));
}

export class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export const Net = {
  unveil, ok: false, cfg: null, me: null, links: [], token: ls.get(TK), authError: null, listeners: new Set(),

  async req(path, { method = 'GET', body, signal } = {}) {
    let r;
    try {
      r = await fetch(BASE + path, { method, signal, headers: { ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined });
    } catch (e) { if (e.name === 'AbortError') throw e; throw new ApiError(0, 'Сервер недоступен'); }
    let j = null; try { j = await r.json(); } catch { }
    if (!r.ok) {
      if (r.status === 401 && this.token && path !== '/api/auth/logout') { this.setToken(null); this.setMe(null); }
      throw new ApiError(r.status, j?.error || `Ошибка сервера (HTTP ${r.status})`);
    }
    return j;
  },
  onChange(f) { this.listeners.add(f); return () => this.listeners.delete(f); },
  emit() { for (const f of this.listeners) try { f(this); } catch (e) { console.error(e); } },
  setToken(t) { this.token = t || null; ls.set(TK, this.token); },
  setMe(r) { this.me = r?.player || null; this.links = r?.links || []; this.emit(); },
  // ответ входа: { token?, player, links }
  took(r) { if (r.token) this.setToken(r.token); this.setMe(r); return r; },

  async init() {
    // возврат после VK ID
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.has('rq_token')) this.setToken(h.get('rq_token'));
    if (h.has('rq_auth_error')) this.authError = h.get('rq_auth_error');
    if (h.has('rq_token') || h.has('rq_auth_error') || h.has('rq_linked')) history.replaceState(null, '', location.pathname + location.search);
    try { this.cfg = await this.req('/api/config'); this.ok = true; } catch { this.ok = false; this.emit(); return; }
    if (this.token) try { this.setMe(await this.req('/api/me')); } catch { }
    this.emit();
  },
  get auth() { return this.cfg?.auth || {}; },

  guest() { return this.req('/api/auth/guest', { method: 'POST', body: {} }).then(r => this.took(r)); },
  dev(name) { return this.req('/api/auth/dev', { method: 'POST', body: { name } }).then(r => this.took(r)); },
  // вход через бота: start → { url, poll }; poll → { wait: true } или ответ входа
  tgBot: {
    start: () => Net.req('/api/auth/tgbot/start', { method: 'POST', body: {} }),
    poll: poll => Net.req('/api/auth/tgbot/poll', { method: 'POST', body: { poll } }).then(r => r.wait ? r : Net.took(r)),
  },
  telegram(user) { return this.req('/api/auth/telegram', { method: 'POST', body: user }).then(r => this.took(r)); },
  async vk() { const r = await this.req('/api/auth/vk/start', { method: 'POST', body: { return: location.href.split('#')[0] } }); location.href = r.url; },
  rename(name) { return this.req('/api/me', { method: 'POST', body: { name } }).then(r => this.took(r)); },
  async logout() { try { await this.req('/api/auth/logout', { method: 'POST', body: {} }); } catch { } this.setToken(null); this.setMe(null); },

  daily: {
    info: () => Net.req('/api/daily'),
    // date — дата задания, которое играется: начатое до полуночи по Москве доигрывается после неё
    round: date => Net.req('/api/daily/round', { method: 'POST', body: { date } }).then(r => r.v ? { ...r, ...unveil(r.v) } : r),
    guess: (date, i, guess) => Net.req('/api/daily/guess', { method: 'POST', body: { date, i, guess } }),
    board: date => Net.req('/api/daily/board' + (date ? '?date=' + date : '')),
  },
  top: () => Net.req('/api/top'),

  duel: {
    create: settings => Net.req('/api/duel', { method: 'POST', body: { settings } }).then(r => r.code),
    info: code => Net.req('/api/duel/' + code),
    // подключение к комнате; при обрыве — переподключение с новым билетом (1, 2, 4… до 10 с).
    // onMsg(m) — сообщения комнаты, onStatus('open' | 'reconnecting' | 'closed', причина)
    connect(code, onMsg, onStatus) {
      let ws = null, stop = false, wait = 1000, timer = 0, ping = 0;
      const wsBase = (BASE || location.origin).replace(/^http/, 'ws');
      const open = async () => {
        if (stop) return;
        try {
          const { ticket } = await Net.req(`/api/duel/${code}/ticket`, { method: 'POST', body: {} });
          if (stop) return;
          ws = new WebSocket(`${wsBase}/api/duel/${code}/ws?ticket=${encodeURIComponent(ticket)}`);
        } catch (e) { if (e.status === 401) { stop = true; onStatus('closed', e.message); return; } return retry(); }
        ws.onopen = () => { wait = 1000; onStatus('open'); clearInterval(ping); ping = setInterval(() => send({ t: 'ping' }), 25000); };
        ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } onMsg(m); };
        ws.onclose = e => {
          clearInterval(ping);
          if (stop) return;
          // 4403 — комната полна, 4404 — нет комнаты, 4409 — открыта в другой вкладке, 1000 — сами вышли
          if ([1000, 4403, 4404, 4409].includes(e.code)) { stop = true; onStatus('closed', e.reason); return; }
          retry();
        };
      };
      const retry = () => { onStatus('reconnecting'); clearTimeout(timer); timer = setTimeout(open, wait); wait = Math.min(10000, wait * 2); };
      const send = m => { if (ws?.readyState === 1) { ws.send(JSON.stringify(m)); return true; } return false; };
      open();
      return { send, close() { stop = true; clearTimeout(timer); clearInterval(ping); try { ws?.close(1000); } catch { } } };
    },
  },
};
