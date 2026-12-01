// Файлы локации и прогрев кэша браузера.
//
// Два режима раскладки:
//  - локальный (папки viewer/<ID>/ как их выгрузил экспорт): меши и текстуры запрашиваются с
//    ?v=<время изменения scene.json>; server.py отдаёт такие ответы с «кэшировать навсегда», поэтому
//    повторная загрузка идёт из кэша браузера. После перевыгрузки локации scene.json меняется,
//    а с ним версия, так что старые файлы не подхватываются. Сам scene.json всегда сверяется с сервером.
//  - сборка для сайта (tools/build_site.py): у локации в locations.js есть f = { scene, map, minimap },
//    все файлы лежат один раз в a/<2 знака>/<sha1>[-<имя текстуры>].<расширение>[.gz] — имя по содержимому, поэтому
//    кэшируются навсегда и общие для всех локаций (одна и та же текстура качается один раз).
//    Пути в scene.json сборка уже заменила на a/…; .gz распаковывается в браузере (fetchBuf).
//
// warmLoc(id) заранее скачивает всё это в кэш (геогессер — следующую локацию, пока играешь текущую;
// обзор 3D — следующую в списке). URL должны совпадать с теми, что запрашивает index.html, иначе
// кэш не сработает: поэтому и вьюер, и прогрев берут их отсюда.

const built = id => (window.RQ_LOCS || []).find(l => String(l.id) === String(id))?.f;

// адрес файла локации верхнего уровня: 'scene.json', 'map.png', 'minimap.png'
export function locUrl(id, name) {
  return built(id)?.[name.replace(/\.\w+$/, '')] || `${id}/${name}`;
}

// Байты файла как есть. Файл больше 24 МБ сборка кладёт частями <имя>.p0, .p1, … (лимит статики Cloudflare —
// 25 МиБ на файл; build_site.py, SPLIT_AT): целого нет (404) — склеиваем части.
export async function fetchRaw(url, opts) {
  const r = await fetch(url, opts);
  if (r.ok) return r.arrayBuffer();
  if (r.status !== 404 || !url.startsWith('a/')) throw new Error(`${url}: HTTP ${r.status}`);
  const [path, query = ''] = url.split(/(?=\?)/), parts = [];
  for (let i = 0; ; i++) {
    const p = await fetch(`${path}.p${i}${query}`, opts);
    if (p.status === 404 && i) break;
    if (!p.ok) throw new Error(`${url}: HTTP ${i ? p.status : r.status}`);
    parts.push(new Uint8Array(await p.arrayBuffer()));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out.buffer;
}

// ArrayBuffer по адресу; gzip (по сигнатуре 1f 8b) распаковывается
export async function fetchBuf(url, opts) {
  const buf = await fetchRaw(url, opts), b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

export async function fetchScene(id, opts = {}) {
  const f = built(id);
  if (f?.scene) {
    const S = JSON.parse(new TextDecoder().decode(await fetchBuf(f.scene, opts)));
    return { S, ver: p => p.startsWith('a/') ? p : `${id}/${p}` };
  }
  const r = await fetch(`${id}/scene.json`, { cache: 'no-cache', ...opts });
  if (!r.ok) throw new Error(`${id}/scene.json: HTTP ${r.status}`);
  const v = encodeURIComponent(r.headers.get('Last-Modified') || r.headers.get('ETag') || String(Date.now()));
  return { S: await r.json(), ver: p => `${id}/${p}?v=${v}` };
}

// маски смешивания ландшафта: в сборке — S.masks, локально — masks.bin в папке локации
export const masksPath = S => S.masks || 'masks.bin';

// все файлы, на которые ссылается scene.json: строки вида meshes/….bin и tex/… (в сборке — a/…), плюс маски
const FILE_RE = /^((meshes|tex)\/.+\.(bin|dds|png|jpg|tga)|a\/[0-9a-f]{2}\/[0-9a-f]{40}[\w.-]*)$/i;
export function sceneFiles(S) {
  const out = new Set([masksPath(S)]);
  (function walk(x) {
    if (typeof x === 'string') { if (FILE_RE.test(x)) out.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') for (const k in x) walk(x[k]);
  })(S);
  return [...out];
}

// прогрев: по 4 запроса за раз, с низким приоритетом. Отмена — через signal (AbortController).
const warmed = new Set();
export async function warmLoc(id, { signal, onProgress } = {}) {
  id = String(id);
  if (warmed.has(id)) return;
  const { S, ver } = await fetchScene(id, { signal, priority: 'low' });
  const urls = [...sceneFiles(S).map(ver), locUrl(id, 'map.png'), locUrl(id, 'minimap.png')];
  let i = 0, done = 0;
  const worker = async () => {
    while (i < urls.length && !signal?.aborted) {
      const u = urls[i++];
      try { await fetchRaw(u, { signal, priority: 'low' }); } catch (e) { if (signal?.aborted) return; }
      onProgress?.(++done, urls.length);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (!signal?.aborted) warmed.add(id);
}
