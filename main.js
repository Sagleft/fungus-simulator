(function () {
'use strict';
const $ = (id) => document.getElementById(id);
const cv = $('view');
const gl = cv.getContext('webgl2', { antialias: false, alpha: false });
if (!gl) { $('stats').textContent = 'Нужен браузер с поддержкой WebGL2'; return; }
const MAXT = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);

// ---------- шейдеры ----------
const VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// Клеточный автомат на GPU. 0 воздух, 1 субстрат, 2 мицелий, 3 плодовое тело, 4 мицелий в воздухе.
// mode 0: шум, 1: сглаживание, 2: посев зёрен, 3: шаг роста
const SIM_FS = `#version 300 es
precision highp float; precision highp int; precision highp usampler3D;
uniform usampler3D uSrc;
uniform ivec3 uSize;
uniform int uZ;
uniform int uMode;
uniform int uFillY;
uniform vec4 uSite[64];
uniform int uNSite;
uniform uint uSeed;
uniform float uP;
uniform float uBump;  // амплитуда неровности поверхности, в вокселях
uniform float uScale; // характерный размер неровностей, в вокселях
out uvec4 o;
uint hsh(uint x) {
  x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x;
}
float rnd(ivec3 p) {
  uint h = hsh(uint(p.x) + hsh(uint(p.y) + hsh(uint(p.z) + uSeed)));
  return float(h >> 8) * (1.0 / 16777216.0);
}
float h2(ivec2 k) {
  uint h = hsh(uint(k.x) + hsh(uint(k.y) + uSeed * 2654435761u));
  return float(h >> 8) * (1.0 / 16777216.0);
}
float vnoise(vec2 q) {
  vec2 i = floor(q), f = fract(q);
  f = f * f * (3.0 - 2.0 * f);
  ivec2 k = ivec2(i);
  return mix(mix(h2(k), h2(k + ivec2(1, 0)), f.x), mix(h2(k + ivec2(0, 1)), h2(k + ivec2(1, 1)), f.x), f.y);
}
// высота поверхности субстрата в колонке (x, z)
float surfH(ivec2 c) {
  vec2 q = vec2(c) + 0.5;
  float n = 0.65 * vnoise(q / uScale) + 0.35 * vnoise(q / (uScale * 0.4) + 17.0);
  return float(uFillY) + uBump * (n - 0.5) * 2.0;
}
uint at(ivec3 p) {
  if (p.x < 0 || p.y < 0 || p.z < 0 || p.x >= uSize.x || p.y >= uSize.y || p.z >= uSize.z) return 0u;
  return texelFetch(uSrc, p, 0).r;
}
// второй канал: 255 - зерно (источник лучей), 1..27 - растущий кончик гифы с направлением (индекс среди 27 смещений +1)
uint atG(ivec3 p) {
  if (p.x < 0 || p.y < 0 || p.z < 0 || p.x >= uSize.x || p.y >= uSize.y || p.z >= uSize.z) return 0u;
  return texelFetch(uSrc, p, 0).g;
}
float rs(ivec3 p, uint s) {
  uint h = hsh(uint(p.x) + hsh(uint(p.y) + hsh(uint(p.z) + hsh(uSeed + s * 2654435761u))));
  return float(h >> 8) * (1.0 / 16777216.0);
}
// g = индекс направления (биты 0-4, 1..27) + 32 * запас шагов вверх по воздуху (биты 5-7)
ivec3 dirOf(uint g) { int k = int(g & 31u) - 1; return ivec3(k % 3 - 1, (k / 3) % 3 - 1, k / 9 - 1); }
uint gOf(ivec3 d) { return uint((d.x + 1) + 3 * (d.y + 1) + 9 * (d.z + 1) + 1); }
ivec3 randDir(ivec3 p, uint s) {
  int k = int(rs(p, s) * 26.0); if (k >= 13) k++;
  return ivec3(k % 3 - 1, (k / 3) % 3 - 1, k / 9 - 1);
}
// направление кончика на этом шаге: иногда одна компонента меняется - нить слегка петляет
ivec3 tipDir(ivec3 p, uint g) {
  ivec3 d = dirOf(g);
  if (rs(p, 1u) < 0.25) {
    int c = int(rs(p, 2u) * 3.0), val = int(rs(p, 3u) * 3.0) - 1;
    ivec3 e = d;
    if (c == 0) e.x = val; else if (c == 1) e.y = val; else e.z = val;
    if (e != ivec3(0)) d = e;
  }
  return d;
}
// форма плодового тела: ножка + шляпка, s.xyz центр основания, s.w текущий размер
bool inFruit(ivec3 p, vec4 s) {
  vec3 q = vec3(p) + 0.5 - s.xyz;
  float r = s.w;
  float dxz = length(q.xz);
  float stalkR = max(0.6, 0.22 * r);
  if (q.y >= -0.5 && q.y <= 1.3 * r && dxz <= stalkR) return true;
  float k = 0.9 + 0.2 * float(hsh(uint(p.x) * 73856093u ^ uint(p.y) * 19349663u ^ uint(p.z) * 83492791u) >> 8) / 16777216.0;
  float cy = q.y - 1.2 * r;
  vec2 e = vec2(dxz / (r * k), cy / (0.55 * r * k));
  return cy >= -0.15 * r && dot(e, e) <= 1.0;
}
// тон вокселя плодового тела 0..1: ножка светлая, шляпка темнеет к краю, чуть шума
float fruitTone(ivec3 p, vec4 s) {
  vec3 q = vec3(p) + 0.5 - s.xyz;
  float r = s.w;
  float dxz = length(q.xz);
  float stalkR = max(0.6, 0.22 * r);
  float n = float(hsh(uint(p.x) * 2654435761u ^ uint(p.y) * 40503u ^ uint(p.z) * 97531u) >> 8) / 16777216.0;
  if (q.y >= -0.5 && q.y <= 1.3 * r && dxz <= stalkR) return clamp(0.04 + 0.22 * clamp(q.y / (1.3 * r), 0.0, 1.0) + 0.08 * n, 0.0, 1.0);
  float edge = clamp(dxz / r, 0.0, 1.0);
  float top = clamp((q.y - 1.2 * r) / (0.55 * r) * 0.5 + 0.5, 0.0, 1.0);
  return clamp(0.42 + 0.45 * edge - 0.12 * top + 0.15 * (n - 0.5), 0.0, 1.0);
}
void main() {
  ivec3 p = ivec3(ivec2(gl_FragCoord.xy), uZ);
  uint v = 0u, ng = 0u;
  if (uMode == 0) {
    v = (float(p.y) + 0.5 < surfH(p.xz) && rnd(p) < uP) ? 1u : 0u;
  } else {
    uint cur = at(p);
    ng = atG(p);
    uint a = at(p + ivec3(1,0,0)), b = at(p - ivec3(1,0,0));
    uint c = at(p + ivec3(0,1,0)), d = at(p - ivec3(0,1,0));
    uint e = at(p + ivec3(0,0,1)), f = at(p - ivec3(0,0,1));
    if (uMode == 1) {
      int n = int(a == 1u) + int(b == 1u) + int(c == 1u) + int(d == 1u) + int(e == 1u) + int(f == 1u);
      v = n > 3 ? 1u : (n < 3 ? 0u : cur);
    } else if (uMode == 2) {
      v = cur;
      if (cur == 1u && rnd(p) < uP) { v = 2u; ng = 255u; }
    } else if (uMode == 4) {
      v = cur;
      // клетка занята (плодовое тело, субстрат) - гриб в ней не растёт; свободную клетку занимает один из претендентов
      // порядок перебора случайный в каждой клетке, поэтому соседи конкурируют на равных
      if ((cur == 0u || cur == 2u || cur == 4u) && uNSite > 0) {
        int st0 = int(hsh(uint(p.x) * 73856093u ^ uint(p.y) * 19349663u ^ uint(p.z) * 83492791u ^ uSeed) % uint(uNSite));
        for (int i = 0; i < 64; i++) {
          if (i >= uNSite) break;
          int s = (st0 + i) % uNSite;
          vec4 S = uSite[s];
          vec3 dq = vec3(p) + 0.5 - S.xyz;
          float rr = 1.2 * S.w + 1.0;
          if (abs(dq.x) > rr || abs(dq.z) > rr || dq.y < -1.0 || dq.y > 1.9 * S.w + 1.0) continue;
          if (inFruit(p, S)) { v = 3u; ng = 1u + uint(fruitTone(p, S) * 200.0); break; }
        }
      }
    } else {
      // рост нитями: зёрна выпускают лучи во все стороны, кончики гиф идут по прямой, петляют и ветвятся
      v = cur;
      float pAdv = min(1.0, uP * 4.0);
      uint g = ng;
      if (cur == 1u || cur == 0u) {
        for (int k = 0; k < 27; k++) {
          if (k == 13) continue;
          ivec3 off = ivec3(k % 3 - 1, (k / 3) % 3 - 1, k / 9 - 1);
          ivec3 q = p + off;
          uint qv = at(q);
          if (qv != 2u && qv != 4u) continue;
          uint qg = atG(q);
          // полупрозрачный мицелий в воздухе касается нетронутого субстрата: может его съесть, и там прорастает белый воксель
          if (qv == 4u && cur == 1u && rs(p, 20u + uint(k)) < uP * 0.02) { v = 2u; ng = 0u; break; }
          if (qg == 255u) {
            if (cur == 1u && rs(p, 10u + uint(k)) < uP * 0.5) { v = 2u; ng = gOf(-off) + 4u * 32u; break; }
          } else if (qg < 255u && (qg & 31u) != 0u) {
            if (rs(q, 4u) < pAdv) {
              ivec3 dq = tipDir(q, qg);
              // в воздух гифа тянется вдвое медленнее и обрывается с шансом 10% за шаг
              // вверх по воздуху можно только пока есть запас шагов (4 при выходе из субстрата), вниз и вбок - без ограничений
              uint qb = qg >> 5;
              bool up = dq.y > 0;
              if (q + dq == p && (cur == 1u || ((!up || qb > 0u) && rs(q, 11u) < 0.5))) {
                v = cur == 0u ? 4u : 2u; // 4 - мицелий, выросший в воздухе (рисуется полупрозрачным)
                uint nb = cur == 1u ? 4u : (up ? qb - 1u : qb);
                ng = (cur == 1u || rs(p, 9u) < 0.9) ? gOf(dq) + nb * 32u : 0u;
                break;
              }
            }
          }
        }
      } else if ((cur == 2u || cur == 4u) && g < 255u && (g & 31u) != 0u) {
        if (rs(p, 4u) < pAdv) {
          ivec3 dd = tipDir(p, g);
          uint tv = at(p + dd);
          uint bud = g >> 5;
          bool noUp = tv == 0u && dd.y > 0 && bud == 0u; // запас шагов вверх по воздуху исчерпан
          if (!noUp && tv == 0u && rs(p, 11u) >= 0.5) {
            // воздух: тянемся медленнее, ждём следующего шага
          } else if (!noUp && (tv == 1u || tv == 0u)) {
            ng = rs(p, 5u) < 0.05 ? gOf(randDir(p, 8u)) + bud * 32u : 0u; // шаг сделан, иногда ответвление
          } else {
            ng = rs(p, 6u) < 0.08 ? 0u : gOf(randDir(p, 7u)) + bud * 32u; // упёрлись: поворот или гибель кончика
          }
        }
      }
    }
  }
  o = uvec4(v, ng, 0u, 0u);
}`;

// Трассировка лучей по вокселям (DDA), первый непустой воксель непрозрачен
const RENDER_FS = `#version 300 es
precision highp float; precision highp int; precision highp usampler3D;
uniform usampler3D uSrc;
uniform ivec3 uSize;
uniform int uTop;
uniform vec2 uRes;
uniform float uShift;
uniform vec3 uPos, uFwd, uRight, uUp;
uniform float uTan, uFar;
out vec4 o;
uint hsh(uint x) {
  x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x;
}
float gHit = 1e30;
vec3 shade(uint v, ivec3 c, int axis, ivec3 st, float th) {
  vec3 n = vec3(0.0);
  n[axis] = -float(st[axis]);
  float lit = 0.55 + 0.45 * (dot(n, normalize(vec3(0.4, 0.9, 0.6))) * 0.5 + 0.5);
  float r = float(hsh(uint(c.x) + hsh(uint(c.y) + hsh(uint(c.z)))) >> 8) * (1.0 / 16777216.0);
  vec3 base = (v == 2u || v == 4u) ? vec3(0.96, 0.96, 0.91) : vec3(0.30, 0.21, 0.14);
  if (v == 3u) {
    // тон плодового тела хранится во втором канале (1..201), палитра: сливочный - песочный - рыжий - тёмно-коричневый
    uint tg = texelFetch(uSrc, c, 0).g;
    float tn = tg == 0u ? 0.6 : clamp(float(int(tg) - 1) / 200.0, 0.0, 1.0);
    vec3 c0 = vec3(0.93, 0.87, 0.72), c1 = vec3(0.82, 0.62, 0.36), c2 = vec3(0.72, 0.40, 0.17), c3 = vec3(0.42, 0.21, 0.10);
    base = tn < 0.35 ? mix(c0, c1, tn / 0.35) : (tn < 0.7 ? mix(c1, c2, (tn - 0.35) / 0.35) : mix(c2, c3, (tn - 0.7) / 0.3));
  }
  base *= 0.9 + 0.2 * r;
  float f = clamp(th / uFar, 0.0, 1.0);
  return base * lit * (1.0 - 0.5 * f);
}
void voxel() {
  vec3 bg = vec3(0.078, 0.086, 0.102);
  vec2 uv = (gl_FragCoord.xy - vec2(uRes.x * 0.5 + uShift, uRes.y * 0.5)) / (uRes.y * 0.5);
  vec3 d = normalize(uFwd + (uv.x * uRight + uv.y * uUp) * uTan);
  d = vec3(abs(d.x) < 1e-5 ? 1e-5 : d.x, abs(d.y) < 1e-5 ? 1e-5 : d.y, abs(d.z) < 1e-5 ? 1e-5 : d.z);
  vec3 inv = 1.0 / d;
  vec3 bmax = vec3(float(uSize.x), float(uTop), float(uSize.z));
  vec3 t1 = (vec3(0.0) - uPos) * inv, t2 = (bmax - uPos) * inv;
  vec3 tn = min(t1, t2), tf = max(t1, t2);
  float tmin = max(max(tn.x, tn.y), tn.z);
  float tmax = min(min(tf.x, tf.y), tf.z);
  if (tmax <= max(tmin, 0.0)) { o = vec4(bg, 1.0); return; }
  int axis = 1;
  if (tmin > 0.0) axis = (tn.x >= tn.y && tn.x >= tn.z) ? 0 : (tn.y >= tn.z ? 1 : 2);
  float t = max(tmin, 0.0);
  vec3 p = uPos + d * (t + 1e-3);
  ivec3 c = clamp(ivec3(floor(p)), ivec3(0), ivec3(uSize.x - 1, uTop - 1, uSize.z - 1));
  ivec3 st = ivec3(sign(d));
  vec3 td = abs(inv);
  vec3 nb = vec3(c) + vec3(greaterThan(d, vec3(0.0)));
  vec3 tm = (nb - uPos) * inv;
  uint v = 0u;
  float th = t;
  vec3 accC = vec3(0.0);
  float T = 1.0; // оставшаяся прозрачность вдоль луча
  int maxS = uSize.x + uSize.y + uSize.z + 4;
  for (int i = 0; i < maxS; i++) {
    v = texelFetch(uSrc, c, 0).r;
    if (v == 4u) {
      // полупрозрачный мицелий в воздухе: копим цвет и идём дальше
      accC += T * 0.3 * shade(v, c, axis, st, th);
      T *= 0.7;
      v = 0u;
      if (T < 0.03) break;
    }
    if (v != 0u) break;
    if (tm.x < tm.y && tm.x < tm.z) { th = tm.x; tm.x += td.x; c.x += st.x; axis = 0; }
    else if (tm.y < tm.z)           { th = tm.y; tm.y += td.y; c.y += st.y; axis = 1; }
    else                            { th = tm.z; tm.z += td.z; c.z += st.z; axis = 2; }
    if (c.x < 0 || c.y < 0 || c.z < 0 || c.x >= uSize.x || c.y >= uTop || c.z >= uSize.z) { v = 0u; break; }
  }
  if (v == 0u) { o = vec4(accC + T * bg, 1.0); return; }
  gHit = th;
  o = vec4(accC + T * shade(v, c, axis, st, th), 1.0);
}

// белая рамка контейнера: рёбра полного поля, закрываются вокселями впереди
void main() {
  voxel();
  vec2 uv = (gl_FragCoord.xy - vec2(uRes.x * 0.5 + uShift, uRes.y * 0.5)) / (uRes.y * 0.5);
  vec3 d = normalize(uFwd + (uv.x * uRight + uv.y * uUp) * uTan);
  d = vec3(abs(d.x) < 1e-5 ? 1e-5 : d.x, abs(d.y) < 1e-5 ? 1e-5 : d.y, abs(d.z) < 1e-5 ? 1e-5 : d.z);
  vec3 inv = 1.0 / d;
  vec3 fs = vec3(uSize);
  vec3 t1 = (vec3(0.0) - uPos) * inv, t2 = (fs - uPos) * inv;
  vec3 tn = min(t1, t2), tf = max(t1, t2);
  float fmin = max(max(tn.x, tn.y), tn.z);
  float fmax = min(min(tf.x, tf.y), tf.z);
  if (fmax <= max(fmin, 0.0)) return;
  float px = 2.0 * uTan / uRes.y * 1.5;
  if (fmin > 0.0 && fmin <= gHit + 0.02) {
    vec3 q = uPos + d * fmin;
    vec3 dd = min(q, fs - q);
    float w = fmin * px;
    if (int(dd.x < w) + int(dd.y < w) + int(dd.z < w) >= 2) o = vec4(1.0);
  }
  if (fmax < gHit) {
    vec3 q = uPos + d * fmax;
    vec3 dd = min(q, fs - q);
    float w = fmax * px;
    if (int(dd.x < w) + int(dd.y < w) + int(dd.z < w) >= 2) o = vec4(1.0);
  }
}`;

// Грубая карта по колонкам: для каждого блока CB×CB (x,z) считает колонки, у которых самый верхний непустой воксель - мицелий
const COARSE_FS = `#version 300 es
precision highp float; precision highp int; precision highp usampler3D;
uniform usampler3D uSrc;
uniform ivec3 uSize;
uniform int uZ;
uniform int uB;
out uvec4 o;
void main() {
  int bx = int(gl_FragCoord.x) * uB, bz = uZ * uB;
  uint cnt = 0u, myc = 0u, sub = 0u;
  for (int k = 0; k < uB; k++) for (int i = 0; i < uB; i++) {
    int x = bx + i, z = bz + k;
    if (x >= uSize.x || z >= uSize.z) continue;
    bool found = false;
    for (int y = uSize.y - 1; y >= 0; y--) {
      uint v = texelFetch(uSrc, ivec3(x, y, z), 0).r;
      if (v == 2u || v == 4u) myc++; else if (v == 1u) sub++;
      if (!found && v != 0u) { found = true; if (v == 2u) cnt++; }
    }
  }
  o = uvec4(cnt, myc, sub, 0u);
}`;

function program(fs) {
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, VS));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}
const sp = program(SIM_FS), rp = program(RENDER_FS), cp = program(COARSE_FS);
const loc = (p, names) => { const o = {}; for (const n of names) o[n] = gl.getUniformLocation(p, n); return o; };
const su = loc(sp, ['uSrc', 'uSize', 'uZ', 'uMode', 'uFillY', 'uSeed', 'uP', 'uSite', 'uNSite', 'uBump', 'uScale']);
const cu = loc(cp, ['uSrc', 'uSize', 'uZ', 'uB']);
const BUMP = 0.12;   // амплитуда неровности поверхности, доля высоты
const BUMP_SCALE = 0.25; // размер неровностей, доля максимального размера поля
const ru = loc(rp, ['uSrc', 'uSize', 'uTop', 'uRes', 'uShift', 'uPos', 'uFwd', 'uRight', 'uUp', 'uTan', 'uFar']);

