// Мелочи: ответы JSON с CORS, токены, хэши, HMAC.

const enc = new TextEncoder();

export const now = () => Date.now();

export function b64u(bytes) {
  let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(s) {
  const t = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(t, c => c.charCodeAt(0));
}
export const randToken = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
export const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async data => crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data);
export const sha256hex = async s => hex(await sha256(s));

export async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}
// сравнение строк за постоянное время
export function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// подписанный короткоживущий билет (вход в комнату дуэли по WebSocket: заголовок Authorization туда не передать)
export async function signTicket(secret, obj) {
  const body = b64u(enc.encode(JSON.stringify(obj)));
  return body + '.' + b64u(await hmac(secret, body));
}
export async function readTicket(secret, t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig || !same(sig, b64u(await hmac(secret, body)))) return null;
  try { const o = JSON.parse(new TextDecoder().decode(fromB64u(body))); return o.exp > now() ? o : null; } catch { return null; }
}

// управляющие, невидимые и символы смены направления текста (прочие пробельные тоже выкидываются)
const badChar = c => { const n = c.codePointAt(0);
  return n < 32 || (n >= 0x7f && n <= 0x9f) || (n >= 0x200b && n <= 0x200f) || (n >= 0x2028 && n <= 0x202e) || (n >= 0x2060 && n <= 0x206f) || n === 0xfeff || /\s/.test(c); };
// имя игрока: 2–24 символа, без управляющих, пробелы схлопнуты
export function cleanName(s) {
  const t = [...String(s ?? '').normalize('NFC')].map(c => c === ' ' || c.codePointAt(0) === 0xa0 ? ' ' : badChar(c) ? '' : c)
    .join('').split(' ').filter(Boolean).join(' ');
  return t.length >= 2 && t.length <= 24 ? t : null;
}

// Ключ имени для проверки занятости (players.name_key, уникальный): без регистра, пробелов, знаков и диакритики,
// латинские буквы, похожие на кириллицу, и похожие цифры сведены к одной букве — чтобы «Wampussik», «wampus sik»
// и «Wаmpussik» с русской «а» считались одним именем.
const LOOK = { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у',
  '0': 'о', '3': 'з', '6': 'б', l: 'i', '1': 'i', 'і': 'i', 'ӏ': 'i', '|': 'i' };
export const nameKey = s => [...String(s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()]
  .map(c => LOOK[c] ?? c).filter(c => /[\p{L}\p{N}]/u.test(c)).join('');

export class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
export const fail = (status, msg) => { throw new HttpError(status, msg); };

// разрешённые источники для CORS: ALLOWED_ORIGINS через запятую
export function corsHeaders(env, req) {
  const o = req.headers.get('Origin'), list = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!o || !list.includes(o)) return {};
  return { 'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400' };
}
export const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });

export async function body(req, limit = 16_000) {
  const t = await req.text();
  if (t.length > limit) fail(413, 'слишком большой запрос');
  try { return t ? JSON.parse(t) : {}; } catch { fail(400, 'неверный JSON'); }
}

// дата «дня» для задания дня — по Москве (UTC+3), строка YYYY-MM-DD
export const dayOf = (t = now()) => new Date(t + 3 * 3600_000).toISOString().slice(0, 10);

// «Вуаль» на точку раунда: { loc, spot } уходит клиенту не открытым текстом, а строкой v.
// Это не шифрование — клиент снимает вуаль сам (online.js, unveil). Задача — чтобы ответ нельзя было
// просто прочитать во вкладке «Сеть» или в сообщениях WebSocket. От того, кто разберётся в коде клиента, не защищает:
// таких ловит проверка на сервере (game.js, suspicious). Тот же алгоритм — в rq_render/viewer/online.js.
const VEIL_SALT = 0x5f3a91c7;
function veilStream(nonce) {
  let a = (nonce ^ VEIL_SALT) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) & 255; };
}
export function veil(obj) {
  const data = enc.encode(JSON.stringify(obj)), n = crypto.getRandomValues(new Uint32Array(1))[0], ks = veilStream(n);
  const out = new Uint8Array(4 + data.length);
  new DataView(out.buffer).setUint32(0, n);
  for (let i = 0; i < data.length; i++) out[4 + i] = data[i] ^ ks();
  return b64u(out);
}
export function unveil(v) {
  const b = fromB64u(v), ks = veilStream(new DataView(b.buffer).getUint32(0));
  return JSON.parse(new TextDecoder().decode(b.subarray(4).map(x => x ^ ks())));
}
