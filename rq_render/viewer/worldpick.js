// Выбор локации по карте мира (ui/forms/map.form -> worldmap.js, см. tools/export_worldmap.pl).
//   worldPicker(el, { world, locs, isOn, onPick }) -> { setSelected(id|null), refresh(), ready, destroy() }
//   world  - window.RQ_WORLD ({ bg, w, h, regions: [{ id, x, y, w, h, img, hover }] }, пиксели подложки)
//   locs   - window.RQ_LOCS ([{ id, name, lv }]) - для подписи
//   isOn   - id -> bool; false: регион затемнён и не кликается
//   onPick - id -> void
// Попадание — по альфе маски региона (внеэкранный canvas), не по прямоугольнику.
// Подложка вписывается в el с сохранением пропорций, по центру; размер el задаёт вызывающий.
const css = (name, dflt) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || dflt;

export function worldPicker(el, { world, locs = [], isOn = () => true, onPick = () => {} }) {
  const byId = new Map(locs.map(l => [String(l.id), l]));
  const stage = document.createElement('div');
  stage.style.cssText = 'position:absolute;left:0;top:0;width:' + world.w + 'px;height:' + world.h +
    'px;transform-origin:0 0;user-select:none';
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  el.style.overflow = 'hidden';
  const mk = (src, x, y, w, h) => { const i = document.createElement('img'); i.src = src; i.draggable = false;
    i.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;pointer-events:none`; return i };
  stage.appendChild(mk(world.bg, 0, 0, world.w, world.h));

  const regs = world.regions.map(r => ({ ...r, hov: mk(r.hover, r.x, r.y, r.w, r.h), alpha: null, dim: null }));
  for (const r of regs) { r.hov.style.display = 'none'; stage.appendChild(r.hov) }
  const label = document.createElement('div');
  // подпись региона — тёмный тултип (как в макете геогессера): название, уровни, что будет по клику
  label.style.cssText = 'position:absolute;display:none;pointer-events:none;white-space:nowrap;padding:8px 12px;border-radius:8px;' +
    'font:14px/1.3 var(--font,system-ui,sans-serif);box-shadow:0 8px 24px rgba(16,40,80,.28);z-index:2;flex-direction:column;gap:4px';
  el.appendChild(stage); el.appendChild(label);

  // маски: альфа normal и hover (берём максимум — у части регионов normal пустая)
  const loadImg = src => new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = src });
  const ready = Promise.all(regs.map(async r => {
    const [a, b] = await Promise.all([loadImg(r.img), loadImg(r.hover)]);
    const cv = document.createElement('canvas'); cv.width = r.w; cv.height = r.h;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    if (a) cx.drawImage(a, 0, 0, r.w, r.h);
    if (b) cx.drawImage(b, 0, 0, r.w, r.h);
    r.alpha = cx.getImageData(0, 0, r.w, r.h).data;
    // затемнение: чёрная заливка по маске
    const d = document.createElement('canvas'); d.width = r.w; d.height = r.h; const dx = d.getContext('2d');
    dx.drawImage(cv, 0, 0); dx.globalCompositeOperation = 'source-in'; dx.fillStyle = 'rgba(0,0,0,.6)'; dx.fillRect(0, 0, r.w, r.h);
    d.style.cssText = `position:absolute;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;pointer-events:none;display:none`;
    r.dim = d; stage.insertBefore(d, regs[0].hov);
  })).then(() => refresh());

  let scale = 1, ox = 0, oy = 0, hover = null, selected = null;
  const fit = () => { const cw = el.clientWidth, ch = el.clientHeight; if (!cw || !ch) return;
    scale = Math.min(cw / world.w, ch / world.h); ox = (cw - world.w * scale) / 2; oy = (ch - world.h * scale) / 2;
    stage.style.transform = `translate(${ox}px,${oy}px) scale(${scale})` };
  const ro = new ResizeObserver(fit); ro.observe(el); fit();

  const on = r => { try { return isOn(r.id) !== false } catch { return true } };
  function paint() {
    const brand = css('--rq-accent', css('--wa-color-brand-fill-loud', '#1A66D6'));
    for (const r of regs) {
      const sel = String(r.id) === String(selected);
      r.hov.style.display = (r === hover || sel) ? '' : 'none';
      r.hov.style.filter = sel ? `drop-shadow(0 0 3px ${brand}) drop-shadow(0 0 1px ${brand})` : '';
      if (r.dim) r.dim.style.display = on(r) ? 'none' : '';
    }
  }
  function refresh() { if (hover && !on(hover)) hover = null; paint() }

  const hit = ev => { const b = el.getBoundingClientRect();
    const x = (ev.clientX - b.left - ox) / scale, y = (ev.clientY - b.top - oy) / scale;
    for (let i = regs.length - 1; i >= 0; i--) { const r = regs[i]; if (!r.alpha) continue;
      const px = Math.floor(x - r.x), py = Math.floor(y - r.y);
      if (px < 0 || py < 0 || px >= r.w || py >= r.h) continue;
      if (r.alpha[(py * r.w + px) * 4 + 3] > 24) return r }
    return null };
  function showLabel(r, ev) {
    if (!r) { label.style.display = 'none'; return }
    const l = byId.get(String(r.id)), lv = !l?.lv ? '' : +l.lv[1] ? `ур. ${l.lv[0]}–${l.lv[1]}` : +l.lv[0] ? `ур. ${l.lv[0]}+` : '';
    const row = (t, s) => { const d = document.createElement('div'); d.textContent = t; d.style.cssText = s; return d };
    const head = row(l ? l.name : String(r.id), 'font-size:15px;font-weight:700');
    if (lv) { const s = document.createElement('span'); s.textContent = '  ' + lv; s.style.cssText = 'font-size:13px;font-weight:400;opacity:.8'; head.appendChild(s) }
    label.replaceChildren(head, row(on(r) ? 'Клик — открыть карту локации' : 'Не участвует в этой игре', 'font-size:12px;opacity:.75'));
    label.style.background = css('--rq-text', '#14243A'); label.style.color = '#fff';
    const b = el.getBoundingClientRect(); label.style.display = 'flex';
    const x = Math.max(0, Math.min(ev.clientX - b.left + 14, b.width - label.offsetWidth));
    const y = Math.max(0, Math.min(ev.clientY - b.top + 16, b.height - label.offsetHeight));
    label.style.left = x + 'px'; label.style.top = y + 'px';
  }
  const move = ev => { const r = hit(ev); const h = r && on(r) ? r : null;
    if (h !== hover) { hover = h; paint() }
    el.style.cursor = h ? 'pointer' : '';
    showLabel(r, ev) };
  const leave = () => { hover = null; paint(); label.style.display = 'none'; el.style.cursor = '' };
  const click = ev => { const r = hit(ev); if (r && on(r)) onPick(r.id) };
  el.addEventListener('pointermove', move); el.addEventListener('pointerleave', leave); el.addEventListener('click', click);

  return {
    setSelected(id) { selected = id == null ? null : id; paint() },
    refresh, ready,
    destroy() { ro.disconnect(); el.removeEventListener('pointermove', move); el.removeEventListener('pointerleave', leave);
      el.removeEventListener('click', click); stage.remove(); label.remove() },
  };
}
