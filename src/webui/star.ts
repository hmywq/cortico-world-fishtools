/**
 * 鱼脑 · 3D 星图（重写版）
 *
 * 主人定的原则：
 *   1. 装饰只做美化，不伪造数据：位置/大小/颜色/线都来自真实字段；
 *      背景星云纹理是唯一纯装饰（已注明），星尘颗粒也取自真实条目分布。
 *   2. 中心是光团不是塑料球：解析体积光 + 物体空间噪声，情绪定色相，kind 定实心/空环。
 *   3. 连线真的接在东西上：星系弧线挂在会自转的那一层，端点落在点云外壳。
 *   4. 外圈星系点进去「做实」：LOD 切 InstancedMesh 实体球，可点、可看详情、Esc 退回。
 *   5. 右栏每个数字都能追到接口字段。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { buildNeuronField, hash32, makeNucleus, type NeuronSpec } from './neuron.ts';

// ───────────── 常量 ─────────────
const MOOD_COLORS: Record<string, string> = {
  安心: '#6fc9ef', 开心: '#f0c972', 心动: '#e08bb8', 好奇: '#a78bfa',
  委屈: '#e8944f', 难过: '#5f8fd6', 平静: '#94a3b8', 焦虑: '#d4635f',
  生气: '#c96a6a', 累: '#8f949c', 认真: '#7dd3fc', 安静: '#8fb6ff',
  慌张: '#d99a5f', 害羞: '#e08bb8',
};
const MOOD_UNKNOWN = '#5d7089';

const REGION_ORDER = ['fact', 'episode', 'relation', 'flash', 'preference', 'habit', 'self', 'other', 'unknown'];
const REGION_COLORS: Record<string, string> = {
  fact: '#4f83c4', episode: '#8b6fc9', relation: '#3fa8a8', flash: '#c9873f',
  preference: '#c96a94', habit: '#7fa86a', self: '#b85f63', other: '#6b7787', unknown: '#4b5563',
};
const REGION_NAMES: Record<string, string> = {
  fact: '事实', episode: '经历', relation: '关系', flash: '闪现',
  preference: '偏好', habit: '习惯', self: '自我', other: '别人的事', unknown: '来源不明',
};
const regionName = (r: string): string => REGION_NAMES[r] ?? r;
const regionColor = (r: string): string => REGION_COLORS[r] ?? '#5d7089';

const BASIS_COLORS: Record<string, string> = {
  theme: '#8fb6ff', similar: '#9fe7d8', person: '#f0c972', cause: '#f4978e',
  day: '#b9a4f0', clue: '#7fe0f0', event: '#e0b07f',
};

const REGION_DIRS: Record<string, [number, number, number]> = {
  fact: [1, 0.16, 0.1], episode: [-1, 0.22, 0.35], relation: [0.1, 0.9, -0.42],
  flash: [-0.3, -0.28, 0.95], preference: [0.85, -0.35, -0.6], habit: [-0.9, -0.5, -0.35],
  self: [0.2, -0.95, 0.15],
};

const COLOR = { bg: 0x04060d, fog: 0x070c18, ambient: 0x1a2740, hot: 0xe8f7ff, warm: 0xffd9a8 };
const FOG_DENSITY = 0.0026;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

// ───────────── 工具 ─────────────
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h >>> 0;
}
const rnd = (s: string, salt: number): number => (hash(s + '#' + salt) % 100000) / 100000;

function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>
  )[c]);
}

function fmtTime(v: unknown): string {
  const s = String(v ?? '').trim();
  if (!s) return '';
  const t = Date.parse(s);
  if (Number.isNaN(t)) return s;
  const d = new Date(t);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSpan(ms: number): string {
  if (!ms || ms < 0) return '';
  const h = ms / 3600000;
  if (h < 1) return `${Math.round(ms / 60000)} 分钟`;
  if (h < 48) return `${h.toFixed(1)} 小时`;
  return `${(h / 24).toFixed(1)} 天`;
}

// ───────────── 类型 ─────────────
interface GraphPoint {
  id?: string; handle: string; kind?: string; laili?: string;
  moodAfter?: { mood: string; by: string; reason?: string; ts: string } | null;
  gist?: string; mood?: string; emotion?: number; depth?: number; fade?: number;
  ts?: string; aliases?: string[]; pointers?: string[]; feeling?: string; thought?: string;
  linkCount?: number;
}
interface GraphLink { fromHandle: string; toHandle: string; basis: string; weight: number }
interface ClusterStat {
  region: string; count: number; important: number; hits: number; weightAvg: number;
  first: string; last: string; speakers: Array<{ name: string; n: number }>;
}
interface MemPoint { id: string; t: string; region: string; level: string; text: string; weight: number; hits: number; important: boolean }
interface GraphData {
  points: GraphPoint[];
  links: GraphLink[];
  linkStats?: { unique: number; raw: number; dropped: number };
  clusterLinks: Array<{ a: string; b: string; count: number }>;
  coreLinks: Array<{ region: string; count: number }>;
  clusterStats: ClusterStat[];
  stats: { points: number; degraded: number; mooded: number; linked: number; moods: Record<string, number>; laili: Record<string, number>; kinds: Record<string, number> };
  memory: { total: number; regions: Record<string, number>; points: MemPoint[] };
}
interface MetaData {
  files: Record<string, { lines: number; mtime: string }>;
  counts: { rows: number; visible: number; merged: number; hidden: number; degraded: number };
  builtAt: string;
}
interface MemRow {
  id: string; t: string; region: string; level: string; text: string;
  weight: number; hits: number;
  /** 老条目无法证实是不是「我」说的（2026-10-31 按账号分人时打标） */
  selfUnverified?: boolean;
  src?: {
    file?: string; line?: number; speaker?: string; chat?: string;
    /** 说话人账号（QQ 号 / 星邮 sender id）：昵称会重名，账号才分得开 */
    senderId?: string; senderName?: string;
  } | null;
}
interface ClusterDetail {
  region: string; count: number;
  timeSpan: { first: string; last: string; spanMs: number };
  levels: Record<string, number>;
  weight: { avg: number; nonDefault: number; hist: Record<string, number> };
  hits: { sum: number; nonzero: number };
  speakers: Array<{ name: string; n: number }>;
  items: MemRow[];
}
interface EntryDetail {
  id: string; t: string; tMs: number; region: string; level: string; text: string;
  textLen?: number; truncated?: boolean; weight: number; hits: number;
  src?: { file?: string; line?: number; speaker?: string; chat?: string } | null;
  srcLine?: { raw: string; ts?: string; body?: string } | null;
  tags?: string[]; links?: Array<{ to?: string; basis?: string; weight?: number }>;
  error?: string;
}

