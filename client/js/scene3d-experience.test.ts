'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const ts=require('../runtime/node_modules/typescript');
const source=ts.transpileModule(fs.readFileSync(__dirname+'/../runtime/scene3d/mount-presentation.ts','utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
// What a day cycle reads and writes on the scene.
interface DayLight {color?:string;castShadow?:boolean;intensity?:number;directionY?:number;_lightHash?:number}
interface DayScene {
 environment:{sky:{mode:string;clouds:{coverage?:number};sunDirection?:Record<'x'|'y'|'z',number>};haze:object;envIntensity?:number;_envHash?:number};
 lights:Map<string,DayLight>;camera?:object;vessel?:object;
}
// The parts of an environment that a day cycle scales.
interface AuthoredDay {
 envIntensity:number;fogColor?:string;sky:{mode:string;intensity:number;turbidity:number;rayleigh:number};
 volumetricFog:{sunIntensity:number;sunColor?:number[]};
}
interface PublishedDay {Hour:number;HourLabel:string;Automatic:boolean}
interface PublishedView {View:string;Period:string}
function harness<Value=PublishedDay>(){const records:{name:string;value:Value}[]=[],subscriptions=new Map();const ctx:import('node:vm').Context={window:{__gosx_runtime_api:{}},Map,URL,AbortController,console,location:{href:'https://coast.test/demos',origin:'https://coast.test'},gosxSubscribeSharedSignal:(name:string,fn:(value:unknown)=>void)=>{subscriptions.set(name,fn);return()=>subscriptions.delete(name)},setSharedSignalValue:(name:string,value:Value)=>records.push({name,value}),hashLightContent:()=>1,hashEnvironmentContent:()=>1};ctx.window.__gosx_runtime_api.gosxSubscribeSharedSignal=ctx.gosxSubscribeSharedSignal;ctx.window.__gosx_runtime_api.setSharedSignalValue=ctx.setSharedSignalValue;delete ctx.gosxSubscribeSharedSignal;delete ctx.setSharedSignalValue;vm.runInNewContext(source+'\nglobalThis.api={cycle:sceneCreateDayCycle,presentation:sceneSetupPresentation};',ctx);return{ctx,records,subscriptions,api:ctx.api};}
test('day cycle is continuous, seeded, pausable and independent of camera or vessel ownership',()=>{
 const h=harness(),state:DayScene={environment:{sky:{mode:'physical',clouds:{}},haze:{}},lights:new Map([['sun',{}]]),camera:{x:3},vessel:{x:120}};
 const cycle=h.api.cycle({durationSeconds:1080,initialHour:17.5,sunLightId:'sun',seed:42,weather:true,inputSignal:'$clock',outputSignal:'$day'},state,{light:()=>17,environment:()=>23});
 cycle.advance(0);assert.equal(state.lights.get('sun')!._lightHash,17);assert.equal(state.environment._envHash,23);let a=h.records.at(-1)!.value;assert.equal(a.Hour,17.5);assert.equal(a.HourLabel,'17:30');const coverage=state.environment.sky.clouds.coverage;
 cycle.advance(270);a=h.records.at(-1)!.value;assert.equal(a.Hour,23.5);assert.ok(state.environment.envIntensity!<.03);assert.equal(state.lights.get('sun')!.intensity,0);
 h.subscriptions.get('$clock')(false);cycle.advance(540);assert.equal(h.records.at(-1)!.value.Hour,23.5);
 cycle.seek(12);cycle.advance(541);assert.equal(h.records.at(-1)!.value.Hour,12);assert.ok(state.lights.get('sun')!.intensity!>8);
 h.subscriptions.get('$clock')(true);cycle.advance(811);assert.equal(h.records.at(-1)!.value.Hour,18);
 assert.deepEqual(state.camera,{x:3});assert.deepEqual(state.vessel,{x:120});assert.notEqual(coverage,state.environment.sky.clouds.coverage);
 const second:DayScene={environment:{sky:{mode:'physical',clouds:{}},haze:{}},lights:new Map()};const c2=h.api.cycle({durationSeconds:1080,initialHour:17.5,seed:42,weather:true},second);c2.advance(0);assert.equal(second.environment.sky.clouds.coverage,coverage);
 for(let seconds=812;seconds<=3000;seconds+=37){cycle.advance(seconds);const sky=state.environment.sky;assert.ok(Object.values(sky.sunDirection!).every(Number.isFinite));assert.ok(sky.clouds.coverage!>=.18&&sky.clouds.coverage!<=.88);assert.ok(h.records.at(-1)!.value.Hour>=0&&h.records.at(-1)!.value.Hour<24);}
 cycle.dispose();assert.equal(h.subscriptions.size,0);assert.equal(h.api.cycle(null,state),null);
});
test('experience descriptors require the same origin, bound bytes and preserve authored geometry',async()=>{
 const h=harness();vm.runInNewContext(source+'\nglobalThis.load=sceneLoadExperience;',h.ctx);
 const geometry={id:'terrain'},props={experienceRef:'/api/experience',scene:geometry,background:'#123'};
 h.ctx.fetch=async()=>({ok:true,text:async()=>JSON.stringify({dayCycle:{initialHour:12},scene:{id:'foreign'},background:'#fff',__proto__:{bad:true}})});
 const result=await h.ctx.load(props);assert.equal(result.scene,geometry);assert.equal(result.background,'#123');assert.equal(result.dayCycle.initialHour,12);
 await assert.rejects(h.ctx.load({experienceRef:'https://foreign.test/experience'}),/same-origin/);
 h.ctx.fetch=async()=>({ok:true,text:async()=> 'x'.repeat(131073)});await assert.rejects(h.ctx.load(props),/descriptor budget/);
 const inline={scene:geometry};assert.equal(await h.ctx.load(inline),inline);
});

test('night lighting fades with the solar cycle and a held day avoids repeated Go signal writes',()=>{
 const h=harness(),sun:DayLight={color:'#fff',castShadow:true},night:DayLight={color:'#a8c4e8',castShadow:false};
 const state:{environment:{sky:object;haze:object;envIntensity?:number};lights:Map<string,DayLight>}={environment:{sky:{mode:'physical'},haze:{}},lights:new Map([['sun',sun],['night',night]])};
 const cycle=h.api.cycle({initialHour:0,sunLightId:'sun',nightLightId:'night',nightIntensity:.28,nightEnvIntensity:.075,inputSignal:'$clock',outputSignal:'$day'},state,{light:(l:DayLight)=>l.intensity,environment:()=>5});
 cycle.advance(0);assert.equal(sun.intensity,0);assert.equal(night.intensity,.28);assert.equal(night._lightHash,.28);assert.ok(night.directionY!<0);assert.equal(night.color,'#a8c4e8');assert.equal(night.castShadow,false);assert.equal(state.environment.envIntensity,.075);
 cycle.seek(12);cycle.advance(0);assert.equal(night.intensity,0);assert.ok(sun.intensity!>8);assert.equal(sun.castShadow,true);
 h.subscriptions.get('$clock')(false);cycle.advance(2);const count=h.records.length;
 for(let seconds=3;seconds<=63;seconds++)cycle.advance(seconds);
 assert.equal(h.records.length,count,'holding unchanged light should not rerender Go islands every fifth of a second');
 assert.equal(h.records.at(-1)!.value.Automatic,false);assert.equal(h.records.at(-1)!.value.Hour,12);
 cycle.seek(0);cycle.advance(64);assert.equal(night.intensity,.28);assert.equal(h.records.at(-1)!.value.Hour,0);
 cycle.dispose();assert.equal(h.subscriptions.size,0);
});
test('an authored EnvIntensity scales the night as it scales the noon',()=>{
 const at=(hour:number,envIntensity?:number)=>{const state={environment:{envIntensity},lights:new Map()};harness().api.cycle({initialHour:hour,sunLightId:'sun',nightEnvIntensity:.075},state).advance(0);return state.environment.envIntensity!;};
 for(const hour of [0,5.9,12])assert.ok(Math.abs(at(hour,2)-2*at(hour))<1e-12,`at ${hour}:00, ${at(hour,2)} against ${at(hour)}`);
 assert.equal(at(0,2),.15);
});
// --- presentation period races (deferred fetch / applyCommands) ---
type PresentationCommand={period:string};
type PresentationSignal={View?:string;Period?:string;Revision?:number};
type PresentationGate={promise:Promise<void>;resolve:()=>void};
type PresentationFetchResponse={ok:boolean;json:()=>Promise<{commands:PresentationCommand[]}>};
type PresentationFetchEntry={url:URL;signal:AbortSignal|undefined;resolve:(response:PresentationFetchResponse)=>void};
type PresentationHandle={applyCommands:(commands:PresentationCommand[])=>void|Promise<void>;setCamera:(camera:string)=>void;setDayHour:(hour:number)=>void};
function presentationFixture(applyGate:PresentationGate|null){
 const h=harness<PublishedView>();const ctx=h.ctx as typeof h.ctx&{document:{pointerLockElement:null};fetch:(href:string,opts?:{signal?:AbortSignal})=>Promise<PresentationFetchResponse>;window:typeof h.ctx.window&{addEventListener:()=>void;removeEventListener:()=>void}};ctx.document={pointerLockElement:null};ctx.window.addEventListener=()=>{};ctx.window.removeEventListener=()=>{};
 const fetches:PresentationFetchEntry[]=[],applied:PresentationCommand[][]=[],cameras:string[]=[],hours:number[]=[],attrs:Record<string,string>={};const scope={setAttribute:(k:string,v:string)=>{attrs[k]=v;}};
 const mount={closest:()=>scope,getAttribute:()=>null,querySelector:()=>null,addEventListener:()=>{},removeEventListener:()=>{},dispatchEvent:()=>{}};
 ctx.fetch=(href:string,opts?:{signal?:AbortSignal})=>{let resolve:PresentationFetchEntry['resolve']=()=>{};const promise=new Promise<PresentationFetchResponse>(r=>{resolve=r;});fetches.push({url:new URL(href),signal:opts?.signal,resolve});return promise;};
 const handle:PresentationHandle={applyCommands:async(commands:PresentationCommand[])=>{applied.push(commands);if(applyGate&&applied.length===1)await applyGate.promise;},setCamera:(c:string)=>{cameras.push(c);},setDayHour:(hr:number)=>{hours.push(hr);}};
 const config={initialView:'a',initialPeriod:'noon',inputSignal:'$in',outputSignal:'$out',endpoint:'/api/presentation',views:[{id:'a',camera:'cam-a',label:'A'},{id:'b',camera:'cam-b',label:'B'}],periods:[{id:'noon',hour:12},{id:'blue-hour',hour:17.5},{id:'dusk',hour:19}]};
 const dispose=h.api.presentation(mount,{presentation:config},handle,()=>{});
 const send=(value:PresentationSignal)=>{h.subscriptions.get('$in')(value);};
 const respond=(index:number,commands:PresentationCommand[])=>{fetches[index]!.resolve({ok:true,json:async()=>({commands})});};
 return {h,fetches,applied,cameras,hours,attrs,dispose,send,respond,handle,last:()=>h.records.at(-1)!.value};
}
async function tick(){await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));}
function deferred():PresentationGate{let resolve:()=>void=()=>{};const promise=new Promise<void>(r=>{resolve=()=>r(undefined);});return {promise,resolve};}
test('reselecting the applied period invalidates a pending fetch that ignores abort',async()=>{
 const f=presentationFixture(null);
 f.send({View:'a',Period:'blue-hour',Revision:1});await tick();assert.equal(f.fetches.length,1);assert.equal(f.fetches[0]!.url.searchParams.get('from'),'noon');
 f.send({View:'b',Period:'noon',Revision:2});await tick();assert.equal(f.fetches[0]!.signal!.aborted,true);
 f.respond(0,[{period:'blue-hour'}]);await tick();
 assert.deepEqual(f.applied,[],'stale blue-hour commands must not apply');
 assert.equal(f.last().Period,'noon');assert.equal(f.last().View,'b');assert.deepEqual(f.cameras,['cam-b']);assert.deepEqual(f.hours,[]);f.dispose();
});
test('advancing to a third period wins and a stale combined view does not overwrite a newer view-only change',async()=>{
 const f=presentationFixture(null);
 f.send({View:'a',Period:'blue-hour',Revision:1});await tick();
 f.send({View:'b',Revision:2});assert.deepEqual(f.cameras,['cam-b'],'view-only applies while period fetch is pending');
 f.send({Period:'dusk',Revision:3});await tick();
 assert.equal(f.fetches.length,2,'dusk fetch starts immediately, not serialized behind the pending blue-hour fetch');
 assert.equal(f.fetches[1]!.url.searchParams.get('period'),'dusk');assert.equal(f.fetches[1]!.url.searchParams.get('from'),'noon');
 assert.equal(f.fetches[0]!.signal!.aborted,true);
 f.respond(0,[{period:'blue-hour'}]);await tick();assert.deepEqual(f.applied,[],'obsolete blue-hour response is ignored');
 f.respond(1,[{period:'dusk'}]);await tick();
 assert.deepEqual(f.applied,[[{period:'dusk'}]]);assert.deepEqual(f.cameras,['cam-b'],'stale combined view a must not be reapplied');
 assert.equal(f.last().Period,'dusk');assert.equal(f.last().View,'b');assert.deepEqual(f.hours,[19]);f.dispose();
});
test('period commits serialize around a pending applyCommands and recompute from the actually applied period',async()=>{
 const gate=deferred(),f=presentationFixture(gate);
 f.send({View:'a',Period:'blue-hour',Revision:1});await tick();f.respond(0,[{period:'blue-hour'}]);await tick();
 assert.deepEqual(f.applied,[[{period:'blue-hour'}]],'first applyCommands is in flight');
 f.send({Period:'dusk',Revision:2});await tick();assert.equal(f.fetches.length,1,'dusk fetch waits for pending applyCommands');
 gate.resolve();await tick();assert.equal(f.fetches.length,2);assert.equal(f.fetches[1]!.url.searchParams.get('from'),'blue-hour','recomputed from the period actually applied');
 f.respond(1,[{period:'dusk'}]);await tick();
 assert.deepEqual(f.applied,[[{period:'blue-hour'}],[{period:'dusk'}]]);assert.equal(f.last().Period,'dusk');assert.deepEqual(f.hours,[19],'superseded blue-hour never sets the day hour');f.dispose();
});
test('reselecting while applyCommands is pending ends at the requested period; disposal never publishes',async()=>{
 const gate=deferred(),f=presentationFixture(gate);
 f.send({Period:'blue-hour',Revision:1});await tick();f.respond(0,[{period:'blue-hour'}]);await tick();assert.equal(f.applied.length,1);
 f.send({Period:'noon',Revision:2});await tick();gate.resolve();await tick();
 assert.equal(f.fetches.length,2);assert.equal(f.fetches[1]!.url.searchParams.get('from'),'blue-hour');
 f.respond(1,[{period:'noon'}]);await tick();assert.equal(f.last().Period,'noon');f.dispose();
 const g=presentationFixture(null);const before=g.h.records.length;
 g.send({Period:'blue-hour',Revision:1});await tick();g.dispose();g.respond(0,[{period:'blue-hour'}]);await tick();
 assert.equal(g.h.records.length,before,'no publish after disposal');assert.deepEqual(g.applied,[]);assert.equal(g.fetches[0]!.signal!.aborted,true);
});
test('combined view+period pending then view-only: newer view wins and stale period never leaks into its publish',async()=>{
 const f=presentationFixture(null);
 f.send({View:'b',Period:'blue-hour',Revision:1});await tick();assert.equal(f.fetches.length,1);assert.deepEqual(f.cameras,[]);
 f.send({View:'a',Revision:2});assert.deepEqual(f.cameras,['cam-a'],'view-only applies while combined fetch is pending');
 assert.equal(f.last().View,'a');assert.equal(f.last().Period,'noon','view-only publish must not leak the pending period');
 f.respond(0,[{period:'blue-hour'}]);await tick();
 assert.deepEqual(f.applied,[[{period:'blue-hour'}]],'original fetch finishes directly after the newer view-only selection');assert.deepEqual(f.cameras,['cam-a'],'stale combined view b must not reset the newer camera');
 assert.equal(f.last().View,'a','newer view-only selection is retained');assert.equal(f.last().Period,'blue-hour','original requested period publishes');assert.deepEqual(f.hours,[17.5]);f.dispose();
});
test('synchronous applyCommands throw leaves published state unchanged and a later request succeeds from the last applied period',async()=>{
 const f=presentationFixture(null);let calls=0;
 f.handle.applyCommands=commands=>{calls++;if(calls===1)throw new Error('sync boom');f.applied.push(commands);};
 const before=f.last();f.send({View:'b',Period:'blue-hour',Revision:1});await tick();f.respond(0,[{period:'blue-hour'}]);await tick();
 assert.equal(calls,1);assert.deepEqual(f.applied,[]);assert.deepEqual(f.last(),before,'published state unchanged after synchronous throw');assert.deepEqual(f.cameras,[]);assert.deepEqual(f.hours,[]);
 f.send({Period:'dusk',Revision:2});await tick();assert.equal(f.fetches.length,2,'later request is not held behind the failed apply');assert.equal(f.fetches[1]!.url.searchParams.get('from'),'noon','later request starts from the last applied period');
 f.respond(1,[{period:'dusk'}]);await tick();assert.deepEqual(f.applied,[[{period:'dusk'}]]);assert.equal(f.last().Period,'dusk');assert.deepEqual(f.hours,[19]);f.dispose();
});
test('rejected applyCommands leaves published state unchanged and a later request succeeds from the last applied period',async()=>{
 const f=presentationFixture(null);let calls=0;
 f.handle.applyCommands=async commands=>{calls++;if(calls===1)throw new Error('async boom');f.applied.push(commands);};
 const before=f.last();f.send({View:'b',Period:'blue-hour',Revision:1});await tick();f.respond(0,[{period:'blue-hour'}]);await tick();
 assert.equal(calls,1);assert.deepEqual(f.applied,[]);assert.deepEqual(f.last(),before,'published state unchanged after rejection');assert.deepEqual(f.cameras,[]);assert.deepEqual(f.hours,[]);
 f.send({Period:'dusk',Revision:2});await tick();assert.equal(f.fetches.length,2,'later request is not held behind the failed apply');assert.equal(f.fetches[1]!.url.searchParams.get('from'),'noon','later request starts from the last applied period');
 f.respond(1,[{period:'dusk'}]);await tick();assert.deepEqual(f.applied,[[{period:'dusk'}]]);assert.equal(f.last().Period,'dusk');assert.deepEqual(f.hours,[19]);f.dispose();
});
test('invalid and duplicate-revision presentation requests are ignored',async()=>{
 const f=presentationFixture(null);const before=f.h.records.length;
 f.send({View:'nope',Period:'nope',Revision:1});await tick();assert.equal(f.h.records.length,before);assert.equal(f.fetches.length,0);
 f.send({Period:'blue-hour',Revision:2});f.send({Period:'dusk',Revision:2});await tick();assert.equal(f.fetches.length,1);assert.equal(f.fetches[0]!.url.searchParams.get('period'),'blue-hour');
 f.dispose();
});
test('a day cycle scales what the scene authored', () => {
 const run = (environment: AuthoredDay, sun: DayLight) => {
  const h = harness(), state = { environment, lights: new Map([['sun', sun]]) };
  const cycle = h.api.cycle({ initialHour: 12, sunLightId: 'sun' }, state, { light: () => 1, environment: () => 1, color: (value: string) => value === '#ff0000' ? [1, 0, 0, 1] : [0, 0, 1, 1] });
  cycle.advance(0); cycle.advance(1); cycle.advance(1);
  return { state, cycle };
 };
 const plain = run({ envIntensity: 1, sky: { mode: 'physical', intensity: 1, turbidity: 0, rayleigh: 0 }, volumetricFog: { sunIntensity: 2.5 } }, { color: '#f3fbff' });
 const own = run({ envIntensity: 2, fogColor: '#ff0000', sky: { mode: 'physical', intensity: 2, turbidity: 8, rayleigh: 3 }, volumetricFog: { sunColor: [.5, 0, 0], sunIntensity: 5 } }, { color: '#ff0000' });
 const near = (a: number, b: number, name: string) => assert.ok(Math.abs(a - b) < 1e-9, `${name}: ${a} != ${b}`);
 const a = plain.state.environment, b = own.state.environment;
 for (const [name, got, want] of [['sky', a.sky.intensity, .65], ['turbidity', a.sky.turbidity, 3.5], ['rayleigh', a.sky.rayleigh, 1.2], ['env', a.envIntensity, .85], ['fog sun', a.volumetricFog.sunIntensity, 2.5]] as const) near(got, want, name);
 assert.equal(a.fogColor, '#99b3b8');
 // Go sends a fog sun colour only when the scene authored one.
 for (const [i, want] of [1, 244 / 255, 230 / 255].entries()) near(a.volumetricFog.sunColor![i], want, 'the cycle sun colour');
 for (const [name, got, want] of [['authored sky', b.sky.intensity, 1.3], ['authored turbidity', b.sky.turbidity, 8], ['authored rayleigh', b.sky.rayleigh, 3], ['authored env', b.envIntensity, 1.7], ['authored fog sun', b.volumetricFog.sunIntensity, 5], ['authored fog sun red', b.volumetricFog.sunColor![0], .5]] as const) near(got, want, name);
 assert.equal(b.fogColor, '#ff0000');
 assert.equal(plain.state.lights.get('sun')!.color, '#fff4e6');
 assert.equal(own.state.lights.get('sun')!.color, '#ff0000');
 // A value authored again while the cycle runs becomes the new base.
 b.envIntensity = 4; own.cycle.advance(2); near(b.envIntensity, 3.4, 'authored again');
});
test('a day cycle moves the lights of a scene without a physical sky', () => {
 const h = harness(), sun: DayLight = {}, state = { environment: { envIntensity: 1 }, lights: new Map([['sun', sun]]) };
 const cycle = h.api.cycle({ initialHour: 12, sunLightId: 'sun' }, state);
 assert.ok(cycle);
 cycle.advance(0);
 assert.ok(sun.intensity! > 8 && sun.directionY! < 0, JSON.stringify(sun));
});