// ---------- состояние ----------
const fbo = gl.createFramebuffer();
let tex = [null, null], cur = 0;
let X = 0, Y = 0, Z = 0;
let running = false, need = true, acc = 0, stepCount = 0;
let sites = [], lastPick = 0; // плодовые тела: {x, y, z, r}
const CB = 8;            // размер блока грубой карты плотности
const MAX_SITES = 64;    // максимум плодовых тел (размер массива в шейдере)
const FRUIT_RATE = 0.2;  // рост плодового тела за шаг, в вокселях
const FRUIT_MIN = 0.5;  // доля освоенного субстрата, с которой начинается плодоношение
let cover = 0;           // последняя измеренная доля освоенного субстрата
const FRUIT_YIELD = 0.003; // ресурс мицелия: вокселей плодовых тел на один воксель мицелия
const fruitVol = (r) => 1.3 * r * r * r + 1.5; // примерный объём плодового тела радиуса r, в вокселях
let fruitPool = 0;       // общий ресурс, выданный мицелием на плодоношение (в вокселях)
let yaw = 0.8, pitch = 0.5, zoom = 1, W = 0, H = 0, dpr = 1;

function makeTex(x, y, z) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, t);
  gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RG8UI, x, y, z);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  return t;
}

function pass(mode, p) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, X, Y);
  gl.useProgram(sp);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_3D, tex[cur]);
  gl.uniform1i(su.uSrc, 0);
  gl.uniform3i(su.uSize, X, Y, Z);
  gl.uniform1i(su.uMode, mode);
  // отступ сверху: пустая доля высоты над самым высоким холмом; средняя высота = верх - амплитуда
  const topPct = Math.min(95, Math.max(0, +$('top').value || 0));
  const amp = Y * BUMP;
  gl.uniform1i(su.uFillY, Math.max(1, Math.round(Y * (1 - topPct / 100) - amp)));
  gl.uniform1ui(su.uSeed, (Math.random() * 4294967296) >>> 0);
  gl.uniform1f(su.uP, p);
  gl.uniform1f(su.uBump, amp);
  gl.uniform1f(su.uScale, Math.max(4, Math.max(X, Z) * BUMP_SCALE));
  if (mode === 4) setSites();
  const dst = tex[1 - cur];
  for (let z = 0; z < Z; z++) {
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, dst, 0, z);
    gl.uniform1i(su.uZ, z);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  cur = 1 - cur;
}

