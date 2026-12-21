// BEGIN SELENA CLOUDS: generated from scene/clouds.sel; do not edit.
const SCENE_CLOUD_LIBRARY_WGSL = "fn gosxCloudSurface(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f,horizon:vec3f)->vec4f {\nlet origin = (eye + vec3<f32>(0.0, 6371000.0, 0.0));\n  let b = dot(origin, ray);\n  let radius = (6371000.0 + settings.y);\n  let t = max((sqrt(max(fma(radius, radius, fma(b, b, (-dot(origin, origin)))), 0.0)) - b), 0.0);\n  var p : vec2<f32> = (((eye.xz + (ray.xz * t)) - (drift.xy * drift.z)) / settings.z);\n  var footprint : f32 = length(fwidth(p));\n  var density : f32 = 0.0;\n  var weight : f32 = 0.52;\n  var total : f32 = 0.0;\n  for (var i : i32 = 0i; (i < 5i); i = (i + 1i)) {\n    if ((f32(i) >= drift.w)) {\n      break;\n    }\n    if ((footprint >= 1.0)) {\n      density = fma(weight, 0.5, density);\n      total = (total + weight);\n      p = ((p * 2.03) + vec2<f32>(17.1, 9.2));\n      footprint = (footprint * 2.03);\n      weight = (weight * 0.5);\n      continue;\n    }\n    let filtered = (1.0 - smoothstep(0.3, 1.0, footprint));\n    let q = floor(p);\n    let f = fract(p);\n    let blend = ((f * f) * (3.0 - (2.0 * f)));\n    let selenaLib1 = fract((q * vec2<f32>(0.1031, 0.103)));\n    let selenaLib2 = (selenaLib1 + dot(selenaLib1, (selenaLib1.yx + 33.33)));\n    let selenaLib3 = fract(((selenaLib2.x + selenaLib2.y) * selenaLib2.x));\n    let selenaLib4 = (q + vec2<f32>(1.0, 0.0));\n    let selenaLib5 = fract((selenaLib4 * vec2<f32>(0.1031, 0.103)));\n    let selenaLib6 = (selenaLib5 + dot(selenaLib5, (selenaLib5.yx + 33.33)));\n    let selenaLib7 = fract(((selenaLib6.x + selenaLib6.y) * selenaLib6.x));\n    let selenaLib8 = (q + vec2<f32>(0.0, 1.0));\n    let selenaLib9 = fract((selenaLib8 * vec2<f32>(0.1031, 0.103)));\n    let selenaLib10 = (selenaLib9 + dot(selenaLib9, (selenaLib9.yx + 33.33)));\n    let selenaLib11 = fract(((selenaLib10.x + selenaLib10.y) * selenaLib10.x));\n    let selenaLib12 = (q + vec2<f32>(1.0, 1.0));\n    let selenaLib13 = fract((selenaLib12 * vec2<f32>(0.1031, 0.103)));\n    let selenaLib14 = (selenaLib13 + dot(selenaLib13, (selenaLib13.yx + 33.33)));\n    let selenaLib15 = fract(((selenaLib14.x + selenaLib14.y) * selenaLib14.x));\n    density = fma(weight, mix(0.5, mix(mix(selenaLib3, selenaLib7, blend.x), mix(selenaLib11, selenaLib15, blend.x), blend.y), filtered), density);\n    total = (total + weight);\n    p = ((p * 2.03) + vec2<f32>(17.1, 9.2));\n    footprint = (footprint * 2.03);\n    weight = (weight * 0.5);\n  }\n  let threshold = (1.0 - settings.x);\n  let shape = (smoothstep((threshold - 0.12), (threshold + 0.18), (density / max(total, 0.1))) * smoothstep(0.0, 0.025, settings.x));\n  let tau = (shape * 3.5);\n  let beer = exp((-tau));\n  let powder = (1.0 - exp(((-tau) * 2.0)));\n  let silver = (((pow(max(dot(ray, sun), 0.0), 32.0) * exp(((-tau) * 0.7))) * (1.0 - beer)) * 2.2);\n  let lighting = ((ambient * fma(0.4, beer, 0.45)) + ((sunLight * fma(0.35, powder, silver)) * smoothstep(-0.04, 0.03, sun.y)));\n  let color = mix(lighting, horizon, (1.0 - exp(((-t) * 0.000015384615384615384))));\n  let alpha = (((1.0 - beer) * settings.w) * smoothstep(-0.005, 0.025, ray.y));\n  return vec4<f32>((color * alpha), alpha);\n}\n";
// END SELENA CLOUDS
const SCENE_CLOUD_SHADOW_WGSL = [
 "fn gosxCloudShadowHash(p:vec2f)-\u003ef32 { return fract(sin(dot(p,vec2f(127.1,311.7)))*43758.5453); }",
 "fn gosxCloudShadowNoise(p:vec2f)-\u003ef32 { let i=floor(p); let f=fract(p); let u=f*f*(3.0-2.0*f); let a=gosxCloudShadowHash(i); let b=gosxCloudShadowHash(i+vec2f(1.0,0.0)); let c=gosxCloudShadowHash(i+vec2f(0.0,1.0)); let d=gosxCloudShadowHash(i+vec2f(1.0,1.0)); return mix(mix(a,b,u.x),mix(c,d,u.x),u.y); }",
 "fn gosxCloudShadowTransmittance(worldXZ:vec2f,coverage:f32,shadowStrength:f32,uvScale:vec2f,uvOffset:vec2f)-\u003ef32 { let uv=worldXZ*uvScale+uvOffset; let threshold=1.0-clamp(coverage,0.0,1.0); let cloudMask=smoothstep(threshold-0.12,threshold+0.12,gosxCloudShadowNoise(uv)); return clamp(1.0-cloudMask*clamp(shadowStrength,0.0,1.0),0.0,1.0); }",
].join("\n");

