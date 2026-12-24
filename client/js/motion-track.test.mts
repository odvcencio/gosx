import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import inspector from "node:inspector";
import test from "node:test";
import vm from "node:vm";

const read = (file: string) => file.endsWith(".ts")
  ? stripTypeScriptTypes(fs.readFileSync(new URL(file, import.meta.url), "utf8"), { mode: "strip" })
  : fs.readFileSync(new URL(file, import.meta.url), "utf8");
const core = read("./bootstrap-src/06-motion-core.ts");
const track = read("../runtime/motion/track.ts"), transport = read("../runtime/motion/transport.ts");
const fixtures: Array<{ signal: { frames: object[]; interp?: number }; samples: Array<[time: number, want: number]> }> = JSON.parse(read("../../motion/testdata/track_signal_golden.json"));
interface MotionSignal<T> {
  get(): T;
  set(value: T): void;
  subscribe(listener: () => void, options: { immediate: boolean }): () => void;
  dispose(): void;
}
interface SceneBinding { target: string; node?: string; property: string; }
interface TrackMotion {
  signal<T>(value: T): MotionSignal<T>;
  mix<T>(from: MotionSignal<T>, to: MotionSignal<T>, weight: MotionSignal<number>): MotionSignal<T>;
  map(input: MotionSignal<number>, inMin: number, inMax: number, outMin: number, outMax: number): MotionSignal<number>;
  bind(signal: MotionSignal<number>, element: object, property: string, unit: string): () => void;
  // The tests also pass frames, options and times that a sampler must reject.
  createTrackSampler(frames: unknown, arity?: 0, interp?: unknown): (time: unknown) => number;
  createTrackSampler(frames: unknown, arity: number, interp?: unknown): (time: number, out?: number[]) => number[];
  attachScene<Value = number>(scene: object, adapter: { write(binding: SceneBinding, value: Value): void; invalidate(): void }): void;
  mountPrograms(root: object): void;
  disposePrograms(root: object): void;
  transport(id: string): { seek(ms: number): void } | null;
}

function runtime() {
  let clock = 0, id = 0, reduced: (query: { matches: boolean }) => void;
  const frames = new Map<number, FrameRequestCallback>();
  const body = {nodeType: 1, querySelectorAll() {return [];}};
  const document = {body, documentElement: body, hidden: false, addEventListener() {}, removeEventListener() {}};
  const window: { __gosx: { motion?: TrackMotion }; [name: string]: unknown } = {__gosx: {}, console, addEventListener() {},
    matchMedia() {return {matches: false, addEventListener(_name: string, fn: typeof reduced) {reduced = fn;}};},
    requestAnimationFrame(fn: FrameRequestCallback) {frames.set(++id, fn); return id;}, cancelAnimationFrame(key: number) {frames.delete(key);}};
  const context = vm.createContext({window, document, console, performance: {now: () => clock}, setTimeout, clearTimeout, queueMicrotask});
  vm.runInContext(core, context);
  return {motion: window.__gosx.motion!, frames,
    load(source = track, filename = "motion-feature.ts") {vm.runInContext(stripTypeScriptTypes(source, { mode: "strip" }), context, {filename});},
    advance(ms = clock) {clock = ms; const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(fn => fn(ms));},
    reduce(value: boolean) {reduced({matches: value});},
  };
}

test("mix selects exact endpoints without cancellation, overflow or vector aliasing", () => {
  const r = runtime();
  for (const [from, to] of [[1e20, 1], [Number.MAX_VALUE, -Number.MAX_VALUE], [0, -0]]) {
    const a = r.motion.signal(from), b = r.motion.signal(to), weight = r.motion.signal(0);
    const mixed = r.motion.mix(a, b, weight);
    assert.ok(Object.is(mixed.get(), from));
    weight.set(1); assert.ok(Object.is(mixed.get(), to), `${from} -> ${to}`);
    weight.set(0); assert.ok(Object.is(mixed.get(), from));
    mixed.dispose();
    const mapped = r.motion.map(weight, 0, 1, from, to);
    assert.ok(Object.is(mapped.get(), from));
    weight.set(1); assert.ok(Object.is(mapped.get(), to));
    mapped.dispose();
  }
  const from = [1e20, -0], to = [1, 2], weight = r.motion.signal(0);
  const mixed = r.motion.mix(r.motion.signal(from), r.motion.signal(to), weight);
  assert.deepEqual(Array.from(mixed.get()), from);
  mixed.get()[0] = 42; assert.equal(from[0], 1e20);
  weight.set(1); assert.deepEqual(Array.from(mixed.get()), to);
  mixed.get()[0] = 42; assert.equal(to[0], 1);
  weight.set(.5); assert.equal(mixed.get()[1], 1);
  mixed.dispose();
  assert.equal(r.frames.size, 0);
});