const clampSize = (v) => Math.min(MAXT, Math.max(4, Math.round(v) || 4));

function generate() {
  const nx = clampSize(+$('sx').value), ny = clampSize(+$('sy').value), nz = clampSize(+$('sz').value);
  if (nx !== X || ny !== Y || nz !== Z || !tex[0]) {
    if (tex[0]) { gl.deleteTexture(tex[0]); gl.deleteTexture(tex[1]); }
    X = nx; Y = ny; Z = nz;
    tex = [makeTex(X, Y, Z), makeTex(X, Y, Z)];
    cur = 0;
  }
  pass(0, Math.min(1, Math.max(0, +$('dens').value)));
  const passes = +$('smooth').value | 0;
  for (let i = 0; i < passes; i++) pass(1, 0);
  // доля зёрен считается от объёма субстрата
  pass(2, Math.min(1, Math.max(0, +$('seed').value / 100)));
  const s = $('slice');
  s.max = Y; s.value = Y;
  stepCount = 0; acc = 0; need = true;
  sites = []; lastPick = 0; cover = 0; fruitPool = 0;
  updateStats();
}

// режим по температуре: 20–26 рост мицелия, 14–17 плодоношение, иначе покой
function tempMode() {
  const t = +$('temp').value;
  if (t >= 20 && t <= 26) return 'grow';
  if (t >= 14 && t <= 17) return 'fruit';
  return 'idle';
}

