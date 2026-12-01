// Точка старта раунда: где стоит игрок и куда смотрит камера.
//
// pickSpot — случайная проходимая точка: равномерно по площади маски миникарты, не в воде, с запасом от края,
// и чтобы камере было откуда смотреть. Возвращает { x, y, z, az }: az — азимут, с которого lookAtSpot начинал
// перебор, поэтому placeSpot(rq, spot) потом ставит камеру ровно так же (одинаковый вид у всех игроков).
// В одиночной игре точку выбирает браузер; для задания дня и дуэлей — сервер из заранее найденных
// (spots.html → spots.json → server/tools/make_pool.py).
import { walkable } from './calib.js';

// у подземелий над стенами лежит «наружный» ландшафт-заглушка (в игре его не видно) — срезаем
// клетки выше точки на 4 единицы, иначе он загораживает обзор
function looker(rq) {
  const cells = rq.S.tiles.some(t => t.cells); let cutAt = null;
  return (x, y, z, az) => { if (cells && (cutAt === null || Math.abs(z - cutAt) > 1)) { rq.cutTiles(z + 4); cutAt = z; } return rq.lookAtSpot(x, y, z, az); };
}

export function pickSpot(rq, geo, loc, rand = Math.random) {
  const b = loc.bound, water = rq.S.env?.water || [], ok = (x, y) => walkable(geo.walk, x, y), look = looker(rq);
  let fallback = null;
  for (let tries = 0; tries < 600; tries++) {
    const x = (b[0] + rand() * (b[2] - b[0])) * 16, y = (b[1] + rand() * (b[3] - b[1])) * 16;
    if (!ok(x, y) || ![[2, 0], [-2, 0], [0, 2], [0, -2]].every(([dx, dy]) => ok(x + dx, y + dy))) continue;
    const z = rq.floorZ(x, y, 3); if (z === null) continue;
    if (water.some(w => x > w.q[0] && x < w.q[2] && y > w.q[1] && y < w.q[3] && w.l > z + 0.3)) continue;
    const az = rand() * Math.PI * 2;
    if (look(x, y, z, az)) return { x, y, z, az };
    fallback ||= { x, y, z, az };
  }
  if (fallback) { look(fallback.x, fallback.y, fallback.z, fallback.az); return { ...fallback, poor: true }; }
  throw new Error('не нашлось проходимой точки');
}

// поставить камеру в точку, выбранную раньше (сервером): spot = [x, y, z, az] или { x, y, z, az }
export function placeSpot(rq, spot) {
  const [x, y, z, az] = Array.isArray(spot) ? spot : [spot.x, spot.y, spot.z, spot.az];
  looker(rq)(x, y, z, az);
  return { x, y, z, az };
}
