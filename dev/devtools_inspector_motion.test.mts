import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {webcrypto} from "node:crypto";
import vm from "node:vm";
import {FakeDocument, FakeElement, FakeListenerTarget} from "../client/js/runtime-test-harness.ts";
import { readBuilt } from "../client/js/built-runtime.mts";
import { transpileRuntimeSource } from "../client/js/runtime-source.ts";

const read = name => readFileSync(new URL(name,import.meta.url),"utf8");
const core = transpileRuntimeSource("bootstrap-src/06-motion-core.ts");
const transport = transpileRuntimeSource("../runtime/motion/transport.ts"), track = transpileRuntimeSource("../runtime/motion/track.ts");
const studio = read("./devtools_inspector_motion.js"), inspector = read("../server/devtools_inspector.js");
const controller = readBuilt("bootstrap-controller-input.js");
const copy = v => JSON.parse(JSON.stringify(v));
const sha = "a".repeat(64), nextSHA = "b".repeat(64);
const ok = (body, status=200, headers={}) => new Response(JSON.stringify(body),{status,headers});
// The same code for a second program with the same ID.
const again = (sites,by) => sites.map(s=>({...s,line:s.line+by,...(s.program ? {} : {owner:1})}));
const frame = () => new Promise(resolve=>setImmediate(resolve));

class Style {
  priority = new Map();
  getPropertyValue(n) {return this[n] || "";}
  getPropertyPriority(n) {return this.priority.get(n) || "";}
  setProperty(n,v,p="") {this[n]=String(v); this.priority.set(n,p);}
  removeProperty(n) {delete this[n]; this.priority.delete(n);}
}
class Element extends FakeElement {
  constructor(tag,doc) { super(tag,doc); this.style=new Style(); }
  dispatchEvent(e) {e.target ||= this;return super.dispatchEvent(e);}
  append(...items) { for (const el of items) this.appendChild(el); }
  replaceChildren(...items) {this.innerHTML=""; this.append(...items);}
  get classList() {return {toggle:(cls,on)=>{const s=new Set(this.className.split(" ")); if(on)s.add(cls);else s.delete(cls);this.className=[...s].join(" ");}};}
  get className() {return this.getAttribute("class") || "";}
  set className(v) {this.setAttribute("class",v);}
  get isConnected() {return this.ownerDocument.documentElement.contains(this);}
  get valueAsNumber() {return Number(this.value);}
  setAttribute(name,value) {
    super.setAttribute(name,value);
    if (name === "style") for (const d of value.split(";")) {
      const i=d.indexOf(":"); if(i<0) continue;
      const prop=d.slice(0,i).trim().toLowerCase(), raw=d.slice(i+1).trim(), priority=/!\s*important$/i;
      if (!priority.test(raw) && this.style.getPropertyPriority(prop)) continue;
      this.style.setProperty(prop,raw.replace(priority,"").trimEnd(),priority.test(raw)?"important":"");
    }
  }
}
class Point { constructor(x=0,y=0,z=0,w=1) {Object.assign(this,{x,y,z,w});} }
// Minimal column-major DOMMatrix fixture, including homogeneous coordinates.
// Browser projection/view matrices below come directly from the renderer.
class Matrix {
  constructor(a) {
    if (typeof a === "string") {
      const m = a.match(/^matrix3d\((.*)\)$/);
      assert.ok(m,"unexpected computed transform "+a); a=m[1].split(",").map(Number);
    }
    this.m=a || [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
  }
  set m34(v) {this.m[11]=v;}
  transformPoint(p) {
    const v=[p.x,p.y,p.z,p.w];
    return new Point(...[0,1,2,3].map(i=>v.reduce((sum,n,j)=>sum+n*this.m[j*4+i],0)));
  }
  multiply(other) {
    return new Matrix(Array.from({length:16},(_,i)=>[0,1,2,3].reduce((v,k)=>v+this.m[k*4+i%4]*other.m[i-i%4+k],0)));
  }
  translate(x=0,y=0,z=0) {const t=new Matrix();t.m.splice(12,3,x,y,z);return this.multiply(t);}
  inverse() {
    const rows=[0,1,2,3].map(i=>[...this.m.filter((_,k)=>k%4===i),...[0,1,2,3].map(k=>Number(i===k))]);
    for (let i=0;i<4;i++) {
      const j=rows.findIndex((r,k)=>k>=i && Math.abs(r[i])>1e-12);
      assert.notEqual(j,-1); [rows[i],rows[j]]=[rows[j],rows[i]];
      rows[i]=rows[i].map(v=>v/rows[i][i]);
      for (let k=0;k<4;k++) if(k!==i) rows[k]=rows[k].map((v,j)=>v-rows[k][i]*rows[i][j]);
    }
    return new Matrix(this.m.map((_,i)=>rows[i%4][4+(i>>2)]));
  }
}
function fixture(opts={}) {
  const document = new FakeDocument(), window = new FakeListenerTarget(), timers=new Set(), observers=[], requests=[];
  document.createElement=tag=>new Element(tag,document);
  document.head.append=(el)=>{
    document.head.appendChild(el);
    if(el.tagName==="SCRIPT" && opts.lazy){
      requests.push({url:el.src});
      queueMicrotask(()=>{run(transport);el.onload();});
    }
  };
  document.body.append=(el)=>document.body.appendChild(el);
  document.styleSheets=[];
  document.currentScript={dataset:{gosxMotionProject:"test"}};
  document.disableCanvas2D=true;
  const store=opts.store || new Map();
  const storage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k),
    get length(){return store.size;},key:i=>[...store.keys()][i]};
  const location=new URL(opts.page || "/","http://dev.test/");
  const ctx=vm.createContext({window,document,console:{...console,info(){}},performance,DOMMatrix:Matrix,DOMPoint:Point,
    URL,URLSearchParams,setTimeout,clearTimeout,queueMicrotask,location,crypto:webcrypto,
    setInterval:fn=>{timers.add(fn);return fn;},clearInterval:fn=>timers.delete(fn),
    CustomEvent:class {constructor(type,{detail}){this.type=type;this.detail=detail;}},
    MutationObserver:class {constructor(fn){this.fn=fn;observers.push(this);} observe(el,opts){this.el=el;this.opts=opts;} disconnect(){this.el=null;}},
    CSS:{supports:()=>!!opts.compiled},
    getComputedStyle:el=>({transform:el.matrix || "none",transformOrigin:"0px 0px 0px",perspective:"none",perspectiveOrigin:"0px 0px",...el.computed}),
    fetch:async(url,init)=>{
      requests.push({url:String(url),init});
      if (!init && new URL(url).searchParams.get("field")==="pose") return ok({value:{Position:[0,0,0],Rotation:[0,0,0],Scale:[1,1,1]},revision:sha});
      if (!init && new URL(url).searchParams.has("node")) return opts.literal ? ok({value:opts.literal,revision:sha}) : ok({},404);
      if (!init && opts.older) return ok({},409);
      if (!init) return ok(sites.filter(s=>s.file === new URL(url).searchParams.get("file")));
      return r.respond(JSON.parse(init.body));
    }});
  Object.assign(window,{location,localStorage:storage,console:{info(){},error:console.error},__gosx:{host:{controllers:{}}},document,
    requestAnimationFrame:fn=>setTimeout(()=>fn(performance.now()),1),cancelAnimationFrame:clearTimeout,
    matchMedia:()=>({matches:!!opts.reduced,addEventListener(){}})});
  const run=src=>vm.runInContext(src,ctx);
  const program=opts.program || {version:1,id:"studio",transport:{durationMs:1000},signals:[
    {id:"play",kind:"playhead"},{id:"gain",kind:"tween",from:0,to:1,duration:1},
    {id:"scroll",kind:"scroll",source:{kind:"scroll",axis:"y"}},
    {id:"keys",kind:"track",input:"play",arity:2,frames:[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]}],
    bindings:[{signal:"gain",target:"style",selector:"#target",property:"opacity"},
      {signal:"scroll",target:"cssVar",selector:"#target",property:"--progress"},
      {signal:"keys",target:"sceneNode",selector:"#scene",node:"mesh",property:"position"}],
    cssCompiled:opts.compiled?[1]:[]};
  const root=document.createElement("section"), target=document.createElement("div"), mount=document.createElement("div");
  const canvas=document.createElement("canvas"); canvas.getBoundingClientRect=()=>({left:100,top:50,width:400,height:200});
  mount.append(canvas); mount.setAttribute("data-gosx-scene3d-backend","webgl");mount.id="scene";
  target.id="target";root.append(target);if(!opts.domOnly && !opts.late) root.append(mount);document.body.append(root);
  const origin={file:"a.go",line:5,column:1,sha256:sha,editable:true};
  const origins={schema:1,programId:program.id,program:origin,signals:{}}, sites=[];
  for (const [index,s] of program.signals.entries()) {
    const file=opts.twoFiles && index===1 ? "b.go" : "a.go";
    const o=origins.signals[s.id]={file,line:10+index,column:3,sha256:sha,editable:true};
    const fields=Object.fromEntries(["from","to","duration","mass","stiffness","damping","velocity","min","max","frames"]
      .filter(field=>s[field]!==undefined).map(field=>[field,copy(s[field])]));
    sites.push({...o,signalId:s.id,...(file==="a.go" && {owner:0}),fields:{...fields,axis:s.source?.axis,selector:s.source?.selector ?? "",ease:s.ease || {missing:true}}});
  }
  if(opts.stagger) {
    origins.stagger=[{...origins.signals.keys,line:20,signalId:"keys",trackIds:[5,3,1]}];
    sites.push({...origins.stagger[0],recipe:true,owner:0,fields:{"stagger.delay":.25,"stagger.from":0,"stagger.fromIdx":{missing:true},"stagger.grid":{missing:true}},trackIndex:1});
  }
  sites.push({...origin,signalId:"",fields:{},program:true});
  opts.source?.(origins,sites);
  root.setAttribute("data-gosx-motion-program",JSON.stringify(program));
  root.setAttribute("data-gosx-motion-origins",JSON.stringify(origins));
  if(opts.compiled) root.setAttribute("data-gosx-motion-scope","studio");
  let clock={timeSeconds:.4,paused:false,pending:false}, writes=[];
  mount.__gosxScene3DHandle={getAnimationClock:()=>clock,setAnimationClock:v=>{clock={paused:true,pending:false,...v};},
    getCamera:()=>({kind:"perspective",fov:90,x:0,y:0,z:10,near:.1,far:100,rotationX:0,rotationY:0,rotationZ:0,...opts.camera})};
  const obj={id:"mesh",sourceFile:"a.go",parentMatrix:[2,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],x:0,y:0,z:0};
  mount.__gosxScene3DState={objects:new Map([["mesh",obj]])};
  run(core);
  const m=window.__gosx.motion;
  m.attachScene(mount,{write:(_binding,v)=>{writes.push(copy(v));},invalidate(){}});
  run(track);if(!opts.lazy) run(transport);
  if(opts.extensionFirst) {run(studio);run(inspector);timers.forEach(fn=>fn());} else {run(inspector);run(studio);}
  const api=window.__gosx_inspector.motion;
  const notify=(el,change)=>observers.filter(o=>o.el===el).forEach(o=>o.fn([change]));
  const event=(el,type,fields={})=>{const e={type,target:el,currentTarget:el,button:0,preventDefault(){this.prevented=true;},...fields};el.dispatchEvent(e);return e;};
  const r={window,root,target,mount,canvas,document,api,run,ctx,sites,m,obj,event,notify,store,requests,writes,clock:()=>clock,
    respond:body=>ok({ok:true,results:body.edits.map(e=>({file:e.file,field:e.field,ok:true}))},200,{"X-GoSX-Studio-Revisions":JSON.stringify(Object.fromEntries(body.edits.map(e=>[e.file,nextSHA])))}),
    storageKey:()=>[...store.keys()].find(k=>k.endsWith(JSON.stringify(["test",JSON.stringify([program.id,origin.file,origin.line,origin.column])]))),
    draft:()=>JSON.parse(store.get(r.storageKey())),
    async open(){
      window.__gosx_inspector.open(); const panel=window.__gosx_inspector.state.panel;
      notify(document.body,{type:"childList",target:document.body,addedNodes:[panel],removedNodes:[]});
      await this.button("Motion"); await api.select(root); await frame();
    },
    body:()=>document.querySelector(".ln-motion-controls"),
    async button(text){const b=document.querySelectorAll("button").find(b=>b.textContent===text);
      assert.ok(b,"missing button "+text); event(b,"click");await frame();},
    control(label){const l=this.body().querySelectorAll("label").find(l=>l.firstChild.textContent===label);
      assert.ok(l,"missing control "+label+" in "+this.body().textContent);return l.children.at(-1);},
    async change(label,value,type="change"){const el=this.control(label);el.value=String(value);event(el,type);await frame();},
    async late(){root.append(mount);notify(root,{type:"childList",target:root,addedNodes:[mount],removedNodes:[]});await frame();},
    close(){window.__gosx_inspector.close();document.dispatchEvent({type:"gosx:navigate"});api.dispose();m.disposePrograms(root);},
    pick:async(el,x,y)=>{await r.button("Pick target");document.elementFromPoint=()=>el;event(document,"pointerdown",{target:el,clientX:x,clientY:y});await frame();}
  };
  return r;
}
async function waitFor(check) {
  const limit=performance.now()+2000;
  while (!check()) {if(performance.now()>limit) assert.fail("condition timed out");await new Promise(r=>setTimeout(r,2));}
}

for (const [name,opts] of Object.entries({standard:{},compiled:{compiled:true},late:{late:true},reduced:{reduced:true},DOM:{domOnly:true,extensionFirst:true}})) {
  test("one pose, ownership and release · "+name,async t=>{
    const r=fixture(opts); t.after(()=>r.close());
    const old=r.m.transport(r.root).state(), clock=r.clock();
    assert.equal(r.api.listPrograms()[0].root,r.root);
    await r.open();
    if(opts.late) await r.late();
    await r.change("Signal","scroll");
    await r.change("Source progress (0…1)",.4,"input");
    const snapshots=[];
    for(const ms of [0,750,250,750]){
      await r.api.seek(ms);
      if(ms===750)snapshots.push([Number(r.target.style.opacity),r.writes.at(-1),r.clock().timeSeconds]);
    }
    assert.deepEqual(snapshots[0],snapshots[1]);
    assert.equal(snapshots[0][0],opts.reduced?1:.75);
    if(!opts.domOnly) {assert.deepEqual(snapshots[0][1],opts.reduced?[2,1,0]:[1.5,.75,0]);assert.equal(snapshots[0][2],opts.reduced?0:.75);}
    assert.equal(r.target.style["--progress"],"0.4");assert.equal(r.root.hasAttribute("data-gosx-motion-scope"),false);
    assert.equal(r.api.listPrograms().length,1);
    r.api.dispose();
    assert.equal(r.root.hasAttribute("data-gosx-motion-scope"),!!opts.compiled);
    assert.deepEqual(r.m.transport(r.root).state(),old);
    assert.deepEqual(r.clock(),clock);
  });
}

test("three persisted slots, keyboard batch, conflicts, retry and edits during save",async t=>{
  const store=new Map();
  let r=fixture({store});t.after(()=>r.close());
  await r.open();await r.api.seek(750);
  await r.change("Signal","gain");
  for (const [i,s] of ["v1","v2","v3"].entries()) {
    await r.api.useSlot(s);await r.change("End",i+2);await r.change("End",i+3);
    assert.equal(r.draft().slots[s].edits[0].expected,1);
  }
  r.close(); r=fixture({store});await r.open();
  const reads=r.requests.length;
  for (const [i,s] of ["v1","v2","v3"].entries()) {
    await r.api.useSlot(s);assert.equal(Number(r.target.style.opacity),.75*(i+3));
    assert.equal(r.draft().playheadMs,750);
  }
  assert.equal(r.requests.length,reads);
  const expected={file:"a.go",line:11,column:3,baseSha256:sha,motion:{programId:"studio",signalId:"gain"},field:"to",op:"set",expected:1,value:5};
  const success=r.respond;
  r.respond=()=>ok({ok:false,error:"changed"},409);
  const key=r.event(r.document,"keydown",{key:"s",metaKey:true});
  assert.ok(key.prevented);await waitFor(()=>r.requests.at(-1).init);await frame();
  assert.deepEqual(JSON.parse(r.requests.at(-1).init.body).edits,[expected]);
  r.respond=()=>{throw new Error("offline");};await assert.rejects(r.api.commit(),/offline/);
  assert.deepEqual(r.draft().slots.v3.edits,[expected]);
  let release;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(success(body)));
  const save=r.api.commit();await waitFor(()=>release);
  await r.change("Signal","gain");await r.change("End",8);release();await save;
  assert.deepEqual(r.draft().slots.v3.edits,[{...expected,baseSha256:nextSHA,expected:5,value:8}]);
  assert.deepEqual(r.draft().slots.v2.edits,[{...expected,baseSha256:nextSHA,expected:5,value:4}]);
  r.respond=success; await r.api.commit();
  assert.equal(r.draft().slots.v3.edits.length,0);
  assert.equal(r.draft().slots.v1.edits.length,1);
});
test("partial rename acknowledgement clears only files on disk",async t=>{
  const r=fixture({twoFiles:true});t.after(()=>r.close());await r.open();
  await r.change("Signal","gain");await r.change("End",4);
  await r.change("Signal","scroll");await r.change("Axis","x");
  let lost;const success=r.respond;
  r.respond=body=>{
    if(!lost){lost=copy(body);throw Error("dropped partial response");}
    assert.deepEqual(body,lost);
    return ok({ok:false,error:"rename failed",results:[{ok:true,file:"a.go",field:"axis"}]},500,{"X-GoSX-Studio-Revisions":JSON.stringify({"a.go":nextSHA})});
  };
  await assert.rejects(r.api.commit(),/dropped partial response/);
  await assert.rejects(r.api.commit(),/rename failed/);
  assert.deepEqual(r.draft().slots.v1.edits.map(e=>e.file),["b.go"]);
  r.respond=body=>{assert.notEqual(body.idempotencyKey,lost.idempotencyKey);return success(body);};
  await r.api.commit();assert.deepEqual(r.draft().slots.v1.edits,[]);
});
test("spring replay at 240 Hz, retarget history, Bézier overshoot, recipe shifts and isolated scroll",async t=>{
  const program={version:1,id:"studio",signals:[
    {kind:"scroll",id:"input",source:{axis:"y"}},{kind:"spring",id:"spring",input:"input",from:0,mass:1,damping:6,stiffness:120,velocity:.1},
    {kind:"playhead",id:"clock"},{kind:"track",input:"clock",id:"keys",frames:[{at:.25,value:0},{at:1.25,value:1}]},
    {kind:"tween",id:"ease",from:0,to:1,duration:1}],bindings:[
    {target:"cssVar",signal:"spring",selector:"#target",property:"--spring"},
    {target:"cssVar",signal:"keys",selector:"#target",property:"--track"},
    {target:"cssVar",signal:"ease",selector:"#target",property:"--ease"}]};
  const r=fixture({program,stagger:true});t.after(()=>r.close());await r.open();
  r.window.scrollTo=()=>assert.fail("Studio scrolled document");
  await r.api.seek(250);await r.change("Source progress (0…1)",1,"input");
  await r.api.seek(750);const v=Number(r.target.style["--spring"]);
  let x=0,vel=.1;
  for(let i=1;i<=180;i++){vel+=(120*((i>=60?1:0)-x)-6*vel)/240;x+=vel/240;}
  assert.ok(Math.abs(x-v)<1e-12);
  await r.api.seek(0);await r.api.seek(750);assert.equal(Number(r.target.style["--spring"]),v);
  await r.change("Signal","ease");await r.change("Ease [x1, y1, x2, y2]","[-1,2,4,2]");
  assert.deepEqual(r.draft().slots.v1.edits[0].value,{kind:4,args:[0,2,1,2]});
  await r.api.seek(500);assert.ok(Number(r.target.style["--ease"])>1);
  await r.change("Signal","keys");await r.change("Delay (s)",.5);
  const e=r.draft().slots.v1.edits.at(-1);assert.equal(e.line,20);assert.equal(e.expected,.25);
  await r.api.seek(750);assert.equal(Number(r.target.style["--track"]),.25);
});

function cameraMath() {
  const math = read("../client/js/bootstrap-src/11-scene-math.ts");
  const pbr = read("../client/js/bootstrap-src/16c-scene-shared-pbr.ts");
  const core = read("../client/js/bootstrap-src/10-runtime-scene-core.ts");
  const section=(s,a,b)=>s.slice(s.indexOf("  function "+a+"("),s.indexOf("  function "+b+"("));
  return [
    "const sceneRenderCamera = c=>c, sceneNumber=(n,d)=>Number.isFinite(n)?n:d;",
    section(core,"sceneOrthographicBounds","sceneCameraEquivalent"),
    section(pbr,"scenePBRViewMatrix","sceneSpotShadowLightSpaceMatrix"),
    "const sceneRotatePoint = p=>p;", // Fixture cameras have identity orientation.
    section(math,"sceneScreenToRay","sceneRayIntersectYPlane"),
    "window.__gosx_scene3d_api={scenePBRViewMatrix,scenePBRProjectionMatrixForCamera};"
  ].join("\n");
}
function sceneInput(r) {
  r.run(cameraMath());
  r.run(controller);
  const requests=[],commands=[];
  r.mount.addEventListener("gosx:scene3d:pick-request",e=>{
    requests.push(copy(e.detail));
    r.mount.dispatchEvent({type:"gosx:scene3d:input",detail:{kind:"ray",input:{requestId:"unrelated",hit:null}}});
    r.window.__gosx.host.controllers.pickScene(r.mount,e.detail,r.canvas,()=>({}),()=>({camera:r.mount.__gosxScene3DHandle.getCamera()}),
      pointer=>({pointer:{x:pointer.clientX-100,y:pointer.clientY-50},metrics:{width:400,height:200},target:{object:r.obj}}),r.run("sceneScreenToRay"));
  });
  r.window.__gosx.scene3d={dispatchCommands:async(handle,batch)=>{
    assert.equal(handle,r.mount.__gosxScene3DHandle);commands.push(copy(batch));
    if(r.rejectCommand){r.rejectCommand=false;return {applied:false};}
    Object.assign(r.obj,batch[0].data);return {applied:true};
  }};
  return {requests,commands};
}
function handle(r,axis) {
  const b=r.document.querySelector(".ln-motion-gizmo")?.querySelectorAll("button").find(b=>b.dataset.axis===axis);
  assert.ok(b,"missing "+axis+" handle: "+r.document.querySelector(".ln-motion-status")?.textContent);
  return b;
}
async function drag(r,h,dx,dy,end="pointerup"){
  const x=parseFloat(h.style.left), y=parseFloat(h.style.top);
  const send=(type,delta)=>r.event(h,type,{pointerId:7,clientX:x+dx*delta,clientY:y+dy*delta});
  send("pointerdown",0);send("pointermove",.5);send("pointermove",1);
  await new Promise(resolve=>setTimeout(resolve,8));
  if(!end) return;
  if(end==="Escape") r.event(r.document,"keydown",{key:"Escape"});
  else send(end,1);
  await new Promise(resolve=>setTimeout(resolve,8));
}
for (const kind of ["perspective","orthographic"]) {
  test("ray pick, projected handles, local transform, key insertion and cancel · "+kind,async t=>{
    const r=fixture({camera:{kind,zoom:1,left:-20,right:20,top:10,bottom:-10}});
    const {requests,commands}=sceneInput(r);t.after(()=>r.close());await r.open();
    await r.pick(r.canvas,300,150);
    const h=handle(r,"x");
    assert.equal(parseFloat(h.style.left),345);assert.equal(parseFloat(h.style.top),150);
    await drag(r,h,20,0);
    const node=r.draft().slots.v1.edits[0];
    assert.equal(node.field,"Position");assert.deepEqual(node.expected,[0,0,0]);assert.equal(node.file,"a.go");
    assert.ok(Math.abs(node.value[0]-1)<1e-7,"inverse 2× parent scale");
    assert.ok(commands.every(b=>b.length===1 && b[0].kind===2 && b[0].objectId==="mesh"));
    assert.ok(new Set(requests.map(req=>req.requestId)).size===requests.length);
    await drag(r,h,10,0,"Escape");assert.ok(Math.abs(r.obj.x-1)<1e-7);
    assert.deepEqual(r.draft().slots.v1.edits,[node]);
    r.rejectCommand=true;
    await drag(r,h,30,0);assert.deepEqual(r.draft().slots.v1.edits,[node]);
    assert.ok(Math.abs(r.obj.x-1)<1e-7);
    await r.change("Destination","Keyframe");await r.api.seek(750);
    await drag(r,h,10,0);
    const edit=r.draft().slots.v1.edits.at(-1);
    assert.equal(edit.field,"frames");assert.equal(edit.op,"splice");assert.equal(edit.index,1);assert.equal(edit.deleteCount,0);
    assert.equal(edit.value[0].at,.75);assert.equal(edit.value[0].value.length,3);
    await r.api.seek(750);assert.deepEqual(r.writes.at(-1),edit.value[0].value);
    await r.api.useSlot("v2");assert.equal(r.obj.x,0);
  });
}
test("CSS matrices preserve transform functions and priority, cancel and unmapped preview",async t=>{
  const r=fixture();t.after(()=>r.close());await r.open();
  const el=r.target;
  el.style.setProperty("transform","rotateZ(90deg) skewX(3deg)","important");
  el.matrix="matrix3d(0,1,0,0,-1,0,0,0,0,0,1,0,0,0,0,1)";
  el.width=el.offsetWidth=100;el.height=el.offsetHeight=40;
  r.root.matrix="matrix3d(2,0,0,0,0,2,0,0,0,0,1,0,0,0,0,1)";
  r.root.computed={perspective:"800px",perspectiveOrigin:"20px 40px"};
  el.computed={transformOrigin:"50px 20px 0px"};
  const original=el.style.transform;
  await r.pick(el,30,30);
  const h=handle(r,"x");await drag(r,h,0,20,"pointercancel");
  assert.equal(el.style.transform,original);assert.equal(el.style.getPropertyPriority("transform"),"important");
  assert.equal(r.draft().slots.v1.edits.length,0);
  await drag(r,h,0,20);
  assert.match(el.style.transform,/^rotateZ\(90deg\) skewX\(3deg\) translateX\(10(?:\.0+)?px\)$/);
  assert.match(r.document.querySelector(".ln-motion-status").textContent,/Preview only/);
  assert.equal(r.draft().slots.v1.edits.length,0);
  r.api.dispose();assert.equal(el.style.transform,original);
});
test("storage exceptions preserve live editing and stale builds retain all slots",async t=>{
  const store=new Map();
  const r=fixture({store});t.after(()=>r.close());await r.open();await r.change("Signal","gain");await r.change("End",2);
  const saved=r.draft();saved.base["a.go"]="c".repeat(64);store.set(r.storageKey(),JSON.stringify(saved));
  const stale=fixture({store});t.after(()=>stale.close());await stale.open();
  await assert.rejects(stale.api.commit(),/Stale/);
  const broken=fixture();t.after(()=>broken.close());
  Object.defineProperty(broken.window,"localStorage",{get(){throw new DOMException("Unavailable","SecurityError");}});
  await broken.open();await broken.change("Signal","gain");await broken.change("End",2);await broken.api.seek(750);
  assert.equal(Number(broken.target.style.opacity),1.5);
});

