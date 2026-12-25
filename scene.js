// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * scene.js: the WebGL scene engine behind the LLM value map: one dark glossy glass sheet.
 *
 * three.js r187 (npm three@0.187.0), vendored unmodified from the package (sha256 checked against jsDelivr's listing):
 *   ./vendor/three.module.js  104f56145899722094556490d787aae0617cc2fc3382f31df02d724ea1aee341
 *   ./vendor/three.core.js    613e370f76638fdef83926642bf256dc9615684922de1ce1f63a8583e5d78578
 *   ./vendor/addons/ = examples/jsm/{environments/RoomEnvironment, postprocessing/{EffectComposer,
 *     UnrealBloomPass, OutputPass, ShaderPass, MaskPass, Pass}, shaders/{CopyShader, LuminosityHighPassShader,
 *     OutputShader}}.js. MIT licence: ./vendor/LICENSE.
 * The addons import the bare specifier 'three', so every page that loads this module needs an import map:
 *   <script type="importmap">{ "imports": { "three": "./vendor/three.module.js" } }</script>
 *
 * API
 *   const scene = createScene(container, {
 *     domain: { x: [xmin, xmax], y: [ymin, ymax] },  // x = the (stretched) price-axis coordinate, y = score points
 *     floor: [[x0, y0, x1, y1], ...],              // straight floor lines, in domain units
 *     inv(u),                                      // axis coordinate -> log2(USD per task); optional, for the sheet's grid
 *   });  // throws an Error if WebGL 2 is unavailable
 *   Controls: left-drag pans, wheel zooms toward the cursor, right-drag or Ctrl+drag orbits (yaw +-30 deg, pitch 25-60).
 *
 *   scene.setTerrain(heightAt(x, y))   height 0..1; x in domain units, y in score points; redraws the sheet
 *   scene.setZones([{ x, y, color }])  colour tints on the sheet, at data (x, y)
 *   scene.setPadding({ top, right, bottom, left })   px covered by panels; used by the next flyTo / fitAll
 *   scene.flyTo({ x, y, zoom } | { bounds: [x0, y0, x1, y1] })   scene.fitAll()   scene.zoomBy(factor)
 *   scene.getView() -> { x, y, zoom }   zoom = 1 at fitAll() (the whole domain), grows when zooming in
 *   scene.project(x, y, onSurface = true, out?) -> { left, top, visible }
 *   scene.at(x, y, h) -> [left, top]   screen position at height h above the floor
 *   scene.onFrame(cb) -> unsubscribe;  scene.resize(force = false);  scene.dispose()
 *   scene.canvas (role="img", the app sets aria-label), scene.container, scene.stats
 *
 * Not built yet: lens morph and glides (switches are instant), keyboard, touch gestures, inertia, animated flyTo.
 */
import * as THREE from './vendor/three.module.js';
import { RoomEnvironment } from './vendor/addons/environments/RoomEnvironment.js';
import { EffectComposer } from './vendor/addons/postprocessing/EffectComposer.js';
import { Pass, FullScreenQuad } from './vendor/addons/postprocessing/Pass.js';
import { UnrealBloomPass } from './vendor/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from './vendor/addons/postprocessing/OutputPass.js';

const DEG = Math.PI / 180;
const FOV = 30, YAW0 = -13 * DEG, PITCH0 = 34 * DEG;
const YAW_LIM = 30 * DEG, PITCH_MIN = 25 * DEG, PITCH_MAX = 60 * DEG;
const DRAG_PX = 5, ZOOM_MIN = 0.8, ZOOM_MAX = 12;
const PAD = { top: 112, right: 120, bottom: 116, left: 104 };  // px covered by the page's panels, until setPadding()
const HEIGHT = 3.3, BASE = 0.012, GLASS = 0.36, DRAPE = 0.8, DEPTH = 7;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// ------------------------------------------------------------------------------------------------ helpers
/*
 * Renders the scene into its own multisampled HDR target, then copies the resolved image into the composer's plain buffer.
 * This keeps MSAA out of the composer's buffers: three.js calls invalidateFramebuffer() on an MSAA colour buffer after
 * resolving it, and UnrealBloomPass blends onto its input buffer afterwards, which the WebGL spec leaves undefined.
 */
class MsaaScenePass extends Pass {
  constructor(scene, camera, samples) {
    super();
    this.needsSwap = false;
    this.scene = scene; this.camera = camera;
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples });
    this.quad = new FullScreenQuad(new THREE.MeshBasicMaterial({ map: this.target.texture, blending: THREE.NoBlending,
      depthTest: false, depthWrite: false, toneMapped: false }));
  }
  setSize(w, h) { this.target.setSize(w, h); }
  render(renderer, writeBuffer, readBuffer) {
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(readBuffer);
    this.quad.render(renderer);
  }
  dispose() { this.target.dispose(); this.quad.material.dispose(); this.quad.dispose(); }
}

