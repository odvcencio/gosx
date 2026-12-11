// Regression test for the boot watchdog: a root that becomes ready during
// the 250 ms recovering delay must not be reloaded. Runs the TypeScript
// source directly (types stripped) against a fake DOM with manual timers:
//   node --test game/boot/bootpage/watchdog.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function runWatchdog() {
  let now = 0;
  let nextID = 1;
  const timers = [];
  const reloads = { count: 0 };
  const storage = new Map();
  const root = {
    __gosxBoot: false,
    isConnected: true,
    dataset: { bootBudgetMs: '1000', boot: 'loading' },
    querySelector() { return null; },
  };
  const observers = [];
  const sandbox = {
    console,
    Date: { now: () => now },
    setTimeout(fn, ms) {
      const id = nextID++;
      timers.push({ id, at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    document: {
      querySelector: (sel) => (sel === '[data-boot-root]' ? root : null),
      documentElement: {},
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    location: {
      pathname: '/game',
      search: '',
      reload() { reloads.count++; },
    },
    sessionStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'watchdog.ts'), 'utf8');
  vm.runInContext(stripTypeScriptTypes(src), sandbox, { filename: 'watchdog.ts' });
  const advance = (ms) => {
    now += ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const due = timers.filter((t) => t.at <= now);
      if (due.length === 0) break;
      for (const t of due) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    }
  };
  return { root, reloads, storage, advance };
}

test('watchdog does not reload a root that became ready during recovery', () => {
  const { root, reloads, storage, advance } = runWatchdog();
  advance(1000); // budget expires: recovery arms the reload and the marker
  assert.equal(storage.get('gosx-boot:/game'), 'retried');
  root.dataset.boot = 'ready'; // boot succeeds during the 250 ms delay
  advance(250);
  assert.equal(reloads.count, 0, 'ready root was reloaded');
  assert.equal(storage.has('gosx-boot:/game'), false, 'retry marker not cleared');
});