function setSites() {
  const a = new Float32Array(MAX_SITES * 4);
  sites.forEach((s, i) => { if (i < MAX_SITES) { a[i * 4] = s.x + 0.5; a[i * 4 + 1] = s.y + 0.5; a[i * 4 + 2] = s.z + 0.5; a[i * 4 + 3] = s.r; } });
  gl.uniform4fv(su.uSite, a);
  gl.uniform1i(su.uNSite, Math.min(MAX_SITES, sites.length));
}

function readLayer(t, z, x0, y0, w, h) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, z);
  const buf = new Uint32Array(w * h * 4);
  gl.readPixels(x0, y0, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, buf);
  return buf;
}

// все воксели мицелия, самые верхние непустые в своей колонке (поверхность), в окне 3×3 блока вокруг блока b
function surfaceVoxels(b) {
  const x0 = Math.max(0, (b.x - 1) * CB), z0 = Math.max(0, (b.z - 1) * CB);
  const x1 = Math.min(X, (b.x + 2) * CB), z1 = Math.min(Z, (b.z + 2) * CB);
  const w = x1 - x0;
  const cand = [];
  for (let z = z0; z < z1; z++) {
    const buf = readLayer(tex[cur], z, x0, 0, w, Y);
    for (let x = x0; x < x1; x++) {
      for (let y = Y - 1; y >= 0; y--) {
        const val = buf[(y * w + (x - x0)) * 4];
        if (val !== 0) { if (val === 2) cand.push([x, y, z]); break; }
      }
    }
  }
  return cand;
}

