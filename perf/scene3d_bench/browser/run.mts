#!/usr/bin/env node
// Run from an installed benchmark directory. Actual engines run in isolated
// browser contexts with local, content-hashed resources. No third-party CDN.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';
import { openSceneBrowser, software } from '../../../scripts/scene3d-browser.mts';
import { captureFrames, fixtureArrays, sceneKind, specFor, visualLimits, workloads } from './fixture.mts';
import { gosxFeatures } from './gosx-scenes.mts';
import { makeSplatPLY, splatFile } from './scenes.mts';
import { temporalQuality } from './quality.mts';
import { compareFrames, temporalError } from './measure.mts';
import { compareTrials } from './report.mts';
import { keepBrowserConnected } from './control.mts';
import { hardwareMatrix } from './check-device.mts';
import { auditProfile } from './hardware-profile.mts';
import { compareSequence } from './temporal.mts';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { builtFile, builtRoot } = require('../../../client/js/built-runtime.ts');
const root = path.resolve(here, '../../..');
const args = process.argv.slice(2);
const option = (name, fallback) => args.find(x => x.startsWith('--' + name + '='))?.slice(name.length+3) ?? fallback;
const positive = (name, value, max) => {
  const n = Number(option(name, value));
  if (!Number.isSafeInteger(n) || n <= 0 || n > max) throw new Error('Invalid --' + name);
  return n;
};
const output = path.resolve(option('out', process.env.TMPDIR ? path.join(process.env.TMPDIR, 'scene3d-bench') : 'scene3d-bench-output'));
const engines = option('engines','gosx,three,babylon,playcanvas,bevy').split(',');
const cases = option('cases','cold-start-first-frame,1k-unique-meshes,100k-instances,fast-camera').split(',');
const modes = option('modes','uncapped,presented').split(',');
const backends = option('backends','webgpu').split(',');
const width = positive('width',1280,8192), height = positive('height',720,8192);
const warmup = positive('warmup',60,10000), frames = positive('frames',240,100000);
const repeats = positive('trials',3,50), seconds = Number(option('soak-seconds',0));
const revisions = JSON.parse(fs.readFileSync(path.join(here,'package.json'))).dependencies;
const hash = value => createHash('sha256').update(value).digest('hex');
const known = ['gosx','three','babylon','playcanvas','bevy'];
const supported = new Set(workloads.map(w=>w.id));
const reserved = new Set(['pbr-postfx-hero','10m-splats','dynamic-indoor-gi','vegetation-overdraw','ocean-weather']);
if (engines.some(e=>!known.includes(e)) || new Set(engines).size!==engines.length ||
    cases.some(c=>!supported.has(c) && !reserved.has(c)) ||
    modes.some(m=>!['uncapped','presented'].includes(m)) ||
    backends.some(b=>!['webgpu','webgl2'].includes(b)) ||
    !Number.isInteger(seconds) || seconds<0 || seconds>86400) throw new Error('Invalid engine, workload, mode, backend, or soak length');
fs.mkdirSync(output,{recursive:true});
const git = (...opts) => execFileSync('git', opts, {cwd:root,encoding:'utf8'}).trim();
const buildID = git('rev-parse','HEAD');
const runtimeID = engines.includes('gosx') ? path.basename(builtRoot()) : null;
const driverID = hash(JSON.stringify(fs.readdirSync(here).sort()
  .filter(name => name.endsWith('.mts') || name === 'pnpm-lock.yaml')
  .map(name => [name,hash(fs.readFileSync(path.join(here,name)))])));
