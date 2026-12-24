"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const {FakeWebGLContext,createContext,installManualRAF,runScript,flushAsyncWork,bootstrapRuntimeSource,freshFeatureBundleSource,installManualTimers} = require("./runtime-test-harness.ts");
type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeEvent = import("./runtime-test-harness.ts").FakeEvent;
type SceneHandle = import("./runtime-test-harness.ts").SceneHandle;
interface LifecycleOptions { parallel?: boolean; reduced?: boolean; tier?: string; reject?(source: string): boolean }

function water(paused=false) {
 const entry: Record<string, unknown> = {id:"tide",resolution:16,surfaceResolution:4,seedDrops:0,activeObject:"None",objectKind:"none",renderPool:false,paused};
 for (const name of ["simulation","normal","pool","surface"]) {
  entry[name+"VertexGLES"] = "void main() {}";
  entry[name+"FragmentGLES"] = `void main() { /* ${name}-program */ }`;
 }
 return entry;
}
function harness(options: LifecycleOptions={}) {
 let complete = !options.parallel;
 const contexts: InstanceType<typeof FakeWebGLContext>[]=[];
 const env=createContext({disableCanvas2D:true,prefersReducedMotion:options.reduced,createWebGL2Context() {
  const gl=new FakeWebGLContext(); contexts.push(gl);
  gl.createSampler=()=>({});gl.samplerParameteri=()=>{};gl.bindSampler=()=>{};gl.deleteSampler=()=>{};
  gl.HALF_FLOAT=0x140b; gl.FRAMEBUFFER_COMPLETE=0x8cd5; gl.checkFramebufferStatus=()=>gl.FRAMEBUFFER_COMPLETE;
  const extension=gl.getExtension.bind(gl), parameter=gl.getProgramParameter.bind(gl);
  gl.getExtension=name=>name==="KHR_parallel_shader_compile" && options.parallel ? {COMPLETION_STATUS_KHR:91}
   : ["EXT_color_buffer_float","OES_texture_float_linear"].includes(name) ? {} : extension(name);
  gl.getProgramParameter=(program,p)=>p===91 ? complete : p===gl.LINK_STATUS && options.reject && options.reject(gl.programShaderSources(program)) ? false : parameter(program,p);
  return gl;
 }});
 env.context.WebGL2RenderingContext=FakeWebGLContext; env.context.Event=Event;
 const create=env.document.createElement.bind(env.document);
 env.document.createElement=tag=>{
  const element=create(tag);
  if(tag==="canvas") {
   const dispatch=element.dispatchEvent.bind(element), get=element.getContext.bind(element);
   element.dispatchEvent=e=>{const result=dispatch(e);if(e.bubbles && element.parentNode) (element.parentNode as FakeElement).dispatchEvent(e);return result;};
   element.getContext=((...args: Parameters<typeof get>)=>{const gl=get(...args);if(gl instanceof FakeWebGLContext) gl.canvas=element;return gl;}) as FakeElement["getContext"];
  }
  return element;
 };
 const timers=installManualTimers(env.context),raf=installManualRAF(env.context);
 runScript(bootstrapRuntimeSource,env.context,"bootstrap-runtime.js");
 let factory!: (context: object) => Promise<SceneHandle>; const register=env.context.__gosx_register_engine_factory;
 env.context.__gosx_register_engine_factory=(name: string,value: typeof factory)=>{if(name==="GoSXScene3D") factory=value;register(name,value);};
 for(const name of ["scene3d","scene3d-webgl","scene3d-webgl-ocean"]) runScript(freshFeatureBundleSource(name),env.context,name+".js");
 env.context.__gosx_scene3d_webgl_api.prepareScenePBRInitialRenderer=null;
 const mount=env.document.createElement("div"); env.document.body.appendChild(mount);
 let frame=0;
 async function advance(count=8) {for(let i=0;i<count;i++){timers.runDelay(0);timers.runDelay(16);await flushAsyncWork();raf.flush(++frame*16);}}
 async function start(scene: object) {const pending=factory({mount,emit(){},props:{capabilityTier:options.tier,preferWebGL:true,width:320,height:180,forceWebGL:true,scene:{objects:[],...scene}}});await advance();return pending;}
 return {env,contexts,mount,raf,timers,factory,start,advance,setComplete(){complete=true;}};
}

