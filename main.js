(function () {
'use strict';
const AIR = 0, SUB = 1, MYC = 2;
const $ = (id) => document.getElementById(id);
const cv = $('view'), ctx = cv.getContext('2d');
const dirs = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];

let W = 0, H = 0, need = true;
let X = 0, Y = 0, Z = 0, grid, active = [];
let running = false, dirty = false, acc = 0, stepCount = 0;
let yaw = 0.8, pitch = 0.5, dist = 100, zoom = 1;
// список видимых вокселей
let vx = new Float32Array(0), vy = vx, vz = vx, vt = new Uint8Array(0), nv = 0;

const idx = (x, y, z) => x + X * (y + Y * z);

function resize() {
  const r = window.devicePixelRatio || 1;
  W = innerWidth; H = innerHeight;
  cv.width = W * r; cv.height = H * r;
  cv.style.width = W + 'px'; cv.style.height = H + 'px';
  ctx.setTransform(r, 0, 0, r, 0, 0);
  need = true;
}

function generate() {
  X = +$('sx').value; Y = +$('sy').value; Z = +$('sz').value;
  const dens = +$('dens').value;
  const N = X * Y * Z;
  grid = new Uint8Array(N);
  for (let i = 0; i < N; i++) grid[i] = Math.random() < dens ? SUB : AIR;

  const passes = +$('smooth').value;
  for (let p = 0; p < passes; p++) {
    const next = new Uint8Array(N);
    for (let z = 0; z < Z; z++) for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) {
      let c = 0;
      for (const d of dirs) {
        const nx = x + d[0], ny = y + d[1], nz = z + d[2];
        if (nx >= 0 && ny >= 0 && nz >= 0 && nx < X && ny < Y && nz < Z && grid[idx(nx, ny, nz)] === SUB) c++;
      }
      const i = idx(x, y, z);
      next[i] = c > 3 ? SUB : c < 3 ? AIR : grid[i];
    }
    grid = next;
  }

  const subs = [];
  for (let i = 0; i < N; i++) if (grid[i] === SUB) subs.push(i);
  for (let i = subs.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = subs[i]; subs[i] = subs[j]; subs[j] = t;
  }
  const seeds = Math.min(subs.length, Math.round(subs.length * +$('seed').value / 100));
  active = [];
  for (let k = 0; k < seeds; k++) { grid[subs[k]] = MYC; active.push(subs[k]); }

  const s = $('slice');
  s.max = Y; s.value = Y;
  dist = Math.max(X, Y, Z) * 2.4;
  stepCount = 0;
  dirty = true;
}

// собираем воксели, у которых есть сосед-воздух, граница или срез
function rebuild() {
  const top = +$('slice').value;
  const cap = X * Y * Z;
  if (vx.length < cap) { vx = new Float32Array(cap); vy = new Float32Array(cap); vz = new Float32Array(cap); vt = new Uint8Array(cap); }
  nv = 0;
  let s = 0, m = 0;
  const open = (x, y, z) => x < 0 || y < 0 || z < 0 || x >= X || y >= Y || z >= Z || y >= top || grid[idx(x, y, z)] === AIR;
  for (let z = 0; z < Z; z++) for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) {
    const v = grid[idx(x, y, z)];
    if (v === AIR) continue;
    if (v === SUB) s++; else m++;
    if (y >= top) continue;
    let vis = false;
    for (const d of dirs) if (open(x + d[0], y + d[1], z + d[2])) { vis = true; break; }
    if (!vis) continue;
    vx[nv] = x - X / 2 + 0.5; vy[nv] = y - Y / 2 + 0.5; vz[nv] = z - Z / 2 + 0.5; vt[nv] = v; nv++;
  }
  $('stats').innerHTML = 'Шаг: ' + stepCount + '<br>Мицелий: ' + m + '<br>Субстрат: ' + s + '<br>Активных точек роста: ' + active.length;
  need = true;
}

function step() {
  const g = +$('grow').value;
  let changed = false;
  for (let i = active.length - 1; i >= 0; i--) {
    if (i >= active.length) continue;
    const v = active[i];
    const x = v % X, y = Math.floor(v / X) % Y, z = Math.floor(v / (X * Y));
    let free = false;
    for (const d of dirs) {
      const nx = x + d[0], ny = y + d[1], nz = z + d[2];
      if (nx >= 0 && ny >= 0 && nz >= 0 && nx < X && ny < Y && nz < Z && grid[idx(nx, ny, nz)] === SUB) { free = true; break; }
    }
    if (!free) { active[i] = active[active.length - 1]; active.pop(); continue; }
    if (Math.random() > g) continue;
    const d = dirs[Math.floor(Math.random() * 6)];
    const nx = x + d[0], ny = y + d[1], nz = z + d[2];
    if (nx < 0 || ny < 0 || nz < 0 || nx >= X || ny >= Y || nz >= Z) continue;
    const ni = idx(nx, ny, nz);
    if (grid[ni] === SUB) { grid[ni] = MYC; active.push(ni); changed = true; }
  }
  stepCount++;
  if (changed) dirty = true;
  else if (!active.length) { running = false; dirty = true; }
}

