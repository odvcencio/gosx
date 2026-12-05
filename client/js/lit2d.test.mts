import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
function runtime(extra = ""): (code: string) => unknown {
  const context = vm.createContext({});
  for (const file of ["config", "targets", "screen-uniforms", "readback", ...extra.split(",").filter(Boolean)]) {
    const source: string = fs.readFileSync(new URL("../runtime/lit2d/" + file + ".ts", import.meta.url), "utf8");
    vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
  }
  return (code: string): unknown => vm.runInContext(code, context);
}
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("lit2d parses Go config and rejects malformed dimensions and options", () => {
  const run = runtime();
  assert.deepEqual(plain(run(`litParseConfig({width:37,height:19})`)), { width: 37, height: 19, backend: "auto", scaling: "pixel-perfect", clearColor: [0, 0, 0, 0] });
  assert.deepEqual(plain(run(`litParseConfig({width:37,height:19,backend:'webgl2',scaling:'fill',clearColor:[1,2,3,255]})`)), { width: 37, height: 19, backend: "webgl2", scaling: "fill", clearColor: [1, 2, 3, 255] });
  for (const value of ["null", "{}", "{width:0,height:2}", "{width:1.5,height:2}", "{width:'2',height:2}", "{width:Infinity,height:2}", "{width:16385,height:2}", "{width:2,height:2,backend:'webgl'}", "{width:2,height:2,scaling:'nearest'}", "{width:2,height:2,clearColor:[0,1,2]}", "{width:2,height:2,clearColor:[0,1,2,256]}"]) assert.throws(() => run("litParseConfig(" + value + ")"), /lit2d:/);
});

test("lit2d scaling agrees with ScalingTransform, including centered clipping", () => {
  const run = runtime();
  for (const [args, expected] of [
    [[320, 240, 1920, 1080, "pixel-perfect"], [4, 4, 320, 60]],
    [[320, 240, 1920, 1080, "fill"], [4.5, 4.5, 240, 0]],
    [[320, 240, 1920, 1080, "stretch"], [6, 4.5, 0, 0]],
    [[8, 4, 5, 3, "pixel-perfect"], [1, 1, -1.5, -0.5]],
    [[0, 4, 5, 3, "pixel-perfect"], [1, 1, 0, 0]],
  ]) assert.deepEqual(plain(run("litScalingTransform(..." + JSON.stringify(args) + ")")), expected);
});

test("lit2d chooses WebGPU first and falls back after adapter or device failure", async () => {
  const run = runtime();
  assert.deepEqual(plain(await run(`(async()=>{const calls=[];const result=await litChooseBackend('auto',async()=>{calls.push('gpu');return 'gpu'},async()=>{calls.push('gl');return 'gl'});return {calls,result}})()`)), { calls: ["gpu"], result: "gpu" });
  for (const fail of ["return null", "throw new Error('device rejected')"]) assert.equal(await run(`litChooseBackend('auto',async()=>{${fail}},async()=> 'gl')`), "gl");
  assert.equal(await run(`litChooseBackend('webgl2',async()=>{throw new Error('must not probe gpu')},async()=> 'gl')`), "gl");
  await assert.rejects(run(`litChooseBackend('webgpu',async()=>null,async()=>{throw new Error('must not fall back')})`), /no supported webgpu/);
  await assert.rejects(run(`litChooseBackend('auto',async()=>null,async()=>null)`), /no supported auto/);
});