test("adding an ocean through a mounted water command draws its grid",async t=>{
 const h=harness(), controller=await h.start({waterSystems:[water()]});t.after(()=>controller.dispose());
 assert.notEqual(h.mount.getAttribute("data-gosx-scene3d-ocean"),"surface");
 await controller.applyCommands([{kind:13,data:{environment:{ocean:{}},shape:"sceneIR"}}]);await h.advance();
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-ocean"),"surface");
 assert.ok(h.contexts.some(gl=>gl.ops.some(op=>op[0]==="drawArrays" && op[3]>=96*128*6)),"live ocean grid reaches drawing");
});

test("paused water leaves an active ocean scheduled",async t=>{
 const h=harness(), c=await h.start({waterSystems:[water(true)],environment:{ocean:{}}});t.after(()=>c.dispose());
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),"true");
 assert.notEqual(h.mount.getAttribute("data-gosx-scene3d-render-loop-reason"),"water-paused");
});

test("cloud-only mounts animate, pause, resume, and respect reduced motion",async t=>{
 for(const reduced of [false,true]) {
  const h=harness({reduced}),c=await h.start({environment:{sky:{mode:"physical",clouds:{coverage:0.45,speed:8}}}});t.after(()=>c.dispose());
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),String(!reduced));
  c.setAnimationClock({timeSeconds:1,paused:true});await h.advance();
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),"false");
  c.setAnimationClock({timeSeconds:1,paused:false});await h.advance();
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),String(!reduced));

 }
});

for(const failure of ["surface","world"]) test(`${failure} shader rejection in mounted water stops with an explicit unsupported state`,async t=>{
 const h=harness({parallel:true,reject:(source: string)=>failure==="surface" ? source.includes("surface-program") : source.includes("u_normalUVScale") && !source.includes("a_instanceMatrix")});
 const c=await h.start({waterSystems:[water()],environment:failure==="world" ? {ocean:{}} : {}});t.after(()=>c.dispose());
 h.setComplete();await h.advance(16);
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-backend"),"unsupported");
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-ready"),"false");
 assert.match(h.mount.getAttribute("data-gosx-scene3d-renderer-fallback")!,/shader-failed/);
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),"false");
 const count=h.contexts.length;await h.advance(20);assert.equal(h.contexts.length,count,"failure does not repeatedly recreate the renderer");
});

test("superseded shader preparation does not retain a readiness listener",async t=>{
 const h=harness();let release!: (value: unknown) => void,seen!: (value?: unknown) => void;
 const preparing=new Promise(resolve=>{seen=resolve;});
 h.env.context.__gosx_scene3d_webgl_api.prepareScenePBRInitialRenderer=()=>{seen();return new Promise(resolve=>{release=resolve;});};
 const abandoned=h.factory({mount:h.mount,props:{forceWebGL:true}});
 await preparing;
 assert.equal(h.mount.listenerCount("gosx:scene3d:program-ready"),0);
 h.env.context.__gosx_scene3d_webgl_api.prepareScenePBRInitialRenderer=null;
 const replacement=await h.start({environment:{ocean:{}}});t.after(()=>replacement.dispose());
 release(null);await abandoned;
 assert.equal(h.mount.listenerCount("gosx:scene3d:program-ready"),1);
 assert.doesNotThrow(()=>h.mount.dispatchEvent(new Event("gosx:scene3d:program-ready") as Event & FakeEvent));
 replacement.dispose();assert.equal(h.mount.listenerCount("gosx:scene3d:program-ready"),0);
});

test("still or invisible clouds leave a scene static", async t => {
 for (const clouds of [{speed:0},{coverage:0},{opacity:0}]) {
  const h=harness(),c=await h.start({environment:{sky:{mode:"physical",clouds}}});t.after(()=>c.dispose());
  assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),"false");
 }
});