// выбираем 4–5 точек на поверхности среди самых плотных скоплений мицелия
function pickSites() {
  const cw = Math.ceil(X / CB), ch = 1, cd = Math.ceil(Z / CB);
  const ct = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, ct);
  gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA32UI, cw, ch, cd);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, cw, ch);
  gl.useProgram(cp);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_3D, tex[cur]);
  gl.uniform1i(cu.uSrc, 0); gl.uniform3i(cu.uSize, X, Y, Z); gl.uniform1i(cu.uB, CB);
  for (let z = 0; z < cd; z++) {
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, ct, 0, z);
    gl.uniform1i(cu.uZ, z);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  const blocks = [];
  let myc = 0, sub = 0;
  for (let z = 0; z < cd; z++) {
    const buf = readLayer(ct, z, 0, 0, cw, ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const i = (y * cw + x) * 4;
      myc += buf[i + 1]; sub += buf[i + 2];
      if (buf[i] > 0) blocks.push({ x, y, z, cnt: buf[i] });
    }
  }
  gl.deleteTexture(ct);
  // доля освоенного субстрата: мицелий / (мицелий + оставшийся субстрат)
  cover = myc + sub > 0 ? myc / (myc + sub) : 0;
  if (cover < FRUIT_MIN) { sites = []; return; }
  blocks.sort((a, b) => b.cnt - a.cnt);
  const total = Math.min(MAX_SITES, Math.max(1, Math.round(+$('fcount').value || 1)));
  const grp = Math.max(1, Math.round(+$('fgrp').value || 1));
  const nCl = Math.ceil(total / grp);
  const pool = blocks.slice(0, Math.max(12, nCl * 4));
  for (let i = pool.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
  const maxR = Math.max(2, +$('fmax').value || 10);
  const chosen = [], centers = [];
  let left = total;
  // полянка: центр в плотном блоке, грибы рядом друг с другом на поверхности мицелия вокруг него
  for (const b of pool) {
    if (left <= 0) break;
    if (centers.some((c) => Math.max(Math.abs(c.x - b.x), Math.abs(c.z - b.z)) < 3)) continue;
    const cand = surfaceVoxels(b);
    if (!cand.length) continue;
    centers.push(b);
    const n = Math.min(grp, left);
    let got = 0, tries = 0;
    while (got < n && tries < n * 40) {
      tries++;
      const v = cand[(Math.random() * cand.length) | 0];
      if (chosen.some((c) => (c.x - v[0]) ** 2 + (c.z - v[2]) ** 2 < 6.25)) continue;
      // у каждого гриба свой предельный размер и своя скорость роста
      chosen.push({ x: v[0], y: v[1], z: v[2], r: 1, rmax: Math.max(2, maxR * (0.3 + 0.7 * Math.random())), k: 0.7 + 0.6 * Math.random() });
      got++;
    }
    left -= got;
  }
  sites = chosen;
  // ресурс мицелия фиксируется в момент выбора мест и дальше только расходуется; с числом грибов он растёт
  fruitPool = myc * FRUIT_YIELD * Math.max(1, chosen.length / 5);
  need = true;
}

