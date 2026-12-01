"""Локальный сервер вьюера: раздаёт viewer/ и принимает настройки админки и замечания обзора 3D.

  GET  /admin.json        - настройки (типы локаций, ручная привязка карт); нет файла - пустые
  POST /api/admin         - перезаписать admin.json (тело - JSON, Content-Type: application/json)
  GET  /review.json       - замечания обзора 3D (review.html); нет файла - пустые
  POST /api/review        - перезаписать review.json (JSON)
  POST /api/review-shot?loc=ID   - сохранить скриншот (тело - image/jpeg) в review/ID-время.jpg, ответ {"name": ...}
  POST /api/review-shot-del      - удалить скриншот, тело {"name": "review/....jpg"}
  GET  /spots.json        - точки старта для задания дня и дуэлей (spots.html); нет файла - пустые
  POST /api/spots         - перезаписать spots.json (JSON)

Файлы, запрошенные с ?v=... (меши, текстуры, маски - версия из scene.json, см. locfiles.js), отдаются
с «кэшировать навсегда»: повторно открытая локация грузится из кэша браузера.
HTTP/1.1 с keep-alive: сотни мелких файлов локации не открывают каждый своё соединение.

Слушает только 127.0.0.1. Запуск: py -3 server.py [порт]  (по умолчанию 8765).
"""
import json
import os
import re
import sys
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
ADMIN = os.path.join(ROOT, 'admin.json')
REVIEW = os.path.join(ROOT, 'review.json')
SHOTS = os.path.join(ROOT, 'review')
SPOTS = os.path.join(ROOT, 'spots.json')
EMPTY = {'types': {}, 'calib': {}}


def write_json(path, data):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1, sort_keys=True)
    os.replace(tmp, path)


class Handler(SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def end_headers(self):
        path, _, query = self.path.partition('?')
        if re.search(r'(^|&)v=', query):
            # версия в адресе - содержимое по этому адресу не меняется
            self.send_header('Cache-Control', 'public, max-age=31536000, immutable')
        elif path.endswith(('.html', '.js', '.json')):
            # код, настройки и список локаций подхватываются сразу: браузер каждый раз сверяется с файлом
            self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_empty(self):
        self.send_response(204)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/admin.json' and not os.path.exists(ADMIN):
            return self.send_json(EMPTY)
        if path == '/review.json' and not os.path.exists(REVIEW):
            return self.send_json({'locs': {}})
        if path == '/spots.json' and not os.path.exists(SPOTS):
            return self.send_json({'locs': {}})
        super().do_GET()

    def read_body(self, limit, ctype):
        # чужая страница не должна уметь писать сюда: нужен наш Content-Type (для JSON и картинок это
        # форсирует CORS-preflight) и наш Host
        host = self.headers.get('Host', '')
        if not self.headers.get('Content-Type', '').startswith(ctype) or host.split(':')[0] not in ('127.0.0.1', 'localhost'):
            self.send_error(403)
            return None
        n = int(self.headers.get('Content-Length', 0))
        if n > limit:
            self.send_error(413)
            return None
        return self.rfile.read(n)

    def do_POST(self):
        path, _, query = self.path.partition('?')
        if path == '/api/admin':
            body = self.read_body(4_000_000, 'application/json')
            if body is None:
                return
            try:
                data = json.loads(body)
                assert isinstance(data, dict) and isinstance(data.get('types', {}), dict) and isinstance(data.get('calib', {}), dict)
            except Exception:
                return self.send_error(400)
            write_json(ADMIN, data)
            return self.send_empty()
        if path == '/api/review':
            body = self.read_body(8_000_000, 'application/json')
            if body is None:
                return
            try:
                data = json.loads(body)
                assert isinstance(data, dict) and isinstance(data.get('locs', {}), dict)
            except Exception:
                return self.send_error(400)
            write_json(REVIEW, data)
            return self.send_empty()
        if path == '/api/spots':
            body = self.read_body(32_000_000, 'application/json')
            if body is None:
                return
            try:
                data = json.loads(body)
                assert isinstance(data, dict) and isinstance(data.get('locs'), dict)
            except Exception:
                return self.send_error(400)
            write_json(SPOTS, data)
            return self.send_empty()
        if path == '/api/review-shot':
            m = re.fullmatch(r'loc=(\d{1,12})', query)
            if not m:
                return self.send_error(400)
            body = self.read_body(8_000_000, 'image/jpeg')
            if body is None:
                return
            if not body.startswith(b'\xff\xd8'):
                return self.send_error(400)
            os.makedirs(SHOTS, exist_ok=True)
            name = f'{m.group(1)}-{time.strftime("%Y%m%d-%H%M%S")}-{int(time.time() * 1000) % 1000:03d}.jpg'
            with open(os.path.join(SHOTS, name), 'wb') as f:
                f.write(body)
            return self.send_json({'name': 'review/' + name})
        if path == '/api/review-shot-del':
            body = self.read_body(10_000, 'application/json')
            if body is None:
                return
            try:
                name = json.loads(body)['name']
                m = re.fullmatch(r'review/(\d{1,12}-[\d-]+\.jpg)', name)
                assert m
            except Exception:
                return self.send_error(400)
            try:
                os.remove(os.path.join(SHOTS, m.group(1)))
            except FileNotFoundError:
                pass
            return self.send_empty()
        self.send_error(404)

    def log_message(self, fmt, *args):
        if self.command == 'POST' or '/admin' in self.path or '/review' in self.path or '/spots' in self.path:
            super().log_message(fmt, *args)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    srv = ThreadingHTTPServer(('127.0.0.1', port), partial(Handler, directory=ROOT))
    print(f'http://127.0.0.1:{port}/  (админка: /admin.html, обзор 3D: /review.html)')
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
