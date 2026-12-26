'use strict';
const test=require('node:test'),assert: typeof import('node:assert/strict')=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {FakeElement,FakeWebGLContext,createContext,installManualRAF,runScript,flushAsyncWork,bootstrapSource,createBoardWebGPUHarness,createWebGLRendererForPost,makePointsBundle,renderPreparedFrame}=require('./runtime-test-harness.ts');
type EitherRendererHarness = import('./runtime-test-harness.ts').EitherRendererHarness;
type FakeEvent = import('./runtime-test-harness.ts').FakeEvent;
type FakeWebGLContext = import('./runtime-test-harness.ts').FakeWebGLContext;
type Uniform4fv = Extract<import('./runtime-test-harness.ts').WebGLOp, ['uniform4fv', ...unknown[]]>;
type FetchRoute = import('./runtime-test-harness.ts').FetchRoute;
type RuntimeTestEnv = import('./runtime-test-harness.ts').RuntimeTestEnv;
type SceneFrameMeta = import('./runtime-test-harness.ts').SceneFrameMeta;
type SceneHandle = import('./runtime-test-harness.ts').SceneHandle;
type Vector3 = import('./runtime-test-harness.ts').Vector3;
interface CameraProps extends Vector3 { rotationX: number; rotationY: number; fov: number; near: number; far: number }
interface Landing { id: string; position: Vector3; radius: number; maxSpeed: number }
interface MountOptions {
  quickBoard?: boolean; navigation?: boolean; wake?: boolean; openWater?: boolean; far?: boolean; landings?: Landing[];
  webgl2?: boolean; deviceMemory?: number; hardwareConcurrency?: number;
}
interface SceneProps {
  controls: string; maxFPS: number; camera: CameraProps;
  walk: { headBob: number; bounds?: object; ground?: object };
  vessel?: {
    nodeId: string; heading: number; windStrength: number; helm: Vector3; wake: boolean; wakeTexture?: string;
    quickBoard?: boolean; navigation?: boolean; openWater?: boolean; position?: { x: number; z: number };
    landings?: Landing[]; lods?: { nodeId: string; distance: number }[];
  };
  scene: {
    camera: CameraProps; objects: object[]; models?: { id: string; src: string; visible: boolean }[];
    environment?: { ocean: object };
  };
}
interface Steering { rudder: number; sail: number }
interface Vessel extends Vector3 {
  mode: string; heading: number; helm: Vector3; trim: number; speed: number; distance: number; course: number;
  lookYaw: number; lookPitch: number; grounded: boolean; reduced: boolean; detached: boolean;
}
type Water = (x: number, z: number) => Vector3;
type Floor = (x: number, z: number) => number;
interface VesselPhysics {
  advance(ship: Vessel, seconds: number, time: number, input: Steering, water: Water, floor: Floor): void;
  presentation(ship: Vessel): Vessel;
  localPoint(ship: Vessel, x: number, y: number, z: number): Vector3;
}
interface WaveQuery { data: Float32Array }
interface OceanQuery { sample(query: WaveQuery, x: number, z: number, seconds: number): Vector3 }
// The detail of a vessel-state event.
interface VesselReading {
  mode: string; position: Vector3; speed: number; trim: number; distance: number; course: number; landing: string | null; following: boolean;
}
// The page's window is a vm context, which declares no calls.
type EventReceiver = { dispatchEvent(event: FakeEvent): unknown } | RuntimeTestEnv['context'];
interface VesselCommand { action: string; nodeId?: string; bearing?: unknown; trim?: number }
const sources: Record<string, string>={};for(const part of ['walk','ocean-query','vessel','webgl-ocean'])sources[part]=require('./built-runtime.ts').readBuilt('bootstrap-feature-scene3d-'+part+'.js');
async function mountScene(vessel=true,maxFPS=60,realShip=false,coarse=false,spectator=false,reduced=false,options: MountOptions={}) {
 const mount=new FakeElement('div',null);mount.id='mounted-vessel';mount.setAttribute('data-gosx-engine','GoSXScene3D');
 const camera={x:0,y:4.2,z:6.5,rotationX:0,rotationY:0,fov:60,near:.1,far:200};
 const props: SceneProps={controls:'first-person',walk:{headBob:0},camera,maxFPS,scene:{camera,objects:[{id:'ship/hull',kind:'box',geometry:'box',size:3}]}};
 if(vessel) {props.vessel={nodeId:'ship',heading:Math.PI/2,windStrength:8,helm:{x:0,y:4.2,z:6.5},wake:false};props.camera={...camera,x:6.5,z:0};props.scene.camera=props.camera;props.scene.environment={ocean:{waveHeight:.9,waveLength:17,choppiness:.7}};}
 if(vessel&&options.quickBoard)props.vessel!.quickBoard=true;
 if(vessel&&options.navigation)props.vessel!.navigation=true;
 if(vessel&&options.wake){props.vessel!.wake=true;props.vessel!.wakeTexture='/foam.png';}
 if(vessel&&options.landings)props.vessel!.landings=options.landings;
 if(vessel&&options.openWater) {
  props.vessel!.openWater=true;props.vessel!.position={x:2000,z:-3000};
  props.walk.bounds={minX:-10,minZ:-10,maxX:10,maxZ:10};
  props.walk.ground={minX:0,minZ:0,sizeX:1,sizeZ:1,cols:1,rows:1,minHeight:30,maxHeight:30,heights:'AAA='};
 }
 if(options.far)props.scene.camera=props.camera={...props.camera,x:80,z:80};
 const routes: Record<string, FetchRoute>=Object.fromEntries(Object.entries(sources).map(([name,text])=>['/'+name+'.js',{text}]));
 if(realShip) {
  if(spectator)props.camera=props.scene.camera={...props.camera,x:180,z:0,rotationY:Math.PI/2};
  props.scene.objects=[];props.scene.models=[];props.vessel!.lods=[];
  for(const [i,lod] of ['high','mid','low'].entries()) {
   const id=i?'ship-'+lod:'ship',src='/clipper-'+lod+'.glb';
   routes[src]={bytes:Array.from(fs.readFileSync(path.join(__dirname,'../../examples/gosx-docs/public/models/blackglass',src.slice(1))))};
   props.scene.models.push({id,src,visible:i===0});if(i)props.vessel!.lods.push({nodeId:id,distance:i*65});
  }
 }
 const env=createContext({elements:[mount],enableWebGL:true,enableWebGL2:options.webgl2,disableCanvas2D:true,performanceNow:()=>0,
  matchMedia:{'(pointer: coarse)':coarse},prefersReducedMotion:reduced,
  deviceMemory:options.deviceMemory,hardwareConcurrency:options.hardwareConcurrency,
  fetchRoutes:routes,
  manifest:{engines:[{id:'ship-scene',component:'GoSXScene3D',kind:'surface',mountId:mount.id,props}]}});
 if(options.webgl2)env.context.WebGL2RenderingContext=FakeWebGLContext;
 env.context.atob=atob;const script=env.document.createElement('script');script.setAttribute('data-gosx-script','feature-scene3d');
 for(const name of ['walk','ocean-query','vessel','webgl-ocean'])script.setAttribute('data-gosx-scene3d-'+name+'-url','/'+name+'.js');env.document.head.appendChild(script);
 const raf=installManualRAF(env.context);runScript(bootstrapSource,env.context,'bootstrap.js');env.document.dispatchEvent({type:'DOMContentLoaded'});
 for(let i=0;i<12;i++) {await flushAsyncWork();raf.flush(i*17);}
 const mounted: { handle: SceneHandle } | undefined=env.context.__gosx.engines.get('ship-scene');assert.ok(mounted&&mounted.handle);
 const canvas=mount.querySelector('canvas')!,gl=canvas.getContext(options.webgl2?'webgl2':'webgl')!;
 function event(target: EventReceiver,type: string,extra={}) {const e: FakeEvent & { preventDefault(): void }={type,preventDefault(){this.defaultPrevented=true;},...extra};target.dispatchEvent(e);return e;}
 return {env,mount,canvas,gl,raf,event,handle:mounted.handle};
}
test('scoped navigation commands validate input, publish snapshots, yield to steering, and dispose',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{quickBoard:true,far:true,navigation:true});
 const snapshots: VesselReading[]=[];h.mount.addEventListener('gosx:scene3d:vessel-state',(event: { detail: VesselReading })=>snapshots.push(event.detail));
 const command=(detail: VesselCommand)=>h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',...detail}});
 command({nodeId:'other',action:'helm'});assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored');
 command({action:'course',bearing:60});assert.equal(snapshots.length,0,'a moored vessel cannot hold course');
 command({action:'helm'});assert.equal(snapshots.at(-1)!.mode,'sailing');
 for(const bearing of [NaN,Infinity,-1,361,'60'])command({action:'course',bearing});
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-course-hold'),'false');
 command({action:'trim',trim:1});command({action:'course',bearing:60});
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-course-hold'),'true');assert.ok(Math.abs(snapshots.at(-1)!.course-60)<1e-8);
 const old=snapshots.at(-1)!,oldPosition={...old.position};for(let t=250;t<3000;t+=17)h.raf.flush(t);
 assert.deepEqual({...old.position},oldPosition,'published position is a snapshot');assert.ok(snapshots.at(-1)!.distance>0);
 assert.ok(snapshots.length<25,'telemetry is bounded to five updates per second plus explicit commands');
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyA'});for(let t=3000;t<3400;t+=17)h.raf.flush(t);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-course-hold'),'false');
 h.event(h.env.document,'keyup',{code:'KeyA'});command({action:'course',bearing:0});assert.equal(snapshots.at(-1)!.course,0);
 command({action:'trim',trim:0});assert.equal(snapshots.at(-1)!.trim,0);command({action:'helm'});assert.equal(snapshots.at(-1)!.course,null);
 h.handle.resetCamera();h.raf.flush(3650);assert.equal(h.mount.getAttribute('data-gosx-scene3d-course-hold'),'false');
 h.handle.dispose();const count=snapshots.length;command({action:'helm'});assert.equal(snapshots.length,count);
});
test('navigation telemetry remains live with a frozen reduced-motion animation clock',async()=>{
 const h=await mountScene(true,60,false,false,false,true,{navigation:true});
 const snapshots: VesselReading[]=[];h.mount.addEventListener('gosx:scene3d:vessel-state',(e: { detail: VesselReading })=>snapshots.push(e.detail));
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'trim',trim:1}});
 for(let t=250;t<2500;t+=17)h.raf.flush(t);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-animation-clock'),'0.000');
 assert.ok(snapshots.length>8);assert.ok(snapshots.at(-1)!.distance>0);h.handle.dispose();
});
for(const reduced of [false,true])test('hull and foam sample the rendered ocean clock'+(reduced?' with reduced motion':''),async()=>{
 const h=await mountScene(true,60,false,false,false,reduced,{navigation:true,quickBoard:true});
 const query: OceanQuery=h.env.context.__gosx_scene3d_ocean_query,original=query.sample,times: number[]=[];
 query.sample=(...args)=>{times.push(args[3]);return original(...args);};
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'trim',trim:1}});
 for(let t=500;t<3000;t+=50) {
  times.length=0;h.raf.flush(t);
  const clock=Number(h.mount.getAttribute('data-gosx-scene3d-animation-clock'));
  assert.ok(times.length>0);for(const sampled of times)assert.ok(Math.abs(sampled-clock)<.001,'water queries and shader must share the same clock');
 }
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'sailing');h.handle.dispose();
});
test('ordinary vessels ignore navigation events and publish no telemetry',async()=>{
 const h=await mountScene();let calls=0;h.mount.addEventListener('gosx:scene3d:vessel-state',()=>calls++);
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});h.raf.flush(250);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored');assert.equal(calls,0);h.handle.dispose();
});
test('Pilot ship is visible from shore, boards in one click, and returns to the authored camera on reset',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{quickBoard:true,far:true});
 const panel=h.mount.querySelector('.gosx-scene3d-vessel-controls'),pilot=panel.querySelector('button');
 assert.equal(panel.hidden,false);assert.equal(pilot.textContent,'Pilot ship');
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(230);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored','E cannot board remotely');
 const programs=h.gl.programs.length;h.event(pilot,'click');h.raf.flush(250);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'sailing');
 const aboard=h.handle.getCamera();assert.ok(Math.hypot(aboard.x-80,aboard.z-80)>50);assert.ok(aboard.y>2);
 assert.equal(h.env.document.activeElement,h.canvas);assert.match(pilot.textContent,/Leave helm/);
 assert.equal(h.gl.programs.length,programs,'boarding reuses the renderer');
 h.event(pilot,'click');h.raf.flush(300);assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'deck');
 h.handle.resetCamera();h.raf.flush(350);const reset=h.handle.getCamera();
 assert.ok(Math.abs(reset.x-80)<.01&&Math.abs(reset.z-80)<.01);
 h.handle.dispose();assert.equal(h.mount.querySelector('.gosx-scene3d-vessel-controls'),null);
});
test('mounted open-water vessel uses deep water beyond the finite terrain and leaves on its offshore deck',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{quickBoard:true,far:true,openWater:true});
 const api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let state!: Vessel,floor!: Floor;
 api.advance=(...args)=>{state=args[0];floor=args[5];return advance(...args);};
 const pilot=h.mount.querySelector('.gosx-scene3d-vessel-controls').querySelector('button');h.event(pilot,'click');h.raf.flush(250);
 assert.equal(state.mode,'sailing');
 assert.equal(state.grounded,false);assert.equal(floor(2000,-3000),-1e4);assert.equal(floor(.5,.5),30);
 h.event(pilot,'click');h.raf.flush(300);const aboard=h.handle.getCamera();
 assert.equal(state.mode,'deck');
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyW'});h.raf.flush(350);h.raf.flush(400);
 const walked=h.handle.getCamera();assert.ok(walked.x>1900&&walked.z<-2900,'deck walking must not clamp the camera back to land bounds: '+JSON.stringify({aboard,walked}));
 assert.ok(walked.y<6,'the edge of the land heightfield must not lift the deck walker');
 assert.ok(Math.hypot(walked.x-aboard.x,walked.z-aboard.z)<2);h.handle.resetCamera();h.raf.flush(450);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored');h.handle.dispose();
});
test('a scene without a vessel fetches neither vessel nor ocean query even when URLs are advertised',async()=>{
 const h=await mountScene(false);assert.equal(h.env.context.__gosx_scene3d_vessel_api,undefined);assert.equal(h.env.context.__gosx_scene3d_ocean_query,undefined);
 assert.ok(!h.env.fetchCalls.some(c=>/vessel\.js|ocean-query\.js/.test(String(c.url||c))));h.handle.dispose();
});
test('mounted foam reaches the textured indexed alpha mesh pipeline instead of wireframe lines',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{wake:true,quickBoard:true,navigation:true});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'trim',trim:1}});
 for(let t=250;t<1200;t+=50)h.raf.flush(t);
 const objects=h.mount.__gosxScene3DState!.objects,foam=objects.get('gosx-vessel-wake:ship')!;
 assert.equal(foam.materialKind,'standard');assert.equal(foam.wireframe,false);assert.equal(foam.texture,'/foam.png');assert.equal(foam.renderPass,'alpha');assert.equal(foam.depthWrite,false);
 assert.equal(foam.vertices!.indices!.BYTES_PER_ELEMENT,4);assert.ok(foam.opacity!>0&&foam.opacity!<1);
 assert.ok(h.gl.ops.some(op=>op[1]===h.gl.TRIANGLES&&((op[0]==='drawElements'&&op[2]===foam.vertices!.indices!.length)||(op[0]==='drawArrays'&&op[3]===foam.vertices!.indices!.length))),'the actual indexed triangle draw must reach WebGL: '+JSON.stringify(h.gl.ops.filter(op=>op[0]==='drawElements'||op[0]==='drawArrays').slice(-8)));
 h.handle.dispose();assert.equal(objects.has('gosx-vessel-wake:ship'),false);
});
test('initially hidden real LODs become drawable when a distant walker views the ship',async()=>{
 const h=await mountScene(true,60,true,false,true);
 assert.ok(h.gl.ops.some(op=>(op[0]==='drawElements'&&op[2]===360)||(op[0]==='drawArrays'&&op[3]===360)),'low hull renders at distance; imported hidden state must be cleared');
 h.handle.dispose();
});
test('mounted touch rudder and sail buttons retain independent pointers and clear on blur',async()=>{
 const h=await mountScene(true,60,false,true);h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(250);
 const api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let input!: Steering;
 api.advance=(...args)=>{input=args[3];return advance(...args);};
 const panel=h.mount.querySelector('.gosx-scene3d-vessel-controls'),raise=Array.from(panel.querySelectorAll('button')).find(n=>n.textContent==='Raise sail')!;
 const pad=h.mount.querySelector('.gosx-scene3d-vessel-steering');assert.equal(pad.hidden,false);assert.match(panel.style.width!,/50%/);
 h.event(h.canvas,'pointerdown',{pointerType:'touch',pointerId:11,clientX:20,clientY:200});
 h.event(h.canvas,'pointermove',{pointerType:'touch',pointerId:11,clientX:75,clientY:200});h.event(raise,'pointerdown',{pointerId:22});h.raf.flush(300);
 assert.equal(input.rudder,1);assert.equal(input.sail,1);h.event(raise,'pointerup',{pointerId:22});h.raf.flush(350);
 assert.equal(input.rudder,1);assert.equal(input.sail,0);h.event(raise,'pointerdown',{pointerId:22});
 h.event(h.canvas,'lostpointercapture',{pointerType:'touch',pointerId:11});h.raf.flush(400);assert.equal(input.rudder,0);assert.equal(input.sail,1);
 h.event(h.env.context,'blur');h.raf.flush(450);assert.equal(input.rudder,0);assert.equal(input.sail,0);h.handle.dispose();assert.equal(pad.parentElement,null);
});
test('mobile rudder pad yields course hold, preserves the other thumb and sail, and springs to center',async()=>{
 const h=await mountScene(true,60,false,true,false,false,{quickBoard:true,navigation:true});
 const command=(detail: VesselCommand)=>h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',...detail}});
 command({action:'helm'});command({action:'trim',trim:.8});command({action:'course',bearing:80});h.raf.flush(250);
 const api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let input!: Steering,state!: Vessel;
 api.advance=(...args)=>{state=args[0];input=args[3];return advance(...args);};
 const pad=h.mount.querySelector('.gosx-scene3d-vessel-steering'),track=pad.querySelector('[role=slider]'),b=track.getBoundingClientRect(),x=b.left!+b.width!/2;
 const raise=Array.from(h.mount.querySelector('.gosx-scene3d-vessel-controls').querySelectorAll('button')).find(n=>n.textContent==='Raise sail')!;
 h.event(track,'pointerdown',{pointerType:'touch',pointerId:11,clientX:x});h.event(track,'pointermove',{pointerType:'touch',pointerId:11,clientX:x+27.5});
 const right=h.canvas.getBoundingClientRect().width!*.8;
 h.event(h.canvas,'pointerdown',{pointerType:'touch',pointerId:33,clientX:right,clientY:200});h.event(h.canvas,'pointermove',{pointerType:'touch',pointerId:33,clientX:right+30,clientY:180});
 h.event(raise,'pointerdown',{pointerId:22});h.raf.flush(300);
 assert.equal(input.rudder,.5);assert.equal(input.sail,1);assert.ok(state.lookYaw<0);assert.ok(Number.isNaN(state.course));assert.equal(track.getAttribute('aria-valuenow'),'50');
 h.event(track,'pointercancel',{pointerId:11});h.raf.flush(350);assert.equal(input.rudder,0);assert.equal(input.sail,1);assert.equal(track.getAttribute('aria-valuenow'),'0');
 const yaw=state.lookYaw;h.event(h.canvas,'pointermove',{pointerType:'touch',pointerId:33,clientX:right+60,clientY:180});h.raf.flush(400);assert.ok(state.lookYaw<yaw);
 h.event(raise,'pointerup',{pointerId:22});h.event(h.canvas,'pointerup',{pointerId:33});h.handle.dispose();assert.equal(pad.parentElement,null);
});
test('mobile hold arrows release on lost capture, hidden tabs and leaving the helm',async()=>{
 const h=await mountScene(true,60,false,true,false,false,{quickBoard:true}),api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let input!: Steering;
 api.advance=(...args)=>{input=args[3];return advance(...args);};
 const pilot=h.mount.querySelector('.gosx-scene3d-vessel-controls').querySelector('button');h.event(pilot,'click');h.raf.flush(250);
 const pad=h.mount.querySelector('.gosx-scene3d-vessel-steering'),left=pad.querySelector('[data-gosx-rudder="-1"]')!;
 h.event(left,'pointerdown',{pointerType:'touch',pointerId:9,clientX:20});h.raf.flush(300);assert.equal(input.rudder,-.7);
 h.event(left,'lostpointercapture',{pointerId:9});h.raf.flush(350);assert.equal(input.rudder,0);
 h.event(left,'pointerdown',{pointerType:'touch',pointerId:10,clientX:20});h.raf.flush(400);assert.equal(input.rudder,-.7);
 h.env.document.hidden=true;h.event(h.env.document,'visibilitychange');h.env.document.hidden=false;h.event(h.env.document,'visibilitychange');h.raf.flush(450);assert.equal(input.rudder,0);
 h.event(left,'pointerdown',{pointerType:'touch',pointerId:11,clientX:20});h.raf.flush(500);h.event(pilot,'click');h.raf.flush(550);assert.equal(pad.hidden,true);
 h.event(pilot,'click');h.raf.flush(600);assert.equal(input.rudder,0);h.handle.dispose();
});
test('rudder slider keyboard controls turn the ship without panning; desktop keeps its existing controls',async()=>{
 const h=await mountScene(true,60,false,true,false,false,{quickBoard:true}),api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let input!: Steering,state!: Vessel;
 api.advance=(...args)=>{state=args[0];input=args[3];return advance(...args);};
 h.event(h.mount.querySelector('.gosx-scene3d-vessel-controls').querySelector('button'),'click');h.raf.flush(250);
 const track=h.mount.querySelector('[role=slider]');track.focus();h.event(track,'keydown',{code:'ArrowRight'});h.raf.flush(300);assert.equal(input.rudder,.7);assert.equal(state.lookYaw,0);
 h.event(track,'keyup',{code:'ArrowRight'});h.raf.flush(350);assert.equal(input.rudder,0);h.handle.dispose();
 const desktop=await mountScene(true,60,false,false);assert.equal(desktop.mount.querySelector('.gosx-scene3d-vessel-steering'),null);desktop.handle.dispose();
});
test('real clipper GLBs hydrate, sail, leave and reset through the existing renderer',async()=>{
 const h=await mountScene(true,60,true);
 const upload=h.gl.bufferData.bind(h.gl);h.gl.bufferData=(target,data,usage)=>{assert.ok(!Array.isArray(data),'WebGL bufferData requires typed geometry, including moving rigging');return upload(target,data,usage);};
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored');
 for(const lod of ['high','mid','low'])assert.ok(h.env.fetchCalls.some(c=>c.url==='/clipper-'+lod+'.glb'));
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});h.event(h.env.document,'keydown',{code:'KeyW'});
 for(let t=250;t<1000;t+=17)h.raf.flush(t);assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'sailing');
 const programs=h.gl.programs.length;for(let t=1000;t<1800;t+=17)h.raf.flush(t);assert.equal(h.gl.programs.length,programs);
 h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(1850);const deck=h.handle.getCamera();assert.ok(deck.y>2);
 assert.equal(h.handle.resetCamera(),true);h.raf.flush(1900);assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored');
 const reset=h.handle.getCamera();assert.ok(Math.abs(reset.x-6.5)<.01&&Math.abs(reset.z)<.01);h.handle.dispose();
});
test('mounted walker takes and leaves helm, V toggles camera, sailing updates nodes without recompiling shaders',async()=>{
 const h=await mountScene(),count=h.gl.programs.length;assert.ok(count>0);assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'moored');
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(250);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'sailing');const stern=h.handle.getCamera();
 h.event(h.env.document,'keydown',{code:'KeyV'});h.raf.flush(300);const wheel=h.handle.getCamera();assert.ok(Math.hypot(stern.x-wheel.x,stern.z-wheel.z)>5);
 h.event(h.env.document,'keydown',{code:'KeyW'});h.event(h.env.document,'keydown',{code:'KeyA'});
 for(let t=350;t<2000;t+=17)h.raf.flush(t);assert.equal(h.gl.programs.length,count);
 h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(2050);assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'deck');
 const deck=h.handle.getCamera();assert.ok(Number.isFinite(deck.y));assert.ok(deck.y>2);h.handle.dispose();
 assert.equal(h.mount.querySelector('.gosx-scene3d-vessel-controls'),null);
});
test('mounted vessel does not create another RAF loop and respects MaxFPS frame pacing',async()=>{
 const h=await mountScene(true,20);h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});
 const before=h.gl.ops.filter(op=>op[0]==='drawArrays'||op[0]==='drawElements').length;for(let t=300;t<600;t+=8)h.raf.flush(t);
 // One mesh and one ocean draw per paced frame, plus renderer setup passes.
 assert.ok(h.gl.ops.filter(op=>op[0]==='drawArrays'||op[0]==='drawElements').length-before<60);assert.ok(h.raf.count()<=1);h.handle.dispose();
});

