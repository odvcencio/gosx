import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './summarize.mts';

function report({mode='uncapped',backend='webgpu',mutate=()=>{}}={}) {
  const trials=[];
  for (let round=0; round<3; round++) for (const engine of ['gosx','three']) {
    const t={engine,backend,workload:'1k-unique-meshes',selectedBackend:backend,matched:true,width:640,height:480,mode,frames:20,warmup:2,fixtureHash:'fixture-hash',quality:'unlit-noaa',animationHash:'clock',
      device:backend+':NVIDIA:arch:vendor',browserVersion:'Chromium 1',round,status:'ok',software:false,hardware:true,
      version:engine+'-v1',inputHash:engine+'-input',frameHashes:['a'],visualMatch:true,
      cpu:{p50:engine==='gosx'?2:4,p95:engine==='gosx'?3:5,p99:engine==='gosx'?4:6},
      gpu:{p50:engine==='gosx'?1:2,p95:engine==='gosx'?2:3,p99:engine==='gosx'?3:4},
      frame:{p50:engine==='gosx'?10:20,p95:engine==='gosx'?11:21,p99:engine==='gosx'?12:22}};
    mutate(t); trials.push(t);
  }
  return {trials};
}

test('summarizes paired CPU and GPU metrics and paced frame metrics with GoSX faster ratio above one', () => {
  const result=summarize(report());
  assert.equal(result.cases.filter(x=>x.metric.startsWith('cpu.')).length,3);
  assert.equal(result.cases.filter(x=>x.metric.startsWith('gpu.')).length,3);
  assert.equal(result.cases.some(x=>x.metric.startsWith('frame.')),false);
  assert.ok(result.cases.find(x=>x.metric==='cpu.p50').ratio > 1);
  const paced=summarize(report({mode:'presented'}));
  assert.equal(paced.cases.filter(x=>x.metric.startsWith('frame.')).length,3);
});

test('does not score fewer than three paired trials and explicitly rejects software, missing captures, and duplicates', () => {
  const few=report(); few.trials= few.trials.filter(t=>t.round<2);
  assert.equal(summarize(few).cases.length,0);
  const bad=report(); bad.trials[0].software=true; bad.trials[1].frameHashes=[];
  bad.trials.push({...bad.trials[2]});
  const result=summarize(bad);
  assert.ok(result.excluded.some(x=>x.reason==='software rendering'));
  assert.ok(result.excluded.some(x=>x.reason==='missing or incomparable captures'));
  assert.ok(result.excluded.some(x=>x.reason==='duplicate round'));
});

test('excludes GPU-incompatible backend and missing timing rather than making a score', () => {
  const incompatible=report(); incompatible.trials[0].backend='webgl2';
  assert.equal(summarize(incompatible).cases.length,0);
  const missing=report(); missing.trials.forEach(t=>{t.gpu=null;});
  const result=summarize(missing);
  assert.ok(result.excluded.some(x=>x.reason==='missing or zero timing'));
  assert.equal(result.cases.some(x=>x.metric.startsWith('gpu.')),false);
});

test('does not rank different workloads or CPU/GPU modes', () => {
  const r=report(); r.trials[1].workload='other';
  assert.equal(summarize(r).cases.length,0);
});

test('compares each peer to its own matched rounds and input hashes independently', () => {
  const r = report();
  for (const t of r.trials.filter(x => x.engine === 'three')) {
    r.trials.push({...t,engine:'playcanvas',version:'pc',inputHash:'playcanvas-input'});
  }
  const parsed = summarize(r);
  assert.deepEqual(new Set(parsed.cases.map(t => t.engine)), new Set(['three','playcanvas']));
  r.trials.at(-1).inputHash = 'changed';
  assert.deepEqual(new Set(summarize(r).cases.map(t => t.engine)), new Set(['three']));
  const frozen = JSON.stringify(r);
  summarize(r);
  assert.equal(JSON.stringify(r), frozen);
});

test('invalidates duplicated round slots instead of keeping the first occurrence', () => {
  const r = report();
  r.trials.push({...r.trials[0]});
  assert.equal(summarize(r).cases.length, 0);
});

test('rejects unverified paths, fallback renderers, invalid captures and missing evidence', () => {
  for (const change of [{hardware:false},{matched:false},{selectedBackend:'webgl2'},{warmup:-1},
    {device:'unknown'},{workload:'dense-pbr'},{workload:'fast-camera',frameHashes:['a','a','a']}]) {
    assert.equal(summarize(report({mutate:t=>Object.assign(t,change)})).cases.length,0);
  }
});

test('pairs animated agents only with three distinct captures at the same quality and clock', () => {
  const agents = () => report({mutate:t=>Object.assign(t, {
    workload:'10k-animated-agents',frameHashes:['start','middle','end'],animationHash:'rigid-agents',
  })});
  const paired = summarize(agents());
  assert.equal(paired.cases.length,6);
  assert.ok(paired.cases.every(c => c.animationHash==='rigid-agents' && c.quality==='unlit-noaa'));
  for (const change of [
    {animationHash:undefined}, {animationHash:'different-clock'}, {quality:'lit'},
    {frameHashes:['start']}, {frameHashes:['a','b','a']}, {frameHashes:['a','a','a']},
    {deviceInfo:{fallback:true}},
  ]) {
    const input = agents();
    Object.assign(input.trials[1],change);
    assert.equal(summarize(input).cases.length,0,JSON.stringify(change));
  }
  const zero = agents();
  zero.trials[0].gpu.p50 = 0;
  assert.ok(!summarize(zero).cases.some(c=>c.metric==='gpu.p50'));
});

test('pairs the skinned, post-effect, splat and streamed scenes', () => {
  const summary = (workload, frameHashes) => summarize(report({mutate:t=>Object.assign(t,{workload,frameHashes})})).cases.length;
  for (const workload of ['500-skinned-rigs','100k-splats','1m-splats','streamed-world']) {
    assert.equal(summary(workload,['a','b','c']),6,workload);
    assert.equal(summary(workload,['a','b','a']),0,workload);
  }
  for (const workload of ['post-bloom-aces','post-ssao-bloom-aces']) assert.equal(summary(workload,['a']),6,workload);
});
