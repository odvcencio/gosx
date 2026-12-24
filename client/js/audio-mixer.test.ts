"use strict";
// The page's one audio mixer (05-document-env.ts): five buses, shared by clips,
// the arcade synth, streamed <audio> elements and the Go game/audio package.

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const { readBuilt } = require("./built-runtime.ts");
const path = require("node:path");
const { bootstrapSource, createContext, runScript } = require("./runtime-test-harness.ts");

type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;
// A test puts its own <audio> element in place of the page's.
type AudioTestEnv = Pick<RuntimeTestEnv, "context"> & { document: { createElement(tagName: string): object } };
interface FakeAudioElement { play(): Promise<void>; addEventListener(): void; pause(): void; volume?: number }
interface BusChange { bus: string; volume: number; muted: boolean }

const bootstrapFeatureArcadeAudioSource = readBuilt("bootstrap-feature-arcade-audio.js");

class Param {
  declare value: number;
  declare targets: { value: number; time: number; constant: number }[];

  constructor(value: number) {
    this.value = value;
    this.targets = [];
  }
  setValueAtTime(value: number) {
    this.value = value;
  }
  setTargetAtTime(value: number, time: number, constant: number) {
    this.targets.push({ value, time, constant });
    this.value = value;
  }
  cancelScheduledValues() {}
  linearRampToValueAtTime(value: number) {
    this.value = value;
  }
  exponentialRampToValueAtTime(value: number) {
    this.value = value;
  }
}

class Node {
  declare kind: string;
  declare outputs: Node[];
  // Each create call adds what its kind of node has.
  declare gain?: Param; declare frequency?: Param; declare playbackRate?: Param;
  declare threshold?: Param; declare knee?: Param; declare ratio?: Param; declare attack?: Param; declare release?: Param;
  declare start?: () => void; declare stop?: () => void;
  declare element?: FakeAudioElement;

  constructor(kind: string) {
    this.kind = kind;
    this.outputs = [];
  }
  connect(target: Node) {
    this.outputs.push(target);
    return target;
  }
  disconnect() {
    this.outputs = [];
  }
}

function makeFakeContext() {
  const instances: FakeAudioContext[] = [];
  class FakeAudioContext {
    declare options?: AudioContextOptions;
    declare currentTime: number; declare sampleRate: number;
    declare destination: Node;
    declare listener: Record<`${"position" | "forward" | "up"}${"X" | "Y" | "Z"}`, Param>;
    declare gains: Node[]; declare oscillators: Node[]; declare mediaSources: Node[];
    // Set by the tests that load clips.
    declare decodeAudioData?: () => Promise<{ duration: number }>;

    constructor(options?: AudioContextOptions) {
      this.options = options;
      this.currentTime = 0;
      this.sampleRate = (options && options.sampleRate) || 44100;
      this.destination = new Node("destination");
      this.listener = { positionX: new Param(0), positionY: new Param(0), positionZ: new Param(0), forwardX: new Param(0), forwardY: new Param(0), forwardZ: new Param(-1), upX: new Param(0), upY: new Param(1), upZ: new Param(0) };
      this.gains = [];
      this.oscillators = [];
      this.mediaSources = [];
      instances.push(this);
    }
    resume() {
      return Promise.resolve();
    }
    createGain() {
      const node = new Node("gain");
      node.gain = new Param(1);
      this.gains.push(node);
      return node;
    }
    createDynamicsCompressor() {
      const node = new Node("compressor");
      for (const name of ["threshold", "knee", "ratio", "attack", "release"] as const) node[name] = new Param(0);
      return node;
    }
    createOscillator() {
      const node = new Node("oscillator");
      node.frequency = new Param(440);
      node.start = () => {};
      node.stop = () => {};
      this.oscillators.push(node);
      return node;
    }
    createMediaElementSource(element: FakeAudioElement) {
      const node = new Node("media");
      node.element = element;
      this.mediaSources.push(node);
      return node;
    }
    createBufferSource() {
      const node = new Node("buffer");
      node.playbackRate = new Param(1);
      node.start = () => {};
      node.stop = () => {};
      return node;
    }
  }
  return { AudioContext: FakeAudioContext, instances };
}