test('reduced motion keeps held sailing inputs responsive while removing wheel bob and roll',async()=>{
 const h=await mountScene(true,60,false,false,false,true),api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let state!: Vessel;
 api.advance=(...args)=>{state=args[0];return advance(...args);};
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});h.event(h.env.document,'keydown',{code:'KeyW'});
 for(let t=250;t<2500;t+=17)h.raf.flush(t);
 assert.ok(state.trim>.9);assert.ok(state.speed>2);assert.equal(state.reduced,true);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-animation-clock'),'0.000','declarative animation stays frozen');
 h.event(h.env.document,'keyup',{code:'KeyW'});h.event(h.env.document,'keydown',{code:'KeyV'});h.raf.flush(2550);
 const wheel=h.handle.getCamera(),helm=api.localPoint(api.presentation(state),state.helm.x,state.helm.y,state.helm.z);
 assert.ok(Math.abs(wheel.y-helm.y)<1e-5);assert.equal(wheel.rotationZ,0);assert.ok(h.raf.count()<=1);
 h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(2600);h.raf.flush(2700);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'deck');assert.equal(h.mount.getAttribute('data-gosx-scene3d-render-loop-wants-animation'),'false');
 h.handle.dispose();
});

test('landing transfers the walker to a pier and reboarding preserves the ship position',async()=>{
 const site={id:'pier',position:{x:20,y:4.3,z:0},radius:28,maxSpeed:1.5};
 const h=await mountScene(true,60,false,false,false,false,{quickBoard:true,far:true,navigation:true,landings:[site]});
 const snapshots: VesselReading[]=[];h.mount.addEventListener('gosx:scene3d:vessel-state',(e: { detail: VesselReading })=>snapshots.push(e.detail));
 const command=(action: string)=>h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action}});
 command('land');assert.equal(snapshots.length,0,'a moored distant camera is not a landing');
 command('helm');assert.equal(snapshots.at(-1)!.landing,'pier');const ship={...snapshots.at(-1)!.position};
 command('land');assert.equal(snapshots.at(-1)!.mode,'moored');h.raf.flush(250);
 const camera=h.handle.getCamera();assert.ok(Math.abs(camera.x-site.position.x)<.01);assert.ok(Math.abs(camera.z-site.position.z)<.01);
 command('helm');assert.equal(snapshots.at(-1)!.mode,'sailing');assert.equal(snapshots.at(-1)!.position.x,ship.x);assert.equal(snapshots.at(-1)!.position.z,ship.z);
 h.handle.dispose();
});

