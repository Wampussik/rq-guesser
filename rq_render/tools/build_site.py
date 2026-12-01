"""Сборка геогессера для сайта: из rq_render/viewer/ в dist/site/ (исходники не меняются).

  py -3 build_site.py [--out ПАПКА] [--only ID,ID,...] [--jobs N] [--api АДРЕС]

--api — адрес API сервера (server/) для config.js; по умолчанию пусто: API на том же сайте (/api/…).

Что делает:
  - каждый файл локации (текстуры, меши, маски, сцена, карты) кладёт ОДИН раз в
    a/<2 знака>/<sha1>[-<имя текстуры>].<расширение>[.gz] — имя по содержимому. Одинаковые текстуры из разных
    локаций превращаются в один файл (12 ГБ текстур -> ~1,8 ГБ уникальных), а браузер кэширует
    их навсегда и общими для всех локаций;
  - DDS, меши (.bin), маски и scene.json жмёт gzip -9 (без потерь, в браузере распаковывает
    locfiles.js / index.html); PNG кладёт как есть — они уже сжаты;
  - в scene.json пути tex/… и meshes/… заменяет на a/…, добавляет S.masks;
  - пишет locations.js с полем f = { scene, map, minimap } у каждой локации;
  - копирует только то, что нужно игроку: geo.html, index.html (вьюер во фрейме), модули,
    admin.json (сложность), шрифты, three.js, карту мира. Админка, обзор 3D, server.py,
    review/, *.bak сюда не попадают;
  - config.js с адресом API (--api); spots.html и spots.json (точки старта для сервера) не копируются;
  - файлы больше SPLIT_AT (лимит статики Cloudflare — 25 МиБ на файл) кладёт частями <имя>.p0, .p1, …
    вместо целого: ссылки не меняются, клиент на 404 по целому файлу склеивает части (locfiles.js, fetchRaw);
  - _headers (кэш) и _redirects (корень -> geo.html) для статики Cloudflare (выкладка — server/README.md).

Повторный запуск быстрый: хэши исходников кэшируются в dist/build-cache.json по (размер, mtime),
готовые файлы в a/ не пересжимаются. Лишние файлы в a/ (от старых сборок) не удаляются, только
перечисляются в отчёте.
"""
import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
VIEWER = os.path.normpath(os.path.join(HERE, '..', 'viewer'))
DEFAULT_OUT = os.path.normpath(os.path.join(HERE, '..', '..', 'dist'))

STATIC_FILES = ['geo.html', 'index.html', 'mobile.html', 'locfiles.js', 'calib.js', 'worldpick.js', 'worldmap.js', 'spot.js', 'online.js', 'admin.json']
STATIC_DIRS = ['vendor/fonts', 'vendor/three', 'worldmap']
GZ_EXT = {'.dds', '.bin', '.tga', '.json'}
FILE_RE = re.compile(r'^(meshes|tex)/.+\.(bin|dds|png|jpg|tga)$', re.I)
PAGES_MAX_FILES = 20000           # статика Cloudflare (Worker/Pages), бесплатный план: файлов в одном деплое
PAGES_MAX_FILE = 25 * 1024 * 1024  # и размер одного файла
SPLIT_AT = 24 * 1024 * 1024        # больше — кладём частями (с запасом до лимита)
PART_RE = re.compile(r'\.p\d+$')


def write_parts(dst, data):
    """Файл частями dst.p0, dst.p1, … по SPLIT_AT байт; сначала во временные, потом переименование —
    прерванная сборка не оставит неполного набора с .p0."""
    n = (len(data) + SPLIT_AT - 1) // SPLIT_AT
    for i in reversed(range(n)):   # .p0 — последним: по нему сборка считает файл готовым
        tmp = f'{dst}.p{i}.tmp'
        with open(tmp, 'wb') as f:
            f.write(data[i * SPLIT_AT:(i + 1) * SPLIT_AT])
        os.replace(tmp, f'{dst}.p{i}')


