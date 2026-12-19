// Read the production shadow atlas with the renderer's own uniform buffer.
// Each radial distance is distinct so swapping cube faces fails the check.
import assert from "node:assert/strict";
import { openSceneBrowser, software } from "./scene3d-browser.mts";
import { serveScene, waitForScene } from "./scene3d-test-route.mts";

const origin = "http://localhost";
const directions = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
const distances = directions.map((_,i)=>1+i*.55);
const browser = await openSceneBrowser();
try {
  const context = await browser.newContext({ viewport: { width: 480, height: 360 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error)=>errors.push(e.message));
    const diagnostics: string[] = [];
    page.on("console", (msg:any) => {
      if (["warning","error"].includes(msg.type()) && diagnostics.length < 10) diagnostics.push(msg.text().slice(0,480));
    });
    await page.addInitScript(() => {
      const w = window as any, proto=w.GPUDevice?.prototype;
      if (!proto) return;
      const refs:any = w.atlasRefs={ errors:[] };
      const pop = proto.popErrorScope;
      proto.popErrorScope = function() {
        const outcome = pop.call(this);
        outcome.then((error:any) => { if (error && refs.errors.length < 8) refs.errors.push(error.message); },()=>{});
        return outcome;
      };
      const createTexture=proto.createTexture, createBuffer=proto.createBuffer;
      proto.createTexture=function(desc:any) {
        const tex=createTexture.call(this,desc);
        if(desc.label==="gosx-shadow-atlas") {
          refs.tex=tex;refs.device=this;
          this.addEventListener("uncapturederror",(e:any)=>refs.errors.push(e.error.message));
        }
        return tex;
      };
      proto.createBuffer=function(desc:any) {
        const b=createBuffer.call(this,desc);
        if(desc.label==="gosx-shadow-atlas-uniforms") refs.uniforms=b;
        return b;
      };
    });
    await serveScene(page,origin,"/point",{
      width:480,height:360,shadowAtlas:true,shadowAtlasSize:512,shadowAtlasMaxPixels:512*512,
      camera:{x:0,y:0,z:10,fov:65,near:.05,far:30},
      lights:[{id:"point",kind:"point",x:0,y:0,z:0,range:10,intensity:18,color:"#ffffff",
        castShadow:true,shadowSize:128,shadowBias:.0001}],
      objects:directions.map(([x,y,z],i)=>({
        id:"caster-"+i,kind:"box",color:"#c9976c",size:.3,doubleSided:true,
        x:x*distances[i],y:y*distances[i],z:z*distances[i],
        material:"standard",roughness:.55,castShadow:true,receiveShadow:true,
      })),
    });
    await page.goto(origin+"/point");
    const adapter=await waitForScene(page);
    if (adapter.renderer !== "webgpu") {
      const details = await page.evaluate(()=> {
        const w = window as any, mount = document.getElementById("scene");
        return { errors: w.atlasRefs?.errors, atlas:!!w.atlasRefs?.tex, attributes: [...(mount?.attributes||[])]
          .filter(a=>/error|fail|fallback|reason/i.test(a.name)).map(a=>[a.name,a.value]) };
      });
      throw new Error("Point shadows failed on WebGPU " + JSON.stringify({adapter,details,errors,diagnostics}));
    }
    assert.ok(!adapter.fallback);
    if(!software) {
      assert.ok(adapter.name);
      assert.doesNotMatch(adapter.name,/swiftshader|software|llvmpipe/i);
    }
    const result=await page.evaluate(async()=>{
      const w=window as any, refs=w.atlasRefs;
      if(!refs?.tex||!refs.uniforms) {
        const m=(document.getElementById("scene") as any),s=m.__gosxScene3DState;
        throw new Error("No active point atlas "+JSON.stringify({atlas:s?.shadowAtlas,size:s?.shadowAtlasSize,lights:[...s.lights.values()].map((l:any)=>[l.kind,l.castShadow,l.shadowSize]),tex:!!refs?.tex,uniforms:!!refs?.uniforms,props:Object.keys(s).filter(k=>k.includes("hadow"))}));
      }
      const {device,tex,uniforms,errors}=refs;
      await device.queue.onSubmittedWorkDone();
      device.pushErrorScope("validation");
      const shader=device.createShaderModule({code:`
        @group(0) @binding(0) var atlas: texture_depth_2d;
        @group(0) @binding(1) var<uniform> params: array<vec4f,417>;
        @group(0) @binding(2) var<storage,read_write> pixels: array<vec4f>;
        @compute @workgroup_size(6)
        fn main(@builtin(local_invocation_index) i: u32) {
          let rect=params[37u+6u*i];
          let size=vec2f(textureDimensions(atlas));
          let center=vec2i(size*(rect.xy+.5*rect.zw));
          let corner=vec2i(size*(rect.xy+.08*rect.zw));
          pixels[i]=vec4f(textureLoad(atlas,center,0),textureLoad(atlas,corner,0),rect.xy);
          if (i==0u) {
            pixels[6]=vec4f(vec2f(bitcast<vec2u>(params[0].xy)),vec2f(bitcast<vec2u>(params[1].yw)));
          }
        }`});
      const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:shader,entryPoint:"main"}});
      const u=w.GPUBufferUsage;
      const data=device.createBuffer({size:112,usage:u.STORAGE|u.COPY_SRC});
      const read=device.createBuffer({size:112,usage:u.MAP_READ|u.COPY_DST});
      try {
        const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
          {binding:0,resource:tex.createView({dimension:"2d"})},
          {binding:1,resource:{buffer:uniforms}},{binding:2,resource:{buffer:data}},
        ]});
        const encoder=device.createCommandEncoder(),pass=encoder.beginComputePass();
        pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(1);pass.end();
        encoder.copyBufferToBuffer(data,0,read,0,112);device.queue.submit([encoder.finish()]);
        const err=await device.popErrorScope();
        if(err)throw new Error(err.message);
        await read.mapAsync(w.GPUMapMode.READ);
        const values=Array.from(new Float32Array(read.getMappedRange()));
        read.unmap();
        return {values,size:tex.width,errors};
      } finally {data.destroy();read.destroy();}
    });
    assert.deepEqual([...errors,...result.errors],[]);
    assert.deepEqual(result.values.slice(24),[1,6,6,2],"one point light, six tiles");
    const centers=distances.map((distance,i)=>{
      const [center,corner]=result.values.slice(4*i,4*i+2);
      const z=1/(10-9.9*center);
      assert.ok(Math.abs(z-distance)<.2,`face ${i} got ${z} for ${distance}: ${JSON.stringify(result)}`);
      assert.equal(corner,1,"invalid clear depth on face "+i);
      return z;
    });
    assert.equal(new Set(distances.map((_,i)=>result.values.slice(4*i+2,4*i+4).join())).size,6);
    console.log(JSON.stringify({adapter,software,size:result.size,distances,centers}));
  } finally {await context.close();}
} finally {await browser.close();}
