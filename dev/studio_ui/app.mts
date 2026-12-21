import {assetType, LocalAssets} from './assets.mts';
import {openScene} from './bridge.mts';
import {readGeometry} from './geometry.mts';
import {mountGraph} from './node-editor.mts';
import {parseScenePatch, serializeScenePatch} from './presets.mts';
import {mountProfiler} from './profiler.mts';
import {projectPath, saveSource} from './project.mts';
import {sessionStore, buildPreviewBundle} from './session.mts';
import {buildParamPanelModel,updateParamValue,applyPreset,buildLiveUniformPatch,formatPresetCode,formatGoSceneSnippet,LOOK_PRESETS,MATERIAL_FINISH_PRESETS,summarizeModifiedParams} from './selena_params.mts';
import {createPreview,defaultGraph} from './shader.mts';
import {drawSpatial} from './spatial.mts';
import {selectSplats,editSplats,encodePLY} from './splat-edit.mts';
import {mountStage} from './stage.mts';
import {joinStudio} from './sync.mts';
import {mountTimeline} from './timeline.mts';
import {StudioHistory} from './tracks.mts';

const $=id=>document.getElementById(id);
const el=(tag,cls,text)=>{
  const node=document.createElement(tag);
  if(cls) node.className=cls;
  if(text!=null) node.textContent=String(text);
  return node;
};
const svg=(tag,attrs={})=>{
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
  return node;
};
const icon=name=>{
  const image=svg('svg',{class:'icon','aria-hidden':true});
  image.append(svg('use',{href:'#i-'+name}));
  return image;
};
const action=(title,fn,cls='')=>{
  const button=el('button',cls,title);
  button.type='button';
  button.onclick=()=>guard(fn);
  return button;
};
function status(text,bad=false) {
  $('status').textContent=text;
  $('status').title=text;
  $('status').classList.toggle('bad',bad);
}
function problem(error) { status(error.message||String(error),true); }
async function guard(fn) {try {return await fn();} catch (err) {problem(err);}}
function download(name,body,type='application/json') {
  const a=el('a');
  a.href=URL.createObjectURL(new Blob([body],{type}));
  a.download=name;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),2000);
}
const rootFields={x:0,y:0,z:0,rotationX:.19,rotationY:-.28,rotationZ:.42,scale:1,
  color:'#D67B42',metalness:.78,roughness:.33,visible:true};
const study=()=>[
  {id:'knot',name:'Torus knot',kind:'Mesh',group:'objects',fields:{...rootFields}},
  {id:'key',name:'Studio light',kind:'Light',group:'lights',fields:{intensity:1,visible:true}},
  {id:'floor',name:'Ground grid',kind:'Environment',group:'environment',fields:{visible:true}},
];
const keys=()=>[{nodeId:'knot',field:'rotationY',mode:'smooth',keys:[
  {time:0,value:rootFields.rotationY},{time:3,value:Math.PI+rootFields.rotationY},
  {time:6,value:Math.PI*2+rootFields.rotationY}]}];
