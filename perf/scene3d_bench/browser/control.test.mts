import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { keepBrowserConnected } from './control.mts';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const timers = (t: TestContext) => t.mock.timers.enable({ apis: ['setInterval'] });

test('healthy replies do not duplicate pings; stopping twice detaches once', async t => {
  timers(t);
  let sends = 0, detaches = 0;
  const browser = { newBrowserCDPSession: async () => ({
    send: async (method: string) => { assert.equal(method, 'Browser.getVersion'); sends++; }, detach: async () => { detaches++; }
  }) };
  const stop = await keepBrowserConnected(browser, () => assert.fail('unexpected stall'));
  t.mock.timers.tick(12000); await flush();
  t.mock.timers.tick(12000); await flush();
  assert.equal(sends, 2);
  stop(); stop();
  assert.equal(detaches, 1);
});

test('pending ping is not overlapped and reports one stall', async t => {
  timers(t);
  let resolve!: (value: unknown) => void, sends = 0, detaches = 0;
  const errors: Error[] = [];
  const browser = { newBrowserCDPSession: async () => ({
    send: () => { sends++; return new Promise(r => { resolve = r; }); },
    detach: async () => { detaches++; }
  }) };
  await keepBrowserConnected(browser, e => errors.push(e));
  t.mock.timers.tick(12000); await flush();
  t.mock.timers.tick(12000); await flush();
  t.mock.timers.tick(12000); await flush();
  assert.equal(sends, 1);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(12000); await flush();
  assert.equal(errors.length, 1);
  assert.equal(detaches, 1);
  resolve('late'); await flush();
  assert.equal(errors.length, 1);
});

test('rejection during cleanup is ignored', async t => {
  timers(t);
  let reject!: (reason: Error) => void, detaches = 0;
  const errors: Error[] = [];
  const browser = { newBrowserCDPSession: async () => ({
    send: () => new Promise((_r, rej) => { reject = rej; }),
    detach: async () => { detaches++; }
  }) };
  const stop = await keepBrowserConnected(browser, e => errors.push(e));
  t.mock.timers.tick(12000); await flush();
  stop();
  reject(new Error('cleanup')); await flush();
  assert.equal(errors.length, 0);
  assert.equal(detaches, 1);
});

test('current send rejection reports failure', async t => {
  timers(t);
  const errors: Error[] = [];
  const failure = new Error('offline');
  const browser = { newBrowserCDPSession: async () => ({
    send: async () => { throw failure; }, detach: async () => {}
  }) };
  await keepBrowserConnected(browser, e => errors.push(e));
  t.mock.timers.tick(12000); await flush();
  assert.deepEqual(errors, [failure]);
});
