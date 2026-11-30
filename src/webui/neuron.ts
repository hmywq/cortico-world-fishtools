// 神经元渲染件（v2）：核 + 树突 + 突触点；放电强度走 1D 纹理，避免 GLSL1 里数组动态下标。
//
// 性能：所有节点的树突合并成一个 BufferGeometry（一次 draw call），所有突触点合并成一个 Points。
// 视觉区分：装饰脉冲由 uTime 驱动（慢、循环、低亮度）；真实放电由 setFlash 触发（快、偏白、更亮）。

import * as THREE from 'three';

/** 节点上限（对应放电纹理的宽度） */
export const NEURON_MAX = 1200;
/** 一棵场里最多画多少个节点（单独放电只覆盖前 NEURON_MAX 个） */
export const NEURON_GEOM_MAX = NEURON_MAX;

export interface NeuronSpec {
  center: THREE.Vector3;
  radius: number;
  color: THREE.Color;
  /** 稳定随机源（建议 id/handle 的哈希），保证同一数据每次长成一样 */
  seed: number;
  branches?: number;
}

export interface NeuronFieldOptions {
  taper?: number;
  thickness?: number;
  segments?: number;
  pulseSpeed?: number;
}

const VERT = /* glsl */ `
precision highp float;
attribute float aAlong;
attribute float aSeed;
attribute float aTint;
attribute float aNeuron;
varying float vAlong;
varying float vSeed;
varying float vTint;
varying float vNeuron;
varying float vDepth;
void main() {
  vAlong = aAlong;
  vSeed = aSeed;
  vTint = aTint;
  vNeuron = aNeuron;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
precision highp float;
varying float vAlong;
varying float vSeed;
varying float vTint;
varying float vNeuron;
varying float vDepth;
uniform float uTime;
uniform vec3 uBase;
uniform vec3 uPulse;
uniform float uOpacity;
uniform sampler2D uFlash;
uniform float uFlashW;

void main() {
  // 放电强度：把节点编号映射到 1D 纹理的一列（GLSL1 不许 uniform 数组动态下标）
  float uvx = (vNeuron + 0.5) / uFlashW;
  float flash = texture2D(uFlash, vec2(clamp(uvx, 0.0, 1.0), 0.5)).r * step(uvx, 1.0);

  // 装饰：沿枝条缓慢行进的光信号，各节点/枝条相位不同
  float phase = fract(uTime * 0.055 + vSeed);
  float d = abs(vAlong - phase);
  d = min(d, 1.0 - d);
  float pulse = smoothstep(0.16, 0.0, d);
  // 枝条自身的细微起伏，避免"均匀发光管"的塑料感
  float ripple = 0.5 + 0.5 * sin(vAlong * 22.0 + uTime * 1.7 + vSeed * 12.0);
  vec3 col = uBase * (0.42 + 0.5 * ripple) * (0.75 + 0.5 * vTint);
  col += uPulse * pulse * (0.9 + 1.4 * vTint);
  // 真实放电：整条枝条爆亮偏白
  col += vec3(0.86, 0.94, 1.0) * flash * 3.0;
  float alpha = (0.10 + 0.42 * pulse + 0.12 * vTint + flash * 1.5) * uOpacity;
  alpha *= clamp(1.0 - vDepth / 460.0, 0.05, 1.0);
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

const BOUTON_VERT = /* glsl */ `
precision highp float;
attribute float aSize;
attribute vec3 aColor;
attribute float aNeuron;
attribute float aSeed;
varying vec3 vColor;
varying float vNeuron;
varying float vSeed;
void main() {
  vColor = aColor;
  vNeuron = aNeuron;
  vSeed = aSeed;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * (330.0 / max(1.0, -mv.z));
  gl_Position = projectionMatrix * mv;
}
`;

const BOUTON_FRAG = /* glsl */ `
precision highp float;
varying vec3 vColor;
varying float vNeuron;
varying float vSeed;
uniform float uTime;
uniform sampler2D uFlash;
uniform float uFlashW;
void main() {
  vec2 uv = gl_PointCoord - 0.5;
  float r = length(uv);
  if (r > 0.5) discard;
  float glow = pow(smoothstep(0.5, 0.0, r), 1.7);
  float uvx = (vNeuron + 0.5) / uFlashW;
  float flash = texture2D(uFlash, vec2(clamp(uvx, 0.0, 1.0), 0.5)).r * step(uvx, 1.0);
  float blink = 0.75 + 0.25 * sin(uTime * 1.3 + vSeed * 20.0);
  vec3 col = vColor * blink + vec3(0.9, 0.96, 1.0) * flash * 2.4;
  float alpha = glow * (0.5 + 1.7 * flash);
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

/** 稳定哈希（同一 id 每次得到同样的树突形状） */
export function hash32(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return (): number => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

export interface NeuronField {
  dendrites: THREE.Mesh;
  boutons: THREE.Points;
  material: THREE.ShaderMaterial;
  boutonMaterial: THREE.ShaderMaterial;
  setFlash: (index: number, strength?: number) => void;
  update: (deltaSeconds: number) => void;
  activeFlashes: () => number;
}

/** 由若干节点造出「神经元场」：树突合并成一个几何体，突触点合并成一个 Points */
export function buildNeuronField(
  specs: NeuronSpec[],
  colorPulse: THREE.Color,
  opts: NeuronFieldOptions = {},
): NeuronField {
  const taper = opts.taper ?? 0.22;
  const thickness = opts.thickness ?? 0.06;
  const segments = Math.max(4, opts.segments ?? 5);

  const positions: number[] = [];
  const alongs: number[] = [];
  const seeds: number[] = [];
  const tints: number[] = [];
  const neurons: number[] = [];

  const bPos: number[] = [];
  const bSize: number[] = [];
  const bColor: number[] = [];
  const bNeuron: number[] = [];
  const bSeed: number[] = [];

  const up = new THREE.Vector3(0, 1, 0);
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();
  const tmpC = new THREE.Vector3();

  specs.forEach((spec, index) => {
    if (index >= NEURON_GEOM_MAX) return;
    const rng = makeRng(spec.seed || index + 1);
    const count = spec.branches ?? 8 + Math.floor(rng() * 6);
    const baseSeed = rng();

    for (let b = 0; b < count; b += 1) {
      const u = (b + 0.5) / count;
      const phi = Math.acos(1 - 2 * u);
      const theta = Math.PI * (1 + Math.sqrt(5)) * b + baseSeed * 6.283;
      const dir = new THREE.Vector3(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi) * 0.8,
        Math.sin(phi) * Math.sin(theta),
      ).normalize();
      const start = spec.center.clone().addScaledVector(dir, spec.radius * 0.8);
      const len = spec.radius * (0.75 + rng() * 1.1);
      const end = start
        .clone()
        .addScaledVector(dir, len)
        .addScaledVector(up, len * (rng() - 0.35) * 0.35);
      const side = new THREE.Vector3(rng() - 0.5, rng() - 0.5, rng() - 0.5).normalize();
      const ctrl = start
        .clone()
        .lerp(end, 0.5)
        .addScaledVector(side, len * (0.16 + rng() * 0.24));
      const curve = new THREE.QuadraticBezierCurve3(start, ctrl, end);

      let prevOff = new THREE.Vector3().crossVectors(dir, up);
      if (prevOff.lengthSq() < 1e-4) prevOff.set(1, 0, 0);
      prevOff.normalize();

      for (let s = 0; s < segments; s += 1) {
        const t0 = s / segments;
        const t1 = (s + 1) / segments;
        const p0 = curve.getPoint(t0);
        const p1 = curve.getPoint(t1);
        const tangent = tmpA.copy(p1).sub(p0).normalize();
        let off = tmpB.crossVectors(tangent, up);
        if (off.lengthSq() < 1e-5) off = tmpC.copy(prevOff);
        off.normalize();
        const r0 = thickness * (1 - (1 - taper) * t0);
        const r1 = thickness * (1 - (1 - taper) * t1);
        const a0 = p0.clone().addScaledVector(off, r0);
        const a1 = p0.clone().addScaledVector(off, -r0);
        const b0 = p1.clone().addScaledVector(off, r1);
        const b1 = p1.clone().addScaledVector(off, -r1);
        const push = (v: THREE.Vector3, along: number): void => {
          positions.push(v.x, v.y, v.z);
          alongs.push(along);
          seeds.push(baseSeed);
          tints.push(rng());
          neurons.push(index);
        };
        push(a0, t0);
        push(a1, t0);
        push(b0, t1);
        push(a0, t0);
        push(b0, t1);
        push(b1, t1);
        prevOff = off;
      }

      const knobs = 3 + Math.floor(rng() * 2);
      for (let k = 1; k <= knobs; k += 1) {
        const t = Math.min(0.995, 0.35 + (k / knobs) * 0.65);
        const p = curve.getPoint(t);
        bPos.push(p.x, p.y, p.z);
        bSize.push((0.6 + rng() * 0.8) * (0.72 + spec.radius * 0.06));
        bColor.push(spec.color.r, spec.color.g, spec.color.b);
        bNeuron.push(index);
        bSeed.push(rng());
      }
    }
  });

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aAlong', new THREE.Float32BufferAttribute(alongs, 1));
  geo.setAttribute('aSeed', new THREE.Float32BufferAttribute(seeds, 1));
  geo.setAttribute('aTint', new THREE.Float32BufferAttribute(tints, 1));
  geo.setAttribute('aNeuron', new THREE.Float32BufferAttribute(neurons, 1));

  // 放电强度纹理：宽 NEURON_MAX、高 1 的 RGBA8 图（R 通道存强度），改一格只写 4 字节
  const flashData = new Uint8Array(NEURON_MAX * 4);
  const flashTex = new THREE.DataTexture(flashData, NEURON_MAX, 1, THREE.RGBAFormat);
  flashTex.magFilter = THREE.NearestFilter;
  flashTex.minFilter = THREE.NearestFilter;
  flashTex.needsUpdate = true;

  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uBase: { value: new THREE.Color(0.42, 0.6, 0.84) },
      uPulse: { value: colorPulse.clone() },
      uOpacity: { value: 1 },
      uFlash: { value: flashTex },
      uFlashW: { value: NEURON_MAX },
    },
  });
  const dendrites = new THREE.Mesh(geo, material);
  dendrites.frustumCulled = false;

  const bGeo = new THREE.BufferGeometry();
  bGeo.setAttribute('position', new THREE.Float32BufferAttribute(bPos, 3));
  bGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(bSize, 1));
  bGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(bColor, 3));
  bGeo.setAttribute('aNeuron', new THREE.Float32BufferAttribute(bNeuron, 1));
  bGeo.setAttribute('aSeed', new THREE.Float32BufferAttribute(bSeed, 1));
  const boutonMaterial = new THREE.ShaderMaterial({
    vertexShader: BOUTON_VERT,
    fragmentShader: BOUTON_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uFlash: { value: flashTex },
      uFlashW: { value: NEURON_MAX },
    },
  });
  const boutons = new THREE.Points(bGeo, boutonMaterial);
  boutons.frustumCulled = false;

  const active = new Map<number, number>();
  let clock = 0;

  const writeFlash = (index: number, value: number): void => {
    const byte = Math.max(0, Math.min(255, Math.round(value * 255)));
    flashData[index * 4] = byte;
    flashTex.needsUpdate = true;
  };

  return {
    dendrites,
    boutons,
    material,
    boutonMaterial,
    setFlash: (index: number, strength = 1): void => {
      if (index < 0 || index >= NEURON_MAX) return;
      const value = Math.max(active.get(index) ?? 0, Math.min(1, strength));
      active.set(index, value);
      writeFlash(index, value);
    },
    update: (deltaSeconds: number): void => {
      clock += deltaSeconds;
      material.uniforms.uTime.value = clock;
      boutonMaterial.uniforms.uTime.value = clock;
      if (!active.size) return;
      for (const [index, value] of active) {
        const next = Math.max(0, value - deltaSeconds * 1.1);
        if (next <= 0) {
          active.delete(index);
          writeFlash(index, 0);
        } else {
          active.set(index, next);
          writeFlash(index, next);
        }
      }
    },
    activeFlashes: (): number => active.size,
  };
}