for(const reduced of [false,true])test('navigation camera detaches while sailing and returns to the moving helm'+(reduced?' with reduced motion':''),async()=>{
 const h=await mountScene(true,60,false,false,false,reduced,{quickBoard:true,navigation:true});
 const api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let state!: Vessel;
 api.advance=(...args)=>{state=args[0];return advance(...args);};
 const snapshots: VesselReading[]=[];h.mount.addEventListener('gosx:scene3d:vessel-state',(e: { detail: VesselReading })=>snapshots.push(e.detail));
 const command=(detail: VesselCommand)=>h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',...detail}});
 command({action:'helm'});command({action:'trim',trim:1});command({action:'course',bearing:270});
 for(let t=250;t<2000;t+=17)h.raf.flush(t);
 const before=state.distance,course=state.course;
 assert.equal(h.handle.setCamera({x:80,y:4.2,z:80,rotationX:0,rotationY:0}),true);
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel-following'),'false','camera detach must publish before the next view request');
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyW'});h.event(h.env.document,'keydown',{code:'KeyA'});
 for(let t=2000;t<4000;t+=17)h.raf.flush(t);
 h.event(h.env.document,'keyup',{code:'KeyW'});h.event(h.env.document,'keyup',{code:'KeyA'});
 assert.equal(state.mode,'sailing');assert.equal(state.trim,1);assert.equal(state.course,course);
 assert.ok(state.distance>before+2,'the vessel continues while the shore walker moves');
 assert.equal(snapshots.at(-1)!.following,false);assert.ok(h.handle.getCamera().z<80,'W moves the detached walker');
 assert.ok(Math.hypot(h.handle.getCamera().x-state.x,h.handle.getCamera().z-state.z)>50);
 h.event(h.env.document,'keydown',{code:'KeyE'});assert.equal(state.detached,true,'ordinary E still requires boarding proximity');
 const position={x:state.x,z:state.z};command({action:'helm'});
 assert.equal(snapshots.at(-1)!.following,true);assert.equal(state.course,course);assert.equal(state.trim,1);
 assert.equal(state.x,position.x);assert.equal(state.z,position.z);
 h.raf.flush(4050);assert.ok(Math.hypot(h.handle.getCamera().x-state.x,h.handle.getCamera().z-state.z)<30);
 assert.ok(h.raf.count()<=1);h.handle.dispose();
});

