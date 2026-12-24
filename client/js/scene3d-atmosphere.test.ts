"use strict";
const test=require("node:test"),assert:typeof import("node:assert/strict")=require("node:assert/strict");
const {createBoardWebGPUHarness,createWebGLRendererForPost,makePointsBundle}=require("./runtime-test-harness.ts");
function bundle(){const b=makePointsBundle(null);b.points=[];b.environment.sky={mode:"physical",sunDirection:{x:0,y:0.1,z:-1}};b.environment.haze={density:0.002,heightFalloff:0.04,sunScatter:0.25};b.environment.fogDensity=0.02;b.postEffects=[{kind:"godRays"},{kind:"bloom",mode:"mip",threshold:1.2,intensity:0.12},{kind:"toneMapping",mode:"agx",exposure:0.7},{kind:"grain"}];return b;}
type GPUUpload=import("./runtime-test-harness.ts").GPUUpload;
type ScenePostEffect=import("./runtime-test-harness.ts").ScenePostEffect;
type WebGLOp=import("./runtime-test-harness.ts").WebGLOp;
type FakeWebGLContext=import("./runtime-test-harness.ts").FakeWebGLContext;
type AtmosphereOp=Extract<WebGLOp,["atmosphereUniform",...unknown[]]>;
function support(gl:FakeWebGLContext){gl.deleteRenderbuffer ||=()=>{};gl.isEnabled=()=>false;gl.createSampler=()=>({});gl.deleteSampler=gl.samplerParameteri=gl.bindSampler=()=>{};gl.blendFuncSeparate ||=()=>{};gl.uniform4fv ||=()=>{};}
test("haze/post contracts keep browser defaults, replace flat fog, fuse shafts and preserve grain after AgX",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true}),a=h.env.context.__gosx_scene3d_api,b=bundle();
 const normalized=a.sceneAtmosphereEffects(b.postEffects,b.environment,{});assert.deepEqual([normalized[0].rays.samples,normalized[0].rays.intensity,normalized[0].rays.decay,normalized[0].rays.density,normalized[3].grain],[32,0.18,0.96,0.9,0.015]);
 const frame=a.sceneAtmosphereBundle(b,{});assert.equal(frame.environment.fogDensity,0);assert.equal(b.environment.fogDensity,0.02);
 assert.deepEqual(Array.from(frame.postEffects,(e:ScenePostEffect)=>e.kind),["atmosphere","bloom","atmosphere","atmosphere"]);assert.ok(frame.postEffects[0].haze&&frame.postEffects[0].rays);
 const off=a.sceneAtmosphereBundle(b,{atmosphereTier:"survival"});assert.equal(off.environment.fogDensity,0.02);assert.equal(off.postEffects.length,2);assert.ok(off.postEffects[1].agx);
 const zero=a.sceneAtmosphereEffects([{kind:"godRays",intensity:0},{kind:"grain",intensity:0}],{sky:{mode:"physical"},haze:{density:0}},{});assert.equal(zero.length,0);
 const clamped=a.sceneAtmosphereEffects([{kind:"godRays",intensity:3,decay:2,density:3,samples:128},{kind:"grain",intensity:1}],{sky:{mode:"physical"},haze:{}},{});assert.deepEqual([clamped[0].rays.intensity,clamped[0].rays.decay,clamped[0].rays.density,clamped[0].rays.samples,clamped[1].grain],[2,1,2,64,0.1]);assert.deepEqual([clamped[0].haze.density,clamped[0].haze.heightFalloff,clamped[0].haze.sunScatter],[0.0015,0.04,0.25]);
 const old=makePointsBundle(null);assert.equal(a.sceneAtmosphereBundle(old,{}),old);
 old.environment={optics:{enabled:true,glare:true}};assert.equal(a.sceneAtmosphereBundle(old,{}),old);
 assert.equal(a.sceneAtmosphereBundle(old,{postFXSuppressed:true}).environment.optics.glare,false,"suppression drops lens glare");assert.equal(old.environment.optics!.glare,true);
 const state=a.createSceneState({scene:{environment:{haze:{density:0.003}}}});assert.equal(state.environment.haze.density,0.003);h.renderer.dispose();
});
test("fog and haze end with the environment's tone curve, unless the author wrote a chain",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true}),a=h.env.context.__gosx_scene3d_api,fog={enabled:true,baseDensity:0.01};
 const kinds=(effects:ScenePostEffect[],env:object)=>Array.from(a.sceneAtmosphereBundle({environment:env,postEffects:effects},{}).postEffects,
  (e:ScenePostEffect)=>[e.kind,e.mode||"",Boolean(e.implicit)].join(" ").trim());
 assert.deepEqual(kinds([],{volumetricFog:fog}),["volumetricFog  false","toneMapping aces true"]);
 assert.deepEqual(kinds([],{volumetricFog:fog,haze:{density:0.002},toneMapping:"filmic"}),["atmosphere  false","volumetricFog  false","toneMapping filmic true"]);
 assert.deepEqual(kinds([{kind:"toneMapping",mode:"reinhard"}],{volumetricFog:fog}),["volumetricFog  false","toneMapping reinhard false"]);
 assert.deepEqual(kinds([{kind:"bloom"}],{volumetricFog:fog}),["volumetricFog  false","bloom  false"],"the author's chain stays as written");
 h.renderer.dispose();
});
test("WebGPU atmosphere uses reduced shafts and depth bindings, stable shader keys, and quality disposal",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true}),b=bundle();h.canvas.width=h.canvas.height=64;h.renderer.render(b,{width:64,height:64});
 const modules=h.fake.state.shaderModules.filter(m=>m.label?.startsWith("post-atmosphere:"));assert.equal(modules.length,4);assert.ok(modules.some(m=>/gosxAgX/.test(m.code)));assert.ok(modules.some(m=>/normalization/.test(m.code)));
 const shafts=h.fake.state.textures.filter(t=>t.desc.label==="gosx-sun-shafts");assert.equal(shafts.length,1);assert.equal(shafts[0].desc.size[0],32);
 const uniforms=h.fake.state.writeBufferCalls.filter(w=>w.data.length===64);assert.equal(uniforms[0].data[47],32);assert.equal(uniforms[0].data[20],Math.fround(0.002));
 const n=h.fake.state.shaderModules.length;b.camera.x+=1;h.renderer.render(b,{width:64,height:64});assert.equal(h.fake.state.shaderModules.length,n);
 h.renderer.render(b,{width:64,height:64},{qualityEnabled:true,qualityProfile:{tier:"balanced"}});assert.equal(h.fake.state.writeBufferCalls.filter(w=>w.data.length===64&&w.data[47]>0).at(-1)!.data[47],12);assert.ok(shafts[0].destroyed);assert.equal(h.fake.state.textures.filter(t=>t.desc.label==="gosx-sun-shafts").at(-1)!.desc.size[0],16);
 h.renderer.render(b,{width:64,height:64},{atmosphereTier:"survival"});assert.ok(h.fake.state.textures.filter(t=>t.desc.label==="gosx-sun-shafts").every(t=>t.destroyed));h.renderer.dispose();
});
test("WebGL grade and shafts upload uniforms, preserve shader counts while walking and dispose targets",()=>{
 const h=createWebGLRendererForPost({fresh:true}),gl=h.canvas.getContext("webgl2"),b=bundle(),sources:string[]=[];support(gl);
 gl.uniform4fv=(loc,d)=>gl.ops.push(["atmosphereUniform",loc!.name,Array.from(d)]);const shader=gl.shaderSource.bind(gl);gl.shaderSource=(s,c)=>{sources.push(c);shader(s,c);};
 h.renderer.render(b,{width:64,height:64});assert.ok(sources.some(x=>/vec3 gosxAgX/.test(x)));assert.ok(sources.some(x=>/normalization/.test(x)));const uploads=gl.ops.filter((o):o is AtmosphereOp=>o[0]==="atmosphereUniform"&&o[1]==="u_atmo[0]");assert.equal(uploads[0][2][47],32);assert.equal(uploads.length,4);
 const n=sources.length;b.camera.x++;h.renderer.render(b,{width:64,height:64});assert.equal(sources.length,n);h.renderer.render(b,{width:64,height:64},{atmosphereTier:"survival"});h.renderer.dispose();assert.ok(h.warnLog.every(x=>x.includes("RGBA8 LDR")));
});
test("sky lighting stays finite through all three sun periods and shuts shafts below the horizon",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true}),a=h.env.context.__gosx_scene3d_api;
 const identity=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
 for(const el of [6,50,-2]){const b=bundle(),r=el*Math.PI/180;b.environment.sky!.sunDirection={x:0,y:Math.sin(r),z:-Math.cos(r)};const effect=a.sceneAtmosphereEffects(b.postEffects,b.environment,{})[0],out=new Float32Array(60);a.sceneAtmospherePostUniforms(effect,{environment:b.environment,camera:{x:0,y:1.7,z:0},viewProj:identity,meta:{}},false,out);assert.ok(Array.from(out).every(Number.isFinite));if(el<0)assert.equal(out[42],0);}
 h.renderer.dispose();
});

