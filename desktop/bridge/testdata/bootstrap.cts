const assert = require('node:assert/strict');
const vm = require('node:vm');
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
function page() {
  const posted = [];
  let receive;
  const window = {chrome: {webview: {
    postMessage(raw) { posted.push(JSON.parse(raw)); },
    addEventListener(_, handler) { receive = handler; }
  }}};
  const context = vm.createContext({window});
  return {window, posted, run(script) { vm.runInContext(script, context); },
    event(raw) { receive({data: typeof raw === 'string' ? raw : JSON.stringify(raw)}); }};
}
async function main() {
  const p = page();
  p.run(input.script);
  const api = p.window.gosxDesktop;
  assert.equal(api.hasMethod('a'), true);
  assert.equal(api.hasMethod('b'), false);
  for (const name of ['call', 'emit', 'on', 'service', 'refreshMethods']) {
    assert.equal(typeof api[name], 'function', name + ' is part of the page API');
  }

  // F12: two refreshes must not advance the page's idea of the host
  // revision, or the genuine revision-2 publication is dropped.
  for (let i = 0; i < 2; i++) {
    const refreshing = api.refreshMethods();
    const query = p.posted[p.posted.length - 1];
    assert.equal(query.op, 'list_methods');
    p.event({op: 'res', id: query.id, payload: {methods: ['a']}});
    await refreshing;
  }
  p.event({op: 'evt', method: 'gosx.desktop.methods.changed', payload: {methods: ['a', 'b'], revision: 2}});
  assert.equal(api.hasMethod('b'), true, 'revision-2 host publication must become visible after refreshes');

  // F10: a correlated limit fault rejects the affected promise while an
  // unrelated accepted request still resolves.
  const rejected = api.call('too.big');
  const rejectedID = p.posted[p.posted.length - 1].id;
  const accepted = api.call('fine');
  const acceptedID = p.posted[p.posted.length - 1].id;
  const rejection = assert.rejects(rejected, (err) => err.code === 'bridge.too_large');
  p.event({op: 'err', id: rejectedID, error: {code: 'bridge.too_large', message: 'too large'}});
  await rejection;
  p.event({op: 'res', id: acceptedID, payload: 'ok'});
  assert.equal(await accepted, 'ok');

  // F10 cleanup: an uncorrelatable fault with one pending call rejects it
  // instead of leaving the promise pending forever.
  const orphaned = api.call('orphan');
  const orphanRejection = assert.rejects(orphaned, (err) => err.code === 'bridge.rate_limited');
  p.event({op: 'err', error: {code: 'bridge.rate_limited', message: 'slow down'}});
  await orphanRejection;
}
main().then(() => {}, (err) => { console.error(err); process.exit(1); });