test('sailing free look uses drag and arrows without steering or releasing the held course',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true});
 const api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let state!: Vessel;
 api.advance=(...args)=>{state=args[0];return advance(...args);};
 const command=(detail: VesselCommand)=>h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',...detail}});
 command({action:'helm'});command({action:'course',bearing:270});command({action:'trim',trim:1});h.raf.flush(250);
 const course=state.course,heading=state.heading;
 h.event(h.canvas,'pointerdown',{pointerType:'mouse',button:0,pointerId:31,clientX:100,clientY:100});
 h.event(h.canvas,'pointermove',{pointerType:'mouse',pointerId:31,clientX:300,clientY:125});h.raf.flush(300);
 assert.ok(state.lookYaw<-.5);assert.ok(state.lookPitch<0);assert.equal(state.course,course);assert.equal(state.heading,heading);assert.equal(state.trim,1);
 h.event(h.canvas,'pointerup',{pointerId:31});const yaw=state.lookYaw;
 h.event(h.canvas,'pointermove',{pointerType:'mouse',pointerId:31,clientX:500,clientY:125});assert.equal(state.lookYaw,yaw);
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'ArrowRight'});for(let t=350;t<1250;t+=17)h.raf.flush(t);
 h.event(h.env.document,'keyup',{code:'ArrowRight'});assert.ok(state.lookYaw<yaw-.8);assert.equal(state.course,course);assert.equal(state.heading,heading);
 const ship={x:state.x,z:state.z};command({action:'center-view'});assert.equal(state.lookYaw,0);assert.equal(state.lookPitch,0);
 assert.equal(state.x,ship.x);assert.equal(state.z,ship.z);assert.equal(state.trim,1);assert.equal(state.course,course);
 assert.ok(h.raf.count()<=1);h.handle.dispose();
});