test("god rays without a physical sky come from the first directional light",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true}),a=h.env.context.__gosx_scene3d_api;
 const lights=[{kind:"point"},{kind:"directional",color:"#ff8000",intensity:2,directionX:0,directionY:0,directionZ:1}];
 for(const sky of [undefined,{mode:"gradient"}]){
  const [effect]=a.sceneAtmosphereEffects([{kind:"godRays"}],{sky},{},lights),out=new Float32Array(60);
  a.sceneAtmospherePostUniforms(effect,{environment:{sky},camera:{x:0,y:0,z:0},viewProj:new Float32Array([1,0,0,0,0,1,0,0,0,0,-1,-1,0,0,0,0]),meta:{}},false,out);
  assert.deepEqual([out[32],out[33],out[34]].map(v=>v||0),[0,0,-1],"the sun is where the light comes from");
  assert.deepEqual([out[40],out[41],out[42]],[0.5,0.5,1],"it is visible in the middle of the picture");
  assert.ok(out[56]===2 && out[57]>0.9 && out[57]<1.1 && out[58]===0,"the shafts take the light's colour and intensity");
 }
 assert.equal(a.sceneAtmosphereEffects([{kind:"godRays"}],{},{},[{kind:"point"}]).length,0,"no sun, no shafts");
 h.renderer.dispose();
});