test("dev transport loads on demand, coalesces seeks and releases the remounted scope",async t=>{
  const r=fixture({lazy:true,domOnly:true,program:{version:1,id:"studio",signals:[{kind:"tween",id:"gain",from:0,to:1,duration:1}],
    bindings:[{signal:"gain",target:"style",selector:"#target",property:"opacity"}]}});
  t.after(()=>r.close());
  assert.equal(r.requests.length,0);await r.open();
  assert.equal(r.requests.filter(x=>x.url.endsWith("/gosx/assets/runtime/bootstrap-feature-motion-transport.js")).length,1);
  const m=r.m, old=m.createTransport;let seeks=0;
  m.createTransport=opts=>{const tr=old(opts),seek=tr.seek;tr.seek=at=>{seeks++;seek(at);};return tr;};
  r.api.dispose();await r.api.select(r.root);const before=seeks;
  await Promise.all([r.api.seek(30),r.api.seek(500),r.api.seek(200)]);
  assert.equal(seeks-before,1);assert.equal(Number(r.target.style.opacity),.2);
  r.window.__gosx_inspector.close();r.document.dispatchEvent({type:"gosx:navigate"});
  m.disposePrograms(r.root);assert.equal(r.api.listPrograms().length,0);
  m.mountPrograms(r.root);assert.equal(r.api.listPrograms().length,1);
});

test("CSS variable rotate and nonuniform scale gestures stage scalar keys in input units",async t=>{
  const program={version:1,id:"studio",signals:[{kind:"scroll",id:"progress",source:{axis:"y"}},
    {kind:"track",id:"angle",input:"progress",frames:[{at:0,value:0},{at:1,value:0}]},
    {kind:"track",id:"size",input:"progress",frames:[{at:0,value:1},{at:1,value:1}]}],
    bindings:[{signal:"angle",selector:"#target",target:"cssVar",property:"--angle",unit:"deg"},
      {signal:"size",selector:"#target",target:"cssVar",property:"--size"}]};
  const r=fixture({program,domOnly:true});t.after(()=>r.close());
  r.target.style.setProperty("transform","rotateZ(var(--angle)) scale3d(var(--size), 1, 2)","important");
  r.target.width=r.target.offsetWidth=100;r.target.height=r.target.offsetHeight=100;
  await r.open();await r.api.seek(750);await r.change("Source progress (0…1)",.3,"input");
  await r.change("Gizmo","Rotation");await r.pick(r.target,0,0);
  await drag(r,handle(r,"z"),-45,45);
  let e=r.draft().slots.v1.edits[0];assert.equal(e.motion.signalId,"angle");
  assert.equal(e.value[0].at,.3);assert.ok(Math.abs(e.value[0].value-90)<1e-6);
  await r.change("Gizmo","Scale");await drag(r,handle(r,"x"),20,0);
  e=r.draft().slots.v1.edits[1];assert.equal(e.motion.signalId,"size");assert.ok(e.value[0].value>1);
  assert.equal(r.target.style.getPropertyPriority("transform"),"important");
  assert.equal(r.target.style.transform,"rotateZ(var(--angle)) scale3d(var(--size), 1, 2)");
});
test("authored CSS literal uses original source text and preserves unrelated declarations",async t=>{
  const literal="color: red; transform: rotateY(20deg) !important; margin: 2px";
  const r=fixture({literal});t.after(()=>r.close());
  r.target.setAttribute("data-gosx-source-file","page.gsx");r.target.setAttribute("style",literal);
  await r.open();await r.pick(r.target,0,0);await drag(r,handle(r,"x"),10,0);
  const [edit]=r.draft().slots.v1.edits;
  assert.equal(edit.expected,literal);assert.equal(edit.field,"style");assert.equal(edit.baseSha256,sha);
  assert.equal(edit.value,"color: red; transform: rotateY(20deg) translateX(10px) !important; margin: 2px");
  await r.api.useSlot("v2");assert.equal(r.target.style.transform,"rotateY(20deg)");
  await r.api.useSlot("v1");assert.equal(r.target.style.transform,"rotateY(20deg) translateX(10px)");
});

test("rotation keyframes stage unit quaternions and cancellation stages nothing",async t=>{
  const program={version:1,id:"studio",transport:{durationMs:1000},signals:[{kind:"playhead",id:"clock"},
    {kind:"track",id:"turn",arity:4,interp:3,input:"clock",frames:[{at:0,value:[0,0,0,1]},{at:1,value:[0,0,0,1]}]}],
    bindings:[{signal:"turn",target:"sceneNode",node:"mesh",selector:"#scene",property:"rotation"}]};
  const r=fixture({program});sceneInput(r);t.after(()=>r.close());await r.open();
  await r.api.seek(1000);await r.change("Gizmo","Rotation");await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"z"),-45,45,"pointercancel");
  assert.equal(r.draft().slots.v1.edits.length,0);
  await drag(r,handle(r,"z"),-45,45);
  const [edit]=r.draft().slots.v1.edits;
  assert.equal(edit.field,"frames[1].value");assert.equal(edit.value.length,4);assert.ok(Math.abs(Math.hypot(...edit.value)-1)<1e-12);
  assert.ok(Math.abs(edit.value[2])>.5);
});

test("duplicate program IDs keep drafts at their authored declarations",async t=>{
  let locations;
  const r=fixture({source(_o,sites){
    locations=sites;
    sites.push(...again(sites,100));
  }});t.after(()=>r.close());await r.open();
  await r.change("Signal","gain");await r.change("End",4);
  const first=r.draft();
  const other=r.document.createElement("section");
  other.setAttribute("data-gosx-motion-program",r.root.getAttribute("data-gosx-motion-program"));
  const origins=JSON.parse(r.root.getAttribute("data-gosx-motion-origins"));
  origins.program.line+=100;
  for(const site of Object.values(origins.signals)) site.line+=100;
  other.setAttribute("data-gosx-motion-origins",JSON.stringify(origins));
  r.document.body.append(other);r.m.mountPrograms(other);t.after(()=>r.m.disposePrograms(other));
  await r.api.select(other);await r.api.commit();
  assert.equal(r.requests.filter(q=>q.init).length,0);
  assert.equal(r.draft().slots.v1.edits[0].line,11);
  const otherKey=[...r.store.keys()].find(k=>k!==r.storageKey());
  assert.ok(otherKey);
  // A copied storage record must also fail the identity check when loaded.
  r.store.set(otherKey,JSON.stringify(first));
  const restored=fixture({store:r.store,source(o,sites){
    o.program.line+=100;
    for(const site of [...Object.values(o.signals),...sites]) site.line+=100;
  }});
  t.after(()=>restored.close());await restored.open();await restored.api.commit();
  assert.equal(restored.requests.filter(q=>q.init).length,0);
  await restored.change("Signal","gain");await restored.change("End",7);
  assert.equal(restored.draft().slots.v1.edits[0].line,111);
  await r.api.select(r.root);
  assert.equal(Number(r.control("End").value),4);
  await r.api.useSlot("v2");await r.change("End",8);
  const success=r.respond;
  r.respond=body=>{
    assert.equal(body.edits[0].line,11);
    for(const site of locations) site.line+=2;
    return success(body);
  };
  await r.api.commit();
  const [remaining]=r.draft().slots.v1.edits;
  assert.equal(remaining.line,13);assert.equal(remaining.expected,8);
});

for(const metadata of ["origins endpoint","embedded signal"]) test("SampleTrack rebases an insertion after an indexed save · "+metadata,async t=>{
  const base=[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}];
  const program={version:1,id:"studio",signals:[{kind:"playhead",id:"play"},
    {id:"keys",kind:"track",input:"play",arity:2,frames:base.map(f=>({...f,ease:{kind:0}}))}],
    bindings:[{signal:"keys",target:"sceneNode",selector:"#scene",node:"mesh",property:"position"}]};
  let source;
  const r=fixture({program,source(o,sites){
    source=sites.find(s=>s.signalId==="keys");
    const fields={frames:copy(base),"frames[0].at":{missing:true},"frames[0].ease":{missing:true}};
    source.fields=metadata==="origins endpoint"?fields:{};
    if(metadata==="embedded signal") o.signals.keys.fields=fields;
  }});
  t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v3");
  await r.change("Key time (input units)",.1);
  assert.deepEqual(r.draft().slots.v3.edits[0].expected,{missing:true});
  await r.api.useSlot("v1");await r.change("Key value","[3,2,1]");
  const success=r.respond;
  let release;
  r.respond=body=>new Promise(resolve=>release=()=>{
    const [e]=body.edits;
    assert.equal(e.field,"frames[0].value");assert.deepEqual(e.expected,base[0].value);
    source.fields.frames=copy(base);source.fields.frames[0].value=e.value;
    resolve(success(body));
  });
  const saving=r.api.commit();await waitFor(()=>release);
  await r.api.seek(500);await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  const [pending]=r.draft().slots.v1.edits;
  assert.deepEqual(pending.expected,base);
  const desired=copy(base);desired.splice(pending.index,pending.deleteCount,...pending.value);
  assert.deepEqual(desired[0],{at:0,value:[3,2,1]});
  assert.equal(desired[1].at,.5);assert.deepEqual(desired[2],base[1]);
  release();await saving;
  r.respond=body=>{
    const [e]=body.edits;assert.deepEqual(e.expected,source.fields.frames);
    assert.equal(e.baseSha256,nextSHA);
    assert.equal(e.index,1);assert.equal(e.deleteCount,0);
    source.fields.frames.splice(e.index,e.deleteCount,...e.value);
    assert.deepEqual(source.fields.frames,desired);
    return success(body);
  };
  await r.api.commit();assert.deepEqual(r.draft().slots.v1.edits,[]);
});

// The source of the "keys" signal, as the dev server would write and read it.
function keySource(r,frames) {
  const success=r.respond, {fields}=r.sites.find(s=>s.signalId==="keys");
  r.respond=body=>{
    for(const e of body.edits){
      if(e.op==="splice"){assert.deepEqual(e.expected,frames);frames.splice(e.index,e.deleteCount,...copy(e.value));continue;}
      const [,i,name]=/^frames\[(\d+)\]\.(\w+)$/.exec(e.field);
      assert.deepEqual(e.expected,frames[i][name] ?? {missing:true});frames[i][name]=copy(e.value);
    }
    fields.frames=copy(frames);
    return success(body);
  };
  return frames;
}
const curve={kind:4,args:[.2,0,.5,1]};
for(const [name,{kind="track",keys=[0,1],other,first,moved,saved}] of Object.entries({
  "a later key gets its new number":{other:[[2,"Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]"]],moved:["frames[2].ease"],
    saved:[{at:0},{at:.5},{at:1,ease:curve}]},
  "an earlier key keeps its number":{other:[[1,"Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]"]],moved:["frames[0].ease"],
    saved:[{at:0,ease:curve},{at:.5},{at:1}]},
  "several fields of several keys":{keys:[0,.8,1],other:[[1,"Key value","[7,7,7]"],[3,"Key time (input units)",1.5],[2,"Key value","[8,8,8]"]],
    moved:["frames[0].value","frames[3].at","frames[2].value"],
    saved:[{at:0,value:[7,7,7]},{at:.5},{at:.8,value:[8,8,8]},{at:1.5}]},
  "a key that the save changes too":{other:[[2,"Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]"]],first:["Key value","[9,9,9]"],moved:["frames[2].ease"],
    saved:[{at:0},{at:.5},{at:1,value:[9,9,9],ease:curve}]},
  "a field that the save changes too":{other:[[2,"Key value","[8,8,8]"]],first:["Key value","[9,9,9]"],moved:["frames[2].value"],
    saved:[{at:0},{at:.5},{at:1,value:[8,8,8]}]},
  "the second of two keys at one time":{kind:"keyframes",keys:[0,.8,.8],other:[[3,"Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]"]],first:["Key time (input units)",.9],moved:["frames[3].ease"],
    saved:[{at:0},{at:.5},{at:.8},{at:.9,value:[.8,.8,.8],ease:curve}]},
  "a key that the save moves":{other:[[2,"Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]"]],first:["Key time (input units)",2],moved:["frames[2].ease"],
    saved:[{at:0},{at:.5},{at:2,value:[1,1,1],ease:curve}]},
  "a key that moves to the time of the new one":{keys:[0,.8,1],other:[[2,"Key time (input units)",.5]],moved:["frames"],
    saved:[{at:0},{at:.5,value:[.8,.8,.8]},{at:1}]},
  "a key that moves past the new one":{keys:[0,.4,1],other:[[2,"Key time (input units)",.8]],moved:["frames"],
    saved:[{at:0},{at:.8,value:[.4,.4,.4]},{at:1}]},
  "a key that moves before the new one":{other:[[2,"Key time (input units)",.25]],moved:["frames"],saved:[{at:0},{at:.25}]},
})) test("a new key that one slot saves leaves the edits of another on their keys · "+name,async t=>{
  const program={version:1,id:"studio",transport:{durationMs:1000},signals:[{id:"play",kind:"playhead"},
    {id:"keys",kind,...(kind==="track" ? {input:"play",arity:2} : {duration:1}),frames:keys.map(at=>({at,value:[at,at,at]}))}],
    bindings:[{signal:"keys",target:"sceneNode",selector:"#scene",node:"mesh",property:"position"}]};
  const r=fixture({program});t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,copy(program.signals[1].frames));
  await r.change("Signal","keys");await r.api.useSlot("v2");
  for(const [key,label,value] of other){await r.change("Key",key-1);await r.change(label,value);}
  await r.api.useSlot("v1");await r.api.seek(500);await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  if(first){await r.change("Key",keys.length);await r.change(...first);}
  await r.api.commit();assert.equal(frames.length,keys.length+1);
  const inserted=frames[1].value;
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>e.field),moved);
  await r.api.useSlot("v2");
  const shown=r.control("Key").children.map(o=>Number(o.textContent.split(" · ")[1]));
  await r.api.commit();
  assert.deepEqual(frames.map(f=>f.at),shown);
  assert.deepEqual(frames,saved.map(f=>({value:f.at===.5 ? inserted : [f.at,f.at,f.at].map(v=>v===1.5 || v===.25 ? 1 : v),...f})));
  assert.deepEqual(r.draft().slots.v2.edits,[]);
});

test("a saved list that puts one key in the place of another leaves an edit on its key",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]);
  for(const [slot,ms] of [["v1",500],["v2",250]]){
    await r.api.useSlot(slot);await r.api.seek(ms);await r.change("Destination","Keyframe");
    await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  }
  await r.api.useSlot("v1");await r.api.commit();
  assert.deepEqual(frames.map(f=>f.at),[0,.5,1]);
  await r.api.useSlot("v3");await r.change("Signal","keys");await r.change("Key",1);
  await r.change("Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]");
  const eased={...copy(frames[1]),ease:curve};
  await r.api.useSlot("v2");await r.api.commit();
  assert.deepEqual(frames.map(f=>[f.at,f.ease]),[[0,undefined],[.25,undefined],[1,undefined]]);
  await r.api.useSlot("v3");await r.api.commit();
  assert.deepEqual(frames[1],eased);
});

const keysProgram=(frames,kind="track")=>({version:1,id:"studio",transport:{durationMs:1000},signals:[{id:"play",kind:"playhead"},
    {id:"keys",kind,...(kind==="track" ? {input:"play",arity:2} : {duration:1}),frames}],
  bindings:[{signal:"keys",target:"sceneNode",selector:"#scene",node:"mesh",property:"position"}]});
async function insertKey(r,ms) {
  await r.api.seek(ms);await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
}
const outgoing="Outgoing ease [x1, y1, x2, y2]";
for(const [where,{edit=[outgoing,"[0.2,0,0.5,1]"],changes,copied,times,saved}] of Object.entries({
  "the moved key comes first":{changes:[["Key time (input units)",.3]],times:[0,.3,.5,1],saved:{ease:curve}},
  "the moved key comes later":{changes:[["Key time (input units)",.7]],times:[0,.5,.7,1],saved:{ease:curve}},
  "a hold, where the new key has the old value":{changes:[["Key time (input units)",.7]],copied:1,times:[0,.5,.7,1],saved:{ease:curve}},
  "the new key has the old value and the moved key a new one":{edit:["Key value","[9,9,9]"],changes:[["Key time (input units)",.3],["Key value","[5,5,5]"]],
    copied:2,times:[0,.3,.5,1],saved:{value:[9,9,9]}},
})) test("a new key at the time that a moved key had is not taken for that key · "+where,async t=>{
  const store=new Map(),base=[0,.5,1].map(at=>({at,value:[at,at,at]}));
  let r=fixture({store,program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change(...edit);
  await r.api.useSlot("v1");await r.change("Key",1);for(const change of changes) await r.change(...change);
  await insertKey(r,500);
  if(copied){await r.change("Signal","keys");await r.change("Key",copied);await r.change("Key value","[0.5,0.5,0.5]");}
  // The draft remembers it when the page loads again.
  r.close();r=fixture({store,program:keysProgram(base)});await r.open();const frames=keySource(r,copy(base));
  await r.api.commit();assert.deepEqual(frames.map(f=>f.at),times);
  const all=copy(frames),moved=times.indexOf(changes[0][1]);
  await r.api.useSlot("v2");await r.api.commit();
  assert.deepEqual(frames,all.map((f,i)=>i===moved ? {...f,...saved} : f));
});

test("a key that takes the place of an unchanged key expects what the source has there",async t=>{
  const base=[0,.5,1].map(at=>({at,value:[0,0,0]})),time="Key time (input units)";
  const r=fixture({program:keysProgram(base),source(_,sites){
    sites.find(s=>s.signalId==="keys").fields={frames:copy(base),"frames[2].value":{missing:true}};
  }});
  t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change("Key value","[9,9,9]");
  await r.api.useSlot("v1");await r.change("Key",2);await r.change(time,2);await r.change("Key",1);await r.change(time,1);
  await insertKey(r,500);await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[0,0,0]");
  const [saved]=r.draft().slots.v1.edits;assert.deepEqual([saved.index,saved.deleteCount,saved.keys],[3,0,[0,-1,1,2]]);
  await r.api.commit();
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.expected]),[["frames[2].value",{missing:true}]]);
});

for(const [where,{change:[key,label,value],ms,times,eased}] of Object.entries({
  after:{change:[2,"Key time (input units)",.8],ms:1000,times:[0,.5,.8,1],eased:[undefined,[0,0,0,1],curve.args,undefined]},
  before:{change:[0,"Key value","[9,9,9]"],ms:250,times:[0,.25,.5,1],eased:[undefined,undefined,[0,0,0,1],curve.args]},
})) test("a list that changes while it is saved still knows its keys · "+where+" the saved key",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]),ease="Outgoing ease [x1, y1, x2, y2]";
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change(ease,"[0.2,0,0.5,1]");
  await r.api.useSlot("v1");await insertKey(r,500);
  const answer=r.respond;let release;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(answer(body)));
  const saving=r.api.commit();await waitFor(()=>release);
  await r.change("Signal","keys");await r.change("Key",key);await r.change(label,value);await insertKey(r,ms);
  release();await saving;r.respond=body=>{assert.ok(body.edits.every(e=>!("keys" in e)));return answer(body);};
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>e.field),["frames[2].ease"]);
  // The third slot edits the key that the first save added.
  await r.api.useSlot("v3");await r.change("Signal","keys");await r.change("Key",1);await r.change(ease,"[0,0,0,1]");
  await r.api.useSlot("v1");await r.api.commit();
  assert.deepEqual(frames.map(f=>f.at),times);
  for(const slot of ["v2","v3"]){await r.api.useSlot(slot);await r.api.commit();}
  assert.deepEqual(frames.map(f=>f.ease?.args),eased);
});

test("a list that a slot keeps after a new key was saved still knows its keys",async t=>{
  const base=[0,1].map(at=>({at,value:[at,at,at]}));
  const r=fixture({program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,copy(base));await r.change("Signal","keys");
  await r.api.useSlot("v3");await r.change("Key",1);await r.change(outgoing,"[0.2,0,0.5,1]");
  await r.api.useSlot("v2");await r.change("Key",1);await r.change("Key time (input units)",.25);
  await r.api.useSlot("v1");await insertKey(r,500);await r.api.commit();
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>e.field),["frames"]);
  for(const slot of ["v2","v3"]){await r.api.useSlot(slot);await r.api.commit();}
  assert.deepEqual(frames,[{at:0,value:[0,0,0]},{at:.25,value:[1,1,1],ease:curve}]);
});

test("a list that a slot keeps after several key times were saved has all old times",async t=>{
  const base=[0,.5,1].map(at=>({at,value:[at,at,at]})),time="Key time (input units)";
  const r=fixture({program:keysProgram(base)});t.after(()=>r.close());await r.open();keySource(r,copy(base));
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change(time,.9);
  await r.api.useSlot("v1");for(const [key,at] of [[0,.2],[1,.4],[2,.8]]){await r.change("Key",key);await r.change(time,at);}
  await r.api.commit();await r.api.useSlot("v2");
  assert.deepEqual(r.control("Key").children.map(o=>Number(o.textContent.split(" · ")[1])),[0,.9,1]);
});

// Runs change() while the server works on a save.
async function saveDuring(r,change) {
  const answer=r.respond;let release;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(answer(body)));
  const saving=r.api.commit();await waitFor(()=>release);
  await change();r.respond=answer;release();await saving;
}
test("new keys keep their numbers when their list changes during one save after the other",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]),numbers=()=>r.draft().slots.v1.edits.map(e=>e.keys);
  await insertKey(r,500);
  await saveDuring(r,async()=>{await insertKey(r,250);await insertKey(r,750);});
  await saveDuring(r,async()=>{await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[9,9,9]");});
  assert.deepEqual(numbers(),[[0,1,2,3,4]]);
  await r.api.commit();assert.deepEqual(frames.map(f=>f.at),[0,.25,.5,.75,1]);assert.deepEqual(frames[1].value,[9,9,9]);
});

test("a key that one save removes and the next one puts back keeps a change made in between",async t=>{
  const base=[0,1].map(at=>({at,value:[at,at,at]}));
  const r=fixture({program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,copy(base)),times=()=>frames.map(f=>f.at);
  await insertKey(r,500);await r.api.useSlot("v2");await insertKey(r,250);
  await r.api.useSlot("v1");await r.api.commit();await r.api.useSlot("v3");await insertKey(r,750);
  await r.api.useSlot("v2");await r.api.commit();assert.deepEqual(times(),[0,.25,1]);
  await r.api.useSlot("v3");
  await saveDuring(r,async()=>{await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[9,9,9]");});
  assert.deepEqual(times(),[0,.5,.75,1]);
  await r.api.useSlot("v1");await r.change("Signal","keys");await r.change("Key",1);await r.change(outgoing,"[0.2,0,0.5,1]");
  for(const slot of ["v3","v1"]){await r.api.useSlot(slot);await r.api.commit();}
  assert.deepEqual(frames[1],{at:.5,value:[9,9,9],ease:curve});
});

test("a new key that is discarded and added again during its save counts as saved",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]);
  await insertKey(r,500);
  await saveDuring(r,async()=>{await r.button("Discard slot");await insertKey(r,500);});
  assert.deepEqual(r.draft().slots.v1.edits,[]);
});

function withoutNumbers(store) {
  for(const [key,text] of store) store.set(key,JSON.stringify(JSON.parse(text),(name,value)=>["keys","newKeys"].includes(name) ? undefined : value));
}
test("a save whose answer was lost in an older version of the panel is retried",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());sceneInput(r);await r.open();
  await insertKey(r,500);r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);
  const {key}=r.draft().slots.v1.attempt;r.close();withoutNumbers(store);
  r=fixture({store});await r.open();await r.api.seek(100);
  const answer=r.respond;let sent;r.respond=body=>{sent=body;return answer(body);};
  await r.api.commit();assert.equal(sent.idempotencyKey,key);assert.deepEqual(r.draft().slots.v1.edits,[]);
});

for(const field of ["expected","value"]) test("a stored list of keys without its "+field+" can still be opened and discarded",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());sceneInput(r);await r.open();
  await insertKey(r,500);r.close();withoutNumbers(store);
  for(const [key,text] of store) store.set(key,JSON.stringify(JSON.parse(text),function(name,value){return this.op==="splice" && name===field ? null : value;}));
  r=fixture({store});await r.open();
  await r.button("Discard slot");assert.deepEqual(r.draft().slots.v1.edits,[]);
});

