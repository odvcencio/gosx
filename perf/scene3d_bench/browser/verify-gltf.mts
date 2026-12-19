#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openSceneBrowser } from '../../../scripts/scene3d-browser.mts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const require = createRequire(import.meta.url);
const { builtFile } = require('../../../client/js/built-runtime.ts');
const argv = process.argv.slice(2).filter(x => x !== '--software');
if (argv.length !== 3 || argv.some(x => x.startsWith('--'))) throw new Error('usage: verify-gltf.mts triangle.glb color.ktx2 etc1s.ktx2 [--software]');
const [glb, uastc, etc1s] = argv.map(name => fs.readFileSync(name));
if (glb.toString('ascii',0,4) !== 'glTF' || glb.readUInt32LE(4) !== 2) throw Error('Expected a version 2 GLB');
const end = 20 + glb.readUInt32LE(12), model = JSON.parse(glb.toString('utf8',20,end));
const mesh = glb.subarray(end+8, end+8+model.buffers[0].byteLength);
const files = new Map([['/triangle.glb',glb], ['/mesh.bin',mesh], ['/bad.bin',Buffer.alloc(mesh.length)],
  ['/uastc.ktx2',uastc], ['/etc1s.ktx2',etc1s], ['/bad.ktx2',Buffer.alloc(16)]]);
for (const kind of ['uastc','etc1s','bad','broken-mesh']) {
  const doc = structuredClone(model);
  doc.buffers[0].uri = kind === 'broken-mesh' ? 'bad.bin' : 'mesh.bin';
  doc.extensionsRequired.push('KHR_texture_basisu');
  doc.extensionsUsed.push('KHR_texture_basisu');
  doc.images = [{uri:kind + '.ktx2'}];
  doc.textures = [{extensions:{KHR_texture_basisu:{source:0}}}];
  doc.materials = [{pbrMetallicRoughness:{baseColorTexture:{index:0}}}];
  doc.meshes[0].primitives[0].material = 0;
  files.set('/' + kind + '.gltf',Buffer.from(JSON.stringify(doc)));
}
files.set('/plain.bin',Buffer.from(new Float32Array([-1,-1,0,1,-1,0,0,1,0]).buffer));
files.set('/plain.gltf', Buffer.from(JSON.stringify({
  asset:{version:'2.0'},nodes:[{mesh:0}],scenes:[{nodes:[0]}],scene:0,
  buffers:[{uri:'plain.bin',byteLength:36}],bufferViews:[{buffer:0,byteLength:36}],
  accessors:[{bufferView:0,type:'VEC3',componentType:5126,count:3,min:[-1,-1,0],max:[1,1,0]}],
  meshes:[{primitives:[{attributes:{POSITION:0}}]}],
})));
const libs = path.resolve(path.dirname(require.resolve('three')), '../examples/jsm/libs');
const counts = new Map();
for (const file of ['draco_wasm_wrapper.js','draco_decoder.wasm','basis_transcoder.js','basis_transcoder.wasm']) {
  const url = '/codecs/'+file;
  files.set(url, fs.readFileSync(path.join(libs, file.startsWith('draco') ? 'draco/gltf':'basis', file)));
  counts.set(url,0);
}
files.set('/host.js',fs.readFileSync(path.join(root,'client/runtime/host/host-compat.js')));
for (const name of ['bootstrap.js','bootstrap-feature-scene3d-gltf.js']) {
  files.set('/'+name,fs.readFileSync(builtFile(name)));
}
const browser = await openSceneBrowser();
try {
  const context = await browser.newContext({serviceWorkers:'block'});
  try {
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url()), name = url.pathname;
      if (url.origin !== 'http://localhost') return route.abort();
      if (name === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset=utf-8>'});
      if (counts.has(name)) counts.set(name, counts.get(name)+1);
      const body = files.get(name);
      if (!body) return route.fulfill({status:404,body:''});
      const contentType = name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.js') ? 'text/javascript'
        : name.endsWith('.gltf') ? 'model/gltf+json':'application/octet-stream';
      return route.fulfill({body,contentType});
    });
    await page.goto('http://localhost/');
    for (const url of ['/host.js','/bootstrap.js','/bootstrap-feature-scene3d-gltf.js']) await page.addScriptTag({url});
    await page.evaluate(async () => {
      const {sceneLoadGLTFModel:load} = window.__gosx_scene3d_gltf_api;
      try { await load('/triangle.glb'); throw Error('missing decoder accepted'); }
      catch (e) { if (!/Draco|KHR_draco/.test(e.message)) throw e; }
      window.__gosx_scene3d_gltf_codecs = {baseURL:'/codecs/'};
      if ((await load('/plain.gltf')).objects[0]?.vertices?.positions?.length !== 9) throw Error('plain geometry');
    });
    if ([...counts.values()].some(Boolean)) throw Error('eager codec download');
    const metrics = await page.evaluate(async () => {
      const {sceneLoadGLTFModel:load} = window.__gosx_scene3d_gltf_api;
      const scenes = await Promise.all(['/uastc.gltf','/etc1s.gltf','/triangle.glb'].map(name => load(name)));
      const pixels = [];
      for (const [index,scene] of scenes.entries()) {
        const vertices = scene.objects[0]?.vertices, positions = Array.from(vertices?.positions ?? []);
        if (positions.join() !== '-1,-1,0,1,-1,0,0,1,0') throw Error('wrong decoded geometry ' + positions.join());
        if (index === 2) continue;
        const url = scene.materials[0]?.texture;
        if (!url?.startsWith('blob:')) throw Error('expected an embedded base color');
        const image = await createImageBitmap(await (await fetch(url)).blob());
        try {
          const ctx = new OffscreenCanvas(8,8).getContext('2d');
          if (image.width !== 8 || image.height !== 8) throw Error('unexpected dimensions');
          ctx.drawImage(image,0,0);
          const rgba = ctx.getImageData(0,0,8,8).data;
          if (rgba.some((v,i) => Math.abs(v - [48,128,224,255][i%4]) > 15)) throw Error('unexpected Basis color');
          pixels.push(Array.from(rgba.subarray(0,4)));
        } finally { image.close(); URL.revokeObjectURL(url); }
      }
      for (const [file,pattern] of [['/bad.gltf',/Basis|KTX2/],['/broken-mesh.gltf',/Draco/]]) {
        try { await load(file); throw Error('corrupt file accepted'); }
        catch (e) { if (!pattern.test(e.message)) throw e; }
      }
      const controller = new AbortController();
      controller.abort();
      try { await load('/triangle.glb',null,false,{signal:controller.signal}); throw Error('aborted load succeeded'); }
      catch (e) { if (e.name !== 'AbortError') throw e; }
      if (document.querySelector('script[src*="/codecs/"]')) throw Error('decoder script retained');
      return {scenes:scenes.length,pixels,invalidRejected:2,abort:true};
    });
    if (errors.length) throw Error(errors.join(' / '));
    if (![...counts.values()].every(n => n === 1)) throw Error('duplicate or missing codec ' + JSON.stringify([...counts]));
    console.log(JSON.stringify({browser:browser.version(),...metrics,requests:Object.fromEntries(counts)}));
  } finally { await context.close(); }
} finally { await browser.close(); }