test("WebGPU depth sampling uses the actual MSAA target; legacy scenes allocate no atmosphere buffers",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true});h.canvas.width=h.canvas.height=64;const old=makePointsBundle(null);old.points=[];old.environment.sky={mode:"physical"};h.renderer.render(old,{width:64,height:64});assert.equal(h.fake.state.shaderModules.filter(m=>m.label?.startsWith("post-atmosphere:")).length,0);const legacy=h.fake.state.buffers.filter(b=>b.size===256).length; // Other passes also own 256-byte buffers.
 const b=bundle();b.msaaSamples=4;h.renderer.render(b,{width:64,height:64});const source=h.fake.state.shaderModules.filter(m=>m.label?.startsWith("post-atmosphere:")&&m.label.endsWith(":4"));assert.equal(source.length,2);assert.ok(source.every(m=>m.code.includes("texture_depth_multisampled_2d")&&m.code.includes("i<4")));assert.ok(h.fake.state.buffers.filter(b=>b.size===256).length>legacy,"atmosphere allocates its 16-vec4 block only when drawn");h.renderer.dispose();assert.ok(h.fake.state.buffers.filter(b=>b.size===256).every(b=>b.destroyed));
});

test("Environment.VolumetricFog lowers cleanly, works with empty postEffects, inverts viewProj, decodes hex lights, and no-ops safely on WebGL2",async()=>{
 const h=await createBoardWebGPUHarness({fresh:true}),a=h.env.context.__gosx_scene3d_api;
 assert.equal(typeof a.sceneAtmosphereInverse,"function");
 const state=a.createSceneState({scene:{environment:{volumetricFog:{enabled:true,baseDensity:0.025,anisotropy:0.7,gridDepth:64}}}});
 assert.equal(state.environment.volumetricFog.enabled,true);
 assert.equal(state.environment.specified,true);
 const fx=a.sceneAtmosphereBundle({environment:state.environment,postEffects:[{kind:"bloom"},{kind:"toneMapping",mode:"gt"}]},{});
 assert.deepEqual(Array.from(fx.postEffects,(e:ScenePostEffect)=>e.kind),["volumetricFog","bloom","toneMapping"]);
 const emptyFx=a.sceneAtmosphereBundle({environment:state.environment,postEffects:[]},{});
 assert.deepEqual(Array.from(emptyFx.postEffects,(e:ScenePostEffect)=>e.kind),["volumetricFog","toneMapping"]);

 // Empty postEffects: Environment.VolumetricFog alone must still trigger volumetrics end-to-end.
 const soloBundle=makePointsBundle(null);soloBundle.points=[];soloBundle.environment.sky={mode:"physical",sunDirection:{x:0,y:0.4,z:-1}};soloBundle.environment.volumetricFog={enabled:true,baseDensity:0.025,anisotropy:0.7,gridDepth:64};soloBundle.lights=[{kind:"spot",x:1,y:8,z:-2,directionX:0,directionY:-1,directionZ:0,color:"#ff8844",intensity:3,range:30,angle:0.6}];soloBundle.camera={x:0,y:4,z:12,target:{x:0,y:1,z:0}};soloBundle.postEffects=[];
 h.canvas.width=h.canvas.height=64;h.renderer.render(soloBundle,{width:64,height:64});
 const fParams=h.fake.state.writeBufferCalls.find(w=>w.data&&w.data.length===64);
 const fLights=h.fake.state.writeBufferCalls.find(w=>w.data&&w.data.length===64*12);
 assert.ok(fParams&&fLights,"real WebGPU bundle with empty postEffects dispatches volumetrics when Environment.VolumetricFog is enabled");
 assert.ok(Array.from(fParams.data as GPUUpload).every(Number.isFinite)&&Array.from(fLights.data as GPUUpload).every(Number.isFinite));
 assert.ok(Math.abs(fParams.data[0]!-1)>1e-3||Math.abs(fParams.data[14]!)>1e-3,"invViewProj must be real inverse of camera viewProj, not identity");
 assert.ok(fLights.data[4]!>0.99&&fLights.data[5]!<0.3&&fLights.data[5]!>0.2&&fLights.data[6]!<0.07,"hex spot light #ff8844 decodes to linear RGB");
 h.fake.state.writeBufferCalls.length=0;
 const scaledBundle=structuredClone(soloBundle);scaledBundle.computeBudgetScale=0.25;
 h.renderer.render(scaledBundle,{width:64,height:64});
 const scaledParams=h.fake.state.writeBufferCalls.find((w)=>w.data&&w.data.length===64);
 assert.ok(scaledParams&&scaledParams.data[52]!<160&&scaledParams.data[54]!<64,"computeBudgetScale<1 scales VolumetricFog froxel grid dispatch");

 const offState=a.createSceneState({scene:{environment:{volumetricFog:{enabled:false,baseDensity:0.025}}}});
 assert.equal(offState.environment.volumetricFog,null);
 const offFx=a.sceneAtmosphereBundle({environment:offState.environment,postEffects:[{kind:"bloom"}]},{});
 assert.deepEqual(Array.from(offFx.postEffects,(e:ScenePostEffect)=>e.kind),["bloom"]);
 const glH=createWebGLRendererForPost({fresh:true}),gl=glH.canvas.getContext("webgl2");support(gl);
 const glBundle=makePointsBundle(null);glBundle.points=[];glBundle.environment.volumetricFog={enabled:true,baseDensity:0.02};glBundle.postEffects=[];
 assert.doesNotThrow(()=>glH.renderer.render(glBundle,{width:64,height:64}));
 glH.renderer.dispose();h.renderer.dispose();
});