const fruitSpent = () => sites.reduce((a, s) => a + fruitVol(s.r), 0);

function fruitStep() {
  let grew = false;
  let spent = fruitSpent();
  const off = (Math.random() * sites.length) | 0; // случайный порядок, чтобы ресурс делился по-честному
  for (let i = 0; i < sites.length; i++) {
    const s = sites[(off + i) % sites.length];
    if (s.r >= s.rmax) continue;
    const nr = Math.min(s.rmax, s.r + FRUIT_RATE * s.k);
    const dv = fruitVol(nr) - fruitVol(s.r);
    if (spent + dv > fruitPool) continue; // ресурса не хватает на рост
    s.r = nr; spent += dv; grew = true;
  }
  if (grew) pass(4, 0);
}

function updateStats() {
  const n = X * Y * Z;
  const m = tempMode();
  const label = m === 'grow' ? 'рост мицелия' : m === 'fruit' ? 'плодоношение' : 'покой';
  let fr = '';
  if (sites.length) fr = '<br>Плодовых тел: ' + sites.length + ' (размер ' + Math.min(...sites.map((s) => s.r)).toFixed(1) + '–' + Math.max(...sites.map((s) => s.r)).toFixed(1) + ', предел ' + Math.min(...sites.map((s) => s.rmax)).toFixed(1) + '–' + Math.max(...sites.map((s) => s.rmax)).toFixed(1) + ')' + '<br>Ресурс мицелия: ' + Math.max(0, Math.round((1 - fruitSpent() / Math.max(1, fruitPool)) * 100)) + '% осталось';
  else if (m === 'fruit') fr = cover > 0 && cover < FRUIT_MIN ? '<br>Ждём освоения субстрата: ' + Math.round(cover * 100) + '% из ' + Math.round(FRUIT_MIN * 100) + '%' : '<br>Ищем места для плодовых тел…';
  $('stats').innerHTML = 'Режим: ' + label + '<br>Шаг: ' + stepCount + '<br>Поле: ' + X + '×' + Y + '×' + Z + ' (' + (n / 1e6).toFixed(1) + ' млн вокселей)' + fr + '<br>Рост и отрисовка считаются на GPU';
}