function boot() {
  const fake = makeFakeContext();
  const env: AudioTestEnv = createContext({ AudioContext: fake.AudioContext });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  return { fake, env, mixer: env.context.__gosx.audioMixer };
}

// reaches reports whether node feeds destination through its outputs.
function reaches(node: Node, target: Node, seen = new Set<Node>()): boolean {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  return node.outputs.some((next) => reaches(next, target, seen));
}

test("the mixer has master, music, sfx, voice and ui buses before any audio plays", () => {
  const { fake, mixer } = boot();
  assert.deepEqual([...mixer.buses], ["master", "music", "sfx", "voice", "ui"]);
  assert.equal(fake.instances.length, 0, "no AudioContext until the first audio use");
  const snap = mixer.snapshot();
  for (const id of mixer.buses) assert.equal(snap[id].volume, 1, id);
});

test("volumes set before the context exists are applied when it is created", () => {
  const { fake, mixer } = boot();
  mixer.setVolume("music", 0.25);
  mixer.setMuted("sfx", true);
  const music = mixer.input("music");
  const sfx = mixer.input("sfx");
  assert.equal(fake.instances.length, 1);
  assert.equal(music.gain.value, 0.25);
  assert.equal(sfx.gain.value, 0);
});

test("every bus reaches the destination through master", () => {
  const { fake, mixer } = boot();
  for (const id of ["music", "sfx", "voice", "ui"]) {
    assert.ok(reaches(mixer.input(id), fake.instances[0].destination), id + " reaches destination");
    assert.ok(mixer.input(id).outputs.includes(mixer.input("master")), id + " feeds master");
  }
});

test("mute keeps the volume and unmute restores it", () => {
  const { mixer } = boot();
  const node = mixer.input("music");
  mixer.setVolume("music", 0.6);
  mixer.setMuted("music", true);
  assert.equal(node.gain.value, 0);
  assert.equal(mixer.volume("music"), 0.6);
  mixer.setMuted("music", false);
  assert.equal(node.gain.value, 0.6);
});

test("volume changes ramp instead of stepping", () => {
  const { mixer } = boot();
  const node = mixer.input("sfx");
  mixer.setVolume("sfx", 0.5);
  const last = node.gain.targets[node.gain.targets.length - 1];
  assert.equal(last.value, 0.5);
  assert.ok(last.constant > 0);
});

test("ducking: the lowest factor wins and unduck restores the volume", () => {
  const { mixer } = boot();
  const node = mixer.input("music");
  mixer.setVolume("music", 0.8);
  mixer.duck("music", 0.5, 0.1, "voice-line");
  assert.equal(node.gain.value, 0.4);
  mixer.duck("music", 0.25, 0.1, "stinger");
  assert.equal(node.gain.value, 0.2);
  mixer.unduck("music", "stinger", 0.3);
  assert.equal(node.gain.value, 0.4);
  mixer.unduck("music", "voice-line", 0.3);
  assert.equal(node.gain.value, 0.8);
  assert.equal(mixer.volume("music"), 0.8);
});

test("onChange reports volume, mute and duck changes and can unsubscribe", () => {
  const { mixer } = boot();
  const seen: BusChange[] = [];
  const off = mixer.onChange((detail: BusChange) => seen.push(detail));
  mixer.setVolume("ui", 0.3);
  mixer.setMuted("ui", true);
  off();
  mixer.setVolume("ui", 0.9);
  assert.equal(seen.length, 2);
  assert.deepEqual([seen[0].bus, seen[0].volume, seen[1].muted], ["ui", 0.3, true]);
});

test("the shared context honours a requested sample rate on first creation", () => {
  const { fake, mixer } = boot();
  const ctx = mixer.context({ sampleRate: 48000 });
  assert.equal(ctx.sampleRate, 48000);
  assert.equal(mixer.context({ sampleRate: 22050 }), ctx, "the second call returns the same context");
  assert.equal(fake.instances.length, 1);
});