const NUC_VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = normalize(cameraPosition - world.xyz);
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const NUC_FRAG = /* glsl */ `
precision highp float;
varying vec3 vN;
varying vec3 vV;
uniform vec3 uCore;
uniform vec3 uHot;
uniform float uTime;
uniform float uFlash;
void main() {
  float mu = clamp(dot(normalize(vN), normalize(vV)), 0.0, 1.0);
  float thick = mu;
  float rim = pow(1.0 - mu, 2.0);
  float breath = 0.88 + 0.12 * sin(uTime * 0.85);
  vec3 col = mix(uCore, uHot, pow(thick, 2.1)) * breath;
  col += vec3(0.88, 0.94, 1.0) * uFlash * 2.6;
  float alpha = (smoothstep(0.02, 0.62, thick) * 0.5 + rim * 0.7 + uFlash * 0.8) * breath;
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

export interface NucleusOptions {
  radius: number;
  core: THREE.ColorRepresentation;
  hot: THREE.ColorRepresentation;
}

/** 中心核：一个大号体积光球 */
export function makeNucleus(opts: NucleusOptions): {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
} {
  const material = new THREE.ShaderMaterial({
    vertexShader: NUC_VERT,
    fragmentShader: NUC_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uCore: { value: new THREE.Color(opts.core) },
      uHot: { value: new THREE.Color(opts.hot) },
      uTime: { value: 0 },
      uFlash: { value: 0 },
    },
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(opts.radius, 40, 28), material);
  mesh.frustumCulled = false;
  return { mesh, material };
}