test('right-thumb look retains independent rudder and sail pointers and cancels on blur',async()=>{
 const h=await mountScene(true,60,false,true),api: VesselPhysics=h.env.context.__gosx_scene3d_vessel_physics,advance=api.advance;let state!: Vessel,input!: Steering;
 api.advance=(...args)=>{state=args[0];input=args[3];return advance(...args);};
 h.canvas.focus();h.event(h.env.document,'keydown',{code:'KeyE'});h.raf.flush(250);
 const rect=h.canvas.getBoundingClientRect(),x=rect.left!+rect.width!*.8;
 h.event(h.canvas,'pointerdown',{pointerType:'touch',pointerId:11,clientX:20,clientY:200});
 h.event(h.canvas,'pointermove',{pointerType:'touch',pointerId:11,clientX:75,clientY:200});
 h.event(h.canvas,'pointerdown',{pointerType:'touch',pointerId:33,clientX:x,clientY:200});
 h.event(h.canvas,'pointermove',{pointerType:'touch',pointerId:33,clientX:x+30,clientY:180});
 const raise=Array.from(h.mount.querySelector('.gosx-scene3d-vessel-controls').querySelectorAll('button')).find(n=>n.textContent==='Raise sail')!;
 h.event(raise,'pointerdown',{pointerId:22});h.raf.flush(300);assert.equal(input.rudder,1);assert.equal(input.sail,1);assert.ok(state.lookYaw<0&&state.lookPitch>0);
 h.event(h.canvas,'pointercancel',{pointerId:33});const yaw=state.lookYaw;h.event(h.canvas,'pointermove',{pointerType:'touch',pointerId:33,clientX:x+60,clientY:180});h.raf.flush(350);
 assert.equal(state.lookYaw,yaw);assert.equal(input.rudder,1);assert.equal(input.sail,1);
 h.event(h.env.context,'blur');h.raf.flush(400);assert.equal(input.rudder,0);assert.equal(input.sail,0);h.handle.dispose();
});

