import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectSpatial } from './spatial.mjs';

test('normalizes bounded collider, navmesh and agents', () => {
  const result=inspectSpatial({physics:{colliders:[{id:'box',type:'box',center:[0,0,0],halfExtents:[1,2,3]},{type:'sphere',center:[4,0,0],radius:1}]},navmesh:{vertices:[[0,0,0],[1,0,0],[0,0,1]],indices:[0,1,2]},agents:[{id:7,position:[0,0,0],radius:1,velocity:[1,0,0]}]});
  assert.equal(result.counts.triangles,1);assert.equal(result.counts.agents,1);assert.ok(result.segments.some(s=>s.kind==='navmesh'));assert.ok(result.segments.some(s=>s.id==='7'&&s.kind==='agent'));
  const bounded=inspectSpatial({colliders:[{type:'sphere',center:[0,0,0],radius:1}]},{maxSegments:3});assert.equal(bounded.segments.length,3);assert.equal(bounded.truncated,true);
});
test('skips malformed and nonfinite spatial records safely', () => {
  const r=inspectSpatial({colliders:[{type:'sphere',center:[0,NaN,0],radius:1},{type:'box',min:[0,0,0],max:[Infinity,1,1]}],navMesh:{vertices:[[0,0,0],[1,0,0],[0,0,1]],indices:[0,1,99]},agents:[{position:[0,0,0],radius:Infinity,velocity:[0,NaN,0]},null]});
  assert.equal(r.segments.length,0);assert.deepEqual(r.counts,{colliders:0,triangles:0,agents:0});
  assert.throws(()=>inspectSpatial({}, {maxSegments:-1}),RangeError);
});
test('supports flat navmesh coordinates and polygon faces',()=>{
 const r=inspectSpatial({navmesh:{vertices:[0,0,0,1,0,0,1,0,1,0,0,1],polygons:[[0,1,2,3]]}});
 assert.equal(r.counts.triangles,2);assert.equal(r.segments.filter(s=>s.kind==='navmesh').length,4);
});
