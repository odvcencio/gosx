import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { Lit2DFrame } from "../runtime/lit2d/wire.mts";
import { readBuilt } from "./built-runtime.mts";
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

test("lit2d frame reader agrees with wire.mts on the Go fixtures and rejects damaged frames", () => {
  const run = runtime("frame");
  for (const name of ["frame-v1.bin", "empty-v1.bin"]) {
    const bytes: Uint8Array = fs.readFileSync(new URL("../../render/lit2d/testdata/" + name, import.meta.url));
    const full = new Lit2DFrame(bytes);
    const view = plain(run(`litReadFrame(new Uint8Array(${JSON.stringify(Array.from(bytes))}))`)) as { index: number; shake: number[]; skyClass: number; classes: { kind: number; z: number; anchor: number[]; remainder: number[] }[]; uiRect: unknown; ui: Record<string, number> };
    assert.equal(view.index, full.header.index);
    assert.deepEqual(view.shake, full.header.shake);
    assert.equal(view.skyClass, full.header.skyClass);
    assert.deepEqual(view.uiRect, full.header.uiRect);
    assert.equal(Object.keys(view.ui).length, full.ui.length);
    assert.equal(view.classes.length, full.header.classCount);
    view.classes.forEach((c, i) => { const w = full.scrollClass(i); assert.deepEqual([c.kind, c.z, c.anchor, c.remainder], [w.kind, w.z, [...w.anchor], [...w.remainder]]); });
  }
  const good: number[] = Array.from(fs.readFileSync(new URL("../../render/lit2d/testdata/frame-v1.bin", import.meta.url)));
  for (const [offset, value] of [[0, 0], [4, 2], [8, 7], [53, 0], [53, 9], [54, 3], [60 + 6 * 4, 1]] as const) {
    const bad = good.slice(); bad[offset] = value;
    assert.throws(() => run(`litReadFrame(new Uint8Array(${JSON.stringify(bad)}))`), /lit2d:/, "offset " + offset);
  }
  assert.throws(() => run(`litReadFrame(new Uint8Array(${JSON.stringify(good.slice(0, 200))}))`), /lit2d:/);
});

function unlitHarness(): (code: string) => unknown {
  const run = runtime("frame,unlit");
  run(`var runs=[],uploads=[],rects=[];
    var driver={facts:{backend:'webgl2',floatTargets:true,maxTextureSize:1024,maxTextures:16,rg11b10Renderable:false},
      createTarget(name,spec){return {...spec,name,bytes:spec.width*spec.height*LIT_FORMAT_BYTES[spec.format],destroy(){}}},
      upload(t,b){uploads.push([t.name,b.length])},uploadRect(t,b,x,y,w,h){rects.push([t.name,x,y,w,h,b.length])},
      async run(m,t,i,u){runs.push({material:m.name,target:t&&t.name,inputs:Object.fromEntries(Object.entries(i).map(([k,v])=>[k,v.name])),uniforms:u})}};
    var targets=new LitTargets(driver);var config={width:37,height:19,backend:'auto',scaling:'pixel-perfect',clearColor:[0,0,0,0]};
    var ctx={driver,targets,config,material:name=>({name})};var state=litNewUnlit();
    function palette(size,extra){const side=litAtlasSide(size).side;return {size,atlas:new Uint8Array(side*side*4),paletteRow:new Uint8Array(1024),thresholds:Array(16).fill(255),bayer:Array.from({length:16},(_,i)=>i),...extra}}`);
  return run;
}

test("lit2d unlit palette upload validates tables and sorts exact-colour overrides", () => {
  const run = unlitHarness();
  run(`litUnlitSetPalette(ctx,state,palette(8,{overrides:[{rgb:0x303030,color:0x010203},{rgb:0x000001,color:0x040506}]}))`);
  assert.deepEqual(plain(run("uploads")), [["lutAtlas", 24 * 24 * 4], ["paletteRow", 1024], ["snapOverrides", 2 * 2 * 4]]);
  assert.deepEqual(plain(run("state.palette")), { size: 8, tilesPerRow: 3, thresholds: Array(16).fill(255), bayer: Array.from({ length: 16 }, (_, i) => i), overrideCount: 2 });
  assert.equal(run("targets.get('final').width"), 39); assert.equal(run("targets.get('ui').height"), 19);
  for (const bad of ["{size:1}", "{atlas:new Uint8Array(4)}", "{paletteRow:new Uint8Array(4)}", "{thresholds:[1]}", "{thresholds:Array(16).fill(256)}", "{bayer:Array(16).fill(16)}", "{overrides:[{rgb:-1,color:0}]}", "{overrides:Array.from({length:4097},(_,i)=>({rgb:i,color:0}))}"]) {
    assert.throws(() => run(`litUnlitSetPalette(ctx,state,palette(8,${bad}))`), /lit2d:/, bad);
  }
});