test("signals suppress equal scalar and nested vector writes while retaining signed zero changes", () => {
  const r = runtime(), value = r.motion.signal<unknown>([1, [-0, NaN]]);
  let writes = 0;
  const stop = value.subscribe(() => writes++, {immediate: false});
  value.set([1, [-0, NaN]]); assert.equal(writes, 0);
  value.set([1, [0, NaN]]); assert.equal(writes, 1);
  value.set([1]); assert.equal(writes, 2);
  value.set(1); assert.equal(writes, 3);
  value.set(1); assert.equal(writes, 3);
  value.set([1]); assert.equal(writes, 4);
  stop(); assert.equal(r.frames.size, 0);
});

test("prepared scalar tracks agree with native Eval for easing, holds, step boundaries, stagger and reverse seeks", () => {
  const r = runtime(); r.load();
  for (const fixture of fixtures) {
    const sample = r.motion.createTrackSampler(fixture.signal.frames, 0, fixture.signal.interp);
    for (const [time, want] of fixture.samples) {
      assert.ok(Math.abs(sample(time) - want) < 1e-7, `${JSON.stringify(fixture.signal)} at ${time}: ${sample(time)} vs ${want}`);
    }
  }
  assert.equal(r.frames.size, 0, "sampling never owns a clock");
});

test("samplers own their snapshots and reject malformed or excessive tracks", () => {
  const r = runtime(); r.load();
  const keys = [{at: 0, value: 0, ease: {kind: 1, args: [3]}}, {at: 1, value: 8}];
  const sample = r.motion.createTrackSampler(keys);
  keys[0].value = 100; keys[0].ease!.args[0] = 1; keys[1].at = 20;
  assert.equal(sample(.5), 1); assert.equal(sample(-1), 0); assert.equal(sample(100), 8);
  for (const bad of [null, [], [{}], Array(4097).fill({}), [{at: 0,value: 1},{at: 0,value: 2}],
    [{at: 0,value: NaN},{at: 1,value: 1}], [{at: 0,value: 1,ease: {kind: 99}},{at: 1,value: 2}],
    [{at: 0,value: 1,ease: {kind: 4,args: [2,0,1,1]}},{at: 1,value: 2}],
    [{at: 0,value: 1,ease: {kind: 5,args: [1.5]}},{at: 1,value: 2}]]) {
    assert.throws(() => r.motion.createTrackSampler(bad));
  }
  for (const bad of [NaN, Infinity, "1"]) assert.throws(() => sample(bad), /finite/);
});

test("DOM bindings compose opacity and transform components, coalesce per binding and cancel pending writes on disposal", () => {
  const r = runtime(), el = {style: {transform: "perspective(600px)",opacity: "1"}};
  const x = r.motion.signal(0), y = r.motion.signal(0), scale = r.motion.signal(1), opacity = r.motion.signal(1);
  const stops = [r.motion.bind(x, el, "transform.x", "px"), r.motion.bind(y, el, "transform.y", "px"),
    r.motion.bind(scale, el, "transform.scale", ""), r.motion.bind(opacity, el, "opacity", "")];
  x.set(10); x.set(12); y.set(24); scale.set(1.5); opacity.set(.4); r.advance();
  assert.equal(el.style.opacity, "0.4");
  assert.equal(el.style.transform, "translate3d(12px, 24px, 0px) scale(1.5) perspective(600px)");
  y.set(-3); x.set(-5); r.advance();
  assert.equal(el.style.transform, "translate3d(-5px, -3px, 0px) scale(1.5) perspective(600px)");
  const before = {...el.style};
  x.set(99); y.set(99); opacity.set(0); stops.forEach(stop => stop()); r.advance();
  assert.deepEqual(el.style, before, "disposed bindings must cancel their already queued writes");
  assert.equal(r.frames.size, 0);
});

