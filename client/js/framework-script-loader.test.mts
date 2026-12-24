import { transpileRuntimeSource } from "./runtime-source.ts";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('../runtime/node_modules/typescript');
const root = path.resolve(import.meta.dirname, '../..');
const compatibility = transpileRuntimeSource("../runtime/host/compatibility.ts");

test('framework scripts have one DOM factory; every exception has a different purpose', () => {
  const allowed = new Map([
    ['client/runtime/host/compatibility.ts:create', 'The framework script loader core, shipped first in host-compat.'],
    ['client/runtime/host/stripe-bridge.ts:ensureStripeScript', 'Third party Stripe SDK, not a framework chunk.'],
    ['client/runtime/host/navigation.ts:replayInlineNavigationScripts', 'Replays author inline code without fetching a chunk.'],
  ]);
  const counts = new Map();
  function scan(dir: string) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const file = dir + '/' + entry.name;
      if (entry.isDirectory()) { scan(file); continue; }
      if (!file.endsWith('.ts') || file.endsWith('.d.ts') || file.endsWith('.test.ts')) continue;
      const tree = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
      function walk(node: import('../runtime/node_modules/typescript/lib/typescript.js').Node, owner = '') {
        if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) owner = node.name?.getText(tree) || owner;
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === 'createElement' && node.arguments[0]
          && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text.toLowerCase() === 'script') {
          const key = file + ':' + owner;
          assert.ok(allowed.has(key), 'Script creation outside the core: ' + key);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
        ts.forEachChild(node, child => walk(child, owner));
      }
      walk(tree);
    }
  }
  scan('client/runtime');
  scan('client/js/bootstrap-src');
  for (const [key, reason] of allowed) assert.equal(counts.get(key), 1, key + ': ' + reason);
});

/** A script element as the loader leaves it when it attaches the element. */
interface FakeScript {
  src: string; nonce: string; async: boolean; parentNode: object | null;
  attrs: Record<string, string>; setAttribute(k: string, v: string): void;
  onload: (() => void) | null; onerror: (() => void) | null;
}
interface ScriptLoadOptions {
  src: string; integrity?: string; async?: boolean; role?: string; timeoutMS?: number;
  nonce?(script: FakeScript): void; ready?(): unknown; timeoutError?(): Error;
}

function page() {
  const attached: FakeScript[] = [], timers = new Map<() => void, () => void>();
  const head = {
    appendChild(script: FakeScript) { attached.push(script); script.parentNode = head; },
    removeChild(script: FakeScript) { attached.splice(attached.indexOf(script), 1); script.parentNode = null; },
  };
  const window: { __gosx?: { host: { scripts: { load(options: ScriptLoadOptions): Promise<unknown> } } } } = {};
  const document: { head: object; createElement(): Pick<FakeScript, 'attrs' | 'setAttribute'> } = { head, createElement: () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }) };
  vm.runInNewContext(compatibility, { window, document,
    setTimeout(fn: () => void) { timers.set(fn, fn); return fn; }, clearTimeout(id: () => void) { timers.delete(id); } });
  return { loader: window.__gosx!.host.scripts, attached, timers };
}

test('the core preserves URL, SRI, nonce, ordering and missing API failures', async () => {
  const { loader, attached } = page();
  const pending = loader.load({ src: '/gosx/chunk.abcdef0123456789.js', integrity: 'sha256-test', async: false,
    role: 'feature-test', nonce(script) { script.nonce = 'active-document'; },
    ready() { throw new Error('missing API'); } });
  const script = attached[0];
  assert.equal(script.src, '/gosx/chunk.abcdef0123456789.js');
  assert.equal(script.attrs.integrity, 'sha256-test');
  assert.equal(script.nonce, 'active-document');
  assert.equal(script.async, false);
  assert.equal(script.attrs.crossorigin, 'anonymous');
  assert.equal(script.attrs.referrerpolicy, 'no-referrer');
  script.onload!();
  await assert.rejects(pending, /missing API/);
  assert.equal(attached.length, 0);
});

test('timeout removes a failed attempt and releases handlers before a retry', async () => {
  const { loader, attached, timers } = page();
  const pending = loader.load({ src: '/chunk.js', timeoutMS: 15000, timeoutError: () => new Error('timeout') });
  const script = attached[0];
  [...timers.keys()][0]();
  await assert.rejects(pending, /timeout/);
  assert.equal(script.onload, null);
  assert.equal(script.onerror, null);
  assert.equal(timers.size, 0);
  assert.equal(attached.length, 0);
  const retry = loader.load({ src: '/chunk.js', ready: () => 'API' });
  attached[0].onload!();
  assert.equal(await retry, 'API');
});

test('a load without a timeout still releases its handlers once it settles', async () => {
  const { loader, attached } = page();
  const pending = loader.load({ src: '/chunk.js', ready: () => 'API' });
  const script = attached[0];
  script.onload!();
  assert.equal(await pending, 'API');
  assert.equal(script.onload, null);
  assert.equal(script.onerror, null);
});

test('a timeout without timeoutError rejects with a default error instead of hanging', async () => {
  const { loader, attached, timers } = page();
  const pending = loader.load({ src: '/chunk.js', timeoutMS: 15000 });
  [...timers.keys()][0]();
  await assert.rejects(pending, /timed out loading \/chunk\.js/);
  assert.equal(attached.length, 0);
});