for (const tier of ["full", "balanced", "constrained"]) test(`cloud-only mount respects ${tier} atmosphere quality`, async t => {
 const h=harness({tier}),c=await h.start({environment:{sky:{mode:"physical",clouds:{coverage:0.45,speed:8}}}});t.after(()=>c.dispose());
 await h.advance();
 const draws=()=>h.contexts.flatMap(gl=>gl.ops).filter(op=>op[0]==="drawArrays").length;
 const before=draws();await h.advance(20);assert.equal(h.mount.getAttribute("data-gosx-scene3d-ready"),"true");assert.deepEqual(h.env.consoleLogs.error,[]);
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop-wants-animation"),String(tier!=="constrained"));
 if(tier==="constrained") {assert.equal(draws(),before,"disabled clouds must not continuously redraw the sky");assert.equal(h.mount.getAttribute("data-gosx-scene3d-render-loop"),"stopped");}
 else assert.ok(draws()>before,"enabled clouds continue drawing");
});

test("resuming a visible WebGL water scene after 8s idle trim keeps water simulation advancing", async (t: { after: (fn: () => void) => void }) => {
 const h=harness(), c=await h.start({waterSystems:[water()]}); t.after(()=>c.dispose());
 await h.advance(6);
 const simDraws = () => {
  let count = 0;
  for (const gl of h.contexts) {
   const simProg = gl.programMatching("simulation-program");
   if (!simProg) continue;
   let currentId: number | null = 0;
   for (const op of gl.ops) {
    if (op[0] === "useProgram") currentId = op[1];
    else if ((op[0] === "drawArrays" || op[0] === "drawElements") && currentId === simProg.id) count++;
   }
  }
  return count;
 };
 const initialSim = simDraws();
 assert.ok(initialSim > 0, "water simulation runs before pause");
 c.setAnimationClock({timeSeconds:1, paused:true});
 await h.advance(2);
 // Trigger the 8s idle VRAM trim timer while visible and paused.
 h.timers.runDelay(8000);
 await flushAsyncWork();
 const pausedSim = simDraws();
 c.setAnimationClock({timeSeconds:1, paused:false});
 await h.advance(12);
 assert.ok(simDraws() > pausedSim, "water simulation ticks resume after 8s idle trim on a visible scene");
});

test("pending renderer frames do not promote the adaptive quality ladder", async (t: { after: (fn: () => void) => void }) => {
 const h=harness();
 let renderOutcome = "submitted";
 let now = 64;
 h.env.context.performance = { now: () => now };
 h.env.context.__gosx_scene3d_api.sceneBackendRegistry.register("webgl", {
  capabilities: ["webgl", "webgl2"],
  create: () => ({
   backend: "webgl",
   render: () => renderOutcome,
   resize: () => {},
   dispose: () => {},
   setLifecycle: () => {},
   supportsBundle: () => true,
  }),
 });
 const pending = h.factory({
  mount: h.mount,
  emit() {},
  props: {
   forceWebGL: true, width: 320, height: 180, autoRotate: true,
   adaptiveWarmupFrames: 0, qualityLadderPromoteFrames: 6,
   qualityLadder: [
    { name: "low", postEffects: [] },
    { name: "high", postEffects: [] },
   ],
   scene: { objects: [] },
  },
 });
 await h.advance(4);
 const c = await pending;
 t.after(() => c.dispose());
 const tick = async (ms: number) => { now += ms; h.raf.flush(now); await flushAsyncWork(); };
 // Park the ladder one qualifying sample short of promotion (5 of 6).
 for (let i = 0; i < 20 && (h.mount.__gosxScene3DQualityState?.validSamples || 0) < 5; i++) await tick(16);
 assert.equal(h.mount.__gosxScene3DQualityState?.validSamples, 5, "five submitted frames recorded before pending phase");
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-quality-rung"), "0");
 renderOutcome = "pending";
 for (let i = 0; i < 15; i++) await tick(16);
 assert.equal(h.mount.__gosxScene3DQualityState?.validSamples, 5, "pending frames do not add quality samples");
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-quality-rung"), "0", "pending frames must not promote quality ladder");
 renderOutcome = "submitted";
 await tick(16);
 assert.equal(h.mount.getAttribute("data-gosx-scene3d-quality-rung"), "1", "the next submitted frame promotes the quality ladder");
});

