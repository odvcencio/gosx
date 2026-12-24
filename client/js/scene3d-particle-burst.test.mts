import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import test from 'node:test';
import { transpileRuntimeSource } from "./runtime-source.ts";

const ts = createRequire(new URL('../runtime/package.json', import.meta.url))('typescript');
const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');

interface ParticleEmitter { once: boolean }
interface ParticleMaterial { size: number; opacityEnd: number; softDistance?: number }
interface ComputeParticles { id: string; count?: number; emitter?: ParticleEmitter; material?: ParticleMaterial }
interface BurstPlan {
  id: string; delay: number; duration: number;
  particles: { id: string; count: number; emitter: ParticleEmitter; material: ParticleMaterial };
}
interface StubCommand { kind: number; objectId?: string; data: object }
interface Playback {
  finished: Promise<{ finished: boolean; suppressed?: boolean; reason?: string }>;
  cancel(): void;
}
interface TimelinePlayback extends Playback { seek(seconds: number): void }
interface StubHandle {
  __gosxScene3DCommandReady?: boolean;
  applyCommands(commands: StubCommand[]): void | Promise<void>;
  setCamera(): void; dispose(): void;
}
interface SceneMount {
  isConnected: boolean;
  __gosxScene3DState: { points: object[]; computeParticles: ComputeParticles[]; waterSystems: object[] };
  __gosxScene3DHandle?: StubHandle;
  getAttribute?(): string;
}
interface FakeScript { src: string; nonce?: string; crossOrigin: string; referrerPolicy: string; onload(): void; onerror(): void }
interface FakeDocument {
  body: object; documentElement: object; scrollingElement: object;
  head?: { appendChild(script: FakeScript): void };
  addEventListener(): void; querySelector(): { nonce: string } | null;
}
type MotionListener = (media: { matches: boolean }) => void;

const fixture: BurstPlan = JSON.parse(read('../../scene/testdata/particle_burst.json'));
const timelineFixture = JSON.parse(read('../../scene/testdata/timeline.json'));
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

