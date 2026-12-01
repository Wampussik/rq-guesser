// Общая логика раундов: пул локаций с точками, очки, выбор раундов, случайные числа с зерном.
//
// pool.json собирает server/tools/make_pool.py из viewer/locations.js, admin.json (сложность, исключения)
// и viewer/spots.json (точки старта, найденные настоящим вьюером в spots.html):
//   [{ id, name, b: bound в тайлах, n, p: сложность 1..3, s: [[x, y, z, az], ...] }, ...]
// Клиент ставит камеру ровно в точку (x, y, z) с азимутом перебора az — так у всех игроков один и тот же вид.
import POOL from './pool.json';

export { POOL };
export const byId = new Map(POOL.map(l => [String(l.id), l]));
export const MAX_PTS = 5000;

// как score() в geo.html: 5000 ближе 2 единиц, дальше экспоненциально по доле диагонали bound локации
export function score(loc, d) {
  const b = loc.b, diag = Math.hypot(b[2] - b[0], b[3] - b[1]) * 16;
  return d < 2 ? MAX_PTS : Math.round(MAX_PTS * Math.exp(-8 * (d - 2) / diag));
}

// очки за догадку { loc, x, y } по раунду { loc, spot: [x, y, ...] }; не та локация — 0
export function judge(round, guess) {
  const loc = byId.get(String(round.loc));
  if (!guess || !loc) return { pts: 0, d: null, right: false };
  const right = String(guess.loc) === String(round.loc);
  if (!right) return { pts: 0, d: null, right: false };
  const d = Math.hypot(guess.x - round.spot[0], guess.y - round.spot[1]);
  return { pts: score(loc, d), d: Math.round(d * 10) / 10, right: true };
}

// настройки партии: rounds 3/5/10, hard — угадывать локацию, walk — можно ходить, n/p — уровни сложности строкой «123»
const lv = s => [...new Set(String(s || '').replace(/[^123]/g, ''))].sort().join('') || '123';
export function cleanSettings(s) {
  if (!s || typeof s !== 'object') s = {};
  return {
    rounds: [3, 5, 10].includes(+s.rounds) ? +s.rounds : 5,
    hard: !!s.hard, walk: s.walk !== false,
    n: lv(s.n), p: lv(s.p),
    time: [60, 90, 120, 180].includes(+s.time) ? +s.time : 90,
  };
}
export const poolFor = s => POOL.filter(l => s.p.includes(String(l.p)) && (!s.hard || s.n.includes(String(l.n))));

// mulberry32: детерминированные случайные числа от 32-битного зерна
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export async function seedOf(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return (h[0] | h[1] << 8 | h[2] << 16 | h[3] << 24) >>> 0;
}

// раунды: локации без повторов, пока не кончатся (как в одиночной игре), точка — случайная из найденных
export function pickRounds(pool, n, rand) {
  const out = [];
  while (out.length < n && pool.length) {
    const deck = [...pool];
    for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
    out.push(...deck);
  }
  return out.slice(0, n).map(l => ({ loc: l.id, spot: l.s[Math.floor(rand() * l.s.length)] }));
}

// проверка догадки от клиента
export function cleanGuess(g) {
  if (!g || typeof g !== 'object') return null;
  const x = +g.x, y = +g.y;
  if (!byId.has(String(g.loc)) || !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e5 || Math.abs(y) > 1e5) return null;
  return { loc: Number(g.loc), x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
}

// ---------- проверка на списывание ----------
// Ответ раунда клиенту виден (камера стоит в нём), поэтому сервер ищет его следы в ответах.
// Раунд подозрительный, если отметка почти ровно в точку (ближе SUS.d — так попадает скопированная координата,
// рукой по миникарте почти никогда) или полные очки быстрее SUS.fastMs с выдачи раунда (с загрузкой локации
// так быстро не успеть). Партия уходит на проверку, если таких раундов SUS.rounds и больше.
// Второе правило — серия полных попаданий: подсмотревший ответ легко обходит первое (ставит отметку чуть мимо
// и ждёт), но полные очки даются за промах меньше FULL_D, и почти все раунды в эту зону рукой не попадают.
// Партия уходит на проверку, если полных попаданий не меньше доли SUS.fullShare раундов (и не меньше SUS.fullMin):
// 3 из 3, 4 из 5, 8 из 10.
// Пороги — первая прикидка: подкрутить, посмотрев на настоящие партии в /api/admin.
export const FULL_D = 2;   // как в score(): ближе — MAX_PTS
export const SUS = { d: 0.5, fastMs: 5000, rounds: 2, fullD: FULL_D, fullShare: 0.8, fullMin: 3 };
export const suspicious = r => r.d !== null && r.d !== undefined && (r.d < SUS.d || (r.ms != null && r.ms < SUS.fastMs && r.pts === MAX_PTS));
export const fullHit = r => r.d !== null && r.d !== undefined && r.d < FULL_D;
export const flagged = rounds => rounds.filter(suspicious).length >= SUS.rounds
  || (rounds.length >= SUS.fullMin && rounds.filter(fullHit).length >= Math.max(SUS.fullMin, Math.ceil(rounds.length * SUS.fullShare)));

// Эло: K = 32
export function elo(ra, rb, sa) {
  const ea = 1 / (1 + 10 ** ((rb - ra) / 400));
  const da = Math.round(32 * (sa - ea));
  return [ra + da, rb - da];
}
