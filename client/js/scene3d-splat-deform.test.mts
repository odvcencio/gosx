import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGaussianTetCage, buildSharedTetCageMeshData, pickTetCageRay, deformGaussiansByTetCageCPU, deformGaussiansByTetCageRenderCPU, SplatDeformWebGPUPass, SPLAT_DEFORM_TET_WGSL, ElasticTetCageSolver } from '../runtime/scene3d/splat-deform.ts';
import type { ParsedSplatCloud } from '../runtime/scene3d/splat-ply.ts';
import { checkGPUBindings } from "./webgpu-binding-check.mts";

function cloud(): ParsedSplatCloud {
  return {count:1,positions:new Float32Array([0,0,0]),scales:new Float32Array([1,1,1]),quats:new Float32Array([1,0,0,0]),colors:new Float32Array([1,1,1]),opacities:new Float32Array([1]),shRest:null,shBands:0,center:[0,0,0],radius:0};
}
function live(cage:ReturnType<typeof buildGaussianTetCage>, fn:(x:number,y:number,z:number)=>number[]):Float32Array {
  const out=cage.vertices.slice(); for(let i=0;i<out.length;i+=3)out.set(fn(cage.vertices[i],cage.vertices[i+1],cage.vertices[i+2]),i); return out;
}
test('tet cage has 12B XYZ nodes, positive tets, and shared mesh data',()=>{
  const cage=buildGaussianTetCage(cloud(),2);
  assert.equal(cage.vertices.length,3*(2+1)**3);
  const shared=buildSharedTetCageMeshData(cloud(),2);
  assert.deepEqual(Array.from(shared.meshData.positions),Array.from(cage.vertices));
  assert.deepEqual(Array.from(shared.meshData.tetV),Array.from(cage.indices));
  assert.equal(shared.meshData.tetDmInv.length,cage.indices.length/4*9);
  assert.equal(cage.invDm.byteLength,cage.indices.length/4*48);
  for(let t=0;t<cage.indices.length/4;t++){const offset=t*48; for(const stride of [0,16,32,48]) assert.equal((cage.invDm.byteOffset+offset+stride)%16,0,'invDm vec4 stride is 16-byte aligned');}
  for(let i=0;i<cage.indices.length;i+=4){const ids=Array.from(cage.indices.slice(i,i+4)),p=ids.map(id=>Array.from(cage.vertices.slice(id*3,id*3+3))),a=p[1]!.map((v,k)=>v-p[0]![k]!),b=p[2]!.map((v,k)=>v-p[0]![k]!),c=p[3]!.map((v,k)=>v-p[0]![k]!); const det=a[0]!*(b[1]!*c[2]!-b[2]!*c[1]!)-b[0]!*(a[1]!*c[2]!-a[2]!*c[1]!)+c[0]!*(a[1]!*b[2]!-a[2]!*b[1]!); assert.ok(det>0);}
});
test('CPU reference remains rigid-rotation stable and WGSL has 64B splat output',()=>{
  const cage=buildGaussianTetCage(cloud(),2), result=deformGaussiansByTetCageCPU(cage,live(cage,(x,y,z)=>[-y+3,x-2,z+4]));
  assert.ok(Math.hypot(result.positions[0]!-3,result.positions[1]!+2,result.positions[2]!-4)<1e-4);
  assert.equal(deformGaussiansByTetCageRenderCPU(cage,cage.vertices).byteLength,64);
  const render=deformGaussiansByTetCageRenderCPU(cage,cage.vertices); assert.deepEqual(Array.from(render.slice(12,16)),[1,1,1,1]); assert.equal(render[15],1,'CPU render color.a is one');
  assert.match(SPLAT_DEFORM_TET_WGSL,/array<f32>/); assert.match(SPLAT_DEFORM_TET_WGSL,/struct RenderSplat \{ positionOpacity: vec4<f32>, scale: vec4<f32>, rotation: vec4<f32>, color: vec4<f32> \}/);
});
test('inverted tet deformation remains finite',()=>{
  const cage=buildGaussianTetCage(cloud(),2), inverted=cage.vertices.slice();
  for(let i=0;i<inverted.length;i+=3) inverted[i]=-inverted[i];
  const result=deformGaussiansByTetCageCPU(cage,inverted);
  assert.ok([...result.positions,...result.scales,...result.rotations].every(Number.isFinite));
});
test('ray picker finds cage hit',()=>{
  const cage=buildGaussianTetCage(cloud(),2), hit=pickTetCageRay(cage,cage.vertices,[0,0,3],[0,0,-1]);
  assert.equal(hit.hit,true); assert.ok(hit.t>0); assert.ok(hit.tetIndex>=0); assert.equal(hit.nearestVertices.length,4);
});
test('elastic cage responds to poke and bounce, then reset restores rest state',()=>{
  const cage=buildGaussianTetCage(cloud(),3), solver=new ElasticTetCageSolver(cage,{youngsModulus:700,floorY:-1});
  solver.impulse([0,0,0],[0,-2,0],2); assert.equal(solver.isAnimating(),true);
  const before=solver.positions.slice(); solver.step(1/60); assert.notDeepEqual(Array.from(solver.positions),Array.from(before));
  solver.bounce(); assert.equal(solver.isAnimating(),true);
  solver.reset(); assert.equal(solver.isAnimating(),false); assert.deepEqual(Array.from(solver.positions),Array.from(cage.vertices));
});

test('persistent output buffer is reused and sized for a 64B splat',()=>{
  let dispatch=0,uploads=0; const buffers:any[]=[],writes:any[]=[]; const buffer=(desc:any)=>{const b={desc,destroy(){}};buffers.push(b);return b;}; const device=checkGPUBindings({createBuffer:buffer,queue:{writeBuffer(_buffer:any,_offset:number,data:any){uploads++;writes.push(data);}},createShaderModule:()=>({}),createBindGroupLayout:()=>({}),createPipelineLayout:()=>({}),createComputePipeline:()=>({}),createBindGroup:()=>({})});
  const pass=new SplatDeformWebGPUPass(device,buildGaussianTetCage(cloud(),2)); assert.equal(pass.outputBuffer.desc.size,64); const output=pass.outputBuffer; const restBufferData=writes[2] as ArrayBuffer; assert.equal(new DataView(restBufferData).getFloat32(76,true),1,'WebGPU rest color.a is one'); const encoder={beginComputePass:()=>({setPipeline(){},setBindGroup(){},dispatchWorkgroups(n:number){dispatch=n;},end(){}})};
  assert.equal(pass.dispatch(encoder,buffer({})),output); assert.equal(pass.dispatch(encoder,buffer({})),output); assert.equal(dispatch,1); assert.equal(uploads,4); pass.dispose();
});