test("lists of keys from an older version of the panel have no key numbers",async t=>{
  const store=new Map(),base=[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}];
  let r=fixture({store});t.after(()=>r.close());sceneInput(r);await r.open();
  await insertKey(r,500);await r.api.useSlot("v2");await insertKey(r,250);
  await r.api.useSlot("v3");await r.change("Signal","keys");for(const key of [0,1]){await r.change("Key",key);await r.change(outgoing,"[0.2,0,0.5,1]");}
  r.close();
  withoutNumbers(store);
  r=fixture({store});sceneInput(r);await r.open();const frames=keySource(r,copy(base)),fields=()=>r.draft().slots.v3.edits.map(e=>e.field);
  // An edit of an old key keeps the numbers as well.
  await r.api.useSlot("v1");await r.change("Signal","keys");await r.change("Key",2);await r.change("Key value","[3,3,3]");
  await r.api.commit();assert.deepEqual(fields(),["frames[0].ease","frames[2].ease"]);
  await r.api.useSlot("v3");await r.change("Signal","keys");await r.change("Key",1);await r.change(outgoing,"[0.2,0,0.5,1]");
  // The second list does not have the key of the first one.
  await r.api.useSlot("v2");await r.api.commit();assert.deepEqual(frames.map(f=>f.at),[0,.25,1]);
  assert.deepEqual(fields(),["frames"]);
  await r.api.useSlot("v3");
  await saveDuring(r,async()=>{await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[9,9,9]");});
  assert.deepEqual(r.draft().slots.v3.edits.map(e=>e.keys),[[0,1,2]]);
  await r.api.commit();assert.deepEqual(frames.map(f=>[f.at,f.ease]),[[0,curve],[.5,curve],[1,curve]]);
});

function typing(r,label,value) {
  const field=r.control(label);field.value=value;field.focus();
  field.blur=()=>{r.document.activeElement=r.document.body;r.event(field,"change");};
}
test("a value that is still being typed when a save is answered goes to the key on screen",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]);
  await insertKey(r,500);await r.change("Signal","keys");
  const answer=r.respond;let release;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(answer(body)));
  const saving=r.api.commit();await waitFor(()=>release);
  await r.api.useSlot("v2");await r.change("Key",1);
  typing(r,"Key value","[7,7,7]");
  release();await saving;
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.expected,e.value]),[["frames[2].value",[2,1,0],[7,7,7]]]);
  assert.equal(statusText(r),"Saved 1 source edits.");
  // A field of the page itself keeps the focus.
  const own=r.document.createElement("input");r.document.activeElement=own;own.blur=()=>assert.fail("the page lost its focus");
  r.respond=answer;await r.api.commit();
  assert.equal(r.document.activeElement,own);
});

test("a value that is refused while a save is answered keeps its reason on screen",async t=>{
  const r=fixture();t.after(()=>r.close());await r.open();keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]);
  await r.change("Signal","keys");await r.change("Key",1);await r.change("Key time (input units)",2);
  typing(r,"Key value","[7,7,");
  await r.api.commit();
  assert.equal(statusText(r),"Saved 1 source edits. Enter 3 numbers in brackets");
});

test("a retried save clears the note that the slot does not fit, also while a value is typed",async t=>{
  const store=new Map(),base=[0,1].map(at=>({at,value:[at,at,at]})),later="d".repeat(64);
  let r=fixture({store,program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,copy(base));await r.change("Signal","keys");
  await r.api.useSlot("v2");await r.change("Key",1);await r.change("Key time (input units)",.25);
  await r.api.useSlot("v1");await insertKey(r,500);await r.api.commit();
  await r.api.useSlot("v2");const write=r.respond;r.respond=async body=>{await write(body);throw Error("response lost");};
  await assert.rejects(r.api.commit(),/response lost/);r.close();assert.deepEqual(frames.map(f=>f.at),[0,.25]);
  r=fixture({store,program:keysProgram(copy(frames)),source(o,sites){for(const site of [o.program,...Object.values(o.signals),...sites]) site.sha256=later;}});
  r.respond=body=>ok({ok:true,results:body.edits.map(e=>({file:e.file,ok:true}))},200,{"X-GoSX-Studio-Revisions":JSON.stringify({"a.go":later})});
  await r.open();assert.match(statusText(r),/does not fit/);
  await r.change("Signal","keys");typing(r,"Key value","[7,7,7]");await r.api.commit();
  assert.equal(statusText(r),"Saved 1 source edits.");
});

test("a save works before the panel was ever opened",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());await r.open();
  await r.change("Signal","keys");await r.change("Key",1);await r.change("Key time (input units)",2);r.close();
  r=fixture({store});await r.api.select(r.root);await r.api.commit();
  assert.deepEqual(r.draft().slots.v1.edits,[]);
});

test("a retried key time keeps the times of another slot in order on an older page",async t=>{
  const base=[0,.5,1].map(at=>({at,value:[at,at,at]})),store=new Map(),time="Key time (input units)";
  let r=fixture({store,program:keysProgram(base)});t.after(()=>r.close());await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",2);await r.change(time,.7);
  await r.api.useSlot("v1");await r.change("Key",1);await r.change(time,.8);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
  r=fixture({store,program:keysProgram(base),older:true});await r.open();
  await r.api.commit();
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.value.map(f=>f.at)]),[["frames",[.5,.7]]]);
});

test("a field that the source leaves out stays left out after a retry on an older page",async t=>{
  const base=[0,1].map(at=>({at,value:[at,at,at]})),store=new Map();
  let r=fixture({store,program:keysProgram(base),source(_,sites){
    sites.find(s=>s.signalId==="keys").fields={frames:copy(base),"frames[0].at":{missing:true}};
  }});
  t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",0);await r.change("Key time (input units)",.1);
  await r.api.useSlot("v1");await insertKey(r,500);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
  r=fixture({store,program:keysProgram(base),older:true});await r.open();await r.api.commit();
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.expected]),[["frames[0].at",{missing:true}]]);
});

test("a field that the source leaves out stays left out after another slot saves a new key",async t=>{
  const base=[0,1,2].map(at=>({at,value:[0,0,0]})),absent=["frames[0].at","frames[1].value","frames[2].value"];
  const r=fixture({program:keysProgram(base),source(_,sites){
    sites.find(s=>s.signalId==="keys").fields=Object.fromEntries([["frames",copy(base)],...absent.map(field=>[field,{missing:true}])]);
  }});
  t.after(()=>r.close());sceneInput(r);await r.open();
  const edit=async keys=>{
    await r.change("Signal","keys");await r.change("Key",0);await r.change("Key time (input units)",.1);
    for(const i of keys){await r.change("Key",i);await r.change("Key value","[1,2,3]");}
  };
  const expected=slot=>r.draft().slots[slot].edits.map(e=>[e.field,e.expected]);
  await r.api.useSlot("v2");await edit([1,2]);
  assert.deepEqual(expected("v2"),absent.map(field=>[field,{missing:true}]));
  await r.api.useSlot("v1");await insertKey(r,500);
  await r.change("Signal","keys");await r.change("Key",2);await r.change("Key value","[9,9,9]");
  const load=r.ctx.fetch;let origins;
  r.ctx.fetch=(url,init)=>init ? load(url,init) : new Promise(resolve=>origins=()=>resolve(load(url)));
  const saving=r.api.commit();await waitFor(()=>origins);
  // The server writes every field of a changed key.
  const left=[["frames[0].at",{missing:true}],["frames[2].value",[9,9,9]],["frames[3].value",{missing:true}]];
  assert.deepEqual(expected("v2"),left);
  // The same holds for an edit before the new origins arrive.
  await r.api.useSlot("v3");await edit([2,3]);
  assert.deepEqual(expected("v3"),left);
  await r.change("Key",1);await r.change("Key value","[4,5,6]");
  assert.equal(expected("v3")[3][1].length,3);
  origins();await saving;
});

test("a key time that the source leaves out counts as 0 in the list that another slot keeps",async t=>{
  const base=[0,1].map(at=>({at,value:[at,at,at]})),time="Key time (input units)";
  const r=fixture({program:keysProgram(base),source(_,sites){
    sites.find(s=>s.signalId==="keys").fields={frames:copy(base),"frames[0].at":{missing:true}};
  }});
  t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change(time,.2);
  await r.api.useSlot("v1");await r.change("Key",0);await r.change(time,.3);await r.api.commit();
  const [own]=r.draft().slots.v2.edits;
  assert.deepEqual([own.field,own.index,own.deleteCount,own.value],["frames",0,2,[{at:0,value:[0,0,0]},{at:.2,value:[1,1,1]}]]);
});

test("a refused new key leaves the edits of another slot on their keys",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change("Key value","[9,9,9]");
  await r.api.useSlot("v1");await insertKey(r,500);
  r.respond=body=>ok({ok:false,error:"conflict",results:body.edits.map(e=>({file:e.file,field:e.field,ok:false}))},409);
  await assert.rejects(r.api.commit(),/conflict/);
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>e.field),["frames[1].value"]);
});

test("a new key in a list that is not in time order leaves the other slots alone",async t=>{
  const base=[0,.8,.4,1].map(at=>({at,value:[at,at,at]}));
  const r=fixture({program:keysProgram(base,"keyframes")});t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,copy(base));
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",3);
  await r.change("Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]");
  await r.api.useSlot("v1");await insertKey(r,500);await r.api.commit();
  assert.equal(frames.length,5);
  const {v1,v2,v3}=r.draft().slots;
  assert.deepEqual([v1.edits,v2.edits.map(e=>e.field),v3.edits],[[],["frames[4].ease"],[]]);
});

test("a key time that one slot saves leaves the times of another in order",async t=>{
  const base=[0,.5,1].map(at=>({at,value:[at,at,at]}));
  const r=fixture({program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,copy(base)),time="Key time (input units)";
  await r.change("Signal","keys");
  await r.api.useSlot("v2");await r.change("Key",2);await r.change(time,.6);
  await r.api.useSlot("v3");await r.change("Key",2);await r.change(time,1.5);
  // Between its two edits the first slot has its keys out of order.
  await r.api.useSlot("v1");await r.change("Key",2);await r.change(time,1.2);
  await r.change("Key",1);await r.change(time,.8);await r.change("Key value","[9,9,9]");
  const edits=r.draft().slots.v1.edits;
  assert.deepEqual(edits.map(e=>e.field),["frames[2].at","frames[1].at","frames[1].value"]);
  await r.api.commit();
  assert.deepEqual(frames.map(f=>f.at),[0,.8,1.2]);
  assert.deepEqual(r.draft().slots.v3.edits.map(e=>[e.field,e.expected]),[["frames[2].at",1.2]]);
  await r.api.useSlot("v2");await r.api.commit();
  assert.deepEqual(frames,[{at:0,value:[0,0,0]},{at:.5,value:[9,9,9]},{at:.6,value:[1,1,1]}]);
  // The list that the second slot kept knows its keys too.
  assert.deepEqual(r.draft().slots.v3.edits.map(e=>[e.field,e.expected]),[["frames[2].at",.6]]);
});

test("a drag that ends after another slot saves a new key changes the key at the playhead",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]);
  await insertKey(r,500);
  const answer=r.respond;let release;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(answer(body)));
  const saving=r.api.commit();await waitFor(()=>release);
  await r.api.useSlot("v2");await r.api.seek(1000);await r.change("Destination","Keyframe");await r.pick(r.canvas,300,150);
  const h=handle(r,"x"), at={pointerId:7,clientX:parseFloat(h.style.left)+20,clientY:parseFloat(h.style.top)};
  await drag(r,h,20,0,"");release();await saving;
  r.event(h,"pointerup",at);await waitFor(()=>r.draft().slots.v2.edits.length);
  assert.equal(frames.length,3);
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.expected]),[["frames[2].value",[2,1,0]]]);
});

test("an edit between the answer to a save and the new origins finds the new keys",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const frames=keySource(r,[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]}]);
  await insertKey(r,500);await r.change("Signal","keys");
  const answer=r.respond, load=r.ctx.fetch;let release, origins;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(answer(body)));
  r.ctx.fetch=(url,init)=>init ? load(url,init) : new Promise(resolve=>origins=()=>resolve(load(url)));
  const saving=r.api.commit();await waitFor(()=>release);
  await r.api.useSlot("v2");await r.change("Key",1);
  release();await waitFor(()=>origins);
  assert.deepEqual(r.control("Key").children.map(o=>o.textContent.split(" · ")[1]),["0","0.5","1"]);
  await r.change("Key",2);await r.change("Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]");
  origins();await saving;r.respond=answer;r.ctx.fetch=load;
  await r.api.commit();
  assert.deepEqual(frames.map(f=>f.ease),[undefined,undefined,curve]);
});

test("a new key that a slot saves leaves alone what it does not concern",async t=>{
  const frames=[0,.5,.5,1].map(at=>({at,value:[at,at,at]}));
  const program={version:1,id:"studio",transport:{durationMs:1000},signals:[{id:"play",kind:"playhead"},
    {id:"keys",kind:"track",input:"play",arity:2,frames},{id:"more",kind:"track",input:"play",arity:2,frames}],
    bindings:[{signal:"keys",target:"sceneNode",selector:"#scene",node:"mesh",property:"position"}]};
  const store=new Map();let r=fixture({program,store});t.after(()=>r.close());sceneInput(r);await r.open();
  const ease="Outgoing ease [x1, y1, x2, y2]";
  await r.change("Signal","more");await r.api.useSlot("v2");await r.change("Key",3);await r.change(ease,"[0.2,0,0.5,1]");
  // Two keys at one time, and a key that the program does not have.
  await r.change("Signal","keys");await r.change("Key",2);await r.change(ease,"[0.2,0,0.5,1]");
  // This time passes the new key, so the slot keeps its own list.
  await r.change("Key",0);await r.change("Key time (input units)",.3);
  const draft=r.draft();r.close();
  const missing=copy(draft.slots.v2.edits[1]);missing.field="frames[7].ease";
  draft.slots.v2.edits.push(missing);draft.slots.v3.edits.push(missing);
  draft.active="v1";store.set([...store.keys()][0],JSON.stringify(draft));
  r=fixture({program,store});sceneInput(r);await r.open();const source=keySource(r,copy(frames));
  await r.api.seek(250);await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  await r.change("Signal","keys");await r.change("Key",4);await r.change("Key value","[9,9,9]");
  // An edit that this slot takes while the save runs.
  const answer=r.respond;let release;
  r.respond=body=>new Promise(resolve=>release=()=>resolve(answer(body)));
  const saving=r.api.commit();await waitFor(()=>release);
  await r.button("Discard slot");await r.change("Key",3);await r.change(ease,"[0,0,0,1]");
  release();await saving;r.respond=answer;
  const {v1,v2,v3}=r.draft().slots;
  assert.deepEqual(v1.edits.map(e=>[e.field,e.keys]),[["frames[4].ease",undefined]]);
  assert.deepEqual(v3.edits.map(e=>e.field),["frames[8].ease"]);
  assert.deepEqual(v2.edits.map(e=>[e.motion.signalId,e.field]),[["more","frames[3].ease"],["keys","frames[8].ease"],["keys","frames"]]);
  const whole=v2.edits[2], own=copy(whole.expected);own.splice(whole.index,whole.deleteCount,...whole.value);
  assert.deepEqual(own,[{at:.3,value:[0,0,0]},{at:.5,value:[.5,.5,.5]},{at:.5,value:[.5,.5,.5],ease:curve},{at:1,value:[1,1,1]}]);
  assert.equal(source.length,5);
});

test("unmapped Track.Keys edits and insertions stay in the preview slot",async t=>{
  const r=fixture({source(_o,sites){sites.find(s=>s.signalId==="keys").fields={frames:{missing:true}};}});
  t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.change("Key value","[3,2,1]");
  await r.api.seek(500);await r.change("Destination","Keyframe");await r.pick(r.canvas,300,150);
  await drag(r,handle(r,"x"),20,0);await r.api.seek(500);
  const inserted=r.writes.at(-1);
  assert.equal(r.control("Key").children.length,3);await r.api.commit();
  assert.equal(r.requests.filter(q=>q.init).length,0);
  await r.api.useSlot("v2");assert.equal(r.control("Key").children.length,2);
  await r.api.useSlot("v1");assert.deepEqual(r.writes.at(-1),inserted);
});

// The program runs a list that other code made from the one in the source.
const authoredKeys=[{at:0,value:[0,0,0]},{at:1,value:[2,1,0]},{at:2,value:[4,4,0]}];
function changedKeys(kind,frames,store) {
  return fixture({store,program:{version:1,id:"studio",signals:[{id:"play",kind:"playhead"},{id:"gain",kind:"tween",from:0,to:1,duration:1},
    {id:"keys",kind,frames,...(kind==="track" ? {input:"play",arity:2} : {duration:2})}],
    bindings:[{signal:"gain",target:"style",selector:"#target",property:"opacity"},
      {signal:"keys",target:"sceneNode",selector:"#scene",node:"mesh",property:"position"}]},
    source(_o,sites){sites.find(s=>s.signalId==="keys").fields.frames=copy(authoredKeys);}});
}
const leadIn=f=>[{at:-1,value:[9,9,9]},...f];
for (const kind of ["track","keyframes"]) for (const [name,change] of Object.entries({
  "a key in front":leadIn,"a key less":f=>f.slice(1),"values in another order":f=>f.map((k,i)=>({...k,value:f.at(-1-i).value})),"other times":f=>f.map(k=>({...k,at:k.at+1})),
})) test("keys that other code changed after the source stay in the preview · "+kind+", "+name,async t=>{
  const r=changedKeys(kind,change(authoredKeys));t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.change("Key",1);
  for(const [label,value] of [["Key value","[3,2,1]"],["Key time (input units)",change(authoredKeys)[1].at+.25],["Outgoing ease [x1, y1, x2, y2]","[0.2,0,0.5,1]"]]) {
    await r.change(label,value);assert.match(statusText(r),/^Preview only — these keys are not the keys in the source/);
  }
  await r.api.seek(500);await r.change("Destination","Keyframe");await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  assert.equal(r.control("Key").children.length,change(authoredKeys).length+1);
  await r.api.commit();assert.equal(r.requests.filter(q=>q.init).length,0);
  // The other signals of the program can still be saved.
  await r.change("Signal","gain");await r.change("End",3);await r.api.commit();
  assert.deepEqual(r.requests.filter(q=>q.init).map(q=>JSON.parse(q.init.body).edits.map(e=>e.field)),[["to"]]);
});

test("numbers and arrays with other values than the source stay in the preview",async t=>{
  for(const [source,program] of [[[0,3,6],[6,3,0]],[[[1,2,0],[0,1,0]],[[1,0,2],[0,1,0]]]]) {
    const frames=values=>values.map((value,at)=>({at,value}));
    const r=changedKeys("keyframes",frames(program));t.after(()=>r.close());
    r.sites.find(s=>s.signalId==="keys").fields.frames=frames(source);
    await r.open();await r.change("Signal","keys");await r.change("Key time (input units)",.5);
    assert.match(statusText(r),/^Preview only — these keys are not the keys in the source/);
  }
});

test("a stored key edit waits while other code changes the keys of its signal",async t=>{
  const store=new Map();let r=changedKeys("track",authoredKeys,store);t.after(()=>r.close());sceneInput(r);await r.open();
  await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[3,2,1]");
  await r.api.useSlot("v2");await r.api.seek(500);await r.change("Destination","Keyframe");await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  await r.api.useSlot("v3");await r.change("Signal","gain");await r.change("End",3);
  const slots=copy(r.draft().slots), before=new Map(store);
  r.close();r=changedKeys("track",leadIn(authoredKeys),store);await r.open();
  for(const slot of ["v1","v2"]) {
    await r.api.useSlot(slot);assert.match(statusText(r),/does not fit the program/);
    await assert.rejects(r.api.commit(),/does not fit the program/);
  }
  assert.equal(r.requests.filter(q=>q.init).length,0);assert.deepEqual(r.draft().slots,slots);
  await r.api.useSlot("v3");await r.api.commit();assert.deepEqual(r.draft().slots.v3.edits,[]);
  // The panel also opens if that code leaves no keys.
  r.close();r=changedKeys("track",undefined,new Map(before));await r.open();
  await r.api.useSlot("v1");assert.match(statusText(r),/does not fit the program/);
  // Without that code the edit is on its key again.
  r.close();r=changedKeys("track",authoredKeys,before);await r.open();
  await r.api.useSlot("v1");assert.equal(statusText(r),"");await r.api.commit();
  assert.deepEqual(JSON.parse(r.requests.findLast(q=>q.init).init.body).edits.map(e=>[e.field,e.expected,e.value]),[["frames[1].value",[2,1,0],[3,2,1]]]);
});

for (const [name,source,program] of [
  ["a float32 has fewer digits than its literal",[[.70710678,0,1],[0,1,0]],[[.70710677,0,1],[0,1,0]]],
  ["an array is longer than its literal",[[2],[1,2,3]],[[2,0,0],[1,2,3]]],
  ["an array literal has no values",[[],[1,2,3]],[[0,0,0],[1,2,3]]],
  ["a scene.Vector3 is an object",[[0,0,0],[1,0,3]],[{},{x:1,z:3}]],
]) test("keys whose values Go writes in another form than the source can be saved · "+name,async t=>{
  const frames=values=>values.map((value,at)=>({at,value}));
  const r=changedKeys("keyframes",frames(program));t.after(()=>r.close());
  r.sites.find(s=>s.signalId==="keys").fields.frames=frames(source);
  await r.open();await r.change("Signal","keys");await r.change("Key",1);await r.change("Key time (input units)",1.5);
  assert.equal(statusText(r),"");await r.api.commit();assert.deepEqual(written(r),[[1.5]]);
});

function writeKeys(r,edits) {
  const {frames}=r.sites.find(s=>s.signalId==="keys").fields;
  for(const {op,field,value,index,deleteCount} of edits) {
    if(op==="splice") frames.splice(index,deleteCount,...copy(value));
    else if(field.startsWith("frames[")) frames[Number(/\d+/.exec(field))][field.split(".")[1]]=copy(value);
  }
}
// Opens a page that is older than its source, until the second try of the lost save.
async function olderPage(t,program,change) {
  const opts={store:new Map(),program};let r=fixture(opts);sceneInput(r);await r.open();await change(r);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
  opts.older=true;r=fixture(opts);t.after(()=>r.close());sceneInput(r);await r.open();
  const commit=async()=>{
    opts.older=false;
    writeKeys(r,r.draft().slots.v1.edits);
    await r.api.commit();assert.match(statusText(r),/^Saved \d source edits/);
  };
  return {r,commit};
}
const threeKeys=[0,1,2].map(at=>({at,value:[at,at,at]}));
const setKey=async(r,i,value,label="Key value")=>{await r.change("Signal","keys");await r.change("Key",i);await r.change(label,value);};
const shownKeys=async(r,times)=>{const list=[];for(const at of times) {await r.api.seek(at*1000);list.push(r.writes.at(-1));} return list;};

test("a key that is only in the preview keeps the later key edits of its signal there",async t=>{
  const program=keysProgram(authoredKeys.slice(0,2));
  program.signals.push({...program.signals.at(-1),id:"more"},{id:"gain",kind:"tween",from:0,to:1,duration:1});
  const {r,commit}=await olderPage(t,program,r=>edit(r,{v1:5}));await r.change("Signal","keys");await insertKey(r,500);
  assert.match(statusText(r),/^Preview only — .*Reload before saving/);
  await commit();await setKey(r,2,"[7,7,7]");
  assert.match(statusText(r),/^Preview only — the slot already has key edits that are not in the source/);
  assert.equal(r.control("Key").children.length,3);assert.deepEqual(await shownKeys(r,[1]),[[7,7,7]]);
  await r.api.commit();assert.deepEqual(written(r),[[5]]);
  // The key edits of another signal and of another slot can be saved.
  await r.change("Signal","more");await r.change("Key value","[4,4,4]");await r.api.useSlot("v2");await setKey(r,0,"[4,4,4]");
  assert.deepEqual(["v1","v2"].map(s=>r.draft().slots[s].edits.map(e=>e.motion.signalId)),[["more"],["keys"]]);await r.api.useSlot("v1");
  // Without that key the numbers are right again.
  await r.button("Discard slot");await setKey(r,1,"[7,7,7]");await r.api.commit();
  assert.deepEqual(JSON.parse(r.requests.findLast(q=>q.init).init.body).edits.map(e=>[e.field,e.value]),[["frames[1].value",[7,7,7]]]);
});

test("key edits that are only in the preview keep the order in which they were made",async t=>{
  const {r,commit}=await olderPage(t,{...keysProgram(threeKeys),transport:{durationMs:2000}},r=>insertKey(r,500));
  await insertKey(r,1500);await insertKey(r,1700);await commit();
  await setKey(r,2,"[9,9,9]");await setKey(r,5,"[8,8,8]");await insertKey(r,700);
  await setKey(r,0,"[6,6,6]");await setKey(r,0,"[5,5,5]");
  assert.equal(r.control("Key").children.length,7);
  assert.deepEqual(await shownKeys(r,[0,1,2]),[[5,5,5],[9,9,9],[8,8,8]]);
  await r.api.commit();assert.match(statusText(r),/^No source edits to save/);
});

test("the second try of a save does not change the keys of a program that has other ones",async t=>{
  const lists=[[[0,0,0],[2,1,0]],[[2,1,0],[0,0,0]]].map(list=>list.map((value,at)=>({at,value})));
  const both=values=>async r=>{for(const [i,value] of values.entries()) await setKey(r,i,JSON.stringify(value));};
  // Other code changes the order of the values, or the editor does.
  for(const [name,{later,older,change=both([[5,5,5],[6,6,6]]),keys=lists[1]}] of Object.entries({
    "other code":{},"other code, on a page that is older than its source":{older:true},
    "other code, a new key on a page that is older than its source":{older:true,change:async r=>{await both([[5,5,5],[6,6,6]])(r);await insertKey(r,500);}},
    "other code, and the edits make the same change":{change:both(lists[1].map(f=>f.value))},
    "the editor":{later:true},"the editor, which has the old keys again":{later:true,keys:lists[0]},
  })) {
    const opts={store:new Map(),program:keysProgram(lists[0])};
    let r=fixture(opts);t.after(()=>r.close());sceneInput(r);await r.open();await change(r);
    r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
    r=fixture(Object.assign(opts,{older,program:keysProgram(keys),source(o,sites){
      if(later) lower(0,"c".repeat(64))(o,sites);
      else sites.find(s=>s.signalId==="keys").fields.frames=copy(lists[0]);
    }}));
    await r.open();sceneInput(r);await r.change("Signal","keys");
    const answer=r.respond;r.respond=body=>{opts.older=false;if(!later) writeKeys(r,body.edits);return answer(body);};
    await r.api.commit();assert.match(statusText(r),/^Saved [12] source edits/,name);
    assert.deepEqual(await shownKeys(r,[0,1]),keys.map(f=>f.value),name);
    await setKey(r,1,"[8,8,8]");
    assert.match(statusText(r),later ? /^Saved/ : /^Preview only — these keys are not the keys in the source/,name);
    await r.api.commit();assert.deepEqual(written(r).slice(1),later ? [[[8,8,8]]] : [],name);
  }
});