type SceneWrite<Value = number> = [target: string, value: Value];
function mount(r: ReturnType<typeof runtime>) {
  const title = {style: {opacity: ""}}, scene = {}, writes: SceneWrite[] = [];
  const program = {version: 1, id: "story", transport: {durationMs: 2000}, signals: [
    {id: "clock", kind: "playhead"},
    {id: "out", kind: "track", input: "clock", frames: [{at: 0,value: 0,ease: {kind: 1,args: [2]}},{at: 2,value: 1}]},
    {id: "gain", kind: "map", input: "out", from: 0,to: 1,min: 0,max: 2},
  ], bindings: [
    {signal: "out", target: "style", selector: ".title", property: "opacity"},
    {signal: "gain", target: "camera", selector: "#scene", property: "position.x"},
    {signal: "gain", target: "materialUniform", selector: "#scene", node: "orb", property: "gain"},
  ]};
  const root = {nodeType: 1, hasAttribute: (name: string) => name === "data-gosx-motion-program", getAttribute: () => JSON.stringify(program),
    querySelectorAll(selector: string) {return selector === ".title" ? [title] : selector === "#scene" ? [scene] : [];}};
  r.motion.attachScene(scene, {write(binding, value) {writes.push([binding.target, value]);},invalidate() {}});
  r.motion.mountPrograms(root);
  return {root, title, writes};
}

test("track and transport chunks tolerate either load order, deferred loading, composition, policy changes and disposal", () => {
  for (const order of ["track-first", "transport-first", "both-first", "late-track"]) {
    const r = runtime();
    if (order === "track-first" || order === "both-first") r.load();
    if (order === "transport-first" || order === "both-first" || order === "late-track") r.load(transport);
    const {root, title, writes} = mount(r);
    if (order === "late-track") r.motion.transport("story")!.seek(1500);
    if (order !== "track-first" && order !== "both-first") r.load();
    if (order === "track-first") r.load(transport);
    r.advance();
    if (order === "late-track") assert.equal(Number(title.style.opacity), .5625, "late feature must inherit current time");
    const t = r.motion.transport("story")!;
    for (const [ms, want] of [[500,.0625],[1500,.5625],[500,.0625]]) {
      t.seek(ms); r.advance(ms);
      assert.equal(Number(title.style.opacity), want, order);
      assert.deepEqual(writes.slice(-2), [["camera",want * 2],["materialUniform",want * 2]], order);
    }
    r.reduce(true); r.advance(); assert.equal(Number(title.style.opacity), 1);
    r.reduce(false); t.seek(500); r.advance(); assert.equal(Number(title.style.opacity), .0625);
    r.load(); r.advance(); // Loading the optional chunk twice is harmless.
    r.motion.disposePrograms(root); r.advance();
    const count = writes.length;
    r.reduce(true); r.advance();
    assert.equal(writes.length, count); assert.equal(r.frames.size, 0, "disposed tracks leave no RAF");
  }
});

interface ValueFixture { signal: { frames: object[]; arity: number; interp?: number }; samples: Array<{ time: number; value: number[] }> }
const valueFixtures: ValueFixture[] = JSON.parse(read("../../motion/testdata/track_value_golden.json"));

interface SceneCommand { kind: number; objectId?: string; data: Record<string, number>; }
interface TimelineFixture { name: string; program: { id: string }; offset?: number; samples: Array<{ seconds: number; commands: SceneCommand[] }>; final: SceneCommand[]; }
const timelineFixtures: TimelineFixture[] = [...JSON.parse(read("../../scene/testdata/timeline_motion.json")), ...JSON.parse(read("../../scene/testdata/timeline_motion_windows.json"))];
test("Go scene plans mounted as motion programs agree with native poses through seeks, cuts and reduced motion", () => {
  const property = (name: string) => /^[xyz]$/.test(name) ? `position.${name}` : name.replace(/^(rotation|scale)([XYZ])$/, (_, prefix: string, axis: string) => `${prefix}.${axis.toLowerCase()}`);
  for (const deferred of [false, true]) for (const fixture of timelineFixtures) {
    const r = runtime(), scene = {}, latest = new Map<string, number>();
    r.load(transport); if (!deferred) r.load();
    const root = {nodeType: 1, hasAttribute: (name: string) => name === "data-gosx-motion-program", getAttribute: () => JSON.stringify(fixture.program),
      querySelectorAll(selector: string) {return selector === "#scene" ? [scene] : [];}};
    r.motion.mountPrograms(root);
    if (deferred) r.load();
    r.motion.attachScene(scene, {write(binding, value) {latest.set(`${binding.target}:${binding.node || ""}:${binding.property}`, value);}, invalidate() {}});
    r.advance();
    const playback = r.motion.transport(fixture.program.id)!;
    const check = (commands: SceneCommand[], at?: number) => {
      for (const command of commands) for (const [name, want] of Object.entries(command.data)) {
        const key = `${command.kind === 5 ? "camera" : "sceneNode"}:${command.objectId || ""}:${property(name)}`, got = latest.get(key)!;
        assert.ok(Number.isFinite(got) && Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want)), `${fixture.name} at ${at} ${key}: ${got} vs ${want}`);
      }
    };
    for (const sample of fixture.samples) {
      playback.seek((sample.seconds - (fixture.offset || 0)) * 1000); r.advance(); check(sample.commands, sample.seconds);
    }
    r.reduce(true); r.advance(); check(fixture.final);
    r.reduce(false); playback.seek(0); r.advance(); check(fixture.samples[0].commands);
    r.motion.disposePrograms(root); r.advance();
    const settled = new Map(latest);
    r.reduce(true); r.advance(); assert.deepEqual(latest, settled);
    assert.equal(r.frames.size, 0, `${fixture.name}: disposed scope retains no RAF`);
  }
});

