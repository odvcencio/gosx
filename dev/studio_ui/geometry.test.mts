import test from 'node:test';
import assert from 'node:assert/strict';
import { readGeometry } from './geometry.mts';
const enc=new TextEncoder();
function ply(format='ascii',limit=8){
 const head=`ply\nformat ${format} 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n`;
 if(format==='ascii') return enc.encode(head+'0 0 0 255 0 0\n1 0 0 0 255 0\n0 1 0 0 0 255\n');
 const h=enc.encode(head), out=new Uint8Array(h.length+45);out.set(h);const v=new DataView(out.buffer);[[0,0,0,255,0,0],[1,0,0,0,255,0],[0,1,0,0,0,255]].forEach((r,i)=>{let o=h.length+i*15;for(let j=0;j<3;j++)v.setFloat32(o+j*4,r[j],true);for(let j=0;j<3;j++)v.setUint8(o+12+j,r[j+3]);});return out;
}
function glb(){
 const data=new Uint8Array(56),v=new DataView(data.buffer);[[0,0,0],[1,0,0],[0,1,0]].forEach((p,i)=>p.forEach((x,c)=>v.setFloat32(i*16+c*4,x,true)));
 v.setUint16(44,0,true);v.setUint16(46,1,true);v.setUint16(48,2,true);
 const doc={asset:{version:'2.0'},buffers:[{byteLength:56}],bufferViews:[{buffer:0,byteOffset:0,byteLength:44,byteStride:16},{buffer:0,byteOffset:44,byteLength:6}],accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3'},{bufferView:1,componentType:5123,count:3,type:'SCALAR'}],meshes:[{primitives:[{attributes:{POSITION:0},indices:1,material:0}]}],materials:[{pbrMetallicRoughness:{baseColorFactor:[1,.5,.25,1]}}]};
 let js=enc.encode(JSON.stringify(doc));while(js.length%4)js=Uint8Array.from([...js,32]);const total=20+js.length+8+data.length,out=new Uint8Array(total),w=new DataView(out.buffer);out.set(enc.encode('glTF'));w.setUint32(4,2,true);w.setUint32(8,total,true);w.setUint32(12,js.length,true);w.setUint32(16,0x4e4f534a,true);out.set(js,20);w.setUint32(20+js.length,data.length,true);w.setUint32(24+js.length,0x004e4942,true);out.set(data,28+js.length);return out;
}
test('GLB rejects out-of-range indices and accessors escaping their bufferView',()=>{
 const invalidIndex = glb();
 const jsonLength = new DataView(invalidIndex.buffer).getUint32(12, true);
 const binaryOffset = 28 + jsonLength;
 new DataView(invalidIndex.buffer).setUint16(binaryOffset + 44, 3, true);
 assert.throws(() => readGeometry(invalidIndex, 'x.glb'), /index out of range/);
 const shortView = glb();
 const shortLength = new DataView(shortView.buffer).getUint32(12, true);
 const json = JSON.parse(new TextDecoder().decode(shortView.subarray(20, 20 + shortLength)).trim());
 json.bufferViews[0].byteLength = 40;
 let encoded = enc.encode(JSON.stringify(json)); while (encoded.length % 4) encoded = Uint8Array.from([...encoded, 32]);
 const binary = shortView.slice(28 + shortLength);
 const rebuilt = new Uint8Array(28 + encoded.length + binary.length), header = new DataView(rebuilt.buffer);
 rebuilt.set(enc.encode('glTF')); header.setUint32(4, 2, true); header.setUint32(8, rebuilt.length, true); header.setUint32(12, encoded.length, true); header.setUint32(16, 0x4e4f534a, true); rebuilt.set(encoded, 20); header.setUint32(20 + encoded.length, binary.length, true); header.setUint32(24 + encoded.length, 0x004e4942, true); rebuilt.set(binary, 28 + encoded.length);
 assert.throws(() => readGeometry(rebuilt, 'x.glb'), /POSITION bounds/);
});
test('compact binary SPLAT preview samples records uniformly within budget', () => {
  const data = new Uint8Array(5 * 32), view = new DataView(data.buffer);
  for (let i = 0; i < 5; i++) { const o = i * 32; view.setFloat32(o, i, true); view.setFloat32(o + 4, i + 1, true); view.setFloat32(o + 8, i + 2, true); view.setUint8(o + 24, i * 40); view.setUint8(o + 25, 128); view.setUint8(o + 26, 255); }
  const g = readGeometry(data, 'x.splat', 2);
  assert.equal(g.total, 5); assert.equal(g.mode, 'points'); assert.equal(g.positions.length, 6);
  assert.deepEqual([...g.positions], [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(g.bounds, { min: [0, 1, 2], max: [3, 4, 5] });
  assert.equal(g.colors[0], 0); assert.equal(g.colors[3], Math.fround(120 / 255));
  assert.equal(readGeometry(data, 'x.splat', 1).positions.length, 3);
  assert.throws(() => readGeometry(new Uint8Array(31), 'x.splat'));
  const bad = data.slice(); new DataView(bad.buffer).setFloat32(0, NaN, true);
  assert.throws(() => readGeometry(bad, 'x.splat'), /nonfinite/);
  assert.throws(() => readGeometry(data, 'x.splat', 0), /budget/);
});

test('PLY preview validates the budget and computes sampled bounds', () => {
 const geometry = readGeometry(ply('binary_little_endian'), 'x.ply', 2);
 assert.deepEqual(geometry.bounds, { min: [0, 0, 0], max: [0, 1, 0] });
 assert.throws(() => readGeometry(ply(), 'x.ply', 0), /budget/);
 assert.throws(() => readGeometry(ply(), 'x.ply', Infinity), /budget/);
});
test('GLB reads strided positions, indices, and material color',()=>{const g=readGeometry(glb(),'x.glb');assert.equal(g.positions.length,9);assert.deepEqual([...g.indices],[0,1,2]);assert.deepEqual([...g.colors.slice(0,3)],[1,.5,.25]);});
test('PLY parses ASCII and binary color splats with deterministic budget',()=>{for(const format of ['ascii','binary_little_endian']){const g=readGeometry(ply(format),'x.ply',2);assert.equal(g.mode,'points');assert.equal(g.positions.length,6);assert.equal(g.total,3);assert.deepEqual([...g.colors],[1,0,0,0,0,1]);}});
test('PLY SH colors and malformed/unsupported geometry',()=>{const data=enc.encode('ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty float f_dc_0\nproperty float f_dc_1\nproperty float f_dc_2\nend_header\n0 0 0 0 1 -1\n');assert.deepEqual([...readGeometry(data,'x.ply').colors],[.5,.7820947766304016,.2179052084684372]);assert.throws(()=>readGeometry(enc.encode('no'),'bad.ply'));assert.throws(()=>readGeometry(enc.encode('no'),'x.gltf'));assert.throws(()=>readGeometry(enc.encode('ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nend_header\n0\n'),'x.ply'));});

test('ASCII vertex data can extend past the header scan limit', () => {
 const data = enc.encode('ply\nformat ascii 1.0\nelement vertex 12001\nproperty float x\nproperty float y\nproperty float z\nend_header\n' + '0 0 0\n'.repeat(12000) + '0 9 0\n');
 const result = readGeometry(data, 'large.ply');
 assert.equal(result.total, 12001);
 assert.deepEqual(result.bounds.max, [0, 9, 0]);
});
