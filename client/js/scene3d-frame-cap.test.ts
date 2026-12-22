"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/mount-lifecycle.ts"), "utf8");
const start = source.indexOf("function sceneAnimationFrameGate(");
const end = source.indexOf("\n}\n", start) + 2;
const gate = vm.runInNewContext(source.slice(start, end) + ";sceneAnimationFrameGate");

for (const hz of [60, 90, 100, 120, 144, 240]) {
  test(`60 FPS cap keeps its rate on a ${hz} Hz display`, () => {
    const interval = 1000 / 60;
    let phase = 1000, count = 0, last = 1000;
    const gaps = [];
    for (let i = 1; i <= hz * 10; i++) {
      const now = 1000 + i * 1000 / hz;
      const result = gate(now, phase, interval, interval);
      phase = result.atMS;
      if (result.shouldRender) { count++; gaps.push(now - last); last = now; }
    }
    assert.equal(count, 600);
    assert.ok(Math.max(...gaps) <= Math.ceil(hz / 60) * 1000 / hz + 0.01);
  });
}

test("late frames discard missed intervals without a burst", () => {
  const resumed = gate(10000, 1000, 1000 / 60, 1000 / 60);
  assert.equal(resumed.atMS, 10000);
  assert.equal(resumed.shouldRender, true);
  assert.equal(gate(10010, resumed.atMS, 1000 / 60, 1000 / 60).shouldRender, false);
});

test("cap changes, clock reversal, and uncapped frames start a new phase", () => {
  for (const args of [[1010, 1000, 100, 20], [900, 1000, 20, 20], [1001, 1000, 0, 0]]) {
    const result = gate(...args);
    assert.equal(result.shouldRender, true);
    assert.equal(result.atMS, args[0]);
  }
});

test("sub-ms timestamp jitter does not halve a 60 Hz rate", () => {
  let phase = 1000, count = 0;
  for (let i = 1; i <= 600; i++) {
    const result = gate(1000 + i * 1000 / 60 + (i % 2 ? -0.2 : 0.2), phase, 1000 / 60, 1000 / 60);
    phase = result.atMS;
    count += Number(result.shouldRender);
  }
  assert.equal(count, 600);
});

test("a capped hook carries two missed intervals and drops larger stalls", () => {
  const step = 1000 / 60;
  const late = gate(1035, 1000, step, step, true);
  assert.equal(late.atMS, 1000 + step);
  assert.equal(gate(1040, late.atMS, step, step, true).shouldRender, true);
  assert.equal(gate(1035, 1000, step, step).atMS, 1000 + 2 * step);
  assert.equal(gate(1050, 1000, step, step, true).atMS, 1000 + step);
  assert.equal(gate(1000 + step * 4, 1000, step, step, true).atMS, 1000 + step * 4);
  assert.equal(gate(1100, 1000, step, step, true).atMS, 1100);
  assert.equal(gate(1035, 1000, step, 2 * step, true).atMS, 1035);
});

test("capped engine hooks keep phase through occasional missed 100 Hz ticks", () => {
  let phase = 1000, count = 0;
  const step = 1000 / 60;
  for (let tick = 1; tick <= 1000; tick++) {
    if (tick % 41 === 7 || tick % 41 === 8) continue;
    const result = gate(1000 + tick * 10, phase, step, step, true);
    phase = result.atMS;
    if (result.shouldRender) count++;
  }
  assert.equal(count, 600);
});

test("mount decodes only the matching anonymous environment image preload", async () => {
  const mount = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/mount.ts"), "utf8");
  const ts = require("../runtime/node_modules/typescript");
  const code = mount.slice(mount.indexOf("  function sceneDecodePreloadedEnvironment("), mount.indexOf("  window.__gosx_register_engine_factory"));
  const warm = vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + ";sceneDecodePreloadedEnvironment");
  const calls: string[] = [];
  class TestImage {
    src = "";
    crossOrigin = "";
    decode() {
      calls.push(this.crossOrigin + " " + this.src);
      return Promise.reject(new Error("offline"));
    }
  }
  const link = { crossOrigin: "anonymous", href: "https://example.com/map.webp", getAttribute: () => "/map.webp" };
  const doc = { head: { querySelectorAll: () => [link] } };
  warm("/map.webp", doc, TestImage);
  warm("/other.webp", doc, TestImage);
  warm("/map.webp", doc, undefined);
  link.crossOrigin = "use-credentials";
  warm("/map.webp", doc, TestImage);
  await Promise.resolve();
  assert.deepEqual(calls, ["anonymous https://example.com/map.webp"]);
});

test("paced hooks regain phase after a missed group of 100 Hz display ticks", () => {
  let phase = 1000, draws = 0;
  const step = 1000 / 60;
  for (let tick = 1; tick <= 1000; tick++) {
    if (tick % 100 >= 11 && tick % 100 < 15) continue;
    const frame = gate(1000 + tick * 10, phase, step, step, true);
    phase = frame.atMS;
    if (frame.shouldRender) draws++;
  }
  assert.equal(draws, 600);
});

test("a stalled software present yields once for input and resumes without clock debt", () => {
  const src = source.slice(source.indexOf("function sceneSoftwareFrameBackpressure("));
  const queue = vm.runInNewContext(src + ";sceneSoftwareFrameBackpressure()");
  for (let t = 0; t <= 2000; t += 16) {
    assert.equal(queue.defer(t), false);
    queue.submit(t);
  }
  assert.equal(queue.defer(5200), true);
  assert.equal(queue.defer(5299), true);
  // A 3200 ms gap leaves a 640 ms input window, measured from discovery.
  assert.equal(queue.defer(5839), true);
  assert.equal(queue.defer(5840), false);
  assert.equal(queue.defer(5841), false);
  queue.submit(5850);
  assert.equal(queue.defer(11000), true);
  assert.equal(queue.defer(11799), true);
  assert.equal(queue.defer(11800), false);
  queue.submit(11810);
  assert.equal(queue.defer(12200), true);
  queue.reset();
  assert.equal(queue.defer(12201), false);
});
