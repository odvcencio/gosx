import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../../public/checkers-client.js", import.meta.url), "utf8");

class FakeCustomEvent {
  type: string;
  detail: any;
  constructor(type: string, opts?: any) {
    this.type = type;
    this.detail = opts && opts.detail;
  }
}

function makeElement() {
  const el: any = {
    attrs: {} as Record<string, string>,
    listeners: {} as Record<string, Function>,
    toggles: {} as Record<string, boolean>,
    textContent: "",
    value: "",
    disabled: false,
    hidden: false,
    tabIndex: 0,
    setAttribute(name: string, value: string) { this.attrs[name] = value; },
    getAttribute(name: string) { return name in this.attrs ? this.attrs[name] : null; },
    toggleAttribute(name: string, force?: boolean) { this.toggles[name] = !!force; },
    removeAttribute(name: string) { delete this.attrs[name]; },
    hasAttribute() { return false; },
    addEventListener(name: string, fn: Function) { this.listeners[name] = fn; },
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
  };
  return el;
}

function sceneCommands(destX: number) {
  const transforms = new Array(16).fill(0);
  transforms[12] = destX;
  transforms[14] = 7;
  return [{
    kind: 8,
    objectId: "board",
    data: { instancedMeshes: [{ id: "checkers-player-1", transformStride: 16, transforms }] },
  }];
}

function snapshot(revision: number, matchRevision: number, extra: any = {}) {
  return {
    revision,
    matchRevision,
    board: new Array(121).fill(0),
    sceneCommands: sceneCommands(2),
    lastMove: null,
    legal: [],
    legalHops: [],
    selected: -1,
    active: 0,
    turn: 1,
    message: "",
    finished: false,
    thinking: false,
    canUndo: false,
    personality: "club",
    difficulty: "club",
    policyLabel: "",
    policyFallback: false,
    ...extra,
  };
}

function fixture() {
  const root = makeElement();
  const board = makeElement();
  const byId: Record<string, any> = {};
  for (const id of ["checkers-board", "checkers-status", "checkers-turn", "checkers-undo", "checkers-restart", "checkers-material", "checkers-personality", "checkers-difficulty", "checkers-policy", "checkers-search-depth", "checkers-search-nodes", "checkers-search-time", "checkers-search-cache"]) {
    byId[id] = makeElement();
  }
  byId["checkers-board"] = board;

  const sceneMount: any = makeElement();
  const dispatched: any[] = [];
  sceneMount.dispatchEvent = (evt: any) => { dispatched.push(evt); return true; };

  let mountPresent = true;
  const docListeners: Record<string, Function> = {};
  const document: any = {
    readyState: "complete",
    visibilityState: "visible",
    querySelector(selector: string) {
      if (selector === "[data-checkers-root]") return root;
      if (selector.includes("data-gosx-scene3d-mounted")) return mountPresent ? sceneMount : null;
      return null;
    },
    getElementById(id: string) { return byId[id] || null; },
    addEventListener(name: string, fn: Function) { docListeners[name] = fn; },
    removeEventListener() {},
  };

  let observerCallback: Function | null = null;
  class FakeMutationObserver {
    callback: Function;
    constructor(callback: Function) { this.callback = callback; observerCallback = callback; }
    observe() {}
    disconnect() {}
  }

  let rafCallback: Function | null = null;
  const window: any = {
    matchMedia: () => ({ matches: false }),
    location: { href: "http://localhost/demos/checkers" },
    __gosx: undefined,
  };

  vm.runInNewContext(source, {
    document,
    window,
    CustomEvent: FakeCustomEvent,
    MutationObserver: FakeMutationObserver,
    WeakMap,
    URL,
    requestAnimationFrame: (fn: Function) => { rafCallback = fn; return 1; },
    cancelAnimationFrame: () => {},
  });

  const hub = (event: string, data: any) => {
    docListeners["gosx:hub:event"]({ detail: { hubName: "checkers", event, data } });
  };
  return {
    root, board, sceneMount, dispatched, hub,
    setMountPresent(v: boolean) { mountPresent = v; },
    triggerMountMutation() { if (observerCallback) observerCallback(); },
    runFrame(now: number) { const cb = rafCallback; rafCallback = null; if (cb) cb(now); },
  };
}

test("animation frames use increasing command revisions and land on the final transform", () => {
  const f = fixture();
  f.hub("checkers:state", snapshot(1, 1));
  const move = {
    forRevision: 2,
    player: 1,
    kind: "step",
    path: [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 7 }],
  };
  f.hub("checkers:state", snapshot(2, 2, { lastMove: move, sceneCommands: sceneCommands(2) }));
  // Drive the tween: a mid frame, then beyond the duration to finalize.
  f.runFrame(1000);
  f.runFrame(1100);
  f.runFrame(100000);

  const revisions = f.dispatched.map((e) => e.detail.revision);
  assert.ok(revisions.length >= 3, `expected several dispatches, got ${revisions}`);
  for (let i = 1; i < revisions.length; i++) {
    assert.ok(revisions[i] > revisions[i - 1], `command revisions not increasing: ${revisions}`);
  }
  const last = f.dispatched[f.dispatched.length - 1];
  const mesh = last.detail.commands[0].data.instancedMeshes[0];
  assert.equal(mesh.transforms[12], 2, "final transform x is the destination");
  assert.equal(mesh.transforms[14], 7, "final transform z is the destination");
});

test("a snapshot arriving before the scene mount is applied when the mount appears", () => {
  const f = fixture();
  f.setMountPresent(false);
  f.hub("checkers:state", snapshot(3, 9));
  assert.equal(f.dispatched.length, 0, "nothing dispatched before a mount exists");
  f.setMountPresent(true);
  f.triggerMountMutation();
  assert.equal(f.dispatched.length, 1, "saved board commands dispatched on mount");
  assert.ok(Array.isArray(f.dispatched[0].detail.commands) && f.dispatched[0].detail.commands.length === 1);
});

test("reconnection resets revision baselines so a restarted server's board applies", () => {
  const f = fixture();
  f.hub("checkers:state", snapshot(20, 20));
  assert.equal(f.root.attrs["data-checkers-revision"], "20");
  f.hub("__connection", { state: "open" });
  f.hub("checkers:state", snapshot(1, 1));
  assert.equal(f.root.attrs["data-checkers-revision"], "1", "fresh server revision 1 applied after reconnect");
  assert.equal(f.root.attrs["data-checkers-match-revision"], "1");
});