test("window.__gosx.audio clips play on the bus they name, and setBusVolume reaches the mixer", async () => {
  const { fake, env, mixer } = boot();
  env.context.fetch = () => Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  fake.AudioContext.prototype.decodeAudioData = () => Promise.resolve({ duration: 1 });
  const audio = env.context.__gosx.audio;
  audio.setBusVolume("music", 0.4);
  assert.equal(mixer.volume("music"), 0.4);
  audio.load("theme", "theme.ogg", { bus: "music" });
  const handle = await audio.play("theme", { volume: 0.5 });
  assert.ok(handle, "play returned a handle");
  const ctx = fake.instances[0];
  assert.equal(mixer.input("music").gain.value, 0.4, "bus gain lives on the bus node");
  const clipGain = ctx.gains.find((g) => g.gain!.value === 0.5);
  assert.ok(clipGain, "clip gain carries only the clip volume");
  assert.ok(clipGain.outputs.includes(mixer.input("music")), "clip feeds the music bus");
});

test("streamed audio elements route through the mixer", async () => {
  const { fake, env, mixer } = boot();
  const element: FakeAudioElement = { play: () => Promise.resolve(), addEventListener() {}, pause() {} };
  env.document.createElement = () => element;
  // Without fetch the clip cannot be decoded, so it streams through an <audio> element.
  env.context.fetch = undefined;
  mixer.setVolume("music", 0.3);
  env.context.__gosx.audio.load("stream", "stream.mp3", { bus: "music" });
  await env.context.__gosx.audio.play("stream", { volume: 0.5 });
  const ctx = fake.instances[0];
  assert.equal(ctx.mediaSources.length, 1, "the element was captured into the context");
  assert.ok(ctx.mediaSources[0].outputs.includes(mixer.input("music")));
  assert.equal(element.volume, 0.5, "element volume carries clip volume only; the bus applies the rest");
});

test("the listener follows the pose the game gives it", () => {
  const { fake, mixer } = boot();
  mixer.input("sfx"); // audio in use: the context exists
  assert.equal(mixer.setListener({ x: 1, y: 2, z: 3 }, [0, 0, -1], { x: 0, y: 1, z: 0 }), true);
  const l = fake.instances[0].listener;
  assert.deepEqual([l.positionX.value, l.positionY.value, l.positionZ.value], [1, 2, 3]);
  assert.deepEqual([l.forwardX.value, l.forwardZ.value, l.upY.value], [0, -1, 1]);
});

test("the listener follows a Scene3D camera once audio is in use, and only then", () => {
  const { fake, mixer } = boot();
  assert.equal(mixer.updateCamera({ x: 5, y: 1, z: 2, rotationX: 0, rotationY: 0, rotationZ: 0 }), false);
  assert.equal(fake.instances.length, 0, "following the camera must not create the AudioContext");
  mixer.input("sfx");
  const l = fake.instances[0].listener;
  assert.deepEqual([l.positionX.value, l.positionZ.value], [5, 2], "the pose given before the context existed is applied on creation");
  // A camera turned a quarter turn about Y looks along -X in world space.
  mixer.updateCamera({ x: 0, y: 0, z: 0, rotationX: 0, rotationY: Math.PI / 2, rotationZ: 0 });
  assert.ok(Math.abs(l.forwardX.value + 1) < 1e-9 && Math.abs(l.forwardZ.value) < 1e-9, "forward = " + [l.forwardX.value, l.forwardZ.value]);
  mixer.followCamera(false);
  mixer.updateCamera({ x: 99, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0 });
  assert.equal(l.positionX.value, 0, "following can be switched off");
});

test("the arcade synth plays on the sfx bus of the shared context", () => {
  const { fake, env, mixer } = boot();
  env.context.__gosx.arcadeAudio.play("confirm");
  assert.equal(fake.instances.length, 1, "synth reused the mixer's context");
  const ctx = fake.instances[0];
  assert.ok(ctx.oscillators.length > 0);
  mixer.setVolume("sfx", 0);
  assert.equal(mixer.input("sfx").gain.value, 0);
  // oscillator -> envelope gain -> trim gain -> sfx bus
  const trim = ctx.gains.find((g) => g.outputs.includes(mixer.input("sfx")));
  assert.ok(trim, "a synth trim gain feeds the sfx bus");
});