// scene.Props copies its target into the governor's settings once a cooldown is set too.
for (const authored of [{}, { adaptiveTargetFrameMS: 16.7, autoQualityGovernor: { targetFrameMS: 16.7, cooldownMS: 100 } }]) for (const key of ["adaptiveTargetFrameMS", "targetFrameMS"]) {
 test(`a live ${key} alone changes what the quality ladder aims at${"autoQualityGovernor" in authored ? ", over the governor's own" : ""}`, async (t: { after: (fn: () => void) => void }) => {
  const h=harness();
  let now = 64;
  h.env.context.performance = { now: () => now };
  h.env.context.__gosx_scene3d_api.sceneBackendRegistry.register("webgl", {
   capabilities: ["webgl", "webgl2"],
   create: () => ({ backend: "webgl", render: () => "submitted", resize() {}, dispose() {}, setLifecycle() {}, supportsBundle: () => true }),
  });
  const pending = h.factory({ mount: h.mount, emit() {}, props: {
   forceWebGL: true, width: 320, height: 180, autoRotate: true, adaptiveWarmupFrames: 0, qualityLadderPromoteFrames: 6,
   qualityLadder: [{ name: "low", postEffects: [] }, { name: "high", postEffects: [] }], scene: { objects: [] }, ...authored,
  } });
  await h.advance(4);
  const c = await pending;
  t.after(() => c.dispose());
  const rung = async (frames: number) => {
   for (let i = 0; i < frames; i++) { now += 40; h.raf.flush(now); await flushAsyncWork(); }
   return h.mount.getAttribute("data-gosx-scene3d-quality-rung");
  };
  assert.equal(await rung(60), "0", "frames 40 ms apart miss the default target");
  c.updateSceneProps({ [key]: 200 });
  assert.equal(await rung(60), "1", "the same frames are well within 200 ms");
 });
}

test("hub-motion events honor maxFrameRate on animated mounts and stay silent while paused", async (t: { after: (fn: () => void) => void }) => {
 const h=harness();
 let renderCalls = 0;
 let now = 1000;
 h.env.context.performance = { now: () => now };
 h.env.context.__gosx_scene3d_api.sceneBackendRegistry.register("webgl", {
  capabilities: ["webgl", "webgl2"],
  create: () => ({
   backend: "webgl",
   render: () => { renderCalls++; return "submitted"; },
   resize: () => {},
   dispose: () => {},
   setLifecycle: () => {},
   supportsBundle: () => true,
  }),
 });
 const pending = h.factory({
  mount: h.mount,
  emit() {},
  props: {
   forceWebGL: true, width: 320, height: 180, autoRotate: true, maxFrameRate: 10,
   scene: { objects: [{ id: "mover", kind: "box" }] },
  },
 });
 await h.advance(4);
 const c = await pending;
 t.after(() => c.dispose());
 now = 2000;
 h.raf.flush(now); await flushAsyncWork();
 const baseCalls = renderCalls;
 for (let i = 1; i <= 12; i++) {
  h.env.document.dispatchEvent({ type: "gosx:hub:event", detail: { event: "motion", data: { camera: { x: i * 0.5, y: 1, z: 5 } } } });
  now += 16;
  h.raf.flush(now);
  await flushAsyncWork();
 }
 const elapsedCalls = renderCalls - baseCalls;
 assert.ok(elapsedCalls >= 1 && elapsedCalls <= 4, `expected hub-motion renders capped near 10 FPS over ~192ms, got ${elapsedCalls}`);

 c.setAnimationClock({ timeSeconds: 1, paused: true });
 now += 16; h.raf.flush(now); await flushAsyncWork();
 const pausedCalls = renderCalls;
 for (let i = 1; i <= 5; i++) {
  h.env.document.dispatchEvent({ type: "gosx:hub:event", detail: { event: "motion", data: { camera: { x: 20 + i, y: 1, z: 5 } } } });
  now += 16; h.raf.flush(now); await flushAsyncWork();
 }
 assert.equal(renderCalls, pausedCalls, "paused mount stays silent on hub-motion events");
});
