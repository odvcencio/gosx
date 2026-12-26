'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
type Vector3 = import('./runtime-test-harness.ts').Vector3;
type Floor = (x: number, z: number) => number;
interface Ocean {
  waveHeight?: number; waveLength?: number; choppiness?: number; windDirection?: number; speed?: number; surf?: number; level?: number;
  swellWaves?: unknown; bathymetry?: object | Floor;
}
interface WaterPoint extends Vector3 { normal: Vector3; velocity: Vector3 }
interface OceanQuery { data: Float32Array; swell?: unknown; chop?: number; floor?: Floor }
interface OceanQueryAPI {
  create(ocean: Ocean, quality: string, floor?: Floor | object, normalized?: boolean): OceanQuery;
  evaluate(query: OceanQuery, x: number, z: number, time: number): WaterPoint;
  sample(query: OceanQuery, x: number, z: number, time: number): WaterPoint & { parameterX: number; parameterZ: number };
  probe(key: object, ocean: Ocean, time: number, frame: number, quality: string): WaterPoint;
  bathymetry(image: { width: number; height: number; data: Uint8Array }, mapping: object): Floor;
}
interface ParityCase { ocean: Ocean; quality: string; floor: number; x: number; z: number; time: number; position: Vector3; normal: Vector3; velocity: Vector3 }
const root = path.join(__dirname, '../..'), context: { window: import('node:vm').Context; performance: { timeOrigin: number; now: () => number } } = { window: {}, performance: { timeOrigin: 0, now: () => 123 } };
for (const name of ['ocean-waves', 'ocean-query']) vm.runInNewContext(stripTypeScriptTypes(fs.readFileSync(path.join(root, 'client/runtime/scene3d', name + '.ts'), 'utf8'), { mode: 'strip' }), context);
const api: OceanQueryAPI = context.window.__gosx_scene3d_ocean_query;
const near = (a: number, b: number, eps = 1e-4) => assert.ok(Math.abs(a-b) <= eps, `${a} != ${b}`);
// Independent GLSL/WGSL vertex arithmetic, including the texture shoal and surge.
function reference(o: Ocean, quality: string, floor: Floor, x: number, z: number, time: number) {
  const weights = [1,.62,.42,.28,.19,.13], ratios = [1,.73,.53,.39,.28,.21], angles = [0,.38,-.46,.83,-.95,1.4];
  const f = Math.fround, count = quality === 'low' ? 4 : 6, sum = weights.slice(0,count).reduce((s,a)=>s+a*a,0);
  const smooth = (a: number,b: number,v: number) => { const t = Math.max(0,Math.min(1,(v-a)/(b-a))); return t*t*(3-2*t); };
  const p=[x,f(o.level || 0),z], dx=[1,0,0], dz=[0,0,1], depth=p[1]-floor(x,z), t=f(time);
  for(let i=0;i<count;i++) {
    const angle=(o.windDirection||0)*Math.PI/180+angles[i], k0=2*Math.PI/((o.waveLength||18)*ratios[i]);
    const wx=f(Math.sin(angle)), wz=f(Math.cos(angle)), k=f(k0), omega=f(Math.sqrt(9.81*k0)*f(o.speed||1));
    const shoal=smooth(0,1.2,depth*k), a=f(weights[i]*(o.waveHeight||.8)/Math.sqrt(8*sum))*shoal, qa=f((o.choppiness||.6)/(k0*count))*shoal;
    const theta=k*(wx*x+wz*z)-omega*t+f(((i*.6180339887)%1)*2*Math.PI), s=Math.sin(theta), c=Math.cos(theta);
    const dp=[qa*wx*c,a*s,qa*wz*c], ddx=[-k*qa*wx*wx*s,k*a*wx*c,-k*qa*wx*wz*s], ddz=[-k*qa*wx*wz*s,k*a*wz*c,-k*qa*wz*wz*s];
    for(let j=0;j<3;j++) { p[j]+=dp[j]; dx[j]+=ddx[j]; dz[j]+=ddz[j]; }
  }
  const phase=t*f(o.speed||1)/9+.15*Math.sin(x*.07+1.3)+.08*Math.sin(x*.19), ph=phase-Math.floor(phase);
  p[1]+=f(o.surf||.5)*.45*smooth(0,.28,ph)*(1-smooth(.28,1,ph))*(1-smooth(.3,4,depth));
  const n=[dz[1]*dx[2]-dz[2]*dx[1],dz[2]*dx[0]-dz[0]*dx[2],dz[0]*dx[1]-dz[1]*dx[0]], len=Math.hypot(...n);
  return { p, n:n.map(v=>v/len) };
}
test('CPU matches GPU reference and solves horizontal displacement over 5832 samples', () => {
  let samples=0;
  for(const o of [{waveHeight:.9,waveLength:17,choppiness:.7,windDirection:8,speed:1,surf:.6},
    {waveHeight:3,waveLength:30,choppiness:1,windDirection:133,speed:1.7,surf:.8},
    {waveHeight:6,waveLength:120,choppiness:.9,windDirection:301,speed:.4,surf:.2,level:1}])
    for(const quality of ['high','low']) for(const floor of [()=>-1e4,()=>-.2,(x: number,z: number)=>-.5+.02*x+.015*z]) {
      const q=api.create(o,quality,floor);
      for(const time of [0,.7,9.1,63]) for(let x=-20;x<=20;x+=5) for(let z=-20;z<=20;z+=5) {
        const actual=api.evaluate(q,x,z,time), r=reference(o,quality,floor,x,z,time);
        (['x','y','z'] as const).forEach((axis,j)=>{near(actual[axis],r.p[j]);near(actual.normal[axis],r.n[j]);});
        const sample=api.sample(q,x,z,time), rr=reference(o,quality,floor,sample.parameterX,sample.parameterZ,time);
        near(sample.x,x);near(sample.z,z);near(sample.y,rr.p[1]);samples++;
      }
    }
  assert.equal(samples,5832);
});
test('analytic water velocity matches time derivative including run-up', () => {
  const q=api.create({windDirection:8,speed:1.3,surf:.7},'high',()=>-.6), t=.6,h=.001;
  const p=api.evaluate(q,3,-1,t),a=api.evaluate(q,3,-1,t-h),b=api.evaluate(q,3,-1,t+h);
  (['x','y','z'] as const).forEach(axis=>near(p.velocity[axis],(b[axis]-a[axis])/(2*h),1e-4));
});
test('Go and JavaScript share golden position, normal and velocity samples', () => {
  const cases: ParityCase[]=JSON.parse(fs.readFileSync(path.join(root,'scene/testdata/ocean-query-parity.json'),'utf8'));
  for(const c of cases) {
    const p=api.sample(api.create(c.ocean,c.quality,()=>c.floor),c.x,c.z,c.time);
    for(const axis of ['x','y','z'] as const) { near(p[axis],c.position[axis],1e-7);near(p.normal[axis],c.normal[axis],1e-7);near(p.velocity[axis],c.velocity[axis],1e-7); }
  }
});
test('canonical wave table matches the generated runtime module', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(context.window.__gosx_scene3d_ocean_waves.constants)),JSON.parse(fs.readFileSync(path.join(root,'scene/ocean_waves.json'),'utf8')));
});
test('bathymetry filters R before signed-sqrt decoding and clamps texel centres', () => {
  const image={width:2,height:2,data:new Uint8Array([0,0,0,255,255,0,0,255,0,0,0,255,255,0,0,255])};
  const mapping={minX:0,minZ:0,maxX:2,maxZ:2,minHeight:-6,maxHeight:6,encoding:'signed-sqrt'};
  const floor=api.bathymetry(image,mapping);near(floor(1,1),0);near(floor(.75,1),-1.5);near(floor(0,2),-6);
});
test('finite bathymetry never extrudes its land edge into the open ocean',()=>{
 const image={width:1,height:1,data:new Uint8Array([255,0,0,255])};
 for(const encoding of ['linear','signed-sqrt']) {
  const floor=api.bathymetry(image,{minX:-80,minZ:-60,maxX:80,maxZ:60,minHeight:-8,maxHeight:8,encoding});
  near(floor(80,60),8);
  for(const [x,z] of [[80.01,0],[-80.01,0],[0,60.01],[0,-60.01],[5000,-5000]])near(floor(x,z),-1e4);
  const q=api.create({waveHeight:1.15},'high',floor);
  const water=api.sample(q,5000,-5000,8);
  assert.ok(Number.isFinite(water.y) && Math.abs(water.y)<2,'swell continues outside the chart');
 }
});
test('public zero-valued Ocean props match omitted defaults; normalized values retain zeros', () => {
  const defaults=api.create({},'high'),zero=api.create({waveHeight:0,waveLength:0,choppiness:0,speed:0,surf:0},'high');
  assert.deepEqual(Array.from(zero.data),Array.from(defaults.data));
  const stopped=api.create({waveHeight:.8,waveLength:18,choppiness:0,speed:0,surf:0},'high',undefined,true);
  near(api.evaluate(stopped,3,-2,0).y,api.evaluate(stopped,3,-2,5).y);
  for (let i=0;i<6;i++) near(stopped.data[36+i*8+5],0);
});
test('Go and JavaScript share golden spectral swell position, normal and velocity samples', () => {
  const cases = JSON.parse(fs.readFileSync(path.join(root, 'scene/testdata/ocean-spectrum-query-parity.json'), 'utf8'));
  assert.ok(cases.length >= 32);
  for (const c of cases) {
    const floor = (x: number) => (c.ocean.level || 0) - c.floorOffset - c.floorSlope * x;
    const p = api.sample(api.create(c.ocean, 'high', floor, true), c.x, c.z, c.time);
    for (const axis of ['x', 'y', 'z'] as const) {
      near(p[axis], c.position[axis], 1e-7);
      near(p.normal[axis], c.normal[axis], 1e-7);
      near(p.velocity[axis], c.velocity[axis], 1e-7);
    }
  }
});
test('spectral swell ignores Gerstner waveHeight, waveLength, speed and quality and preserves normalized zeros', () => {
  const swell = [{ dx: 0.6, dz: 0.8, k: 0.25, omega: 1.56, amplitude: 0.4, phase: 0.3 }];
  const base = api.create({ level: 0.5, waveHeight: 0.2, waveLength: 10, speed: 0.3, choppiness: 0.4, surf: 0.2, swellWaves: swell }, 'high', () => -1e4, true);
  const alt = api.create({ level: 0.5, waveHeight: 5.5, waveLength: 95, speed: 3.8, choppiness: 0.4, surf: 0.2, swellWaves: swell }, 'low', () => -1e4, true);
  assert.equal(base.data[27], 0);
  assert.equal(base.data[3], 1);
  assert.deepEqual(api.sample(base, 4.2, -3.1, 12.7), api.sample(alt, 4.2, -3.1, 12.7));
  const rawZero = api.create({ level: 0, choppiness: 0, surf: 0, swellWaves: swell }, 'high', () => -2, false);
  const normZero = api.create({ level: 0, choppiness: 0, surf: 0, swellWaves: swell }, 'high', () => -2, true);
  assert.equal(rawZero.chop, 0.6);
  near(rawZero.data[19], 0.5, 1e-6);
  assert.equal(normZero.chop, 0);
  assert.equal(normZero.data[19], 0);
  const normDefault = api.create({ level: 0, swellWaves: swell }, 'high', () => -2, true);
  assert.equal(normDefault.chop, 0.6);
  near(normDefault.data[19], 0.5, 1e-6);
});
test('spectral swell shoals in shallow water and analytic velocity matches finite-difference time derivative', () => {
  const swell = [
    { dx: 0.8, dz: 0.6, k: 0.4, omega: 1.98, amplitude: 0.5, phase: -0.4 },
    { dx: -0.2, dz: 0.9797958971132712, k: 0.22, omega: 1.47, amplitude: 0.3, phase: 1.1 },
  ];
  const deep = api.evaluate(api.create({ level: 0, choppiness: 0.7, surf: 0.6, swellWaves: swell }, 'high', () => -1e4, true), 5, -7, 1.35);
  const shallow = api.evaluate(api.create({ level: 0, choppiness: 0.7, surf: 0.6, swellWaves: swell }, 'high', () => -0.15, true), 5, -7, 1.35);
  assert.ok(Math.abs(shallow.y - deep.y) > 0.05);
  const q = api.create({ level: 0, choppiness: 0.7, surf: 0.6, swellWaves: swell }, 'high', () => -0.8, true);
  const t = 1.35, h = 1e-5;
  const p = api.evaluate(q, 3.2, -1.7, t), a = api.evaluate(q, 3.2, -1.7, t - h), b = api.evaluate(q, 3.2, -1.7, t + h);
  for (const axis of ['x', 'y', 'z'] as const) near(p.velocity[axis], (b[axis] - a[axis]) / (2 * h), 1e-5);
});
test('bathymetry signed-sqrt encoding applies finite heightOffset', () => {
  const image = { width: 2, height: 2, data: new Uint8Array([0, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 255, 255, 0, 0, 255]) };
  const mapping = { minX: 0, minZ: 0, maxX: 2, maxZ: 2, minHeight: -6, maxHeight: 6, heightOffset: 2.5, encoding: 'signed-sqrt' };
  const floor = api.bathymetry(image, mapping);
  near(floor(1, 1), 2.5);
  near(floor(0.75, 1), 1.0);
  near(floor(0, 2), -3.5);
});
test('probe answers in world heights while a floating origin moves the ocean', () => {
  const host = new Float64Array(340), world = { level: 3, waveHeight: 0.9, waveLength: 20, choppiness: 0.5, speed: 1.2, surf: 0.25 };
  const moved = { ...world, level: 3 - 512, world };
  host[10] = 1; host[18] = 1250; host[19] = -40;
  api.probe(host, moved, 2.5, 1, 'high');
  near(host[146], api.sample(api.create(world, 'high', undefined, true), 1250, -40, 2.5).y, 1e-12);
});
test('probe evaluates Gerstner fallback for spectral oceans and create guards non-function floor', () => {
  const host = new Float64Array(340);
  host[10] = 1;
  host[18] = 2.5;
  host[19] = -1.5;
  host[338] = 4;
  const ocean = {
    level: 1,
    waveHeight: 0.9,
    waveLength: 20,
    choppiness: 0.5,
    speed: 1.2,
    surf: 0.25,
    bathymetry: { src: '/bathy.png', minX: -10, maxX: 10, minZ: -10, maxZ: 10, minHeight: -5, maxHeight: 5 },
    swellWaves: [{ dx: 1, dz: 0, k: 0.2, omega: 1.4, amplitude: 0.3, phase: 0 }],
  };
  assert.doesNotThrow(() => api.probe(host, ocean, 2.5, 9, 'high'));
  assert.equal(host[11], 9);
  assert.equal(host[13], 3);
  assert.equal(host[14], 1);
  assert.equal(host[339], 4);
  const gerstner = api.sample(api.create({ ...ocean, swellWaves: null }, 'high', undefined, true), 2.5, -1.5, 2.5);
  const spectral = api.sample(api.create(ocean, 'high', undefined, true), 2.5, -1.5, 2.5);
  assert.ok(Math.abs(gerstner.y - spectral.y) > 1e-3, 'fixture must distinguish Gerstner fallback from spectral swell');
  near(host[146], gerstner.y, 1e-12);
  near(host[147], gerstner.normal.x, 1e-12);
  near(host[148], gerstner.normal.z, 1e-12);
  assert.doesNotThrow(() => api.probe(host, ocean, 3.0, 10, 'high'));
  const gerstnerNext = api.sample(api.create({ ...ocean, swellWaves: null }, 'high', undefined, true), 2.5, -1.5, 3.0);
  near(host[146], gerstnerNext.y, 1e-12);
  const guarded = api.create(ocean, 'high', ocean.bathymetry, true);
  assert.equal(guarded.floor?.(2.5, -1.5), -1e4);
  const deep = api.sample(api.create(ocean, 'high', () => -1e4, true), 2.5, -1.5, 2.5);
  assert.deepEqual(api.sample(guarded, 2.5, -1.5, 2.5), deep);
});