test("lit2d allocator reuses targets, accounts bytes, preserves failed resizes and disposes once", () => {
  const run = runtime();
  run(`var made=0,destroyed=0;var facts={backend:'webgl2',floatTargets:true,maxTextureSize:1024,maxTextures:16,rg11b10Renderable:false};var allocator=new LitTargets({facts,createTarget(name,spec){if(spec.width===13)throw new Error('allocation failed');made++;return {...spec,name,bytes:spec.width*spec.height*LIT_FORMAT_BYTES[spec.format],destroy(){destroyed++}}}});var a=allocator.allocate('a',{width:7,height:5,format:'rgba8unorm'});`);
  assert.equal(run(`allocator.allocate('a',{width:7,height:5,format:'rgba8unorm'})===a`), true);
  assert.equal(run("allocator.bytes"), 140); assert.equal(run("made"), 1);
  assert.throws(() => run(`allocator.allocate('a',{width:13,height:5,format:'rgba8unorm'})`), /allocation failed/);
  assert.equal(run("allocator.get('a')===a"), true); assert.equal(run("destroyed"), 0);
  run(`allocator.allocate('a',{width:2,height:3,format:'rgba16float'})`);
  assert.equal(run("allocator.bytes"), 48); assert.equal(run("destroyed"), 1);
  run("allocator.dispose();allocator.dispose()"); assert.equal(run("allocator.bytes"), 0); assert.equal(run("destroyed"), 2);
  assert.throws(() => run(`allocator.allocate('a',{width:1,height:1,format:'rgba8unorm'})`), /disposed/);
});

test("lit2d allocator checks limits, float renderability, formats and sampled-only textures", () => {
  const run = runtime();
  run(`var driver={facts:{backend:'webgl2',floatTargets:false,maxTextureSize:64,maxTextures:16,rg11b10Renderable:false},createTarget(name,spec){return {...spec,name,bytes:spec.width*spec.height*LIT_FORMAT_BYTES[spec.format],destroy(){}}}};var allocator=new LitTargets(driver);`);
  for (const spec of ["{width:0,height:2,format:'rgba8unorm'}", "{width:65,height:2,format:'rgba8unorm'}", "{width:2,height:0.5,format:'rgba8unorm'}", "{width:2,height:2,format:'unknown'}", "{width:2,height:2,format:'rgba16float'}"]) assert.throws(() => run("allocator.allocate('bad'," + spec + ")"), /lit2d:/);
  assert.equal(run(`allocator.allocate('table',{width:3,height:32,format:'rgba32float',sampledOnly:true}).bytes`), 1536);
  run("driver.facts.floatTargets=true");
  assert.throws(() => run(`allocator.allocate('bloom',{width:2,height:2,format:'rg11b10ufloat'})`), /use rgba16float/);
  assert.equal(run(`allocator.allocate('depth',{width:2,height:2,format:'depth24plus'}).bytes`), 16);
});

test("lit2d screen descriptor packs context, signed values, arrays and padded matrices", () => {
  const run = runtime();
  assert.deepEqual(plain(run(`(()=>{const layout={uniformBlock:{size:128,fields:[{name:'screenSize',type:'vec2',offset:0,size:8},{name:'index',type:'int',offset:8,size:4},{name:'values',type:'float',offset:16,size:32,count:2,stride:16},{name:'matrix',type:'mat3',offset:48,size:48}],defaults:[]}};const data=new DataView(litScreenUniforms(layout,{index:-3,values:[2,4],matrix:[1,2,3,4,5,6,7,8,9]},37,19));return [data.getFloat32(0,true),data.getFloat32(4,true),data.getInt32(8,true),data.getFloat32(16,true),data.getFloat32(32,true),data.getFloat32(64,true),data.getFloat32(80,true)];})()`)), [37, 19, -3, 2, 4, 4, 7]);
});

test("lit2d host accepts ten textures when the device does, and rejects missing capacity", () => {
  const run = runtime();
  run(`var material={layout:{kind:'screen',wgsl:{group:0},textures:Array.from({length:10},(_,i)=>({name:'t'+i,dimension:'2d',wgsl:{group:0}}))}};var facts={maxTextures:16};litValidateScreen(material,facts);`);
  assert.throws(() => run(`litValidateScreen(material,{maxTextures:8})`), /texture limit/);
});