const SCENE_CLOUD_WGSL = SCENE_CLOUD_LIBRARY_WGSL + "\n" + SCENE_CLOUD_SHADOW_WGSL + "\n" + [
 "fn gosxVolumeNoise(p:vec2f)->f32 { let i=floor(p); let f=fract(p); let u=f*f*(3.0-2.0*f); let a=fract(sin(dot(i,vec2f(127.1,311.7)))*43758.5453); let b=fract(sin(dot(i+vec2f(1.0,0.0),vec2f(127.1,311.7)))*43758.5453); let c=fract(sin(dot(i+vec2f(0.0,1.0),vec2f(127.1,311.7)))*43758.5453); let d=fract(sin(dot(i+vec2f(1.0,1.0),vec2f(127.1,311.7)))*43758.5453); return mix(mix(a,b,u.x),mix(c,d,u.x),u.y); } fn gosxVolumetricCloud(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f)->vec4f { if(ray.y<=0.025||settings.x<=0.0){return vec4f(0.0);} let start=max(0.0,(settings.y-eye.y)/max(ray.y,0.025)); let span=min(12000.0,6000.0/max(ray.y,0.15)); let steps=select(6,select(10,14,drift.w>=4.0),drift.w>=2.0); var tau=0.0; var light=vec3f(0.0); for(var i=0;i<14;i++){if(i>=steps){break;} let f=(f32(i)+fract(sin(dot(eye.xz+ray.xz*start,vec2f(12.9898,78.233)))*43758.5453))/f32(steps); let pos=eye+ray*(start+span*f); let p=(pos.xz-drift.xy*drift.z)/max(settings.z,1.0); let n=gosxVolumeNoise(p)*0.57+gosxVolumeNoise(p*2.03+17.1)*0.29+gosxVolumeNoise(p*4.11+9.2)*0.14; let shape=smoothstep(1.0-settings.x-0.18,1.0-settings.x+0.13,n)*smoothstep(0.0,0.12,f)*(1.0-smoothstep(0.75,1.0,f)); var shadow=0.0; for(var k=1;k<=3;k++){let sp=p+sun.xz*(f32(k)*0.045); shadow+=smoothstep(1.0-settings.x-0.16,1.0-settings.x+0.12,gosxVolumeNoise(sp));} let mu=dot(ray,-sun); let phase=0.78*(1.0-0.78*0.78)/(12.56637*pow(max(1.0+0.78*0.78-2.0*0.78*mu,0.02),1.5))+0.22*(1.0-0.28*0.28)/(12.56637*pow(max(1.0+0.28*0.28+2.0*0.28*mu,0.02),1.5)); let stepTau=shape*span/f32(steps)*0.00035; let trans=exp(-tau); let powder=1.0-exp(-2.0*stepTau); let altitude=smoothstep(0.0,1.0,f); let tint=mix(vec3f(0.48,0.61,0.78),vec3f(1.0,0.83,0.65),altitude); let sunY=max(sun.y,0.05); let cloudShadow=gosxCloudShadowTransmittance(pos.xz,settings.x,settings.x*settings.w*smoothstep(-0.04,0.08,sun.y),vec2f(1.0/max(settings.z,1.0)),(sun.xz*settings.y/sunY-drift.xy*drift.z)/max(settings.z,1.0)); light+=trans*shape*(ambient*tint+sunLight*tint*cloudShadow*exp(-shadow*0.7)*(phase+powder)); tau+=stepTau;} let alpha=1.0-exp(-tau); return vec4f(light*alpha/max(tau,0.001),alpha); }",
 "fn gosxClouds(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f)->vec4f {",
 " let horizon=gosxPhysicalSky(normalize(vec3f(ray.x,0.025,ray.z)),cloud.p[7],cloud.p[8],vec4f(cloud.p[9].xyz,2.0),cloud.p[10].x,cloud.p[10].yzw)*cloud.p[3].w;",
 " return gosxCloudSurface(ray,eye,settings,drift,ambient,sunLight,sun,horizon); }"
].join("\n");
const SCENE_CLOUD_SHADER_WGSL = [
 "struct Cloud { p: array<vec4f,16> }; @group(0) @binding(0) var<uniform> cloud: Cloud;",
 "struct Out { @builtin(position) position: vec4f, @location(0) ndc: vec2f };",
 "@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> Out {",
 " let p=vec2f(f32((i<<1u)&2u),f32(i&2u))*2.0-1.0; var o: Out; o.position=vec4f(p,1,1);o.ndc=p;return o; }",
 WGSL_ENCODE_SRGB, "//SKY", "//CLOUD",
 "@fragment fn fragmentMain(in: Out) -> @location(0) vec4f {",
 " let ray=normalize(cloud.p[2].xyz+cloud.p[0].xyz*in.ndc.x*cloud.p[0].w+cloud.p[1].xyz*in.ndc.y*cloud.p[1].w);",
 " var c=gosxClouds(ray,cloud.p[13].xyz,cloud.p[11],cloud.p[12],cloud.p[14].xyz,cloud.p[15].xyz,cloud.p[9].xyz); let v=gosxVolumetricCloud(ray,cloud.p[13].xyz,cloud.p[11],cloud.p[12],cloud.p[14].xyz,cloud.p[15].xyz,cloud.p[9].xyz); c=vec4f(v.rgb+c.rgb*(1.0-v.a),v.a+c.a*(1.0-v.a));",
 " let historyWeight=clamp(cloud.p[6].w,0.0,1.0); if(historyWeight>0.0){ let jitterNdc=in.ndc+cloud.p[6].yz*fwidth(in.ndc); let jitterRay=normalize(cloud.p[2].xyz+cloud.p[0].xyz*jitterNdc.x*cloud.p[0].w+cloud.p[1].xyz*jitterNdc.y*cloud.p[1].w); let jitterCloud=gosxClouds(jitterRay,cloud.p[13].xyz,cloud.p[11],cloud.p[12],cloud.p[14].xyz,cloud.p[15].xyz,cloud.p[9].xyz); let jitterVolume=gosxVolumetricCloud(jitterRay,cloud.p[13].xyz,cloud.p[11],cloud.p[12],cloud.p[14].xyz,cloud.p[15].xyz,cloud.p[9].xyz); let jittered=vec4f(jitterVolume.rgb+jitterCloud.rgb*(1.0-jitterVolume.a),jitterVolume.a+jitterCloud.a*(1.0-jitterVolume.a)); c=mix(c,jittered,historyWeight); }",
 " if(cloud.p[6].x==0.0) {c=vec4f(gosxEncodeSRGB(c.rgb/max(c.a,1e-5))*c.a,c.a);} return c; }",
].join("\n");
interface SceneCloudSubsampleSchedule {
  frameIndex: number;
  divisor: number;
  tileWidth: number;
  tileHeight: number;
  phase: number;
  offsetX: number;
  offsetY: number;
  jitterX: number;
  jitterY: number;
  rayBudgetRatio: number;
}
type SceneCloudTemporalResetReason = "" | "init" | "teleport" | "rotation" | "time-jump" | "config" | "manual";
interface SceneCloudTemporalOptions {
  subsampleDivisor?: number;
  teleportThreshold?: number;
  rotationThresholdDeg?: number;
  maxTimeDelta?: number;
  maxHistoryWeight?: number;
  maxHistoryFrames?: number;
}
interface SceneCloudTemporalState {
  frameIndex: number;
  historyFrames: number;
  valid: boolean;
  resetReason: SceneCloudTemporalResetReason;
  blendFactor: number;
  historyWeight: number;
  subsampleDivisor: number;
  teleportThreshold: number;
  rotationThresholdCos: number;
  maxTimeDelta: number;
  maxHistoryWeight: number;
  maxHistoryFrames: number;
  lastCamera: { x: number; y: number; z: number } | null;
  lastForward: { x: number; y: number; z: number } | null;
  lastView: Float32Array | null;
  lastViewProj: Float32Array | null;
  lastTimeSeconds: number;
  lastCoverage: number;
  lastAltitude: number;
  lastScale: number;
  reprojectionOffsetUV: [number, number];
  schedule: SceneCloudSubsampleSchedule;
}
interface SceneCloudVolumetricShadowInput { enabled: boolean; coverage: number; shadowStrength: number; uvScale: [number, number]; uvOffset: [number, number]; }
interface SceneCloudShadowMetadata {
  enabled: boolean;
  coverage: number;
  opacity: number;
  altitude: number;
  scale: number;
  sunDirection: [number, number, number];
  sunElevation: number;
  driftOffsetXZ: [number, number];
  uvScale: [number, number];
  uvOffset: [number, number];
  shadowStrength: number;
  fogAttenuation: number;
  projMatrix: Float32Array;
}

