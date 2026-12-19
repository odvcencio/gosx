import assert from 'node:assert/strict';
import test from 'node:test';
import {openScene} from './bridge.mts';

function fake() {
  const state = {objects: new Map([['a', {id:'a',name:'A',x:1,y:2,z:3,visible:true}], ['b',{id:'b',x:9}]]), lights:new Map(), models:[],instancedMeshes:[]};
  const mount = {id:'mount', __gosxScene3DState:state};
  const sent = [];
  const win = {document:{querySelectorAll:()=>[mount]}, __gosx_scene3d_debug:{listSurfaces:()=>[{id:'surface'}],inspect:id=>({id,mountID:'mount'})},
    __gosx:{scene3d:{dispatchCommands:async (m, commands)=>{sent.push(commands); return {applied:true};}}}};
  return {win,state,sent};
}

test('openScene adapts surfaces and dispatches serialized independent property writes without mutation', async () => {
  const {win,state,sent}=fake(), scene=openScene(win);
  assert.equal(scene.id,'surface');
  assert.deepEqual(scene.surfaces,[{id:'surface'}]);
  assert.deepEqual(scene.rows().map(r=>r.id),['a','b']);
  const one=scene.edit('a','x',4), two=scene.edit('a','y',8);
  assert.equal(state.objects.get('a').x,1);
  await Promise.all([one,two]);
  assert.deepEqual(sent,[[{kind:2,objectId:'a',data:{x:4}}],[{kind:2,objectId:'a',data:{y:8}}]]);
  assert.deepEqual(scene.rows()[0].fields,{x:1,y:2,z:3,visible:true});
  assert.deepEqual(scene.rows()[1].fields,{x:9});
});

test('missing scene returns null and unsupported fields fail without sending', async () => {
  assert.equal(openScene({}),null);
  const {win,sent}=fake(), scene=openScene(win);
  await assert.rejects(scene.edit('a','rotation',[0,1,0]),/Unsupported/);
  assert.equal(sent.length,0);
  assert.throws(()=>scene.seek(1),/not supported/);
});

test('does not mount or dispatch absent command bus', async () => {
  const {win,sent}=fake(); delete win.__gosx.scene3d;
  const scene=openScene(win);
  await assert.rejects(scene.edit('a','x',2),/unavailable/);
  assert.equal(sent.length,0);
});

test('seeking pauses the correct surface and missing mounts never edit another scene', async () => {
  const {win, sent}=fake(), mount=win.document.querySelectorAll()[0];
  let clock;
  mount.__gosxScene3DHandle={setAnimationClock:c=>clock=c};
  const scene=openScene(win);
  scene.seek(1.25);
  assert.deepEqual(clock,{timeSeconds:1.25,paused:true});
  win.__gosx_scene3d_debug.inspect=()=>({mountID:'other'});
  assert.equal(scene.rows().length,0);
  await assert.rejects(scene.edit('a','x',4),/unavailable/);
  assert.equal(sent.length,0);
});
