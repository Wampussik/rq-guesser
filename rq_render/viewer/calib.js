// Привязка карт локации к мировым координатам: пиксель (u, v) = (a + s·x, b − s·y), строка 0 — север.
//
// Обе карты — миникарта (ui/minimap/<ID>.png, светящийся контур проходимой зоны) и большая рисованная
// (ui/map/<ID>.png) — по одному правилу: квадрат со стороной max(ширина, высота bound) + 4 тайла,
// центр — центр bound. Проверено 05.11.2026: на маску миникарты попадает ~100% точек мобов/NPC
// (spots) у 151 из 159 локаций (при старом «+2» — ~76%), ручные привязки по точкам из 3D совпадают
// с правилом в пределах 0–2 px, наложение маски на большую карту сходится по краям. Подбор
// масштаба по картинке (NCC) больше не нужен: он систематически занижал k на 5–12%.
// Проходимая зона на миникарте непрозрачная, снаружи и в препятствиях — прозрачно: это маска проходимости.

import { locUrl } from './locfiles.js';

export const FRAME = 4;   // поле вокруг bound, тайлов на сторону (по 2 с каждой стороны)
export const loadImage = async url => { const img = new Image(); img.src = url; await img.decode(); return img; };
function pixels(img) {
  const W = img.width, H = img.height, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const cx = cv.getContext('2d'); cx.drawImage(img, 0, 0); return cx.getImageData(0, 0, W, H).data;
}

// привязка квадратной картинки шириной W к миру по правилу «max(bound) + FRAME тайлов, центр в центре bound»
export function frameTransform(b, W) {
  const s = W / ((Math.max(b[2] - b[0], b[3] - b[1]) + FRAME) * 16);
  return { s, a: W / 2 - s * (b[0] + b[2]) * 8, b: W / 2 + s * (b[1] + b[3]) * 8 };
}
export const miniTransform = frameTransform;

// маска проходимости в пикселях миникарты: проходимая зона на миникарте непрозрачная (чёрная
// с ярким контуром), снаружи и в препятствиях (деревья, колонны) — прозрачно, только ореол контура
export function walkMask(bound, mini) {
  const W = mini.width, d = pixels(mini), m = new Uint8Array(W * W);
  for (let i = 0; i < W * W; i++) m[i] = d[i * 4 + 3] > 128 ? 1 : 0;
  return { m, W, t: miniTransform(bound, W) };
}
// проходима ли точка мира (x, y)
export const walkable = (walk, x, y) => {
  const u = Math.round(walk.t.a + walk.t.s * x), v = Math.round(walk.t.b - walk.t.s * y);
  return u >= 0 && v >= 0 && u < walk.W && v < walk.W && walk.m[v * walk.W + u] === 1;
};

// настройки админки (admin.html): исключённые локации (types[id] = 'off'), сложность локаций (rate[id] = {n, p})
// и ручная привязка большой карты; нет сервера с /admin.json - пусто.
// Сложность по двум осям, уровни 1..3 (1 - по умолчанию): n - узнать локацию и назвать её, p - найти место внутри неё.
// Старый тип 'hard' (одна ось) переводится в {n: 3, p: 3} - в admin.json это попадёт при следующем сохранении админки.
export const AXES = { n: { title: 'Узнать локацию', lv: ['легко', 'средне', 'почти нереально'] },
  p: { title: 'Найти место', lv: ['легко', 'средне', 'сложно'] } };
export async function loadAdmin() {
  let a = {};
  try { const r = await fetch('admin.json', { cache: 'no-store' }); if (r.ok) a = await r.json(); } catch { }
  const A = { types: a.types || {}, calib: a.calib || {}, rate: a.rate || {} };
  for (const [id, t] of Object.entries(A.types)) if (t === 'hard') { A.rate[id] ||= { n: 3, p: 3 }; delete A.types[id]; }
  return A;
}
export const rateOf = (admin, id) => { const r = admin.rate[id] || {}; return { off: admin.types[id] === 'off', n: r.n || 1, p: r.p || 1 }; };

// всё для одной локации: картинки, маска проходимости и привязка обеих карт (по правилу frameTransform).
// Ручная привязка из админки (admin.calib[id] = {s, a, b, W, pts, mini: {s, a, b, W, pts}}) важнее правила,
// если ширина картинки совпадает; admin = null — только правило
export async function locGeo(loc, admin = null) {
  const [map, mini] = await Promise.all([loadImage(locUrl(loc.id, 'map.png')), loadImage(locUrl(loc.id, 'minimap.png'))]);
  const walk = walkMask(loc.bound, mini), hand = admin?.calib?.[loc.id];
  // ручная привязка миникарты (admin.calib[id].mini): проходимость и всё, что от неё зависит, считаются по ней
  const hm = hand?.mini && hand.mini.W === mini.width ? hand.mini : null;
  if (hm) walk.t = { s: hm.s, a: hm.a, b: hm.b };
  if (hand && hand.s !== undefined && hand.W === map.width) return { map, mini, walk, mt: { s: hand.s, a: hand.a, b: hand.b, W: hand.W, manual: true } };
  return { map, mini, walk, mt: { ...frameTransform(loc.bound, map.width), W: map.width, rule: true } };
}