test("long Go scene sequences stop sampling inactive branches without another runtime primitive", async () => {
  const fixture = timelineFixtures.find(f => f.name === "long-linear")!, r = runtime(), scene = {};
  r.load(transport); r.load(track, "timeline-work-proof.ts");
  let latest: number | undefined;
  const root = {nodeType: 1, hasAttribute: (name: string) => name === "data-gosx-motion-program", getAttribute: () => JSON.stringify(fixture.program),
    querySelectorAll(selector: string) {return selector === "#scene" ? [scene] : [];}};
  r.motion.attachScene(scene, {write(_binding, value) {latest = value;}, invalidate() {}});
  r.motion.mountPrograms(root); r.advance();
  const playback = r.motion.transport(fixture.program.id)!;
  playback.seek(32125); r.advance();
  const session = new inspector.Session(); session.connect();
  const post = <Method extends string>(method: Method, params = {}) =>
    new Promise<import("node:inspector").SessionResult<Method>>((resolve, reject) => session.post(method, params, (error, value) => error ? reject(error) : resolve(value)));
  try {
    await post("Profiler.enable");
    await post("Profiler.startPreciseCoverage", {callCount: true, detailed: true});
    await post("Profiler.takePreciseCoverage");
    playback.seek(32250); r.advance();
    const coverage = await post("Profiler.takePreciseCoverage");
    const start = track.search(/function\(input\s*,\s*output\s*\)/);
    assert.ok(start >= 0, "identify the actual prepared sampler");
    const samplers = coverage.result.filter(script => script.url === "timeline-work-proof.ts")
      .flatMap(script => script.functions.filter(fn => fn.ranges[0].startOffset === start));
    assert.equal(samplers.length, 1);
    const calls = samplers[0].ranges[0].count;
    assert.ok(calls > 0 && calls <= 20, `one active tween required ${calls} actual sampler calls; old graph requires 127`);
    assert.equal(latest, 32.25);
  } finally {
    await post("Profiler.stopPreciseCoverage"); session.disconnect();
    r.motion.disposePrograms(root); r.advance(); assert.equal(r.frames.size, 0);
  }
});

test("typed vector, HDR color and shortest-arc quaternion tracks agree with native Eval", () => {
  const r = runtime(); r.load();
  for (const fixture of valueFixtures) {
    const sample = r.motion.createTrackSampler(fixture.signal.frames, fixture.signal.arity, fixture.signal.interp);
    const scratch = new Array(fixture.samples[0].value.length);
    for (const {time, value} of fixture.samples) {
      const got = sample(time, scratch);
      assert.equal(got, scratch, "prepared sampling reuses the caller's output buffer");
      for (let i = 0; i < value.length; i++) assert.ok(Math.abs(got[i] - value[i]) < 1e-7, `arity ${fixture.signal.arity} at ${time}, component ${i}: ${got[i]} vs ${value[i]}`);
    }
    const endpoint = sample(-1); endpoint[0] = 99;
    assert.notEqual(sample(-1)[0], 99, "samples cannot mutate the prepared key snapshots");
  }
  assert.equal(r.frames.size, 0);
});

test("typed samplers reject invalid shapes, values and quaternions", () => {
  const r = runtime(); r.load();
  const keys = (value: number[]) => [{at:0,value},{at:1,value}];
  for (const [frames,arity] of [[keys([1,2]),2],[keys([1,2,NaN]),2],[keys([0,0,0,0]),4],
    [keys([0,0,0,2]),4],[keys(new Array(3)),2],[keys([1,2]),6],[keys([1,2]),1.5]] as const) {
    assert.throws(() => r.motion.createTrackSampler(frames,arity));
  }
  const frames = keys([1,2,3]), sample = r.motion.createTrackSampler(frames,2);
  frames[0].value[0] = 99;
  assert.equal(sample(.5)[0],1);
  assert.throws(() => sample(.5,[]), /width/);
});