const SCENE_CLOUD_TEMPORAL_WGSL = [
  "struct CloudTemporalParams { prevViewProj: mat4x4f, invViewProj: mat4x4f, cameraPos: vec4f, jitterBlend: vec4f, windParams: vec4f, };",
  "@group(0) @binding(0) var<uniform> params: CloudTemporalParams;",
  "@group(0) @binding(1) var currentTex: texture_2d<f32>;",
  "@group(0) @binding(2) var historyTex: texture_2d<f32>;",
  "@group(0) @binding(3) var linearSamp: sampler;",
  "@group(0) @binding(4) var outputTex: texture_storage_2d<rgba16float, write>;",
  "fn cloudClampVec4(v: vec4f) -> vec4f { return clamp(select(vec4f(0.0), v, v == v), vec4f(0.0), vec4f(64.0)); }",
  "@compute @workgroup_size(8, 8, 1) fn cloudTemporalMain(@builtin(global_invocation_id) gid: vec3u) {",
  "let dm = textureDimensions(outputTex); if (gid.x >= dm.x || gid.y >= dm.y) { return; }",
  "let coord = vec2i(gid.xy); let maxC = max(vec2i(dm) - vec2i(1), vec2i(0));",
  "let curr = cloudClampVec4(textureLoad(currentTex, coord, 0));",
  "let blend = clamp(params.jitterBlend.z, 0.0, 1.0);",
  "if (params.windParams.z > 0.5 || blend >= 0.999) { textureStore(outputTex, coord, curr); return; }",
  "let uv = (vec2f(gid.xy) + 0.5) / vec2f(dm);",
  "let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);",
  "let farClip = params.invViewProj * vec4f(ndc, 1.0, 1.0);",
  "let fw = select(max(abs(farClip.w), 1e-5), -max(abs(farClip.w), 1e-5), farClip.w < 0.0);",
  "let dir = farClip.xyz / fw - params.cameraPos.xyz;",
  "let prevClip = params.prevViewProj * vec4f(params.cameraPos.xyz + dir, 1.0);",
  "var outColor = curr;",
  "if (prevClip.w > 0.001) {",
  "  let pndc = prevClip.xyz / prevClip.w;",
  "  let puv = vec2f(pndc.x * 0.5 + 0.5, 0.5 - pndc.y * 0.5) - params.windParams.xy;",
  "  if (all(puv >= vec2f(0.0)) && all(puv <= vec2f(1.0))) {",
  "    let histRaw = cloudClampVec4(textureSampleLevel(historyTex, linearSamp, puv, 0.0));",
  "    let cN = cloudClampVec4(textureLoad(currentTex, clamp(coord + vec2i(0, -1), vec2i(0), maxC), 0));",
  "    let cS = cloudClampVec4(textureLoad(currentTex, clamp(coord + vec2i(0, 1), vec2i(0), maxC), 0));",
  "    let cW = cloudClampVec4(textureLoad(currentTex, clamp(coord + vec2i(-1, 0), vec2i(0), maxC), 0));",
  "    let cE = cloudClampVec4(textureLoad(currentTex, clamp(coord + vec2i(1, 0), vec2i(0), maxC), 0));",
  "    let lo = min(curr, min(min(cN, cS), min(cW, cE)));",
  "    let hi = max(curr, max(max(cN, cS), max(cW, cE)));",
  "    let histClamped = clamp(histRaw, lo, hi);",
  "    outColor = mix(histClamped, curr, blend);",
  "  }",
  "}",
  "textureStore(outputTex, coord, outColor); }",
].join("\n");