test("a synth cue can name another bus", () => {
  const { fake, env, mixer } = boot();
  env.context.__gosx.arcadeAudio.play("confirm", { bus: "ui" });
  const ctx = fake.instances[0];
  assert.ok(ctx.gains.find((g) => g.outputs.includes(mixer.input("ui"))));
});

test("the standalone arcade chunk shares the mixer bootstrap installed", () => {
  const fake = makeFakeContext();
  const env = createContext({ AudioContext: fake.AudioContext });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  delete env.context.__gosx.arcadeAudio;
  runScript(bootstrapFeatureArcadeAudioSource, env.context, "bootstrap-feature-arcade-audio.js");
  env.context.__gosx.arcadeAudio.play("move");
  assert.equal(fake.instances.length, 1);
});

test("w2-F1: a decoded clip's buffer source connects into its gain node", async () => {
  const { fake, env } = boot();
  const sources: Node[] = [];
  const originalCreate = fake.AudioContext.prototype.createBufferSource;
  fake.AudioContext.prototype.createBufferSource = function() {
    const node = originalCreate.call(this);
    sources.push(node);
    return node;
  };
  env.context.fetch = () => Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  fake.AudioContext.prototype.decodeAudioData = () => Promise.resolve({ duration: 1 });
  const audio = env.context.__gosx.audio;
  audio.load("theme", "theme.ogg", { bus: "music" });
  const handle = await audio.play("theme", { volume: 0.5 });
  assert.ok(handle, "play returned a handle");
  assert.equal(sources.length, 1, "one buffer source was created");
  const ctx = fake.instances[0];
  const clipGain = ctx.gains.find((g) => g.gain!.value === 0.5);
  assert.ok(clipGain, "clip gain carries the clip volume");
  assert.ok(sources[0].outputs.includes(clipGain), "buffer source feeds the clip gain (silent otherwise)");
});

test("w2-F11: volume/input lookups do not reparent a nested bus to master", () => {
  const { mixer } = boot();
  mixer.registerBus("ambience", "music");
  mixer.setVolume("ambience", 0.5);
  const node = mixer.input("ambience");
  assert.equal(mixer.snapshot().ambience.parent, "music", "snapshot keeps the registered parent");
  assert.ok(node.outputs.includes(mixer.input("music")), "ambience node still feeds the music bus node");
});

test("w2-F12: a failed clip fetch is retried on the next preload", async () => {
  const { fake, env } = boot();
  fake.AudioContext.prototype.decodeAudioData = () => Promise.resolve({ duration: 1 });
  let fetches = 0;
  env.context.fetch = () => {
    fetches += 1;
    if (fetches === 1) return Promise.resolve({ ok: false, status: 503 });
    return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  };
  const audio = env.context.__gosx.audio;
  audio.load("theme", "theme.ogg", {});
  await assert.rejects(audio.preload("theme"), /audio fetch failed/);
  const clip = await audio.preload("theme");
  assert.ok(clip, "second preload resolves the clip");
  assert.equal(fetches, 2, "the retry fetched again instead of reusing the rejection");
});

test("w2-F13: rejected element playback rejects play() and drops the handle", async () => {
  const { env } = boot();
  const element = {
    play: () => Promise.reject(new Error("autoplay blocked")),
    addEventListener() {},
    pause() {},
  };
  env.document.createElement = () => element;
  env.context.fetch = undefined;
  const audio = env.context.__gosx.audio;
  audio.load("stream", "stream.mp3", {});
  await assert.rejects(audio.play("stream", {}), /autoplay blocked/);
  assert.deepEqual(audio.snapshot().handles, [], "no handle is retained after failed playback");
});

