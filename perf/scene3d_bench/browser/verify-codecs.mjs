#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const tools = path.join(here, 'node_modules');
const args = process.argv.slice(2);
if (args.length !== 2) throw new Error('usage: node verify-codecs.mjs input.glb input.ktx2');
const [glbPath, ktxPath] = args.map(p => path.resolve(p));

// Resolve only the pinned local Three.js toolchain; no network or package installation.
const examples = path.join(tools, 'three', 'examples', 'jsm', 'libs');
async function instantiate(base, js, wasm, name) {
  const [script, wasmBinary] = await Promise.all([readFile(path.join(examples,base,js),'utf8'), readFile(path.join(examples,base,wasm))]);
  const context = vm.createContext({ console, WebAssembly, Uint8Array, Int8Array, ArrayBuffer, TextDecoder, TextEncoder, setTimeout, clearTimeout, URL, performance });
  vm.runInContext(script, context, { filename: js });
  return context[name]({wasmBinary});
}
const dracoModule = await instantiate('draco/gltf','draco_wasm_wrapper.js','draco_decoder.wasm','DracoDecoderModule');
const basisModule = await instantiate('basis','basis_transcoder.js','basis_transcoder.wasm','BASIS');
basisModule.initializeBasis();

async function loadFragment(relative, exportName) {
  const source = stripTypeScriptTypes(await requireLocal(relative), { mode: 'transform' })
    .replace(/export\s+(?=(?:async\s+)?function\s+)/g, '');
  const context = vm.createContext({ Uint8Array, ArrayBuffer, DataView, TextDecoder, console });
  vm.runInContext(`${source}\n;globalThis.__codec = ${exportName};`, context, { filename: relative });
  if (typeof context.__codec !== 'function') throw new Error(`missing ${exportName}`);
  return context.__codec;
}
async function requireLocal(relative) { return await readFile(path.resolve(here, '../../../', relative), 'utf8'); }

const decodeDraco = await loadFragment('client/runtime/scene3d/gltf-draco.ts', 'gltfDecodeDracoPrimitive');
const decodeBasis = await loadFragment('client/runtime/scene3d/gltf-basis.ts', 'gltfDecodeBasisImage');

const glb = new Uint8Array(await readFile(glbPath));
if (glb.length < 20 || new DataView(glb.buffer, glb.byteOffset).getUint32(0, true) !== 0x46546c67) throw new Error('invalid GLB');
const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
let offset = 12, json, bin;
while (offset + 8 <= glb.length) {
  const length = view.getUint32(offset, true), type = view.getUint32(offset + 4, true); offset += 8;
  if (offset + length > glb.length) throw new Error('truncated GLB chunk');
  if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(glb.subarray(offset, offset + length)).trim());
  if (type === 0x004e4942) bin = glb.subarray(offset, offset + length);
  offset += length;
}
if (!json || !bin) throw new Error('GLB must contain JSON and BIN chunks');
const primitive = json.meshes?.flatMap(m => m.primitives ?? []).find(p => p.extensions?.KHR_draco_mesh_compression);
if (!primitive || json.meshes.flatMap(m => m.primitives ?? []).filter(p => p.extensions?.KHR_draco_mesh_compression).length !== 1) throw new Error('GLB must contain exactly one Draco primitive');
const ext = primitive.extensions.KHR_draco_mesh_compression;
const bv = json.bufferViews?.[ext.bufferView];
if (!bv || (bv.buffer ?? 0) !== 0) throw new Error('invalid Draco bufferView');
const compressed = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
const decodedGeometry = decodeDraco(dracoModule, compressed, ext.attributes, primitive.attributes, primitive.indices, json.accessors ?? []);
if (!Array.isArray(decodedGeometry) || decodedGeometry.length < 1) throw new Error('Draco decoded no outputs');
const geometryOutputs = decodedGeometry.map(item => {
  if (!Number.isInteger(item.accessor) || !(item.data instanceof Uint8Array) || item.data.byteLength === 0) throw new Error('invalid Draco output shape');
  return { accessor: item.accessor, size: item.data.byteLength, sha256: createHash('sha256').update(item.data).digest('hex') };
});
const ktx = new Uint8Array(await readFile(ktxPath));
if (ktx.length < 80 || Buffer.from(ktx.subarray(0,12)).toString('hex') !== 'ab4b5458203230bb0d0a1a0a') throw new Error('invalid KTX2');
const image = decodeBasis(basisModule, ktx);
if (!Number.isInteger(image.width) || image.width < 1 || !Number.isInteger(image.height) || image.height < 1 || !(image.rgba instanceof Uint8Array) || image.rgba.length !== image.width * image.height * 4) throw new Error('invalid Basis decoded output shape');
console.log(JSON.stringify({ draco: geometryOutputs, basis: { width: image.width, height: image.height, size: image.rgba.byteLength, sha256: createHash('sha256').update(image.rgba).digest('hex') } }, null, 2));

// Explicitly exercise malformed data rejection in both decoder entry points.
for (const [label, fn, module] of [['Draco', decodeDraco, dracoModule], ['Basis', decodeBasis, basisModule]]) {
  let rejected = false;
  try { fn(module, new Uint8Array([0, 1, 2, 3]), {}, {}, undefined, []); } catch { rejected = true; }
  if (!rejected) throw new Error(`${label} decoder accepted malformed bytes`);
}
