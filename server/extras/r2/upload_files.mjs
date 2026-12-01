// Загрузка файлов локаций (dist/site/a/…) в R2 через Worker: докачивает только то, чего там ещё нет.
// Имена файлов — по содержимому, поэтому «файл уже есть» значит «он актуален»; повторный запуск после
// пересборки сайта зальёт только новые. Прерванную загрузку можно просто запустить заново.
//
//   node tools/upload_files.mjs <адрес сайта> [папка a/ — по умолчанию ../dist/site/a]
//   ключ — переменная окружения ADMIN_KEY (тот же секрет, что у страницы /api/admin)
//
// Пример: ADMIN_KEY=… node tools/upload_files.mjs https://rq-guesser.example.workers.dev
// Лишние файлы в R2 (от старых сборок) не удаляются.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = (process.argv[2] || '').replace(/\/$/, '');
const DIR = process.argv[3] || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'site', 'a');
const KEY = process.env.ADMIN_KEY;
const JOBS = 8;
if (!BASE || !KEY) { console.error('нужно: ADMIN_KEY=… node tools/upload_files.mjs <адрес сайта> [папка a/]'); process.exit(1); }
const auth = { Authorization: 'Bearer ' + KEY };

async function remoteKeys() {
  const have = new Set(); let cursor = '';
  do {
    const r = await fetch(`${BASE}/api/admin/files${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`, { headers: auth });
    if (!r.ok) throw new Error(`список файлов: HTTP ${r.status} ${await r.text()}`);
    const j = await r.json(); j.keys.forEach(k => have.add(k)); cursor = j.cursor;
  } while (cursor);
  return have;
}
async function localKeys() {
  const out = [];
  for (const sub of await readdir(DIR)) for (const f of await readdir(join(DIR, sub))) out.push(`a/${sub}/${f}`);
  return out;
}
async function put(key) {
  const body = await readFile(join(DIR, '..', key));
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(`${BASE}/api/admin/files/${key}`, { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body });
      if (r.ok) return body.length;
      if (r.status < 500 && r.status !== 429) throw Object.assign(new Error(`${key}: HTTP ${r.status} ${await r.text()}`), { fatal: true });
      throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (e.fatal || attempt >= 5) throw e;
      await new Promise(res => setTimeout(res, 1000 * 2 ** attempt));
    }
  }
}

const t0 = Date.now();
await stat(DIR).catch(() => { console.error('нет папки', DIR, '— сначала собрать сайт'); process.exit(1); });
const [local, have] = await Promise.all([localKeys(), remoteKeys()]);
const todo = local.filter(k => !have.has(k));
console.log(`локально ${local.length}, в R2 уже ${have.size}, загрузить ${todo.length}`);
let done = 0, bytes = 0, failed = [];
const queue = [...todo];
await Promise.all(Array.from({ length: JOBS }, async () => {
  for (let k; (k = queue.shift());) {
    try { bytes += await put(k); } catch (e) { failed.push(k); console.error('!!', e.message); }
    if (++done % 200 === 0 || done === todo.length)
      console.log(`${done}/${todo.length} · ${(bytes / 1e9).toFixed(2)} ГБ · ${Math.round((Date.now() - t0) / 1000)} с`);
  }
}));
console.log(failed.length ? `не загрузились ${failed.length} — запустить ещё раз` : 'готово');
process.exit(failed.length ? 1 : 0);