type ParamEvent = [kind: string, value: number, time: number];
interface TimedParam {
  value: number; events?: ParamEvent[];
  setValueAtTime(value: number, time: number): void;
  linearRampToValueAtTime(value: number, time: number): void;
  exponentialRampToValueAtTime(value: number, time: number): void;
}
type RecordedParam = TimedParam & { events: ParamEvent[] };
// A node that the recording context made, with what its create call and the mixer set on it.
interface MadeNode extends Omit<Node, "gain" | "frequency" | "start" | "stop"> {
  made?: string; type?: string; loop?: boolean;
  gain?: TimedParam; frequency?: TimedParam; Q?: Param;
  start?: (time: number) => void; stop?: (time: number) => void;
  startedAt?: number; stoppedAt?: number;
}
// What the nodes of each create call have for sure.
interface MadeNodes {
  createGain: { gain: RecordedParam };
  createOscillator: { frequency: RecordedParam; startedAt: number; stoppedAt: number };
  createBiquadFilter: { frequency: RecordedParam };
  createBufferSource: object;
}
type NodeFactories = Partial<Record<keyof MadeNodes, (this: object, ...args: unknown[]) => MadeNode>> & {
  createBuffer?(channels: number, length: number): { length: number; getChannelData(): Float32Array };
};

// bootRecording boots with a fake context that records what the audio graph is
// told to do: every parameter event and every filter and panner.
function bootRecording() {
  const booted = boot();
  const made: MadeNode[] = [];
  const proto: NodeFactories = booted.fake.AudioContext.prototype;
  const events = (param: TimedParam) => {
    param.events = [];
    param.setValueAtTime = (value, time) => { param.value = value; param.events!.push(["set", value, time]); };
    param.linearRampToValueAtTime = (value, time) => { param.value = value; param.events!.push(["linear", value, time]); };
    param.exponentialRampToValueAtTime = (value, time) => { param.value = value; param.events!.push(["exp", value, time]); };
    return param;
  };
  const wrap = (name: keyof MadeNodes, build: (node: MadeNode) => void) => {
    const original = proto[name];
    proto[name] = function(...args: unknown[]) {
      const node: MadeNode = original ? original.apply(this, args) : new Node(name);
      node.made = name;
      build(node);
      made.push(node);
      return node;
    };
  };
  wrap("createGain", (node) => events(node.gain!));
  wrap("createOscillator", (node) => {
    events(node.frequency!);
    node.start = (time) => { node.startedAt = time; };
    node.stop = (time) => { node.stoppedAt = time; };
  });
  wrap("createBiquadFilter", (node) => { node.frequency = events(new Param(0)); node.Q = new Param(0); });
  wrap("createBufferSource", () => {});
  proto.createBuffer = (_channels, length) => { const data = new Float32Array(length); return { length, getChannelData: () => data }; };
  return { ...booted, made, of: <K extends keyof MadeNodes>(name: K) => made.filter((node): node is MadeNode & MadeNodes[K] => node.made === name) };
}

const round = (events: ParamEvent[]) => events.map(([kind, value, time]) => [kind, Number(value.toFixed(4)), Number(time.toFixed(4))]);