def split_big(dst):
    """Целый файл больше SPLIT_AT (от прошлой сборки) — заменить частями."""
    if os.path.getsize(dst) > SPLIT_AT:
        with open(dst, 'rb') as f:
            write_parts(dst, f.read())
        os.remove(dst)   # только внутри dist/site: файл, который сборка сама и записала

# правки страниц для публичной сборки: (файл, было, стало) — «было» обязано встретиться ровно один раз
PATCHES = [
    ('geo.html', ' Сложность локаций размечается в <a href="admin.html">админке</a>.', ''),
]


class Store:
    """Хранилище по содержимому: out/a/xx/sha1.ext[.gz]."""

    def __init__(self, site, cache_path, jobs):
        self.site, self.cache_path = site, cache_path
        try:
            with open(cache_path, encoding='utf-8') as f:
                self.cache = json.load(f)
        except (OSError, ValueError):
            self.cache = {}
        self.pool = ThreadPoolExecutor(jobs)
        self.pending = {}          # имя в a/ -> future записи
        self.used = set()
        self.seen_src = set()
        self.stats = {'src_files': 0, 'src_bytes': 0, 'new_files': 0}

    def _sha1_file(self, path):
        st = os.stat(path)
        key = os.path.relpath(path, VIEWER).replace('\\', '/')
        c = self.cache.get(key)
        if c and c[0] == st.st_size and c[1] == st.st_mtime_ns:
            return c[2], st.st_size
        h = hashlib.sha1()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        self.cache[key] = [st.st_size, st.st_mtime_ns, h.hexdigest()]
        return h.hexdigest(), st.st_size

    def _write(self, rel, data=None, src=None, gz=False):
        dst = os.path.join(self.site, rel)
        if os.path.exists(dst):
            split_big(dst)   # целый файл от прошлой сборки, если он великоват для Cloudflare
            return
        if os.path.exists(dst + '.p0'):
            return
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if data is None:
            with open(src, 'rb') as f:
                data = f.read()
        if gz:
            data = gzip.compress(data, 9, mtime=0)
        if len(data) > SPLIT_AT:
            write_parts(dst, data)
        else:
            tmp = dst + '.tmp'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, dst)
        self.stats['new_files'] += 1

    def _name(self, sha, ext, stem=''):
        # у текстур в имени остаётся исходное имя: index.html выбирает режим прозрачности по нему
        # (__, _spec, alfa, torn…). Одинаковые по содержимому, но по-разному названные — разные файлы.
        gz = ext.lower() in GZ_EXT
        tail = '-' + re.sub(r'[^0-9a-z_.-]', '_', stem.lower()) if stem else ''
        return f'a/{sha[:2]}/{sha}{tail}{ext.lower()}' + ('.gz' if gz else ''), gz

    def put_file(self, path):
        sha, size = self._sha1_file(path)
        if path not in self.seen_src:
            self.seen_src.add(path)
            self.stats['src_files'] += 1
            self.stats['src_bytes'] += size
        stem, ext = os.path.splitext(os.path.basename(path))
        is_tex = os.path.basename(os.path.dirname(path)).lower() == 'tex'
        rel, gz = self._name(sha, ext, stem if is_tex else '')
        self._submit(rel, src=path, gz=gz)
        return rel

    def put_bytes(self, data, ext):
        rel, gz = self._name(hashlib.sha1(data).hexdigest(), ext)
        self._submit(rel, data=data, gz=gz)
        return rel

    def _submit(self, rel, **kw):
        self.used.add(rel)
        if rel not in self.pending:
            self.pending[rel] = self.pool.submit(self._write, rel, **kw)

    def finish(self):
        for f in self.pending.values():
            f.result()
        self.pool.shutdown()
        tmp = self.cache_path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(self.cache, f, separators=(',', ':'))
        os.replace(tmp, self.cache_path)


