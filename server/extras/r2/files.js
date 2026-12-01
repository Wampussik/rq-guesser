// Файлы локаций (a/…: меши, текстуры, маски, сцены) — из R2 (привязка FILES).
//
// В статику Worker'а они не влезают: ~15 тыс. файлов (лимит 20 тыс. вместе с остальным сайтом)
// и маски до 28 МБ (лимит 25 МиБ на файл). Имена — по содержимому (sha1, build_site.py), поэтому файлы
// не меняются: браузер и Cloudflare кэшируют их навсегда.
// .gz отдаются как есть, без Content-Encoding: распаковывает клиент (locfiles.js, fetchBuf).
//
// Загрузка — через этот же Worker (у wrangler нет массовой загрузки в R2): PUT /api/admin/files/a/… с ключом
// ADMIN_KEY, список уже загруженного — GET /api/admin/files. Скрипт — tools/upload_files.mjs.
import { fail } from './util.js';

export const KEY_RE = /^a\/[0-9a-f]{2}\/[\w.-]{1,200}$/;
const TYPES = { png: 'image/png', json: 'application/json', gz: 'application/octet-stream' };
const typeOf = key => TYPES[key.split('.').pop()] || 'application/octet-stream';

// GET/HEAD /a/…: ответ с кэшем на краю Cloudflare (Cache API; на адресах *.workers.dev он не работает — там
// каждый запрос идёт в R2, на своём домене — только первый)
export async function serveFile(req, env, ctx, key) {
  if (!KEY_RE.test(key)) return new Response('нет такого файла', { status: 404 });
  const cache = caches.default, ckey = new Request(new URL(req.url).origin + '/' + key);
  if (req.method === 'GET') { const hit = await cache.match(ckey); if (hit) return notModified(req, hit) || hit; }
  const obj = req.method === 'HEAD' ? await env.FILES.head(key) : await env.FILES.get(key);
  if (!obj) return new Response('нет такого файла', { status: 404 });
  const h = new Headers({ 'Content-Type': typeOf(key), 'Cache-Control': 'public, max-age=31536000, immutable', ETag: obj.httpEtag,
    'Content-Length': String(obj.size), 'Access-Control-Allow-Origin': '*' });
  const nm = notModified(req, new Response(null, { headers: h }));
  if (nm) return nm;
  if (req.method === 'HEAD') return new Response(null, { headers: h });
  const [a, b] = obj.body.tee();
  ctx.waitUntil(cache.put(ckey, new Response(b, { headers: h })).catch(() => { }));
  return new Response(a, { headers: h });
}
function notModified(req, res) {
  const inm = req.headers.get('If-None-Match'), et = res.headers.get('ETag');
  return inm && et && inm === et ? new Response(null, { status: 304, headers: res.headers }) : null;
}

// список загруженного: по 1000 ключей, cursor — продолжение
export async function listFiles(env, url) {
  const r = await env.FILES.list({ prefix: 'a/', limit: 1000, cursor: url.searchParams.get('cursor') || undefined });
  return { keys: r.objects.map(o => o.key), cursor: r.truncated ? r.cursor : null };
}
export async function putFile(req, env, key) {
  if (!KEY_RE.test(key)) fail(400, 'неверное имя файла');
  const len = +req.headers.get('Content-Length');
  if (!len || len > 50_000_000) fail(400, 'нужен Content-Length до 50 МБ');
  await env.FILES.put(key, req.body, { httpMetadata: { contentType: typeOf(key) } });
  return { ok: true, key };
}