// ---------- отрисовка ----------
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  W = Math.floor(innerWidth * dpr); H = Math.floor(innerHeight * dpr);
  cv.width = W; cv.height = H;
  cv.style.width = innerWidth + 'px'; cv.style.height = innerHeight + 'px';
  need = true;
}

function render() {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, W, H);
  gl.useProgram(rp);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_3D, tex[cur]);
  const M = Math.max(X, Y, Z);
  const dist = M * 2.2 / zoom;
  const cp = Math.cos(pitch), sp_ = Math.sin(pitch), cyw = Math.cos(yaw), syw = Math.sin(yaw);
  const center = [X / 2, Y / 2, Z / 2];
  const pos = [center[0] + dist * cp * syw, center[1] + dist * sp_, center[2] + dist * cp * cyw];
  let fwd = [center[0] - pos[0], center[1] - pos[1], center[2] - pos[2]];
  const fl = Math.hypot(fwd[0], fwd[1], fwd[2]); fwd = fwd.map((v) => v / fl);
  // right = normalize(cross(fwd, up(0,1,0)))
  let right = [-fwd[2], 0, fwd[0]];
  const rl = Math.hypot(right[0], right[1], right[2]); right = right.map((v) => v / rl);
  const up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
  // right x fwd даёт направление вверх
  gl.uniform1i(ru.uSrc, 0);
  gl.uniform3i(ru.uSize, X, Y, Z);
  gl.uniform1i(ru.uTop, Math.min(Y, Math.max(1, +$('slice').value | 0)));
  gl.uniform2f(ru.uRes, W, H);
  gl.uniform1f(ru.uShift, innerWidth > 700 ? 130 * dpr : 0);
  gl.uniform3f(ru.uPos, pos[0], pos[1], pos[2]);
  gl.uniform3f(ru.uFwd, fwd[0], fwd[1], fwd[2]);
  gl.uniform3f(ru.uRight, right[0], right[1], right[2]);
  gl.uniform3f(ru.uUp, up[0], up[1], up[2]);
  gl.uniform1f(ru.uTan, 0.7);
  gl.uniform1f(ru.uFar, dist + M * 0.9);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// ---------- ввод ----------