test("spline samplers own tangents, accept quaternion derivatives and reject malformed tangent wire data", () => {
  const r = runtime(); r.load();
  const frames = [{at:0,value:[0,0],outTangent:[1,2]}, {at:2,value:[2,0],inTangent:[1,-2]}];
  const sample = r.motion.createTrackSampler(frames,1,2), out = [0,0];
  assert.equal(sample(1,out),out);
  assert.deepEqual(out,[1,1]);
  frames[0].outTangent![1] = 99; frames[1].inTangent![1] = 99;
  assert.deepEqual(Array.from(sample(1)),[1,1]);
  assert.throws(() => sample(1,[]), /width/);
  for (const tangent of [[1], [1,NaN], [1,Infinity], new Array(2), 2]) {
    assert.throws(() => r.motion.createTrackSampler([{at:0,value:[0,0],outTangent:tangent},{at:1,value:[1,1]}],1,2));
  }
  for (const interp of [-1,4,1.5,"2",NaN,3]) assert.throws(() => r.motion.createTrackSampler(frames,1,interp));
  assert.throws(() => r.motion.createTrackSampler(frames,1), /tangents/);
  const q = r.motion.createTrackSampler([{at:0,value:[1,0,0,0],outTangent:[0,0,0,0]},
    {at:2,value:[-1,0,0,0],inTangent:[0,0,0,0]}],4,2);
  assert.deepEqual(Array.from(q(1)),[0,0,0,1]);
});

test("typed tracks preserve their rest pose across seeks, reduced motion, load order and disposal", () => {
  for (const late of [false,true]) {
    const r = runtime(), title = {style:{color:""}}, scene = {}, writes: Array<SceneWrite<number[]>> = [];
    r.load(transport); if (!late) r.load();
    const program = {version:1,id:"typed",transport:{durationMs:2000},signals:[
      {id:"clock",kind:"playhead"},
      {id:"position",kind:"track",input:"clock",arity:2,interp:2,frames:[{at:0,value:[0,1,2],outTangent:[1,1,3]},{at:2,value:[2,3,4],inTangent:[1,1,-1]}]},
      {id:"other",kind:"track",input:"clock",arity:2,frames:[{at:0,value:[2,3,4]},{at:2,value:[4,5,6]}]},
      {id:"weight",kind:"map",input:"clock",from:0,to:2,min:0,max:1},
      {id:"mixed",kind:"mix",a:"position",b:"other",weight:"weight"},
      {id:"tint",kind:"track",input:"clock",arity:5,frames:[{at:0,value:[0,0,0,1]},{at:2,value:[1,.5,0,.5]}]},
    ],bindings:[
      {signal:"mixed",target:"camera",selector:"#scene",property:"position"},
      {signal:"tint",target:"materialUniform",selector:"#scene",node:"orb",property:"glow"},
      {signal:"tint",target:"style",selector:".title",property:"color"},
    ]};
    const root = {nodeType:1,hasAttribute:(name: string)=>name==="data-gosx-motion-program",getAttribute:()=>JSON.stringify(program),
      querySelectorAll:(selector: string)=>selector===".title"?[title]:selector==="#scene"?[scene]:[]};
    r.motion.attachScene<number[]>(scene,{write(binding,value){writes.push([binding.target,Array.from(value || [])]);},invalidate(){}});
    r.motion.mountPrograms(root);
    const t = r.motion.transport("typed")!; t.seek(1000); if(late)r.load(); r.advance();
    assert.deepEqual(writes.slice(-2),[["camera",[2,3,4.5]],["materialUniform",[.5,.25,0,.75]]]);
    assert.equal(title.style.color,"rgba(128,64,0,0.75)");
    t.seek(500);r.advance();r.reduce(true);r.advance();
    assert.deepEqual(writes.slice(-2),[["camera",[4,5,6]],["materialUniform",[1,.5,0,.5]]]);
    r.reduce(false);t.seek(1000);r.advance();
    assert.equal(title.style.color,"rgba(128,64,0,0.75)");
    r.motion.disposePrograms(root);r.advance();const count=writes.length;r.reduce(true);r.advance();
    assert.equal(writes.length,count);assert.equal(r.frames.size,0);
  }
});