test("lit2d unlit submit runs grade, then snap, uploads only the UI rectangle and needs a palette", async () => {
  const run = unlitHarness();
  const fixture: number[] = Array.from(fs.readFileSync(new URL("../../render/lit2d/testdata/frame-v1.bin", import.meta.url)));
  await assert.rejects(run(`litUnlitSubmit(ctx,state,litReadFrame(new Uint8Array(${JSON.stringify(fixture)})))`), /palette not set/);
  run(`litUnlitSetPalette(ctx,state,palette(8));litUnlitSetGrade(state,{contrast:1.5})`);
  await run(`litUnlitSubmit(ctx,state,litReadFrame(new Uint8Array(${JSON.stringify(fixture)})))`);
  assert.deepEqual(plain(run("rects")), [["ui", 2, 3, 2, 2, 16]]);
  const runs = plain(run("runs")) as { material: string; target: string; inputs: Record<string, string>; uniforms: Record<string, unknown> }[];
  assert.deepEqual(runs.map(r => [r.material, r.target]), [["grade", "preSnap"], ["snap", "final"]]);
  assert.deepEqual(runs[0]!.inputs, { albedo: "gAlbedo", aux: "gAux" });
  // Fixture: class 0 world, class 1 parallax (z 0.75), class 2 screen-fixed; sky class 1.
  assert.deepEqual(runs[0]!.uniforms, { contrast: 1.5, saturation: 1, classZ: [-10, 0, 0, 0, 0.75, 0, 0, 0, -10, 0, 0, 0, -10, 0, 0, 0, -10, 0, 0, 0, -10, 0, 0, 0, -10, 0, 0, 0, -10, 0, 0, 0], classCount: 3, worldClass: 0, skyClass: 1, tolerance: 0.045 });
  assert.deepEqual(runs[1]!.uniforms.anchors, [2, 0, 0, 0, 3, 2, 0, 0, ...Array(24).fill(0)]);
  assert.equal((runs[1]!.uniforms.thresholds as number[]).length, 64); assert.equal((runs[1]!.uniforms.bayer as number[]).length, 64);
  assert.deepEqual((runs[1]!.uniforms.bayer as number[]).slice(0, 12), [0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]);
  assert.deepEqual(Object.keys(runs[1]!.inputs), ["preSnap", "lut", "palette", "overrides"]);
  assert.throws(() => run(`litUnlitSetGrade(state,{contrast:-1})`), /invalid grade/);
  const big: number[] = fixture.slice(); // UI rectangle outside a 1 x 1 view
  run(`config.width=1;config.height=1`);
  await assert.rejects(run(`litUnlitSubmit(ctx,state,litReadFrame(new Uint8Array(${JSON.stringify(big)})))`), /outside the view/);
});

test("lit2d present rounds shifts to whole device pixels at an integer scale only", () => {
  const run = unlitHarness();
  run(`var frame={shake:[0.3,-0.3],classes:[{kind:0,remainder:[0.25,0.5]},{kind:1,remainder:[0.3,0.9]}]}`);
  const crisp = plain(run(`litPresentUniforms(frame,[4,4,10,20],[0,0,0,0])`)) as { shifts: number[]; shake: number[]; classCount: number; worldClass: number };
  assert.deepEqual([...crisp.shifts.slice(0, 2), ...crisp.shifts.slice(4, 6)], [0.25, 0.5, 0.25, 1]); // 0.3 * 4 = 1.2 -> 1 px; 0.9 * 4 = 3.6 -> 4 px
  assert.deepEqual(crisp.shake, [0.25, -0.25]);
  assert.equal(crisp.classCount, 2); assert.equal(crisp.worldClass, 0);
  assert.deepEqual((() => { const s = (plain(run(`litPresentUniforms(frame,[4.5,4.5,0,0],[0,0,0,0])`)) as { shifts: number[] }).shifts; return [s[0], s[1], s[4], s[5]]; })(), [0.25, 0.5, 0.3, 0.9]);
});