function sceneCloudClamp(v: unknown, lo: number, hi: number, def: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}
function sceneCloudHalton(index: number, base: number): number {
  let f = 1;
  let r = 0;
  let i = Math.max(1, Math.floor(index) + 1);
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}
function sceneCloudBayerJitter(frameIndex: number): [number, number] {
  const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  const i = Math.max(0, Math.floor(Number.isFinite(frameIndex) ? frameIndex : 0)) % 16;
  return [(bayer[i]! + 0.5) / 16 - 0.5, (bayer[(i * 5) % 16]! + 0.5) / 16 - 0.5];
}
function sceneCloudSubsampleSchedule(frameIndex: number, opts?: { divisor?: number }): SceneCloudSubsampleSchedule {
  const rawDiv = opts?.divisor !== undefined ? Number(opts.divisor) : 4;
  const divisor = Number.isFinite(rawDiv) && rawDiv <= 1 ? 1 : Math.round(sceneCloudClamp(rawDiv, 2, 4, 4));
  const fi = Math.max(0, Math.floor(Number.isFinite(frameIndex) ? frameIndex : 0));
  const phase = fi % divisor;
  let tileWidth = 1, tileHeight = 1, offsetX = 0, offsetY = 0;
  if (divisor === 2) {
    tileWidth = 2; tileHeight = 1;
    offsetX = phase; offsetY = 0;
  } else if (divisor === 3) {
    tileWidth = 3; tileHeight = 1;
    const pat3: [number, number][] = [[0, 0], [2, 0], [1, 0]];
    const p = pat3[phase]!;
    offsetX = p[0]; offsetY = p[1];
  } else if (divisor === 4) {
    tileWidth = 2; tileHeight = 2;
    const pat4: [number, number][] = [[0, 0], [1, 1], [1, 0], [0, 1]];
    const p = pat4[phase]!;
    offsetX = p[0]; offsetY = p[1];
  }
  const [jitterX, jitterY] = sceneCloudBayerJitter(fi);
  return { frameIndex: fi, divisor, tileWidth, tileHeight, phase, offsetX, offsetY, jitterX, jitterY, rayBudgetRatio: 1 / divisor };
}
function sceneCloudNormalizeVec3(raw: any, def: [number, number, number]): [number, number, number] {
  const arr = raw && (Array.isArray(raw) || ArrayBuffer.isView(raw)) ? (raw as ArrayLike<number>) : null;
  const rx = raw ? (arr ? Number(arr[0]) : Number(raw.x)) : NaN;
  const ry = raw ? (arr ? Number(arr[1]) : Number(raw.y)) : NaN;
  const rz = raw ? (arr ? Number(arr[2]) : Number(raw.z)) : NaN;
  let x = Number.isFinite(rx) ? rx : def[0];
  let y = Number.isFinite(ry) ? ry : def[1];
  let z = Number.isFinite(rz) ? rz : def[2];
  let lenSq = x * x + y * y + z * z;
  if (!Number.isFinite(lenSq) || lenSq <= 1e-12) {
    x = def[0]; y = def[1]; z = def[2]; lenSq = x * x + y * y + z * z;
  }
  const invLen = 1 / Math.sqrt(Math.max(lenSq, 1e-12));
  return [x * invLen, y * invLen, z * invLen];
}
function sceneCloudCopyMat4(m: any): Float32Array | null {
  if (!m || m.length < 16) return null;
  const out = new Float32Array(16);
  for (let i = 0; i < 16; i++) {
    const v = Number(m[i]);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}
function sceneCloudExtractForward(opts: any): { x: number; y: number; z: number } | null {
  if (opts?.camera?.forward) {
    const f = sceneCloudNormalizeVec3(opts.camera.forward, [0, 0, -1]);
    return { x: f[0], y: f[1], z: f[2] };
  }
  const v = opts?.view;
  if (v && v.length >= 11) {
    const fx = -Number(v[2]), fy = -Number(v[6]), fz = -Number(v[10]);
    if (Number.isFinite(fx) && Number.isFinite(fy) && Number.isFinite(fz)) {
      const f = sceneCloudNormalizeVec3([fx, fy, fz], [0, 0, -1]);
      return { x: f[0], y: f[1], z: f[2] };
    }
  }
  return null;
}
function sceneCloudTemporalReset(state: SceneCloudTemporalState, reason: SceneCloudTemporalResetReason = "manual"): SceneCloudTemporalState {
  state.historyFrames = 0;
  state.valid = false;
  state.resetReason = reason;
  state.blendFactor = 1.0;
  state.historyWeight = 0.0;
  state.reprojectionOffsetUV = [0, 0];
  state.lastCamera = null;
  state.lastForward = null;
  state.lastView = null;
  state.lastViewProj = null;
  return state;
}
function createSceneCloudTemporalState(opts?: SceneCloudTemporalOptions): SceneCloudTemporalState {
  const rawDiv = opts?.subsampleDivisor !== undefined ? Number(opts.subsampleDivisor) : 4;
  const subsampleDivisor = Number.isFinite(rawDiv) && rawDiv <= 1 ? 1 : Math.round(sceneCloudClamp(rawDiv, 2, 4, 4));
  const rotDeg = sceneCloudClamp(opts?.rotationThresholdDeg, 1, 180, 35);
  const maxHistoryFrames = Math.round(sceneCloudClamp(opts?.maxHistoryFrames, 2, 64, subsampleDivisor * 4));
  return {
    frameIndex: 0,
    historyFrames: 0,
    valid: false,
    resetReason: "init",
    blendFactor: 1.0,
    historyWeight: 0.0,
    subsampleDivisor,
    teleportThreshold: sceneCloudClamp(opts?.teleportThreshold, 0.5, 10000, 25),
    rotationThresholdCos: Math.cos((rotDeg * Math.PI) / 180),
    maxTimeDelta: sceneCloudClamp(opts?.maxTimeDelta, 0.1, 60, 2.0),
    maxHistoryWeight: sceneCloudClamp(opts?.maxHistoryWeight, 0.0, 0.96, 0.9),
    maxHistoryFrames,
    lastCamera: null,
    lastForward: null,
    lastView: null,
    lastViewProj: null,
    lastTimeSeconds: 0,
    lastCoverage: 0,
    lastAltitude: 1500,
    lastScale: 3000,
    reprojectionOffsetUV: [0, 0],
    schedule: sceneCloudSubsampleSchedule(0, { divisor: subsampleDivisor }),
  };
}
function sceneCloudTemporalResetReason(
  state: SceneCloudTemporalState,
  opts: any,
  curCam: { x: number; y: number; z: number },
  camFinite: boolean,
  curFwd: { x: number; y: number; z: number } | null,
  dt: number,
  cfg: { coverage: number; altitude: number; scale: number }
): SceneCloudTemporalResetReason {
  if (opts?.resetHistory) return "manual";
  if (!state.valid || !state.lastCamera) return "init";
  if (!camFinite) return "teleport";
  const dx = curCam.x - state.lastCamera.x, dy = curCam.y - state.lastCamera.y, dz = curCam.z - state.lastCamera.z;
  if (Math.hypot(dx, dy, dz) > state.teleportThreshold) return "teleport";
  if (curFwd && state.lastForward) {
    const dot = curFwd.x * state.lastForward.x + curFwd.y * state.lastForward.y + curFwd.z * state.lastForward.z;
    if (dot < state.rotationThresholdCos) return "rotation";
  }
  if (Math.abs(dt) > state.maxTimeDelta) return "time-jump";
  if (Math.abs(cfg.coverage - state.lastCoverage) > 0.15 || Math.abs(cfg.altitude - state.lastAltitude) > 250 || Math.abs(cfg.scale - state.lastScale) > 500) {
    return "config";
  }
  return "";
}
function sceneCloudTemporalUpdate(state: SceneCloudTemporalState, opts: any): SceneCloudTemporalState {
  const cam = opts?.camera || {};
  const cx = Number(cam.x), cy = Number(cam.y), cz = Number(cam.z);
  const camFinite = Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz);
  const curCam = { x: camFinite ? cx : 0, y: camFinite ? cy : 0, z: camFinite ? cz : 0 };
  const curFwd = sceneCloudExtractForward(opts);
  const curTime = sceneCloudClamp(opts?.timeSeconds, -1e9, 1e9, state.lastTimeSeconds);
  const sky = opts?.environment?.sky;
  const rawCfg = sky ? sceneSkyClouds(sky.clouds) : null;
  const coverage = rawCfg ? sceneCloudClamp(rawCfg.coverage, 0, 1, 0) : 0;
  const altitude = rawCfg ? sceneCloudClamp(rawCfg.altitude, 100, 12000, 1500) : 1500;
  const scale = rawCfg ? sceneCloudClamp(rawCfg.scale, 100, 20000, 3000) : 3000;
  const speed = rawCfg ? sceneCloudClamp(rawCfg.speed, 0, 100, 0) : 0;
  const direction = rawCfg ? sceneCloudClamp(rawCfg.direction, 0, 360, 0) : 0;
  const dt = curTime - state.lastTimeSeconds;
  const resetReason = sceneCloudTemporalResetReason(state, opts, curCam, camFinite, curFwd, dt, { coverage, altitude, scale });
  state.resetReason = resetReason;
  if (resetReason) {
    state.historyFrames = 0;
    state.blendFactor = 1.0;
    state.historyWeight = 0.0;
    state.reprojectionOffsetUV = [0, 0];
    state.valid = true;
  } else {
    state.historyFrames = Math.min(state.historyFrames + 1, state.maxHistoryFrames);
    const accumWeight = Math.min(state.maxHistoryWeight, 1 - 1 / (state.historyFrames + 1));
    state.historyWeight = accumWeight;
    state.blendFactor = 1 - accumWeight;
    const rad = (direction * Math.PI) / 180;
    const invScale = 1 / Math.max(scale, 1);
    state.reprojectionOffsetUV = [Math.sin(rad) * speed * dt * invScale, Math.cos(rad) * speed * dt * invScale];
  }
  state.schedule = sceneCloudSubsampleSchedule(state.frameIndex, { divisor: state.subsampleDivisor });
  state.frameIndex = (state.frameIndex + 1) & 0x7fffffff;
  state.lastCamera = curCam;
  state.lastForward = curFwd;
  state.lastView = sceneCloudCopyMat4(opts?.view);
  state.lastViewProj = sceneCloudCopyMat4(opts?.viewProj);
  state.lastTimeSeconds = curTime;
  state.lastCoverage = coverage;
  state.lastAltitude = altitude;
  state.lastScale = scale;
  return state;
}
function gosxCloudShadowHash(x: number, y: number): number {
  const value = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return value - Math.floor(value);
}
function gosxCloudShadowNoise(x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = gosxCloudShadowHash(ix, iy), b = gosxCloudShadowHash(ix + 1, iy);
  const c = gosxCloudShadowHash(ix, iy + 1), d = gosxCloudShadowHash(ix + 1, iy + 1);
  const top = a + (b - a) * ux, bottom = c + (d - c) * ux;
  return top + (bottom - top) * uy;
}
function gosxCloudShadowTransmittance(worldXZ: any, metadata?: any): number {
  if (worldXZ && worldXZ.uvScale && metadata) { const swap = worldXZ; worldXZ = metadata; metadata = swap; }
  if (!metadata || !metadata.enabled || metadata.shadowStrength <= 0 || metadata.coverage <= 0) return 1;
  const x = Array.isArray(worldXZ) ? Number(worldXZ[0]) : Number(worldXZ?.x);
  const z = Array.isArray(worldXZ) ? Number(worldXZ[1]) : Number(worldXZ?.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return 1;
  const u = x * metadata.uvScale[0] + metadata.uvOffset[0];
  const v = z * metadata.uvScale[1] + metadata.uvOffset[1];
  const density = gosxCloudShadowNoise(u, v);
  const threshold = 1 - sceneCloudClamp(metadata.coverage, 0, 1, 0);
  const t = sceneCloudClamp((density - (threshold - 0.12)) / 0.24, 0, 1, 0);
  const cloudMask = t * t * (3 - 2 * t);
  return sceneCloudClamp(1 - cloudMask * sceneCloudClamp(metadata.shadowStrength, 0, 1, 0), 0, 1, 1);
}
function sceneCloudVolumetricShadowInput(metadata: SceneCloudShadowMetadata | null | undefined): SceneCloudVolumetricShadowInput | null {
  if (!metadata || !metadata.enabled || metadata.shadowStrength <= 0) return null;
  return {
    enabled: true,
    coverage: sceneCloudClamp(metadata.coverage, 0, 1, 0),
    shadowStrength: sceneCloudClamp(metadata.shadowStrength, 0, 1, 0),
    uvScale: [metadata.uvScale[0], metadata.uvScale[1]],
    uvOffset: [metadata.uvOffset[0], metadata.uvOffset[1]],
  };
}
function sceneCloudVolumetricTransmittance(position: readonly [number, number, number], metadata: SceneCloudShadowMetadata | null | undefined): number {
  return metadata ? gosxCloudShadowTransmittance([position[0], position[2]], metadata) : 1;
}
function sceneCloudShadowMetadata(opts: any, state?: SceneCloudTemporalState | null): SceneCloudShadowMetadata {
  const sky = opts?.environment?.sky;
  const rawCfg = sky ? sceneSkyClouds(sky.clouds) : null;
  const quality = typeof sceneAtmosphereQuality === "function" ? sceneAtmosphereQuality(opts?.meta) : { clouds: true };
  const enabled = Boolean(rawCfg && sky.mode === "physical" && rawCfg.coverage > 0 && quality.clouds);
  const coverage = rawCfg ? sceneCloudClamp(rawCfg.coverage, 0, 1, 0) : 0;
  const opacity = rawCfg ? sceneCloudClamp(rawCfg.opacity, 0, 1, 0) : 0;
  const altitude = rawCfg ? sceneCloudClamp(rawCfg.altitude, 100, 12000, 1500) : 1500;
  const scale = rawCfg ? sceneCloudClamp(rawCfg.scale, 100, 20000, 3000) : 3000;
  const speed = rawCfg ? sceneCloudClamp(rawCfg.speed, 0, 100, 0) : 0;
  const direction = rawCfg ? sceneCloudClamp(rawCfg.direction, 0, 360, 0) : 0;
  const timeSeconds = sceneCloudClamp(opts?.timeSeconds !== undefined ? opts.timeSeconds : state?.lastTimeSeconds, -1e9, 1e9, 0);
  const sunDir = sceneCloudNormalizeVec3(sky?.sunDirection, [0.42, 0.56, -0.71]);
  const sunElev = sceneCloudClamp(sunDir[1], -1, 1, 0.56);
  const rad = (direction * Math.PI) / 180;
  const driftX = Math.sin(rad) * speed * timeSeconds;
  const driftZ = Math.cos(rad) * speed * timeSeconds;
  const invScale = 1 / Math.max(scale, 1);
  const invSy = 1 / Math.max(sunDir[1], 0.05);
  const uvOffset: [number, number] = [
    (sunDir[0] * altitude * invSy - driftX) * invScale,
    (sunDir[2] * altitude * invSy - driftZ) * invScale,
  ];
  const sunT = sceneCloudClamp((sunElev - (-0.04)) / 0.12, 0, 1, 0);
  const sunFade = sunT * sunT * (3 - 2 * sunT);
  const shadowStrength = enabled ? sceneCloudClamp(coverage * opacity * sunFade, 0, 1, 0) : 0;
  const fogAttenuation = sceneCloudClamp(1 - shadowStrength * 0.65, 0, 1, 1);
  const projMatrix = new Float32Array([
    invScale, 0, 0, 0,
    -sunDir[0] * invSy * invScale, -sunDir[2] * invSy * invScale, 0, 0,
    0, invScale, 0, 0,
    uvOffset[0], uvOffset[1], 0, 1,
  ]);
  return {
    enabled,
    coverage,
    opacity,
    altitude,
    scale,
    sunDirection: sunDir,
    sunElevation: sunElev,
    driftOffsetXZ: [driftX, driftZ],
    uvScale: [invScale, invScale],
    uvOffset,
    shadowStrength,
    fogAttenuation,
    projMatrix,
  };
}

function createSceneCloudWebGPU(device: any, temporalOpts?: SceneCloudTemporalOptions) {
 const data=new Float32Array(64),buffer=device.createBuffer({label:"gosx-clouds",size:256,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
 const layout=device.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.FRAGMENT,buffer:{type:"uniform"}}]});
 const pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]});
 const module=device.createShaderModule({label:"gosx-clouds",code:SCENE_CLOUD_SHADER_WGSL.replace("//SKY",sceneSkyPhysicalSource("wgsl")).replace("//CLOUD",SCENE_CLOUD_WGSL)});
 const group=device.createBindGroup({layout,entries:[{binding:0,resource:{buffer}}]}),pipelines=new Map();
 const temporal=createSceneCloudTemporalState(temporalOpts);
 let shadowMeta: SceneCloudShadowMetadata | null = null;
 return {draw:function(pass: any,opts: any){
   sceneCloudTemporalUpdate(temporal,opts);
   shadowMeta=sceneCloudShadowMetadata(opts,temporal);
   sceneCloudUniformData(opts,data);
   const jitter=sceneCloudBayerJitter(temporal.frameIndex);
   data[25]=jitter[0];data[26]=jitter[1];data[27]=temporal.historyWeight;
   device.queue.writeBuffer(buffer,0,data);
   const key=opts.format+":"+opts.samples;let pipeline=pipelines.get(key);
   if(!pipeline){const blend={srcFactor:"one",dstFactor:"one-minus-src-alpha",operation:"add"};
     pipeline=wgpuCreateValidatedPipeline(device, "render", {label:"gosx-clouds",layout:pipelineLayout,vertex:{module,entryPoint:"vertexMain"},
       fragment:{module,entryPoint:"fragmentMain",targets:[{format:opts.format,blend:{color:blend,alpha:blend}}]},
       multisample:{count:opts.samples},depthStencil:{format:"depth24plus",depthWriteEnabled:false,depthCompare:"always"}});pipelines.set(key,pipeline);}
   pass.setPipeline(wgpuRequirePipeline(pipeline));pass.setBindGroup(0,group);pass.draw(3);
 },temporalState:function(){return temporal;},shadowMetadata:function(){return shadowMeta;},
 shadowTransmittance:function(worldXZ: [number, number] | { x: number; z: number }){return gosxCloudShadowTransmittance(worldXZ,shadowMeta);},
 resetHistory:function(reason?: SceneCloudTemporalResetReason){return sceneCloudTemporalReset(temporal,reason);},
 dispose:function(){buffer.destroy();pipelines.clear();shadowMeta=null;}};
}
function sceneWebGPUCloudsEnabled(environment: any,meta: any) {
 const sky=environment && environment.sky,config=sky && sceneSkyClouds(sky.clouds);
 return Boolean(config && sky.mode==="physical" && config.coverage>0 && sceneAtmosphereQuality(meta).clouds);
}
function sceneCloudWebGPUDraw(resources: any,device: any,pass: any,opts: any) {
 if(!sceneWebGPUCloudsEnabled(opts.environment,opts.meta)){
   if(resources.clouds)resources.clouds.dispose();resources.clouds=null;
   resources.cloudShadowMetadata=null;resources.cloudTemporalState=null;return;
 }
 if(!resources.clouds)resources.clouds=createSceneCloudWebGPU(device);
 resources.clouds.draw(pass,opts);
 resources.cloudShadowMetadata=resources.clouds.shadowMetadata();
 resources.cloudTemporalState=resources.clouds.temporalState();
}

