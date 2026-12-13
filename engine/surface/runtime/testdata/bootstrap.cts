const assert = require('node:assert/strict');
const vm = require('node:vm');
const {TextDecoder} = require('node:util');
const source = require('node:fs').readFileSync(0, 'utf8');
const WASM_BYTES = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]).buffer;

const mutationObservers = new Set();
function notifyMutation(parent) {
  for (const mo of Array.from(mutationObservers)) {
    if (!mo.active || !mo.options || !mo.options.childList) continue;
    let isAncestor = false;
    if (mo.options.subtree) {
      for (let n = parent; n; n = n.parentNode) if (n === mo.target) { isAncestor = true; break; }
    }
    if (mo.target === parent || isAncestor) mo.cb([], mo);
  }
}

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attributes = [];
    this.attrMap = {};
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.listeners = {};
    this.width = 300;
    this.height = 150;
    this.ctxCalls = [];
  }
  getAttribute(name) { return name in this.attrMap ? this.attrMap[name] : null; }
  setAttribute(name, value) {
    this.attrMap[name] = String(value);
    const found = this.attributes.find(a => a.name === name);
    if (found) found.value = String(value); else this.attributes.push({name, value: String(value)});
  }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener(name, fn) {
    const list = this.listeners[name] || [];
    this.listeners[name] = list.filter(f => f !== fn);
  }
  dispatch(name, ev) { for (const fn of (this.listeners[name] || []).slice()) fn(ev); }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    notifyMutation(this);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    assert.notEqual(i, -1);
    this.children.splice(i, 1);
    child.parentNode = null;
    notifyMutation(this);
    return child;
  }
  replaceChild(next, old) {
    const i = this.children.indexOf(old);
    assert.notEqual(i, -1);
    this.children[i] = next;
    next.parentNode = this;
    old.parentNode = null;
    notifyMutation(this);
    return old;
  }
  getBoundingClientRect() {
    const w = this.style.width ? parseFloat(this.style.width) : this.width;
    const h = this.style.height ? parseFloat(this.style.height) : this.height;
    return {width: w, height: h, left: 0, top: 0};
  }
  get clientWidth() { return this.getBoundingClientRect().width; }
  get clientHeight() { return this.getBoundingClientRect().height; }
  getContext() {
    const el = this;
    return {
      fillRect(...a) { el.ctxCalls.push(['fillRect', ...a]); },
      fillText(...a) { el.ctxCalls.push(['fillText', ...a]); },
      get fillStyle() { return ''; }, set fillStyle(v) {},
      get font() { return ''; }, set font(v) {},
      get textAlign() { return ''; }, set textAlign(v) {},
      get textBaseline() { return ''; }, set textBaseline(v) {},
    };
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map(s => s.trim());
    const matches = (el) => parts.some(part => {
      const m = part.match(/^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const v = el.getAttribute(m[1]);
      return m[2] === undefined ? v !== null : v === m[2];
    });
    const out = [];
    const walk = (el) => { for (const c of el.children) { if (matches(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
}

class FakeMutationObserver {
  constructor(cb) { this.cb = cb; this.active = false; }
  observe(target, options) { this.target = target; this.options = options; this.active = true; mutationObservers.add(this); }
  disconnect() { this.active = false; mutationObservers.delete(this); }
}

class FakeResizeObserver {
  constructor(cb) { this.cb = cb; FakeResizeObserver.instances.push(this); }
  observe(el) { this.el = el; }
  disconnect() { this.el = null; }
  trigger() { if (this.el) this.cb([], this); }
}
FakeResizeObserver.instances = [];

function makePage() {
  mutationObservers.clear();
  FakeResizeObserver.instances = [];
  const html = new El('html');
  const head = new El('head');
  const body = new El('body');
  html.appendChild(head);
  html.appendChild(body);
  const document = {
    documentElement: html,
    body,
    head,
    readyState: 'complete',
    createElement(tag) { return new El(tag); },
    contains(el) {
      for (let n = el; n; n = n.parentNode) if (n === html) return true;
      return false;
    },
    querySelectorAll(selector) { return html.querySelectorAll(selector); },
    addEventListener() {},
  };
  const window = {devicePixelRatio: 2};
  const state = {
    fetches: [], hydrates: [], dispatches: [], disposed: [], ticks: [],
    raf: new Map(), rafID: 0,
  };
  window.__gosx_hydrate_engine_surface = (id, component, propsJSON, programData, format, canvas) => {
    state.hydrates.push({id, component, propsJSON, programData, format, canvas});
    return '';
  };
  window.__gosx_dispatch_engine_surface_event = (id, kind, payload, str) => {
    state.dispatches.push({id, kind, payload: Array.from(payload), str});
  };
  window.__gosx_dispose_engine_surface = (id) => { state.disposed.push(id); };
  window.__gosx_tick_engine_surface = (id, n) => { state.ticks.push(id); };
  async function fakeFetch(url) {
    state.fetches.push(url);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => (String(url).includes('runtime.wasm') ? WASM_BYTES.slice(0) : new Uint8Array([1, 2, 3]).buffer),
    };
  }
  class FakeGo {
    constructor() { this.importObject = {}; }
    run() {}
  }
  const sandbox = {
    window, document,
    fetch: fakeFetch,
    Go: FakeGo,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame(cb) { const id = ++state.rafID; state.raf.set(id, cb); return id; },
    cancelAnimationFrame(id) { state.raf.delete(id); },
    atob: (s) => Buffer.from(s, 'base64').toString('latin1'),
    TextDecoder,
    WebAssembly: {instantiate: WebAssembly.instantiate},
    console,
    setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context);
  const discover = sandbox.__gosx_surface_discover;
  assert.equal(typeof discover, 'function', 'bootstrap must export __gosx_surface_discover');
  return {
    window, document, body, head, state, discover,
    stepFrames(count) {
      for (let i = 0; i < count; i++) {
        const callbacks = Array.from(state.raf.values());
        state.raf.clear();
        for (const cb of callbacks) cb();
      }
    },
    resize() {
      for (const ro of FakeResizeObserver.instances) ro.trigger();
    },
  };
}

async function tick() { await new Promise(r => setImmediate(r)); }

async function main() {
  // F28: a missing-status canvas is painted without loading WASM.
  {
    const page = makePage();
    const canvas = new El('canvas');
    canvas.setAttribute('data-gosx-engine-component', 'Ghost');
    canvas.setAttribute('data-gosx-engine-status', 'missing');
    page.body.appendChild(canvas);
    await page.discover(page.document);
    assert.deepEqual(page.state.fetches, [], 'missing-only discovery must not fetch WASM or bytecode');
    assert.ok(canvas.ctxCalls.some(c => c[0] === 'fillText' && String(c[1]).includes('surface unavailable')),
      'missing canvas must get fallback painting');
    assert.equal(page.state.hydrates.length, 0);
  }

  // F15 + F5 + F14: one mount despite overlapping discoveries, UTF-8
  // props preserved, backing store stable at DPR 2.
  {
    const page = makePage();
    const wrapper = new El('div');
    const canvas = new El('canvas');
    const props = JSON.stringify({text: 'café 😀'});
    canvas.setAttribute('data-gosx-engine-component', 'Demo');
    canvas.setAttribute('data-gosx-engine-bytecode', '/prog.json');
    canvas.setAttribute('data-gosx-engine-props', Buffer.from(props, 'utf8').toString('base64'));
    wrapper.appendChild(canvas);
    page.body.appendChild(wrapper);

    const first = page.discover(page.document);
    const second = page.discover(page.document);
    await Promise.all([first, second]);
    assert.equal(page.state.hydrates.length, 1, 'overlapping discoveries must hydrate once');
    assert.equal(page.state.hydrates[0].propsJSON, props, 'props must survive as UTF-8');

    assert.equal(canvas.style.width, '300px', 'logical layout width must be pinned');
    assert.equal(canvas.width, 600);
    assert.equal(canvas.height, 300);
    page.resize();
    page.resize();
    page.resize();
    assert.equal(canvas.width, 600, 'backing width grew on repeated resize');
    assert.equal(canvas.height, 300, 'backing height grew on repeated resize');

    canvas.dispatch('click', {clientX: 5, clientY: 6, button: 0, buttons: 0});
    const clicks = page.state.dispatches.filter(d => d.kind === 1);
    assert.equal(clicks.length, 1, 'exactly one click handler must be installed');

    page.stepFrames(3);
    assert.equal(page.state.ticks.length, 3, 'exactly one RAF loop must tick');

    // F13: removing the ancestor disposes the surface and stops ticks.
    page.body.removeChild(wrapper);
    await tick();
    assert.equal(page.state.disposed.length, 1, 'ancestor removal must dispose the surface');
    const ticksAtDispose = page.state.ticks.length;
    page.stepFrames(3);
    assert.equal(page.state.ticks.length, ticksAtDispose, 'ticks continued after disposal');

    // The claim is released on disposal: re-attaching discovers fresh.
    page.body.appendChild(wrapper);
    await page.discover(page.document);
    assert.equal(page.state.hydrates.length, 2, 'rediscovery after disposal must mount again');
  }
}

main().then(() => {}, (err) => { console.error(err); process.exit(1); });