test("lit2d debug readback preserves byte, float32, half and packed-float storage", () => {
  const run = runtime();
  assert.deepEqual(plain(run(`Array.from(litPackReadback('rg8unorm',new Uint8Array([3,7,11,255,1,2,3,255])))`)), [3, 7, 1, 2]);
  assert.deepEqual(plain(run(`Array.from(litPackReadback('rgba16float',new Float32Array([1,0.5,-2,0])))`)), [0, 60, 0, 56, 0, 192, 0, 0]);
  assert.equal(run(`new DataView(litPackReadback('r32float',new Float32Array([1.25,0,0,1])).buffer).getFloat32(0,true)`), 1.25);
  assert.equal(run(`new DataView(litPackReadback('rg11b10ufloat',new Float32Array([1,1,1,1])).buffer).getUint32(0,true)`), (15 << 6) | (15 << 17) | (15 << 27));
});

test("lit2d WebGPU reuses Scene3D's device and strips padded BGRA readback rows", async () => {
  const run = runtime("gpu");
  run(`var requested=0,destroyed=0,configured=0,bufferSize=0;
    var device={features:new Set(),limits:{maxTextureDimension2D:4096,maxSampledTexturesPerShaderStage:16},lost:new Promise(()=>{}),
      queue:{submit(){}},destroy(){destroyed++},
      createBuffer(spec){bufferSize=spec.size;const bytes=new Uint8Array(spec.size);for(let y=0;y<2;y++)for(let x=0;x<3;x++)bytes.set([x+1,y+2,200,255],y*256+x*4);return {async mapAsync(){},getMappedRange(){return bytes.buffer},unmap(){},destroy(){}}},
      createCommandEncoder(){return {copyTextureToBuffer(){},finish(){return {}}}}};
    var window={__gosx_scene3d_webgpu_probe_ready:async()=>true,__gosx_scene3d_webgpu_probe:()=>({ready:true,device})};
    var navigator={gpu:{async requestAdapter(){requested++;throw new Error('must reuse probe')},getPreferredCanvasFormat:()=> 'bgra8unorm'}};
    var canvas={width:3,height:2,getContext:()=>({configure(){configured++},unconfigure(){},getCurrentTexture:()=>({})})};
    var driver;`);
  await run("(async()=>{driver=await litCreateWebGPU(canvas)})()");
  assert.equal(run("requested"), 0); assert.equal(run("configured"), 1);
  assert.deepEqual(Array.from(await run("driver.capture(null)") as Uint8Array), [200, 2, 1, 255, 200, 2, 2, 255, 200, 2, 3, 255, 200, 3, 1, 255, 200, 3, 2, 255, 200, 3, 3, 255]);
  assert.equal(run("bufferSize"), 512);
  run("driver.dispose()"); assert.equal(run("destroyed"), 0, "shared Scene3D device must outlive this mount");
});

test("lit2d shipped sources are confined to their optional chunk", () => {
  const manifest: { chunks: { name: string; sources: string[]; buildOnly?: boolean }[] } = JSON.parse(fs.readFileSync(new URL("./bootstrap-src/chunks.json", import.meta.url), "utf8"));
  assert.ok(manifest.chunks.some(chunk => chunk.name === "bootstrap-feature-lit2d.js"));
  for (const chunk of manifest.chunks) {
    if (chunk.sources.some(source => source.includes("/lit2d/"))) assert.equal(chunk.name, "bootstrap-feature-lit2d.js");
  }
  assert.doesNotMatch(fs.readFileSync(new URL("./bootstrap.js", import.meta.url), "utf8"), /lit2d:/);
  assert.equal(manifest.chunks.find(chunk => chunk.name === "bootstrap-feature-lit2d.js")?.buildOnly, true, "the lit2d chunk is compiled on demand, never committed");
  assert.equal(fs.existsSync(new URL("./bootstrap-feature-lit2d.js", import.meta.url)), false);
  // The compiled chunk's notice is checked by internal/runtimebundle TestLit2DNoticeSurvivesMinification.
  assert.match(fs.readFileSync(new URL("../runtime/lit2d/materials.ts", import.meta.url), "utf8"), /MIT License, Copyright \(c\) 2026 Shikhar\. See THIRD_PARTY_NOTICES\.md\./);
});
