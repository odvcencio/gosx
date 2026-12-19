#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const draco = require('draco3dgltf');
const args = process.argv.slice(2);
if (args.length !== 1) throw new Error('usage: node generate-codec-fixtures.mts OUTDIR');
if (!process.env.BASISU) throw new Error('BASISU must name an installed basisu encoder');
const outDir = path.resolve(args[0]);
await mkdir(outDir, { recursive: true });

if (require('draco3dgltf/package.json').version !== '1.5.9') throw Error('Install draco3dgltf@1.5.9');
const encoder = await draco.createEncoderModule({});
const builder = new encoder.MeshBuilder();
const mesh = new encoder.Mesh();
const points = new Float32Array([-1,-1,0, 1,-1,0, 0,1,0]);
const uvs = new Float32Array([0,0, 1,0, .5,1]);
builder.AddFacesToMesh(mesh, 1, new Uint32Array([0,1,2]));
const POSITION = builder.AddFloatAttributeToMesh(mesh, encoder.POSITION, 3, 3, points);
const TEXCOORD_0 = builder.AddFloatAttributeToMesh(mesh, encoder.TEX_COORD, 3, 2, uvs);
if (POSITION < 0 || TEXCOORD_0 < 0) throw Error("Failed to encode attributes");
const dracoEncoder = new encoder.Encoder();
dracoEncoder.SetEncodingMethod(encoder.MESH_SEQUENTIAL_ENCODING);
const encoded = new encoder.DracoInt8Array();
const encodedSize = dracoEncoder.EncodeMeshToDracoBuffer(mesh, encoded);
if (encodedSize <= 0) throw new Error('Draco encoding failed');
const compressed = Buffer.alloc(encodedSize);
for (let i = 0; i < encodedSize; i++) compressed[i] = encoded.GetValue(i) & 255;
encoder.destroy(encoded);
encoder.destroy(dracoEncoder);
encoder.destroy(mesh);
encoder.destroy(builder);

const json = {
  asset: { version: '2.0', generator: 'generate-codec-fixtures.mts' },
  extensionsUsed: ['KHR_draco_mesh_compression'],
  extensionsRequired: ['KHR_draco_mesh_compression'],
  scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{
    attributes: { TEXCOORD_0: 1, POSITION: 2 }, indices: 0, mode: 4,
    extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION, TEXCOORD_0 } } },
  }] }],
  buffers: [{ byteLength: compressed.length }],
  bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: compressed.length }],
  accessors: [
    { componentType: 5123, count: 3, type: 'SCALAR' },
    { componentType: 5126, count: 3, type: 'VEC2' },
    { componentType: 5126, count: 3, type: 'VEC3', min: [-1,-1,0], max: [1,1,0] },
  ],
};
const jsonBytes = Buffer.from(JSON.stringify(json));
const jsonPadding = (4 - jsonBytes.length % 4) % 4;
const binPadding = (4 - compressed.length % 4) % 4;
const paddedJson = Buffer.concat([jsonBytes, Buffer.alloc(jsonPadding, 0x20)]);
const bin = Buffer.concat([compressed, Buffer.alloc(binPadding)]);
const glbLength = 12 + 8 + paddedJson.length + 8 + bin.length;
const glb = Buffer.alloc(glbLength);
let offset = 0;
glb.writeUInt32LE(0x46546c67, offset); offset += 4;
glb.writeUInt32LE(2, offset); offset += 4;
glb.writeUInt32LE(glbLength, offset); offset += 4;
glb.writeUInt32LE(paddedJson.length, offset); offset += 4;
glb.writeUInt32LE(0x4e4f534a, offset); offset += 4;
paddedJson.copy(glb, offset); offset += paddedJson.length;
glb.writeUInt32LE(bin.length, offset); offset += 4;
glb.writeUInt32LE(0x004e4942, offset); offset += 4;
bin.copy(glb, offset);

await writeFile(path.join(outDir, 'triangle.glb'), glb);
function pngChunk(type, data) {
  const name = Buffer.from(type);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  name.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}
const scanlines = Buffer.alloc(8 * (1 + 8 * 4));
for (let y = 0; y < 8; y++) {
  const row = y * 33;
  scanlines[row] = 0;
  for (let x = 0; x < 8; x++) {
    const pixel = row + 1 + x * 4;
    scanlines.set([48,128,224,255], pixel);
  }
}
const png = Buffer.concat([
  Buffer.from([137,80,78,71,13,10,26,10]),
  pngChunk('IHDR', Buffer.from([0,0,0,8, 0,0,0,8, 8,6,0,0,0])),
  pngChunk('IDAT', zlib.deflateSync(scanlines)),
  pngChunk('IEND', Buffer.alloc(0)),
]);
const pngPath = path.join(outDir, 'color.png');
await writeFile(pngPath, png);
const basisu = process.env.BASISU;
for (const [name, extra] of [['color.ktx2', ['-uastc']], ['etc1s.ktx2', []]]) {
  execFileSync(basisu, ['-file', pngPath, '-ktx2', ...extra, '-no_multithreading', '-output_file', path.join(outDir, name)], { stdio: 'ignore' });
}
for (const name of ['triangle.glb', 'color.png', 'color.ktx2', 'etc1s.ktx2']) {
  const data = await readFile(path.join(outDir, name));
  console.log(`${name} size=${data.length} sha256=${createHash('sha256').update(data).digest('hex')}`);
}