function sceneOceanCloudWGSL() {
  return "struct Cloud { p: array<vec4f,16> }; @group(0) @binding(3) var<uniform> cloud: Cloud;\n"+SCENE_CLOUD_WGSL;
}

const SCENE_ATMOSPHERE_WGSL_COMMON = [
 "fn atmosphereHash(p: vec2f) -> f32 { return fract(52.9829189*fract(dot(p,vec2f(0.06711056,0.00583715)))); }",
 "fn atmosphereWorld(uv: vec2f,depth: f32) -> vec3f {",
 " let p=mat4x4f(atmo.p[0],atmo.p[1],atmo.p[2],atmo.p[3])*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),depth,1.0); return p.xyz/p.w;",
 "}"
].join("\n");

const SCENE_ATMOSPHERE_WGSL_HAZE = [
 "let depth=atmosphereDepth(uv);",
 " if(depth<0.999999) {",
 "  let world=atmosphereWorld(uv,depth);let delta=world-atmo.p[4].xyz;",
 "  let distance=length(delta);let ray=delta/max(distance,1e-4);",
 "  let h=clamp(atmo.p[5].y*delta.y,-40.0,40.0);",
 "  var integral=1.0-h*0.5;if(abs(h)>=0.001){integral=(1.0-exp(-h))/h;}",
 "  let optical=atmo.p[5].x*distance*exp(-atmo.p[5].y*max(atmo.p[4].y,0.0))*integral;",
 "  let transmittance=exp(-min(optical,40.0));",
 "  let horizon=gosxPhysicalSky(normalize(vec3f(ray.x,0.025,ray.z)),atmo.p[6],atmo.p[7],vec4f(atmo.p[8].xyz,2.0),atmo.p[9].x,atmo.p[15].xyz)*atmo.p[12].z*(1.0-0.85*atmo.p[10].w);",
 "  let mu=max(dot(ray,atmo.p[9].yzw),0.0);let forward=pow(mu,12.0)*atmo.p[5].z;",
 "  let scatter=mix(horizon,atmo.p[14].xyz*0.7,forward);",
 "  color=mix(scatter,color,transmittance);",
 "  color+=vec3f(atmosphereHash(position.xy)-0.5)*(1.0-transmittance)/1024.0;",
 " }"
].join("\n");

