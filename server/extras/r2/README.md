# Раздача локаций из R2 (отложено)

Сейчас файлы локаций (`a/…`) лежат в статике Worker'а: их ~15 тыс. при лимите 20 тыс. файлов бесплатного плана,
а файлы больше 24 МБ сборка режет на части (`build_site.py`, склеивает `locfiles.js`).

Если локаций станет больше и в лимит не влезем — включить R2 (в панели Cloudflare, нужна карта) и вернуть это:

1. `files.js` → `src/files.js`; в `src/index.js`: `import { serveFile, listFiles, putFile } from './files.js'`,
   в начале `fetch(req, env, ctx)` — `/a/*` (GET/HEAD) → `serveFile(req, env, ctx, url.pathname.slice(1))`,
   в `route()` — `GET /api/admin/files` → `listFiles`, `PUT /api/admin/files/…` → `putFile` (оба за `needAdmin`).
2. `wrangler.toml`: `run_worker_first = ["/api/*", "/a/*"]` и
   `[[r2_buckets]] binding = "FILES", bucket_name = "rq-guesser-files"`; `npx wrangler r2 bucket create rq-guesser-files`.
3. В `dist/site/.assetsignore` — строка `a/` (и в `build_site.py`, чтобы писалась при сборке).
4. Загрузка: `ADMIN_KEY=… node extras/r2/upload_files.mjs https://<сайт>` — докачивает только недостающее.
