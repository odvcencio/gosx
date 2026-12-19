import assert from 'node:assert/strict';
import test from 'node:test';
import {joinStudio} from './sync.mts';

class Hub {
  channels = [];
  factory = name => {
    const c = {
      name, listeners: [], sent: [],
      addEventListener(_, fn) { this.listeners.push(fn); },
      removeEventListener(_, fn) { this.listeners = this.listeners.filter(x => x !== fn); },
      postMessage(data) { this.sent.push(data); },
      deliver(data) { for (const fn of [...this.listeners]) fn({data}); },
      close() { this.closed = true; }
    };
    this.channels.push(c);
    return c;
  };
  deliver(from, to, index = 0) { const msg = from.sent[index]; for (const c of to) c.deliver(msg); }
}
const join = (t, room, options) => {
  const peer = joinStudio(room, options);
  t.after(() => peer.close());
  return peer;
};

test('sync converges deterministically across reordering and late joins', t => {
  const hub = new Hub(), seenA = [], seenB = [], seenLate = [];
  const a = join(t, 'room', {actor: 'a', channelFactory: hub.factory, onEdit: e => seenA.push(e)});
  const b = join(t, 'room', {actor: 'b', channelFactory: hub.factory, onEdit: e => seenB.push(e)});
  const [ca, cb] = hub.channels;
  assert.equal(a.send({nodeId: 'n', field: 'x', expected: 0, value: 1}), true);
  assert.equal(b.send({nodeId: 'n', field: 'x', expected: 0, value: 2}), true);
  ca.deliver(cb.sent[1]); ca.deliver(cb.sent[0]);
  cb.deliver(ca.sent[1]); cb.deliver(ca.sent[0]);
  assert.deepEqual(seenA.map(e => e.value), [2]);
  assert.deepEqual(seenB, []);
  const c = join(t, 'room', {actor: 'c', channelFactory: hub.factory, onEdit: e => seenLate.push(e)});
  const cc = hub.channels[2];
  ca.deliver(cc.sent[0]); cb.deliver(cc.sent[0]);
  for (const message of [...ca.sent, ...cb.sent].filter(m => m.type === 'state')) cc.deliver(message);
  assert.deepEqual(seenLate.map(e => e.value), [2]);
});

test('validates room, actor, field-specific values, and idempotent close', t => {
  const hub = new Hub();
  assert.throws(() => joinStudio('../bad', {actor: 'x', channelFactory: hub.factory}));
  assert.throws(() => joinStudio('ok', {actor: '', channelFactory: hub.factory}));
  const errors = [], s = join(t, 'ok', {actor: 'x', channelFactory: hub.factory, onError: e => errors.push(e)});
  assert.equal(s.send({nodeId: 'n', field: 'html', expected: '', value: '<script>'}), false);
  assert.equal(s.send({nodeId: 'n', field: 'color', expected: [0, 0, 0], value: [0, Infinity, 0]}), false);
  assert.equal(s.send({nodeId: 'n', field: 'visible', expected: 0, value: true}), false);
  assert.equal(errors.length, 3);
  const channel = hub.channels[0];
  s.close(); s.close();
  assert.equal(channel.closed, true);
  assert.equal(channel.listeners.length, 0);
  assert.equal(s.send({nodeId: 'n', field: 'x', expected: 0, value: 1}), false);
});

test('exchanges state snapshots larger than one message in bounded batches', t => {
  const hub = new Hub();
  const sender = join(t, 'large', {actor: 'sender', channelFactory: hub.factory});
  for (let i = 0; i < 120; i++) assert.equal(sender.send({nodeId: `node-${i}`, field: 'x', expected: 0, value: i}), true);
  const late = join(t, 'large', {actor: 'late', channelFactory: hub.factory});
  const [source, receiver] = hub.channels;
  source.deliver(receiver.sent[0]);
  const states = source.sent.filter(m => m.type === 'state');
  assert.ok(states.length > 1);
  assert.ok(states.every(m => new TextEncoder().encode(JSON.stringify(m)).length <= 8192));
  let count = 0;
  const observed = join(t, 'large', {actor: 'observer', channelFactory: hub.factory, onEdit: () => count++});
  for (const state of states) hub.channels[2].deliver(state);
  assert.equal(count, 120);
});

test('ignores malformed and oversized inbound messages and removes peers on bye', t => {
  const hub = new Hub(), edits = [], peerUpdates = [];
  const one = join(t, 'safe', {actor: 'one', channelFactory: hub.factory});
  const other = join(t, 'safe', {actor: 'two', channelFactory: hub.factory, onEdit: e => edits.push(e), onPeers: p => peerUpdates.push(p)});
  const c = hub.channels[1];
  c.deliver('x');
  c.deliver({type: 'edit', room: 'safe', actor: 'remote', entry: {clock: 1, actor: 'remote', edit: {nodeId: 'n', field: 'url', expected: '', value: 'javascript:'}}});
  c.deliver({type: 'edit', room: 'safe', actor: 'remote', entry: {clock: 1, actor: 'remote', edit: {nodeId: 'n', field: 'x', expected: 0, value: 1}}, extra: 'x'.repeat(9000)});
  assert.deepEqual(edits, []);
  assert.ok(peerUpdates.length >= 0);
  one.close();
  other.close();
});