// Pixel ratio capped by the browser's renderbuffer/texture limit: a picture
// bigger than maxPx in either dimension leaves the canvas black (LibreWolf
// reports as little as 2048 px). An invalid maxPx means no limit from it.
export function capPixelRatio(w, h, devicePixelRatio, maxPx) {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  let cap = Math.min(2, dpr);
  if (Number.isFinite(maxPx) && maxPx > 0 && w > 0 && h > 0) cap = Math.min(cap, maxPx / Math.max(w, h));
  return cap;
}

function inject(mat, key, { vDecl = '', vMain = '', fDecl = '', fEmissive = '' }, uniforms = {}) {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\n' + vDecl)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + vMain);
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + fDecl)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n' + fEmissive);
  };
  mat.customProgramCacheKey = () => key;
  return mat;
}

// ------------------------------------------------------------------------------------------------ createScene
export function createScene(container, opts = {}) {
  if (!container) throw new Error('createScene: a container element is required');
  const T0 = performance.now();
  const dom = opts.domain || { x: [-8, 6], y: [0, 70] };
  const X0 = +dom.x[0], X1 = +dom.x[1], Y0 = +dom.y[0], Y1 = +dom.y[1];
  if (!(X1 > X0 && Y1 > Y0)) throw new Error('createScene: domain needs {x: [min, max], y: [min, max]} with max > min');
  const inv = opts.inv, pad = { ...PAD };
  const floorLines = opts.floor || [];

  // World: x -> X (1 unit per doubling), score -> -Z (smarter recedes), height -> Y.
  const XC = (X0 + X1) / 2, YC = (Y0 + Y1) / 2, KX = 1;
  const WD = (X1 - X0) * KX;
  const KZ = DEPTH / (Y1 - Y0);
  const DD = (Y1 - Y0) * KZ;
  const wx = (x) => (x - XC) * KX, wz = (y) => -(y - YC) * KZ;
  const SPAN = Math.max(WD, DD);

  // ---------------------------------------------------------------- DOM, renderer
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:pan-x pan-y;cursor:grab;outline-offset:-2px';
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  container.appendChild(canvas);
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, stencil: false, powerPreference: 'default' });
  if (!gl) { canvas.remove(); throw new Error('createScene: WebGL 2 is not available in this browser'); }
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ canvas, context: gl }); }
  catch (err) { canvas.remove(); throw new Error('createScene: WebGL could not start (' + err.message + ')'); }
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  renderer.shadowMap.autoUpdate = false;

  let W = Math.max(1, container.clientWidth), H = Math.max(1, container.clientHeight);
  // Sharpness is capped by what the browser can draw: LibreWolf and other privacy browsers report as little as
  // 2048 px, and a bigger picture leaves the canvas black.
  const maxPx = Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const pixelRatio = (w, h) => capPixelRatio(w, h, window.devicePixelRatio || 1, maxPx);
  const shadowPx = Number.isFinite(maxPx) && maxPx > 0 ? Math.min(2048, maxPx) : 2048;
  let dpr = pixelRatio(W, H);
  renderer.setPixelRatio(dpr);
  renderer.setSize(W, H, false);

  const scene3 = new THREE.Scene();
  scene3.background = new THREE.Color(0x04070c);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  scene3.environment = envTex;
  scene3.environmentIntensity = 0.16;
  const camera = new THREE.PerspectiveCamera(FOV, W / H, 0.1, 1000);
  const disposables = [envTex];
  const add = (obj, order = 0) => { obj.frustumCulled = false; obj.renderOrder = order; scene3.add(obj); return obj; };

  // ---------------------------------------------------------------- lights
  scene3.add(new THREE.HemisphereLight(0x3a5f86, 0x05070a, 0.5));
  const key = new THREE.DirectionalLight(0xfff4e8, 1.7);
  key.position.set(-0.55 * SPAN, 1.15 * SPAN, 0.75 * SPAN);
  key.castShadow = true;
  key.shadow.mapSize.set(shadowPx, shadowPx);
  key.shadow.radius = 14; key.shadow.blurSamples = 20; key.shadow.intensity = 0.75; key.shadow.bias = -0.0004;
  Object.assign(key.shadow.camera, { left: -0.75 * SPAN, right: 0.75 * SPAN, top: 0.75 * SPAN, bottom: -0.75 * SPAN, near: 0.1, far: 4 * SPAN });
  scene3.add(key, key.target);
  const rim = new THREE.DirectionalLight(0x8fdcff, 0.9);
  rim.position.set(0.7 * SPAN, 0.55 * SPAN, -1.1 * SPAN);
  scene3.add(rim, rim.target);

  // ---------------------------------------------------------------- terrain grid over the domain
  // 512x320 keeps the bilinear surfaceY() interpolation at every pin within
  // 0.01 of its exact value height (256x160 gave 0.013, 159x99 gave 0.035);
  // see tests/test_page.py::test_pin_height_matches_surface.
  const NX = 512, NZ = 320, VX = NX + 1, VZ = NZ + 1, NV = VX * VZ;
  const CX = (X1 - X0) / NX, CY = (Y1 - Y0) / NZ;
  const hd = new Float32Array(NV), Yd = new Float32Array(NV);
  const tmpA = new Float32Array(NV), tmpB = new Float32Array(NV);
  const tGeo = new THREE.BufferGeometry();
  const tPos = new Float32Array(NV * 3), tUv = new Float32Array(NV * 2);
  for (let j = 0; j < VZ; j++) for (let i = 0; i < VX; i++) {
    const k = j * VX + i;
    tPos[k * 3] = wx(X0 + i * CX); tPos[k * 3 + 2] = wz(Y0 + j * CY);
    tUv[k * 2] = inv ? inv(X0 + i * CX) : X0 + i * CX; tUv[k * 2 + 1] = Y0 + j * CY;
  }
  const tIdx = new Uint32Array(NX * NZ * 6);
  for (let j = 0, n = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    const a = j * VX + i, b = a + 1, c = a + VX, d = c + 1;
    tIdx[n++] = a; tIdx[n++] = b; tIdx[n++] = d; tIdx[n++] = a; tIdx[n++] = d; tIdx[n++] = c;
  }
  const tPosA = new THREE.BufferAttribute(tPos, 3), tNrmA = new THREE.BufferAttribute(new Float32Array(NV * 3), 3);
  const tColA = new THREE.BufferAttribute(new Float32Array(NV * 3), 3), tEmA = new THREE.BufferAttribute(new Float32Array(NV * 4), 4);
  tGeo.setAttribute('position', tPosA); tGeo.setAttribute('normal', tNrmA); tGeo.setAttribute('uv', new THREE.BufferAttribute(tUv, 2));
  tGeo.setAttribute('color', tColA); tGeo.setAttribute('aEm', tEmA);
  tGeo.setIndex(new THREE.BufferAttribute(tIdx, 1));
  disposables.push(tGeo);

  const GL_GRID = `
  float ln(float v) { float w = max(fwidth(v), 1e-5); return (1.0 - smoothstep(0.3, 1.1, abs(fract(v - 0.5) - 0.5) / w)) * (1.0 - smoothstep(0.15, 0.6, w)); }
  float sheet(vec2 d) { float l = d.x * 0.30103;      // price lines at 1, 2, 5, score lines every 10, fainter ones halfway
    float a = max(max(ln(l), ln(l - 0.30103)), max(ln(l - 0.69897), ln(d.y / 10.0)));
    float m = max(max(ln(l - 0.150515), ln(l - 0.5)), max(ln(l - 0.849485), ln(d.y / 10.0 - 0.5)));
    return max(a, 0.14 * m); }`;
  const TERRAIN_V = { vDecl: 'attribute vec4 aEm; varying vec4 vEm; varying vec2 vDD;',
    vMain: `vEm = aEm; vDD = uv;`, fDecl: 'varying vec4 vEm; varying vec2 vDD; uniform float uRim;' + GL_GRID };
  const mat = inject(new THREE.MeshPhysicalMaterial({
    color: 0xffffff, vertexColors: true, metalness: 0, roughness: 0.55, clearcoat: 0.25, clearcoatRoughness: 0.45,
    specularIntensity: 0.6, envMapIntensity: 0.35, transparent: true, side: THREE.DoubleSide, fog: false,
  }), 'terrain', { ...TERRAIN_V, fEmissive: `
    float line = ${DRAPE.toFixed(2)} * sheet(vDD);
    float fr = pow(1.0 - clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0), 4.0);
    #ifdef FLIP_SIDED
      line *= 0.3;
    #endif
    totalEmissiveRadiance += vEm.rgb * (line * 1.9 + fr * 0.25 * uRim);
    diffuseColor.a = clamp(max(${GLASS.toFixed(3)} + 0.45 * fr, line), 0.0, 1.0);` }, { uRim: { value: 1.1 } });
  disposables.push(mat);
  const terrain = add(new THREE.Mesh(tGeo, mat), 2);
  terrain.castShadow = true;

  // ---------------------------------------------------------------- floor: plain dark plane, with the floor grid lines just above it
  const L = 8 * SPAN;
  const floorGeo = new THREE.PlaneGeometry(2 * L, 2 * L).rotateX(-Math.PI / 2);
  add(new THREE.Mesh(floorGeo, new THREE.MeshBasicMaterial({ color: 0x04070c, fog: false })), 0);
  scene3.fog = new THREE.Fog(0x04070c, 30, 80);
  disposables.push(floorGeo);

  { const p = [], v = (a, b) => p.push(wx(a), 0.01, wz(b));
    for (const [a, b, c, d] of floorLines) { v(a, b); v(c, d); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(p), 3));
    const gridMat = new THREE.LineBasicMaterial({ color: 0x8494a5, transparent: true, opacity: 0.2, fog: false });
    disposables.push(g, gridMat);
    add(new THREE.LineSegments(g, gridMat), 1); }
  // ---------------------------------------------------------------- post: MSAA scene, bloom, tone mapping
  const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
  const scenePass = new MsaaScenePass(scene3, camera, 4);
  const bloom = new UnrealBloomPass(new THREE.Vector2(W, H), 0.4, 0.5, 0.85);
  composer.addPass(scenePass);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  composer.setPixelRatio(dpr); composer.setSize(W, H);

  // ---------------------------------------------------------------- state
  const cam = { tx: 0, tz: 0, dist: 30, yaw: YAW0, pitch: PITCH0 };
  let distFit = 30;
  const frameCbs = new Set();
  const frameInfo = { time: 0, moved: true };
  const stats = { fieldMs: 0, firstFrameMs: 0, frames: 0, cpuMs: 0 };
  let raf = 0, disposed = false, camMoved = true, firstFrame = true;

  // ---------------------------------------------------------------- camera and projection
  const _v = new THREE.Vector3(), _ndc = new THREE.Vector2(), _ray = new THREE.Raycaster(), _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const _p = new THREE.Vector3(), _q = new THREE.Vector3(), _s = { x: 0, y: 0, z: 0 };
  function placeCamera() {
    const cp = Math.cos(cam.pitch);
    camera.position.set(cam.tx + cam.dist * cp * Math.sin(cam.yaw), cam.dist * Math.sin(cam.pitch), cam.tz + cam.dist * cp * Math.cos(cam.yaw));
    camera.near = Math.max(0.05, cam.dist * 0.05); camera.far = cam.dist * 4 + 4 * SPAN;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    camera.lookAt(cam.tx, 0, cam.tz);
    camera.updateMatrixWorld();
  }
  function toScreen(X, Y, Z, out) {
    _v.set(X, Y, Z).project(camera);
    out.x = (_v.x + 1) * 0.5 * W; out.y = (1 - _v.y) * 0.5 * H; out.z = _v.z;
    return out;
  }
  function floorAt(px, py, out) {
    _ndc.set(px / W * 2 - 1, 1 - py / H * 2);
    _ray.setFromCamera(_ndc, camera);
    return _ray.ray.intersectPlane(_plane, out);
  }
  const padCenter = () => [pad.left + Math.max(40, W - pad.left - pad.right) / 2, pad.top + Math.max(40, H - pad.top - pad.bottom) / 2];
  function fitParams(xa, ya, xb, yb) {      // target and distance that frame a data rect at the default angles
    const save = { ...cam }, [cxp, cyp] = padCenter();
    const availW = Math.max(40, W - pad.left - pad.right), availH = Math.max(40, H - pad.top - pad.bottom);
    cam.yaw = YAW0; cam.pitch = PITCH0; cam.tx = (wx(xa) + wx(xb)) / 2; cam.tz = (wz(ya) + wz(yb)) / 2; cam.dist = 2.5 * SPAN;
    const xs = [wx(xa), wx(xb)], zs = [wz(ya), wz(yb)], ys = [0, 0.75 * HEIGHT];
    for (let it = 0; it < 8; it++) {
      placeCamera();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const X of xs) for (const Z of zs) for (const Y of ys) { toScreen(X, Y, Z, _s); x0 = Math.min(x0, _s.x); x1 = Math.max(x1, _s.x); y0 = Math.min(y0, _s.y); y1 = Math.max(y1, _s.y); }
      if (floorAt((x0 + x1) / 2, (y0 + y1) / 2, _p) && floorAt(cxp, cyp, _q)) { cam.tx += _p.x - _q.x; cam.tz += _p.z - _q.z; }
      cam.dist *= Math.max((x1 - x0) / availW, (y1 - y0) / availH);
    }
    const out = { tx: cam.tx, tz: cam.tz, dist: cam.dist };
    Object.assign(cam, save); placeCamera();
    return out;
  }
  function updateFit() { distFit = fitParams(X0, Y0, X1, Y1).dist; }
  function clampCam() {
    cam.dist = clamp(cam.dist, distFit / ZOOM_MAX, distFit / ZOOM_MIN);
    cam.yaw = clamp(cam.yaw, -YAW_LIM, YAW_LIM); cam.pitch = clamp(cam.pitch, PITCH_MIN, PITCH_MAX);
    cam.tx = clamp(cam.tx, wx(X0) - 0.1 * WD, wx(X1) + 0.1 * WD);
    cam.tz = clamp(cam.tz, wz(Y1) - 0.1 * DD, wz(Y0) + 0.1 * DD);
  }
  function commitCam() { clampCam(); placeCamera(); camMoved = true; invalidate(); }
  function zoomAt(px, py, factor) {         // factor > 1 zooms in toward the floor point under (px, py)
    const k = clamp(cam.dist / factor, distFit / ZOOM_MAX, distFit / ZOOM_MIN) / cam.dist;
    if (!floorAt(px, py, _p)) { cam.dist *= k; commitCam(); return; }
    cam.tx = _p.x + (cam.tx - _p.x) * k; cam.tz = _p.z + (cam.tz - _p.z) * k; cam.dist *= k;
    commitCam();
  }
  function centerOn(x, y, zoom) {           // put data (x, y) at the centre of the padded view
    cam.dist = distFit / clamp(zoom, ZOOM_MIN, ZOOM_MAX); cam.tx = wx(x); cam.tz = wz(y);
    const [cxp, cyp] = padCenter();
    for (let it = 0; it < 3; it++) { placeCamera(); if (floorAt(cxp, cyp, _p)) { cam.tx += wx(x) - _p.x; cam.tz += wz(y) - _p.z; } }
    commitCam();
  }

  // ---------------------------------------------------------------- fields -> sculpture
  function computeFields(heightAt) {
    for (let j = 0; j < VZ; j++) for (let i = 0; i < VX; i++) hd[j * VX + i] = heightAt(X0 + i * CX, Y0 + j * CY);
  }
  function boxBlur(src, dst, r) {           // separable box blur, r cells, into dst (uses tmpB)
    for (let j = 0; j < VZ; j++) {
      let s = 0; const row = j * VX;
      for (let i = -r; i <= r; i++) s += src[row + clamp(i, 0, NX)];
      for (let i = 0; i < VX; i++) { tmpB[row + i] = s / (2 * r + 1); s += src[row + clamp(i + r + 1, 0, NX)] - src[row + clamp(i - r, 0, NX)]; }
    }
    for (let i = 0; i < VX; i++) {
      let s = 0;
      for (let j = -r; j <= r; j++) s += tmpB[clamp(j, 0, NZ) * VX + i];
      for (let j = 0; j < VZ; j++) { dst[j * VX + i] = s / (2 * r + 1); s += tmpB[clamp(j + r + 1, 0, NZ) * VX + i] - tmpB[clamp(j - r, 0, NZ) * VX + i]; }
    }
  }
  var ZONES;
  function buildSculpture() {
    for (let k = 0; k < NV; k++) { Yd[k] = BASE + HEIGHT * hd[k]; tPos[k * 3 + 1] = Yd[k]; }
    const ix = 1 / (2 * CX * KX), iz = 1 / (2 * CY * KZ), N = tNrmA.array;
    for (let j = 0; j < VZ; j++) for (let i = 0; i < VX; i++) {
      const k = j * VX + i;
      const l = i > 0 ? k - 1 : k, r = i < NX ? k + 1 : k, dn = j > 0 ? k - VX : k, up = j < NZ ? k + VX : k;
      const dX = (Yd[r] - Yd[l]) * ix * (r - l === 2 ? 1 : 2), dZ = -(Yd[up] - Yd[dn]) * iz * (up - dn === 2 * VX ? 1 : 2);
      const il = 1 / Math.hypot(dX, 1, dZ);
      N[k * 3] = -dX * il; N[k * 3 + 1] = il; N[k * 3 + 2] = -dZ * il;
    }
    boxBlur(hd, tmpA, Math.max(3, Math.round(VX / 40)));      // ambient occlusion: darker where lower than around
    const C = tColA.array, E = tEmA.array;
    for (let k = 0; k < NV; k++) {
      const ao = clamp(1 - 2.4 * Math.max(0, tmpA[k] - hd[k]), 0.45, 1), h = hd[k];
      const x = X0 + (k % VX) * CX, y = Y0 + Math.floor(k / VX) * CY; let r = 0.02, gg = 0.13, b = 0.42, w = 0, lr = 0, lg = 0, lb = 0;
      for (const z of ZONES || []) { const a = (x - z.x) / 1.5, c = (y - z.y) / 8, q = Math.exp(-0.5 * (a * a + c * c)); w += q; lr += q * z.c.r; lg += q * z.c.g; lb += q * z.c.b; }
      const m = Math.min(1, w) * smooth(0.25, 0.95, h); if (w > 1e-6) { r += (lr / w - r) * m; gg += (lg / w - gg) * m; b += (lb / w - b) * m; }
      const f = 0.32 * m * m;
      C[k * 3] = (0.012 + f * r) * ao; C[k * 3 + 1] = (0.018 + f * gg) * ao; C[k * 3 + 2] = (0.03 + f * b) * ao;
      E[k * 4] = r; E[k * 4 + 1] = gg; E[k * 4 + 2] = b; E[k * 4 + 3] = h;
    }
    for (const a of [tPosA, tNrmA, tColA, tEmA]) a.needsUpdate = true;
    tGeo.computeBoundingSphere();
    renderer.shadowMap.needsUpdate = true;
  }
  function surfaceY(x, y) {                 // displayed surface height at data (x, y)
    const fx = (x - X0) / CX, fy = (y - Y0) / CY;
    if (!(fx >= 0 && fy >= 0 && fx <= NX && fy <= NZ)) return 0;
    const i = Math.min(NX - 1, Math.max(0, fx | 0)), j = Math.min(NZ - 1, Math.max(0, fy | 0));
    const u = clamp(fx - i, 0, 1), w = clamp(fy - j, 0, 1), k = j * VX + i;
    const i2 = Math.min(NX, i + 1), j2 = Math.min(NZ, j + 1);
    return (Yd[k] * (1 - u) + Yd[j * VX + i2] * u) * (1 - w) + (Yd[j2 * VX + i] * (1 - u) + Yd[j2 * VX + i2] * u) * w;
  }
  // ---------------------------------------------------------------- frame loop
  function invalidate() { if (!raf && !disposed) raf = requestAnimationFrame(frame); }
  function frame(now) {
    raf = 0;
    if (disposed) return;
    const c0 = performance.now();
    if (pixelRatio(W, H) !== dpr) resize(true);
    const moved = camMoved;
    composer.render();
    camMoved = false;
    stats.frames++;
    stats.cpuMs = stats.cpuMs * 0.9 + (performance.now() - c0) * 0.1;
    if (firstFrame) { firstFrame = false; stats.firstFrameMs = performance.now() - T0; }
    frameInfo.time = now; frameInfo.moved = moved;
    for (const cb of frameCbs) cb(frameInfo);
  }

  // ---------------------------------------------------------------- pointer input
  const ptr = { x: 0, y: 0, down: false, dragging: false, mode: 'pan', id: -1, sx: 0, sy: 0, lx: 0, ly: 0 };
  const grab = new THREE.Vector3();
  let cursor = '';
  function setCursor() {
    const c = ptr.dragging ? (ptr.mode === 'orbit' ? 'move' : 'grabbing') : 'grab';
    if (c !== cursor) { canvas.style.cursor = c; cursor = c; }
  }
  function local(e) { const r = canvas.getBoundingClientRect(); ptr.x = e.clientX - r.left; ptr.y = e.clientY - r.top; }
  function onPointerDown(e) {
    if (e.pointerType === 'touch' || (e.button !== 0 && e.button !== 2)) return;
    local(e);
    ptr.down = true; ptr.dragging = false; ptr.id = e.pointerId; ptr.mode = e.button === 2 || e.ctrlKey ? 'orbit' : 'pan';
    ptr.sx = ptr.lx = ptr.x; ptr.sy = ptr.ly = ptr.y;
    if (ptr.mode === 'pan' && !floorAt(ptr.x, ptr.y, grab)) ptr.mode = 'none';
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    canvas.focus({ preventScroll: true });
  }
  function onPointerMove(e) {
    if (e.pointerType === 'touch') return;
    local(e);
    if (ptr.down && e.pointerId === ptr.id) {
      if (!ptr.dragging && Math.hypot(ptr.x - ptr.sx, ptr.y - ptr.sy) > DRAG_PX) { ptr.dragging = true; setCursor(); }
      if (ptr.dragging && ptr.mode === 'pan' && floorAt(ptr.x, ptr.y, _p)) { cam.tx += grab.x - _p.x; cam.tz += grab.z - _p.z; commitCam(); }
      else if (ptr.dragging && ptr.mode === 'orbit') { cam.yaw -= (ptr.x - ptr.lx) * 0.005; cam.pitch += (ptr.y - ptr.ly) * 0.004; commitCam(); }
      ptr.lx = ptr.x; ptr.ly = ptr.y;
    }
    setCursor();
  }
  function onPointerUp(e) {
    if (e.pointerType === 'touch' || !ptr.down || e.pointerId !== ptr.id) return;
    ptr.down = false; ptr.dragging = false;
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    setCursor();
  }
  function onPointerCancel(e) { if (e.pointerId === ptr.id) { ptr.down = false; ptr.dragging = false; setCursor(); } }
  function onWheel(e) {
    e.preventDefault();
    local(e);
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H : 1;
    zoomAt(ptr.x, ptr.y, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0018)));
  }
  function onContextMenu(e) { e.preventDefault(); }
  const listeners = [['pointerdown', onPointerDown], ['pointermove', onPointerMove], ['pointerup', onPointerUp], ['pointercancel', onPointerCancel],
    ['wheel', onWheel, { passive: false }], ['contextmenu', onContextMenu],
    ['webglcontextlost', (e) => e.preventDefault()], ['webglcontextrestored', () => { camMoved = true; renderer.shadowMap.needsUpdate = true; invalidate(); }]];
  for (const [t, f, o] of listeners) canvas.addEventListener(t, f, o);

  // ---------------------------------------------------------------- size and visibility
  function resize(force) {
    const w = Math.max(1, container.clientWidth), h = Math.max(1, container.clientHeight), d = pixelRatio(w, h);
    if (!force && w === W && h === H && d === dpr) return;
    const v = api.getView();
    W = w; H = h; dpr = d;
    renderer.setPixelRatio(dpr); renderer.setSize(W, H, false);
    composer.setPixelRatio(dpr); composer.setSize(W, H);
    updateFit();
    centerOn(v.x, v.y, v.zoom);
  }
  const ro = new ResizeObserver(() => resize(false)); ro.observe(container);
  const io = new IntersectionObserver((en) => { if (en[en.length - 1].isIntersecting) invalidate(); }); io.observe(container);
  const onVis = () => { if (!document.hidden) invalidate(); };
  document.addEventListener('visibilitychange', onVis);

  // ---------------------------------------------------------------- public API
  const api = {
    canvas, container, stats,
    setTerrain(points) {
      const t = performance.now();
      computeFields(points);
      buildSculpture();
      stats.fieldMs = performance.now() - t;
      invalidate();
    },
    flyTo(target) {
      if (target && target.bounds) {
        const [xa, ya, xb, yb] = target.bounds, f = fitParams(Math.min(xa, xb), Math.min(ya, yb), Math.max(xa, xb), Math.max(ya, yb));
        cam.tx = f.tx; cam.tz = f.tz; cam.dist = f.dist; cam.yaw = YAW0; cam.pitch = PITCH0; commitCam();
      } else if (target) {
        const v = api.getView();
        centerOn(Number.isFinite(target.x) ? target.x : v.x, Number.isFinite(target.y) ? target.y : v.y, target.zoom > 0 ? target.zoom : v.zoom);
      }
    },
    fitAll() { const f = fitParams(X0, Y0, X1, Y1); Object.assign(cam, { tx: f.tx, tz: f.tz, dist: f.dist, yaw: YAW0, pitch: PITCH0 }); commitCam(); },
    setPadding(p) { Object.assign(pad, p); updateFit(); },   // px covered by panels, for the next flyTo or fitAll
    zoomBy(factor) { const [cx, cy] = padCenter(); if (factor > 0) zoomAt(cx, cy, factor); },
    getView() {
      const [cx, cy] = padCenter();
      if (!floorAt(cx, cy, _p)) _p.set(cam.tx, 0, cam.tz);
      return { x: _p.x / KX + XC, y: -_p.z / KZ + YC, zoom: distFit / cam.dist };
    },
    at(x, y, h) { toScreen(wx(x), BASE + HEIGHT * h, wz(y), _s); return [_s.x, _s.y]; },
    project(x, y, onSurface = true, out = {}) {
      toScreen(wx(x), onSurface ? surfaceY(x, y) : 0, wz(y), _s);
      out.left = _s.x; out.top = _s.y; out.visible = _s.z < 1 && _s.x >= 0 && _s.x <= W && _s.y >= 0 && _s.y <= H;
      return out;
    },
    onFrame(cb) { frameCbs.add(cb); return () => frameCbs.delete(cb); },
    resize: (force = false) => resize(force),
    setZones(z) { ZONES = z.map(q => ({ x: q.x, y: q.y, c: new THREE.Color(q.color) })); },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect(); io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      for (const [t, f, o] of listeners) canvas.removeEventListener(t, f, o);
      for (const d of disposables) d.dispose();
      for (const p of composer.passes) p.dispose();
      composer.dispose();
      renderer.dispose(); renderer.forceContextLoss();
      canvas.remove(); frameCbs.clear();
    },
  };

  key.target.position.set(0, 0, 0); rim.target.position.set(0, 0, 0);
  updateFit();
  api.fitAll();
  invalidate();
  return api;
}