const oceanRecord=()=>({level:0,windDirection:0,waveHeight:.8,waveLength:18,choppiness:.6,speed:1,deepColor:'#03141f',shallowColor:'#1f6f78',scatterColor:'#2fa58f',foamColor:'#e9eef0',clarity:4,roughness:.06,foam:.6,surf:.5,extent:4000,bathymetry:null});
const oceanBundle=()=>{const b=makePointsBundle(null);b.points=[];b.environment.ocean=oceanRecord();return b;};
// Wall time (nowMS, performance.now) and the scene clock differ after a pause; the ocean must draw at the scene clock
// and at the quality tier the mount chose, as the vessel's water query does.
const oceanCases = [
 {nowMS:91000,sceneTime:7.25},
 {nowMS:95000,sceneTime:7.25}, // paused despite elapsed wall time
 {nowMS:96000,sceneTime:0}, // seek to zero must not fall back to wall time
 {nowMS:97000,sceneTime:2.5}, // resumed scene
];
for (const backend of ['WebGL','WebGPU']) test(backend+' ocean follows pause, seek, resume, and the mount quality tier',async t=>{
 const h: EitherRendererHarness=backend==='WebGL'?createWebGLRendererForPost({fresh:true}):await createBoardWebGPUHarness({fresh:true});
 t.after(()=>h.renderer.dispose());h.canvas.width=h.canvas.height=64;
 const gl=backend==='WebGL'?h.canvas.getContext('webgl2') as FakeWebGLContext:null;
 const offset=gl?0:16;
 async function draw(meta?: SceneFrameMeta) {
  if(gl)gl.ops.length=0;else h.fake!.state.writeBufferCalls.length=0;
  await renderPreparedFrame(h.renderer,oceanBundle(),{width:64,height:64},meta);
  const data=gl?gl.ops.find((o): o is Uniform4fv=>o[0]==='uniform4fv'&&o[2].length===140)?.[2]:
   h.fake!.state.writeBufferCalls.find(c=>c.data?.constructor.name==='Float32Array'&&c.data.length===156)?.data;
  assert.ok(data,'ocean uniforms uploaded');return data;
 }
 for(const [quality,waves] of [['low',4],['high',6]]) for(const frame of oceanCases) {
  const data=await draw({...frame,oceanTier:quality,active:true,displayDeltaMS:17});
  assert.equal(data[offset+2],frame.sceneTime,'shader follows scene seconds, including zero');
  assert.equal(data[offset+27],waves,'wave count for '+quality);
 }
 // Direct renderer consumers without mount metadata retain the shared shader clock fallback.
 h.env.context.performance.now=()=>120000;
 assert.equal((await draw(undefined))[offset+2],120);
 h.env.context.performance.now=()=>121000;
 assert.equal((await draw(undefined))[offset+2],121);
});