def read_locs():
    s = open(os.path.join(VIEWER, 'locations.js'), encoding='utf-8').read().strip()
    m = re.fullmatch(r'window\.RQ_LOCS\s*=\s*(\[.*\]);?', s, re.S)
    if not m:
        sys.exit('locations.js: неожиданный формат')
    return json.loads(m.group(1))


def build_loc(store, loc):
    d = os.path.join(VIEWER, str(loc['id']))
    with open(os.path.join(d, 'scene.json'), encoding='utf-8') as f:
        S = json.load(f)
    missing = []

    def walk(x):
        if isinstance(x, str):
            if FILE_RE.match(x):
                p = os.path.join(d, x)
                if os.path.exists(p):
                    return store.put_file(p)
                missing.append(x)
            return x
        if isinstance(x, list):
            return [walk(v) for v in x]
        if isinstance(x, dict):
            return {k: walk(v) for k, v in x.items()}
        return x

    S = walk(S)
    if os.path.exists(os.path.join(d, 'masks.bin')):
        S['masks'] = store.put_file(os.path.join(d, 'masks.bin'))
    f = {'scene': store.put_bytes(json.dumps(S, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), '.json')}
    for name in ('map', 'minimap'):
        p = os.path.join(d, name + '.png')
        if os.path.exists(p):
            f[name] = store.put_file(p)
    return f, missing