test("the second try of a save leaves the key times of the other slots on a page with other keys",async t=>{
  const time="Key time (input units)", later=threeKeys.map(k=>({...k,at:k.at+.6}));
  for(const saved of [1.2,1.5,1.8]) {
    const crossed=saved>=1.5;
    const store=new Map(), opts={store,program:keysProgram(threeKeys)};let r=fixture(opts);t.after(()=>r.close());await r.open();
    await r.api.useSlot("v2");await setKey(r,2,1.5,time);await r.api.useSlot("v1");await setKey(r,1,saved,time);
    r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
    // Other code moves all times on a page that is older than its source.
    r=fixture({...opts,older:true,program:keysProgram(later)});await r.open();await r.api.commit();
    assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.expected,e.value]),[["frames[2].at",2,1.5]]);r.close();
    r=fixture({...opts,program:keysProgram(threeKeys.map((k,i)=>i===1 ? {...k,at:saved} : k)),source:lower(0)});await r.open();await r.api.useSlot("v2");
    if(crossed) {
      await r.button("Save");assert.equal(statusText(r),"The key times of keys are not in increasing order. Change one of them first.");
      assert.deepEqual(written(r),[]);await setKey(r,2,1.9,time);
    }
    await r.api.commit();assert.deepEqual(written(r),[[crossed ? 1.9 : 1.5]]);
  }
});

test("two keys at one time do not hide key times that are out of order",async t=>{
  const time="Key time (input units)", jump=[[0,1],[1,2],[1,5],[2,6]].map(([at,value])=>({at,value})), store=new Map();
  const opts={store,program:keysProgram(jump,"keyframes")};let r=fixture(opts);t.after(()=>r.close());await r.open();
  await r.api.useSlot("v2");await setKey(r,2,1.5,time);await r.api.useSlot("v1");await setKey(r,3,1.2,time);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
  r=fixture({...opts,older:true,program:keysProgram(jump.map(k=>({...k,at:k.at+.6})),"keyframes")});await r.open();await r.api.commit();r.close();
  r=fixture({...opts,program:keysProgram(jump.with(3,{at:1.2,value:6}),"keyframes"),source:lower(0)});await r.open();await r.api.useSlot("v2");
  await assert.rejects(r.api.commit(),/The key times of keys are not in increasing order/);assert.deepEqual(written(r),[]);
  // A slot that has its own list keeps the two keys at one time, also if another slot moves one of them.
  r.close();r=fixture({program:opts.program});sceneInput(r);await r.open();const frames=keySource(r,copy(jump));
  await r.change("Signal","keys");await r.api.useSlot("v2");await insertKey(r,500);await r.api.useSlot("v1");await setKey(r,2,1.5,time);
  await r.api.commit();await r.api.useSlot("v2");await r.api.commit();assert.deepEqual(frames.map(f=>f.at),[0,.5,1,1,2]);
});

test("a key that is only in the preview does not hold a save of other edits",async t=>{
  const r=fixture({stagger:true,source(_o,sites){sites.find(s=>s.signalId==="keys" && !s.recipe).fields={};}});
  t.after(()=>r.close());sceneInput(r);await r.open();
  // The preview moves the new key by the new delay too, so it lands on the next one.
  await r.change("Signal","keys");await r.change("Delay (s)",.5);await insertKey(r,1000);assert.match(statusText(r),/^Preview only/);
  await r.api.commit();assert.deepEqual(written(r),[[.5]]);
});

test("key edits can be saved after the second try of a save for the other branch",async t=>{
  const store=new Map(), other=threeKeys.map(k=>({...k,value:[5,5,5]}));
  let r=fixture({store,program:keysProgram(threeKeys)});t.after(()=>r.close());await r.open();await setKey(r,0,"[7,7,7]");
  r.respond=()=>{throw Error("network down");};await assert.rejects(r.api.commit(),/network down/);r.close();
  // This page runs the keys of the else branch.
  r=fixture({store,program:keysProgram(other),source(o,sites){
    branch(true,0,sha,"keys")(o,sites);sites.find(s=>s.signalId==="keys").fields={frames:copy(threeKeys)};
  }});
  await r.open();await r.api.commit();assert.match(statusText(r),/^Saved 1 source edits/);
  await setKey(r,1,"[8,8,8]");await r.api.commit();assert.deepEqual(written(r),[[[7,7,7]],[[8,8,8]]]);
});

test("the second try of a save for the other branch leaves the key edits of the other slots",async t=>{
  const time="Key time (input units)", store=new Map();
  let r=fixture({store,program:keysProgram(threeKeys)});t.after(()=>r.close());await r.open();
  await r.api.useSlot("v2");await setKey(r,2,1.5,time);await r.api.useSlot("v1");await setKey(r,1,1.2,time);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
  // This page is older than its source and runs the else branch, which has other keys.
  r=fixture({store,older:true,program:keysProgram([0,.4,.8,1.3].map(at=>({at,value:[at,at,at]}))),source:branch(true,0,sha,"keys")});
  await r.open();await r.api.commit();assert.match(statusText(r),/^Saved 1 source edits/);
  assert.deepEqual(r.draft().slots.v2.edits.map(e=>[e.field,e.expected,e.value]),[["frames[2].at",2,1.5]]);
});

test("the second try of a save shows its keys on a page of an earlier version",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());await r.open();
  await edit(r,{v1:5});await r.api.commit();await setKey(r,1,"[7,7,7]");
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);r.close();
  r=fixture({store,older:true});sceneInput(r);await r.open();await r.api.commit();
  assert.match(statusText(r),/^Saved 1 source edits. Source revision changed/);assert.deepEqual(await shownKeys(r,[1]),[[7,7,7]]);
});

test("a preview only edit says why it cannot be saved",async t=>{
  const store=new Map();let r=fixture({store,source(o,sites){
    sites.find(s=>s.signalId==="gain").fields={};o.signals.keys.editable=false;
  }});t.after(()=>r.close());await r.open();
  await r.change("Signal","gain");await r.change("End",3);assert.equal(statusText(r),"Preview only — no editable source literal.");
  await r.change("Signal","keys");await r.change("Key value","[3,2,1]");assert.equal(statusText(r),"Preview only — no editable source literal.");
  r.close();store.clear();
  // The keys of this signal are not a literal.
  r=fixture({store,source(_o,sites){delete sites.find(s=>s.signalId==="keys").fields.frames;}});await r.open();
  for(const i of [0,0,1]) {await setKey(r,i,"[3,2,1]");assert.equal(statusText(r),"Preview only — no editable source literal.");}
  // A reload does not help here, also after the source could not be read again.
  await r.change("Signal","gain");await r.change("End",4);const {fetch}=r.ctx;
  r.ctx.fetch=(url,init)=>init ? fetch(url,init) : ok({},500);await r.api.commit();assert.match(statusText(r),/Could not read motion source/);
  await setKey(r,0,"[3,2,1]");assert.equal(statusText(r),"Preview only — no editable source literal.");
  r.close();store.clear();
  // A page that is older than its source still shows the stored key edits.
  r=fixture({store});await r.open();await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[3,2,1]");
  r.close();r=fixture({store,older:true});sceneInput(r);await r.open();
  await r.api.seek(1000);assert.deepEqual(r.writes.at(-1),[3,2,1]);assert.doesNotMatch(statusText(r),/does not fit/);
  await r.change("Signal","gain");await r.change("End",3);assert.equal(statusText(r),"Preview only — Source revision changed. Reload before saving.");
  r.obj.sourceFile="";await r.change("Destination","Node");await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  assert.equal(statusText(r),"Preview only — no editable source literal.");
});

test("pending scene commands and disposal belong to the original handle",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const old=r.mount.__gosxScene3DHandle, replacement={...old};
  const other={...r.obj,x:10};
  const calls=[];let deliver;
  r.window.__gosx.scene3d.dispatchCommands=async(target,batch)=>{
    calls.push(target);
    if(calls.length===1) await new Promise(resolve=>deliver=resolve);
    Object.assign(target===old?r.obj:other,batch[0].data);return {applied:true};
  };
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0,null);
  await waitFor(()=>deliver);
  r.mount.__gosxScene3DHandle=replacement;r.mount.__gosxScene3DState.objects.set("mesh",other);
  const closed=r.api.dispose();deliver();await closed;
  assert.deepEqual(calls,[old]);assert.equal(other.x,10);assert.deepEqual(r.draft().slots.v1.edits,[]);
});

test("scene slot replay and acknowledgement target the picked mount with a shared node ID",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);
  const other=r.document.createElement("div"), canvas=r.document.createElement("canvas"), obj={...r.obj,x:10};
  other.id="second";other.setAttribute("data-gosx-scene3d-backend","webgl");
  canvas.getBoundingClientRect=r.canvas.getBoundingClientRect;other.append(canvas);r.root.append(other);
  other.__gosxScene3DHandle={...r.mount.__gosxScene3DHandle};
  other.__gosxScene3DState={objects:new Map([["mesh",obj]])};
  other.addEventListener("gosx:scene3d:pick-request",e=>r.window.__gosx.host.controllers.pickScene(other,e.detail,canvas,
    ()=>({}),()=>({camera:other.__gosxScene3DHandle.getCamera()}),
    p=>({pointer:{x:p.clientX-100,y:p.clientY-50},metrics:{width:400,height:200},target:{object:obj}}),r.run("sceneScreenToRay")));
  r.window.__gosx.scene3d.dispatchCommands=async(target,batch)=>{
    assert.ok([r.mount.__gosxScene3DHandle,other.__gosxScene3DHandle].includes(target));
    Object.assign(target===other.__gosxScene3DHandle?obj:r.obj,batch[0].data);
    return {applied:true};
  };
  await r.open();await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),10,0);
  const [first]=r.draft().slots.v1.edits;
  await r.api.useSlot("v2");await r.pick(canvas,300,150);await drag(r,handle(r,"x"),20,0);
  const [second]=r.draft().slots.v2.edits;
  assert.notEqual(first.mountId,second.mountId);
  await r.api.useSlot("v1");assert.equal(r.obj.x,first.value[0]);assert.equal(obj.x,10);
  await r.api.useSlot("v2");assert.equal(obj.x,second.value[0]);assert.equal(r.obj.x,0);
  await r.api.commit();await r.api.useSlot("v3");
  assert.equal(obj.x,second.value[0]);assert.equal(r.obj.x,0);
  assert.deepEqual(r.draft().slots.v1.edits[0].expected,first.expected);
});

function errorLog(r) {
  const errors=[], error=e=>errors.push(e?.message || String(e));
  r.window.console.error=r.ctx.console.error=error;
  return errors;
}
const statusText=r=>r.document.querySelector(".ln-motion-status").textContent;
const gizmoShown=r=>!!r.document.querySelector(".ln-motion-gizmo");

test("the gizmo goes away when the page removes its object",async t=>{
  const r=fixture();t.after(()=>r.close());const {commands}=sceneInput(r), errors=errorLog(r);
  const objects=r.mount.__gosxScene3DState.objects;
  const pickAgain=async()=>{objects.set("mesh",r.obj);await r.pick(r.canvas,300,150);return handle(r,"x");};
  await r.open();
  for(const destination of ["Node","Keyframe"]){
    await r.change("Destination",destination);
    // A new frame.
    await pickAgain();objects.delete("mesh");
    await r.api.seek(250);await r.api.seek(500);
    assert.equal(gizmoShown(r),false);assert.equal(statusText(r),"mesh is no longer in the scene");
    // A press on a handle, before any frame.
    const h=await pickAgain();objects.delete("mesh");
    r.event(h,"pointerdown",{pointerId:7,clientX:345,clientY:150});
    assert.equal(gizmoShown(r),false);
    // A new tool for the same target.
    await pickAgain();objects.delete("mesh");
    await r.change("Gizmo","Rotation");await r.change("Gizmo","Position");
    assert.equal(gizmoShown(r),false);assert.match(statusText(r),/no longer in the scene/);
    // The end of a drag that began before.
    const dragged=await pickAgain();
    await drag(r,dragged,20,0,null);objects.delete("mesh");
    const sent=commands.length;
    r.event(dragged,"pointermove",{pointerId:7,clientX:395,clientY:150});
    r.event(dragged,"pointerup",{pointerId:7,clientX:395,clientY:150});
    await r.api.seek(500);
    assert.equal(gizmoShown(r),false);
    assert.ok(commands.slice(sent).every(([c])=>c.data.x===0),"no new pose for a removed object");
  }
  // A new scene in the same place.
  await pickAgain();r.mount.__gosxScene3DHandle={...r.mount.__gosxScene3DHandle};
  await r.api.seek(250);assert.equal(gizmoShown(r),false);
  assert.deepEqual(r.draft().slots.v1.edits,[]);assert.deepEqual(errors,[]);
});

test("the gizmo goes away when its element or its scene leaves the page",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);const errors=errorLog(r);await r.open();
  const leave=el=>{const parent=el.parentNode;el.remove();return ()=>parent.append(el);};
  let back;
  for(const act of [()=>r.api.seek(250),()=>r.event(r.window,"resize"),
      ()=>r.event(handle(r,"x"),"pointerdown",{pointerId:7,clientX:10,clientY:10})]){
    await r.pick(r.target,10,10);assert.equal(gizmoShown(r),true);back=leave(r.target);
    await act();
    assert.equal(gizmoShown(r),false);assert.equal(statusText(r),"target is no longer on the page");back();
  }
  // In the middle of a drag.
  await r.pick(r.target,10,10);const h=handle(r,"x");
  await drag(r,h,20,0,null);assert.match(r.target.style.transform,/translateX/);back=leave(r.target);
  r.event(h,"pointerup",{pointerId:7,clientX:60,clientY:10});await r.api.seek(500);
  assert.equal(gizmoShown(r),false);assert.equal(r.target.style.transform || "","");back();
  // The observer sees a removed scene, whose handle can live on.
  await r.pick(r.canvas,300,150);back=leave(r.mount);
  r.notify(r.root,{type:"childList",target:r.root,addedNodes:[],removedNodes:[r.mount]});
  assert.equal(gizmoShown(r),false);assert.equal(statusText(r),"mesh is no longer in the scene");back();
  assert.deepEqual(r.draft().slots.v1.edits,[]);assert.deepEqual(errors,[]);
});

test("a target keeps up with a new record for its object",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const objects=r.mount.__gosxScene3DState.objects;
  const pivot=()=>parseFloat(r.document.querySelector(".ln-motion-gizmo").querySelector("i").style.left);
  await r.pick(r.canvas,300,150);const before=pivot();
  objects.set("mesh",r.obj={...r.obj,parentMatrix:[1,0,0,0,0,1,0,0,0,0,1,0,4,0,0,1]});
  await r.api.seek(250);const moved=pivot();assert.notEqual(moved,before);
  await r.pick(r.canvas,300,150);assert.equal(pivot(),moved);
  // Another object with the same id is not moved to the pose of the first.
  await drag(r,handle(r,"x"),20,0,"Escape");
  objects.delete("mesh");await r.api.seek(500);
  objects.set("mesh",r.obj={...r.obj,x:10,y:3});
  await r.api.useSlot("v2");assert.deepEqual([r.obj.x,r.obj.y],[10,3]);
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);assert.notEqual(r.obj.x,10);
  await r.api.useSlot("v3");assert.deepEqual([r.obj.x,r.obj.y],[10,3]);
  // A scene that is off the page for a while still gets its source pose back.
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  r.mount.remove();await r.api.seek(250);r.root.append(r.mount);await r.api.seek(500);
  await r.api.useSlot("v2");await r.button("Discard slot");assert.deepEqual([r.obj.x,r.obj.y],[10,3]);
});

test("a key drag that stops while the scene goes back leaves no value behind",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);await r.open();
  const objects=r.mount.__gosxScene3DState.objects, send=r.window.__gosx.scene3d.dispatchCommands;
  await r.api.seek(500);const source=r.writes.at(-1);
  await r.change("Destination","Keyframe");
  for(const stop of [()=>objects.delete("mesh"),()=>r.event(r.document,"keydown",{key:"Escape"})]){
    objects.set("mesh",r.obj);await r.pick(r.canvas,300,150);
    let stopped=false;
    r.window.__gosx.scene3d.dispatchCommands=async(target,batch)=>{
      const result=await send(target,batch);
      if(batch[0].data.x===0 && !stopped){stopped=true;stop();}
      return result;
    };
    await drag(r,handle(r,"x"),20,0);await waitFor(()=>stopped);await frame();
    r.window.__gosx.scene3d.dispatchCommands=send;
    assert.deepEqual(r.writes.at(-1),source);assert.deepEqual(r.draft().slots.v1.edits,[]);
  }
  // The scene refuses to go back.
  await r.pick(r.canvas,300,150);const h=handle(r,"x"), x=parseFloat(h.style.left), y=parseFloat(h.style.top);
  await drag(r,h,20,0,null);
  r.rejectCommand=true;r.event(h,"pointerup",{pointerId:7,clientX:x+20,clientY:y});
  await waitFor(()=>!r.rejectCommand);await frame();
  assert.deepEqual(r.writes.at(-1),source);assert.deepEqual(r.draft().slots.v1.edits,[]);
  assert.equal(statusText(r),"Scene rejected the transform");
});

test("a draft that no longer fits its source still opens, blocks changes and can be discarded",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());await r.open();
  // Slot v1 inserts a key, changes the last one and moves the mesh, v2 changes the second key, v3 changes another signal.
  sceneInput(r);await r.api.seek(500);await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  await r.change("Signal","keys");await r.change("Key",2);await r.change("Key value","[3,3,3]");
  await r.change("Destination","Node");await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  assert.deepEqual(r.draft().slots.v1.edits.map(e=>e.op || e.field),["splice","Position"]);
  await r.api.useSlot("v2");await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[1,2,3]");
  await r.api.useSlot("v3");await r.change("Signal","gain");await r.change("End",3);
  await r.api.useSlot("v1");
  const original=JSON.parse(r.root.getAttribute("data-gosx-motion-program"));
  r.close();
  const fewer=copy(original), spring=copy(original), keys=p=>p.signals.findIndex(s=>s.id==="keys");
  fewer.signals[keys(fewer)].frames=[{at:0,value:[0,0,0]}];
  spring.signals[keys(spring)]={id:"keys",kind:"spring",from:0,to:1};
  spring.bindings=spring.bindings.filter(b=>b.signal!=="keys");
  const saved=copy([...store]);
  for(const program of [spring,fewer]){
    store.clear();for(const [k,v] of saved) store.set(k,v);
    r=fixture({store,program});sceneInput(r);const errors=errorLog(r);await r.open();
    const drafts=copy(r.draft().slots);
    for(const slot of ["v1","v2"]){
      await r.api.useSlot(slot);assert.match(statusText(r),/does not fit/);
      assert.equal(r.obj.x,0);
      await r.api.seek(750);assert.equal(Number(r.target.style.opacity),.75);
      await assert.rejects(r.api.commit(),/does not fit/);
      await r.change("Signal","gain");await r.change("End",9);
      assert.match(statusText(r),/does not fit/);assert.equal(String(r.control("End").value),"1");
      await r.pick(r.canvas,300,150);r.obj.x=0;await drag(r,handle(r,"x"),20,0);
      assert.equal(r.obj.x,0);assert.match(statusText(r),/does not fit/);
      assert.deepEqual(r.draft().slots,drafts);
    }
    // The message does not stay on a slot that fits.
    await r.api.useSlot("v3");assert.equal(statusText(r),"");
    await r.api.seek(500);assert.equal(Number(r.target.style.opacity),1.5);
    for(const slot of ["v1","v2"]){
      await r.api.useSlot(slot);await r.button("Discard slot");
      assert.equal(statusText(r),"");assert.deepEqual(r.draft().slots[slot].edits,[]);
    }
    await r.change("Signal","gain");await r.change("End",2);await r.api.commit();
    assert.deepEqual(r.draft().slots.v2.edits,[]);
    assert.deepEqual(r.draft().slots.v3.edits.map(e=>e.value),[3]);
    assert.deepEqual(errors,[]);r.close();
  }
});

test("a save whose answer was lost is taken over by a later source",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());await r.open();
  sceneInput(r);await r.api.seek(500);await r.change("Destination","Keyframe");
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);
  const program=JSON.parse(r.root.getAttribute("data-gosx-motion-program"));r.close();
  program.signals.find(s=>s.id==="keys").frames=undefined;
  const later="c".repeat(64);
  r=fixture({store,program,source(o){for(const site of [o.program,...Object.values(o.signals)]) site.sha256=later;}});
  await r.open();assert.match(statusText(r),/does not fit/);
  await r.api.commit();
  assert.match(statusText(r),/^Saved 1 source edits/);assert.deepEqual(r.draft().slots.v1.edits,[]);
});

test("a page that is older than its source asks for a reload and shows a retried save",async t=>{
  const store=new Map();let r=fixture({store});t.after(()=>r.close());await r.open();
  await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[1,2,3]");
  await r.api.useSlot("v2");await r.change("Signal","gain");await r.change("End",5);
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);
  const draft=r.draft(), program=JSON.parse(r.root.getAttribute("data-gosx-motion-program"));r.close();
  program.signals.find(s=>s.id==="keys").frames.pop();
  r=fixture({store,program,older:true,source(o){for(const site of [o.program,...Object.values(o.signals)]) site.sha256="c".repeat(64);}});
  await r.open();await r.api.useSlot("v1");
  assert.match(statusText(r),/does not fit.*Reload before saving/);assert.doesNotMatch(statusText(r),/Discard/);
  await assert.rejects(r.api.commit(),/Reload before saving/);
  assert.deepEqual(r.draft().slots,draft.slots);
  await r.api.useSlot("v2");await r.change("Signal","gain");
  await r.api.commit();assert.equal(String(r.control("End").value),"5");assert.deepEqual(r.draft().slots.v2.edits,[]);
});

test("a value that stops the program is refused and the slot keeps its edits",async t=>{
  const program={version:1,id:"studio",signals:[{id:"gain",kind:"tween",from:0,to:1,duration:1},{id:"other",kind:"tween",from:0,to:1,duration:1}],
    bindings:[{signal:"gain",target:"style",selector:"#target",property:"opacity"}]};
  for(const editable of [true,false]){
    const r=fixture({program,source(o){o.signals.other.editable=editable;}});t.after(()=>r.close());await r.open();
    await r.change("Signal","gain");await r.change("End",4);
    r.respond=()=>{throw Error("offline");};await assert.rejects(r.api.commit(),/offline/);
    const draft=r.draft();
    await r.change("Signal","other");await r.change("Duration (s)",100000);
    assert.equal(statusText(r),"motion transport duration");
    assert.equal(String(r.control("Duration (s)").value),"1");assert.deepEqual(r.draft(),draft);
    await r.api.seek(500);assert.equal(Number(r.target.style.opacity),2);
    // Longer than the source: the playhead stays where it is.
    await r.change("Duration (s)",5);await r.api.seek(4000);await r.change("Duration (s)",100000);
    assert.equal(r.draft().playheadMs,4000);assert.equal(String(r.control("Duration (s)").value),"5");
  }
});

test("array fields take only a value of the shape in the source",async t=>{
  const store=new Map();let r=fixture({store,stagger:true});t.after(()=>r.close());await r.open();
  await r.change("Signal","keys");
  const grid="Grid [columns, rows]";
  for(const [label,values] of Object.entries({
    [grid]:["5","[5]","[5,1,1]","[5,null]","null","{}","\"12\"","columns"],
    "Key value":["5","[1,2]","[1,2,\"3\"]","null"],
    "Outgoing ease [x1, y1, x2, y2]":["5","[0,0,1]","[0,0,1,null]"],
  })) for(const value of values){
    await r.change(label,value);
    assert.deepEqual(r.draft().slots.v1.edits,[],label+" took "+value);
    assert.match(statusText(r),/^Enter \d numbers in brackets$/);
  }
  await r.change("Key value","[1,2,3]");await r.change(grid,"[2,2]");
  assert.deepEqual(r.draft().slots.v1.edits.map(e=>[e.field,e.value]),[["frames[0].value",[1,2,3]],["stagger.grid",[2,2]]]);
  // Older versions saved values of another shape. Each one can be corrected.
  const draft=r.draft();
  for(const [key,columns] of [[5,5],[[1,2],[4]],[[1],[5,1,1]]]){
    r.close();
    draft.slots.v1.edits[0].value=key;draft.slots.v1.edits[1].value=columns;
    store.set([...store.keys()][0],JSON.stringify(draft));
    r=fixture({store,stagger:true});const errors=errorLog(r);await r.open();
    await r.change("Signal","keys");
    assert.deepEqual([grid,"Key value"].map(label=>String(r.control(label).value)),[columns,key].map(v=>JSON.stringify(v)));
    await r.change("Key value","[3,2,1]");await r.change(grid,"[3,1]");
    assert.deepEqual(r.draft().slots.v1.edits.map(e=>e.value),[[3,2,1],[3,1]]);assert.deepEqual(errors,[]);
  }
  await r.api.commit();assert.deepEqual(r.draft().slots.v1.edits,[]);
});