test("lit2d shipped sources are confined to their optional chunk", () => {
  const manifest: { chunks: { name: string; sources: string[] }[] } = JSON.parse(fs.readFileSync(new URL("./bootstrap-src/chunks.json", import.meta.url), "utf8"));
  assert.ok(manifest.chunks.some(chunk => chunk.name === "bootstrap-feature-lit2d.js"));
  for (const chunk of manifest.chunks) {
    if (chunk.sources.some(source => source.includes("/lit2d/"))) assert.equal(chunk.name, "bootstrap-feature-lit2d.js");
  }
  assert.doesNotMatch(readBuilt("bootstrap.js"), /lit2d:/);
  assert.equal(fs.existsSync(new URL("./bootstrap-feature-lit2d.js", import.meta.url)), false, "no bundle is committed under client/js");
  assert.match(readBuilt("bootstrap-feature-lit2d.js"), /MIT License, Copyright \(c\) 2026 Shikhar\. See THIRD_PARTY_NOTICES\.md\./);
});

test("lit2d WebGL2 depth-write-only passes enable depth testing with ALWAYS", async () => {
  const run = runtime("webgl2");
  const result = plain(await run(`(async () => {
    const calls = [];
    const constants = new Map();
    let nextConst = 1000;
    const constant = (name) => { if (!constants.has(name)) constants.set(name, nextConst++); return constants.get(name); };
    const generic = new Map();
    const methods = {
      getExtension: () => null,
      getParameter: (name) => name === constant("MAX_TEXTURE_SIZE") ? 4096 : 16,
      createSampler: () => ({}),
      createShader: () => ({}),
      createProgram: () => ({}),
      createTexture: () => ({}),
      createFramebuffer: () => ({}),
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getError: () => constant("NO_ERROR"),
      checkFramebufferStatus: () => constant("FRAMEBUFFER_COMPLETE"),
    };
    const gl = new Proxy({}, { get(t, p) {
      if (p in methods) return methods[p];
      if (typeof p !== "string") return undefined;
      if (/^[A-Z0-9_]+$/.test(p)) return constant(p);
      if (!generic.has(p)) generic.set(p, (...args) => { calls.push([p, ...args]); });
      return generic.get(p);
    }});
    const canvas = { width: 2, height: 2, getContext: () => gl };
    const driver = litCreateWebGL2(canvas);
    const material = (pipeline) => ({ vertex: "void main(){}", fragment: "void main(){}", layout: { kind: "screen", wgsl: { group: 0 }, textures: [], pipeline, uniformBlock: { size: 16, fields: [] } } });
    const target = { width: 2, height: 2, format: "rgba8unorm", framebuffer: {} };
    const depth = { width: 2, height: 2, format: "depth24plus", glTexture: {} };
    await driver.run(material({ depthWrite: true, depthTest: false, blend: "opaque" }), target, {}, {}, depth);
    const writeOnlyFuncs = calls.filter(c => c[0] === "depthFunc").map(c => c[1]);
    const writeOnlyEnabled = calls.filter(c => c[0] === "enable").map(c => c[1]);
    calls.length = 0;
    await driver.run(material({ depthWrite: false, depthTest: true, blend: "opaque" }), target, {}, {}, depth);
    const testedFuncs = calls.filter(c => c[0] === "depthFunc").map(c => c[1]);
    return { writeOnlyFuncs, writeOnlyEnabled, testedFuncs, depthTest: constant("DEPTH_TEST"), always: constant("ALWAYS"), lequal: constant("LEQUAL") };
  })()`)) as { writeOnlyFuncs: number[]; writeOnlyEnabled: number[]; testedFuncs: number[]; depthTest: number; always: number; lequal: number };
  assert.deepEqual(result.writeOnlyFuncs, [result.always], "depth-write-only pass must use ALWAYS so its writes land");
  assert.ok(result.writeOnlyEnabled.includes(result.depthTest), "depth-write-only pass must enable DEPTH_TEST");
  assert.deepEqual(result.testedFuncs, [result.lequal], "tested pass keeps LEQUAL");
});