// ---------- отрисовка ----------
let dep = new Float32Array(0), sxA = dep, syA = dep, szA = dep, order = [];

function project(x, y, z, cy, sy, cp, sp) {
  const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
  const y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
  return [x1, y2, z2 + dist];
}

function render() {
  ctx.fillStyle = '#14161a';
  ctx.fillRect(0, 0, W, H);
  if (!nv) return;
  const f = Math.min(W, H) * 1.1 * zoom;
  const cx = W / 2 + 120, cyy = H / 2;
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);

  if (dep.length < nv) { dep = new Float32Array(vx.length); sxA = new Float32Array(vx.length); syA = new Float32Array(vx.length); szA = new Float32Array(vx.length); }
  for (let i = 0; i < nv; i++) {
    const x1 = vx[i] * cy - vz[i] * sy, z1 = vx[i] * sy + vz[i] * cy;
    const y2 = vy[i] * cp - z1 * sp, z2 = vy[i] * sp + z1 * cp + dist;
    dep[i] = z2;
    const k = f / z2;
    sxA[i] = cx + x1 * k; syA[i] = cyy - y2 * k; szA[i] = k;
  }
  order.length = nv;
  for (let i = 0; i < nv; i++) order[i] = i;
  order.sort((a, b) => dep[b] - dep[a]);

  // рамка поля
  ctx.strokeStyle = '#555a66'; ctx.lineWidth = 1; ctx.beginPath();
  const hx = X / 2, hy = Y / 2, hz = Z / 2;
  const c = [];
  for (let i = 0; i < 8; i++) {
    const p = project((i & 1 ? hx : -hx), (i & 2 ? hy : -hy), (i & 4 ? hz : -hz), cy, sy, cp, sp);
    c.push([cx + p[0] * f / p[2], cyy - p[1] * f / p[2]]);
  }
  const edges = [[0,1],[2,3],[4,5],[6,7],[0,2],[1,3],[4,6],[5,7],[0,4],[1,5],[2,6],[3,7]];
  for (const e of edges) { ctx.moveTo(c[e[0]][0], c[e[0]][1]); ctx.lineTo(c[e[1]][0], c[e[1]][1]); }
  ctx.stroke();

  const near = dist - Math.max(X, Y, Z), span = Math.max(X, Y, Z) * 1.8;
  for (let n = 0; n < nv; n++) {
    const i = order[n];
    const t = Math.min(1, Math.max(0, (dep[i] - near) / span));
    const b = 1 - 0.55 * t;
    const s = szA[i] * 1.05;
    if (vt[i] === MYC) { const v = Math.round(250 * b); ctx.fillStyle = 'rgb(' + v + ',' + v + ',' + Math.round(v * 0.95) + ')'; }
    else { ctx.fillStyle = 'rgb(' + Math.round(70 * b) + ',' + Math.round(50 * b) + ',' + Math.round(32 * b) + ')'; }
    ctx.fillRect(sxA[i] - s / 2, syA[i] - s / 2, s, s);
  }
}

// ---------- ввод ----------
let drag = false, lx = 0, ly = 0;
cv.addEventListener('pointerdown', (e) => { drag = true; lx = e.clientX; ly = e.clientY; cv.setPointerCapture(e.pointerId); });
cv.addEventListener('pointerup', () => { drag = false; });
cv.addEventListener('pointermove', (e) => {
  if (!drag) return;
  yaw += (e.clientX - lx) * 0.008;
  pitch += (e.clientY - ly) * 0.008;
  pitch = Math.max(-1.55, Math.min(1.55, pitch));
  lx = e.clientX; ly = e.clientY; need = true;
});
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoom *= e.deltaY < 0 ? 1.1 : 1 / 1.1;
  zoom = Math.max(0.2, Math.min(8, zoom)); need = true;
}, { passive: false });

$('start').onclick = () => { generate(); running = true; $('pause').textContent = 'Пауза'; };
$('pause').onclick = () => { running = !running; $('pause').textContent = running ? 'Пауза' : 'Продолжить'; };
$('slice').oninput = () => { dirty = true; };

// при изменении параметров поля сразу пересоздаём вид (с небольшой задержкой)
let regenTimer = 0;
function scheduleRegen() {
  clearTimeout(regenTimer);
  regenTimer = setTimeout(() => {
    for (const id of ['sx', 'sy', 'sz']) {
      const v = +$(id).value;
      if (!(v >= 4)) return;
    }
    running = false;
    $('pause').textContent = 'Пауза';
    generate();
  }, 150);
}
for (const id of ['sx', 'sy', 'sz', 'dens', 'smooth', 'seed']) {
  $(id).addEventListener('input', scheduleRegen);
  $(id).addEventListener('change', scheduleRegen);
}
addEventListener('resize', resize);

resize();
generate();
let last = performance.now();
function loop(t) {
  const dt = Math.min(0.1, (t - last) / 1000); last = t;
  if (running) {
    acc += dt * +$('sps').value;
    let k = 0;
    while (acc >= 1 && k++ < 20) { step(); acc--; }
    if (acc > 20) acc = 0;
  }
  if (dirty) { rebuild(); dirty = false; }
  if (need) { render(); need = false; }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
})();