test("standalone spring targets and implicit timeline duration follow active edits",async t=>{
  const program={version:1,id:"studio",signals:[{id:"s",kind:"spring",from:0,to:1},
    {id:"t",kind:"tween",from:0,to:1,duration:1}],bindings:[
    {signal:"s",target:"cssVar",selector:"#target",property:"--spring"},
    {signal:"t",target:"style",selector:"#target",property:"opacity"}]};
  const r=fixture({program});t.after(()=>r.close());await r.open();
  await r.api.seek(750);const before=Number(r.target.style["--spring"]);assert.ok(before>0);
  await r.change("Target",9);await r.api.seek(0);await r.api.seek(750);
  assert.ok(Math.abs(Number(r.target.style["--spring"])-9*before)<1e-10);
  await r.change("Signal","t");await r.change("Duration (s)",5);
  await r.api.seek(4000);assert.equal(r.draft().playheadMs,4000);assert.equal(Number(r.target.style.opacity),.8);
  await r.api.useSlot("v2");assert.equal(Number(r.control("Timeline").max),3000);assert.equal(r.draft().playheadMs,3000);
  await r.api.seek(750);assert.equal(Number(r.target.style["--spring"]),before);
});

test("the last edited track key sets the implicit timeline range in its slot",async t=>{
  const program={version:1,id:"studio",signals:[{kind:"playhead",id:"play"},
    {kind:"track",id:"keys",input:"play",frames:[{at:0,value:0},{at:1,value:1}]}],
    bindings:[{signal:"keys",target:"style",selector:"#target",property:"opacity"}]};
  const r=fixture({program});t.after(()=>r.close());await r.open();
  assert.equal(Number(r.control("Timeline").max),1000);
  await r.change("Signal","keys");await r.change("Key",1);await r.change("Key time (input units)",5);
  await r.api.seek(4000);assert.equal(Number(r.control("Timeline").max),5000);
  assert.equal(Number(r.target.style.opacity),.8);
  await r.api.useSlot("v2");assert.equal(r.draft().playheadMs,1000);
});

test("dispose restores case-sensitive compiled properties and cancels an active drag synchronously",async t=>{
  const literal="transform: rotateY(20deg) !important";
  const program={version:1,id:"studio",signals:[{id:"s",kind:"scroll",source:{axis:"y"}}],
    bindings:[{signal:"s",target:"cssVar",selector:"#target",property:"--Mixed"}],cssCompiled:[0]};
  const r=fixture({program,compiled:true,literal});t.after(()=>r.close());
  r.target.setAttribute("data-gosx-source-file","page.gsx");r.target.setAttribute("style",literal);
  r.target.style.setProperty("--Mixed","original","important");
  await r.open();await r.change("Source progress (0…1)",.4,"input");await r.api.seek(50);
  assert.equal(r.target.style["--Mixed"],"0.4");
  await r.pick(r.target,0,0);const h=handle(r,"x");await drag(r,h,10,0);
  await drag(r,h,20,0,null);assert.match(r.target.style.transform,/translateX\(20px\)/);
  const closed=r.api.dispose();
  for(const after of [false,true]){
    if(after){await closed;await frame();}
    assert.equal(r.target.style.transform,"rotateY(20deg)");
    assert.equal(r.target.style.getPropertyPriority("transform"),"important");
    assert.equal(r.target.style["--Mixed"],"original");
    assert.equal(r.target.style.getPropertyPriority("--Mixed"),"important");
  }
});

for(const [name,literal,winning] of [
  ["last","color: red; transform: none; TRANSFORM : rotateY(20deg)  ; margin: 0","rotateY(20deg)"],
  ["important","color: red; transform: rotateY(20deg) !IMPORTANT; transform: scale(2); margin: 0","rotateY(20deg)"],
  ["last important","transform: scale(2) !important; transform: rotateY(20deg) !important; transform:none","rotateY(20deg)"],
]) test("CSS save patches the "+name+" declaration and advances the slot baseline",async t=>{
  const r=fixture({literal});t.after(()=>r.close());
  r.target.setAttribute("data-gosx-source-file","page.gsx");r.target.setAttribute("style",literal);
  await r.open();await r.pick(r.target,0,0);const h=handle(r,"x");
  await drag(r,h,10,0);const committed=winning+" translateX(10px)";
  assert.equal(r.draft().slots.v1.edits[0].value,literal.replace(winning,committed));
  const success=r.respond;let release;r.respond=body=>new Promise(resolve=>release=()=>resolve(success(body)));
  const saving=r.api.commit();await waitFor(()=>release);
  await drag(r,h,20,0);const desired=committed+" translateX(20px)";
  if(name==="important"){await r.api.dispose();await r.api.select(r.root);}
  release();await saving;
  assert.equal(r.target.style.transform,desired);
  assert.equal(r.draft().slots.v1.edits[0].expected,literal.replace(winning,committed));
  await r.api.useSlot("v2");assert.equal(r.target.style.transform,committed);
  assert.equal(r.target.style.getPropertyPriority("transform"),name==="last"?"":"important");
  await r.api.useSlot("v1");assert.equal(r.target.style.transform,desired);
  await r.api.dispose();assert.equal(r.target.style.transform,committed);
});

test("lost save responses retry identical bytes and changed batches get fresh keys",async t=>{
  const store=new Map(), keys=new Set();let r=fixture({store});await r.open();
  await r.change("Signal","gain");await r.change("End",4);
  const posted=()=>r.requests.filter(q=>q.init).at(-1).init.body;
  r.respond=()=>{throw Error("response lost");};await assert.rejects(r.api.commit(),/response lost/);
  const initial=posted();const key=JSON.parse(initial).idempotencyKey;assert.ok(key);keys.add(key);
  const program=JSON.parse(r.root.getAttribute("data-gosx-motion-program"));
  program.signals.find(s=>s.id==="gain").to=4;
  r.close();r=fixture({store,program,source(o){
    for(const site of [o.program,...Object.values(o.signals)]) site.sha256=nextSHA;
  }});t.after(()=>r.close());await r.open();
  const success=r.respond;
  r.respond=body=>{assert.equal(posted(),initial);return success(body);};
  await r.api.commit();assert.deepEqual(r.draft().slots.v1.edits,[]);
  r.respond=()=>{throw Error("offline");};
  await r.change("Signal","gain");
  for(const value of [5,6,5]){
    await r.change("End",value);await assert.rejects(r.api.commit(),/offline/);
    const next=JSON.parse(posted()).idempotencyKey;assert.ok(next && !keys.has(next));keys.add(next);
    const retry=posted();await assert.rejects(r.api.commit(),/offline/);assert.equal(posted(),retry);
  }
});

// The same entry point exercises native hit testing, DOMMatrix and pointer capture
// when run by the repository's Chrome runner.
if (process.env.GOSX_E2E_CHROME || process.env.GPU_CHROME_ENDPOINT) test("Chrome · pointer gestures on an offset scene and transformed DOM",async t=>{
  const {chromium}=await import(process.env.GOSX_PLAYWRIGHT_CORE || "../client/runtime/node_modules/playwright-core/index.mjs");
  const browser=process.env.GPU_CHROME_ENDPOINT ? await chromium.connectOverCDP(process.env.GPU_CHROME_ENDPOINT) :
    await chromium.launch({executablePath:process.env.GOSX_E2E_CHROME,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1200,height:800}});
  const errors=[];page.on("pageerror",e=>errors.push(e.message));
  const literal="--note: '; transform: scale(9)'; transform: rotateZ(90deg) /* keep */ ! important; transform: scale(2)";
  let savedStyle;
  await page.route("http://studio.test/**",route=>{
    const url=new URL(route.request().url());
    if(url.pathname==="/gosx/dev/studio/origins"){
      if(!url.searchParams.has("node")) return route.fulfill({json:[]});
      return route.fulfill({json:{revision:sha,value:url.searchParams.get("field")==="style"?literal:{Position:[0,0,0]}}});
    }
    if(url.pathname==="/gosx/dev/studio"){
      const {idempotencyKey,edits}=route.request().postDataJSON();
      assert.ok(idempotencyKey);savedStyle=edits.find(e=>e.field==="style").value;
      return route.fulfill({json:{ok:true,results:edits.map(e=>({ok:true,file:e.file,field:e.field}))},
        headers:{"X-GoSX-Studio-Revisions":JSON.stringify({"a.go":nextSHA,"page.gsx":nextSHA})}});
    }
    return route.fulfill({contentType:"text/html",body:'<!doctype html><style>#root{margin:50px;width:520px} #scene canvas{width:400px;height:200px;background:#203245} #target{width:80px;height:40px;margin:60px;background:teal}</style><main id="root"><div id="scene" data-gosx-scene3d-backend="webgl"><canvas></canvas></div><div id="target" data-gosx-source-file="page.gsx" style="'+literal+'"></div></main>'});
  });
  await page.goto("http://studio.test/");
  await page.evaluate(()=>{
    document.querySelector("#root").setAttribute("data-gosx-motion-program",JSON.stringify({version:1,id:"studio",
      signals:[{id:"play",kind:"playhead"},{id:"gain",kind:"tween",from:0,to:1,duration:1}],
      bindings:[{target:"style",signal:"gain",selector:"#target",property:"opacity"}]}));
    window.__gosx={host:{controllers:{}}};
  });
  for(const content of [core,transport,controller,cameraMath(),inspector,studio]) await page.addScriptTag({content});
  await page.evaluate(()=>{
    const mount=document.querySelector("#scene"), canvas=mount.querySelector("canvas");
    const obj={id:"mesh",sourceFile:"a.go",x:0,y:0,z:0,parentMatrix:[2,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]};
    let clock={timeSeconds:0,paused:false,pending:false};
    mount.__gosxScene3DState={objects:new Map([["mesh",obj]])};
    const camera={kind:"perspective",x:0,y:0,z:10,rotationX:0,rotationY:0,rotationZ:0,fov:90,near:.1,far:100};
    mount.__gosxScene3DHandle={getCamera:()=>camera,getAnimationClock:()=>clock,setAnimationClock:c=>{clock={paused:true,pending:false,...c};}};
    mount.addEventListener("gosx:scene3d:pick-request",e=>window.__gosx.host.controllers.pickScene(mount,e.detail,canvas,()=>({}),()=>({camera}),p=>{
      const b=canvas.getBoundingClientRect();return {pointer:{x:p.clientX-b.left,y:p.clientY-b.top},metrics:b,target:{object:obj}};
    },sceneScreenToRay));
    window.__gosx.scene3d={dispatchCommands:async(_mount,batch)=>{
      if(batch[0].kind!==2)throw Error("unexpected command");
      Object.assign(obj,batch[0].data);return {applied:true};
    }};
    window.__gosx_inspector.open();
  });
  await page.getByRole("tab",{name:"Motion",exact:true}).click();
  const seek=ms=>page.evaluate(ms=>window.__gosx_inspector.motion.seek(ms),ms);
  const samples=[];
  await page.getByRole("button",{name:"Pick target"}).waitFor();
  for(const ms of [0,750,250,750]){
    await seek(ms);
    if(ms===750) samples.push(await page.locator("#target").evaluate(el=>[Number(el.style.opacity),document.querySelector("#scene").__gosxScene3DHandle.getAnimationClock().timeSeconds]));
  }
  assert.deepEqual(samples,[[.75,.75],[.75,.75]]);
  async function pick(selector,name){
    await page.getByRole("button",{name:"Pick target"}).click();
    await page.locator(selector).click();
    // The handles of the last target stay until the new ones replace them.
    await page.locator(".ln-motion-status",{hasText:"Selected "+name}).waitFor();
  }
  async function pointer(dx,dy,cancel){
    const b=await page.getByRole("button",{name:"Position X",exact:true}).boundingBox();
    assert.ok(b);const x=b.x+b.width/2,y=b.y+b.height/2;
    await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+dx,y+dy,{steps:3});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    if(cancel)await page.keyboard.press("Escape");
    await page.mouse.up();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(r)));
  }
  await pick("#scene canvas","mesh");await pointer(20,0,false);
  const position=()=>page.locator("#scene").evaluate(el=>el.__gosxScene3DState.objects.get("mesh").x);
  assert.ok(Math.abs(await position()-1)<.01);
  await pointer(20,0,true);assert.ok(Math.abs(await position()-1)<.01);
  await pick("#target","target");await pointer(0,20,true);
  assert.deepEqual(await page.locator("#target").evaluate(el=>[el.style.transform,el.style.getPropertyPriority("transform")]),["rotateZ(90deg)","important"]);
  await pointer(0,20,false);
  const dragged=await page.locator("#target").evaluate(el=>el.style.transform);
  assert.match(dragged,/rotateZ\(90deg\).*translateX\(/);
  await page.evaluate(()=>window.__gosx_inspector.motion.commit());
  assert.equal(savedStyle.replace(/rotateZ\(90deg\) translateX\([^)]*\)/,"rotateZ(90deg)"),literal);
  assert.equal(await page.evaluate(style=>{
    const el=document.createElement("div");el.setAttribute("style",style);return el.style.transform;
  },savedStyle),dragged);
  await page.evaluate(()=>window.__gosx_inspector.motion.useSlot("v2"));
  assert.deepEqual(await page.locator("#target").evaluate(el=>[el.style.transform,el.style.getPropertyPriority("transform")]),[dragged,"important"]);
  await pick("#scene canvas","mesh");
  await page.locator("#scene").evaluate(el=>{el.__gosxScene3DState.objects.delete("mesh");window.dispatchEvent(new Event("scroll"));});
  assert.equal(await page.locator(".ln-motion-gizmo").count(),0);
  await pick("#target","target");
  await page.locator("#target").evaluate(el=>{el.replaceWith(el.cloneNode(true));window.dispatchEvent(new Event("scroll"));});
  assert.equal(await page.locator(".ln-motion-gizmo").count(),0);
  assert.deepEqual(errors,[]);
});

// The same source some lines further down, as after a save or a change in the editor.
const lower = (by,hash=nextSHA) => (o,sites) => {
  for (const site of [o.program,...Object.values(o.signals),...sites]) {site.line+=by;site.sha256=hash;}
};
const kept = store => [...store.values()].map(v=>JSON.parse(v)).filter(d=>Object.values(d.slots).some(s=>s.edits.length));
const listed = r => r.body().querySelectorAll("details").map(el=>el.children.slice(0,-1).map(line=>line.textContent));
async function edit(r,values,signal="gain",label="End") {
  await r.change("Signal",signal);
  for (const [slot,value] of Object.entries(values)) {await r.api.useSlot(slot);await r.change(label,value);}
}

test("a save that moves the program keeps the edits of the other slots",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  await r.open();await edit(r,{v2:3,v3:4,v1:2});
  // The save adds a line above the program.
  const respond=r.respond;
  r.respond=body=>{lower(1)({program:{},signals:{}},r.sites);return respond(body);};
  await r.api.commit();
  const next=fixture({store,source:lower(1)});t.after(()=>next.close());await next.open();
  assert.equal(next.body().textContent.includes("without a program"),false);
  for (const [slot,value] of [["v2",3],["v3",4]]) {
    await next.api.useSlot(slot);await next.change("Signal","gain");
    assert.equal(Number(next.control("End").value),value);
  }
  await next.api.commit();
  const [sent]=JSON.parse(next.requests.find(q=>q.init).init.body).edits;
  assert.deepEqual([sent.line,sent.baseSha256,sent.expected,sent.value],[12,nextSHA,2,4]);
  assert.equal(store.size,1);
});

test("a change in the editor that moves the program keeps the draft and says that it is stale",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  await r.open();await edit(r,{v1:2});
  // The program has one more signal too.
  const next=fixture({store,source(o,sites){lower(7)(o,sites);sites.push({...sites[0],line:40,signalId:"new"});}});
  t.after(()=>next.close());await next.open();
  assert.match(next.document.querySelector(".ln-motion-status").textContent,/Draft source revision changed/);
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),2);
  await assert.rejects(next.api.commit(),/Stale/);
  assert.deepEqual(listed(next),[]);
  assert.equal(kept(store).length,1);
});

test("programs with one ID keep their own drafts when one moves to the old line of the other",async t=>{
  const store=new Map();
  // Two programs, five lines apart. mine says which one the page shows.
  const pair = (mine,by) => (o,sites) => {
    sites.push(...again(sites,5));
    for (const site of sites) {site.line+=by;if(by)site.sha256=nextSHA;}
    for (const site of [o.program,...Object.values(o.signals)]) {site.line+=by+mine*5;if(by)site.sha256=nextSHA;}
  };
  for (const mine of [0,1]) {
    const r=fixture({store,source:pair(mine,0),page:"/"+mine});t.after(()=>r.close());
    await r.open();await edit(r,{v1:10+mine});
  }
  for (const by of [5,0,5]) for (const mine of [0,1]) {
    const r=fixture({store,source:pair(mine,by),page:"/"+mine});t.after(()=>r.close());
    await r.open();await r.change("Signal","gain");
    assert.equal(Number(r.control("End").value),10+mine);
    assert.deepEqual(listed(r),[]);
  }
  assert.equal(store.size,2);
});

test("edits whose program is gone are listed with their values until they are discarded",async t=>{
  const store=new Map(), first=fixture({store});t.after(()=>first.close());
  const intro={...JSON.parse(first.root.getAttribute("data-gosx-motion-program")),id:"intro"};
  sceneInput(first);await first.open();await edit(first,{v1:2,v3:4});
  await insertKey(first,500);
  // Another page does not show the program, but it has not lost it.
  const other=fixture({store,program:intro,page:"/about"});t.after(()=>other.close());await other.open();
  assert.deepEqual(listed(other),[]);
  // A program that was only looked at is nothing to keep.
  const old=fixture({store,program:{...intro,id:"old"}});t.after(()=>old.close());await old.open();
  // An edit of a scene node has no signal.
  const [key]=store.keys(), draft=JSON.parse(store.get(key));
  draft.slots.v3.edits.push({file:"a.go",field:"Position",value:[1,2,3],nodeId:"mesh"});store.set(key,JSON.stringify(draft));
  // The program has another name now.
  const renamed=fixture({store,program:intro});t.after(()=>renamed.close());await renamed.open();
  const [lines,...more]=listed(renamed);assert.deepEqual(more,[]);
  assert.equal(lines[4],"v3 · mesh · Position · [1,2,3]");
  assert.equal(lines[0],"4 unsaved edits without a program: studio, a.go:5");
  assert.deepEqual(lines.slice(1,3),["v1 · gain · to · 2","v3 · gain · to · 4"]);
  assert.match(lines[3],/^v3 · keys · frames · \[\{"at":0,"value":\[0,0,0\]\},\{"at":0\.5,.*\{"at":1,"value":\[2,1,0\]\}\]$/);
  // An edit draws the panel again and leaves the list as it is.
  const box=renamed.body().querySelector("details");
  await edit(renamed,{v1:9});assert.equal(renamed.body().querySelector("details"),box);
  assert.equal(kept(store).length,2);
  await renamed.button("Discard these edits");
  assert.deepEqual(listed(renamed),[]);
  assert.deepEqual(kept(store).map(d=>d.programId),["intro"]);
  // No program is left on the page.
  renamed.m.disposePrograms(renamed.root);await frame();
  assert.match(renamed.body().textContent,/^No motion programs mounted\.1 unsaved edit without a program: intro, a\.go:5/);
});

test("a draft is listed when the file has more or fewer programs with its ID",async t=>{
  const store=new Map();
  const r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  const twice=(o,sites)=>{lower(3)(o,sites);sites.push(...again(sites,-3));};
  let key;
  for (let i=0;i<2;i++) {
    const more=fixture({store,source:twice});t.after(()=>more.close());await more.open();
    assert.deepEqual(listed(more),[["1 unsaved edit without a program: studio, a.go:5","v1 · gain · to · 2"]]);
    await more.change("Signal","gain");assert.equal(Number(more.control("End").value),1);
    assert.equal(kept(store).length,1);
    const [last]=[...store.keys()].filter(k=>JSON.parse(store.get(k)).slots.v1.edits.length);
    assert.equal(last,key ??= last);
  }
  // Its own page lists it, not another one that has a program with that ID.
  const about=fixture({store,source:twice,page:"/about"});t.after(()=>about.close());await about.open();
  assert.deepEqual(listed(about),[]);
  // The source is as before, and so is the draft.
  const back=fixture({store});t.after(()=>back.close());await back.open();
  assert.deepEqual(listed(back),[]);
  await back.change("Signal","gain");assert.equal(Number(back.control("End").value),2);
  await back.api.commit();assert.equal(back.requests.filter(q=>q.init).length,1);
});

test("a page that cannot read the source leaves the drafts for the next one",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  await r.open();await edit(r,{v1:2});
  const older=fixture({store,older:true,source(o,sites){lower(1)(o,sites);o.signals.gain.fields={to:1};}});t.after(()=>older.close());await older.open();
  assert.match(older.document.querySelector(".ln-motion-status").textContent,/Reload before saving/);
  assert.deepEqual(listed(older),[]);assert.equal(kept(store).length,1);
  // An edit made meanwhile belongs to the program at its new line.
  await edit(older,{v1:5});
  const next=fixture({store,source:lower(1)});t.after(()=>next.close());await next.open();
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),5);
  assert.deepEqual(listed(next).map(l=>l[1]),["v1 · gain · to · 2"]);
});

test("a draft from an older version of the panel stays at its line or is listed",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  await r.open();await edit(r,{v1:2});
  const [key]=store.keys(), old=JSON.parse(store.get(key));delete old.place;delete old.page;
  const before=new Map([[key,JSON.stringify(old)]]);
  const here=fixture({store:new Map(before)});t.after(()=>here.close());await here.open();
  await here.change("Signal","gain");assert.equal(Number(here.control("End").value),2);
  const there=fixture({store:new Map(before),source:lower(1)});t.after(()=>there.close());await there.open();
  assert.deepEqual(listed(there),[["1 unsaved edit without a program: studio, a.go:5","v1 · gain · to · 2"]]);
});

test("a full browser storage keeps the drafts of all programs",async t=>{
  const store=new Map(), size=()=>[...store].reduce((n,[k,v])=>n+k.length+v.length,0), pair=(mine,by) => (o,sites) => {
    sites.push(...again(sites,5));lower(by,by ? nextSHA : sha)(o,sites);
    if(mine) lower(5,by ? nextSHA : sha)({program:o.program,signals:o.signals},[]);
  };
  const open=async(mine,by,full)=>{
    const r=fixture({store,source:pair(mine,by),page:"/"+mine});t.after(()=>r.close());
    r.window.localStorage.setItem=(k,v)=>{
      if(full && size()-(store.has(k) ? k.length+store.get(k).length : 0)+k.length+v.length>full) throw new DOMException("Full","QuotaExceededError");
      store.set(k,v);
    };
    await r.open();return r;
  };
  for(const mine of [0,1]) await edit(await open(mine,0),{v1:10+mine});
  // The second program moves to the old line of the first, and the storage has no room for one more draft.
  const full=size()+50;
  for(const mine of [0,1,0,1]){
    const r=await open(mine,5,full);await r.change("Signal","gain");
    assert.equal(Number(r.control("End").value),10+mine);assert.deepEqual(listed(r),[]);
  }
  assert.equal(store.size,2);
});

test("a storage that takes no drafts keeps them in memory",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  await r.open();await edit(r,{v1:2});
  const refuse=()=>{throw new DOMException("Full","QuotaExceededError");};
  const next=fixture({store:new Map(store),source:lower(1)});t.after(()=>next.close());
  next.window.localStorage.setItem=refuse;await next.open();await next.change("Signal","gain");
  assert.equal(Number(next.control("End").value),2);
  const gone=fixture({store,source(o,sites){sites.push({...sites.at(-1),line:90});}});t.after(()=>gone.close());
  gone.window.localStorage.setItem=refuse;await gone.open();assert.equal(listed(gone).length,1);
  await gone.button("Discard these edits");assert.deepEqual(listed(gone),[]);
});

const named=(r,id)=>({...JSON.parse(r.root.getAttribute("data-gosx-motion-program")),id});
test("a save leaves the drafts of the other programs in the file ready to save",async t=>{
  const store=new Map(), below=(by,hash=sha)=>lower(100+by,hash);
  const r=fixture({store});t.after(()=>r.close());
  const intro=named(r,"intro"), other=fixture({store,program:intro,source:below(0)});t.after(()=>other.close());
  await other.open();await edit(other,{v1:3,v2:4});
  await r.open();await edit(r,{v1:2});await r.api.commit();
  // The save added a line to the first program, so the second one is a line further down.
  const next=fixture({store,program:intro,source:below(1,nextSHA)});t.after(()=>next.close());await next.open();
  assert.equal(next.document.querySelector(".ln-motion-status").textContent,"");
  await edit(next,{v1:5});await next.api.commit();
  await next.api.useSlot("v2");await next.api.commit();
  const sent=next.requests.filter(q=>q.init).flatMap(q=>JSON.parse(q.init.body).edits);
  assert.deepEqual(sent.map(e=>[e.line,e.column,e.baseSha256,e.expected,e.value]),[[112,3,nextSHA,1,5],[112,3,nextSHA,5,4]]);
  assert.deepEqual(kept(store),[]);
});

// One more program on the page, further down in the same file.
function addRoot(t,r,id,by,hash) {
  const root=r.document.createElement("section"), origins=JSON.parse(r.root.getAttribute("data-gosx-motion-origins"));
  lower(by,hash || origins.program.sha256)({program:origins.program,signals:origins.signals},[]);
  root.setAttribute("data-gosx-motion-program",JSON.stringify(named(r,id)));
  root.setAttribute("data-gosx-motion-origins",JSON.stringify({...origins,programId:id}));
  r.document.body.append(root);r.m.mountPrograms(root);t.after(()=>r.m.disposePrograms(root));
  return root;
}
// As the server answers: only the page that shows the current file can read its source.
function served(r,sites) {
  let now=sha;const {fetch}=r.ctx,write=r.respond;
  r.respond=body=>{assert.ok(body.edits.every(e=>e.baseSha256===now));now=nextSHA;return write(body);};
  r.ctx.fetch=(url,init)=>{
    if(init) return fetch(url,init);
    const q=new URL(url).searchParams;
    if(q.get("revision")!==now) return ok({},409);
    return sites && q.get("program")==="intro" ? ok(sites) : fetch(url);
  };
}
const saved = (revision,file="a.go") => body => ok({ok:true,results:body.edits.map(e=>({file:e.file,ok:true}))},200,
  {"X-GoSX-Studio-Revisions":JSON.stringify({[file]:revision})});