def copy_static(site):
    for rel in STATIC_FILES:
        dst = os.path.join(site, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(os.path.join(VIEWER, rel), dst)
    for rel in STATIC_DIRS:
        dst = os.path.join(site, rel)
        if os.path.isdir(dst):
            shutil.rmtree(dst)   # только внутри dist/site: копия, которую сборка сама и сделала
        shutil.copytree(os.path.join(VIEWER, rel), dst)
    for rel, old, new in PATCHES:
        p = os.path.join(site, rel)
        s = open(p, encoding='utf-8').read()
        if s.count(old) != 1:
            sys.exit(f'{rel}: правка не применилась (фрагмент найден {s.count(old)} раз): {old!r}')
        with open(p, 'w', encoding='utf-8', newline='') as fh:
            fh.write(s.replace(old, new))


def csp_for(site, api):
    """Content-Security-Policy страниц игры. Встроенные <script> разрешены по SHA-256 (считаются по готовым
    файлам после PATCHES), а не 'unsafe-inline' — иначе CSP от XSS не защищает. Внешний скрипт один:
    виджет telegram.org (окно входа Telegram.Login.auth). Стили — 'unsafe-inline': в разметке атрибуты style."""
    hashes = set()
    for rel in ('geo.html', 'index.html', 'mobile.html'):
        s = open(os.path.join(site, rel), encoding='utf-8').read()
        for m in re.finditer(r'<script(\s[^>]*)?>(.*?)</script>', s, re.S):
            if 'src=' not in (m.group(1) or ''):
                hashes.add("'sha256-" + base64.b64encode(hashlib.sha256(m.group(2).encode('utf-8')).digest()).decode() + "'")
    connect = ["'self'"]
    if api:   # API на другом адресе (--api): и HTTP, и WebSocket дуэлей
        o = re.match(r'^(https?)://[^/]+', api).group(0)
        connect += [o, re.sub(r'^http', 'ws', o)]
    return '; '.join([
        "default-src 'self'",
        "script-src 'self' https://telegram.org " + ' '.join(sorted(hashes)),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        'connect-src ' + ' '.join(connect),
        "worker-src 'self' blob:",
        "frame-src 'self' https://oauth.telegram.org",
        "frame-ancestors 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
    ])


def write_headers(site, api):
    with open(os.path.join(site, '_headers'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n'
                 '/*.html\n  Cache-Control: no-cache\n  Content-Security-Policy: ' + csp_for(site, api) + '\n'
                 '/a/*\n  Cache-Control: public, max-age=31536000, immutable\n'
                 '/vendor/*\n  Cache-Control: public, max-age=86400\n'
                 '/worldmap/*\n  Cache-Control: public, max-age=86400\n'
                 '/*.js\n  Cache-Control: no-cache\n'
                 '/*.json\n  Cache-Control: no-cache\n')
    with open(os.path.join(site, '_redirects'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('/ /geo.html 302\n')


def report(site, store, n_locs, skipped, missing, t0):
    files, total, biggest = 0, 0, (0, '')
    for dp, _, fs in os.walk(site):
        for fn in fs:
            p = os.path.join(dp, fn)
            sz = os.path.getsize(p)
            files += 1
            total += sz
            biggest = max(biggest, (sz, os.path.relpath(p, site)))
    orphans = []
    adir = os.path.join(site, 'a')
    for dp, _, fs in os.walk(adir):
        for fn in fs:
            rel = PART_RE.sub('', os.path.relpath(os.path.join(dp, fn), site).replace('\\', '/'))
            if rel not in store.used:
                orphans.append(rel)
    print(f'\nлокаций: {n_locs}, пропущено (нет scene.json): {len(skipped)} {skipped[:10]}')
    print(f'файлов локаций: {store.stats["src_files"]} ({store.stats["src_bytes"] / 1e9:.2f} ГБ исходников)')
    print(f'в a/: уникальных {len(store.used)}, записано новых {store.stats["new_files"]}')
    print(f'dist/site: {files} файлов, {total / 1e9:.2f} ГБ; самый большой {biggest[1]} — {biggest[0] / 1e6:.1f} МБ')
    print(f'лимит статики Cloudflare: {files} из {PAGES_MAX_FILES} файлов')
    if files > PAGES_MAX_FILES:
        print(f'!! больше {PAGES_MAX_FILES} файлов — Cloudflare не примет, см. server/extras/r2/README.md')
    if biggest[0] > PAGES_MAX_FILE:
        print(f'!! есть файлы больше 25 МиБ — Cloudflare их не примет')
    if missing:
        print(f'нет файлов, на которые ссылается scene.json: {len(missing)}, например {missing[:5]}')
    if orphans:
        print(f'лишние файлы в a/ (от прошлых сборок, можно удалить): {len(orphans)}')
    print(f'время: {time.time() - t0:.0f} с')


def main():
    for st in (sys.stdout, sys.stderr):
        st.reconfigure(encoding='utf-8', errors='replace')
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=DEFAULT_OUT)
    ap.add_argument('--only', help='через запятую ID локаций (для пробы)')
    ap.add_argument('--jobs', type=int, default=os.cpu_count() or 4)
    ap.add_argument('--api', default='', help='адрес API (пусто — тот же сайт)')
    a = ap.parse_args()
    t0 = time.time()
    site = os.path.join(a.out, 'site')
    os.makedirs(site, exist_ok=True)
    store = Store(site, os.path.join(a.out, 'build-cache.json'), a.jobs)
    only = set(a.only.split(',')) if a.only else None
    out_locs, skipped, missing = [], [], []
    locs = read_locs()
    for i, loc in enumerate(locs):
        if only and str(loc['id']) not in only:
            continue
        if not os.path.exists(os.path.join(VIEWER, str(loc['id']), 'scene.json')):
            skipped.append(loc['id'])
            continue
        f, miss = build_loc(store, loc)
        missing += [f'{loc["id"]}/{m}' for m in miss]
        out_locs.append({**loc, 'f': f})
        print(f'[{i + 1}/{len(locs)}] {loc["id"]} {loc.get("name", "")}', flush=True)
    store.finish()
    copy_static(site)
    write_headers(site, a.api.rstrip("/"))
    with open(os.path.join(site, 'config.js'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('// адрес API сервера; пусто — тот же сайт (/api/…)\nwindow.RQ_API = ' + json.dumps(a.api.rstrip('/')) + ';\n')
    with open(os.path.join(site, 'locations.js'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('window.RQ_LOCS = ' + json.dumps(out_locs, ensure_ascii=False, separators=(',', ':')) + ';\n')
    report(site, store, len(out_locs), skipped, missing, t0)


if __name__ == '__main__':
    main()