let drag = false, lx = 0, ly = 0;
cv.addEventListener('pointerdown', (e) => { drag = true; lx = e.clientX; ly = e.clientY; cv.setPointerCapture(e.pointerId); });
cv.addEventListener('pointerup', () => { drag = false; });
cv.addEventListener('pointermove', (e) => {
  if (!drag) return;
  yaw -= (e.clientX - lx) * 0.008;
  pitch += (e.clientY - ly) * 0.008;
  pitch = Math.max(-1.5, Math.min(1.5, pitch));
  lx = e.clientX; ly = e.clientY; need = true;
});
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoom *= e.deltaY < 0 ? 1.1 : 1 / 1.1;
  zoom = Math.max(0.3, Math.min(10, zoom)); need = true;
}, { passive: false });

$('start').onclick = () => { generate(); running = true; $('pause').textContent = 'Пауза'; };
$('pause').onclick = () => { running = !running; $('pause').textContent = running ? 'Пауза' : 'Продолжить'; };
$('slice').oninput = () => { need = true; };
const tbtn = document.querySelectorAll('#tbtns button');
function setTemp(t) {
  $('temp').value = t;
  $('tv').textContent = String(t);
  tbtn.forEach((b) => { b.style.outline = +b.dataset.t === t ? '2px solid #fff' : ''; });
  updateStats();
}
tbtn.forEach((b) => { b.onclick = () => setTemp(+b.dataset.t); });
setTemp(24);
$('fmax').addEventListener('input', updateStats);
addEventListener('resize', resize);

// при изменении параметров поля сразу пересоздаём вид (с небольшой задержкой)
let regenTimer = 0;
function scheduleRegen() {
  clearTimeout(regenTimer);
  regenTimer = setTimeout(() => {
    for (const id of ['sx', 'sy', 'sz']) { if (!(+$(id).value >= 4)) return; }
    running = false;
    $('pause').textContent = 'Пауза';
    generate();
  }, 250);
}
for (const id of ['sx', 'sy', 'sz', 'dens', 'top', 'smooth', 'seed']) {
  $(id).addEventListener('input', scheduleRegen);
  $(id).addEventListener('change', scheduleRegen);
}

resize();
generate();
let last = performance.now();
function loop(t) {
  const dt = Math.min(0.1, (t - last) / 1000); last = t;
  if (running) {
    acc += dt * +$('sps').value;
    // шанс роста: от него зависят скорость кончиков гиф (x4) и частота выпуска лучей из зёрен (x0.5)
    const pg = Math.min(1, Math.max(0, +$('grow').value));
    let k = 0;
    const mode = tempMode();
    if (mode === 'fruit' && !sites.length && performance.now() - lastPick > 1000) { lastPick = performance.now(); pickSites(); updateStats(); }
    if (mode === 'idle') acc = 0;
    while (mode !== 'idle' && acc >= 1 && k < 8) {
      if (mode === 'grow') pass(3, pg); else fruitStep();
      stepCount++; acc--; k++;
    }
    if (acc > 8) acc = 0;
    if (k) { need = true; updateStats(); }
  }
  if (need) { render(); need = false; }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
})();