const props={
  x:['X',-4,4,.01], y:['Y',-4,4,.01], z:['Z',-4,4,.01],
  rotationX:['Pitch',-6.29,6.29,.01],rotationY:['Yaw',-6.29,6.29,.01],rotationZ:['Roll',-6.29,6.29,.01],
  scale:['Scale',.1,2,.01],scaleX:['Scale X',.01,5,.01],scaleY:['Scale Y',.01,5,.01],scaleZ:['Scale Z',.01,5,.01],
  intensity:['Intensity',0,5,.01],roughness:['Roughness',0,1,.01],metalness:['Metallic',0,1,.01],
  opacity:['Opacity',0,1,.01],emissive:['Emission',0,4,.01],parallaxScale:['Height',0,.2,.001],
  diffuseTransmission:['Diffuse light',0,1,.01],
};
const colors=['#ee797e','#8ecb9d','#7faeff'];
const isSmall=()=>matchMedia('(max-width:760px)').matches;
const history=new StudioHistory(200),files=new LocalAssets();
const profiler=mountProfiler($('profiler'));
const params=new URLSearchParams(location.search);
const fieldUI=new Map();
const selenaParamModels=new Map();
const selenaPresentationPresets=new Map();
const devEvents=window.__gosxDevEvents||new EventSource('/gosx/dev/events');
const ownsDevEvents=!window.__gosxDevEvents;
let mode='scene', scene=null, rows=study(), original=structuredClone(rows), selected='knot', project='', sourceFile='';
let preview=null,stage=null, graph=null,compiled=null,previewTick=0, previewTime=0;
let activeMesh=null, sourceMesh=null, assetURL='', collection=[], joined=null, workspaceChanged=false;
let textureLabel='', textureRequest=0;
let visual={wireframe:false}, frameId=0, stageFrame={}, frameGraphSnapshot=null, frameGraphFrame=null, transient=new Map(), channel='rotationY';
let drawing=0,resizePending=0, navigation=0, profileTimer=0;
const row=id=>rows.find(item=>item.id===id);
const sceneID=()=>scene?.id || (assetURL?'asset:'+row('knot')?.name:'study');
const storage=()=>sessionStore(localStorage,project||'local',sceneID());
const sessionPatch=()=>serializeScenePatch({sceneId:sceneID(),edits:history.entries(),graph:graph?.getGraph()||defaultGraph(),tracks:timeline.tracks()});
const timeline=mountTimeline($('timeline'),{
  onSeek(seconds) {
    previewTime=seconds;
    if(scene && scene.canSeek())scene.seek(seconds);
    if(mode==='material')preview?.render(seconds);
  },
  onValue(id,field,value) {
    const item=row(id);
    if(!item||!Object.hasOwn(item.fields,field)) return;
    transient.set(id+'|'+field,value);
    if(id===selected && field===channel)timeline.target(id,field,value);
    fieldUI.get(id+'|'+field)?.(value);
    if(scene)send(item,field,value);else scheduleDraw();
  },
  onChange() {workspaceChanged=true; status('Timeline updated');},
  onError:problem,
});
function switchPane(pane) {
  document.body.dataset.pane=pane;
  for (const b of document.querySelectorAll('[data-pane]')) if (b.tagName==='BUTTON')
    b.setAttribute('aria-pressed',String(b.dataset.pane===pane));
  resize();
}
function setMode(name) {
  mode=name;
  document.body.dataset.mode=name;
  document.querySelectorAll('button[data-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.mode===name)));
  document.querySelector('.mobTabs').hidden=name==='material';
  $('material').hidden=name!=='material';
  $('params').hidden=name==='frame';
  $('profiler').hidden=name!=='frame';
  $('reset').hidden=name==='frame';
  $('properties').querySelector('h2').textContent=name==='frame'?'Frame inspection':'Inspector';
  stopPreview();
  if(name==='material') {
    if(!graph)setupGraph();else startPreview();
  } else if(name==='frame')profile();
  switchPane(name==='frame'?'properties':'stage');
}
function receiveSelenaUpdate(event) {
  let payload;
  try { payload=JSON.parse(event.data||'{}'); } catch { return; }
  for(const material of payload.materials||[]) {
    if(!material||typeof material.material!=='string'||!material.paramUI)continue;
    const previous=selenaParamModels.get(material.material);
    const model=buildParamPanelModel(material.paramUI,previous?.values||{});
    model.material=material.material;
    if(model.controls.length||model.presets.length)selenaParamModels.set(material.material,model);
    else selenaParamModels.delete(material.material);
  }
  renderSelenaParams();
}
function receiveFrameGraph(event) {
  frameGraphSnapshot=event.detail?.snapshot||event.detail||null;
  profile();
}
function attachFrameGraphFrame(frame) {
  if(frameGraphFrame)frameGraphFrame.removeEventListener('gosx:scene3d:frame-graph',receiveFrameGraph);
  frameGraphFrame=frame;
  if(frameGraphFrame)frameGraphFrame.addEventListener('gosx:scene3d:frame-graph',receiveFrameGraph);
}
function profile() {
  if(mode!=='frame'||document.hidden)return;
  const raw=scene?scene.telemetry():stageFrame;
  const snapshot=raw?.snapshot&&typeof raw.snapshot==='object'?raw.snapshot:raw||{};
  profiler.update(frameGraphSnapshot?{...raw,snapshot:{...snapshot,frameGraph:frameGraphSnapshot}}:raw);
}
function valueOf(item,field) { return transient.get(item.id+'|'+field)??item.fields[field]; }
function scheduleDraw() { if(!drawing)drawing=requestAnimationFrame(draw); }
function draw() {
  drawing=0;
  if(mode==='material'||!stage&&!scene) return;
  if($('view').value==='Physics') {
    const input=scene?scene.spatial():{colliders:[{id:'bounds',type:'box',min:activeMesh?.bounds.min??[-1.71,-1.71,-.77],max:activeMesh?.bounds.max??[1.71,1.71,.77]}]};
    const result=drawSpatial($('spatial'),input),c=result.counts;
    $('viewName').textContent=scene?'Physics · XZ':'Asset bounds · XZ';
    $('viewSub').textContent=scene?c.colliders+' colliders · '+c.triangles+' triangles · '+c.agents+' agents':'Local space';
    if(scene&&!result.segments.length)status('This scene exposes no spatial debug geometry');
    return;
  }
  if(scene)return;
  const item=row('knot'),light=row('key'),settings={...item.fields};
  for(const f in settings)settings[f]=valueOf(item,f);
  settings.light=light.fields.visible?valueOf(light,'intensity'):0;
  settings.grid=row('floor').fields.visible;
  Object.assign(settings,visual);
  const t=performance.now();
  stage.draw(settings);
  const elapsed=performance.now()-t;
  const {drawCalls,triangles,points,textureBytes,bufferBytes}=stage.stats();
  stageFrame={snapshot:{backend:'WebGL2 fallback preview',counts:{drawCalls,triangles},gpuResources:{textureBytes,bufferBytes},
    frameTiming:{frameSeq:++frameId,cpuSubmitMS:elapsed}}};
  const count=(points||triangles).toLocaleString()+(points?' points':' triangles');
  $('counts').textContent=count+'   ·   '+drawCalls+' draws';
  $('viewName').textContent='Perspective';
  $('viewSub').textContent=item.name;
  axis(settings);
  profile();
}
function axis({rotationX:x,rotationY:y,rotationZ:z}) {
  const cx=Math.cos(x),cy=Math.cos(y),cz=Math.cos(z),sx=Math.sin(x),sy=Math.sin(y),sz=Math.sin(z);
  const dirs=[[cy*cz,cy*sz,-sy],[sx*sy*cz-cx*sz,sx*sy*sz+cx*cz,sx*cy],[cx*sy*cz+sx*sz,cx*sy*sz-sx*cz,cx*cy]];
  const root=$('axis');
  root.replaceChildren();
  for(const i of [0,1,2].sort((a,b)=>dirs[a][2]-dirs[b][2])) {
    const [dx,dy]=dirs[i],x=42+dx*28,y=42-dy*28;
    const label=svg('text',{x,y:y+3,'text-anchor':'middle','font-size':9,'font-weight':650,fill:'#202024'});
    label.textContent='XYZ'[i];
    root.append(svg('line',{x1:42-dx*20,y1:42+dy*20,x2:x,y2:y,stroke:colors[i],'stroke-width':1.7}),
      svg('circle',{cx:x,cy:y,r:7.5,fill:colors[i]}),label);
  }
}
function resize() {
  if(resizePending)return;
  resizePending=requestAnimationFrame(()=>{
    resizePending=0;
    const vw=$('viewport'),canvas=$('stage'),dpr=Math.min(2,devicePixelRatio||1);
    if(!vw.clientWidth||!vw.clientHeight)return;
    canvas.width=Math.round(vw.clientWidth*dpr);
    canvas.height=Math.round(vw.clientHeight*dpr);
    $('size').textContent=scene? 'Live' :canvas.width+' × '+canvas.height;
    scheduleDraw();
  });
}

const pending=new Map();
let commandFrame=0;
const inFlight=new Set();
function send(item,field,value) {
  if(!scene)return;
  pending.set(item.id+'|'+field,{id:item.id,field,value,target:scene});
  if(!commandFrame)commandFrame=requestAnimationFrame(flush);
}
function flush() {
  commandFrame=0;
  for(const [key,change] of pending) {
    if(inFlight.has(key)) continue;
    pending.delete(key);
    if(change.target!==scene)continue;
    inFlight.add(key);
    change.target.edit(change.id,change.field,change.value)
      .catch(problem).finally(()=>{
        inFlight.delete(key);
        if(pending.size&&!commandFrame)commandFrame=requestAnimationFrame(flush);
      });
  }
}
function updateButtons() {
  $('undo').disabled=!history.undoStack.length;
  $('redo').disabled=!history.redoStack.length;
  $('save').classList.toggle('dirty',workspaceChanged||history.entries().length>0);
}
function record(item,field,value,{receive=false,preview=false}={}) {
  if (!item||!Object.hasOwn(item.fields,field))throw new Error('Missing field '+field);
  if(typeof item.fields[field]!==typeof value || (typeof value==='number'&&!Number.isFinite(value)))
    throw new Error('Invalid value for '+field);
  if(field==='color'&&!/^#[a-f0-9]{6}$/i.test(value))throw new Error('Use a six-digit hex color');
  timeline.pause();
  const key=item.id+'|'+field;
  if (preview) transient.set(key,value);
  else {
    transient.delete(key);
    const before=item.fields[field];
    history.set(item.id,field,before,value);
    item.fields[field]=value;
    if(!receive && joined && before!==value)joined.send({nodeId:item.id,field,expected:before,value});
    updateButtons();
    if(field==='visible'||field==='color'){tree();assets();gridState();}
  }
  if(typeof value==='number') {
    channel=field;
    timeline.target(item.id,field,value);
  }
  fieldUI.get(key)?.(value);
  send(item,field,value);
  scheduleDraw();
}
function moveHistory(direction) {
  const edit=history[direction]();
  if(!edit)return;
  const item=row(edit.nodeId);
  if(!item)return;
  const before=item.fields[edit.field];
  transient.delete(item.id+'|'+edit.field);
  item.fields[edit.field]=edit.value;
  if(joined)joined.send({...edit,expected:before});
  send(item,edit.field,edit.value);
  if(typeof edit.value==='number') channel=edit.field;
  scheduleDraw();tree();inspect();assets();updateButtons();
}
function select(id,focus=false) {
  if (!row(id))return;
  selected=id;
  tree();inspect();
  if(focus&&isSmall())switchPane('properties');
}
function nodeIcon(item) { return item.group==='lights'?'sun':item.group==='environment'?'grid':item.group==='models'?'cube':item.id==='knot'?'sphere':'cube'; }
function tree() {
  const parent=$('tree');
  const query=$('filter').value.trim().toLowerCase();
  parent.replaceChildren();
  $('nodeCount').textContent=rows.length;
  for(const item of rows) {
    const name=String(item.name||item.id);
    if(!name.toLowerCase().includes(query)&&!item.id.toLowerCase().includes(query))continue;
    const element=el('div','treeRow'+(selected===item.id?' active':''));
    const pick=action('',()=>select(item.id,true));
    pick.title=name;
    pick.append(icon(nodeIcon(item)),el('span','',name));
    element.append(pick);
    if(typeof item.fields.visible==='boolean') {
      const eye=action('',()=>{record(item,'visible',!item.fields.visible);inspect();});
      eye.title=item.fields.visible?'Hide '+name:'Show '+name;
      eye.setAttribute('aria-label',eye.title);
      eye.append(icon('show'));
      eye.style.opacity=item.fields.visible?'1':'.35';
      element.append(eye);
    }
    parent.append(element);
  }
  if(!parent.childElementCount)parent.append(el('p','dim',rows.length?'No matching objects':'No objects on this surface'));
}
function iconBox(key) {
  const thumb=el('div','thumb');
  thumb.append(icon(key));
  return thumb;
}
function section(name,key,open=true) {
  const d=el('details','group'),label=el('summary');
  d.open=open;label.append(icon(key),document.createTextNode(name),icon('arrow'));
  d.append(label);$('params').append(d);
  return d;
}
function line(parent,title) {
  const div=el('div','field');
  div.append(el('label','',title));parent.append(div);
  return div;
}
function listen(item,field,input,sync) {
  const key=item.id+'|'+field;
  const handlers=fieldUI.get(key);
  fieldUI.set(key,value=>{handlers?.(value);sync(value);});
  input.addEventListener('focus',()=>{
    if(!Number.isFinite(item.fields[field]))return;
    channel=field;timeline.target(item.id,field,valueOf(item,field));
  });
}
function numberInput(item,field,label,small=false) {
  const input=el('input');
  input.type='number';
  input.setAttribute('aria-label',label);
  const [,min,max,step]=props[field];
  input.step=step;
  if(!scene&&!small){input.min=min;input.max=max;}
  function sync(value) { input.value=String(+Number(value).toFixed(step===.001?3:2)); }
  sync(valueOf(item,field));
  listen(item,field,input,sync);
  input.onchange=()=>guard(()=>{
    const n=input.valueAsNumber;
    if(!Number.isFinite(n))return sync(valueOf(item,field));
    record(item,field,!scene&&!small?Math.max(min,Math.min(max,n)):n);
  });
  return input;
}
function vector(parent,item,label,fields) {
  if (!fields.some(f=>Number.isFinite(item.fields[f]))) return;
  const group=el('div','vector');
  line(parent,label).append(group);
  fields.forEach((f,i)=>{
    if(!Number.isFinite(item.fields[f]))return;
    const axis='XYZ'[i],tag=el('label','unit'+axis,axis);
    tag.append(numberInput(item,f,label+' '+axis,true));
    group.append(tag);
  });
}
function slider(parent,item,field) {
  if(!Number.isFinite(item.fields[field]))return;
  const [name,min,max,step]=props[field],input=el('input');
  input.type='range';input.min=min;input.max=Math.max(max,item.fields[field]);input.step=step;
  input.setAttribute('aria-label',name+' slider');
  function sync(value) {
    input.value=value;
    input.style.setProperty('--amount',100*(+input.value-min)/(+input.max-min)+'%');
  }
  sync(valueOf(item,field));
  listen(item,field,input,sync);
  input.oninput=()=>record(item,field,input.valueAsNumber,{preview:true});
  input.onchange=()=>record(item,field,input.valueAsNumber);
  line(parent,name).append(input,numberInput(item,field,name));
}
function shade(parent,item) {
  if(!/^#[a-f0-9]{6}$/i.test(item.fields.color))return;
  const input=el('input'), code=el('span','hex');
  input.type='color';input.setAttribute('aria-label','Base color');
  const sync=c=>{input.value=c;code.textContent=c.toUpperCase();};
  sync(item.fields.color);
  listen(item,'color',input,sync);
  input.oninput=()=>record(item,'color',input.value,{preview:true});
  input.onchange=()=>record(item,'color',input.value);
  line(parent,'Base color').append(input,code);
}
function inspect() {
  fieldUI.clear();
  $('params').replaceChildren();
  const item=row(selected);
  if(!item) { $('params').append(el('p','object-head','Select an object'));renderSelenaParams();return; }
  const f=item.fields, target=el('div','object-head'),title=el('div');
  title.append(el('strong','',item.name),el('small','',String(item.kind)));
  target.append(iconBox(nodeIcon(item)),title);
  $('params').append(target);
  if (['x','y','z','scale','rotationX','scaleX'].some(key=>Number.isFinite(f[key]))) {
    const transform=section('Transform','move');
    vector(transform,item,'Position',['x','y','z']);
    vector(transform,item,'Rotation',['rotationX','rotationY','rotationZ']);
    vector(transform,item,'Scale',['scaleX','scaleY','scaleZ']);
    slider(transform,item,'scale');
  }
  if (item.group==='lights') {
    const light=section('Light','sun');
    shade(light,item);slider(light,item,'intensity');
  } else if(item.group==='environment') {
    const group=section('Display','grid');
    const box=el('input');
    box.type='checkbox';box.checked=f.visible;box.setAttribute('aria-label','Show grid');
    box.onchange=()=>{record(item,'visible',box.checked);gridState();};
    line(group,'Visible').append(box);
  } else {
    const material=section('Material','material');
    shade(material,item);
    for(const key of ['metalness','roughness','opacity','emissive','parallaxScale','diffuseTransmission'])slider(material,item,key);
    if(material.children.length===1)material.append(el('p','dim','No editable material on this node'));
    if (!scene && textureLabel) {
      material.append(action('Clear texture', clearTexture, 'section-btn'));
    }
    if(!scene) {
      const light=section('Lighting','sun');
      slider(light,row('key'),'intensity');
      if(activeMesh?.mode==='points')pointTools();
    }
  }
  const numeric=Number.isFinite(f[channel])?channel:Object.keys(f).find(k=>Number.isFinite(f[k]));
  if(numeric){channel=numeric;timeline.target(item.id,numeric,valueOf(item,numeric));}
  renderSelenaParams();
}
function pushLiveUniformPatch(material,patch) {
  if(!scene||!frameGraphFrame||!patch||!Object.keys(patch).length)return;
  const win=frameGraphFrame, snapshot=scene.telemetry()?.snapshot;
  const mounts=Array.from(win.document?.querySelectorAll?.('[data-gosx-scene3d-mounted]')||[]);
  const mount=mounts.find(item=>item.id===(snapshot?.mountID||scene.id))||(mounts.length===1?mounts[0]:null);
  const state=mount?.__gosxScene3DState, api=win.__gosx?.scene3d;
  if(!state||typeof api?.dispatchCommands!=='function')return;
  const commands=[];
  const merge=(entry,layoutKey,uniformKey)=>{
    if(!entry||entry[layoutKey]?.material!==material)return entry;
    return {...entry,[uniformKey]:{...(entry[uniformKey]&&typeof entry[uniformKey]==='object'?entry[uniformKey]:{}),...patch}};
  };
  if(state.objects?.forEach)state.objects.forEach((entry,id)=>{
    if(entry?.shaderLayout?.material===material)commands.push({kind:3,objectId:entry.id||id,data:{customUniforms:{...(entry.customUniforms||{}),...patch}}});
  });
  const materials=Array.isArray(state._materialSource)&&state._materialSource.length?state._materialSource:state.materials;
  if(Array.isArray(materials)) {
    let hit=false;
    const next=materials.map(entry=>{const out=merge(entry,'shaderLayout','customUniforms');if(out!==entry)hit=true;return out;});
    if(hit)commands.push({kind:9,data:{materials:next}});
  }
  if(Array.isArray(state.instancedMeshes)) {
    let hit=false;
    const next=state.instancedMeshes.map(entry=>{const out=merge(entry,'shaderLayout','customUniforms');if(out!==entry)hit=true;return out;});
    if(hit)commands.push({kind:8,data:{instancedMeshes:next}});
  }
  const points=Array.isArray(state.points)?state.points:[];
  const computeParticles=Array.isArray(state.computeParticles)?state.computeParticles:[];
  let pointsHit=false,particlesHit=false;
  const nextPoints=points.map(entry=>{const out=merge(entry,'shaderLayout','customUniforms');if(out!==entry)pointsHit=true;return out;});
  const nextParticles=computeParticles.map(entry=>{const out=merge(entry,'renderShaderLayout','renderUniforms');if(out!==entry)particlesHit=true;return out;});
  if(pointsHit||particlesHit)commands.push({kind:6,data:{points:nextPoints,computeParticles:nextParticles,waterSystems:state.waterSystems||[]}});
  if(Array.isArray(state.postEffects)) {
    let hit=false;
    const next=state.postEffects.map(entry=>{const out=merge(entry,'shaderLayout','uniforms');if(out!==entry)hit=true;return out;});
    if(hit)commands.push({kind:7,data:{postEffects:next,postFXMaxPixels:state.postFXMaxPixels||0}});
  }
  if(Array.isArray(state.models)) {
    let hit=false;
    const next=state.models.map(model=>{
      const override=model?.materialOverride;
      const patched=merge(override,'shaderLayout','customUniforms');
      if(patched===override)return model;
      hit=true;return {...model,materialOverride:patched};
    });
    if(hit)commands.push({kind:10,data:{models:next}});
  }
  if(Array.isArray(state.instancedGLBMeshes)) {
    let hit=false;
    const next=state.instancedGLBMeshes.map(entry=>{const out=merge(entry,'shaderLayout','customUniforms');if(out!==entry)hit=true;return out;});
    if(hit)commands.push({kind:11,data:{instancedGLBMeshes:next}});
  }
  if(commands.length) {
    try { Promise.resolve(api.dispatchCommands.call(api,mount,commands)).catch(problem); }
    catch(error) { problem(error); }
  }
}
function refreshSelenaParamBadge(material,model) {
  const active=activeSelenaPresets(material),summary=summarizeModifiedParams(model,[active.look,active.finish]);
  for(const panel of $('params').querySelectorAll('[data-selena-param-panel]')) {
    if(panel.dataset.selenaMaterial!==material)continue;
    const badge=panel.querySelector('[data-modified-param-badge]');
    if(!badge)continue;
    badge.textContent=summary.count?`${summary.count} modified · ${summary.groups.join(', ')}`:'No modified parameters';
    badge.dataset.modifiedParamBadge='true';
    badge.dataset.modifiedParamSummary=String(summary.count);
    badge.setAttribute('aria-label',summary.count?`${summary.count} modified parameters in ${summary.groups.join(', ')}`:'No modified parameters');
    badge.title=summary.count?`Changed groups: ${summary.groups.join(', ')}`:'All parameters match the active look and finish';
  }
}
function updateLiveParams(material,changes) {
  const current=selenaParamModels.get(material);
  if(!current)return null;
  let next=current;
  for(const [name,value] of Object.entries(changes))next=updateParamValue(next,name,value);
  selenaParamModels.set(material,next);
  pushLiveUniformPatch(material,buildLiveUniformPatch(next,changes));
  refreshSelenaParamBadge(material,next);
  return next;
}
function activeSelenaPresets(material) {
  const active=selenaPresentationPresets.get(material);
  if(active)return active;
  const initial={look:null,finish:null};
  selenaPresentationPresets.set(material,initial);
  return initial;
}
function applySelenaPresentationPreset(material,kind,preset) {
  const current=selenaParamModels.get(material);
  if(!current)return;
  const next=applyPreset(current,preset),changes={};
  for(const [name,value] of Object.entries(next.values||{}))if(current.values?.[name]!==value)changes[name]=value;
  selenaParamModels.set(material,next);
  selenaPresentationPresets.set(material,{...activeSelenaPresets(material),[kind]:preset});
  if(Object.keys(changes).length)pushLiveUniformPatch(material,buildLiveUniformPatch(next,changes));
  renderSelenaParams();
}
function renderSelenaParams() {
  $('params').querySelectorAll('[data-selena-param-panel]').forEach(panel=>panel.remove());
  for(const [material,model] of selenaParamModels) {
    const panel=section('Live Selena · '+material,'material',true);
    panel.dataset.selenaParamPanel='true';
    panel.dataset.selenaMaterial=material;
    for(const control of model.controls) {
      const row=line(panel,control.label),value=control.value;
      if(control.kind==='range') {
        const input=el('input'),output=el('output','dim',String(value));
        input.type='range';input.min=control.min;input.max=control.max;input.step=Number.isFinite(control.step)&&control.step>0?control.step:'any';input.value=value;
        input.setAttribute('aria-label',control.label);
        input.oninput=()=>{
          const next=updateLiveParams(material,{[control.name]:input.valueAsNumber});
          const number=next?.values?.[control.name];
          if(Number.isFinite(number)){output.value=String(number);output.textContent=String(number);input.value=number;}
        };
        row.append(input,output);
      } else if(control.kind==='color') {
        const swatch=el('input'),hex=el('span','hex',String(control.swatch||value||''));
        swatch.type='color';swatch.setAttribute('aria-label',control.label);
        if(/^#[0-9a-f]{6}$/i.test(String(control.swatch||'')))swatch.value=control.swatch;
        else swatch.disabled=true;
        swatch.oninput=()=>{
          const next=updateLiveParams(material,{[control.name]:swatch.value});
          hex.textContent=String(next?.values?.[control.name]||swatch.value).toUpperCase();
        };
        row.append(swatch,hex);
      } else {
        row.append(el('output','dim',String(value??'')));
      }
    }
    const active=activeSelenaPresets(material);
    const summary=summarizeModifiedParams(model,[active.look,active.finish]);
    const badge=el('span','dim',summary.count?`${summary.count} modified · ${summary.groups.join(', ')}`:'No modified parameters');
    badge.dataset.modifiedParamBadge='true';
    badge.dataset.modifiedParamSummary=String(summary.count);
    badge.setAttribute('aria-label',summary.count?`${summary.count} modified parameters in ${summary.groups.join(', ')}`:'No modified parameters');
    badge.title=summary.count?`Changed groups: ${summary.groups.join(', ')}`:'All parameters match the active look and finish';
    badge.style.cssText='display:inline-block;padding:3px 8px;border:1px solid currentColor;border-radius:999px;margin:4px 0;font-size:11px';
    panel.append(badge);
    const addPresetButtons=(label,presets,kind)=>{
      panel.append(el('small','dim',label));
      for(const preset of presets) {
        const button=action(preset.label,()=>applySelenaPresentationPreset(material,kind,preset),'section-btn');
        button.title=preset.description;
        button.setAttribute('aria-pressed',String(active[kind]?.id===preset.id));
        panel.append(button);
      }
    };
    addPresetButtons('Look',LOOK_PRESETS,'look');
    addPresetButtons('Material finish',MATERIAL_FINISH_PRESETS,'finish');
    for(const preset of model.presets)panel.append(action(preset.name,()=>{
      const current=selenaParamModels.get(material),next=applyPreset(current,preset),changes={};
      for(const [name,value] of Object.entries(next.values||{}))if(current.values?.[name]!==value)changes[name]=value;
      selenaParamModels.set(material,next);
      if(Object.keys(changes).length)pushLiveUniformPatch(material,buildLiveUniformPatch(next,changes));
      renderSelenaParams();
    },'section-btn'));
    panel.append(action('Copy preset',async()=>{
      const current=selenaParamModels.get(material);
      let code=formatPresetCode(material,current?.values||{});
      try {
        const response=await fetch('/gosx/dev/selena/export-preset?format=selena',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({material,values:current?.values||{}})});
        if(response.ok)code=await response.text();
      } catch {}
      if(!navigator.clipboard?.writeText)throw new Error('Clipboard access is unavailable');
      await navigator.clipboard.writeText(code);
      status('Copied '+material+' Selena preset');
    },'section-btn'));
    panel.append(action('Copy Go Snippet',async()=>{
      const current=selenaParamModels.get(material),selection=activeSelenaPresets(material);
      const code=formatGoSceneSnippet(current,selection.look,selection.finish);
      if(!navigator.clipboard?.writeText)throw new Error('Clipboard access is unavailable');
      await navigator.clipboard.writeText(code);
      status('Copied '+material+' Go scene snippet');
    },'section-btn'));
  }
}
function pointTools() {
  const group=section('Point selection','frame');
  const [min,max]=[activeMesh.bounds.min[0],activeMesh.bounds.max[0]];
  let range=1;
  const input=el('input');input.type='range';input.min=0;input.max=1;input.step=.01;input.value=1;
  input.setAttribute('aria-label','X selection fraction');
  const count=el('span','dim');
  const selectedIndices=()=>selectSplats(activeMesh,{min:activeMesh.bounds.min,max:[min+(max-min)*range,...activeMesh.bounds.max.slice(1)]});
  input.oninput=()=>{range=+input.value;input.style.setProperty('--amount',100*range+'%');count.textContent=String(selectedIndices().length);};
  input.oninput();
  line(group,'X range').append(input,count);
  function apply(options) {
    activeMesh=editSplats(activeMesh,selectedIndices(),options);
    stage.geometry(activeMesh);
    scheduleDraw();inspect();
    status('Edited point preview. Export PLY to keep these point colors and positions.');
  }
  group.append(action('Brighten selection',()=>apply({exposure:.5}),'section-btn'),
    action('Hide selection',()=>apply({hide:true}),'section-btn'),
    action('Reset points',()=>{activeMesh=sourceMesh;stage.geometry(activeMesh);inspect();scheduleDraw();},'section-btn'),
    action('Export preview as PLY',()=>download('selection.ply',encodePLY(activeMesh),'application/octet-stream'),'section-btn'));
  group.append(el('small','dim','Point-only preview · '+activeMesh.positions.length/3+' of '+(sourceMesh.total||sourceMesh.positions.length/3)));
}

function addOption(select,value,label) {
  const option=el('option','',label);
  option.value=value;select.append(option);
}
function viewChanged() {
  const view=$('view').value, spatial=view==='Physics';
  visual.wireframe=view==='Wireframe';
  $('stage').hidden=spatial||!!scene;
  $('project').hidden=spatial||!scene;
  $('spatial').hidden=!spatial;
  $('viewportHint').hidden=$('gizmo').hidden=spatial||!!scene;
  document.querySelector('.corner').hidden=!!scene&&!spatial;
  if(scene) {
    try{scene.debug(spatial||view==='Shaded'?'':view);}
    catch(e){if(view!=='Shaded'&&!spatial){$('view').value='Shaded';problem(e);}}
  }
  resize();
}
function gridState() {
  $('grid').hidden=!!scene;
  $('grid').setAttribute('aria-pressed',String(!!row('floor')?.fields.visible));
}
function refreshScene(name) {
  frameGraphSnapshot=null;
  original=structuredClone(rows);
  history.clear();transient.clear();pending.clear();workspaceChanged=false;
  if(joined){joined.close();joined=null;$('peers').textContent='';$('share').setAttribute('aria-pressed','false');}
  selected=rows[0]?.id;
  channel='rotationY';
  $('open').querySelector('span').textContent=name;
  $('rootName').querySelector('b').textContent=name;
  $('filter').value='';
  $('detach').hidden=!scene&&!assetURL;
  $('fit').hidden=Boolean(scene);
  $('surfaces').replaceChildren();
  for(const s of scene?.surfaces||[]) addOption($('surfaces'),s.id,s.id);
  $('surfaces').hidden=!scene||scene.surfaces.length<2;
  if(scene)$('surfaces').value=scene.id;
  $('view').replaceChildren();
  addOption($('view'),'Shaded','Shaded');
  if(!scene)addOption($('view'),'Wireframe','Wireframe');
  else for(const [id,label] of [['depth','Camera depth'],['normal','Normals'],['rough','Roughness'],['albedo','Albedo'],['sss','Subsurface'],['atlas','Shadow atlas'],['vsm','VSM pages'],['ddgi','Irradiance'],['meshlets','Meshlets'],['triangles','Triangles'],...Array.from({length:4},(_,i)=>['c'+i,'Cascade '+(i+1)])]) addOption($('view'),id,label);
  addOption($('view'),'Physics',scene?'Physics':'Bounds');
  timeline.replace(scene||assetURL?[]:keys());
  timeline.seek(0);
  gridState();viewChanged();tree();inspect();assets();updateButtons();
  const tel=scene?.telemetry()?.snapshot;
  $('counts').textContent='';
  $('backend').textContent=scene?String(tel?.backend||tel?.renderer||'Project'):'WebGL2 fallback preview';
  setMode('scene');
  const saved=(()=>{try{return storage().load();}catch{return null;}})();
  if(saved) guard(()=>restore(saved));
  else status(scene?'Connected to '+scene.id:assetURL?'Local preview':'Local study');
}
function localStudy() {
  navigation++;
  scene=null;project='';sourceFile='';assetURL='';
  $('project').removeAttribute('src');
  $('load').hidden=true;
  activeMesh=sourceMesh=null;
  rows=study();
  textureRequest++;textureLabel='';
  stage?.geometry(null);stage?.texture(null);
  attachFrameGraphFrame(null);
  refreshScene('Material study');
}
async function loadProject(input,id='',file='') {
  const path=projectPath(input,location.origin);
  if(path==='/'&&input.trim()!=='/'&&input.trim()!==location.origin+'/')
    throw new Error('Choose a project route on this dev server');
  const seq=++navigation;
  const frame=$('project');
  $('load').textContent='Opening '+path;
  $('load').hidden=false;
  if(path!==project||!frame.hasAttribute('src'))frame.src=path;
  const start=performance.now();
  let result=null;
  try {
    while(performance.now()-start<12000) {
      if(seq!==navigation)return;
      if(frame.contentWindow.location.pathname!==location.pathname &&
          frame.contentWindow.location.href!== 'about:blank' &&
          frame.contentWindow.location.origin===location.origin) {
        result=openScene(frame.contentWindow,id);
        if(result&&result.rows().length)break;
      }
      await new Promise(resolve=>setTimeout(resolve,120));
    }
    if(!result)throw new Error('No Scene3D surface found at '+path+'. Enable the project debug API and open the scene route.');
    project=path;scene=result;sourceFile=file;assetURL='';
    activeMesh=sourceMesh=null;
    rows=scene.rows();
    refreshScene(scene.id);
    attachFrameGraphFrame(frame.contentWindow);
  } finally {
    if(seq===navigation)$('load').hidden=true;
  }
}
function entry(tile,title,hint,onClick) {
  const button=action('',onClick,'asset'),copy=el('span','',title);
  copy.append(el('small','',hint));
  button.title=title;button.append(tile,copy);$('assets').append(button);
}
function assets() {
  $('assets').replaceChildren();
  let count=0;
  if(!scene) {
    const swatch=el('div','thumb swatch');swatch.style.setProperty('--tint',row('knot').fields.color);
    entry(swatch,'Surface','Material',()=>select('knot',true));
    entry(iconBox('cube'),row('knot').name,activeMesh?.mode==='points'?'Point preview':'Mesh',()=>select('knot',true));
    count=2;
    if (activeMesh?.mode !== 'points') {
      const weave=el('div','thumb weave');
      entry(weave,'Woven leather','Sample texture',()=>useAsset({
        name:'copper-weave.webp',url:'/gosx/dev/studio/copper-weave.webp',sample:true,
      }));
      count++;
    }
  }
  for(const asset of [...files.list(),...collection]) {
    const name=asset.name||asset.path, ext=assetType(name);
    const thumb=ext==='texture'?el('img','thumb'):iconBox(ext==='splat'?'grid':'cube');
    if(thumb.tagName==='IMG'){thumb.loading='lazy';thumb.alt='';thumb.src=asset.url;}
    const size=asset.bytes===undefined?'':(asset.bytes>=1048576?(asset.bytes/1048576).toFixed(1)+' MiB':Math.ceil(asset.bytes/1024)+' KiB');
    entry(thumb,name,(asset.path?'Project':'Local')+' · '+size,()=>useAsset(asset));count++;
  }
  $('assetCount').textContent=count;
}
async function refreshAssets() {
  const res=await fetch('/gosx/dev/studio/assets',{cache:'no-store'});
  if(!res.ok)throw new Error('Could not list project assets');
  const data=await res.json();
  collection=data.assets.filter(a=>a && typeof a.url==='string' && ['texture','glb','splat'].includes(assetType(a.path))
    && new URL(a.url,location.origin).origin===location.origin);
  assets();
}
function clearTexture() {
  textureRequest++;
  stage?.texture(null);
  textureLabel='';
  inspect();scheduleDraw();
  status('Texture cleared');
}
async function useAsset(asset) {
  const request=++textureRequest;
  const route=navigation;
  if(!stage)throw new Error('Local asset previews require WebGL2');
  const name=asset.name||asset.path,kind=assetType(name);
  if(asset.bytes>128*1024*1024)throw new Error('This asset exceeds the local preview budget');
  const file=files.file(asset.url);
  const res=file || await fetch(asset.url);
  if(!file && !res.ok)throw new Error('Asset unavailable: '+name);
  if(kind==='texture') {
    const bitmap=await createImageBitmap(file || await res.blob());
    try {
      if(request!==textureRequest || route!==navigation)return;
      if(scene || activeMesh?.mode==='points')localStudy();
      stage.texture(bitmap);
      textureLabel=name;
      record(row('knot'),'color','#ffffff');
      if(asset.sample) {
        record(row('knot'),'metalness',.04);
        record(row('knot'),'roughness',.52);
      }
      select('knot');setMode('scene');
      status('Previewing '+name+' with triplanar mapping');
    } finally {bitmap.close();}
    return;
  }
  const mesh=readGeometry(new Uint8Array(await res.arrayBuffer()),name);
  if(request!==textureRequest || route!==navigation)return;
  localStudy();
  activeMesh=sourceMesh=mesh;assetURL=asset.url;
  rows[0].name=name;
  rows[0].kind=mesh.mode==='points'?'Point cloud':'Mesh';
  Object.assign(rows[0].fields,{color:'#ffffff',metalness:.06,rotationX:0,rotationY:0,rotationZ:0});
  stage.geometry(mesh);refreshScene(name);
}
async function importFiles(input) {
  for(const file of input) {
    try {
      if(file.name.toLowerCase().endsWith('.json')) {
        if(file.size>1048576)throw new Error('Patch exceeds 1 MiB');
        await restore(await file.text());
      } else {
        const asset=await files.add(file);
        assets();await useAsset(asset);
      }
    } catch(e){problem(e);}
  }
  $('files').value='';
}
async function restore(text) {
  const patch=parseScenePatch(text);
  if(patch.sceneId!==sceneID())throw new Error('This session belongs to another scene');
  for(const change of patch.edits) {
    const item=row(change.nodeId);
    if (!item||!Object.hasOwn(item.fields,change.field)||typeof item.fields[change.field]!==typeof change.value) throw new Error('Unavailable property '+change.field);
    const before=JSON.stringify(item.fields[change.field]);
    if(before!==JSON.stringify(change.expected)&&before!==JSON.stringify(change.value)) throw new Error('The project changed at '+change.nodeId+'.'+change.field);
  }
  for(const edit of patch.edits)record(row(edit.nodeId),edit.field,edit.value);
  if(patch.graph){setupGraph();graph.replace(patch.graph);compileGraph(patch.graph);}
  timeline.replace(patch.tracks);
  inspect();tree();assets();status('Session restored');
}
function stopPreview() {cancelAnimationFrame(previewTick);previewTick=0;}
function startPreview() {
  if(mode!=='material'||!preview||previewTick)return;
  const start=performance.now();
  const tick=now=>{
    previewTick=0;
    if(mode!=='material'||document.hidden)return;
    preview.render(previewTime+(now-start)/1000);
    if(!matchMedia('(prefers-reduced-motion:reduce)').matches)previewTick=requestAnimationFrame(tick);
  };
  previewTick=requestAnimationFrame(tick);
}
let compileGeneration=0;
async function compileGraph(value) {
  const generation=++compileGeneration;
  try {
    const res=await fetch('/gosx/dev/studio/material',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({graph:value})});
    if(generation!==compileGeneration)return;
    if(!res.ok)throw new Error(await res.text());
    const code=await res.json();
    if(generation!==compileGeneration)return;
    if(!preview.compile(code.glsl))throw new Error(preview.diagnostics.at(-1));
    compiled=code;
    displayCode();
    const caps=code.capabilities;
    const required=caps?.requiredWebGPUFeatures?.length?caps.requiredWebGPUFeatures.join(', '):'none';
    const targets=[code.gles&&'GLES',code.metal&&'Metal'].filter(Boolean).join(', ');
    $('shaderStatus').textContent='Compiled for GLSL and WGSL'+(targets?' · Selena: '+targets:'')+' · WebGPU features: '+required+(caps?.metalFeatureTier?' · '+caps.metalFeatureTier:'');
    startPreview();
  } catch(e){ if(generation===compileGeneration)$('shaderStatus').textContent=e.message; }
}
function displayCode() {
  const key=$('language').textContent.toLowerCase();
  const source=compiled?.[key]||'';
  $('code').value=typeof source==='string'?source:'';
  $('code').readOnly=key!=='glsl';
  $('compile').textContent=key==='glsl'?'Run':'Export';
}
function setupGraph() {
  if(graph)return;
  preview=createPreview($('preview'));
  graph=mountGraph($('graph'),defaultGraph(),value=>{
    workspaceChanged=true;updateButtons();compileGraph(value);
  });
  compileGraph(graph.getGraph());
}

function dialog(title,fields,accept,submit) {
  const dlg=$('dialog'),box=$('dialogBody');
  dlg.querySelector('h1').textContent=title;
  $('alert').textContent='';$('accept').textContent=accept;
  const inputs={};
  box.replaceChildren();
  for (const [key,name,value] of fields) {
    if(!key) {box.append(el('p','dim',name));continue;}
    const tag=el('label','',name);
    const input=el(Array.isArray(value)?'select':'input');
    if(Array.isArray(value))for (const [v,text] of value)addOption(input,v,text);
    else input.value=value||'';
    input.name=key;inputs[key]=input;tag.append(input);box.append(tag);
  }
  $('form').onsubmit=async e=>{
    e.preventDefault();
    $('accept').disabled=true;
    try {
      const result=await submit(Object.fromEntries(Object.entries(inputs).map(([key,input])=>[key,input.value])));
      if(result!==false)dlg.close();
    } catch(err){$('alert').textContent=err.message;}
    finally {$('accept').disabled=false;}
  };
  dlg.showModal();
  Object.values(inputs)[0]?.focus();
}
function save() {
  if(!scene) {
    storage().save(sessionPatch());
    workspaceChanged=false;updateButtons();status('Session saved in this browser');
    return;
  }
  const count=history.entries().length;
  const choices=[['session','Save browser session']];
  if(count)choices.unshift(['source','Update source literals']);
  dialog('Save changes',[['kind','Destination',choices],['file','Source path (.go or .gsx)',sourceFile],
    [null,count+' changed fields. The dev server checks the old values before writing source. The graph and timeline stay in your browser session.']],
    'Save',async values=>{
      if(values.kind==='source') {
        await saveSource(original,history.entries(),values.file);
        original=structuredClone(rows);history.clear();sourceFile=values.file;
      }
      storage().save(sessionPatch());workspaceChanged=false;updateButtons();
      status(values.kind==='source'?'Source and session saved':'Session saved in this browser');
    });
}
function exportData() {
  const options=[['patch','Scene patch (.json)'],['graph','Material graph (.json)']];
  if(scene)options.push(['preview','Project preview (.html)']);
  if(activeMesh?.mode==='points')options.push(['ply','Point preview (.ply)']);
  dialog('Export',[['kind','Format',options],[null,'Patches store property edits, the graph and keyframes. Project previews run on the same dev server.']],
    'Download',({kind})=>{
      const patch=sessionPatch();
      if(kind==='preview')download('scene-preview.html',buildPreviewBundle({projectPath:project,sceneId:sceneID(),patch,title:sceneID()}),'text/html');
      else if(kind==='ply')download('selection.ply',encodePLY(activeMesh),'application/octet-stream');
      else if(kind==='graph')download('surface.json',JSON.stringify(graph?.getGraph()||defaultGraph(),null,2));
      else download('scene.patch.json',patch);
    });
}
function share() {
  if(joined) {
    joined.close();joined=null;$('peers').textContent='';
    $('share').setAttribute('aria-pressed','false');status('Session sync stopped');return;
  }
  dialog('Sync editor tabs',[['room','Room name','studio'],[null,'Other tabs on this origin with the same project, scene, and room will receive property edits.']],
    'Connect',({room})=>{
      joined=joinStudio([project,sceneID(),room].join('|'),{
        onEdit(edit) {
          const item=row(edit.nodeId);
          if(item&&Object.hasOwn(item.fields,edit.field))record(item,edit.field,edit.value,{receive:true});
        },
        onPeers(peers){$('peers').textContent=(peers.length+1)+' tabs';},onError:problem,
      });
      $('share').setAttribute('aria-pressed','true');
      status('Sync enabled for '+room);
    });
}
function reset() {
  const item=row(selected),before=original.find(r=>r.id===selected);
  if(!item||!before)return;
  for(const key of Object.keys(item.fields)) {
    if(JSON.stringify(valueOf(item,key))!==JSON.stringify(before.fields[key]))record(item,key,before.fields[key]);
  }
  inspect();gridState();
}
function orbit(x,y,end) {
  const obj=row('knot');if(scene||!obj)return;
  record(obj,'rotationX',x,{preview:!end});
  record(obj,'rotationY',y,{preview:!end});
  axis({...obj.fields,rotationX:x,rotationY:y});
}
$('open').onclick=()=>dialog('Open project',[['path','Scene route',project||'/'],['id','Surface ID (optional)',scene?.id||''],['file','Source path (optional)',sourceFile],
  [null,'Open a page served by this GoSX dev server. Unsaved changes in the current workspace will be replaced.']],
  'Open',({path,id,file})=>loadProject(path.trim(),id.trim(),file.trim()));
$('share').onclick=share;
$('cancel').onclick=$('close').onclick=()=>$('dialog').close();
$('filter').oninput=tree;
$('save').onclick=()=>guard(save);
$('export').onclick=exportData;
$('refresh').onclick=()=>guard(refreshAssets);
$('undo').onclick=()=>moveHistory('undo');
$('redo').onclick=()=>moveHistory('redo');
$('reset').onclick=reset;
$('grid').onclick=()=>{const floor=row('floor');record(floor,'visible',!floor.fields.visible);gridState();inspect();};
$('fit').onclick=()=>{stage?.reset();scheduleDraw();};
$('detach').onclick=localStudy;
$('view').onchange=viewChanged;
$('surfaces').onchange=()=>guard(()=>loadProject(project,$('surfaces').value,sourceFile));
$('files').onchange=()=>importFiles([...$('files').files]);
$('drop').onclick=$('import').onclick=()=>$('files').click();
$('language').onclick=()=>{
  const languages=['GLSL','WGSL','GLES','Metal'];
  const index=languages.indexOf($('language').textContent);
  $('language').textContent=languages[(index+1)%languages.length];
  displayCode();
};
$('compile').onclick=()=>{
  const language=$('language').textContent.toLowerCase();
  if(language!=='glsl') {download('surface.'+language,$('code').value,'text/plain');return;}
  if(preview?.compile($('code').value)) {
    $('shaderStatus').textContent='GLSL preview updated';
    preview.render(previewTime);
  } else $('shaderStatus').textContent=preview?.diagnostics.at(-1)||'Shader unavailable';
};
for (const tab of document.querySelectorAll('button[data-mode]'))tab.onclick=()=>guard(()=>setMode(tab.dataset.mode));
for (const tab of document.querySelectorAll('button[data-pane]'))tab.onclick=()=>switchPane(tab.dataset.pane);
document.addEventListener('keydown',e=>{
  if($('dialog').open)return;
  const key=e.key.toLowerCase(),mod=e.metaKey||e.ctrlKey;
  if(mod&&key==='s'){e.preventDefault();guard(save);return;}
  if(e.target.matches('input,textarea,select,[contenteditable]'))return;
  if(mod&&key==='z'){e.preventDefault();moveHistory(e.shiftKey?'redo':'undo');}
  if (!mod && key === 'f' && !scene) $('fit').click();
});
window.addEventListener('dragover',event=>{
  if(!event.dataTransfer.types.includes('Files'))return;
  event.preventDefault();document.body.classList.add('dragging');
});
window.addEventListener('dragleave',e=>{if(!e.relatedTarget)document.body.classList.remove('dragging');});
window.addEventListener('drop',e=>{
  e.preventDefault();document.body.classList.remove('dragging');
  if(e.dataTransfer.files?.length)importFiles([...e.dataTransfer.files]);
});
document.addEventListener('visibilitychange',()=>{if(!document.hidden){startPreview();resize();}});
const observer=new ResizeObserver(resize);
observer.observe($('viewport'));
window.addEventListener('pagehide',e=>{
  if(e.persisted)return;
  if(ownsDevEvents)devEvents.close();
  observer.disconnect();clearInterval(profileTimer);cancelAnimationFrame(commandFrame);
  stopPreview();files.dispose();timeline.dispose();graph?.dispose();preview?.dispose();stage?.dispose();profiler.dispose();joined?.close();
});
try {stage=mountStage($('stage'),orbit);}
catch(err) { $('load').textContent=err.message;$('load').hidden=false;problem(err); }
refreshScene('Material study');
if(!stage){$('backend').textContent='No WebGL2';status('Local preview unavailable',true);}
guard(refreshAssets);
window.addEventListener('gosx:scene3d:frame-graph',receiveFrameGraph);
devEvents.addEventListener('selena',receiveSelenaUpdate);
profileTimer=setInterval(profile,400);
if(params.has('project'))guard(()=>loadProject(params.get('project'),params.get('surface')||'',params.get('file')||''));