const SCENE_ATMOSPHERE_WGSL_RAYS = [
 "var shafts=vec3f(0.0);",
 " if(atmo.p[10].z>0.5 && atmo.p[11].x>0.0) {",
 "  let stepUV=(uv-atmo.p[10].xy)*atmo.p[11].z/max(atmo.p[11].w,1.0);",
 "  var sampleUV=uv-stepUV*(0.5+atmosphereHash(position.xy)*0.25);",
 "  var weight=1.0;var sum=0.0;var normalization=0.0;",
 "  for(var i=0;i<64;i++) {",
 "   if(f32(i)>=atmo.p[11].w){break;}",
 "   var mask=0.0;",
 "   if(all(sampleUV>vec2f(0.0)) && all(sampleUV<vec2f(1.0))) {",
 "    let visible=select(0.0,1.0,atmosphereDepth(sampleUV)>=0.999999);",
 "    let r=sampleUV-atmo.p[10].xy;mask=visible*exp(-dot(r,r)/0.012);",
 "   }",
 "   sum+=mask*weight;normalization+=weight;weight*=atmo.p[11].y;sampleUV-=stepUV;",
 "  }",
 "  let lowSun=1.0-smoothstep(0.15,0.8,atmo.p[8].y);",
 "  shafts=atmo.p[14].xyz*atmo.p[11].x*sum/max(normalization,1e-3)*(0.15+0.85*lowSun);",
 " }",
 " color+=shafts;"
].join("\n");

