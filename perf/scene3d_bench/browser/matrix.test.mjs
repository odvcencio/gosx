import test from 'node:test';
import assert from 'node:assert/strict';
import { compareHardware } from './matrix.mjs';
const profile={target:'AMD Windows',os:'Windows',gpu:'AMD GPU',browser:'Chrome',driver:'driver 1',device:'device 1'};
const trial=(extra={})=>({engine:'gosx',backend:'webgpu',workload:'fast-camera',width:1280,height:720,mode:'presented',frames:240,warmup:60,round:0,fixtureHash:'fixture',quality:'unlit-noaa',version:'build',inputHash:'input',status:'ok',software:false,browser:'Chrome',adapter:'adapter',...extra});
const report=(trials,extra={})=>({trials,hardwareProfile:profile,...extra});

test('missing reports and unaudited identity stay unavailable and unassigned',()=>{
  const r=compareHardware([{},report([trial()],{hardwareProfile:{target:'AMD Windows'}})]);
  assert.equal(r.rows[0].target,'unassigned'); assert.equal(r.rows[0].unavailable,1);
  assert.equal(r.issues[0].status,'unavailable');
});
test('duplicate trial inputs are excluded rather than merged',()=>{
  const row=compareHardware([report([trial(),trial()])]).rows[0];
  assert.equal(row.measured,1); assert.equal(row.duplicates,1);
});
test('D3D and GL backends have separate evidence rows',()=>{
  const rows=compareHardware([report([trial({backend:'d3d11'}),trial({backend:'webgl2',round:1})])]).rows;
  assert.equal(rows.length,2); assert.notEqual(rows[0].backend,rows[1].backend);
});
test('software correctness is separate from hardware measurements',()=>{
  const row=compareHardware([report([trial({software:true})])]).rows[0];
  assert.equal(row.measured,0); assert.equal(row.software.measured,1);
});
test('invalid quality match never produces a geometric mean',()=>{
  const a=trial(),b=trial({round:1,width:1920});
  const out=compareHardware([report([a,b],{summary:{cases:[{workload:a.workload,backend:a.backend,metric:'frame.p50',ratio:1}]}})]);
  assert.equal(out.rows[0].geometricMeans.length,0);
});
test('mobile partial soak does not imply a 30-minute result',()=>{
  const p={...profile,target:'iPhone Safari'};
  const row=compareHardware([report([trial({durationSeconds:1200})],{hardwareProfile:p})]).rows[0];
  assert.equal(row.mobile30min,'unavailable'); assert.equal(row.sustained60min,'unavailable');
});

test('runner profiles, repeated peers, measured duration and quality control the matrix', () => {
  const hardwareProfile = { ...profile, target:'Adreno Chrome', os:'Android', gpu:'Adreno' };
  const trials = [];
  for (const engine of ['gosx','three','playcanvas']) for (const round of [0,1,2]) {
    trials.push(trial({engine,round,hardwareProfile,matched:true,device:'webgpu:Adreno',hardware:true,
      selectedBackend:'webgpu',visualMatch:true,frameHashes:['a','b','c'],browserVersion:'159',
      animationHash:'clock',inputHash:engine+'-hash',cpu:{p50:engine==='gosx'?2:engine==='three'?5:4},
      elapsedMs:1800001,soak:{deviceLosses:0,validationErrors:0}}));
  }
  const data = { createdAt:'sample', trials };
  const [row] = compareHardware([data,data]).rows;
  assert.equal(row.target,'Adreno Chrome');
  assert.equal(row.duplicates,9);
  assert.equal(row.measured,9);
  assert.equal(row.mobile30min,'measured');
  assert.equal(row.sustained60min,'unavailable');
  assert.equal(row.geometricMeans.length,1);
  assert.equal(row.geometricMeans[0].peerOverGoSX,2);
  assert.deepEqual(row.geometricMeans[0].fastestPeers,['playcanvas']);
  trials[1].matched = false;
  assert.equal(compareHardware([data]).rows[0].geometricMeans.length,0);
  trials[1].matched = true; trials[1].inputHash='different';
  assert.equal(compareHardware([data]).rows[0].geometricMeans.length,0);
});