const versions = { gosx:buildID, three:revisions.three, babylon:revisions['@babylonjs/core'], playcanvas:revisions.playcanvas, bevy:'0.20.1' };
const profileFile = option('hardware-profile', null);
const hardwareProfile = profileFile ? JSON.parse(fs.readFileSync(path.resolve(profileFile), 'utf8')) : null;
const bufferHashes = new WeakMap();
function hashBuffer(body: Uint8Array): string {
  if (!bufferHashes.has(body)) bufferHashes.set(body, hash(body));
  return bufferHashes.get(body);
}
const cache = new Map();
async function bundle(name: string, kind = 'base'): Promise<Buffer> {
  const key = name + ':' + kind;
  if (!cache.has(key)) {
    const b = await build({absWorkingDir:here, entryPoints:[name+'.mts'],bundle:true,platform:'browser',
      format:'esm',target:'es2022', minify:true, write:false,define:{BENCH_KIND:JSON.stringify(kind)},external:['/engine.js','/bevy/bevy.js']});
    cache.set(key,Buffer.from(b.outputFiles[0].contents));
  }
  return cache.get(key);
}
const metadata = new Map();
const assetsCache = new Map();
function describe(body) {
  const sha256 = hashBuffer(body);
  if (!metadata.has(sha256)) metadata.set(sha256,{sha256,bytes:body.byteLength,
    brotliBytes:brotliCompressSync(body,{params:{[constants.BROTLI_PARAM_QUALITY]:4}}).byteLength});
  return metadata.get(sha256);
}
async function assetsFor(engine, backend, kind) {
  const key = `${engine}:${backend}:${kind}`;
  if (assetsCache.has(key)) return assetsCache.get(key);
  const files = new Map(), scripts = [];
  files.set('/trial.js', await bundle('trial'));
  files.set('/engine.js', await bundle(engine, kind));
  if (engine === 'gosx') {
    files.set('/host.js',fs.readFileSync(path.join(root,'client/runtime/host/host-compat.js')));
    scripts.push('/host.js');
    for (const name of ['bootstrap.js',...[backend==='webgpu'?'webgpu':'webgl',...(gosxFeatures[kind]?.(backend) ?? [])].map(name=>'bootstrap-feature-scene3d-'+name+'.js')]) {
      files.set('/'+name,fs.readFileSync(builtFile(name)));
      scripts.push('/'+name);
    }
  }
  if (engine === 'bevy') {
    if (backend !== 'webgpu') throw new Error('unsupported: Bevy target is WebGPU');
    const dir = option('bevy',process.env.GOSX_BEVY_DIR);
    if (!dir) throw new Error('unsupported: supply --bevy with the locked wasm-bindgen output directory');
    for (const name of ['bevy.js','bevy_bg.wasm']) files.set('/bevy/'+name,fs.readFileSync(path.join(dir,name)));
  }
  const codecDir = option('codec-dir','');
  if (codecDir && (engine === 'playcanvas'||engine === 'babylon')) {
    for (const name of ['glslang.js','glslang.wasm','twgsl.js','twgsl.wasm']) files.set('/codec/'+name,fs.readFileSync(path.join(codecDir,name)));
  }
  for (const body of files.values()) describe(body);
  const result = {files,scripts};
  assetsCache.set(key, result);
  return result;
}
const trials = [];
const report = {
  version:1, createdAt:new Date().toISOString(), versions, width, height, warmup, frames, repeats,
  softwareRequested:software, modes, backends, trials, soakSeconds:seconds,
  checkout:buildID, runtimeID, driverID,
  measurement:'Fresh browser contexts. Offline Playwright replay. Raw delivered bytes and Brotli quality 4 estimates exclude the shared driver. First frame includes engine import, initialization, visibility check and completion. Uncapped runs drain every eight frames. A separate GPU replay times submitted command buffers, including device copies, excluding presentation.',
};
function save() {
  const {comparisons,excluded} = compareTrials(trials);
  report.comparisons=comparisons;
  report.exclusions=excluded.map(({trial,index,reason,settings,metric})=>({index,reason,settings,metric}));
  report.matrix=hardwareMatrix(trials);
  const out = path.join(output,'report.json');
  fs.writeFileSync(out+'.partial', JSON.stringify(report,null,2)+'\n');
  fs.renameSync(out+'.partial',out);
}
function signature(spec) {
  const h = createHash('sha256');
  h.update(JSON.stringify(spec));
  for (const data of fixtureArrays(spec)) h.update(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  return h.digest('hex');
}
let splatCloud: { count: number; bytes: Buffer } | undefined;
function splatBytes(count: number): Buffer {
  if (splatCloud?.count !== count) splatCloud = { count, bytes: Buffer.from(makeSplatPLY(count).buffer as ArrayBuffer) };
  return splatCloud.bytes;
}
const browser = await openSceneBrowser();
report.browserVersion = browser.version();
const animations = {agents:'rigid-agents@60/v1',skinned:'rig-walk@60/v1',splats:'orbit@60/v1',stream:'fly-forward@60/v1'};
async function run(engine, spec, mode, round, fixtureHash) {
  const common = { engine, backend:spec.backend, workload:spec.id, width,height,warmup,frames,mode,round,fixtureHash,
    animationHash:hash(animations[spec.kind] ?? 'frame@60/cameraSin60/amplitude3/bob30/v1'),
    quality: ['pbr','lights','shadow'].includes(spec.kind) ? 'pbr-rough55-metal10' : 'unlit-noaa',
    status:'error',matched:false,software,version:versions[engine],browserVersion:report.browserVersion };
  const context = await browser.newContext({viewport:{width,height},deviceScaleFactor:1, serviceWorkers:'block'});
  const page = await context.newPage();
  const errors = [], notes = [], requested = new Set();
  let deadline;
  try {
    const {files,scripts} = await assetsFor(engine,spec.backend,sceneKind(spec));
    common.inputHash = hash(JSON.stringify([engine,spec.backend,[...files].map(([name,data])=>[name,hashBuffer(data)])]));
    if (engine === 'gosx') common.runtimeID = runtimeID;
    page.on('pageerror',e=>{if(errors.length<4) errors.push(e.message.slice(0,500))});
    page.on('console',m=>{if(['error','warning'].includes(m.type()) && notes.length<8) notes.push(m.text().slice(0,430))});
    await page.route('**/*', async route=>{
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset=utf-8><link rel="icon" href="data:,"><style>*{margin:0}</style><canvas id="bench"></canvas>'});
      // Scene data is the same for every engine, so it stays out of their
      // download sizes.
      if (url.pathname===splatFile && spec.kind==='splats') {
        return route.fulfill({contentType:'application/octet-stream',body:splatBytes(spec.count)});
      }
      const bytes=files.get(url.pathname);
      if (!bytes) {
        if (notes.length<8) notes.push('Missing local resource '+url.pathname);
        return route.fulfill({status:404,body:''});
      }
      requested.add(url.pathname);
      return route.fulfill({contentType:url.pathname.endsWith('.wasm')?'application/wasm':'text/javascript',body:bytes});
    });
    await page.goto('http://localhost/');
    const pending = page.evaluate(async options => {
      const {trial} = await import('/trial.js');
      return trial(options);
    },{spec,engine,scripts,warmup,frames,mode,durationMs:seconds*1000,timing:!args.includes('--no-gpu-timer')});
    const result = await Promise.race([pending,new Promise((_,reject)=>{
      deadline=setTimeout(()=>reject(new Error('Trial timed out')),seconds*1000+positive('timeout-seconds',180,1800)*1000);
    })]);
    if (errors.length) throw new Error(errors.join(' / '));
    if (result.software && !software) throw new Error('Hardware run selected a software adapter');
    if (hardwareProfile) common.hardwareProfile = auditProfile(hardwareProfile, {
      selectedBackend: result.selectedBackend,
      backend: spec.backend,
      adapter: result.deviceInfo,
      userAgent: result.userAgent || await page.evaluate(() => navigator.userAgent),
      software: result.software,
    });
    const {captures,...values}=result;
    const assets=Object.fromEntries([...requested].filter(k=>k!=='/trial.js').map(k=>[k,describe(files.get(k))]));
    const transfer = Object.values(assets).reduce((s,f)=>s+f.bytes,0);
    const brotli = Object.values(assets).reduce((s,f)=>s+f.brotliBytes,0);
    const samples = captures.map(s=>Buffer.from(s,'base64'));
    const frameHashes = samples.map(hash);
    if (['agents','skinned','splats','stream'].includes(spec.kind) && new Set(frameHashes).size < 2) {
      throw new Error('The captured images do not change between frames');
    }
    if (args.includes('--capture')) {
      for (let i=0;i<samples.length;i++) fs.writeFileSync(path.join(output,frameHashes[i]+'.rgba'),samples[i]);
    }
    return { row:{...common,...values,software:software||values.software,files:assets,transfer,brotli,frameHashes,notes},samples };
  } catch (err) {
    const message=String(err.message || err), unsupported=/unsupported: ([^\n]*)/.exec(message);
    const reason=unsupported ? 'unsupported: '+unsupported[1] : message.slice(0,1560);
    return {row:{...common,status:unsupported?'unsupported':'error',reason,notes,errors}};
  } finally {
    clearTimeout(deadline);
    await context.close().catch(()=>{});
  }
}

let stopControl: (() => void) | undefined;
try {
  if (seconds > 0) {
    stopControl = await keepBrowserConnected(browser, error => {
      // A disconnected relay also prevents context.close() from completing.
      // Keep completed trials and fail the run before any more are started.
      console.error('Browser connection lost during soak:', error.message);
      Object.assign(report, { interrupted: true });
      save();
      process.exit(1);
    });
  }
  for (const backend of backends) for (const id of cases) {
    if (!supported.has(id)) {
      for (const mode of modes) for (let round=0;round<repeats;round++) for (const engine of engines) {
        trials.push({engine,backend,workload:id,mode,round,width,height,warmup,frames,version:versions[engine],
          status:'unsupported',reason:'No matching fixture implemented',matched:false,software});
      }
      save();
      continue;
    }
    const spec=specFor(id,width,height,backend);
    const fixtureHash=signature(spec);
    for (const mode of modes) for (let round=0;round<repeats;round++) {
      const batch=[];
      // Rotate order across repeated trials to distribute warm cache effects.
      for (let j=0;j<engines.length;j++) {
        const engine=engines[(j+round)%engines.length];
        const item=await run(engine,spec,mode,round,fixtureHash);
        batch.push(item);trials.push(item.row);
        const t=item.row;
        console.log([backend,id,mode,round,engine,t.status,t.fps?.toFixed(1),t.cpu?.p50,t.gpu?.p50,t.reason?.slice(0,230)].join(' '));
        save();
      }
      const reference=batch.find(x=>x.row.engine==='gosx'&&x.samples);
      if (reference) for (const item of batch) {
        if (!item.samples || item.samples.length!==reference.samples.length) continue;
        const row=item.row;
        row.images=item.samples.map((img,i)=>compareFrames(reference.samples[i],img,width,height));
        row.temporalMAE=item.samples.length>1?temporalError(reference.samples,item.samples,width,height):null;
        if (item.samples.length>1) {
          row.temporal = temporalQuality(reference.samples,item.samples,width,height);
          row.temporalSequence = compareSequence(reference.samples,item.samples,width,height);
        }
        // Reject blank, differently framed or visually divergent passes. A
        // matching image is necessary but insufficient for hardware ranking.
        const limits=visualLimits(spec);
        row.visualLimits=limits;
        row.visualMatch=row.images.every(m=>m.mae<=limits.mae && m.ssim>=limits.ssim &&
          m.coverageA>width*height*.001 && Math.abs(m.coverageA-m.coverageB)<=width*height*limits.coverage) &&
          (row.temporalMAE==null || row.temporalMAE<limits.temporal);
        row.matched=row.hardware && !row.software && row.visualMatch;
      }
      save();
    }
  }
} finally {
  stopControl?.();
  await browser.close();
}
if (trials.some(t=>t.status==='error')) process.exitCode=1;