test("synth layer settings reach the Web Audio nodes", () => {
  const cases: Array<[name: string, patch: object, options: object, check: (synth: ReturnType<typeof bootRecording>) => void]> = [
    ["envelope", { tones: [{ frequency: 440, duration: 1, envelope: { attack: 0.1, decay: 0.2, sustain: 0.5, release: 0.3 } }] }, {}, (s) => {
      const envelope = s.of("createGain").find((n) => n.gain.events.length);
      assert.deepEqual(round(envelope!.gain.events), [["set", 0.0001, 0], ["linear", 1, 0.1], ["linear", 0.5, 0.3], ["set", 0.5, 1], ["linear", 0.0001, 1.3]]);
      assert.ok(s.of("createOscillator")[0].stoppedAt >= 1.3, "the tone outlasts its release");
    }],
    ["envelope with only an attack", { sweeps: [{ duration: 0.4, envelope: { attack: 0.2 } }] }, {}, (s) => {
      const envelope = s.of("createGain").find((n) => n.gain.events.length);
      assert.deepEqual(round(envelope!.gain.events), [["set", 0.0001, 0], ["linear", 1, 0.2], ["linear", 1, 0.25], ["set", 1, 0.4], ["linear", 0.0001, 0.44]]);
    }],
    ["tone delay", { tones: [{ frequency: 440, duration: 0.05, delayMS: 500 }] }, {}, (s) => {
      const envelope = s.of("createGain").find((n) => n.gain.events.length);
      assert.equal(envelope!.gain.events[0][2], 0.5);
      assert.equal(s.of("createOscillator")[0].startedAt, 0.5);
    }],
    ["layer rate", { tones: [{ frequency: 100, duration: 0.1, rate: 3 }] }, {}, (s) => assert.equal(s.of("createOscillator")[0].frequency.events[0][1], 300)],
    ["cue rate", { tones: [{ frequency: 100, duration: 0.1 }] }, { rate: 4 }, (s) => assert.equal(s.of("createOscillator")[0].frequency.events[0][1], 400)],
    ["farther", { tones: [{ frequency: 440, duration: 0.1 }] }, { depth: -0.75 }, (s) => {
      assert.ok(s.of("createGain").some((n) => Math.abs(n.gain.value - 0.7) < 1e-9), "quieter");
      assert.deepEqual(s.of("createBiquadFilter").map((n) => [n.type, n.frequency.value]), [["lowpass", 2250]]);
    }],
    ["nearer", { tones: [{ frequency: 440, duration: 0.1 }] }, { depth: 0.5 }, (s) => {
      assert.ok(s.of("createGain").some((n) => Math.abs(n.gain.value - 1.2) < 1e-9), "louder");
      assert.equal(s.of("createBiquadFilter").length, 0);
    }],
  ];
  for (const [name, patch, options, check] of cases) {
    const synth = bootRecording();
    synth.env.context.__gosx.arcadeAudio.playPatch(patch, options);
    try { check(synth); } catch (error) { (error as Error).message = name + ": " + (error as Error).message; throw error; }
  }
});

test("a manifest keeps the volume and mute a player chose unless it names them", () => {
  const { env, mixer } = boot();
  const register = (manifest: object) => env.context.__gosx.audio.registerManifest(manifest);
  register({ buses: [{ id: "music", volume: 0.8 }] });
  mixer.setVolume("music", 0.1);
  mixer.setMuted("music", true);
  mixer.setVolume("master", 0.2);
  register({ buses: [{ id: "music" }] });
  assert.deepEqual([mixer.volume("music"), mixer.muted("music")], [0.1, true]);
  mixer.setMuted("master", true);
  register({ masterVolume: 0.9 });
  assert.deepEqual([mixer.volume("master"), mixer.muted("master")], [0.9, true]);
  register({ buses: [{ id: "music", volume: 0.5, muted: false }] });
  assert.deepEqual([mixer.volume("music"), mixer.muted("music")], [0.5, false]);
});

test("clip preload, content type and loop", async () => {
  const { fake, env, made } = bootRecording();
  const fetched: string[] = [];
  env.context.fetch = (src: string) => { fetched.push(src); return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }); };
  fake.AudioContext.prototype.decodeAudioData = () => Promise.resolve({ duration: 1 });
  const originalCreate = env.document.createElement.bind(env.document);
  env.document.createElement = (tag: string) => tag === "audio" ? { canPlayType: (type: string) => type === "audio/ogg" ? "probably" : "" } : originalCreate(tag);
  const audio = env.context.__gosx.audio;
  audio.registerManifest({ clips: [
    { id: "eager", src: "eager.ogg", preload: true, contentType: "audio/ogg", loop: true },
    { id: "lazy", src: "lazy.ogg" },
    { id: "other", src: "other.xyz", preload: true, contentType: "audio/x-none" },
  ] });
  assert.deepEqual(fetched, ["eager.ogg"], "preload fetches at once, a type the browser cannot play is not fetched");
  assert.equal(fake.instances.length, 0, "preloading does not start the AudioContext");
  await audio.play("eager", {});
  await audio.play("eager", { loop: false });
  await audio.play("lazy", { loop: true });
  assert.equal(await audio.play("other", {}), "");
  assert.deepEqual(made.filter((n) => n.made === "createBufferSource").map((n) => n.loop), [true, false, true]);
  assert.deepEqual(fetched, ["eager.ogg", "lazy.ogg"], "the preloaded bytes are not fetched again");
});
