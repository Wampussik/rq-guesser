// Заполнить players.name_key у игроков, заведённых до уникальных имён (миграция 0006), — один раз перед 0007.
// Запуск из server/: node tools/backfill_names.mjs --local | --remote
// Если у нескольких игроков ключ совпал, его получает самый ранний (меньший id), остальные остаются без ключа —
// список печатается: им стоит сменить имя (их имя ни от кого не защищено, но и чужое не занимает).
import { execSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nameKey } from '../src/util.js';

const where = process.argv[2];
if (!['--local', '--remote'].includes(where)) { console.error('нужно --local или --remote'); process.exit(1); }
const AUTO = /^(гость|игрок)[\diзбо]*$/;
const d1 = args => execSync(`npx wrangler d1 execute rq-guesser ${where} ${args}`, { encoding: 'utf8', maxBuffer: 1 << 28 });

const out = d1('--json --command "SELECT id, name, name_key FROM players ORDER BY id"');
const rows = JSON.parse(out.slice(out.indexOf('[')))[0].results;
const taken = new Map(rows.filter(r => r.name_key).map(r => [r.name_key, r.id])), sql = [], dup = [];
for (const r of rows) {
  if (r.name_key) continue;
  const k = nameKey(r.name);
  if (k.length < 2 || AUTO.test(k)) continue;
  if (taken.has(k)) { dup.push(`${r.id} «${r.name}» — как у ${taken.get(k)}`); continue; }
  taken.set(k, r.id);
  sql.push(`UPDATE players SET name_key = '${k.replace(/'/g, "''")}' WHERE id = ${r.id};`);
}
console.log(`игроков: ${rows.length}, ключей записать: ${sql.length}, совпадений: ${dup.length}`);
for (const d of dup) console.log('  совпадение:', d);
if (sql.length) {
  const f = join(mkdtempSync(join(tmpdir(), 'rq-names-')), 'backfill.sql');
  writeFileSync(f, sql.join('\n'));
  d1(`--file "${f}" --yes`);
  console.log('записано');
}
