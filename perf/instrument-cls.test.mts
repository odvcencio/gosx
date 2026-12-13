import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";

const source = stripTypeScriptTypes(
  fs.readFileSync(new URL("./instrument.ts", import.meta.url), "utf8"),
);

function loadInstrument() {
  const observers = new Map();
  class PerformanceObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe(options) {
      observers.set(options.type, this.callback);
    }
    takeRecords() {
      return [];
    }
    disconnect() {}
  }
  PerformanceObserver.supportedEntryTypes = [
    "measure",
    "longtask",
    "largest-contentful-paint",
    "layout-shift",
    "first-input",
    "event",
  ];
  const documentStub = {
    visibilityState: "visible",
    addEventListener() {},
    querySelectorAll: () => [],
    createElement: () => ({ getContext: () => null, style: {} }),
  };
  const context = {
    console,
    document: documentStub,
    performance: {
      now: () => 0,
      mark() {},
      measure() {},
      getEntriesByName: () => [],
      timeOrigin: 0,
    },
    PerformanceObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 0,
    WebSocket: class { constructor() {} send() {} close() {} addEventListener() {} },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(source, context);
  const layoutShift = observers.get("layout-shift");
  assert.equal(typeof layoutShift, "function", "layout-shift observer registered");
  return { context, deliver: (entries) => layoutShift({ getEntries: () => entries }) };
}

function shift(value, startTime) {
  return { value, startTime, hadRecentInput: false };
}

test("CLS uses the largest session window, not the sum of all shifts", () => {
  const { context, deliver } = loadInstrument();
  deliver([shift(0.08, 100)]);
  deliver([shift(0.08, 2100)]);
  assert.equal(context.__gosx_perf.cumulativeLayoutShift, 0.08);
});

test("CLS accumulates shifts inside one session window", () => {
  const { context, deliver } = loadInstrument();
  deliver([shift(0.08, 100)]);
  deliver([shift(0.08, 600)]);
  assert.equal(context.__gosx_perf.cumulativeLayoutShift, 0.16);
});

test("CLS ignores shifts after recent input", () => {
  const { context, deliver } = loadInstrument();
  deliver([{ value: 0.5, startTime: 100, hadRecentInput: true }]);
  assert.equal(context.__gosx_perf.cumulativeLayoutShift, 0);
});