for(const [memory,cores,waves] of [[8,8,6],[2,2,4],[2,8,6],[8,2,6]]) test('mounted ocean and vessel share clock and waves on '+memory+'GB/'+cores+' cores',async t=>{
 const h=await mountScene(true,60,false,false,false,false,{webgl2:true,deviceMemory:memory,hardwareConcurrency:cores});
 t.after(()=>h.handle.dispose());
 const query: OceanQuery=h.env.context.__gosx_scene3d_ocean_query,original=query.sample,samples: { time: number; waves: number }[]=[];
 query.sample=function(...args){samples.push({time:args[3],waves:args[0].data[27]});return original.apply(this,args);};
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'trim',trim:1}});
 h.handle.setAnimationClock({timeSeconds:7.25,paused:false});
 for(let now=500;now<1200;now+=50)h.raf.flush(now);
 const data=h.gl.ops.filter((o): o is Uniform4fv=>o[0]==='uniform4fv'&&o[2].length===140).at(-1)?.[2];
 assert.ok(data,'mounted ocean uploads uniforms');assert.ok(samples.length,'vessel samples water');
 assert.ok(Math.abs(data[2]-samples.at(-1)!.time)<1e-5,'render and buoyancy share scene time');
 assert.equal(data[27],waves);assert.equal(samples.at(-1)!.waves,waves);
 h.handle.setAnimationClock({timeSeconds:0,paused:true});h.raf.flush(1300);h.raf.flush(2300);
 const paused=h.gl.ops.filter((o): o is Uniform4fv=>o[0]==='uniform4fv'&&o[2].length===140).at(-1)?.[2];
 assert.equal(paused![2],0,'pause and seek freeze the mounted ocean');
});
test('a vessel asks the spectral ocean for its sampler: buoyancy goes through probed(), a probe pass starts every update, and other queries use sample()',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true});
 const query=h.env.context.__gosx_scene3d_ocean_query,created: [query: OceanQuery, quality: WaveQuery, seconds: number][]=[],events: string[]=[];
 h.env.context.__gosx_scene3d_ocean_fft_api={sampler:(q: OceanQuery,quality: WaveQuery,seconds: number)=>{created.push([q,quality,seconds]);return {
  sample:(x: number,z: number)=>{events.push('sample');return {x,y:0,z,normal:{x:0,y:1,z:0},velocity:{x:0,y:0,z:0}};},
  probed:(x: number,z: number)=>{events.push('probed');return {x,y:.25,z,normal:{x:0,y:1,z:0},velocity:{x:0,y:0,z:0}};},
  begin:()=>events.push('begin')};}};
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 events.length=0;h.raf.flush(500);h.raf.flush(550);
 assert.ok(created.length>0&&created.every(c=>c[0]===query&&Number.isFinite(c[2])),'one sampler per update, with the query and the water clock');
 assert.ok(events.includes('begin')&&events.includes('probed'),'a probe pass starts and buoyancy asks probed(): '+events.slice(0,12));
 assert.ok(events.indexOf('begin')<events.indexOf('probed'),'begin comes first');
 assert.equal(h.mount.getAttribute('data-gosx-scene3d-vessel'),'sailing');
 h.handle.dispose();
});
test('a vessel publishes its pose and speed for scene-node readers, bow forward as (sin, cos), and withdraws it on dispose',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'trim',trim:1}});
 for(let t=500;t<3500;t+=50)h.raf.flush(t);
 const poses=h.env.context.__gosx_scene3d_node_poses,pose=poses&&poses.ship;
 assert.ok(pose,'the vessel published its pose under its node id');
 for(const key of ['x','z','heading','speed'])assert.ok(Number.isFinite(pose[key]),key+' is a number');
 assert.ok(pose.speed>0,'under sail it is moving: '+pose.speed);
 // The hull's bow points along (-sin h, -cos h) for the vessel's heading h, so the published yaw is h + pi and its forward is (sin, cos).
 const state=JSON.parse(h.mount.getAttribute('data-gosx-scene3d-vessel-state')||'null');
 const dir={x:Math.sin(pose.heading),z:Math.cos(pose.heading)};
 assert.ok(Math.abs(Math.hypot(dir.x,dir.z)-1)<1e-9);
 if(state&&Number.isFinite(state.heading))assert.ok(Math.abs(dir.x+Math.sin(state.heading))<1e-6&&Math.abs(dir.z+Math.cos(state.heading))<1e-6);
 h.handle.dispose();
 assert.ok(!poses.ship,'withdrawn on dispose');
});
test('mounted vessel rebuilds spectral query, updates state.ocean and reloads bathymetry on live environment.ocean changes',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true});
 const query=h.env.context.__gosx_scene3d_ocean_query,create=query.create,calls: any[]=[];
 query.create=(...args: any[])=>{calls.push(args[0]);return create(...args);};
 const origImage=h.env.context.Image,loadedSrcs: string[]=[];
 h.env.context.Image=class {
  width=1;height=1;onload: any=null;
  set src(v: string){loadedSrcs.push(v);}
 };
 const swell=[{dx:1,dz:0,k:0.2,omega:1.4,amplitude:0.35,phase:0.2}];
 const nextOcean={level:2,choppiness:0.4,surf:0.3,swellWaves:swell,bathymetry:{src:'/bathy-v2.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-10,maxHeight:10,encoding:'linear'}};
 const state = h.mount.__gosxScene3DState as unknown as { environment: { ocean: object } };
 const vesselState=h.env.context.__gosx_scene3d_vessel_physics,origAdvance=vesselState.advance;let seenOcean: any=null;
 vesselState.advance=(...args: any[])=>{seenOcean=args[0].ocean;return origAdvance(...args);};
 state.environment.ocean=nextOcean;
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.raf.flush(500);h.raf.flush(550);
 h.env.context.Image=origImage;
 assert.ok(calls.length>=2 && calls.every(o=>o===nextOcean),'rebuilds high and low queries for the new ocean: '+calls.length);
 assert.equal(seenOcean,nextOcean,'updates state.ocean to match live environment.ocean');
 assert.ok(loadedSrcs.includes('/bathy-v2.png'),'reloads bathymetry when bathymetry.src changes: '+loadedSrcs);
 h.handle.dispose();
});
test('mounted vessel floats on the ordinary waves of a spectral ocean before the spectral code is there',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true}),page=h.env.context;
 const query=page.__gosx_scene3d_ocean_query,sample=query.sample,swells=new Set<boolean>();
 query.sample=(q: {swell?: unknown},...at: number[])=>{swells.add(!!q.swell);return sample(q,...at);};
 const state = h.mount.__gosxScene3DState as unknown as { environment: { ocean: object } };
 state.environment.ocean={level:0,waveHeight:0.8,waveLength:18,choppiness:0.6,speed:1,surf:0.5,swellWaves:[{dx:1,dz:0,k:0.1,omega:0.99,amplitude:2,phase:0.2}]};
 h.event(h.mount,'gosx:scene3d:vessel-command',{detail:{nodeId:'ship',action:'helm'}});
 h.raf.flush(500);h.raf.flush(550);
 assert.deepEqual([...swells],[false]);
 query.sample=sample;
 h.handle.dispose();
});
test('mounted vessel reloads bathymetry when mapping changes with same src and refreshes ocean on reset before advance',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true});
 const origImage=h.env.context.Image,loaded: any[]=[];
 h.env.context.Image=class {
  width=1;height=1;onload: any=null;
  set src(v: string){loaded.push({src:v,img:this});}
 };
 const state = h.mount.__gosxScene3DState as unknown as { environment: { ocean: object } };
 state.environment.ocean={level:0,bathymetry:{src:'/same.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-10,maxHeight:10,encoding:'linear'}};
 h.raf.flush(500);
 assert.equal(loaded.length,1,'initial load for /same.png');
 const vesselState=h.env.context.__gosx_scene3d_vessel_physics,origCreate=vesselState.create;let resetOcean: any=null;
 vesselState.create=(...args: any[])=>{resetOcean=args[1];return origCreate(...args);};
 const updated={level:3,bathymetry:{src:'/same.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-25,maxHeight:10,encoding:'signed-sqrt'}};
 state.environment.ocean=updated;
 h.handle.resetCamera();
 assert.equal(resetOcean,updated,'reset before advance picks up updated environment.ocean');
 assert.equal(loaded.length,2,'reloads bathymetry when mapping changes with the same src: '+loaded.length);
 h.env.context.Image=origImage;
 h.handle.dispose();
});
test('mounted vessel keeps in-flight bathymetry load across same-mapping ocean replacement and drops stale load on mapping change',async()=>{
 const h=await mountScene(true,60,false,false,false,false,{navigation:true,quickBoard:true});
 const origImage=h.env.context.Image,loaded: any[]=[];
 h.env.context.Image=class {
  width=1;height=1;onload: any=null;
  set src(v: string){loaded.push({src:v,img:this});}
 };
 const query=h.env.context.__gosx_scene3d_ocean_query,origBathy=query.bathymetry;
 const installed: any[]=[];
 query.bathymetry=(_img: any,mapping: any)=>{const fn=()=>mapping.minHeight;installed.push(mapping.minHeight);return fn;};
 const origCreate=query.create;let lastFloor: any=null;
 query.create=(o: any,quality: any,floor: any,norm: any)=>{if(quality==='high')lastFloor=floor;return origCreate(o,quality,floor,norm);};
 const origCreateElement=h.env.context.document.createElement.bind(h.env.context.document);
 h.env.context.document.createElement=(tag: string)=>tag==='canvas'?{width:0,height:0,getContext:()=>({drawImage(){},getImageData:()=>({width:1,height:1,data:new Uint8Array(4)})})}:origCreateElement(tag);
 const state = h.mount.__gosxScene3DState as unknown as { environment: { ocean: object } };
 // Start load #1 with minHeight: -10.
 state.environment.ocean={level:0,bathymetry:{src:'/inflight.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-10,maxHeight:10,encoding:'linear'}};
 h.raf.flush(500);
 assert.equal(loaded.length,1);
 // Replace ocean with a new object sharing the exact same bathymetry mapping before onload fires.
 state.environment.ocean={level:1,bathymetry:{src:'/inflight.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-10,maxHeight:10,encoding:'linear'}};
 h.raf.flush(550);
 assert.equal(loaded.length,1,'same mapping does not restart image load');
 loaded[0].img.onload();
 assert.equal(lastFloor(0,0),-10,'in-flight load installs after same-mapping ocean replacement');
 // Start load #2 with minHeight: -20, then change mapping to minHeight: -30 before load #2 finishes.
 state.environment.ocean={level:1,bathymetry:{src:'/inflight.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-20,maxHeight:10,encoding:'linear'}};
 h.raf.flush(600);
 assert.equal(loaded.length,2);
 state.environment.ocean={level:1,bathymetry:{src:'/inflight.png',minX:-50,maxX:50,minZ:-50,maxZ:50,minHeight:-30,maxHeight:10,encoding:'linear'}};
 h.raf.flush(650);
 assert.equal(loaded.length,3);
 loaded[1].img.onload();
 assert.equal(lastFloor(0,0),-1e4,'stale load #2 is ignored after mapping change');
 loaded[2].img.onload();
 assert.equal(lastFloor(0,0),-30,'latest load #3 installs');
 query.bathymetry=origBathy;query.create=origCreate;h.env.context.Image=origImage;h.env.context.document.createElement=origCreateElement;
 h.handle.dispose();
});