const introSites=r=>r.sites.map(s=>({...s,line:s.line+100}));
function introSource(r) {
  const {fetch}=r.ctx;
  r.ctx.fetch=(url,init)=>!init && new URL(url).searchParams.get("program")==="intro" ? ok(introSites(r)) : fetch(url,init);
}

test("an edit of another program between a save and the reload can be saved after it",async t=>{
  for(const [name,start] of Object.entries({
    "it had no edits":async(r,intro)=>{await r.api.select(intro);await r.api.select(r.root);},
    "it had one":async(r,intro)=>{await r.api.select(intro);await edit(r,{v2:4});await r.api.select(r.root);},
    "it was opened while the save ran":async(r,intro)=>{
      await r.api.select(intro);await r.api.select(r.root);
      const write=r.respond;r.respond=async body=>{await r.api.select(intro);return write(body);};
    },
    "its slot was discarded":async(r,intro)=>{await r.api.select(intro);await edit(r,{v1:4});await r.api.select(r.root);}})) {
    const store=new Map(), r=fixture({store});t.after(()=>r.close());
    const intro=addRoot(t,r,"intro",100);served(r,introSites(r));await r.open();
    await edit(r,{v1:2});await start(r,intro);
    await edit(r,{v1:2});await r.api.commit();
    await r.api.select(intro);assert.match(statusText(r),/Reload before saving/,name);
    if(name.endsWith("discarded")) await r.button("Discard slot");
    await edit(r,{v1:5});await assert.rejects(r.api.commit(),/Reload before saving/);
    assert.equal(r.requests.filter(q=>q.init).length,1);r.close();
    const next=fixture({store,program:named(r,"intro"),source:lower(101,nextSHA)});t.after(()=>next.close());await next.open();
    assert.equal(statusText(next),"",name);
    await next.api.useSlot("v1");await next.api.commit();
    const sent=JSON.parse(next.requests.find(q=>q.init).init.body).edits;
    assert.deepEqual(sent.map(e=>[e.line,e.baseSha256,e.expected,e.value]),[[112,nextSHA,1,5]],name);
  }
});

test("an edit of another program can be saved after two saves and the reload",async t=>{
  const store=new Map(), r=fixture({store}), third="c".repeat(64);t.after(()=>r.close());
  const intro=addRoot(t,r,"intro",100);introSource(r);await r.open();await r.api.select(intro);await r.api.select(r.root);
  await edit(r,{v2:3,v1:2});await r.api.commit();
  r.respond=saved(third);await r.api.useSlot("v2");await r.api.commit();
  await r.api.select(intro);await edit(r,{v1:5});r.close();
  const next=fixture({store,program:named(r,"intro"),source:lower(101,third)});t.after(()=>next.close());await next.open();
  assert.equal(statusText(next),"");await next.api.commit();
  assert.deepEqual(JSON.parse(next.requests.find(q=>q.init).init.body).edits.map(e=>[e.baseSha256,e.value]),[[third,5]]);
});

test("a save that changes nothing leaves the other programs as they are",async t=>{
  const r=fixture();t.after(()=>r.close());
  const intro=addRoot(t,r,"intro",100);await r.open();await edit(r,{v1:2});await edit(r,{v1:1});
  r.respond=async body=>{await r.api.select(intro);return saved(sha)(body);};
  await r.api.commit();assert.equal(statusText(r),"");
  await edit(r,{v1:5});r.respond=saved(nextSHA);await r.api.commit();
  assert.equal(JSON.parse(r.requests.findLast(q=>q.init).init.body).edits[0].baseSha256,sha);
});

test("a program from another revision of the page stays on it when another one saves",async t=>{
  const store=new Map(), r=fixture({store}), old="c".repeat(64);t.after(()=>r.close());
  const root=r.document.createElement("section"), origins=JSON.parse(r.root.getAttribute("data-gosx-motion-origins"));
  lower(100,old)({program:origins.program,signals:origins.signals},[]);
  root.setAttribute("data-gosx-motion-program",JSON.stringify(named(r,"intro")));
  root.setAttribute("data-gosx-motion-origins",JSON.stringify({...origins,programId:"intro"}));
  r.document.body.append(root);r.m.mountPrograms(root);t.after(()=>r.m.disposePrograms(root));introSource(r);
  await r.open();await r.api.select(root);await r.api.select(r.root);await edit(r,{v1:2});await r.api.commit();
  await r.api.select(root);await edit(r,{v1:5});
  assert.deepEqual(kept(store).map(d=>[d.base["a.go"],d.slots.v1.edits[0].baseSha256]),[[old,old]]);
});

test("a second root of the saved program has to be reloaded and does not take the new revision",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const twin=addRoot(t,r,"studio",0);served(r);await r.open();await r.api.select(twin);await r.api.select(r.root);
  await edit(r,{v2:3,v1:2});await r.api.commit();
  await r.api.select(twin);await edit(r,{v3:7});
  assert.match(statusText(r),/Stale/);
  assert.equal(r.draft().slots.v3.edits[0].baseSha256,sha);
});

test("an edit in a stale draft does not count as fresh when the old source comes back",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();
  await r.change("Signal","keys");await r.change("Key",0);await r.change("Key value","[9,9,9]");
  // The editor changes the file, and the slot gets one more edit before the change is undone.
  const next=fixture({store,source:lower(1)});t.after(()=>next.close());await next.open();await edit(next,{v1:3});
  const back=fixture({store});t.after(()=>back.close());await back.open();
  assert.match(statusText(back),/Stale|revision changed/);
  await assert.rejects(back.api.commit(),/Stale/);
});

test("a refused save does not keep the other slots from following the next save of the file",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const other=fixture({store,program:named(r,"intro"),source:lower(100,sha)});t.after(()=>other.close());
  await other.open();await edit(other,{v2:4,v1:3});
  const keys=[],refuse=body=>{keys.push(body.idempotencyKey);return ok({ok:false,error:"not a literal",results:body.edits.map(e=>({file:e.file,ok:false}))},422);};
  other.respond=refuse;await assert.rejects(other.api.commit(),/not a literal/);await assert.rejects(other.api.commit(),/not a literal/);
  assert.notEqual(keys[0],keys[1]);
  await r.open();await edit(r,{v1:2});await r.api.commit();
  const next=fixture({store,program:named(r,"intro"),source:lower(101,nextSHA)});t.after(()=>next.close());await next.open();
  assert.equal(statusText(next),"");await next.api.useSlot("v2");await next.api.commit();
  assert.deepEqual(kept(store).map(d=>d.slots.v1.edits.length),[1]);
});

test("a draft with edits in another file only follows a save of the file with its program",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const other=fixture({store,program:named(r,"intro"),source:lower(100,sha)});t.after(()=>other.close());await other.open();await edit(other,{v1:3});
  const key=other.storageKey(), draft=JSON.parse(store.get(key));
  draft.slots.v1.edits=[{file:"page.gsx",baseSha256:"d".repeat(64),field:"style",value:"left:2px",expected:"left:1px",nodeId:"target"}];
  draft.base["page.gsx"]="d".repeat(64);store.set(key,JSON.stringify(draft));
  await r.open();await edit(r,{v1:2});await r.api.commit();
  const next=fixture({store,program:named(r,"intro"),source:lower(101,nextSHA)});t.after(()=>next.close());await next.open();
  assert.equal(statusText(next),"");assert.equal(kept(store).length,1);
});

test("a stale draft on a page that cannot read the source says that newer edits are a preview only",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v1:3});
  const next=fixture({store,older:true,source:lower(0,nextSHA)});t.after(()=>next.close());await next.open();await edit(next,{v1:5});
  assert.equal(statusText(next),"Stale source revision. Draft retained. Newer edits are a preview only.");
  await next.api.useSlot("v2");assert.equal(statusText(next),"Stale source revision. Draft retained.");
  assert.deepEqual(kept(store).map(d=>d.slots.v1.edits.map(e=>e.value)),[[3]]);
});

for (const [name,opts] of Object.entries({
  "the save failed":{respond:body=>ok({ok:false,results:body.edits.map(e=>({file:e.file,ok:false}))},409,{"X-GoSX-Studio-Revisions":JSON.stringify({"a.go":nextSHA})})},
  "the draft was made on another revision":{change:d=>{d.base["a.go"]="c".repeat(64);for(const slot of ["v1","v2"]) d.slots[slot].edits[0].baseSha256=d.base["a.go"];}},
  "one of its edits was":{change:d=>{d.slots.v2.edits[0].baseSha256="c".repeat(64);}},
  "its edits are in another file, and it was made on another revision":{change:d=>{
    d.base={"a.go":"c".repeat(64),"page.gsx":"d".repeat(64)};
    for(const slot of ["v1","v2"]) Object.assign(d.slots[slot].edits[0],{file:"page.gsx",baseSha256:"d".repeat(64)});}},
  "it moves a scene node":{change:d=>{delete d.slots.v2.edits[0].motion;d.slots.v2.edits[0].nodeId="mesh";}},
  "one of its own saves has no answer yet":{change:d=>{d.slots.v3.attempt={key:"k",edits:[]};}},
  "it does not know its place among the programs with its ID":{change:d=>{delete d.place;}},
})) test("a save does not touch the draft of another program · "+name,async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const other=fixture({store,program:named(r,"intro"),source:lower(100,sha)});t.after(()=>other.close());
  await other.open();await edit(other,{v1:3,v2:4});
  const key=other.storageKey(), draft=JSON.parse(store.get(key));
  opts.change?.(draft);store.set(key,JSON.stringify(draft));
  await r.open();await edit(r,{v1:2});
  if(opts.respond){r.respond=opts.respond;await assert.rejects(r.api.commit());} else await r.api.commit();
  assert.deepEqual(JSON.parse(store.get(key)),draft);
});

test("a draft follows a save of another program that now has a signal on its old line",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const other=fixture({store,program:named(r,"intro"),source:lower(5,sha)});t.after(()=>other.close());await other.open();await edit(other,{v1:3});
  const third="c".repeat(64), line=JSON.parse(store.get(other.storageKey())).slots.v1.edits[0].line;
  await r.open();await edit(r,{v2:3,v1:2});await r.api.commit();r.close();
  // The first save added lines above the signals of both programs.
  const next=fixture({store,source:lower(5)});t.after(()=>next.close());await next.open();await next.api.useSlot("v2");
  next.respond=body=>{assert.equal(body.edits[0].line,line);return saved(third)(body);};
  await next.api.commit();next.close();
  const last=fixture({store,program:named(r,"intro"),source:lower(10,third)});t.after(()=>last.close());await last.open();
  assert.equal(statusText(last),"");await last.api.commit();
  assert.deepEqual(JSON.parse(last.requests.find(q=>q.init).init.body).edits.map(e=>[e.baseSha256,e.value]),[[third,3]]);
});

test("a revision of a file that the save did not change is not taken over",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const other=fixture({store,program:named(r,"intro"),source:lower(100,sha)});t.after(()=>other.close());await other.open();await edit(other,{v1:3});
  r.respond=body=>ok({ok:true,results:body.edits.map(e=>({file:e.file,ok:true}))},200,{"X-GoSX-Studio-Revisions":JSON.stringify({"a.go":nextSHA,"b.go":nextSHA})});
  await r.open();await edit(r,{v1:2});await r.api.commit();
  assert.deepEqual(JSON.parse(store.get(other.storageKey())).base,{"a.go":nextSHA});
});

test("a save keeps its own draft in order while the storage is full",async t=>{
  const r=fixture();t.after(()=>r.close());r.window.localStorage.setItem=()=>{throw Error("full");};
  await r.open();await edit(r,{v2:4,v1:2});await r.api.commit();
  await r.api.commit();assert.equal(statusText(r),"No source edits to save.");
  await r.api.useSlot("v2");await r.api.commit();
  assert.deepEqual(r.requests.filter(q=>q.init).map(q=>JSON.parse(q.init.body).edits.map(e=>[e.baseSha256,e.expected,e.value])),[[[sha,1,2]],[[nextSHA,2,4]]]);
});

test("a draft without a program does not follow a save of the file",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  // An older version of the file had two programs with this ID.
  const [[key,text]]=store, d=JSON.parse(text), lost=JSON.parse(key.slice(key.indexOf("[")));
  const copyKey=key.slice(0,key.indexOf("["))+JSON.stringify([...lost,"1"]);
  store.set(copyKey,JSON.stringify({...d,place:[0,2]}));
  await r.api.commit();
  assert.equal(JSON.parse(store.get(copyKey)).base["a.go"],sha);
});

for (const [name,changed] of [["leaves the other slots ready to save",false],["leaves the other slots stale if the editor changed the file as well",true]])
  test("an answer that comes after a save of another program "+name,async t=>{
    const store=new Map(), r=fixture({store}), third="c".repeat(64);t.after(()=>r.close());
    const outro=fixture({store,program:named(r,"outro"),source:lower(200,sha)});t.after(()=>outro.close());await outro.open();await edit(outro,{v1:3});
    await r.open();await edit(r,{v2:4,v1:2});
    let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
    await assert.rejects(r.api.commit(),/response lost/);r.close();
    const program=named(r,"studio");program.signals.find(s=>s.id==="gain").to=2;
    const next=fixture({store,program,source:lower(1,changed ? "e".repeat(64) : nextSHA)});t.after(()=>next.close());const intro=addRoot(t,next,"intro",100);
    introSource(next);await next.open();await next.api.select(intro);await edit(next,{v1:5});
    next.respond=saved(third);await next.api.commit();assert.equal(next.requests.filter(q=>q.init).length,1);
    next.respond=()=>answer;await next.api.select(next.root);await next.api.useSlot("v1");await next.api.commit();next.close();
    const last=fixture({store,program,source:lower(2,third)});t.after(()=>last.close());await last.open();await last.api.useSlot("v2");
    // The draft of a third program follows both saves.
    const other=fixture({store:new Map(store),program:named(r,"outro"),source:lower(202,third)});t.after(()=>other.close());await other.open();
    if(changed){
      await assert.rejects(last.api.commit(),/Stale/);await assert.rejects(other.api.commit(),/Stale/);return;
    }
    assert.equal(statusText(other),"");await other.api.commit();
    assert.deepEqual(JSON.parse(other.requests.find(q=>q.init).init.body).edits.map(e=>[e.baseSha256,e.value]),[[third,3]]);
    assert.equal(statusText(last),"");await last.api.commit();
    const sent=JSON.parse(last.requests.find(q=>q.init).init.body).edits;
    assert.deepEqual(sent.map(e=>[e.line,e.baseSha256,e.expected,e.value]),[[13,third,2,4]]);
  });

test("an answer that was lost in the reload leaves the edits of another slot on their keys, further down in the file",async t=>{
  const store=new Map();let r=fixture({store,program:keysProgram([0,1].map(at=>({at,value:[at,at,at]})))});t.after(()=>r.close());
  sceneInput(r);await r.open();const frames=keySource(r,[0,1].map(at=>({at,value:[at,at,at]})));
  await r.change("Signal","keys");await r.api.useSlot("v2");await r.change("Key",1);await r.change(outgoing,"[0.2,0,0.5,1]");
  await r.api.useSlot("v1");await insertKey(r,500);
  let answer;const write=r.respond;r.respond=async body=>{answer=await write(body);throw Error("response lost");};
  await assert.rejects(r.api.commit(),/response lost/);r.close();assert.deepEqual(frames.map(f=>f.at),[0,.5,1]);
  r=fixture({store,program:keysProgram(copy(frames)),source:lower(3)});const second=keySource(r,frames);await r.open();
  const save=r.respond;r.respond=()=>answer;await r.api.commit();r.respond=save;
  assert.match(statusText(r),/^Saved 1 source edits/);
  await r.api.useSlot("v2");await r.api.commit();
  assert.deepEqual(second.map(f=>[f.at,f.ease]),[[0,undefined],[.5,undefined],[1,curve]]);
  const sent=JSON.parse(r.requests.findLast(q=>q.init).init.body).edits;
  assert.deepEqual(sent.map(e=>[e.field,e.line]),[["frames[2].ease",14]]);
});

for(const by of [1,0]) test("an edit made before the lost answer comes takes the place of the older one, "+(by ? "further down in the file" : "on the same line"),async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v2:3,v1:2});
  let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
  await assert.rejects(r.api.commit(),/response lost/);r.close();
  const program=named(r,"studio");program.signals.find(s=>s.id==="gain").to=2;
  const next=fixture({store,program,source:lower(by)});t.after(()=>next.close());await next.open();
  await edit(next,{v2:4});await next.api.useSlot("v1");
  const save=next.respond;next.respond=()=>answer;await next.api.commit();next.respond=save;
  await next.api.useSlot("v2");await next.api.commit();
  const sent=JSON.parse(next.requests.findLast(q=>q.init).init.body).edits;
  assert.deepEqual(sent.map(e=>[e.line,e.expected,e.value]),[[11+by,2,4]]);
  assert.deepEqual(kept(store),[]);
});

test("records that are no drafts of this project stay as they are",async t=>{
  const r=fixture();t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  const [[key,text]]=r.store, prefix=key.slice(0,key.indexOf("[")), identity=JSON.stringify(["studio","a.go",9,1]);
  const draft=change=>{const d={...JSON.parse(text),identity};change?.(d);return JSON.stringify(d);};
  const own=(...parts)=>prefix+JSON.stringify(["test",...parts]);
  const foreign=new Map([
    [prefix+JSON.stringify(["shop",identity]),draft()],
    [own(JSON.stringify(["studio","a.go",8,1])),draft()],
    [own(identity,"schema"),draft(d=>{d.schema=1;})],
    [own(identity,"program"),draft(d=>{d.programId="intro";})],
    [own(identity,"active"),draft(d=>{d.active="v9";})],
    [own(identity,"slots"),draft(d=>{d.slots.v3.edits=5;})],
    [own(identity,"edits"),draft(d=>{d.slots.v3.edits=[null];})],
    [own(identity,"text"),"no JSON"],[prefix+"no JSON",draft()],["other",draft()]]);
  const next=fixture({store:new Map([...foreign,[key,text]]),source:lower(1)});t.after(()=>next.close());await next.open();
  assert.deepEqual(listed(next),[]);
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),2);
  for(const [key,text] of foreign) assert.equal(next.store.get(key),text,key);
  assert.equal(next.store.size,foreign.size+1);
});

test("a program cannot edit the line of code of another program",async t=>{
  // for _, p = range []*motion.Program{first, second} { p.Tween("gain", …) }
  for(const source of [
    (o,sites)=>{o.program.line=105;sites.push({...sites.at(-1),line:105});},
    (o,sites)=>{o.program.file="b.go";sites.push({...sites.at(-1),file:"b.go"});}]) {
    const store=new Map(), r=fixture({store,source});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
    assert.match(statusText(r),/preview only/i);assert.deepEqual(kept(store),[]);
    await r.api.commit();assert.equal(statusText(r),"No source edits to save.");
  }
  const store=new Map(), r=fixture({store,source(_o,sites){sites.push({...sites.at(-1),line:105});}});t.after(()=>r.close());
  await r.open();await edit(r,{v2:3,v1:2});await r.api.commit();await edit(r,{v3:4});await r.api.commit();
  assert.deepEqual(r.requests.filter(q=>q.init).map(q=>JSON.parse(q.init.body).edits.map(e=>[e.line,e.value])),[[[11,2]],[[11,4]]]);
});

test("a program cannot edit a shared line after the retry of a save on an older page",async t=>{
  // Two signals of the second program: gain is its own, keys belongs to the first one.
  const pair=owner=>(o,sites)=>{
    sites.push({...sites.at(-1),line:105});o.program.line=105;
    sites.find(s=>s.signalId==="gain").owner=1;sites.find(s=>s.signalId==="keys").owner=owner;
  };
  for(const [name,owner,start] of [
    ["the draft knows its number",0,d=>d],
    ["keys belongs to no program",-1,d=>d],
    ["the file has another number of programs now",0,d=>({...d,place:[1,3]})],
    ["the same, and keys belongs to no program",-1,d=>({...d,place:[1,3]})],
    ["another program has the line now, and the draft has no number",0,({place,...d})=>d]]) {
    const store=new Map(), r=fixture({store,source:pair(owner)});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
    let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
    await assert.rejects(r.api.commit(),/response lost/);r.close();
    const [[key,text]]=store;store.set(key,JSON.stringify(start(JSON.parse(text))));
    // The page still shows the old build, so its first read is refused.
    const next=fixture({store,source:pair(owner)}), {fetch}=next.ctx;t.after(()=>next.close());
    if(/has the line/.test(name)) for(const s of next.sites) if(s.program) s.line+=100;
    next.ctx.fetch=(url,init)=>!init && new URL(url).searchParams.get("revision")===sha ? ok({},409) : fetch(url,init);
    await next.open();next.respond=()=>answer;await next.api.commit();assert.match(statusText(next),/^Saved 1/,name);
    await next.api.useSlot("v2");await next.change("Signal","keys");await next.change("Key",0);await next.change("Key value","[9,9,9]");
    assert.match(statusText(next),/preview only/i,name);assert.deepEqual(kept(store),[],name);
    await edit(next,{v2:4});
    assert.equal(kept(store).length,/another|same/.test(name) ? 0 : 1,name);
  }
});

test("a stored edit of a line that belongs to another program is stale",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  const [[key,text]]=store;store.set(key,JSON.stringify({...JSON.parse(text),place:[0,2]}));
  const next=fixture({store,source(_o,sites){sites.push({...sites.at(-1),line:105});sites.find(s=>s.signalId==="gain").owner=1;}});
  t.after(()=>next.close());await next.open();
  assert.match(statusText(next),/revision changed/);await assert.rejects(next.api.commit(),/Stale/);
  assert.equal(kept(store).length,1);
});

test("a program with the same ID in another file has its own drafts",async t=>{
  const store=new Map(), elsewhere=(o,sites)=>{for(const site of [o.program,...Object.values(o.signals),...sites]) site.file="b.go";};
  for(const [page,source,value] of [["/",undefined,2],["/b",elsewhere,3]]){
    const r=fixture({store,source,page});t.after(()=>r.close());await r.open();await edit(r,{v1:value});
  }
  for(const [page,source,value] of [["/",lower(1),2],["/b",elsewhere,3]]){
    const r=fixture({store,source,page});t.after(()=>r.close());await r.open();
    await r.change("Signal","gain");assert.equal(Number(r.control("End").value),value);assert.deepEqual(listed(r),[]);
  }
  assert.equal(store.size,2);
});

test("a program without a known place in the source opens as preview only",async t=>{
  const r=fixture({source(o){for(const name of Object.keys(o)) delete o[name];}});t.after(()=>r.close());await r.open();
  assert.equal(statusText(r),"");assert.equal(r.store.size,0);
  // The answer has another line for the program than the page. An older edit is kept, but it cannot be saved.
  const store=new Map(), first=fixture({store});t.after(()=>first.close());await first.open();await edit(first,{v1:2});
  const next=fixture({store,source(_o,sites){sites.find(s=>s.program).line++;}});t.after(()=>next.close());await next.open();
  assert.match(statusText(next),/revision changed/);
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),2);await assert.rejects(next.api.commit(),/Stale/);
  assert.deepEqual(kept(store).map(d=>d.slots.v1.edits.length),[1]);
});

test("the newer of two drafts for one place stays with the program",async t=>{
  const store=new Map(), pair=(mine,by,hash) => (o,sites) => {
    sites.push(...again(sites,100));lower(by,hash)(o,sites);
    if(mine) lower(100,hash)({program:o.program,signals:o.signals},[]);
    o.signals.gain.fields={to:1};
  };
  const open=async(mine,by,opts={})=>{const r=fixture({store,source:pair(mine,by,by ? nextSHA : sha),...opts});t.after(()=>r.close());await r.open();return r;};
  // An older tab stays open and writes its draft again.
  const tab=await open(1,0);await edit(tab,{v1:4});
  await edit(await open(1,3),{v1:3});
  await edit(tab,{v1:2});assert.equal(store.size,2);
  // Their order in the storage does not matter.
  const turn=()=>{for(const entry of [...store].reverse()) {store.delete(entry[0]);store.set(...entry);}};turn();
  // A page with the other program only is opened first, so it lists both.
  assert.deepEqual(listed(await open(0,3)).map(l=>l[1]).sort(),["v1 · gain · to · 2","v1 · gain · to · 3"]);
  for(const by of [3,6]){
    if(by>3) turn();
    const r=await open(1,by);await r.change("Signal","gain");assert.equal(Number(r.control("End").value),3);
    assert.deepEqual(listed(r).map(l=>l[1]),["v1 · gain · to · 2"]);
  }
});

test("a draft from an older version of the panel is listed if two programs have its ID",async t=>{
  // The older panel kept the old line after its own save, so the draft can name the line of the first program now.
  const store=new Map(), pair=mine=>(o,sites)=>{
    sites.push(...again(sites,100));if(mine) lower(100,sha)({program:o.program,signals:o.signals},[]);
  };
  const open=async mine=>{const r=fixture({store,source:pair(mine)});t.after(()=>r.close());await r.open();return r;};
  await edit(await open(0),{v1:2});
  const [[key,text]]=store, {place,page,...old}=JSON.parse(text);store.set(key,JSON.stringify(old));
  for(const mine of [0,1]) {
    const r=await open(mine);assert.deepEqual(listed(r),[["1 unsaved edit without a program: studio, a.go:5","v1 · gain · to · 2"]]);
    await r.change("Signal","gain");assert.equal(Number(r.control("End").value),1);await r.api.commit();assert.deepEqual(written(r),[]);
  }
});