// ───────────── 纹理（背景星云是唯一装饰）─────────────
function makeFlareTexture(): THREE.Texture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (g) {
    const cx = size / 2;
    const core = g.createRadialGradient(cx, cx, 0, cx, cx, size * 0.15);
    core.addColorStop(0, 'rgba(255,255,255,1)');
    core.addColorStop(0.4, 'rgba(205,238,255,0.55)');
    core.addColorStop(1, 'rgba(140,200,255,0)');
    g.fillStyle = core;
    g.beginPath(); g.arc(cx, cx, size * 0.15, 0, Math.PI * 2); g.fill();
    for (let i = 0; i < 4; i++) {
      g.save();
      g.translate(cx, cx);
      g.rotate(i * Math.PI / 4);
      const lg = g.createLinearGradient(-size * 0.48, 0, size * 0.48, 0);
      lg.addColorStop(0, 'rgba(160,215,255,0)');
      lg.addColorStop(0.5, 'rgba(238,250,255,0.92)');
      lg.addColorStop(1, 'rgba(160,215,255,0)');
      g.fillStyle = lg;
      g.fillRect(-size * 0.48, -1.1, size * 0.96, 2.2);
      g.restore();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

function makeGlowTexture(): THREE.Texture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  if (g) {
    const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.25, 'rgba(255,255,255,0.62)');
    grd.addColorStop(0.55, 'rgba(255,255,255,0.16)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

function makeNebulaTexture(): THREE.Texture {
  const w = 1024, h = 512;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  if (g) {
    g.fillStyle = '#04060d';
    g.fillRect(0, 0, w, h);
    for (let i = 0; i < 46; i++) {
      const x = rnd('neb' + i, 1) * w;
      const y = rnd('neb' + i, 2) * h;
      const r = 70 + rnd('neb' + i, 3) * 210;
      const hue = 200 + rnd('neb' + i, 4) * 90;
      const grd = g.createRadialGradient(x, y, 0, x, y, r);
      grd.addColorStop(0, `hsla(${hue}, 70%, 62%, 0.16)`);
      grd.addColorStop(0.45, `hsla(${hue + 18}, 62%, 48%, 0.07)`);
      grd.addColorStop(1, 'rgba(4,6,13,0)');
      g.fillStyle = grd;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    for (let i = 0; i < 2000; i++) {
      const x = rnd('star' + i, 1) * w, y = rnd('star' + i, 2) * h;
      g.fillStyle = `rgba(220,236,255,${(0.06 + rnd('star' + i, 3) * 0.3).toFixed(3)})`;
      g.fillRect(x, y, 1, 1);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ───────────── 光团着色器 ─────────────
const ORB_VERT = `
varying vec3 vNormalW;
varying vec3 vViewDirW;
varying vec3 vPosObj;
varying float vDist;
void main() {
  vPosObj = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vViewDirW = normalize(cameraPosition - wp.xyz);
  vDist = distance(cameraPosition, wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const ORB_VERT_I = `
varying vec3 vNormalW;
varying vec3 vViewDirW;
varying vec3 vPosObj;
varying float vDist;
void main() {
  vPosObj = position;
  vec4 local = vec4(position, 1.0);
  vec3 nrm = normal;
  #ifdef USE_INSTANCING
    local = instanceMatrix * local;
    nrm = mat3(instanceMatrix) * normal;
  #endif
  vec4 wp = modelMatrix * local;
  vNormalW = normalize(mat3(modelMatrix) * nrm);
  vViewDirW = normalize(cameraPosition - wp.xyz);
  vDist = distance(cameraPosition, wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const ORB_FRAG = `
uniform vec3 uColor;
uniform vec3 uHot;
uniform float uTime;
uniform float uHollow;
uniform float uFogDensity;
uniform float uAlpha;
varying vec3 vNormalW;
varying vec3 vViewDirW;
varying vec3 vPosObj;
varying float vDist;

float h3(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
float vnoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  float n000 = h3(i), n100 = h3(i + vec3(1.0, 0.0, 0.0));
  float n010 = h3(i + vec3(0.0, 1.0, 0.0)), n110 = h3(i + vec3(1.0, 1.0, 0.0));
  float n001 = h3(i + vec3(0.0, 0.0, 1.0)), n101 = h3(i + vec3(1.0, 0.0, 1.0));
  float n011 = h3(i + vec3(0.0, 1.0, 1.0)), n111 = h3(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z);
}

void main() {
  vec3 N = normalize(vNormalW);
  vec3 V = normalize(vViewDirW);
  float mu = clamp(dot(N, V), 0.0, 1.0);
  // 光程：越靠中间越厚（mu=1 中心、mu=0 边缘），厚 = 亮
  float thick = mu;

  float n1 = vnoise(vPosObj * 2.6 + vec3(0.0, uTime * 0.05, 0.0));
  float n2 = vnoise(vPosObj * 6.3 - vec3(uTime * 0.035, 0.0, uTime * 0.02));
  float fluff = n1 * 0.6 + n2 * 0.5;

  vec3 col = mix(uColor * 0.6, uHot, pow(thick, 1.7) * 0.9);
  // 中心亮、边缘化开；再用噪声把光揉成絮
  float a = smoothstep(0.02, 0.55, thick) * (0.28 + fluff * 0.95);

  if (uHollow > 0.5) {
    // 来历 / 知识：只留一圈断续的光，中心空着
    float ring = step(0.45, fract(atan(vPosObj.y, vPosObj.x) * 4.0 + uTime * 0.03));
    a = smoothstep(0.05, 0.55, thick) * ring * 0.55;
    col = uColor * 1.05;
  }

  float fog = exp(-pow(uFogDensity * vDist, 2.0));
  gl_FragColor = vec4(col, clamp(a * fog, 0.0, 1.0) * uAlpha);
}`;
// ───────────── 主入口 ─────────────
export async function mountStar(root: HTMLElement): Promise<void> {
  root.style.cssText = 'position:fixed;inset:0;display:flex;background:#04060d;color:#dbe7f5;font:13px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden;';

  const view = document.createElement('div');
  view.style.cssText = 'position:relative;flex:1 1 auto;min-width:0;overflow:hidden;';
  const side = document.createElement('div');
  side.style.cssText = 'flex:0 0 420px;width:420px;min-width:360px;max-width:520px;overflow-y:auto;overflow-x:hidden;background:linear-gradient(180deg,#080d16,#060a12);border-left:1px solid #142033;';
  root.append(view, side);

  // 运行状态（可收起）：功能运作 / 数据流动 / 实时状态 / 自检 / 节拍器。
  // 默认收起，点开才 mountRuntimePanel（它自己 10 秒轮询 /api/runtime 与 /api/delta）。
  const runtimeWrap = document.createElement('div');
  runtimeWrap.style.cssText = 'margin:12px 10px 18px;border-top:1px solid #16243a;padding-top:10px;';
  const runtimeHead = document.createElement('button');
  runtimeHead.type = 'button';
  runtimeHead.textContent = '▸ 运行状态（实时 / 自检 / 节拍器）';
  runtimeHead.style.cssText = 'width:100%;text-align:left;background:#0c1626;border:1px solid #1d3350;color:#9fc4ee;border-radius:8px;padding:8px 10px;font:12px/1.4 ui-sans-serif,system-ui;cursor:pointer;';
  const runtimeHost = document.createElement('div');
  runtimeHost.style.cssText = 'display:none;margin-top:8px;';
  runtimeWrap.append(runtimeHead, runtimeHost);
  side.append(runtimeWrap);
  let runtimeMounted = false;
  runtimeHead.addEventListener('click', () => {
    const open = runtimeHost.style.display === 'none';
    runtimeHost.style.display = open ? 'block' : 'none';
    runtimeHead.textContent = (open ? '▾' : '▸') + ' 运行状态（实时 / 自检 / 节拍器）';
    if (open && !runtimeMounted) {
      runtimeMounted = true;
      void import('./runtime-panel.ts')
        .then((mod) => {
          mod.mountRuntimePanel(runtimeHost, {
            fetchJson: async (path: string) => {
              const res = await fetch(path, { cache: 'no-store' });
              if (!res.ok) throw new Error(String(res.status));
              return (await res.json()) as unknown;
            },
          });
        })
        .catch((err) => {
          runtimeHost.textContent = '运行面板加载失败：' + String(err);
        });
    }
  });

  const errBox = document.createElement('div');
  errBox.style.cssText = 'position:absolute;left:12px;top:12px;right:12px;z-index:99;display:none;padding:10px 12px;border:1px solid #7f1d1d;background:#1a0a0aee;color:#fca5a5;border-radius:8px;white-space:pre-wrap;font:12px/1.5 ui-monospace,monospace;';
  view.append(errBox);
  const fail = (msg: string): void => {
    errBox.style.display = 'block';
    errBox.textContent = String(msg);
  };
  window.addEventListener('error', (e) => fail('运行时错误：' + (e.message || e.error)));

  side.innerHTML = `
    <div style="position:sticky;top:0;z-index:6;background:#080d16f2;border-bottom:1px solid #142033;padding:10px 14px;">
      <div style="display:flex;align-items:baseline;gap:8px;">
        <div style="font-size:15px;font-weight:600;letter-spacing:.5px;">鱼脑 · 星图</div>
        <div id="ft-fresh" style="font-size:11px;color:#6f8ba8;">数据 …</div>
        <div style="flex:1"></div>
        <button id="ft-reload" style="cursor:pointer;background:#12203a;border:1px solid #1e3a5f;color:#bcd6f2;border-radius:6px;padding:3px 9px;font:12px/1;">刷新</button>
      </div>
      <div id="ft-crumb" style="margin-top:6px;font-size:11.5px;color:#7d9ab8;">全景</div>
    </div>
    <div style="padding:12px 14px 26px;">
      <div id="ft-stat" style="display:grid;grid-template-columns:1fr 1fr;gap:8px;"></div>
      <div id="ft-caliber" style="margin-top:8px;font-size:11px;color:#6b87a4;line-height:1.55;"></div>
      <div id="ft-bars" style="margin-top:6px;"></div>
      <div id="ft-legend" style="margin-top:12px;"></div>
      <div id="ft-btns" style="margin-top:11px;display:flex;gap:7px;flex-wrap:wrap;"></div>
      <div id="ft-panel" style="margin-top:12px;"></div>
      <div style="margin-top:14px;border-top:1px solid #142033;padding-top:10px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <div style="font-size:12.5px;color:#9fc0e0;font-weight:600;">记忆数据</div>
          <div id="ft-mem-count" style="font-size:11px;color:#6f8ba8;"></div>
        </div>
        <div style="margin-top:8px;display:flex;gap:6px;">
          <input id="ft-q" placeholder="搜正文…" style="flex:1;min-width:0;background:#0c1522;border:1px solid #1b2c44;color:#cfe0f2;border-radius:6px;padding:5px 8px;font:12px/1.4 inherit;outline:none;">
        </div>
        <div id="ft-chips" style="margin-top:8px;display:flex;gap:5px;flex-wrap:wrap;"></div>
        <div id="ft-list" style="margin-top:9px;"></div>
        <div id="ft-more" style="margin-top:9px;"></div>
      </div>
      <div id="ft-selfcheck" style="margin-top:14px;border-top:1px solid #142033;padding-top:9px;font-size:11px;color:#6b87a4;"></div>
    </div>`;

  const el = (id: string): HTMLElement => side.querySelector('#' + id) as HTMLElement;

  // ── 状态 ──
  let graph: GraphData | null = null;
  let meta: MetaData | null = null;
  let hovered = '';
  const view3d = { level: 'panorama' as 'panorama' | 'cluster' | 'point', region: '', id: '' };
  const memState = { region: '', q: '', offset: 0, limit: 120, total: 0, all: 0, items: [] as MemRow[], loading: false };
  let rotateOn = true;
  let labelMode: 'near' | 'all' | 'off' = 'near';

  // ── three ──
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(COLOR.bg);
  scene.fog = new THREE.FogExp2(COLOR.fog, FOG_DENSITY);

  const camera = new THREE.PerspectiveCamera(52, 1, 0.3, 4000);
  camera.position.set(0, 120, 320);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.style.display = 'block';
  view.append(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 0.75;
  controls.minDistance = 12;
  controls.maxDistance = 520;

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.72, 0.9, 0.45);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  const uTime = { value: 0 };
  // 中心核：所有识海点围绕它（它是这整团的聚合象征，不对应单条数据）
  const nucleus = makeNucleus({ radius: 2.6, core: '#6fa8e8', hot: '#e8f7ff' });
  nucleus.mesh.renderOrder = 11;

  const glowTex = makeGlowTexture();

  {
    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(1400, 32, 20),
      new THREE.MeshBasicMaterial({ map: makeNebulaTexture(), side: THREE.BackSide, depthWrite: false, fog: false, opacity: 0.42, transparent: true }),
    );
    sky.name = 'sky';
    scene.add(sky);
  }

  scene.add(new THREE.AmbientLight(COLOR.ambient, 1.4));
  const coreLight = new THREE.PointLight(COLOR.warm, 240, 220, 2);
  scene.add(coreLight);

  const flare = new THREE.Sprite(new THREE.SpriteMaterial({
    map: makeFlareTexture(), transparent: true, opacity: 0.95,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false,
  }));
  flare.scale.setScalar(7.5);
  flare.visible = false;
  flare.renderOrder = 24;
  scene.add(flare);

  const coreGroup = new THREE.Group();
  coreGroup.add(nucleus.mesh);
  const memoryGroup = new THREE.Group();
  scene.add(coreGroup, memoryGroup);

  const labelLayer = document.createElement('div');
  labelLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;';
  view.append(labelLayer);

  // ── 布局缓存 ──
  const orbPos = new Map<string, THREE.Vector3>();
  const orbs: THREE.Mesh[] = [];
  let neuronField: ReturnType<typeof buildNeuronField> | null = null;
  const neuronIndexByHandle = new Map<string, number>();
  const clusterAnchors = new Map<string, THREE.Vector3>();
  const clusterSpreads = new Map<string, number>();
  const orbRadius = new Map<string, number>();
  const memStarPos = new Map<string, THREE.Vector3>();
  const memRegionOf = new Map<string, string>();
  const clusterPoints = new Map<string, { points: THREE.Points; list: MemPoint[]; pos: number[] }>();
  const clusterInst = new Map<string, { mesh: THREE.InstancedMesh; list: MemPoint[] }>();
  const clusterLabelEls = new Map<string, HTMLDivElement>();
  const coreLabelEls: Array<{ el: HTMLDivElement; pos: THREE.Vector3; handle: string }> = [];
  const clusterCache = new Map<string, ClusterDetail>();

  function clearGroup(g: THREE.Group): void {
    g.traverse((o) => {
      const m = o as unknown as { geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
      if (m.geometry) m.geometry.dispose();
      if (Array.isArray(m.material)) m.material.forEach((x) => x.dispose());
      else if (m.material) m.material.dispose();
    });
    g.clear();
  }

  const dirOf = (region: string): THREE.Vector3 => {
    const d = REGION_DIRS[region] ?? [0.3, 0.2, -0.9];
    return new THREE.Vector3(d[0], d[1], d[2]).normalize();
  };

  // ───────────── 连线（LineSegments2：WebGL 下真能改粗细） ─────────────
  // 一根"神经纤维" = 一条二次贝塞尔采样成 N 段，每段自己带首尾两个顶点色；
  // 顶点色按 sin(πt)^0.8 做包络（两端近 0、中间最亮）——淡出是画出来的，不是动画。
  const lineMats: LineMaterial[] = [];
  const coreLineMats: LineMaterial[] = [];
  const dbSize = new THREE.Vector2();
  function lineMat(widthPx: number, opacity: number): LineMaterial {
    const mat = new LineMaterial({
      linewidth: widthPx * Math.min(1.5, window.devicePixelRatio || 1),
      vertexColors: true,
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    renderer.getDrawingBufferSize(dbSize);
    mat.resolution.set(dbSize.x, dbSize.y);
    lineMats.push(mat);
    return mat;
  }
  function refreshLineResolution(): void {
    renderer.getDrawingBufferSize(dbSize);
    for (const m of lineMats) m.resolution.set(dbSize.x, dbSize.y);
  }

  const ENV_POW = 0.8;
  const envAt = (t: number): number => Math.pow(Math.max(0, Math.sin(Math.PI * t)), ENV_POW);

  interface SegBatch { pos: number[]; col: number[] }
  const newBatch = (): SegBatch => ({ pos: [], col: [] });

  function pushCurve(batch: SegBatch, pts: THREE.Vector3[], colorAt: (t: number, out: THREE.Color) => void, tmpC: THREE.Color): void {
    const n = pts.length - 1;
    for (let i = 0; i < n; i++) {
      const t0 = i / n;
      const t1 = (i + 1) / n;
      const p0 = pts[i];
      const p1 = pts[i + 1];
      batch.pos.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
      colorAt(t0, tmpC);
      batch.col.push(tmpC.r, tmpC.g, tmpC.b);
      colorAt(t1, tmpC);
      batch.col.push(tmpC.r, tmpC.g, tmpC.b);
    }
  }

  function addBatch(batch: SegBatch, mat: LineMaterial, parent: THREE.Object3D, order: number): void {
    if (!batch.pos.length) return;
    const geo = new LineSegmentsGeometry();
    geo.setPositions(batch.pos);
    geo.setColors(batch.col);
    const seg = new LineSegments2(geo, mat);
    seg.frustumCulled = false;
    seg.renderOrder = order;
    parent.add(seg);
  }

  const UP_AXIS = new THREE.Vector3(0, 1, 0);
  const arcAxis = new THREE.Vector3();
  const arcNrm = new THREE.Vector3();
  const arcQuat = new THREE.Quaternion();
  // 弧线：控制点沿「弦 × 上方向」再绕弦转 spin 角偏出去 bow×弦长，保证每根线都有弧度
  function arcPoints(a: THREE.Vector3, b: THREE.Vector3, bow: number, spin: number, segs: number): THREE.Vector3[] {
    arcAxis.subVectors(b, a);
    const len = arcAxis.length() || 1;
    arcAxis.multiplyScalar(1 / len);
    arcNrm.crossVectors(arcAxis, UP_AXIS);
    if (arcNrm.lengthSq() < 1e-5) arcNrm.set(1, 0, 0);
    arcNrm.normalize();
    arcQuat.setFromAxisAngle(arcAxis, spin);
    arcNrm.applyQuaternion(arcQuat);
    const ctrl = a.clone().add(b).multiplyScalar(0.5).addScaledVector(arcNrm, len * bow);
    return new THREE.QuadraticBezierCurve3(a, ctrl, b).getPoints(segs);
  }

  // ── 跨两层的线（识海点 → 那条记忆 / 中心 → 星系）──
  // coreGroup 和 memoryGroup 各自绕 Y 自转，角度不同；所以这类线放在场景空间，
  // 端点按两组当前角度重算，只在角度变了才重写一次缓冲（不是逐帧重建几何）。
  interface BridgeLine { s: THREE.Vector3; e: THREE.Vector3; seed: THREE.Vector3; bow: number }
  interface BridgeSet { lines: BridgeLine[]; geo: LineSegmentsGeometry; segs: number }
  const bridgeGroup = new THREE.Group();
  bridgeGroup.name = 'bridgeLinks';
  scene.add(bridgeGroup);
  const bridgeSets: BridgeSet[] = [];
  let bridgeLastCore = NaN;
  let bridgeLastMem = NaN;
  const sTmp = new THREE.Vector3();
  const eTmp = new THREE.Vector3();
  const midTmp = new THREE.Vector3();
  const dirTmp = new THREE.Vector3();
  const perpTmp = new THREE.Vector3();

  function addBridgeSet(lines: BridgeLine[], cols: number[], segs: number, widthPx: number, opacity: number, order: number): void {
    if (!lines.length) return;
    const pos = new Float32Array(lines.length * segs * 6);
    const geo = new LineSegmentsGeometry();
    geo.setPositions(pos);
    geo.setColors(cols);
    const seg = new LineSegments2(geo, lineMat(widthPx, opacity));
    seg.frustumCulled = false;
    seg.renderOrder = order;
    bridgeGroup.add(seg);
    bridgeSets.push({ lines, geo, segs });
  }

  function rotY(v: THREE.Vector3, ang: number, out: THREE.Vector3): void {
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    out.set(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
  }

  function syncBridge(force?: boolean): void {
    if (!bridgeSets.length) return;
    const ca = coreGroup.rotation.y;
    const cm = memoryGroup.rotation.y;
    if (!force && Math.abs(ca - bridgeLastCore) < 0.0004 && Math.abs(cm - bridgeLastMem) < 0.0004) return;
    bridgeLastCore = ca;
    bridgeLastMem = cm;
    for (const set of bridgeSets) {
      const attr = set.geo.attributes.instanceStart as THREE.InterleavedBufferAttribute;
      if (!attr || !attr.data) continue;
      const arr = attr.data.array as Float32Array;
      const n = set.segs;
      let o = 0;
      for (const L of set.lines) {
        rotY(L.s, ca, sTmp);
        rotY(L.e, cm, eTmp);
        dirTmp.subVectors(eTmp, sTmp);
        const len = dirTmp.length() || 1;
        dirTmp.multiplyScalar(1 / len);
        perpTmp.copy(L.seed).addScaledVector(dirTmp, -L.seed.dot(dirTmp));
        if (perpTmp.lengthSq() < 1e-6) perpTmp.set(0, 1, 0);
        perpTmp.normalize();
        midTmp.addVectors(sTmp, eTmp).multiplyScalar(0.5).addScaledVector(perpTmp, len * L.bow);
        let px = sTmp.x;
        let py = sTmp.y;
        let pz = sTmp.z;
        for (let i = 0; i < n; i++) {
          const t = (i + 1) / n;
          const mt = 1 - t;
          const w0 = mt * mt;
          const w1 = 2 * mt * t;
          const w2 = t * t;
          const qx = w0 * sTmp.x + w1 * midTmp.x + w2 * eTmp.x;
          const qy = w0 * sTmp.y + w1 * midTmp.y + w2 * eTmp.y;
          const qz = w0 * sTmp.z + w1 * midTmp.z + w2 * eTmp.z;
          arr[o++] = px; arr[o++] = py; arr[o++] = pz;
          arr[o++] = qx; arr[o++] = qy; arr[o++] = qz;
          px = qx; py = qy; pz = qz;
        }
      }
      attr.data.needsUpdate = true;
    }
  }
  let ptrMissing = 0;

  // ── 真实变化动画 ──────────────────────────────────────────────
  // 与装饰脉冲严格区分：只有 /api/delta 报来真的新条目，才在对应星团上放一圈外扩光环。
  interface FlashRing {
    mesh: THREE.Mesh;
    born: number;
    life: number;
    target: number;
  }
  const flashRings: FlashRing[] = [];

  function flashRegion(region: string, count: number): void {
    const anchor = clusterAnchors.get(region);
    if (!anchor) return;
    const geo = new THREE.RingGeometry(1, 1.35, 48);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x9fe8ff,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(geo, mat);
    ring.position.copy(anchor);
    ring.lookAt(new THREE.Vector3(0, 0, 0));
    memoryGroup.add(ring);
    flashRings.push({ mesh: ring, born: performance.now(), life: 1700, target: 18 + Math.min(34, count * 2) });
    // 核也跟着亮一下（这条通路只有真实变化会走）
    nucleus.material.uniforms.uFlash.value = Math.min(1, 0.45 + count * 0.03);
    const cp = clusterPoints.get(region);
    if (cp) {
      const pm = cp.points.material as THREE.PointsMaterial;
      const baseSize = pm.size;
      pm.size = Math.min(baseSize * 1.45, baseSize + 1.6);
      window.setTimeout(() => {
        pm.size = baseSize;
      }, 1400);
    }
  }

  let lastDeltaT = 0;
  let deltaPrimed = false;
  async function pollDelta(): Promise<void> {
    try {
      const res = await fetch(`/api/delta?since=${lastDeltaT}&limit=200`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { maxT?: number; entries?: Array<{ region?: string }> };
      const rows = data.entries ?? [];
      if (!deltaPrimed) {
        lastDeltaT = data.maxT ?? 0;
        deltaPrimed = true;
        return;
      }
      if (!rows.length) return;
      const byRegion = new Map<string, number>();
      for (const row of rows) {
        const region = String(row.region ?? 'fact');
        byRegion.set(region, (byRegion.get(region) ?? 0) + 1);
      }
      for (const [region, count] of byRegion) flashRegion(region, count);
      lastDeltaT = data.maxT ?? lastDeltaT;
    } catch {
      // 预览服务重启期间会失败，忽略即可
    }
  }
  window.setInterval(() => {
    void pollDelta();
  }, 12000);
  void pollDelta();

  // ── 飘散的小光点：从球上冒出来再散掉（纯装饰，与真实变化无关）──────
  const SPARK_MAX = 320;
  const sparkPos = new Float32Array(SPARK_MAX * 3);
  const sparkCol = new Float32Array(SPARK_MAX * 3);
  const sparkBase = new Float32Array(SPARK_MAX * 3);
  const sparkVel = new Float32Array(SPARK_MAX * 3);
  const sparkLife = new Float32Array(SPARK_MAX);
  const sparkFull = new Float32Array(SPARK_MAX);
  let sparkCursor = 0;
  const sparkGeo = new THREE.BufferGeometry();
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(sparkPos, 3));
  sparkGeo.setAttribute('color', new THREE.BufferAttribute(sparkCol, 3));
  const sparkMat = new THREE.PointsMaterial({
    size: 1.15,
    map: glowTex,
    vertexColors: true,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const sparks = new THREE.Points(sparkGeo, sparkMat);
  sparks.frustumCulled = false;
  coreGroup.add(sparks);

  function emitSparks(origin: THREE.Vector3, color: THREE.Color, count: number): void {
    for (let k = 0; k < count; k += 1) {
      const idx = sparkCursor % SPARK_MAX;
      sparkCursor += 1;
      const life = 2.0 + Math.random() * 1.8;
      sparkLife[idx] = life;
      sparkFull[idx] = life;
      sparkPos[idx * 3] = origin.x + (Math.random() - 0.5) * 0.5;
      sparkPos[idx * 3 + 1] = origin.y + (Math.random() - 0.5) * 0.5;
      sparkPos[idx * 3 + 2] = origin.z + (Math.random() - 0.5) * 0.5;
      const dir = new THREE.Vector3(
        Math.random() - 0.5,
        Math.random() - 0.25,
        Math.random() - 0.5,
      ).normalize().multiplyScalar(0.8 + Math.random() * 1.9);
      sparkVel[idx * 3] = dir.x;
      sparkVel[idx * 3 + 1] = dir.y + 0.25;
      sparkVel[idx * 3 + 2] = dir.z;
      sparkBase[idx * 3] = color.r;
      sparkBase[idx * 3 + 1] = color.g;
      sparkBase[idx * 3 + 2] = color.b;
    }
  }

  function updateSparks(dt: number): void {
    let alive = false;
    for (let i = 0; i < SPARK_MAX; i += 1) {
      if (sparkLife[i] <= 0) {
        sparkCol[i * 3] = 0;
        sparkCol[i * 3 + 1] = 0;
        sparkCol[i * 3 + 2] = 0;
        continue;
      }
      alive = true;
      sparkLife[i] -= dt;
      const k = Math.max(0, sparkLife[i] / Math.max(0.001, sparkFull[i]));
      sparkPos[i * 3] += sparkVel[i * 3] * dt;
      sparkPos[i * 3 + 1] += sparkVel[i * 3 + 1] * dt;
      sparkPos[i * 3 + 2] += sparkVel[i * 3 + 2] * dt;
      for (let a = 0; a < 3; a += 1) {
        sparkVel[i * 3 + a] *= 1 - 0.55 * dt;
        sparkCol[i * 3 + a] = sparkBase[i * 3 + a] * k * k;
      }
    }
    if (alive) {
      (sparkGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
      (sparkGeo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  window.setInterval(() => {
    if (!orbs.length) return;
    for (let k = 0; k < 2; k += 1) {
      const orb = orbs[Math.floor(Math.random() * orbs.length)];
      const point = orb.userData.point as GraphPoint | undefined;
      const color = new THREE.Color(MOOD_COLORS[String(point?.mood ?? '')] ?? MOOD_UNKNOWN);
      emitSparks(orb.position, color, 3);
    }
  }, 900);

  // ── 星团聚焦：把这一簇的条目也长成"和中间一样"的神经元 ─────────
  let clusterNeuron: ReturnType<typeof buildNeuronField> | null = null;

  function clearClusterNeurons(): void {
    if (!clusterNeuron) return;
    memoryGroup.remove(clusterNeuron.dendrites);
    memoryGroup.remove(clusterNeuron.boutons);
    clusterNeuron.dendrites.geometry.dispose();
    clusterNeuron.boutons.geometry.dispose();
    clusterNeuron = null;
  }

  function buildClusterNeurons(region: string): void {
    clearClusterNeurons();
    const cp = clusterPoints.get(region);
    if (!cp) return;
    const specs: NeuronSpec[] = [];
    const maxN = Math.min(700, Math.floor(cp.pos.length / 3));
    const base = new THREE.Color(regionColor(region));
    for (let i = 0; i < maxN; i += 1) {
      const entry = cp.list[i];
      const color = base.clone();
      if (entry && entry.important) color.lerp(new THREE.Color('#ffffff'), 0.45);
      specs.push({
        center: new THREE.Vector3(cp.pos[i * 3], cp.pos[i * 3 + 1], cp.pos[i * 3 + 2]),
        radius: 0.34,
        color,
        seed: hash32(String(entry?.id ?? i)),
        branches: 5,
      });
    }
    clusterNeuron = buildNeuronField(specs, new THREE.Color('#8fe3ff'), { thickness: 0.03, segments: 4 });
    memoryGroup.add(clusterNeuron.dendrites);
    memoryGroup.add(clusterNeuron.boutons);
  }

  // ── 图要跟着 Coo 真实变化：定期比对签名，变了就重建（保持视角） ──
  let lastGraphSig = '';

  window.setInterval(async () => {
    try {
      const res = await fetch('/api/graph', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as GraphData;
      const sig = `${(data.points ?? []).length}|${Number(data.memory?.total ?? 0)}|${(data.links ?? []).length}`;
      if (!lastGraphSig) {
        lastGraphSig = sig;
        return;
      }
      if (sig === lastGraphSig) return;
      lastGraphSig = sig;
      const keepPos = camera.position.clone();
      const keepTarget = controls.target.clone();
      const keepLevel = view3d.level;
      const keepRegion = view3d.region;
      buildScene(data);
      camera.position.copy(keepPos);
      controls.target.copy(keepTarget);
      if (keepLevel === 'cluster' && keepRegion) buildClusterNeurons(keepRegion);
    } catch {
      // 预览服务重启期间失败，忽略
    }
  }, 30000);

  function buildScene(data: GraphData): void {
    clearGroup(coreGroup);
    clearGroup(memoryGroup);
    clearGroup(bridgeGroup);
    bridgeSets.length = 0;
    lineMats.length = 0;
    coreLineMats.length = 0;
    bridgeLastCore = NaN;
    bridgeLastMem = NaN;
    orbPos.clear();
    orbRadius.clear();
    memStarPos.clear();
    memRegionOf.clear();
    ptrMissing = 0;
    orbs.length = 0;
    clusterAnchors.clear();
    clusterSpreads.clear();
    clusterPoints.clear();
    clusterInst.clear();
    for (const e of clusterLabelEls.values()) e.remove();
    clusterLabelEls.clear();
    for (const l of coreLabelEls) l.el.remove();
    coreLabelEls.length = 0;

    // 识海点：depth 分 4 层壳
    const shells = [46, 33, 21, 11];
    (data.points ?? []).forEach((p, i) => {
      const depth = Math.min(1, Math.max(0, Number(p.depth ?? 0.2)));
      const shellIdx = depth < 0.25 ? 0 : depth < 0.45 ? 1 : depth < 0.7 ? 2 : 3;
      const base = shells[shellIdx] + (rnd(p.handle, 7) - 0.5) * 4.5;
      const theta = i * GOLDEN + rnd(p.handle, 1) * 0.6;
      // 纬度由哈希决定 → 点分布在整个球壳上，不再是摊平的圆环
      const lat = (rnd(p.handle, 3) - 0.5) * 2.1;
      const rxz = Math.cos(lat) * base;
      const y = Math.sin(lat) * base * 0.92 + (Number(p.emotion ?? 0.2) - 0.5) * 6;
      const pos = new THREE.Vector3(Math.cos(theta) * rxz, y, Math.sin(theta) * rxz);

      const isHollow = String(p.laili ?? '') === '来历' || String(p.kind ?? '') === 'zhishi';
      const colorHex = MOOD_COLORS[String(p.mood ?? '')] ?? MOOD_UNKNOWN;
      const r = 0.30 + Math.min(3, Number(p.linkCount ?? 0)) * 0.05 + Number(p.emotion ?? 0) * 0.20;

      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(colorHex) },
          uHot: { value: new THREE.Color(COLOR.hot) },
          uTime,
          uHollow: { value: isHollow ? 1 : 0 },
          uFogDensity: { value: FOG_DENSITY },
          uAlpha: { value: 1 },
        },
        vertexShader: ORB_VERT,
        fragmentShader: ORB_FRAG,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 14), mat);
      mesh.position.copy(pos);
      mesh.renderOrder = 12;
      mesh.userData.handle = p.handle;
      mesh.userData.point = p;
      orbs.push(mesh);
      coreGroup.add(mesh);
      orbPos.set(p.handle, pos);
      orbRadius.set(p.handle, r);

      const lb = document.createElement('div');
      lb.style.cssText = 'position:absolute;left:0;top:0;font-size:11px;color:#cfe6ff;text-shadow:0 0 6px #04121f,0 0 2px #000;white-space:nowrap;pointer-events:none;opacity:0;transition:opacity .18s;';
      lb.textContent = String(p.gist ?? p.handle).slice(0, 14);
      labelLayer.append(lb);
      coreLabelEls.push({ el: lb, pos, handle: p.handle });
    });

    // 神经化：每个识海点长出一丛树突 + 一串突触点。
    // 形状由 handle 的稳定哈希决定（同一批数据每次都长一样），颜色取真实情绪色。
    neuronField = null;
    neuronIndexByHandle.clear();
    {
      const specs = (data.points ?? []).map((p) => {
        const handle = String(p.handle ?? '');
        const pos = orbPos.get(handle) ?? new THREE.Vector3();
        const rad = orbRadius.get(handle) ?? 0.46;
        const colorHex = MOOD_COLORS[String(p.mood ?? '')] ?? MOOD_UNKNOWN;
        return {
          center: pos.clone(),
          radius: Math.max(0.3, rad) * 2.6,
          color: new THREE.Color(colorHex),
          seed: hash32(handle),
        };
      });
      if (specs.length) {
        neuronField = buildNeuronField(specs, new THREE.Color('#8fe3ff'), { thickness: 0.06, segments: 5 });
        coreGroup.add(neuronField.dendrites);
        coreGroup.add(neuronField.boutons);
        (data.points ?? []).forEach((p, i) => neuronIndexByHandle.set(String(p.handle ?? ''), i));
      }
    }

    // 识海点之间的真实连线：按权重分 5 档粗细，每条都有弧度，两端淡出
    // 权重不够的线几乎看不见（削弱密度）：粗线会糊成一片白，所以最强的也只有 1.8px
    {
      const buckets = new Map<number, SegBatch>();
      const tmpC = new THREE.Color();
      const coldC = new THREE.Color('#8fd9ff');
      const widths = [0.55, 0.8, 1.1, 1.45, 1.8];
      const widthOf = (wn: number): number => (wn < 0.25 ? 0.55 : wn < 0.5 ? 0.8 : wn < 0.7 ? 1.1 : wn < 0.85 ? 1.45 : 1.8);
      for (const l of data.links ?? []) {
        const a = orbPos.get(l.fromHandle);
        const b = orbPos.get(l.toHandle);
        if (!a || !b) continue;
        const wn = Math.min(1, Math.max(0, (Number(l.weight) || 0.55) - 0.55) / 0.35);
        // basis 定色相，但整体往冷青蓝上拉一点，凑成神经纤维那种冷光
        const base = new THREE.Color(BASIS_COLORS[l.basis] ?? '#8fb6ff').lerp(coldC, 0.3);
        const bright = 0.06 + 0.86 * Math.pow(wn, 1.5);
        const wpx = widthOf(wn);
        let batch = buckets.get(wpx);
        if (!batch) { batch = newBatch(); buckets.set(wpx, batch); }
        const key = l.fromHandle + '>' + l.toHandle;
        const pts = arcPoints(a, b, 0.13 + 0.07 * rnd(key, 16), (rnd(key, 17) - 0.5) * Math.PI * 2, 22);
        pushCurve(batch, pts, (t, out) => { out.copy(base).multiplyScalar(bright * envAt(t)); }, tmpC);
        // 强连接长两根短短的"毛刺"，像神经末梢分叉；弱的没有
        if (wn >= 0.7) {
          const chord = a.distanceTo(b);
          for (let s = 0; s < 2; s++) {
            const fi = Math.round((pts.length - 1) * (s === 0 ? 0.34 : 0.66));
            const from = pts[fi];
            const spawn = new THREE.Vector3(rnd(key, 60 + s) - 0.5, rnd(key, 70 + s) - 0.5, rnd(key, 80 + s) - 0.5);
            if (spawn.lengthSq() < 1e-6) spawn.set(0, 1, 0);
            spawn.normalize();
            const tip = from.clone().addScaledVector(spawn, chord * (0.07 + 0.05 * rnd(key, 90 + s)));
            const ctl = from.clone().lerp(tip, 0.6).addScaledVector(spawn, chord * 0.035);
            const bp = new THREE.QuadraticBezierCurve3(from, ctl, tip).getPoints(5);
            pushCurve(batch, bp, (t, out) => { out.copy(base).multiplyScalar(bright * 0.5 * Math.pow(1 - t, 1.5)); }, tmpC);
          }
        }
      }
      for (const wpx of widths) {
        const batch = buckets.get(wpx);
        if (!batch) continue;
        const mat = lineMat(wpx, 0.5);
        coreLineMats.push(mat);
        addBatch(batch, mat, coreGroup, 8);
      }
    }

    // 7 个星系点云
    const byRegion = new Map<string, MemPoint[]>();
    for (const mp of data.memory?.points ?? []) {
      const list = byRegion.get(mp.region);
      if (list) list.push(mp);
      else byRegion.set(mp.region, [mp]);
    }
    for (const region of Object.keys(data.memory?.regions ?? {})) {
      const count = Number(data.memory?.regions?.[region] ?? 0);
      if (!count) continue;
      const list = byRegion.get(region) ?? [];
      const dir = dirOf(region);
      const center = dir.clone().multiplyScalar(64 + 26 * Math.log(1 + count) / Math.log(1500));
      const spread = Math.max(13, 6 + 17 * Math.sqrt(count / 1630));
      clusterAnchors.set(region, center);
      clusterSpreads.set(region, spread);

      const right = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();
      const up2 = new THREE.Vector3().crossVectors(right, dir).normalize();
      const baseColor = new THREE.Color(regionColor(region));
      const times = list.map((x) => Date.parse(x.t) || 0).filter((x) => x > 0);
      const tMax = times.length ? Math.max.apply(null, times) : 0;
      const span = Math.max(1, (times.length ? Math.max.apply(null, times) - Math.min.apply(null, times) : 1));

      // 星云团：每条真实条目 = 一颗亮星 + 6 粒绕着它的尘埃（位置全由 id 哈希决定，不是随机假点）
      const R = spread * 1.25;
      const stars: number[] = [];
      const starColors: number[] = [];
      const dust: number[] = [];
      const dustColors: number[] = [];
      for (const mp of list) {
        const u = rnd(mp.id, 31);
        const rr = R * Math.cbrt(Math.max(0.0001, u));
        const ct = rnd(mp.id, 32) * 2 - 1;
        const phi = rnd(mp.id, 33) * Math.PI * 2;
        const st = Math.sqrt(Math.max(0, 1 - ct * ct));
        const warp = 1 + (rnd(mp.id, 34) - 0.5) * 0.3;
        const px = Math.cos(phi) * st * rr * warp;
        const py = ct * rr * warp * 0.72;
        const pz = Math.sin(phi) * st * rr * warp;
        const age = tMax ? (tMax - (Date.parse(mp.t) || tMax)) / span : 0.5;
        const c = baseColor.clone().multiplyScalar(0.62 + 0.5 * (1 - age));
        if (mp.important) c.lerp(new THREE.Color('#ffffff'), 0.4);
        const bx = center.x + right.x * px + up2.x * py + dir.x * pz;
        const by = center.y + right.y * px + up2.y * py + dir.y * pz;
        const bz = center.z + right.z * px + up2.z * py + dir.z * pz;
        stars.push(bx, by, bz);
        starColors.push(c.r, c.g, c.b);
        memStarPos.set(mp.id, new THREE.Vector3(bx, by, bz));
        memRegionOf.set(mp.id, region);
        for (let k = 0; k < 6; k++) {
          const j1 = rnd(mp.id, 40 + k);
          const j2 = rnd(mp.id, 50 + k);
          const j3 = rnd(mp.id, 60 + k);
          const drad = R * (0.07 + j1 * 0.15);
          const da = j2 * Math.PI * 2;
          const dc = j3 * 2 - 1;
          const ds = Math.sqrt(Math.max(0, 1 - dc * dc));
          const dx = Math.cos(da) * ds * drad;
          const dy = dc * drad * 0.8;
          const dz = Math.sin(da) * ds * drad;
          dust.push(
            bx + right.x * dx + up2.x * dy + dir.x * dz,
            by + right.y * dx + up2.y * dy + dir.y * dz,
            bz + right.z * dx + up2.z * dy + dir.z * dz,
          );
          const dc2 = c.clone().multiplyScalar(0.18 + j3 * 0.28);
          dustColors.push(dc2.r, dc2.g, dc2.b);
        }
      }

      if (dust.length) {
        const dgeo = new THREE.BufferGeometry();
        dgeo.setAttribute('position', new THREE.Float32BufferAttribute(dust, 3));
        dgeo.setAttribute('color', new THREE.Float32BufferAttribute(dustColors, 3));
        const dmat = new THREE.PointsMaterial({
          size: 0.34, vertexColors: true, map: glowTex, transparent: true, opacity: 0.5,
          blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true,
        });
        dmat.fog = false;
        const dp = new THREE.Points(dgeo, dmat);
        dp.renderOrder = 5;
        memoryGroup.add(dp);
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(stars, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(starColors, 3));
      const pmat = new THREE.PointsMaterial({
        size: 0.62, vertexColors: true, map: glowTex, transparent: true, opacity: 0.95,
        blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true,
      });
      pmat.fog = false;
      const points = new THREE.Points(geo, pmat);
      points.renderOrder = 6;
      points.userData.region = region;
      points.userData.pickable = true;
      memoryGroup.add(points);
      clusterPoints.set(region, { points, list, pos: stars });

      const lb = document.createElement('div');
      lb.style.cssText = 'position:absolute;left:0;top:0;font-size:12px;color:#dbe9ff;text-shadow:0 0 8px #04121f;background:#0a1524cc;border:1px solid #1d3450;border-radius:999px;padding:2px 9px;cursor:pointer;pointer-events:auto;white-space:nowrap;';
      lb.textContent = regionName(region) + ' · ' + count;
      lb.onclick = (ev) => { ev.stopPropagation(); focusCluster(region); };
      labelLayer.append(lb);
      clusterLabelEls.set(region, lb);
    }

    // ── 中心 ↔ 星系：识海点 pointers 指向的那条记忆，落在它在星系里的精确位置 ──
    // 落点不是另起一套随机：和点云用的是同一个 rnd(id, 31..34)，
    // 所以线头就是那颗被点亮的星。指针指向的条目若不在 memory.points 里就跳过并计数。
    {
      const ptrLines: BridgeLine[] = [];
      const ptrCols: number[] = [];
      const PTR_SEGS = 16;
      const tintC = new THREE.Color();
      for (const p of data.points ?? []) {
        const ptrs = p.pointers ?? [];
        if (!ptrs.length) continue;
        const a = orbPos.get(p.handle);
        if (!a) continue;
        const rad = orbRadius.get(p.handle) ?? 0.5;
        const start = a.clone();
        if (start.lengthSq() > 1e-6) start.addScaledVector(start.clone().normalize(), rad * 1.05);
        tintC.set(MOOD_COLORS[String(p.mood ?? '')] ?? MOOD_UNKNOWN);
        for (const id of ptrs) {
          const target = memStarPos.get(id);
          if (!target) { ptrMissing++; continue; }
          const c = new THREE.Color(regionColor(memRegionOf.get(id) ?? '')).multiplyScalar(0.6).lerp(tintC, 0.22);
          ptrLines.push({
            s: start.clone(),
            e: target.clone(),
            seed: new THREE.Vector3(rnd(id, 71) - 0.5, rnd(id, 72) - 0.5, rnd(id, 73) - 0.5),
            bow: 0.10 + 0.07 * rnd(id, 74),
          });
          for (let i = 0; i < PTR_SEGS; i++) {
            const f0 = Math.pow(Math.sin(Math.PI * (i / PTR_SEGS)), 0.85);
            const f1 = Math.pow(Math.sin(Math.PI * ((i + 1) / PTR_SEGS)), 0.85);
            ptrCols.push(c.r * f0, c.g * f0, c.b * f0, c.r * f1, c.g * f1, c.b * f1);
          }
        }
      }
      addBridgeSet(ptrLines, ptrCols, PTR_SEGS, 0.7, 0.3, 3);
    }

    // 星系间弧线：真实时间链，粗细按条数比（529 那条最亮），两端同样淡出
    {
      const cls = data.clusterLinks ?? [];
      const maxCount = Math.max(1, ...cls.map((x) => x.count));
      const buckets = new Map<number, SegBatch>();
      const tmpC = new THREE.Color();
      const caC = new THREE.Color();
      const cbC = new THREE.Color();
      for (const cl of cls) {
        const a = clusterAnchors.get(cl.a);
        const b = clusterAnchors.get(cl.b);
        if (!a || !b) continue;
        const sa = clusterSpreads.get(cl.a) ?? 8;
        const sb = clusterSpreads.get(cl.b) ?? 8;
        const pa = a.clone().add(b.clone().sub(a).normalize().multiplyScalar(sa * 0.95));
        const pb = b.clone().add(a.clone().sub(b).normalize().multiplyScalar(sb * 0.95));
        const ratio = cl.count / maxCount;
        const wpx = ratio < 0.2 ? 0.8 : ratio < 0.5 ? 1.2 : 1.7;
        let batch = buckets.get(wpx);
        if (!batch) { batch = newBatch(); buckets.set(wpx, batch); }
        const mid = pa.clone().add(pb).multiplyScalar(0.5);
        const radial = mid.clone().normalize().multiplyScalar(18 + ratio * 36);
        const axis = pb.clone().sub(pa).normalize();
        const perp = new THREE.Vector3().crossVectors(axis, radial).normalize().multiplyScalar((rnd(cl.a + cl.b, 3) - 0.5) * 26);
        const ctrl = mid.clone().add(radial).add(perp);
        const pts = new THREE.QuadraticBezierCurve3(pa, ctrl, pb).getPoints(28);
        caC.set(regionColor(cl.a));
        cbC.set(regionColor(cl.b));
        const amp = 0.20 + 0.55 * Math.sqrt(ratio);
        pushCurve(batch, pts, (t, out) => {
          out.copy(caC).lerp(cbC, t).multiplyScalar(amp * envAt(t));
        }, tmpC);
      }
      for (const wpx of [0.8, 1.2, 1.7]) {
        const batch = buckets.get(wpx);
        if (!batch) continue;
        addBatch(batch, lineMat(wpx, 0.7), memoryGroup, 5);
      }
    }

    // 中心 → 星系（真实聚合：coreLinks 的 count）—— 跨两层，交给 bridge 同步端点
    {
      const lines: BridgeLine[] = [];
      const cols: number[] = [];
      const C2C_SEGS = 12;
      const tint = new THREE.Color('#8fb6ff');
      const maxC = Math.max(1, ...(data.coreLinks ?? []).map((x) => x.count));
      for (const c of data.coreLinks ?? []) {
        const anchor = clusterAnchors.get(c.region);
        if (!anchor) continue;
        const start = anchor.clone().normalize().multiplyScalar(26 * 0.92);
        const end = anchor.clone().add(anchor.clone().normalize().multiplyScalar(-(clusterSpreads.get(c.region) ?? 8) * 0.95));
        lines.push({
          s: start,
          e: end,
          seed: new THREE.Vector3(rnd(c.region, 91) - 0.5, rnd(c.region, 92) - 0.5, rnd(c.region, 93) - 0.5),
          bow: 0.09,
        });
        const k = 0.35 + 0.45 * (c.count / maxC);
        for (let i = 0; i < C2C_SEGS; i++) {
          const f0 = Math.pow(Math.sin(Math.PI * (i / C2C_SEGS)), 0.8);
          const f1 = Math.pow(Math.sin(Math.PI * ((i + 1) / C2C_SEGS)), 0.8);
          const c0 = tint.clone().multiplyScalar(k * f0);
          const c1 = tint.clone().multiplyScalar(k * f1);
          cols.push(c0.r, c0.g, c0.b, c1.r, c1.g, c1.b);
        }
      }
      addBridgeSet(lines, cols, C2C_SEGS, 1.1, 0.2, 4);
    }


    // 星尘：真实条目分布当颗粒
    {
      const dust: number[] = [];
      const dustColors: number[] = [];
      for (const mp of (data.memory?.points ?? []).slice(0, 1800)) {
        const anchor = clusterAnchors.get(mp.region);
        if (!anchor) continue;
        const spread = (clusterSpreads.get(mp.region) ?? 8) * (1.8 + rnd(mp.id, 21) * 2.4);
        const dir = anchor.clone().normalize();
        const right = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();
        const up2 = new THREE.Vector3().crossVectors(right, dir).normalize();
        const a = rnd(mp.id, 22) * Math.PI * 2;
        const p = anchor.clone()
          .addScaledVector(right, Math.cos(a) * spread)
          .addScaledVector(up2, Math.sin(a) * spread * 0.8)
          .addScaledVector(dir, (rnd(mp.id, 23) - 0.5) * 40);
        dust.push(p.x, p.y, p.z);
        const c = new THREE.Color(regionColor(mp.region)).multiplyScalar(0.1 + rnd(mp.id, 24) * 0.16);
        dustColors.push(c.r, c.g, c.b);
      }
      if (dust.length) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(dust, 3));
        geo.setAttribute('color', new THREE.Float32BufferAttribute(dustColors, 3));
        const dmat = new THREE.PointsMaterial({ size: 1.3, vertexColors: true, map: glowTex, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false });
        dmat.fog = false;
        const p = new THREE.Points(geo, dmat);
        p.renderOrder = 3;
        memoryGroup.add(p);
      }
    }
    // 跨两层的线先按当前自转角填一次（之后只在角度变了才重写）
    syncBridge(true);
  }
  // ── 聚焦星系：点云淡出、实体球淡入 ──
  function ensureInstanced(region: string): void {
    if (clusterInst.has(region)) return;
    const entry = clusterPoints.get(region);
    if (!entry) return;
    const list = entry.list;
    const src = entry.pos;

    const geo = new THREE.SphereGeometry(1, 16, 12);
    // 用和中心一样的体积光着色器，只是颜色取星系色 —— 点进去里外是一个东西
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(regionColor(region)) },
        uHot: { value: new THREE.Color(COLOR.hot) },
        uTime,
        uHollow: { value: 0 },
        uFogDensity: { value: FOG_DENSITY },
        uAlpha: { value: 0 },
      },
      vertexShader: ORB_VERT_I,
      fragmentShader: ORB_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, list.length));
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const dummy = new THREE.Object3D();
    list.forEach((mp, i) => {
      dummy.position.set(src[i * 3] || 0, src[i * 3 + 1] || 0, src[i * 3 + 2] || 0);
      const s = 0.2 + Math.min(4.5, Number(mp.weight ?? 1)) * 0.045 + (mp.important ? 0.16 : 0);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.visible = false;
    mesh.userData.region = region;
    mesh.userData.pickable = false;
    memoryGroup.add(mesh);
    clusterInst.set(region, { mesh, list });
  }

  const easeInOut = (x: number): number => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const fly = { active: false, t: 0, dur: 1, fromP: new THREE.Vector3(), toP: new THREE.Vector3(), fromT: new THREE.Vector3(), toT: new THREE.Vector3() };
  function flyTo(toPos: THREE.Vector3, toTarget: THREE.Vector3, dur: number): void {
    fly.active = true;
    fly.t = 0;
    fly.dur = Math.max(0.25, dur);
    fly.fromP.copy(camera.position);
    fly.toP.copy(toPos);
    fly.fromT.copy(controls.target);
    fly.toT.copy(toTarget);
  }

  function focusCluster(region: string): void {
    view3d.level = 'cluster';
    view3d.region = region;
    view3d.id = '';
    buildClusterNeurons(region);
    flare.visible = false;
    ensureInstanced(region);
    for (const [r, e] of clusterPoints) {
      const on = r === region;
      (e.points.material as THREE.PointsMaterial).opacity = on ? 0 : 0.1;
      e.points.userData.pickable = !on;
    }
    for (const [r, e] of clusterInst) {
      const on = r === region;
      e.mesh.visible = on;
      ((e.mesh.material as THREE.ShaderMaterial).uniforms.uAlpha as { value: number }).value = on ? 1 : 0;
      e.mesh.userData.pickable = on;
    }
    const anchorLocal = clusterAnchors.get(region);
    if (anchorLocal) {
      const anchor = anchorLocal.clone().applyMatrix4(memoryGroup.matrixWorld);
      const dir = anchor.clone().normalize();
      flyTo(anchor.clone().addScaledVector(dir, 62).add(new THREE.Vector3(0, 14, 0)), anchor.clone(), 1.2);
      controls.minDistance = 8;
      controls.maxDistance = 220;
    }
    memState.region = region;
    memState.offset = 0;
    memState.items = [];
    void loadCluster(region);
    renderPanel();
    void loadMemory(true);
  }

  function focusPoint(handle: string): void {
    const ni = neuronIndexByHandle.get(handle);
    if (ni !== undefined) neuronField?.setFlash(ni, 1);
    const pLocal = orbPos.get(handle);
    if (!pLocal) return;
    const p = pLocal.clone().applyMatrix4(coreGroup.matrixWorld);
    view3d.level = 'point';
    view3d.id = handle;
    view3d.region = '';
    const dirOut = p.clone().normalize();
    flare.position.copy(p);
    flare.visible = true;
    flyTo(p.clone().addScaledVector(dirOut, 8), p.clone(), 0.95);
    for (const m of orbs) m.scale.setScalar(m.userData.handle === handle ? 1.7 : 1);
    const pt = graph?.points.find((x) => x.handle === handle);
    if (pt) showOrbDetail(pt);
    renderPanel();
  }

  function backToPanorama(): void {
    view3d.level = 'panorama';
    view3d.region = '';
    view3d.id = '';
    flare.visible = false;
    for (const [, e] of clusterPoints) {
      (e.points.material as THREE.PointsMaterial).opacity = 0.95;
      e.points.userData.pickable = true;
    }
    for (const [, e] of clusterInst) {
      e.mesh.visible = false;
      ((e.mesh.material as THREE.ShaderMaterial).uniforms.uAlpha as { value: number }).value = 0;
      e.mesh.userData.pickable = false;
    }
    for (const m of orbs) m.scale.setScalar(1);
    controls.minDistance = 12;
    controls.maxDistance = 520;
    flyTo(new THREE.Vector3(0, 120, 320), new THREE.Vector3(0, 0, 0), 1.3);
    memState.region = '';
    memState.offset = 0;
    memState.items = [];
    renderPanel();
    void loadMemory(true);
  }

  function goBack(): void {
    if (view3d.level === 'cluster') clearClusterNeurons();
    if (view3d.level === 'point') {
      if (view3d.region) focusCluster(view3d.region);
      else backToPanorama();
    } else if (view3d.level === 'cluster') {
      backToPanorama();
    }
  }

  // ── 拾取 ──
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const tmpM = new THREE.Matrix4();
  const tmpV = new THREE.Vector3();
  let downXY: [number, number] = [0, 0];

  type Hit = { kind: 'orb'; handle: string } | { kind: 'mem'; region: string; entry: MemPoint };

  function pickAt(clientX: number, clientY: number): Hit | null {
    const rect = renderer.domElement.getBoundingClientRect();
    const lx = clientX - rect.left;
    const ly = clientY - rect.top;
    pointer.x = (lx / rect.width) * 2 - 1;
    pointer.y = -((ly / rect.height) * 2 - 1);
    raycaster.setFromCamera(pointer, camera);

    // 1) 聚焦星系的实体球：屏幕空间挑最近
    if (view3d.level === 'cluster' && view3d.region) {
      const inst = clusterInst.get(view3d.region);
      if (inst && inst.mesh.visible) {
        let best = -1;
        let bestD = 11;
        for (let i = 0; i < inst.list.length; i++) {
          inst.mesh.getMatrixAt(i, tmpM);
          tmpV.setFromMatrixPosition(tmpM).applyMatrix4(inst.mesh.matrixWorld).project(camera);
          if (tmpV.z > 1) continue;
          const sx = (tmpV.x * 0.5 + 0.5) * rect.width;
          const sy = (-tmpV.y * 0.5 + 0.5) * rect.height;
          const d = Math.hypot(sx - lx, sy - ly);
          if (d < bestD) { bestD = d; best = i; }
        }
        if (best >= 0) return { kind: 'mem', region: view3d.region, entry: inst.list[best] };
        return null;
      }
    }

    // 2) 星系点云
    const pickables: THREE.Points[] = [];
    for (const [, e] of clusterPoints) if (e.points.userData.pickable) pickables.push(e.points);
    if (pickables.length) {
      raycaster.params.Points = { threshold: 2.2 * Math.max(1, camera.position.length() / 180) };
      const hits = raycaster.intersectObjects(pickables, false);
      if (hits.length) {
        const hit = hits[0];
        const region = String(hit.object.userData.region ?? '');
        const list = clusterPoints.get(region)?.list ?? [];
        const idx = Number(hit.index ?? -1);
        if (idx >= 0 && list[idx]) return { kind: 'mem', region, entry: list[idx] };
      }
    }

    // 3) 核心光团
    const orbHits = raycaster.intersectObjects(orbs, false);
    if (orbHits.length) return { kind: 'orb', handle: String(orbHits[0].object.userData.handle ?? '') };
    return null;
  }

  renderer.domElement.addEventListener('pointerdown', (e) => { downXY = [e.clientX, e.clientY]; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (Math.hypot(e.clientX - downXY[0], e.clientY - downXY[1]) > 6) return;
    const hit = pickAt(e.clientX, e.clientY);
    if (!hit) { goBack(); return; }
    if (hit.kind === 'orb') focusPoint(hit.handle);
    else void showMemoryDetail(hit.entry.id, hit.region);
  });

  let moveAt = 0;
  renderer.domElement.addEventListener('pointermove', (e) => {
    const now = performance.now();
    if (now - moveAt < 60) return;
    moveAt = now;
    const hit = pickAt(e.clientX, e.clientY);
    const h = hit ? (hit.kind === 'orb' ? hit.handle : hit.entry.id) : '';
    if (h !== hovered) {
      hovered = h;
      renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
      for (const m of orbs) m.scale.setScalar(m.userData.handle === hovered ? 1.35 : (view3d.id === m.userData.handle ? 1.7 : 1));
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') goBack();
  });

  // ── 标签 ──
  let labelAcc = 0;
  function refreshLabels(): void {
    const w = view.clientWidth, h = view.clientHeight;
    const vis: Array<{ el: HTMLDivElement; d: number; handle: string }> = [];
    for (const item of coreLabelEls) {
      tmpV.copy(item.pos).applyMatrix4(coreGroup.matrixWorld).project(camera);
      if (tmpV.z > 1) { item.el.style.opacity = '0'; continue; }
      const sx = (tmpV.x * 0.5 + 0.5) * w;
      const sy = (-tmpV.y * 0.5 + 0.5) * h;
      item.el.style.transform = `translate3d(${sx}px,${sy}px,0) translate(-50%,-50%)`;
      vis.push({ el: item.el, d: camera.position.distanceTo(item.pos), handle: item.handle });
    }
    vis.sort((a, b) => a.d - b.d);
    const cap = labelMode === 'off' ? 0 : labelMode === 'all' ? 46 : 10;
    vis.forEach((x, i) => {
      let show = i < cap;
      if (labelMode === 'near' && x.d > 145) show = false;
      if (view3d.level === 'point' && x.handle !== view3d.id) show = false;
      x.el.style.opacity = show ? '1' : '0';
    });
    for (const [region, lb] of clusterLabelEls) {
      const anchor = clusterAnchors.get(region);
      if (!anchor) continue;
      tmpV.copy(anchor).applyMatrix4(memoryGroup.matrixWorld).project(camera);
      if (tmpV.z > 1) { lb.style.opacity = '0'; continue; }
      const sx = (tmpV.x * 0.5 + 0.5) * w;
      const sy = (-tmpV.y * 0.5 + 0.5) * h;
      lb.style.transform = `translate3d(${sx}px,${sy}px,0) translate(-50%,-50%)`;
      lb.style.opacity = labelMode === 'off' ? '0' : '1';
    }
  }

  // ── 右栏渲染 ──
  function renderStats(): void {
    if (!graph) return;
    const s = graph.stats;
    const cells: Array<[string, string]> = [
      ['识海点', String(s.points)],
      ['有连接', s.linked + ' / ' + s.points],
      ['连线', String((graph.links ?? []).length)],
      ['记忆条数', String(graph.memory.total)],
    ];
    el('ft-stat').innerHTML = cells.map(([k, v]) => `
      <div style="background:#0b1420;border:1px solid #16273c;border-radius:8px;padding:7px 9px;">
        <div style="font-size:17px;font-weight:600;color:#d6e8ff;line-height:1.2">${esc(v)}</div>
        <div style="font-size:11px;color:#6f8ba8;margin-top:1px">${esc(k)}</div>
      </div>`).join('');
    const c = meta?.counts;
    el('ft-caliber').innerHTML = c
      ? `口径：可见 <b style="color:#bcd6f2">${c.visible}</b> 条（不含已合并 ${c.merged}、隐藏 ${c.hidden}）；库里共 ${c.rows} 行`
      : '口径：加载中…';
    el('ft-fresh').textContent = meta?.builtAt ? '数据 ' + fmtTime(meta.builtAt) : '数据 …';
  }

  function renderBars(): void {
    if (!graph) return;
    const regions = graph.memory?.regions ?? {};
    const vals = Object.keys(regions).map((k) => regions[k]);
    const max = Math.max(1, ...vals);
    const bars = REGION_ORDER.filter((r) => regions[r]).map((r) => {
      const n = regions[r];
      const w = Math.max(2, (n / max) * 100);
      return `<div style="display:flex;align-items:center;gap:7px;margin-top:4px;font-size:11px;color:#9fb6cc;">
        <span style="width:42px;flex:0 0 42px">${esc(regionName(r))}</span>
        <span style="flex:1;height:5px;background:#0d1826;border-radius:3px;overflow:hidden"><i style="display:block;height:100%;width:${w}%;background:${regionColor(r)}"></i></span>
        <span style="width:42px;text-align:right;color:#7d9ab8">${n}</span>
      </div>`;
    }).join('');
    el('ft-bars').innerHTML = bars;
  }

  function renderLegend(): void {
    if (!graph) return;
    const moods = graph.stats.moods ?? {};
    const total = graph.stats.points;
    const mooded = graph.stats.mooded;
    const unknown = Math.max(0, total - mooded);
    const items = Object.entries(moods).sort((a, b) => b[1] - a[1]);
    const laili = graph.stats.laili ?? {};
    el('ft-legend').innerHTML = `
      <div style="font-size:12px;color:#9fc0e0;margin-bottom:5px">情绪（${total} 点：标了 ${mooded} · 未标 ${unknown}）</div>
      <div style="display:flex;flex-wrap:wrap;gap:5px 10px;">
        ${items.map(([m, n]) => `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#b9cfe6"><i style="width:8px;height:8px;border-radius:50%;background:${MOOD_COLORS[m] ?? MOOD_UNKNOWN};display:inline-block"></i>${esc(m)} ${n}</span>`).join('')}
        ${unknown ? `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#8aa3bd"><i style="width:8px;height:8px;border-radius:50%;background:${MOOD_UNKNOWN};display:inline-block"></i>未标 ${unknown}</span>` : ''}
      </div>
      <div style="margin-top:8px;font-size:11px;color:#8298b0">
        亲历 ${laili['亲历'] ?? 0} · 来历 ${laili['来历'] ?? 0} · 知识 ${laili['知识'] ?? 0}
        <span style="color:#5d7089">（实心=亲历，空心=来历/知识）</span>
      </div>`;
  }

  function renderButtons(): void {
    const label = labelMode === 'near' ? '近处' : labelMode === 'all' ? '全部' : '关';
    el('ft-btns').innerHTML = `
      <button id="ft-rot" style="cursor:pointer;background:#12203a;border:1px solid #1e3a5f;color:#bcd6f2;border-radius:6px;padding:4px 10px;font:12px/1;">自转：${rotateOn ? '开' : '关'}</button>
      <button id="ft-reset" style="cursor:pointer;background:#12203a;border:1px solid #1e3a5f;color:#bcd6f2;border-radius:6px;padding:4px 10px;font:12px/1;">复位视角</button>
      <button id="ft-label" style="cursor:pointer;background:#12203a;border:1px solid #1e3a5f;color:#bcd6f2;border-radius:6px;padding:4px 10px;font:12px/1;">标注：${label}</button>`;
    const rot = side.querySelector('#ft-rot') as HTMLButtonElement | null;
    if (rot) rot.onclick = () => { rotateOn = !rotateOn; renderButtons(); };
    const res = side.querySelector('#ft-reset') as HTMLButtonElement | null;
    if (res) res.onclick = () => backToPanorama();
    const lab = side.querySelector('#ft-label') as HTMLButtonElement | null;
    if (lab) lab.onclick = () => {
      labelMode = labelMode === 'near' ? 'all' : labelMode === 'all' ? 'off' : 'near';
      renderButtons();
    };
  }

  function renderPanel(): void {
    const panel = el('ft-panel');
    const crumb = el('ft-crumb');
    if (view3d.level === 'panorama') {
      crumb.textContent = '全景';
      panel.innerHTML = `<div style="font-size:11.5px;color:#7d9ab8;line-height:1.7">点中心的光团看某一条感受／念头；点外圈星系进去看那里的条目；点空白或按 <b>Esc</b> 逐级退回。</div>`;
      return;
    }
    if (view3d.level === 'cluster') {
      const c = clusterCache.get(view3d.region);
      crumb.innerHTML = `全景 / <b style="color:#cfe4ff">${esc(regionName(view3d.region))}</b>`;
      panel.innerHTML = c ? `
        <div style="background:#0b1420;border:1px solid #16273c;border-radius:9px;padding:10px 11px;">
          <div style="display:flex;align-items:center;gap:7px;">
            <i style="width:9px;height:9px;border-radius:50%;background:${regionColor(c.region)}"></i>
            <b style="color:#d6e8ff">${esc(regionName(c.region))}</b>
            <span style="color:#7d9ab8;font-size:11.5px">${c.count} 条</span>
            <div style="flex:1"></div>
            <button id="ft-back1" style="cursor:pointer;background:none;border:1px solid #1e3a5f;color:#9fc0e0;border-radius:5px;padding:2px 8px;font:11px/1.4;">返回全景</button>
          </div>
          <div style="margin-top:7px;font-size:11.5px;color:#a8c2dc;line-height:1.75">
            <div>时间跨度：${esc(fmtTime(c.timeSpan.first))} → ${esc(fmtTime(c.timeSpan.last))}（${esc(fmtSpan(c.timeSpan.spanMs))}）</div>
            <div>等级：${Object.entries(c.levels).map(([k, v]) => (k === 'important' ? '重要 ' : '普通 ') + v).join(' · ')}</div>
            <div>平均权重：${c.weight.avg}${c.weight.nonDefault ? '（非默认 ' + c.weight.nonDefault + ' 条）' : ''}</div>
            <div>命中合计：${c.hits.sum} 次 / ${c.hits.nonzero} 条</div>
            <div>主要来源：${c.speakers.slice(0, 3).map((s) => esc(s.name) + ' ' + s.n).join(' · ') || '—'}</div>
          </div>
        </div>` : `<div style="color:#7d9ab8;font-size:11.5px">正在读「${esc(regionName(view3d.region))}」…</div>`;
      const b1 = side.querySelector('#ft-back1') as HTMLButtonElement | null;
      if (b1) b1.onclick = () => backToPanorama();
      return;
    }
    crumb.innerHTML = view3d.region
      ? `全景 / <b style="color:#cfe4ff">${esc(regionName(view3d.region))}</b> / 条目`
      : '全景 / <b style="color:#cfe4ff">识海点</b>';
  }

  function showOrbDetail(p: GraphPoint): void {
    const after = p.moodAfter;
    const chip = after
      ? `<span title="${esc('事后由 ' + after.by + ' 于 ' + fmtTime(after.ts) + ' 补标')}" style="background:#4a2a12;border:1px solid #8a5a22;color:#f3c98b;border-radius:999px;padding:1px 7px;font-size:10.5px;">事后补</span>`
      : '';
    el('ft-panel').innerHTML = `
      <div style="background:#0b1420;border:1px solid #16273c;border-radius:9px;padding:10px 11px;">
        <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
          <i style="width:9px;height:9px;border-radius:50%;background:${MOOD_COLORS[String(p.mood ?? '')] ?? MOOD_UNKNOWN}"></i>
          <b style="color:#d6e8ff">${esc(p.mood || '未标情绪')}</b>${chip}
          <span style="color:#6f8ba8;font-size:11px">#${esc(p.handle)}</span>
          <div style="flex:1"></div>
          <button id="ft-back2" style="cursor:pointer;background:none;border:1px solid #1e3a5f;color:#9fc0e0;border-radius:5px;padding:2px 8px;font:11px/1.4;">返回</button>
        </div>
        <div style="margin-top:7px;font-size:12px;color:#cfe4ff;line-height:1.7">${esc(p.gist ?? '')}</div>
        ${p.feeling ? `<div style="margin-top:5px;font-size:11.5px;color:#a8c2dc">感受：${esc(p.feeling)}</div>` : ''}
        ${p.thought ? `<div style="margin-top:3px;font-size:11.5px;color:#a8c2dc">念头：${esc(p.thought)}</div>` : ''}
        <div style="margin-top:6px;font-size:11px;color:#7d9ab8">${esc(p.kind ?? '')} · ${esc(p.laili ?? '')} · 深度 ${Number(p.depth ?? 0).toFixed(2)} · 情绪强度 ${Number(p.emotion ?? 0).toFixed(2)}</div>
        <div style="margin-top:3px;font-size:11px;color:#7d9ab8">${esc(fmtTime(p.ts))} · 连接 ${p.linkCount ?? 0} 条</div>
        ${after ? `<div style="margin-top:6px;font-size:11px;color:#d6a86a">事后补标：${esc(after.by)} · ${esc(fmtTime(after.ts))}${after.reason ? ' · ' + esc(after.reason) : ''}</div>` : ''}
        ${(p.pointers ?? []).length ? `<div style="margin-top:6px;font-size:11px;color:#8fb6ff">指向原话：${(p.pointers ?? []).slice(0, 4).map((x) => esc(x)).join('、')}</div>` : ''}
      </div>`;
    const b = side.querySelector('#ft-back2') as HTMLButtonElement | null;
    if (b) b.onclick = () => goBack();
  }

  async function showMemoryDetail(id: string, region: string): Promise<void> {
    view3d.level = 'point';
    view3d.region = region;
    view3d.id = id;
    renderPanel();
    const panel = el('ft-panel');
    panel.innerHTML = `<div style="color:#7d9ab8;font-size:11.5px">正在读 ${esc(id)} …</div>`;
    try {
      const r = await fetch('/api/entry?id=' + encodeURIComponent(id));
      const d = (await r.json()) as EntryDetail;
      if (d.error) {
        panel.innerHTML = `<div style="color:#fca5a5">${esc(d.error)}</div>`;
        return;
      }
      panel.innerHTML = `
        <div style="background:#0b1420;border:1px solid #16273c;border-radius:9px;padding:10px 11px;">
          <div style="display:flex;align-items:center;gap:7px;">
            <i style="width:9px;height:9px;border-radius:50%;background:${regionColor(d.region)}"></i>
            <b style="color:#d6e8ff">${esc(regionName(d.region))}</b>
            <span style="color:#6f8ba8;font-size:11px">${d.level === 'important' ? '重要' : '普通'}${d.weight !== 1 ? ' · 权重 ' + d.weight : ''}${d.hits ? ' · 命中 ' + d.hits : ''}</span>
            <div style="flex:1"></div>
            <button id="ft-back3" style="cursor:pointer;background:none;border:1px solid #1e3a5f;color:#9fc0e0;border-radius:5px;padding:2px 8px;font:11px/1.4;">返回</button>
          </div>
          <div style="margin-top:7px;font-size:12px;color:#cfe4ff;line-height:1.75;white-space:pre-wrap;">${esc(d.text)}</div>
          <div style="margin-top:6px;font-size:11px;color:#7d9ab8">${esc(fmtTime(d.t))} · ${esc(d.id)}</div>
          <div style="margin-top:5px;font-size:11px;color:#8fb6ff">${esc(d.src?.chat ?? '')}${d.src?.file ? ' · ' + esc(d.src.file) : ''}${d.src?.line ? ':' + d.src.line : ''}${spkLabel(d.src) ? ' · ' + spkLabel(d.src) : ''}</div>
          ${d.srcLine?.raw ? `<div style="margin-top:6px;padding:6px 8px;background:#060d16;border-left:2px solid #1e3a5f;font:11px/1.6 ui-monospace,monospace;color:#93aec9;white-space:pre-wrap;">${esc(d.srcLine.raw)}</div>` : ''}
          ${d.truncated ? `<div style="margin-top:5px;font-size:10.5px;color:#b8863f">正文写入时被截到 ${d.textLen} 字（原句见上面源行）</div>` : ''}
        </div>`;
      const b = side.querySelector('#ft-back3') as HTMLButtonElement | null;
      if (b) b.onclick = () => goBack();
    } catch {
      panel.innerHTML = `<div style="color:#fca5a5">读不到 ${esc(id)}</div>`;
    }
  }

  // ── 记忆列表 ──
  async function loadCluster(region: string): Promise<void> {
    try {
      const r = await fetch('/api/cluster?region=' + encodeURIComponent(region) + '&limit=200');
      const d = (await r.json()) as ClusterDetail;
      if (d && d.region === region) {
        clusterCache.set(region, d);
        if (view3d.level === 'cluster' && view3d.region === region) renderPanel();
      }
    } catch { /* 忽略 */ }
  }

  /** 说话人标签：昵称 + 账号尾号（同名的人靠尾号区分） */
  function spkLabel(src?: MemRow['src']): string {
    if (!src) return '';
    const name = String(src.senderName ?? src.speaker ?? '').trim();
    const id = String(src.senderId ?? '').trim();
    const tail = id ? ` #${id.slice(-4)}` : '';
    return name ? esc(name) + tail : tail.trim();
  }

  function rowHtml(m: MemRow): string {
    const sp = spkLabel(m.src);
    const file = m.src?.file ? esc(m.src.file) + (m.src.line ? ':' + m.src.line : '') : '';
    const meta2 = [sp, file].filter(Boolean).join(' · ');
    const unverified = m.selfUnverified
      ? '<span style="color:#b8863f" title="这条没有账号标记，无法证实是不是我自己说的">未证实</span>'
      : '';
    return `<div data-id="${esc(m.id)}" style="padding:7px 0;border-bottom:1px solid #101c2c;cursor:pointer;">
      <div style="display:flex;align-items:center;gap:6px;font-size:10.5px;color:#6f8ba8;">
        <span style="background:${regionColor(m.region)}22;border:1px solid ${regionColor(m.region)}66;color:${regionColor(m.region)};border-radius:4px;padding:0 5px;">${esc(regionName(m.region))}</span>
        <span>${esc(fmtTime(m.t))}</span>
        ${m.level === 'important' ? '<span style="color:#f0c972">重要</span>' : ''}
        ${unverified}
        <span style="flex:1"></span>
        ${m.hits ? '<span>命中 ' + m.hits + '</span>' : ''}
      </div>
      <div style="margin-top:3px;font-size:12px;color:#c3d8ee;line-height:1.55;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${esc(m.text)}</div>
      ${meta2 ? `<div style="margin-top:2px;font-size:10.5px;color:#5d7489">${meta2}</div>` : ''}
    </div>`;
  }

  function renderList(): void {
    const list = el('ft-list');
    list.innerHTML = memState.items.map(rowHtml).join('') ||
      `<div style="padding:12px 0;color:#6f8ba8;font-size:11.5px">没有匹配的条目</div>`;
    for (const node of Array.from(list.querySelectorAll('[data-id]'))) {
      (node as HTMLElement).onclick = () => {
        const id = (node as HTMLElement).dataset.id ?? '';
        const row = memState.items.find((x) => x.id === id);
        if (row) void showMemoryDetail(row.id, row.region);
      };
    }
    el('ft-mem-count').textContent = memState.total ? `已载 ${memState.items.length} / 共 ${memState.total} 条` : '';
    const more = el('ft-more');
    if (memState.items.length < memState.total) {
      more.innerHTML = `<button id="ft-more-btn" style="width:100%;cursor:pointer;background:#0e1b2c;border:1px solid #1b2c44;color:#9fc0e0;border-radius:6px;padding:6px;font:12px/1;">继续加载（已 ${memState.items.length} / ${memState.total}）</button>`;
      const b = side.querySelector('#ft-more-btn') as HTMLButtonElement | null;
      if (b) b.onclick = () => void loadMemory(false);
    } else {
      more.innerHTML = '';
    }
  }

  async function loadMemory(reset: boolean): Promise<void> {
    if (memState.loading) return;
    memState.loading = true;
    if (reset) { memState.offset = 0; memState.items = []; }
    try {
      const qs = new URLSearchParams();
      qs.set('offset', String(memState.offset));
      qs.set('limit', String(memState.limit));
      if (memState.region) qs.set('region', memState.region);
      if (memState.q) qs.set('q', memState.q);
      const r = await fetch('/api/memory?' + qs.toString());
      const d = (await r.json()) as { total: number; all: number; items: MemRow[]; regions: Record<string, number> };
      memState.total = d.total;
      memState.all = d.all;
      memState.items = memState.items.concat(d.items ?? []);
      memState.offset = memState.items.length;
      renderChips(d.regions ?? {});
      renderList();
    } catch (e) {
      el('ft-list').innerHTML = `<div style="color:#fca5a5;font-size:11.5px">读取失败：${esc(String(e))}</div>`;
    } finally {
      memState.loading = false;
    }
  }

  function renderChips(regions: Record<string, number>): void {
    const chips: Array<[string, string, number]> = [['', '全部', memState.all]];
    for (const r of REGION_ORDER) if (regions[r]) chips.push([r, regionName(r), regions[r]]);
    for (const r of Object.keys(regions)) if (!REGION_ORDER.includes(r)) chips.push([r, regionName(r), regions[r]]);
    const box = el('ft-chips');
    box.innerHTML = chips.map(([key, label, n]) => {
      const on = memState.region === key;
      const c = key ? regionColor(key) : '#7d9ab8';
      return `<button data-region="${esc(key)}" style="cursor:pointer;background:${on ? c + '33' : '#0c1522'};border:1px solid ${on ? c : '#1b2c44'};color:${on ? '#e6f2ff' : '#9fb6cc'};border-radius:999px;padding:2px 9px;font:11px/1.5;">${esc(label)} ${n}</button>`;
    }).join('');
    for (const node of Array.from(box.querySelectorAll('[data-region]'))) {
      (node as HTMLElement).onclick = () => {
        const region = (node as HTMLElement).dataset.region ?? '';
        if (region) focusCluster(region);
        else backToPanorama();
      };
    }
  }

  function renderSelfCheck(): void {
    const c = meta?.counts;
    if (!c) return;
    el('ft-selfcheck').innerHTML = `数据自检：已合并 ${c.merged} · 隐藏 ${c.hidden} · 字段异常 ${c.degraded} · 库行数 ${c.rows}
      <span style="color:#456080">｜星云与星尘颗粒是装饰，其余全部来自真实字段</span>`;
  }

  // ── 加载 ──
  async function loadAll(): Promise<void> {
    try {
      const g = await fetch('/api/graph').then((r) => r.json() as Promise<GraphData>);
      const m = await fetch('/api/meta').then((r) => r.json() as Promise<MetaData>);
      graph = g;
      meta = m;
      buildScene(g);
      renderStats();
      renderBars();
      renderLegend();
      renderButtons();
      renderPanel();
      renderSelfCheck();
      await loadMemory(true);
    } catch (e) {
      fail('加载失败：' + String(e));
    }
  }

  const reloadBtn = side.querySelector('#ft-reload') as HTMLButtonElement | null;
  if (reloadBtn) reloadBtn.onclick = () => void loadAll();
  let qTimer = 0;
  const qInput = side.querySelector('#ft-q') as HTMLInputElement | null;
  if (qInput) {
    qInput.addEventListener('input', (e) => {
      const v = (e.target as HTMLInputElement).value;
      window.clearTimeout(qTimer);
      qTimer = window.setTimeout(() => { memState.q = v.trim(); void loadMemory(true); }, 260);
    });
  }

  // ── 循环 ──
  let intro = 1;
  let last = performance.now();
  function resize(): void {
    const w = view.clientWidth || 1;
    const h = view.clientHeight || 1;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, true);
    composer.setSize(w, h);
    bloom.setSize(w, h);
    // LineMaterial 的粗细是按 resolution 换算的，resize 必须跟着更新
    refreshLineResolution();
  }
  new ResizeObserver(resize).observe(view);
  resize();

  function frame(now: number): void {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    uTime.value = now / 1000;
    nucleus.material.uniforms.uTime.value = now / 1000;
    neuronField?.update(dt);
    clusterNeuron?.update(dt);
    updateSparks(dt);

    // 真实变化的可见反馈：光环外扩 + 核闪光衰减
    if (flashRings.length) {
      for (let i = flashRings.length - 1; i >= 0; i -= 1) {
        const ring = flashRings[i];
        const k = Math.min(1, (now - ring.born) / ring.life);
        ring.mesh.scale.setScalar(1 + k * ring.target);
        (ring.mesh.material as THREE.MeshBasicMaterial).opacity = 0.85 * (1 - k) * (1 - k);
        if (k >= 1) {
          memoryGroup.remove(ring.mesh);
          ring.mesh.geometry.dispose();
          (ring.mesh.material as THREE.Material).dispose();
          flashRings.splice(i, 1);
        }
      }
    }
    if (nucleus.material.uniforms.uFlash.value > 0) {
      nucleus.material.uniforms.uFlash.value = Math.max(0, nucleus.material.uniforms.uFlash.value - dt * 0.9);
    }

    if (fly.active) {
      fly.t += dt;
      const k = Math.min(1, fly.t / fly.dur);
      const e = easeInOut(k);
      camera.position.lerpVectors(fly.fromP, fly.toP, e);
      controls.target.lerpVectors(fly.fromT, fly.toT, e);
      if (k >= 1) fly.active = false;
    }

    if (rotateOn) memoryGroup.rotation.y += dt * 0.028;
    coreGroup.rotation.y += dt * 0.008;
    // 跨两层的线跟着两组的自转角走（内部有角度阈值，没转够什么都不做）
    syncBridge();
    // 拉远时核心的线略收一点、凑近了更实——只跟相机，不是假动画
    if (coreLineMats.length) {
      const atten = Math.min(1, Math.max(0.72, 1.18 - camera.position.length() / 900));
      for (const m of coreLineMats) m.opacity = 0.5 * atten;
    }
    const sky = scene.getObjectByName('sky');
    if (sky) sky.rotation.y += dt * 0.002;

    bloom.strength = 0.5 + Math.sin(now / 1000 * 0.6) * 0.05;
    coreLight.position.set(0, Math.sin(now / 1000 * 0.5) * 3, 0);

    if (intro > 0) {
      intro = Math.max(0, intro - dt * 0.55);
      labelLayer.style.opacity = String(1 - intro);
    }

    labelAcc += dt;
    if (labelAcc > 1 / 30) {
      labelAcc = 0;
      refreshLabels();
    }

    controls.update();
    composer.render();
    requestAnimationFrame(frame);
  }

  camera.position.set(0, 260, 620);
  flyTo(new THREE.Vector3(0, 120, 320), new THREE.Vector3(0, 0, 0), 2.2);
  requestAnimationFrame(frame);

  await loadAll();
}

// 独立网页里 #root 一定在；挂不上就把错误写在页面上
const rootEl = document.getElementById('root');
if (rootEl) {
  mountStar(rootEl).catch((e) => {
    rootEl.style.cssText = 'position:fixed;inset:0;padding:24px;color:#fca5a5;background:#0a0b10;white-space:pre-wrap;font:12px/1.6 ui-monospace,monospace;';
    rootEl.textContent = '星图启动失败：' + String(e);
  });
}