const SCENE_ATMOSPHERE_WGSL_GRAIN = [
 "let grain=(atmosphereHash(position.xy)-0.5)*atmo.p[12].y;",
 " color=max(color+grain*(0.4+0.6*sqrt(max(dot(color,vec3f(0.2126,0.7152,0.0722)),0.0))),vec3f(0.0));"
].join("\n");
function sceneAtmospherePostWGSL(effect: any,samples: number,rayOnly: any) {
 const needsDepth=rayOnly || effect.haze;
 const depth=needsDepth?`@group(0) @binding(3) var sceneDepth: ${samples>1?"texture_depth_multisampled_2d":"texture_depth_2d"};
fn atmosphereDepth(uv: vec2f) -> f32 {
 let size=textureDimensions(sceneDepth);let p=clamp(vec2i(uv*vec2f(size)),vec2i(0),vec2i(size)-1);var d=1.0;
 ${samples>1?`for(var i=0;i<${samples};i++){d=min(d,textureLoad(sceneDepth,p,i));}`:"d=textureLoad(sceneDepth,p,0);"}return d;
}`:"";
 return [
   "struct Atmosphere { p: array<vec4f,16> }; @group(0) @binding(2) var<uniform> atmo: Atmosphere;",
   "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSampler: sampler;",
   depth,!rayOnly && effect.rays?"@group(0) @binding(4) var shaftsTex: texture_2d<f32>;":"",
   SCENE_ATMOSPHERE_WGSL_COMMON,
   effect.haze?sceneSkyPhysicalSource("wgsl"):"",effect.agx?sceneAgXSource("wgsl")+"\n"+WGSL_ENCODE_SRGB:"",
   "@fragment fn fragmentMain(@location(0) uv: vec2f,@builtin(position) position: vec4f) -> @location(0) vec4f {",
   rayOnly?"var color=vec3f(0.0);":"var color=textureSampleLevel(inputTex,inputSampler,uv,0.0).rgb;",
   !rayOnly && effect.haze?SCENE_ATMOSPHERE_WGSL_HAZE:"",
   rayOnly?SCENE_ATMOSPHERE_WGSL_RAYS:effect.rays?"color+=textureSampleLevel(shaftsTex,inputSampler,uv,0.0).rgb;":"",
   effect.agx?"color=gosxEncodeSRGB(gosxAgX(color*atmo.p[12].x));":"",
   effect.grain?SCENE_ATMOSPHERE_WGSL_GRAIN:"",
   effect.agx || effect.grain?"color+=vec3f(atmosphereHash(position.xy)-0.5)/255.0;":"",
   "return vec4f(max(color,vec3f(0.0)),"+(rayOnly?"1.0":"textureSampleLevel(inputTex,inputSampler,uv,0.0).a")+");}",
 ].join("\n");
}
function createSceneAtmospherePostWebGPU(host: any) {
 const device=host.device,data=new Float32Array(64),layouts=new Map(),wgslCache: any={};let bgCache: any={},rays: any=null;
 function release(){if(rays)rays.texture.destroy();rays=null;bgCache={};}
 function layout(key: any,depth: any,samples: number,composite: any) {
   if(layouts.has(key))return layouts.get(key);
   const F=GPUShaderStage.FRAGMENT,entries: any[]=[{binding:0,visibility:F,texture:{sampleType:"float"}},{binding:1,visibility:F,sampler:{type:"filtering"}},{binding:2,visibility:F,buffer:{type:"uniform"}}];
   if(depth)entries.push({binding:3,visibility:F,texture:{sampleType:"depth",multisampled:samples>1}});
   if(composite)entries.push({binding:4,visibility:F,texture:{sampleType:"float"}});
   const result=device.createBindGroupLayout({entries});layouts.set(key,result);return result;
 }
 function pass(args: any,effect: any,target: any,rayOnly: any) {
   // A resolved depth view is single-sampled even when the frame rendered
   // MSAA; derive the depth sample count from the view actually bound.
   const depth=rayOnly || effect.haze,depthSamples=depth?(args.context.depthResolved?1:args.context.samples):1;
   const key="atmosphere:"+(rayOnly?"rays":sceneAtmospherePostKey(effect))+":"+depthSamples;
   const bgl=layout(key,depth,depthSamples,!rayOnly && effect.rays);
   const pipeline=host.getPipeline(key,wgslCache[key]||(wgslCache[key]=sceneAtmospherePostWGSL(effect,depthSamples,rayOnly)),bgl);
   const buffer=host.getParamBuffer(key,256);device.queue.writeBuffer(buffer,0,data);
   const entries: any[]=[{binding:0,resource:args.input},{binding:1,resource:host.sampler},{binding:2,resource:{buffer}}];
   if(depth)entries.push({binding:3,resource:args.context.depthView});
   if(!rayOnly && effect.rays)entries.push({binding:4,resource:rays.view});
   const g=typeof wgpuCachedBindGroup==="function"?wgpuCachedBindGroup(device,bgCache,key,bgl,entries):device.createBindGroup({layout:bgl,entries});
   host.fullscreenPass(args.encoder,pipeline,g,target);
 }
 return {begin:function(effects: any){if(!effects.some((e: any)=>e.rays))release();},
   apply:function(args: any){
     sceneAtmospherePostUniforms(args.effect,args.context,true,data);
     if(args.effect.rays){
       const scale=sceneAtmosphereQuality(args.context.meta).raySamples<=12?0.25:0.5;
       const w=Math.max(1,Math.round(args.width*scale)),h=Math.max(1,Math.round(args.height*scale));
       if(!rays || rays.width!==w || rays.height!==h){release();const texture=device.createTexture({label:"gosx-sun-shafts",size:[w,h,1],format:host.format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});rays={texture,view:texture.createView(),width:w,height:h};}
       pass(args,{rays:args.effect.rays},rays.view,true);
     }
     pass(args,args.effect,args.output,false);return args.output;
   },dispose:function(){release();layouts.clear();},
 };
}
const sceneAtmosphereIntegrationAPI = {
  sceneCloudShadowMetadata,
  sceneCloudVolumetricShadowInput,
  sceneCloudVolumetricTransmittance,
  gosxCloudShadowTransmittance,
};
if (typeof window !== "undefined") (window as unknown as Record<string, unknown>).__gosx_scene3d_webgpu_atmosphere_api = sceneAtmosphereIntegrationAPI;
if (typeof globalThis !== "undefined") (globalThis as unknown as Record<string, unknown>).__gosx_scene3d_webgpu_atmosphere_api = sceneAtmosphereIntegrationAPI;