test("a draft from an older version of the panel stays with the only program on its line",async t=>{
  const store=new Map(), first=fixture({store});t.after(()=>first.close());await first.open();await edit(first,{v1:2});first.close();
  const [[key,text]]=store, {place,...old}=JSON.parse(text);store.set(key,JSON.stringify(old));
  // The editor changed another part of the file.
  const next=fixture({store,source:lower(0)});t.after(()=>next.close());await next.open();
  assert.match(statusText(next),/revision changed/);assert.deepEqual(listed(next),[]);
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),2);
});

test("a new draft knows its place when the number of programs with its ID has changed",async t=>{
  const store=new Map(), twice=(o,sites)=>{sites.push(...again(sites,100));};
  const two=fixture({store,source:twice});t.after(()=>two.close());await two.open();two.close();
  const r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v2:3,v1:2});await r.api.commit();r.close();
  const next=fixture({store,source:lower(1)});t.after(()=>next.close());await next.open();
  assert.deepEqual(listed(next),[]);await next.api.useSlot("v2");await next.change("Signal","gain");
  assert.equal(Number(next.control("End").value),3);
});

test("a program that is closed before its source arrives does not write over a draft that just moved",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v2:3});r.close();
  const next=fixture({store,source:lower(1)});t.after(()=>next.close());
  const twin=addRoot(t,next,"studio",0), {fetch}=next.ctx, waiting=[];
  next.ctx.fetch=url=>new Promise(done=>waiting.push(()=>done(fetch(url))));
  const first=next.api.select(next.root);await frame();const second=next.api.select(twin);await frame();await frame();
  assert.equal(waiting.length,2);waiting[0]();await frame();await frame();
  next.api.dispose();assert.equal(kept(store).length,1);waiting[1]();await Promise.allSettled([first,second]);next.close();
  const last=fixture({store,source:lower(1)});t.after(()=>last.close());await last.open();
  await last.api.useSlot("v2");await last.change("Signal","gain");assert.equal(Number(last.control("End").value),3);
});

test("a draft that another tab changed is read again when its program is opened",async t=>{
  const store=new Map(), source=(o,sites)=>{sites.push(...again(sites,100));}, r=fixture({store,source});t.after(()=>r.close());
  const below=fixture({store,source(o,sites){source(o,sites);lower(100,sha)({program:o.program,signals:o.signals},[]);}});t.after(()=>below.close());
  await below.open();await edit(below,{v1:2});
  const root=r.document.createElement("section");
  for(const name of ["program","origins"]) root.setAttribute("data-gosx-motion-"+name,below.root.getAttribute("data-gosx-motion-"+name));
  r.document.body.append(root);r.m.mountPrograms(root);t.after(()=>r.m.disposePrograms(root));
  await r.open();await edit(below,{v1:5});
  await r.api.select(root);await r.change("Signal","gain");assert.equal(Number(r.control("End").value),5);
});

test("a draft belongs to the page on which its program was opened",async t=>{
  const r=fixture();t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  // The address changes before the panel hears of the new page.
  r.run('location.pathname="/about"');r.document.dispatchEvent({type:"gosx:navigate"});
  assert.equal(r.draft().page,"/");
});

// motion.NewProgram("studio") is on line 5 and motion.NewProgram(id) on line 105. A loop runs
// the signal lines for both, but the source shows only the first one.
function computedTwin(t,r,inline) {
  const root=r.document.createElement("section"), origins=JSON.parse(r.root.getAttribute("data-gosx-motion-origins"));
  origins.program.line=105;
  if(inline) for(const s of r.sites.filter(s=>s.signalId)) origins.signals[s.signalId].fields=copy(s.fields);
  root.setAttribute("data-gosx-motion-program",r.root.getAttribute("data-gosx-motion-program"));
  root.setAttribute("data-gosx-motion-origins",JSON.stringify(origins));
  r.document.body.append(root);r.m.mountPrograms(root);t.after(()=>r.m.disposePrograms(root));
  return root;
}
const written = r => r.requests.filter(q=>q.init).map(q=>JSON.parse(q.init.body).edits.map(e=>e.value));

test("a program without a known place never writes to the lines of another one",async t=>{
  for(const inline of [false,true]) for(const computedFirst of [false,true]) {
    const name=(inline ? "with" : "without")+" fields on the page, "+(computedFirst ? "it" : "the other one")+" saves first";
    const store=new Map(), r=fixture({store});t.after(()=>r.close());
    const twin=computedTwin(t,r,inline);served(r);await r.open();await r.api.select(twin);
    const save=async(root,value)=>{await r.api.select(root);await edit(r,{v1:value});await r.api.commit();};
    if(computedFirst) await save(twin,9);
    await save(r.root,2);
    await r.api.select(twin);
    await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[7,7,7]");
    assert.match(statusText(r),/^Preview only/,name);await r.api.commit().catch(()=>{});
    assert.deepEqual(written(r),[[2]],name);r.close();
    // The save put a copy of the last key before it, so the edit would now name the wrong one.
    const next=fixture({store,source(o,sites){
      lower(0,nextSHA)(o,sites);o.program.line=105;
      if(inline) for(const s of sites.filter(s=>s.signalId)) o.signals[s.signalId].fields=copy(s.fields);
    }});t.after(()=>next.close());
    await next.open();await next.api.commit().catch(()=>{});assert.deepEqual(written(next),[],name);
  }
});

test("an edit from before its program lost its place is kept and not written",async t=>{
  // The ID was a literal when the edit was made, and motion.NewProgram(id) has the same line now.
  const store=new Map(), pair=by=>(o,sites)=>{sites.push(...again(sites,100));lower(100,by)({program:o.program,signals:o.signals},[]);for(const s of sites) s.sha256=by;};
  const first=fixture({store,source:pair(sha)});t.after(()=>first.close());await first.open();await edit(first,{v1:2});
  assert.deepEqual(kept(store).map(d=>d.place),[[1,2]]);first.close();
  for(const now of [sha,nextSHA]) {
    const next=fixture({store,source(o,sites){pair(now)(o,sites);sites.splice(sites.findIndex(s=>s.program && s.line===105),1);}});t.after(()=>next.close());
    await next.open();assert.match(statusText(next),/revision changed/);
    await assert.rejects(next.api.commit(),/Stale/);assert.deepEqual(written(next),[]);
    assert.equal(kept(store).length,1);next.close();
  }
});

test("a scene node saved from a program without a place leaves the other drafts fresh",async t=>{
  // The page gets no line for motion.NewProgram(id) or &motion.Program{}, but its nodes can be saved.
  const store=new Map(), full=fixture(), r=fixture({store,source(o){
    o.program={editable:false};for(const id of Object.keys(o.signals)) o.signals[id]={editable:false};
  }});t.after(()=>{r.close();full.close();});
  const intro=addRoot(t,{...r,root:full.root},"intro",100);introSource(r);sceneInput(r);
  await r.open();await r.api.select(intro);await edit(r,{v1:5});
  await r.api.select(r.root);await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);await r.api.commit();
  assert.equal(written(r)[0].length,1);r.close();
  const next=fixture({store,program:named(full,"intro"),source:lower(100,nextSHA)});t.after(()=>next.close());await next.open();
  assert.equal(statusText(next),"");await next.api.commit();assert.deepEqual(written(next),[[5]]);
});

test("a draft without a place that was opened on another revision does not change its program",async t=>{
  // Drafts of older panels have no place. The second program had line 105, where the first one is for a while.
  const pair=(by,hash)=>(o,sites)=>{sites.push(...again(sites,100));lower(by,hash)(o,sites);};
  const second=(o,sites)=>{pair(0,sha)(o,sites);lower(100,sha)({program:o.program,signals:o.signals},[]);};
  const store=new Map(), first=fixture({store,source:second});t.after(()=>first.close());
  await first.open();await edit(first,{v1:2});first.close();
  for(const [key,text] of store) {const d=JSON.parse(text);delete d.place;store.set(key,JSON.stringify(d));}
  const moved=fixture({store,source:pair(100,nextSHA)});t.after(()=>moved.close());await moved.open();moved.close();
  const back=fixture({store,source:pair(0,sha)});t.after(()=>back.close());await back.open();
  await back.api.commit().catch(()=>{});assert.deepEqual(written(back),[]);
  assert.equal(kept(store).length,1);
});

// if wide { p.Tween("gain", …) } else { p.Tween("gain", …) }: lines 11 and 31 belong to one program,
// and the page runs one of them.
const branch=(wide,by=0,hash=sha,id="gain")=>(o,sites)=>{
  const i=sites.findIndex(s=>s.signalId===id);sites.splice(i+1,0,{...sites[i],line:31});
  if(wide) o.signals[id].line=31;
  lower(by,hash)(o,sites);
};
const lines=store=>kept(store).flatMap(d=>Object.values(d.slots).flatMap(s=>s.edits.map(e=>[e.line,e.value])));

test("an edit stays with its branch when the page runs the other one",async t=>{
  // A .gsx file can have both branches on one line.
  const oneLine=wide=>(o,sites)=>{branch(wide)(o,sites);for(const s of [o.signals.gain,...sites]) if(s.line===31) {s.line=11;s.column=40;}};
  for(const source of [branch,oneLine]) {
    const store=new Map(), open=async wide=>{const r=fixture({store,source:source(wide)});t.after(()=>r.close());await r.open();return r;};
    const narrow=await open(false);await edit(narrow,{v1:2});narrow.close();
    const wide=await open(true);
    assert.match(statusText(wide),/revision changed/);await assert.rejects(wide.api.commit(),/Stale/);
    assert.deepEqual(written(wide),[]);wide.close();
    assert.deepEqual(lines(store),[[11,2]]);
    const again=await open(false);assert.equal(statusText(again),"");await again.api.commit();
    assert.deepEqual(JSON.parse(again.requests.find(q=>q.init).init.body).edits.map(e=>[e.line,e.column,e.value,e.place]),[[11,3,2,undefined]]);
  }
});

test("edits of two branches stay apart when a save moves one to the old line of the other",async t=>{
  for(const both of [false,true]) {
    const store=new Map(), open=async(...args)=>{const r=fixture({store,source:branch(...args)});t.after(()=>r.close());await r.open();return r;};
    if(both) {const narrow=await open(false);await edit(narrow,{v1:3});narrow.close();}
    // Another program on the page of the wide branch saves 20 new lines above both branches.
    const r=await open(true), intro=addRoot(t,r,"intro",100);introSource(r);await edit(r,{v1:2});
    await r.api.select(intro);await edit(r,{v1:5});await r.api.commit();r.close();
    const narrow=await open(false,20,nextSHA);
    assert.match(statusText(narrow),/revision changed/);narrow.close();
    assert.deepEqual(lines(store),both ? [[31,3],[31,2]] : [[31,2]]);
    const wide=await open(true,20,nextSHA);
    if(both) {assert.match(statusText(wide),/revision changed/);assert.deepEqual(lines(store),[[31,3],[51,2]]);continue;}
    assert.equal(statusText(wide),"");await wide.api.commit();
    assert.deepEqual(JSON.parse(wide.requests.find(q=>q.init).init.body).edits.map(e=>[e.line,e.value]),[[51,2]]);
  }
});

test("a recipe without a line on this page does not take the lines of its edits",async t=>{
  const store=new Map(), first=fixture({store,stagger:true});t.after(()=>first.close());await first.open();
  await first.change("Signal","keys");await first.change("Delay (s)",.5);first.close();
  const [[key,text]]=store, d=JSON.parse(text), [e]=d.slots.v1.edits;
  d.slots.v1.edits.push({...e,line:21,value:.75,motion:{...e.motion,signalId:"gain"}});store.set(key,JSON.stringify(d));
  // The delay is no literal now, so the page gets the tracks of the recipe without a line.
  const next=fixture({store,stagger:true,source(o,sites){
    o.stagger=["keys","gain"].map(signalId=>({editable:false,trackIds:[5,3,1],signalId}));lower(0)(o,sites);
  }});t.after(()=>next.close());await next.open();
  assert.match(statusText(next),/revision changed/);
  assert.deepEqual(lines(store),[[20,.5],[21,.75]]);
});

test("a save or a first look at a program does not undo what another tab did",async t=>{
  // Two programs with different IDs: this tab saves the first one.
  const store=new Map(), r=fixture({store});t.after(()=>r.close());
  const intro=addRoot(t,r,"intro",100);introSource(r);await r.open();await r.api.select(intro);await r.api.select(r.root);
  const tab=fixture({store,program:named(r,"intro"),source:lower(100,sha)});await tab.open();await edit(tab,{v1:7});tab.close();
  await edit(r,{v1:2});await r.api.commit();r.close();
  const next=fixture({store,program:named(r,"intro"),source:lower(101,nextSHA)});t.after(()=>next.close());await next.open();
  assert.equal(statusText(next),"");await next.change("Signal","gain");assert.equal(Number(next.control("End").value),7);
  // Two programs with one ID: this tab looked at the second one and opens the first one later.
  const pair=mine=>(o,sites)=>{sites.push(...again(sites,100));if(mine) lower(100,sha)({program:o.program,signals:o.signals},[]);};
  const both=new Map(), one=fixture({store:both,source:pair(0)});t.after(()=>one.close());
  const second=addRoot(t,one,"studio",100);one.window.__gosx_inspector.open();await one.api.select(second);await one.api.dispose();
  const other=fixture({store:both,source:pair(1)});await other.open();await edit(other,{v1:7});other.close();
  await one.api.select(one.root);assert.deepEqual(kept(both).map(d=>d.slots.v1.edits[0].value),[7]);
});

