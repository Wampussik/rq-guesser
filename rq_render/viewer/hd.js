// HD-режим вьюера (index.html?hd=1): «как выглядел бы RQ на современном рендере».
//  - текстуры — нейроапскейл Real-ESRGAN (<ID>/tex_hd/, делает rq_render/tools/upscale.pl в клиенте);
//    в списке нет — берётся родной DDS;
//  - материалы Lambert -> Standard (PBR, металличность 0): диффуз тот же, плюс блик и рельеф
//    по яркости самой текстуры (bumpMap = map);
//  - постобработка: MSAA-цель, GTAO (затенение в углах и щелях), bloom по ярким местам, тонмаппинг ACES.
// В обычном режиме модуль не грузится, index.html работает как раньше.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

// список HD-текстур локации: { 'tex/<имя>.dds': 'tex_hd/<имя>.webp' } или {} если апскейла нет
export async function hdList(loc) {
  try { const r = await fetch(`${loc}/tex_hd/list.json`, { cache: 'no-cache' }); return r.ok ? (await r.json()).tex || {} : {}; }
  catch { return {}; }
}

const loader = new THREE.TextureLoader();
// webp — обычная картинка: в отличие от DDS её строки three.js по умолчанию переворачивает, а UV
// мешей посчитаны под DDS (сверху вниз) — поэтому flipY = false. Мипмапы строит сам three.js.
export function hdTexture(url, maxAniso) {
  const t = loader.load(url); t.flipY = false; t.anisotropy = maxAniso; return t;
}

// Подобрано на Варлоне (28.11.2026): палитра RQ рассчитана на вывод без тонмаппинга — ACES и bloom с низким
// порогом выжигали светлую площадь в белое. Поэтому тонмаппинг по умолчанию выключен (есть галка), bloom —
// только по тому, что ярче 1 (блики, огонь, небо).
export const opts = { bump: 0.6, rough: 0.85, ao: true, aoI: 1.0, bloom: true, bloomS: 0.15, bloomT: 1.0, aces: false, exposure: 1.0 };

// Lambert -> Standard с теми же картой, режимом прозрачности и патчами шейдера
const upg = new Map();
function upgrade(m) {
  if (!m || !m.isMeshLambertMaterial) return m;
  let s = upg.get(m); if (s) return s;
  s = new THREE.MeshStandardMaterial({ map: m.map, color: m.color, side: m.side, alphaTest: m.alphaTest, transparent: m.transparent,
    depthWrite: m.depthWrite, opacity: m.opacity, roughness: opts.rough, metalness: 0 });
  // рельеф по яркости текстуры — только на непрозрачных (на листве и решётках даёт рябь по краю выреза)
  if (m.map && !m.transparent && !m.alphaTest) { s.bumpMap = m.map; s.bumpScale = opts.bump; }
  if (m.onBeforeCompile && m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile) s.onBeforeCompile = m.onBeforeCompile;
  const key = m.customProgramCacheKey?.(); if (key && key !== m.onBeforeCompile.toString()) s.customProgramCacheKey = () => 'hd-' + key;
  s.userData = { ...m.userData, lambert: m };
  upg.set(m, s); return s;
}
// пройти по сцене и заменить материалы (вызывать после постройки сцены и после пересборки тайлов)
export function upgradeScene(root) {
  root.traverse(o => { if (o.isMesh && !o.userData.noHd) o.material = Array.isArray(o.material) ? o.material.map(upgrade) : upgrade(o.material); });
}
export function setBump(v) { opts.bump = v; for (const s of upg.values()) if (s.bumpMap) s.bumpScale = v; }
export function setRough(v) { opts.rough = v; for (const s of upg.values()) s.roughness = v; }

export function makeComposer(renderer, scene, camera) {
  const tm = on => { opts.aces = on; renderer.toneMapping = on ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping; };
  tm(opts.aces); renderer.toneMappingExposure = opts.exposure;
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rt = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, rt);
  composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(innerWidth, innerHeight);
  composer.addPass(new RenderPass(scene, camera));
  const ao = new GTAOPass(scene, camera, innerWidth, innerHeight);
  // радиус в мировых единицах (тайл = 16, персонаж ~2): затенение под карнизами, в углах, у подножий
  ao.updateGtaoMaterial({ radius: 1.2, distanceExponent: 1.5, thickness: 1.5, scale: 1.0, samples: 16 });
  ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
  ao.blendIntensity = opts.aoI;
  composer.addPass(ao);
  const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), opts.bloomS, 0.5, opts.bloomT);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  addEventListener('resize', () => composer.setSize(innerWidth, innerHeight));
  return { composer, ao, bloom,
    setAo(on) { opts.ao = on; ao.enabled = on; }, setAoI(v) { opts.aoI = v; ao.blendIntensity = v; },
    setBloom(on) { opts.bloom = on; bloom.enabled = on; }, setBloomS(v) { opts.bloomS = v; bloom.strength = v; },
    setAces: tm, setExposure(v) { opts.exposure = v; renderer.toneMappingExposure = v; } };
}

// панель HD поверх HUD вьюера
export function hdPanel(hud, ctl, count) {
  const d = document.createElement('div'); d.style.cssText = 'margin-top:6px;padding-top:6px;border-top:1px solid #fff3';
  const rng = (lab, min, max, step, val, fn) => {
    const l = document.createElement('label'); l.textContent = lab + ' ';
    const i = Object.assign(document.createElement('input'), { type: 'range', min, max, step, value: val }); i.style.cssText = 'width:80px;vertical-align:middle';
    i.oninput = () => fn(+i.value); l.append(i); return l;
  };
  const chk = (lab, val, fn) => {
    const l = document.createElement('label'); const i = Object.assign(document.createElement('input'), { type: 'checkbox', checked: val });
    i.onchange = () => fn(i.checked); l.append(i, ' ' + lab); return l;
  };
  const b = document.createElement('b'); b.textContent = `HD: нейро-текстуры ${count} · `; d.append(b,
    chk('AO', opts.ao, ctl.setAo), rng('сила', 0, 1, 0.05, opts.aoI, ctl.setAoI),
    chk('bloom', opts.bloom, ctl.setBloom), rng('', 0, 1, 0.02, opts.bloomS, ctl.setBloomS),
    rng('рельеф', 0, 3, 0.05, opts.bump, setBump), rng('матовость', 0.3, 1, 0.02, opts.rough, setRough),
    chk('ACES', opts.aces, ctl.setAces), rng('экспозиция', 0.6, 1.6, 0.02, opts.exposure, ctl.setExposure));
  hud.append(d);
}
