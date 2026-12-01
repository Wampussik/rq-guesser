// Страница проверки партий: GET /api/admin. Отдаётся самим сервером (тот же адрес — без CORS).
// Ключ ADMIN_KEY вводится на странице и хранится в sessionStorage вкладки (до её закрытия): страница на одном
// адресе с игрой, и в localStorage ключ лежал бы бессрочно, доступный любому скрипту сайта.
// Имена игроков задают сами игроки — на страницу они попадают только через textContent.
export const ADMIN_PAGE = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>RQ GeoGuesser · Проверка</title>
<style>
  :root { --bg: #14161a; --card: #1d2026; --line: #2c3038; --text: #e6e8eb; --dim: #8b919c; --bad: #e5655b; --ok: #4fb87a; --acc: #d9a441; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 980px; margin: 0 auto; padding: 24px 16px 60px; }
  h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 15px; margin: 28px 0 10px; color: var(--dim); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  .sub { color: var(--dim); margin: 0 0 18px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 0 0 12px; }
  .head { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: baseline; margin-bottom: 10px; }
  .head b { font-size: 15px; } .head span { color: var(--dim); }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; margin-bottom: 12px; }
  th, td { text-align: right; padding: 4px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; } th { color: var(--dim); font-weight: 500; }
  .sus { color: var(--bad); font-weight: 600; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  button { font: inherit; border: 1px solid var(--line); background: #262a31; color: var(--text); border-radius: 7px; padding: 6px 14px; cursor: pointer; }
  button.ok { border-color: var(--ok); color: var(--ok); } button.bad { border-color: var(--bad); color: var(--bad); }
  button:disabled { opacity: .5; cursor: default; }
  input { font: inherit; background: #0f1114; color: var(--text); border: 1px solid var(--line); border-radius: 7px; padding: 6px 10px; width: min(360px, 100%); }
  .empty { color: var(--dim); } .err { color: var(--bad); margin: 8px 0; } .wrap { overflow-x: auto; }
</style></head>
<body><main>
  <h1>Проверка партий</h1>
  <p class="sub" id="rules"></p>
  <div id="login" class="card" hidden>
    <p>Ключ проверки (секрет ADMIN_KEY на сервере):</p>
    <div class="row"><input id="key" type="password" autocomplete="off"><button id="go">Войти</button></div>
  </div>
  <div class="err" id="err"></div>
  <div id="list" hidden>
    <div class="row"><button id="reload">Обновить</button><button id="out">Выйти</button></div>
    <h2>Задание дня</h2><div id="daily"></div>
    <h2>Дуэли</h2><div id="duels"></div>
  </div>
</main>
<script>
const $ = id => document.getElementById(id);
let KEY = ''; try { localStorage.removeItem('rq_admin_key'); KEY = sessionStorage.getItem('rq_admin_key') || ''; } catch {}
let RULES = null;
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const fmtMs = ms => ms == null ? '—' : (ms / 1000).toFixed(1) + ' с';
const fmtT = t => new Date(t).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const isFull = r => r && r.d != null && r.d < RULES.fullD;
const isSus = r => r && r.d != null && (r.d < RULES.d || (r.ms != null && r.ms < RULES.fastMs && r.pts === 5000));

async function call(path, body) {
  const r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'ошибка ' + r.status); e.status = r.status; throw e; }
  return j;
}
function rounds(cols, rows) {
  const t = el('table'), h = el('tr');
  for (const c of ['Раунд', ...cols.map(c => c.name)]) h.append(el('th', { textContent: c }));
  t.append(el('thead', {}, h));
  const tb = el('tbody');
  rows.forEach((r, i) => {
    const tr = el('tr', {}, el('td', { textContent: String(i + 1) }));
    for (const c of cols) { const v = c.get(r); tr.append(el('td', { textContent: v.text, className: v.sus ? 'sus' : '' })); }
    tb.append(tr);
  });
  t.append(tb); return el('div', { className: 'wrap' }, t);
}
const cell = r => [
  { text: r ? String(r.pts) : '—', sus: false },
  { text: r && r.d != null ? String(r.d) : '—', sus: r && r.d != null && r.d < RULES.d },
  { text: r ? fmtMs(r.ms) : '—', sus: isSus(r) && r.ms != null && r.ms < RULES.fastMs },
];
function buttons(decide) {
  const ok = el('button', { className: 'ok', textContent: 'Засчитать' }), no = el('button', { className: 'bad', textContent: 'Аннулировать' });
  const run = async (action, card) => { ok.disabled = no.disabled = true; try { await decide(action); card.remove(); } catch (e) { $('err').textContent = e.message; ok.disabled = no.disabled = false; } };
  const row = el('div', { className: 'row' }, ok, no);
  ok.onclick = () => run('ok', row.parentElement); no.onclick = () => run('annul', row.parentElement);
  return row;
}
function renderDaily(list) {
  const box = $('daily'); box.replaceChildren();
  if (!list.length) return box.append(el('p', { className: 'empty', textContent: 'Нет попыток на проверке.' }));
  for (const r of list) {
    const sus = r.log.filter(isSus).length;
    box.append(el('div', { className: 'card' },
      el('div', { className: 'head' }, el('b', { textContent: r.name }), el('span', { textContent: 'задание на ' + r.date }),
        el('span', { textContent: r.total + ' очков' }), el('span', { textContent: 'за ' + fmtMs(r.finished - r.started) }),
        el('span', { className: 'sus', textContent: 'подозрительных раундов: ' + sus }),
        el('span', { className: 'sus', textContent: 'полных попаданий: ' + r.log.filter(isFull).length + ' из ' + r.log.length })),
      rounds([{ name: 'Очки', get: x => cell(x)[0] }, { name: 'Промах', get: x => cell(x)[1] }, { name: 'Время', get: x => cell(x)[2] }], r.log),
      buttons(action => call('/api/admin/review', { kind: 'daily', date: r.date, player: r.player_id, action }))));
  }
}
function renderDuels(list) {
  const box = $('duels'); box.replaceChildren();
  if (!list.length) return box.append(el('p', { className: 'empty', textContent: 'Нет дуэлей на проверке.' }));
  for (const d of list) {
    const A = x => x.by[d.a], B = x => x.by[d.b], sign = n => (n > 0 ? '+' : '') + n;
    box.append(el('div', { className: 'card' },
      el('div', { className: 'head' }, el('b', { textContent: d.name_a + ' — ' + d.name_b }), el('span', { textContent: d.score_a + ' : ' + d.score_b }),
        el('span', { textContent: fmtT(d.finished) + ' · ' + d.code }),
        el('span', { textContent: 'рейтинг, если засчитать: ' + sign(d.ra_after - d.ra_before) + ' / ' + sign(d.rb_after - d.rb_before) }),
        el('span', { className: 'sus', textContent: 'полных попаданий: ' + d.log.filter(x => isFull(A(x))).length + ' / ' + d.log.filter(x => isFull(B(x))).length + ' из ' + d.log.length })),
      rounds([
        { name: 'А: очки', get: x => cell(A(x))[0] }, { name: 'А: промах', get: x => cell(A(x))[1] }, { name: 'А: время', get: x => cell(A(x))[2] },
        { name: 'Б: очки', get: x => cell(B(x))[0] }, { name: 'Б: промах', get: x => cell(B(x))[1] }, { name: 'Б: время', get: x => cell(B(x))[2] },
      ], d.log),
      buttons(action => call('/api/admin/review', { kind: 'duel', id: d.id, action }))));
  }
}
async function load() {
  $('err').textContent = '';
  try {
    const j = await call('/api/admin/review'); RULES = j.rules;
    $('rules').textContent = 'Подозрительный раунд: промах меньше ' + RULES.d + ' или 5000 очков быстрее ' + RULES.fastMs / 1000 + ' с. На проверку партия уходит с ' + RULES.rounds + ' таких раундов — или с серией полных попаданий (промах меньше ' + RULES.fullD + '): не меньше ' + Math.round(RULES.fullShare * 100) + '% раундов и не меньше ' + RULES.fullMin + '.';
    $('login').hidden = true; $('list').hidden = false;
    renderDaily(j.daily); renderDuels(j.duels);
  } catch (e) {
    $('list').hidden = true; $('login').hidden = false;
    if (KEY) $('err').textContent = e.status === 401 ? 'Ключ не подошёл' : e.message;
  }
}
$('go').onclick = () => { KEY = $('key').value.trim(); try { sessionStorage.setItem('rq_admin_key', KEY); } catch {} load(); };
$('key').onkeydown = e => { if (e.key === 'Enter') $('go').click(); };
$('reload').onclick = load;
$('out').onclick = () => { KEY = ''; try { sessionStorage.removeItem('rq_admin_key'); } catch {} load(); };
load();
</script></body></html>`;