function runtime(reduce = false, features = ['particle-burst']) {
  let clock = 0, frameID = 0;
  const frames = new Map<number, FrameRequestCallback>(), listeners = new Set<MotionListener>(), writes: StubCommand[][] = [];
  const media = { matches: reduce, addEventListener(_event: string, fn: MotionListener) { listeners.add(fn); }, removeEventListener(_event: string, fn: MotionListener) { listeners.delete(fn); } };
  const body = { nodeType: 1, querySelectorAll() { return []; } };
  const document: FakeDocument = { body, documentElement: body, scrollingElement: body, addEventListener() {}, querySelector() { return null; } };
  const window: import('node:vm').Context = { __gosx: {}, __gosx_scene3d_api: {}, console, matchMedia: () => media, addEventListener() {},
    requestAnimationFrame(fn: FrameRequestCallback) { frames.set(++frameID, fn); return frameID; }, cancelAnimationFrame(id: number) { frames.delete(id); } };
  const context = vm.createContext({ window, document, console, performance: { now: () => clock }, Date, setTimeout, clearTimeout });
  vm.runInContext(read('bootstrap-src/06-motion-core.ts'), context);
  vm.runInContext(ts.transpileModule(read('../runtime/scene3d/command-runtime.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  vm.runInContext(transpileRuntimeSource('../runtime/host/compatibility.ts'), context);
  vm.runInContext(ts.transpileModule(read('../runtime/scene3d/script-loader.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  vm.runInContext('window.__gosx_scene3d_api.loadPresentation = ensureSceneGatedFeatureLoaded', context);
  context.gosxApplyCurrentScriptNonce = (script: FakeScript) => { script.nonce = document.querySelector()?.nonce; };
  function load(name: string) {
    vm.runInContext(ts.transpileModule(read('../runtime/scene3d/' + name + '.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  }
  for (const name of features) load(name);
  const baselineListeners = listeners.size;
  const state: SceneMount['__gosxScene3DState'] = { points: [{ id: 'stars' }], computeParticles: [{ id: 'smoke', count: 2 }], waterSystems: [{ id: 'water' }] };
  const mount: SceneMount = { isConnected: true, __gosxScene3DState: state };
  const handle: StubHandle = { applyCommands(commands) {
    writes.push(clone(commands));
    for (const command of commands) if (command.kind === 6) Object.assign(state, command.data);
  }, setCamera() {}, dispose() { mount.isConnected = false; } };
  mount.__gosxScene3DHandle = handle;
  const api: { attach(plan: BurstPlan, mount: SceneMount, handle: StubHandle, alive: () => boolean): Playback } = window.__gosx_scene3d_api['particle-burst'];
  return { api, load, window, document, context, state, mount, handle, frames, writes, listeners, baselineListeners,
    play(plan = fixture) { return api.attach(plan, mount, handle, () => mount.__gosxScene3DHandle === handle); },
    frame(delta = 20) { clock += delta; const pending = [...frames.values()]; frames.clear(); for (const fn of pending) fn(clock); },
    reduce() { media.matches = true; for (const fn of [...listeners]) fn(media); },
  };
}

test('Go-authored burst waits for contact, preserves layers, fades and expires without continuous work', async () => {
  const r = runtime(), effect = r.play();
  r.frame(); r.frame(100);
  assert.equal(r.state.computeParticles.length, 1);
  r.frame(100);
  assert.equal(r.state.computeParticles.length, 2);
  assert.equal(r.state.computeParticles[1].emitter!.once, true);
  assert.equal(r.state.computeParticles[1].material!.opacityEnd, 0);
  for (let i = 0; i < 8; i++) r.frame(100);
  assert.deepEqual(clone(await effect.finished), { finished: true, suppressed: false });
  assert.deepEqual(clone(r.state), { points: [{ id: 'stars' }], computeParticles: [{ id: 'smoke', count: 2 }], waterSystems: [{ id: 'water' }] });
  const count = r.writes.length; r.frame(); r.frame(); assert.equal(r.writes.length, count);
  assert.equal(r.listeners.size, r.baselineListeners);
});

test('repeating an ID replaces playback with fresh renderer identity and resolves coalesced cleanup', async () => {
  const r = runtime(), plan = { ...clone(fixture), delay: 0, duration: fixture.duration - fixture.delay };
  const first = r.play(plan); r.frame();
  const oldID = r.state.computeParticles[1].id;
  const second = r.play(plan); r.frame();
  assert.deepEqual(clone(await first.finished), { finished: false, reason: 'replaced' });
  assert.notEqual(r.state.computeParticles[1].id, oldID);
  second.cancel(); r.frame();
  assert.equal((await second.finished).reason, 'cancelled');
  assert.equal(r.state.computeParticles.length, 1);
});

test('concurrent bursts share cleanup writes and enforce bounded mount capacity', async () => {
  const r = runtime(), effects: Playback[] = [];
  for (let i = 0; i < 16; i++) { const plan = clone(fixture); plan.id = 'impact-' + i; plan.particles.id = 'gosx-burst/' + plan.id; effects.push(r.play(plan)); }
  const extra = clone(fixture); extra.id = 'extra'; extra.particles.id = 'gosx-burst/extra';
  assert.throws(() => r.play(extra), /capacity/);
  r.frame(); for (let i = 0; i < 10; i++) r.frame(100);
  assert.equal((await Promise.all(effects.map(effect => effect.finished))).length, 16);
  assert.equal(r.state.computeParticles.length, 1);
});

test('authoritative particles supersede pending writes and disposal restores adapters', async () => {
  const r = runtime(), originalApply = r.handle.applyCommands, originalDispose = r.handle.dispose;
  const effect = r.play();
  r.handle.applyCommands([{ kind: 6, data: { points: [], computeParticles: [{ id: 'new' }], waterSystems: [] } }]);
  r.frame(); assert.equal((await effect.finished).reason, 'commands');
  assert.deepEqual(clone(r.state.computeParticles), [{ id: 'new' }]);
  const pending = r.play(); r.handle.dispose(); r.frame();
  assert.equal((await pending.finished).reason, 'disposed');
  assert.equal(r.handle.applyCommands, originalApply); assert.equal(r.handle.dispose, originalDispose);
});

test('initial and changed reduced motion suppress decorative effects and remove listeners', async () => {
  for (const initial of [false, true]) {
    const r = runtime(initial), effect = r.play();
    r.frame(); if (!initial) { r.frame(100); r.frame(100); assert.equal(r.state.computeParticles.length, 2); r.reduce(); }
    r.frame(); assert.deepEqual(clone(await effect.finished), { finished: true, suppressed: true });
    assert.equal(r.state.computeParticles.length, 1); assert.equal(r.listeners.size, r.baselineListeners);
  }
});

test('malformed replacements leave playback intact and caller mutation cannot affect a burst', async () => {
  const r = runtime(), plan = clone(fixture), effect = r.play(plan);
  plan.particles.count = 10000;
  for (const change of [(p: BurstPlan) => p.duration = 0, (p: BurstPlan) => p.particles.count = 0, (p: BurstPlan) => p.particles.emitter.once = false, (p: BurstPlan) => p.particles.material.size = NaN,
    (p: BurstPlan) => p.particles.material.softDistance = -1, (p: BurstPlan) => p.particles.material.softDistance = Infinity]) {
    const bad = clone(fixture); change(bad); assert.throws(() => r.play(bad));
  }
  r.frame(); r.frame(100); r.frame(100); assert.equal(r.state.computeParticles[1].count, 6);
  effect.cancel(); r.frame(); await effect.finished;
});

test('synchronous and asynchronous application failures reject finished and stop playback', async () => {
  for (const asyncFailure of [false, true]) {
    const r = runtime(); r.handle.applyCommands = () => { if (asyncFailure) return Promise.reject(new Error('render failed')); throw new Error('render failed'); };
    const effect = r.play(); const rejected = assert.rejects(effect.finished, /render failed/);
    r.frame(); r.frame(100); r.frame(100); await rejected;
    assert.equal(r.listeners.size, r.baselineListeners);
  }
});

test('unsupported rendering backends reject before allocating an effect', () => {
  const r = runtime(); r.mount.getAttribute = () => 'canvas';
  assert.throws(() => r.play(), /require WebGL or WebGPU/);
  assert.equal(r.state.computeParticles.length, 1);
  assert.equal(r.writes.length, 0);
});

test('timelines and bursts share one adapter in either load and attachment order', async () => {
  for (const order of [['timeline', 'particle-burst'], ['particle-burst', 'timeline']]) {
    const r = runtime(false, order);
    let observers = 0, disconnected = 0;
    r.context.MutationObserver = class {
      constructor() { observers++; }
      observe() {}
      disconnect() { disconnected++; }
    };
    const originalApply = r.handle.applyCommands, originalDispose = r.handle.dispose;
    const plan = { ...clone(fixture), delay: 0, duration: fixture.duration - fixture.delay };
    const timelineAPI = r.window.__gosx_scene3d_api.timeline;
    const playTimeline = (): TimelinePlayback => timelineAPI.attach(timelineFixture, r.mount, r.handle, () => r.mount.__gosxScene3DHandle === r.handle);
    const controls: Record<string, Playback> = {};
    let adapter, teardown;
    for (const feature of order) {
      controls[feature] = feature === 'timeline' ? playTimeline() : r.play(plan);
      adapter ??= r.handle.applyCommands; teardown ??= r.handle.dispose;
      assert.equal(r.handle.applyCommands, adapter);
      assert.equal(r.handle.dispose, teardown);
    }
    assert.equal(r.window.__gosx_scene3d_particle_burst_api, undefined);
    r.frame(); r.frame(100);
    assert.equal(r.state.computeParticles.length, 2);
    r.handle.applyCommands([{ kind: 2, objectId: 'piece', data: { x: 4 } }]);
    assert.equal((await controls.timeline.finished).reason, 'commands');
    assert.equal(r.state.computeParticles.length, 2, 'transform commands preserve bursts');
    const nextTimeline = playTimeline();
    r.handle.applyCommands([{ kind: 6, data: { points: [], computeParticles: [{ id: 'authoritative' }], waterSystems: [] } }]);
    assert.equal((await controls['particle-burst'].finished).reason, 'commands');
    const count = r.writes.length;
    r.frame(100);
    assert.ok(r.writes.slice(count).some(commands => commands.some(command => command.kind === 2)), 'particles preserve timeline playback');
    assert.deepEqual(clone(r.state.computeParticles), [{ id: 'authoritative' }]);
    const pendingBurst = r.play(plan);
    nextTimeline.seek(.3);
    const beforeDispose = r.writes.length;
    r.handle.dispose(); r.frame();
    assert.equal((await nextTimeline.finished).reason, 'disposed');
    assert.equal((await pendingBurst.finished).reason, 'disposed');
    assert.equal(r.writes.length, beforeDispose, 'queued presentation writes cannot revive disposed effects');
    assert.equal(r.handle.applyCommands, originalApply);
    assert.equal(r.handle.dispose, originalDispose);
    assert.equal(observers, 1); assert.equal(disconnected, 1);
    assert.equal(r.listeners.size, r.baselineListeners);
  }
});

test('public bursts coalesce versioned requests, retry failures and wait for compute', async () => {
  const r = runtime(), scripts: FakeScript[] = [];
  delete r.window.__gosx_scene3d_api['particle-burst'];
  r.handle.__gosxScene3DCommandReady = true;
  Object.assign(r.document, {
    querySelector: () => ({ dataset: { gosxScene3dParticleBurstUrl: '/runtime/burst.hash.js?v=1' }, nonce: 'current-page' }),
    createElement: () => ({ setAttribute(this: Record<string, string>, name: string, value: string) {
      this[({ crossorigin: 'crossOrigin', referrerpolicy: 'referrerPolicy' } as Record<string, string>)[name] || name] = value;
    } }), head: { appendChild: (script: FakeScript) => scripts.push(script) },
  });
  vm.runInContext(ts.transpileModule(read('../runtime/scene3d/command-runtime.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, r.context);
  const play = (): Promise<Playback> => r.window.__gosx_scene3d_command_bridge.burstParticles(r.mount, fixture);
  const first = assert.rejects(play(), /failed to load/), second = assert.rejects(play(), /failed to load/);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, '/runtime/burst.hash.js?v=1');
  assert.equal(scripts[0].nonce, 'current-page');
  assert.equal(scripts[0].crossOrigin, 'anonymous');
  assert.equal(scripts[0].referrerPolicy, 'no-referrer');
  scripts[0].onerror(); await Promise.all([first, second]);
  let resolveCompute!: () => void, compute: Promise<void> | undefined, computeLoads = 0;
  r.window.__gosx_ensure_scene3d_compute_loaded = () => compute ||= new Promise<void>(resolve => { computeLoads++; resolveCompute = resolve; });
  const retries = [play(), play()];
  assert.equal(scripts.length, 2);
  r.load('particle-burst'); scripts[1].onload();
  await new Promise(setImmediate);
  assert.equal(computeLoads, 1);
  assert.equal(r.listeners.size, r.baselineListeners, 'effects wait for their compute prerequisite');
  assert.equal(r.writes.length, 0);
  resolveCompute();
  const effects = await Promise.all(retries);
  r.frame(); effects.forEach(effect => effect.cancel()); r.frame();
  await Promise.all(effects.map(effect => effect.finished));
  r.handle.dispose();
});

test('public bursts cannot fetch an unadvertised chunk', async () => {
  const r = runtime(); delete r.window.__gosx_scene3d_api['particle-burst'];
  r.handle.__gosxScene3DCommandReady = true;
  r.document.head = { appendChild() { assert.fail('no fallback request'); } };
  vm.runInContext(ts.transpileModule(read('../runtime/scene3d/command-runtime.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, r.context);
  await assert.rejects(r.window.__gosx_scene3d_command_bridge.burstParticles(r.mount, fixture), /URL was not advertised/);
});

test('builtin particle WGSL avoids switch statements rejected by Chrome WebGPU', () => {
  const source = read('../runtime/scene3d/compute.ts');
  const start = source.indexOf('var SCENE_COMPUTE_PARTICLE_SOURCE');
  const end = source.indexOf('].join("\\n");', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const wgsl = source.slice(start, end);
  assert.equal(wgsl.includes('switch'), false);
  for (const emitter of ['emitSphere(index, p)', 'emitDisc(index, p)', 'emitSpiral(index, p)', 'emitPoint(index, p)'])
    assert.ok(wgsl.includes(emitter), emitter);
  assert.match(wgsl, /if \(p\.emitterKind == 1u\)/);
  assert.match(wgsl, /else if \(p\.emitterKind == 2u\)/);
  assert.match(wgsl, /else if \(p\.emitterKind == 3u\)/);
  assert.match(wgsl, /return emitPoint\(index, p\);[\s\S]*?fn particleLifetime/);
  for (const [kind, force] of [[0, 'applyGravity'], [1, 'applyWind'], [2, 'applyTurbulence'], [3, 'applyOrbit'], [4, 'applyDrag'], [5, 'applyRadial']] as const)
    assert.ok(wgsl.includes(`${kind == 0 ? 'if' : 'else if'} (f.kind == ${kind}u)`) && wgsl.includes(force), force);
});