test("a changed list of keys takes no key of another version of the source",async t=>{
  const base=[0,.4,1].map(at=>({at,value:[at,at,at]}));
  for(const list of [true,false]) {
  const store=new Map(), r=fixture({store,program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
  if(list) await insertKey(r,500);else {await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value","[5,5,5]");}
  r.close();const before=lines(store).map(l=>l[1]);
  // The editor adds a key, so key 2 on the screen is not key 2 of the list.
  const changed=[base[0],{at:.25,value:[.25,.25,.25]},base[1],base[2]];
  const next=fixture({store,program:keysProgram(changed),source:lower(0)});t.after(()=>next.close());sceneInput(next);await next.open();
  await next.change("Signal","keys");await next.change("Key",1);await next.change("Key value","[9,9,9]");
  assert.match(statusText(next),/another version of the source/);assert.deepEqual(lines(store).map(l=>l[1]),before);
  await insertKey(next,700);assert.match(statusText(next),/another version of the source/);assert.deepEqual(lines(store).map(l=>l[1]),before);
  await next.button("Discard slot");await next.change("Key",1);await next.change("Key value","[9,9,9]");
  assert.deepEqual(kept(store).map(d=>d.slots.v1.edits.map(e=>[e.field,e.baseSha256])),[[["frames[1].value",nextSHA]]]);
  }
});

test("the second try of a save leaves the edits alone that were made after it",async t=>{
  const base=[0,1].map(at=>({at,value:[2,1,0]}));
  for(const undone of [false,true]) {
    const store=new Map(), r=fixture({store,program:keysProgram(base)});t.after(()=>r.close());sceneInput(r);await r.open();
    await insertKey(r,500);let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
    await assert.rejects(r.api.commit(),/response lost/);r.close();
    // The source has the new key, or one more from the editor. The person changes that one in another slot.
    const [saved]=kept(store)[0].slots.v1.edits, now=copy(base);now.splice(saved.index,0,...copy(saved.value));
    if(undone) now.splice(1,0,{at:.25,value:[2,1,0]});
    const hash=undone ? "c".repeat(64) : nextSHA;
    const next=fixture({store,program:keysProgram(now),source:lower(0,hash)});t.after(()=>next.close());await next.open();
    await next.change("Signal","keys");await next.change("Key",1);await next.change("Key value","[9,9,9]");
    assert.match(statusText(next),/another version of the source\. Try the last save again first/);
    await next.api.useSlot("v2");await next.change("Key",1);await next.change(outgoing,"[0.2,0,0.5,1]");
    next.respond=()=>answer;await next.api.useSlot("v1");await next.api.commit();
    assert.deepEqual(kept(store).map(d=>d.slots.v2.edits.map(e=>[e.field,e.baseSha256])),[[["frames[1].ease",hash]]]);
    if(undone) continue;
    next.respond=write;await next.api.useSlot("v2");await next.api.commit();
    assert.deepEqual(JSON.parse(next.requests.findLast(q=>q.init).init.body).edits.map(e=>[e.field,e.baseSha256]),[["frames[1].ease",nextSHA]]);
  }
});

test("a slow read of a program that is not open any more does not move drafts",async t=>{
  const pair=(by,hash)=>(o,sites)=>{sites.push(...again(sites,1));lower(by,hash)(o,sites);};
  const store=new Map(), first=fixture({store,source:pair(0,sha)});t.after(()=>first.close());await first.open();await edit(first,{v1:7});first.close();
  // One more line above both. The second program is opened and left while its source is on the way.
  const r=fixture({store,source:pair(1,nextSHA)}), other=addRoot(t,r,"studio",1), {fetch}=r.ctx;t.after(()=>r.close());
  let arrive;r.ctx.fetch=()=>new Promise(done=>{arrive=()=>done(fetch("http://dev.test/gosx/dev/studio/origins?file=a.go&program=studio"));});
  r.window.__gosx_inspector.open();const slow=r.api.select(other);await waitFor(()=>arrive);
  r.ctx.fetch=async()=>ok({},409);await r.api.select(r.root);arrive();await slow;await frame();r.close();
  const next=fixture({store,source:pair(1,nextSHA)});t.after(()=>next.close());await next.open();
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),7);
});

test("the panel says so when a moved draft does not fit into the storage",async t=>{
  const store=new Map(), pair=mine=>(o,sites)=>{sites.push(...again(sites,100));if(mine) lower(100,sha)({program:o.program,signals:o.signals},[]);};
  for(const mine of [0,1]) {const r=fixture({store,source:pair(mine)});t.after(()=>r.close());await r.open();await edit(r,{v1:10+mine});r.close();}
  // A third program with the ID, so both drafts are listed under longer names.
  const size=()=>[...store].reduce((n,[k,v])=>n+k.length+v.length,0), full=size();
  const next=fixture({store,source(o,sites){pair(0)(o,sites);sites.push({...sites.at(-1),line:205});lower(0)(o,sites);}});t.after(()=>next.close());
  next.window.localStorage.setItem=(k,v)=>{
    if(size()-(store.has(k) ? k.length+store.get(k).length : 0)+k.length+v.length>full) throw new DOMException("Full","QuotaExceededError");
    store.set(k,v);
  };
  await next.open();
  assert.match(statusText(next),/held in memory/);
  assert.deepEqual(listed(next).map(l=>l[1]).sort(),["v1 · gain · to · 10","v1 · gain · to · 11"]);
});

test("the edit of a program that the page does not run is listed next to one with the same ID",async t=>{
  const store=new Map(), pair=mine=>(o,sites)=>{sites.push(...again(sites,100));if(mine) lower(100,sha)({program:o.program,signals:o.signals},[]);};
  const first=fixture({store,source:pair(1)});t.after(()=>first.close());await first.open();await edit(first,{v1:7});first.close();
  const next=fixture({store,source:pair(0)});t.after(()=>next.close());await next.open();
  assert.deepEqual(listed(next),[["1 unsaved edit without a program: studio, a.go:105","v1 · gain · to · 7"]]);
  // It is not listed while its program is on the page, also before that program is opened.
  const both=fixture({store,source:pair(0)});t.after(()=>both.close());addRoot(t,both,"studio",100);await both.open();
  assert.deepEqual(listed(both),[]);
});

test("an older tab that looks at a program does not take the draft that has its line now",async t=>{
  const pair=(mine,by,hash)=>(o,sites)=>{sites.push(...again(sites,100));lower(by,hash)(o,sites);if(mine) lower(100,hash)({program:o.program,signals:o.signals},[]);};
  const store=new Map(), tab=fixture({store,source:pair(0,0,sha)});t.after(()=>tab.close());
  const second=addRoot(t,tab,"studio",100);await tab.open();await tab.api.dispose();
  // 100 new lines above: the first program is where the second one was.
  const first=fixture({store,source:pair(0,100,nextSHA)});await first.open();await edit(first,{v1:7});first.close();
  tab.ctx.fetch=async()=>ok({},409);await tab.api.select(second);tab.close();
  for(const mine of [0,1]) {
    const next=fixture({store,source:pair(mine,100,nextSHA)});t.after(()=>next.close());await next.open();
    await next.change("Signal","gain");assert.equal(Number(next.control("End").value),mine ? 1 : 7);next.close();
  }
});

test("a key edit stays with its branch when the person changes the keys of the other one",async t=>{
  for(const list of [false,true]) for(const insert of [false,true]) {
    const store=new Map(), open=async wide=>{const r=fixture({store,source:branch(wide,0,sha,"keys")});t.after(()=>r.close());sceneInput(r);await r.open();return r;};
    const value=async (r,v)=>{await r.change("Signal","keys");await r.change("Key",1);await r.change("Key value",v);};
    const wide=await open(true);if(list) await insertKey(wide,500);else await value(wide,"[5,5,5]");wide.close();
    const before=lines(store), narrow=await open(false);
    if(insert) await insertKey(narrow,700);else await value(narrow,"[9,9,9]");
    assert.match(statusText(narrow),/another version of the source\. Discard/);assert.deepEqual(lines(store),before);
  }
});

test("the edit of one branch stays out of the other one after the second try of a save",async t=>{
  const store=new Map(), both=(wide,by,hash)=>branch(wide,by,hash), open=async(...args)=>{const r=fixture({store,source:both(...args)});t.after(()=>r.close());sceneInput(r);await r.open();return r;};
  const wide=await open(true,0,sha);await wide.api.useSlot("v2");await wide.change("Signal","gain");await wide.change("End",7);
  await wide.api.useSlot("v1");await insertKey(wide,500);
  let answer;const write=wide.respond;wide.respond=body=>{answer=write(body);throw Error("response lost");};
  await assert.rejects(wide.api.commit(),/response lost/);wide.close();
  // The save put 20 lines above both branches, so the other branch has the old line of the edit.
  const narrow=await open(false,20,nextSHA);const again=narrow.respond;narrow.respond=()=>answer;await narrow.api.commit();narrow.respond=again;
  await narrow.api.useSlot("v2");await assert.rejects(narrow.api.commit(),/Stale/);
  assert.equal(written(narrow).length,1);assert.deepEqual(lines(store).map(l=>l[1]),[7]);
});

test("the second try of a save of one branch does not show its key in the other one",async t=>{
  const store=new Map(), open=async wide=>{const r=fixture({store,source:branch(wide,0,sha,"keys")});t.after(()=>r.close());sceneInput(r);await r.open();return r;};
  const wide=await open(true);await insertKey(wide,500);
  wide.respond=()=>{throw Error("network down");};await assert.rejects(wide.api.commit(),/network down/);wide.close();
  const narrow=await open(false);await narrow.change("Signal","keys");
  await narrow.api.commit();assert.deepEqual(kept(store),[]);
  assert.deepEqual(narrow.control("Key").children.map(o=>o.textContent),["1 · 0","2 · 1"]);
});

test("the second try of a save does not make a page of a third version look current",async t=>{
  const base=[0,1].map(at=>({at,value:[at,at,at]})), third="c".repeat(64);
  const store=new Map(), r=fixture({store,program:keysProgram(base)});t.after(()=>r.close());await r.open();
  await r.change("Signal","keys");await r.change("Key",0);await r.change("Key value","[5,5,5]");
  let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
  await assert.rejects(r.api.commit(),/response lost/);r.close();
  // The editor adds a key. This page shows it, and then the editor takes it away again.
  const next=fixture({store,program:keysProgram([base[0],{at:.25,value:[1,1,1]},base[1]]),source:lower(0,third)});t.after(()=>next.close());
  const {fetch}=next.ctx;let now=third;
  next.ctx.fetch=(url,init)=>init || new URL(url).searchParams.get("revision")===now ? fetch(url,init) : ok({},409);
  await next.open();now=nextSHA;const again=next.respond;next.respond=()=>answer;await next.api.commit();next.respond=again;
  assert.match(statusText(next),/^Saved 1 source edits.*Reload before saving/);
  await next.api.dispose();await next.api.select(next.root);
  await next.change("Signal","keys");await next.change("Key",1);await next.change("Key value","[9,9,9]");
  await next.api.commit().catch(()=>{});assert.equal(written(next).length,1);
});

test("the second try of a save does not change what a later edit expects",async t=>{
  // The source has 6 since the lost save, and the page knows that.
  const store=new Map(), third="c".repeat(64), values=[[0,0,0],[6,6,6]], frames=values.map((value,at)=>({at,value}));
  for(const [signal,labels,lost,shown] of [["gain",["End"],2,6],["keys",["Key value"],"[5,5,5]",[6,6,6]]]) for(const list of signal==="keys" ? [false,true] : [false]) {
    store.clear();const change=async(r,v)=>{await r.change("Signal",signal);if(signal==="keys") await r.change("Key",1);await r.change(labels[0],v);};
    const r=fixture({store});t.after(()=>r.close());await r.open();await change(r,lost);
    let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
    await assert.rejects(r.api.commit(),/response lost/);const program=named(r,"studio");r.close();
    program.signals.find(s=>s.id==="gain").to=6;program.signals.find(s=>s.id==="keys").frames=copy(frames);
    const next=fixture({store,program,source:lower(0,third)});t.after(()=>next.close());sceneInput(next);await next.open();
    await next.api.useSlot("v2");if(list) await insertKey(next,500);else await change(next,signal==="gain" ? 8 : "[8,8,8]");
    next.respond=()=>answer;await next.api.useSlot("v1");await next.api.commit();
    assert.deepEqual(kept(store).map(d=>d.slots.v2.edits.map(e=>e.expected)),[[list ? frames : shown]],signal+" "+list);
  }
});

test("a draft is stale after another program saves the same field of their recipe",async t=>{
  for(const {label,delay,stale} of [{label:"Delay (s)",delay:.5,stale:true},{label:"Origin index",delay:.5},{label:"End",delay:.25},
    // The second program has a recipe of its own, so its delay is still the old one.
    {label:"Delay (s)",delay:.25}]) {
    const store=new Map(), r=fixture({store,stagger:true});t.after(()=>r.close());
    const change=async(r,label,value)=>{await r.change("Signal",label==="End" ? "gain" : "keys");await r.change(label,value);};
    const other=fixture({store,stagger:true,program:named(r,"intro"),source:lower(0,sha)});await other.open();await change(other,label,.75);other.close();
    await r.open();await change(r,label==="End" ? label : "Delay (s)",.5);await r.api.commit();r.close();
    const next=fixture({store,stagger:true,program:named(r,"intro"),source(o,sites){
      lower(0)(o,sites);o.stagger[0].sha256=nextSHA;sites.find(s=>s.recipe).fields["stagger.delay"]=delay;
    }});
    t.after(()=>next.close());await next.open();
    if(stale) {assert.match(statusText(next),/revision changed/);await assert.rejects(next.api.commit(),/Stale/);}
    else {assert.equal(statusText(next),"",label);await next.api.commit();assert.deepEqual(written(next),[[.75]]);}
  }
});

test("a save in a file without lines of the other programs does not block them",async t=>{
  const r=fixture();t.after(()=>r.close());const intro=addRoot(t,r,"intro",100);introSource(r);sceneInput(r);r.obj.sourceFile="scene.gsx";
  const revisions=["b","c"].map(c=>c.repeat(64));
  const move=async root=>{
    await r.api.select(root);await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
    now=revisions[0];r.respond=saved(revisions.shift(),"scene.gsx");await r.api.commit();
  };
  const {fetch}=r.ctx;let now=sha;
  r.ctx.fetch=(url,init)=>{
    const q=new URL(url,"http://dev.test/").searchParams;
    if(q.get("field")==="pose") return ok({value:{Position:[0,0,0],Rotation:[0,0,0],Scale:[1,1,1]},revision:now});
    return !init && q.get("file")==="scene.gsx" && q.has("revision") && q.get("revision")!==now ? ok({},409) : fetch(url,init);
  };
  await r.open();
  // The scene belongs to both programs. This fixture gives it to one after the other.
  await move(r.root);await r.api.dispose();intro.append(r.mount);await move(intro);await r.api.dispose();r.root.append(r.mount);
  await r.api.select(r.root);assert.doesNotMatch(statusText(r),/Reload/);
  await edit(r,{v1:7});r.respond=saved(nextSHA);await r.api.commit();assert.deepEqual(written(r).at(-1),[7]);
});

const sizeOf=store=>[...store].reduce((n,[k,v])=>n+k.length+v.length,0);
function limit(r,store,full) {
  r.window.localStorage.setItem=(k,v)=>{
    if(sizeOf(store)-(store.has(k) ? k.length+store.get(k).length : 0)+k.length+v.length>full) throw new DOMException("Full","QuotaExceededError");
    store.set(k,v);
  };
}
test("a draft whose moved record does not fit into the storage is still there after a reload",async t=>{
  for(const last of [null,"save","discard"]) {
    const store=new Map(), first=fixture({store});t.after(()=>first.close());await first.open();await edit(first,{v2:8,v1:7});first.close();
    const full=sizeOf(store), open=async(...args)=>{
      const r=fixture({store,source:lower(...args)});t.after(()=>r.close());
      limit(r,store,full);await r.open();await r.change("Signal","gain");return r;
    };
    const values=()=>kept(store).flatMap(d=>Object.values(d.slots).flatMap(s=>s.edits.map(e=>e.value)));
    for(const args of [[1000],[1000],[0,sha]]) {
      const r=await open(...args);assert.equal(Number(r.control("End").value),7);r.close();assert.deepEqual(values(),[7,8]);
    }
    // What is saved or discarded does not come back.
    if(!last) continue;
    const r=await open(1000,sha);
    if(last==="save") await r.api.commit();else await r.button("Discard slot");
    r.close();assert.deepEqual(values(),[8]);
    const next=await open(1000,last==="save" ? nextSHA : sha);assert.equal(Number(next.control("End").value),1);
    await next.api.useSlot("v2");assert.equal(Number(next.control("End").value),8);assert.equal(statusText(next).includes("revision"),false);
  }
});

test("a listed draft can be discarded while the browser blocks the storage",async t=>{
  const r=fixture();t.after(()=>r.close());const intro=addRoot(t,r,"intro",100);introSource(r);
  Object.defineProperty(r.window,"localStorage",{get(){throw new DOMException("The operation is insecure.","SecurityError");}});
  await r.open();await r.api.select(intro);await edit(r,{v1:7});await r.api.select(r.root);
  r.m.disposePrograms(intro);intro.remove();r.notify(r.document.body,{type:"childList",target:r.document.body,addedNodes:[],removedNodes:[intro]});await frame();
  assert.equal(listed(r).length,1);await r.button("Discard these edits");assert.deepEqual(listed(r),[]);
});

test("a draft moves with its program when the source can be read at the second try",async t=>{
  const store=new Map(), first=fixture({store});t.after(()=>first.close());await first.open();await edit(first,{v1:7});first.close();
  const next=fixture({store,source:lower(1)});t.after(()=>next.close());const {fetch}=next.ctx;
  next.ctx.fetch=async()=>{throw Error("network down");};await next.open();await next.api.dispose();
  next.ctx.fetch=fetch;await next.api.select(next.root);
  await next.change("Signal","gain");assert.equal(Number(next.control("End").value),7);assert.deepEqual(lines(store),[[12,7]]);
});

test("an older tab does not move a draft again",async t=>{
  const store=new Map(), tab=fixture({store});t.after(()=>tab.close());const intro=addRoot(t,tab,"intro",100);introSource(tab);
  await tab.open();await edit(tab,{v1:7});await tab.api.select(intro);
  const next=fixture({store,source:lower(50)});t.after(()=>next.close());await next.open();next.close();
  const key=next.storageKey();assert.ok(kept(store).length===1 && key);
  await tab.api.select(tab.root);await tab.api.dispose();assert.equal(JSON.parse(store.get(key)).slots.v1.edits[0].value,7);
});

test("a save that a reload finds in the source leaves the program editable",async t=>{
  // The draft has no number, as in an older panel, and the first read of the source fails.
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
  await assert.rejects(r.api.commit(),/response lost/);r.close();
  for(const [key,text] of store) {const d=JSON.parse(text);delete d.place;store.set(key,JSON.stringify(d));}
  const program=named(r,"studio");program.signals.find(s=>s.id==="gain").to=2;
  const next=fixture({store,program,source:lower(0)});t.after(()=>next.close());const {fetch}=next.ctx, save=next.respond;
  next.ctx.fetch=async()=>{throw Error("network down");};await next.open();
  next.ctx.fetch=fetch;next.respond=()=>answer;await next.api.commit();next.respond=save;
  await edit(next,{v1:3});await next.api.commit();assert.deepEqual(written(next).at(-1),[3]);
});

test("an edit from an older version of the panel does not move to the other branch",async t=>{
  const store=new Map(), open=async wide=>{const r=fixture({store,source:branch(wide)});t.after(()=>r.close());await r.open();return r;};
  const wide=await open(true);await edit(wide,{v1:2});wide.close();
  for(const [key,text] of store) {const d=JSON.parse(text);delete d.place;delete d.slots.v1.edits[0].place;store.set(key,JSON.stringify(d));}
  const narrow=await open(false);assert.match(statusText(narrow),/revision changed/);await assert.rejects(narrow.api.commit(),/Stale/);
  assert.deepEqual(written(narrow),[]);assert.deepEqual(lines(store),[[31,2]]);
});

test("the keys of a signal with two branches do not block the keys of another signal",async t=>{
  const program=keysProgram([0,1].map(at=>({at,value:[at,at,at]})));program.signals.push({...copy(program.signals[1]),id:"more"});
  const r=fixture({program,source:branch(true,0,sha,"keys")});t.after(()=>r.close());await r.open();
  for(const id of ["keys","more"]) {await r.change("Signal",id);await r.change("Key",1);await r.change("Key value","[5,5,5]");}
  assert.equal(statusText(r),"");await r.api.commit();assert.deepEqual(written(r),[[[5,5,5],[5,5,5]]]);
});

// The page shows one of several programs with the same ID, each 100 lines below the one before.
const row=(count,mine,by=0,hash=sha)=>(o,sites)=>{
  const one=[...sites];for(let n=1;n<count;n++) sites.push(...again(one,n*100).map(s=>s.program ? s : {...s,owner:n}));
  lower(by,hash)(o,sites);if(mine) lower(mine*100,hash)({program:o.program,signals:o.signals},[]);
};
test("a draft that does not fit into the storage leaves the record that has its old name",async t=>{
  const store=new Map();
  for(const mine of [1,2,0]) {const r=fixture({store,source:row(3,mine)});await r.open();await edit(r,{v1:10+mine});r.close();}
  // Each program is where the next one was, and the last draft does not fit, so all records stay as they are.
  const next=fixture({store,source:row(3,0,100,nextSHA)});t.after(()=>next.close());
  next.window.localStorage.setItem=(k,v)=>{if(k.includes(",305,")) throw new DOMException("Full","QuotaExceededError");store.set(k,v);};
  await next.open();assert.deepEqual(lines(store).map(l=>l[1]).sort(),[10,11,12]);
});

test("a full storage keeps the drafts of two programs that moved",async t=>{
  const store=new Map();
  for(const mine of [0,1]) {const r=fixture({store,source:row(2,mine)});await r.open();await edit(r,{v1:7+mine});r.close();}
  const full=sizeOf(store), values=()=>kept(store).map(d=>d.slots.v1.edits[0].value).sort();
  const open=async(mine,size)=>{
    const r=fixture({store,source:row(2,mine,1000)});t.after(()=>r.close());limit(r,store,size);
    await r.open();await r.change("Signal","gain");assert.equal(Number(r.control("End").value),7+mine);return r;
  };
  for(const mine of [0,1]) {const r=await open(mine,full);r.close();assert.deepEqual(values(),[7,8]);}
  for(const mine of [0,1]) {const r=await open(mine,Infinity);assert.equal(statusText(r),"");r.close();}
  assert.deepEqual(lines(store).sort(),[[1011,7],[1111,8]]);
});

test("a record that cannot be put back does not take another one with it",async t=>{
  for(const lost of [5,105]) {
    const store=new Map();
    for(const mine of [0,1]) {const r=fixture({store,source:row(2,mine)});await r.open();await edit(r,{v1:7+mine});r.close();}
    const next=fixture({store,source:row(2,0,1000)}), {setItem}=next.window.localStorage;t.after(()=>next.close());
    next.window.localStorage.setItem=(k,v)=>{if(!k.includes(`,${110-lost},`)) throw new DOMException("Full","QuotaExceededError");setItem(k,v);};
    await next.open();assert.deepEqual(kept(store).map(d=>d.slots.v1.edits[0].value),[lost===5 ? 8 : 7]);
  }
});

test("a full storage keeps a draft without a program whose old line has one",async t=>{
  const store=new Map(), first=fixture({store});await first.open();await edit(first,{v1:7});first.close();
  const full=sizeOf(store), open=async size=>{
    // The person added a second program with the same ID in the editor.
    const r=fixture({store,source:row(2,0,0,nextSHA)});t.after(()=>r.close());limit(r,store,size);await r.open();
    assert.deepEqual(listed(r),[["1 unsaved edit without a program: studio, a.go:5","v1 · gain · to · 7"]]);
    await r.change("Signal","gain");assert.equal(Number(r.control("End").value),1);return r;
  };
  for(let i=0;i<2;i++) {
    // The other program looks at all drafts of the file again.
    const r=await open(full);await r.api.select(addRoot(t,r,"studio",100));await r.api.select(r.root);
    assert.equal(listed(r).length,1);r.close();assert.deepEqual(lines(store),[[11,7]]);
  }
  // An edit of the program on that line stays in memory and does not replace the record.
  const r=await open(full);await r.change("End",9);assert.match(statusText(r),/held in memory/);assert.deepEqual(lines(store),[[11,7]]);
  await r.api.dispose();await r.api.select(r.root);await r.change("Signal","gain");assert.equal(Number(r.control("End").value),9);r.close();
  const last=await open(Infinity);assert.equal(statusText(last),"");assert.equal(store.size,2);
});

test("an edit that was held in memory is stored when a listed draft is discarded",async t=>{
  for(const other of [false,true]) {
    const store=new Map(), first=fixture({store});await first.open();await edit(first,{v1:7});first.close();
    const r=fixture({store,source:row(2,0,0,nextSHA)}), second=addRoot(t,r,"studio",100);t.after(()=>r.close());
    // There is room for one draft, and one without edits does not get it.
    limit(r,store,sizeOf(store)+(other ? 40 : 30));await r.open();if(other) await r.api.select(second);
    await edit(r,{v1:9});assert.match(statusText(r),/held in memory/);assert.deepEqual(lines(store),[[11,7]]);
    await r.button("Discard these edits");assert.deepEqual([statusText(r),listed(r),lines(store)],["",[],[[other ? 111 : 11,9]]]);
  }
});

test("a program whose lines moved opens while the storage takes nothing or is blocked",async t=>{
  const store=new Map(), first=fixture({store});await first.open();await edit(first,{v1:7});first.close();
  const full=fixture({store,source:lower(1,sha)});t.after(()=>full.close());limit(full,store,0);await full.open();
  await full.change("Signal","gain");assert.equal(Number(full.control("End").value),7);assert.match(statusText(full),/held in memory/);
  // The newer source comes with a part of the page.
  const r=fixture();t.after(()=>r.close());
  Object.defineProperty(r.window,"localStorage",{get(){throw new DOMException("The operation is insecure.","SecurityError");}});
  await r.open();await edit(r,{v1:7});const second=addRoot(t,r,"studio",100,nextSHA);lower(100)({program:{},signals:{}},r.sites);
  await r.api.select(second);await r.change("Signal","gain");assert.equal(Number(r.control("End").value),7);
});

test("an edit that was held in memory is stored when there is room and another program is opened",async t=>{
  const store=new Map(), r=fixture({store,source:row(2,0)}), second=addRoot(t,r,"studio",100);t.after(()=>r.close());
  limit(r,store,0);await r.open();await edit(r,{v1:7});assert.match(statusText(r),/held in memory/);assert.equal(store.size,0);
  limit(r,store,Infinity);await r.api.select(second);assert.deepEqual([statusText(r),lines(store)],["",[[11,7]]]);
});

test("discarding a listed draft leaves what another tab stored",async t=>{
  const store=new Map(), first=fixture({store});await first.open();await edit(first,{v1:7});first.close();
  const r=fixture({store,source:row(2,0,0,nextSHA)}), second=addRoot(t,r,"studio",100);t.after(()=>r.close());
  await r.open();await edit(r,{v1:8});await r.api.select(second);await edit(r,{v1:2});await r.api.commit();
  const [key]=[...store].find(([,v])=>v.includes('"value":8'));store.set(key,store.get(key).replace('"value":8','"value":9'));
  await r.button("Discard these edits");assert.deepEqual(lines(store),[[11,9]]);assert.equal(statusText(r),"Saved 1 source edits.");
});

test("a draft without edits that lost its number does not block the storage",async t=>{
  const store=new Map();
  for(const mine of [0,1]) {const r=fixture({store,source:row(2,mine)});await r.open();if(!mine) await edit(r,{v1:7});r.close();}
  // The person added a third program with the same ID, and for a while the storage has no room for a longer name.
  const r=fixture({store,source:row(3,0,0,nextSHA)}), second=addRoot(t,r,"studio",100), {setItem}=r.window.localStorage;t.after(()=>r.close());
  r.window.localStorage.setItem=(k,v)=>{if(JSON.parse(k.slice(k.indexOf("["))).length>2) throw new DOMException("Full","QuotaExceededError");setItem(k,v);};
  await r.open();assert.equal(listed(r).length,1);r.window.localStorage.setItem=setItem;
  await r.api.select(second);await edit(r,{v1:9});assert.deepEqual(lines(store).sort(),[[11,7],[111,9]]);
});

test("a draft that stays where it is keeps its record in a storage that takes nothing more",async t=>{
  const store=new Map(), first=fixture({store});await first.open();await edit(first,{v1:7});first.close();
  const r=fixture({store});t.after(()=>r.close());limit(r,store,sizeOf(store)-10);await r.open();assert.deepEqual(lines(store),[[11,7]]);
});

test("a draft that was never stored leaves no record behind when its place is gone",async t=>{
  const store=new Map(), r=fixture({store}), second=addRoot(t,r,"studio",100,nextSHA), sites=copy(r.sites);t.after(()=>r.close());
  r.window.localStorage.setItem=(k,v)=>{if(String(v).length>100) throw new DOMException("Full","QuotaExceededError");store.set(k,String(v));};
  await r.open();await edit(r,{v1:7});
  // The second program came with a part of the page from a newer source.
  row(2,0,0,nextSHA)({program:{},signals:{}},sites);r.ctx.fetch=()=>ok(sites);await r.api.select(second);
  assert.equal(store.size,0);assert.deepEqual(listed(r),[["1 unsaved edit without a program: studio, a.go:5","v1 · gain · to · 7"]]);
});

test("an edit on an older page is listed when a new program has its line",async t=>{
  for(const name of ["another tab opened the new program","the new source came with a part of the page"]) {
    const store=new Map(), r=fixture({store}), newer=row(2,0,0,nextSHA);t.after(()=>r.close());await r.open();await r.api.dispose();
    if(name.startsWith("another")) {const tab=fixture({store,source:newer});await tab.open();tab.close();}
    else {
      const second=addRoot(t,r,"studio",100,nextSHA), sites=copy(r.sites), {fetch}=r.ctx;newer({program:{},signals:{}},sites);
      r.ctx.fetch=()=>ok(sites);await r.api.select(second);r.ctx.fetch=fetch;
    }
    await r.api.select(r.root);await edit(r,{v1:7});r.close();
    const next=fixture({store,source:newer});t.after(()=>next.close());await next.open();
    assert.deepEqual(listed(next),[["1 unsaved edit without a program: studio, a.go:5","v1 · gain · to · 7"]],name);
  }
});

test("a program that its own save moved to the old line of another keeps its draft on the page",async t=>{
  const store=new Map(), open=()=>{const r=fixture({store,source:row(2,1)});t.after(()=>r.close());return r;};
  const r=open();await r.open();await edit(r,{v2:7,v1:2});
  r.respond=()=>{throw Error("network down");};await assert.rejects(r.api.commit(),/network down/);r.close();
  // The first read fails too. The second try puts 100 lines above both programs.
  const next=open(), {fetch}=next.ctx, write=next.respond;next.ctx.fetch=async()=>{throw Error("network down");};await next.open();
  next.ctx.fetch=fetch;next.respond=body=>{lower(100)({program:{},signals:{}},next.sites);return write(body);};
  await next.api.commit();await next.api.dispose();await next.api.select(next.root);
  await next.api.useSlot("v2");await next.change("Signal","gain");assert.equal(Number(next.control("End").value),7);
});

test("a program does not get the draft that another one on its line could not take along",async t=>{
  const store=new Map(), first=fixture({store,source:row(2,1)});await first.open();await edit(first,{v1:7});first.close();
  // The first program is where the second one was.
  const next=fixture({store,source:row(2,0,100,sha)});t.after(()=>next.close());limit(next,store,sizeOf(store)-1);
  await next.open();await next.change("Signal","gain");assert.equal(Number(next.control("End").value),1);assert.deepEqual(kept(store),[]);
});

test("a draft with an old name in a full storage is listed once and can be discarded",async t=>{
  for(const room of [false,true]) {
    const store=new Map(), first=fixture({store,source:row(2,0)});await first.open();await edit(first,{v1:7});first.close();
    // Three programs have the ID now, and the page shows two of them.
    const r=fixture({store,source:row(3,0,1000)}), second=addRoot(t,r,"studio",100);t.after(()=>r.close());limit(r,store,sizeOf(store));
    await r.open();const [old]=store.keys();if(room) limit(r,store,Infinity);
    await r.api.select(second);assert.equal(listed(r).length,1);assert.equal(kept(store).length,1);assert.equal(store.has(old),!room);
    await r.button("Discard these edits");assert.deepEqual(listed(r),[]);assert.deepEqual(kept(store),[]);
  }
});

test("an edit after the second try of a save fits a page that is newer than its answer",async t=>{
  const store=new Map(), third="c".repeat(64), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v1:2});
  let answer;const write=r.respond;r.respond=body=>{answer=write(body);throw Error("response lost");};
  await assert.rejects(r.api.commit(),/response lost/);const program=named(r,"studio");r.close();
  // The person adds a comment in the editor before the page loads again.
  program.signals.find(s=>s.id==="gain").to=2;
  const open=async()=>{const r=fixture({store,program,source:lower(0,third)});t.after(()=>r.close());await r.open();return r;};
  const next=await open();next.respond=()=>answer;await next.api.commit();assert.equal(statusText(next),"Saved 1 source edits.");
  await edit(next,{v1:3});assert.equal(statusText(next),"Saved 1 source edits.");next.close();
  const last=await open();assert.equal(statusText(last),"");await last.api.commit();
  assert.deepEqual(JSON.parse(last.requests.find(q=>q.init).init.body).edits.map(e=>[e.baseSha256,e.expected,e.value]),[[third,2,3]]);
});

test("a stale draft stays stale while one of its slots has edits",async t=>{
  const store=new Map(), r=fixture({store});t.after(()=>r.close());await r.open();await edit(r,{v2:3,v1:2});r.close();
  const next=fixture({store,source:lower(0)});t.after(()=>next.close());await next.open();
  await next.button("Discard slot");await next.api.useSlot("v2");await assert.rejects(next.api.commit(),/Stale/);
  await next.button("Discard slot");await edit(next,{v2:4});await next.api.commit();assert.deepEqual(written(next),[[4]]);
});

test("a scene node can be saved while the source of the program is out of date",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);r.obj.sourceFile="scene.gsx";await r.open();
  const {fetch}=r.ctx;r.ctx.fetch=(url,init)=>!init && new URL(url).searchParams.get("file")==="a.go" ? ok({},409) : fetch(url,init);
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);await r.api.commit();
  assert.equal(statusText(r),"Saved 1 source edits.");
});

test("a program can be edited after a value and a scene node were saved and it is opened again",async t=>{
  const r=fixture();t.after(()=>r.close());sceneInput(r);r.obj.sourceFile="scene.gsx";await r.open();
  const save=async()=>{await r.api.commit();assert.equal(statusText(r),"Saved 1 source edits.");};
  await edit(r,{v1:2});await save();
  await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);await save();
  await r.api.dispose();await r.api.select(r.root);
  await edit(r,{v1:3});await save();assert.deepEqual(written(r).at(-1),[3]);
});

test("a program asks for a reload when the source could not be read after its save",async t=>{
  // The save puts the signal of one branch on the old line of the other.
  for(const again of [false,true]) {
    const store=new Map(), r=fixture({store,source:branch(false)}), {fetch}=r.ctx;t.after(()=>r.close());await r.open();await edit(r,{v1:2});
    // The second save changes nothing in the file.
    if(again) {await r.api.commit();await edit(r,{v1:2});r.respond=saved(nextSHA);}
    r.ctx.fetch=(url,init)=>init ? fetch(url,init) : Promise.reject(Error("network down"));await r.api.commit();
    assert.match(statusText(r),/network down/);r.ctx.fetch=fetch;lower(-20)({program:{},signals:{}},r.sites);
    const before=written(r).length;await r.api.dispose();await r.api.select(r.root);await edit(r,{v1:4});
    await assert.rejects(r.api.commit(),/Reload before saving/);assert.equal(written(r).length,before);
  }
});

test("a draft without edits keeps its slot and its playhead after a reload",async t=>{
  const store=new Map(), open=async by=>{const r=fixture({store,source:row(2,1,by)});t.after(()=>r.close());await r.open();return r;};
  const r=await open(0);await r.api.useSlot("v3");await r.api.seek(400);r.close();
  for(const by of [0,1]) {
    const next=await open(by), [text]=[...store.values()].filter(v=>JSON.parse(v).place[0]===1);next.close();
    assert.deepEqual([JSON.parse(text).active,JSON.parse(text).playheadMs],["v3",400]);
  }
});

test("Discard slot does not open a program whose lines are unknown",async t=>{
  // The page runs the second branch of an if, and the save puts the first one on its line.
  const store=new Map(), open=()=>{const r=fixture({store,source:branch(true)});t.after(()=>r.close());return r;};
  const r=open();await r.open();await edit(r,{v1:2});
  r.respond=()=>{throw Error("network down");};await assert.rejects(r.api.commit(),/network down/);r.close();
  const next=open(), {fetch}=next.ctx, write=next.respond;next.ctx.fetch=async()=>{throw Error("network down");};await next.open();
  next.ctx.fetch=fetch;next.respond=body=>{lower(20)({program:{},signals:{}},next.sites);return write(body);};
  await next.api.commit();assert.match(statusText(next),/Reload before saving/);
  await next.button("Discard slot");await edit(next,{v1:3});
  await assert.rejects(next.api.commit(),/Reload before saving/);assert.deepEqual(written(next),[[2]]);
});

test("a save that changed nothing in the file of the program does not ask for a reload",async t=>{
  for(const name of ["another file","the same value"]) {
    const r=fixture(), {fetch}=r.ctx;t.after(()=>r.close());sceneInput(r);r.obj.sourceFile="scene.gsx";await r.open();
    if(name==="another file") {
      await edit(r,{v1:2});await r.api.commit();
      await r.pick(r.canvas,300,150);await drag(r,handle(r,"x"),20,0);
    } else {await edit(r,{v1:1});r.respond=saved(sha);}
    r.ctx.fetch=(url,init)=>init ? fetch(url,init) : Promise.reject(Error("network down"));await r.api.commit();
    assert.match(statusText(r),/network down/,name);r.ctx.fetch=fetch;
    await r.api.dispose();await r.api.select(r.root);
    await edit(r,{v1:3});await r.api.commit();assert.deepEqual(written(r).at(-1),[3],name);
  }
});
