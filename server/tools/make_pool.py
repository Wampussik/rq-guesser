"""Собирает server/src/pool.json — локации для задания дня и дуэлей с точками старта.

Источники (rq_render/viewer): locations.js (ID, название, bound), admin.json (сложность, исключённые)
и spots.json (точки старта, найденные страницей spots.html). Отбор локаций — как POOL в geo.html:
есть обе карты, bound не меньше 8 тайлов по большей стороне, не исключена в админке. Локации без точек
в пул не попадают (о них — предупреждение).

Запуск: py -3 tools/make_pool.py   (или npm run pool в папке server)
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
VIEWER = os.path.normpath(os.path.join(HERE, '..', '..', 'rq_render', 'viewer'))
OUT = os.path.normpath(os.path.join(HERE, '..', 'src', 'pool.json'))


def read_js(path, prefix):
    s = open(path, encoding='utf-8').read().strip()
    if not s.startswith(prefix):
        sys.exit(f'{path}: неожиданный формат')
    return json.loads(s[len(prefix):].rstrip(';'))


def load_json(path, default):
    try:
        return json.load(open(path, encoding='utf-8'))
    except FileNotFoundError:
        return default


def main():
    locs = read_js(os.path.join(VIEWER, 'locations.js'), 'window.RQ_LOCS =')
    admin = load_json(os.path.join(VIEWER, 'admin.json'), {})
    spots = load_json(os.path.join(VIEWER, 'spots.json'), {}).get('locs', {})
    types, rate = admin.get('types', {}), dict(admin.get('rate', {}))
    for i, t in types.items():
        if t == 'hard':
            rate.setdefault(i, {'n': 3, 'p': 3})
    pool, nospots = [], []
    for l in locs:
        b = l.get('bound')
        if not (l.get('map') and l.get('minimap') and b and max(b[2] - b[0], b[3] - b[1]) >= 8):
            continue
        i = str(l['id'])
        if types.get(i) == 'off':
            continue
        s = spots.get(i) or []
        if not s:
            nospots.append(f"{i} {l.get('name')}")
            continue
        r = rate.get(i, {})
        pool.append({'id': l['id'], 'name': l.get('name'), 'b': b, 'n': r.get('n') or 1, 'p': r.get('p') or 1, 's': s})
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(pool, f, ensure_ascii=False, separators=(',', ':'))
    print(f'{OUT}: {len(pool)} локаций, {sum(len(l["s"]) for l in pool)} точек')
    if nospots:
        print(f'Без точек (не в пуле) — {len(nospots)}; запусти spots.html:')
        for x in nospots[:20]:
            print('  ', x)
        if len(nospots) > 20:
            print(f'   … и ещё {len(nospots) - 20}')


if __name__ == '__main__':
    main()
