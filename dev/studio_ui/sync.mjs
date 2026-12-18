const MAX_ROOM = 128;
const MAX_ID = 128;
const MAX_BYTES = 8192;
const MAX_STATE = 500;
const MAX_PEERS = 256;
const FIELDS = new Set([
  'position', 'rotation', 'scale', 'color', 'opacity', 'visible', 'x', 'y', 'z',
  'rotationX', 'rotationY', 'rotationZ', 'scaleX', 'scaleY', 'scaleZ', 'roughness', 'metalness', 'parallaxScale', 'diffuseTransmission',
  'intensity', 'emissive'
]);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID && !/[\u0000-\u001f]/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
const plain = value => value !== null && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const safeString = value => typeof value === 'string' && value.length <= 1024 && !/[\u0000-\u001f\u007f<>]/.test(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const validValue = (field, value) => {
  if (['visible'].includes(field)) return typeof value === 'boolean';
  if (field==='emissive' && finite(value)) return true;
  if (['color', 'emissive'].includes(field)) return safeString(value) || Array.isArray(value) && value.length === 3 && value.every(finite);
  if (['position', 'rotation'].includes(field)) return Array.isArray(value) && value.length === 3 && value.every(finite);
  if (['opacity', 'x', 'y', 'z', 'scale', 'scaleX', 'scaleY', 'scaleZ', 'rotationX', 'rotationY', 'rotationZ', 'roughness', 'metalness', 'parallaxScale', 'diffuseTransmission', 'intensity'].includes(field)) return finite(value);
  return false;
};
const clone = value => Array.isArray(value) ? value.map(clone) : plain(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) : value;
const key = (nodeId, field) => `${nodeId}\0${field}`;
const validEdit = edit => plain(edit) && Object.keys(edit).every(k => ['nodeId', 'field', 'expected', 'value'].includes(k)) && validId(edit.nodeId) && FIELDS.has(edit.field) && validValue(edit.field, edit.expected) && validValue(edit.field, edit.value);
const wins = (a, b) => a.clock > b.clock || a.clock === b.clock && a.actor > b.actor;

export function joinStudio(room, {onEdit = () => {}, onPeers = () => {}, onError = () => {}, channelFactory, actor} = {}) {
  if (typeof room !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(room)) throw new TypeError('Invalid room');
  const actorId = actor ?? globalThis.crypto?.randomUUID?.();
  if (!validId(actorId)) throw new TypeError('Invalid actor');
  const factory = channelFactory ?? (name => new BroadcastChannel(name));
  const channel = factory(`gosx-studio:${room}`);
  const registers = new Map(), peers = new Map();
  let clock = 0, closed = false, heartbeat, expiry;
  const report = error => { try { onError(error); } catch {} };
  const post = message => {
    try {
      const data = JSON.stringify(message);
      if (new TextEncoder().encode(data).length > MAX_BYTES) return false;
      channel.postMessage(message);
      return true;
    } catch (error) { report(error); return false; }
  };
  const peerUpdate = () => { try { onPeers([...peers.keys()].filter(id => id !== actorId).sort()); } catch (e) { report(e); } };
  const apply = entry => {
    const k = key(entry.edit.nodeId, entry.edit.field), previous = registers.get(k);
    if (previous && !wins(entry, previous)) return;
    registers.set(k, {clock: entry.clock, actor: entry.actor, edit: clone(entry.edit)});
    clock = Math.max(clock, entry.clock);
    if (entry.actor !== actorId) { try { onEdit(clone(entry.edit), entry.actor); } catch (e) { report(e); } }
  };
  const validEntry = e => plain(e) && Object.keys(e).every(k => ['clock', 'actor', 'edit'].includes(k)) && Number.isSafeInteger(e.clock) && e.clock > 0 && validId(e.actor) && validEdit(e.edit);
  const sendState = () => {
    let batch = [];
    for (const entry of registers.values()) {
      const candidate = [...batch, entry];
      const msg = {type: 'state', room, actor: actorId, entries: candidate};
      if (new TextEncoder().encode(JSON.stringify(msg)).length > MAX_BYTES) {
        if (!batch.length) { report(new RangeError('State entry exceeds message limit')); continue; }
        post({type: 'state', room, actor: actorId, entries: batch});
        batch = [entry];
      } else batch = candidate;
    }
    if (batch.length) post({type: 'state', room, actor: actorId, entries: batch});
  };
  const receive = event => {
    if (closed) return;
    const m = event?.data;
    try {
      if (!plain(m) || new TextEncoder().encode(JSON.stringify(m)).length > MAX_BYTES || m.room !== room || m.actor === actorId || !validId(m.actor)) return;
      if (m.type === 'hello' || m.type === 'heartbeat') {
        if (!peers.has(m.actor) && peers.size >= MAX_PEERS) return;
        peers.set(m.actor, Date.now()); peerUpdate();
        if (m.type === 'hello') sendState();
        return;
      }
      if (m.type === 'bye') { if (peers.delete(m.actor)) peerUpdate(); return; }
      if (!peers.has(m.actor)) {
        if (peers.size >= MAX_PEERS) return;
        peers.set(m.actor, Date.now()); peerUpdate();
      } else peers.set(m.actor, Date.now());
      if (m.type === 'edit' && validEntry(m.entry) && m.entry.actor === m.actor) apply(m.entry);
      if (m.type === 'state' && Array.isArray(m.entries) && m.entries.length <= MAX_STATE) for (const e of m.entries) if (validEntry(e) && e.actor === m.actor) apply(e);
    } catch (e) { report(e); }
  };
  if (typeof channel.addEventListener === 'function') channel.addEventListener('message', receive);
  else channel.onmessage = receive;
  post({type: 'hello', room, actor: actorId});
  heartbeat = setInterval(() => { if (!closed) post({type: 'heartbeat', room, actor: actorId}); }, 3000);
  expiry = setInterval(() => {
    const now = Date.now(); let changed = false;
    for (const [id, seen] of peers) if (now - seen > 10000) { peers.delete(id); changed = true; }
    if (changed) peerUpdate();
  }, 2000);
  heartbeat.unref?.(); expiry.unref?.();
  return {
    actor: actorId,
    send(edit) {
      if (closed || !validEdit(edit) || clock >= Number.MAX_SAFE_INTEGER) { if (!closed) report(new TypeError('Invalid edit')); return false; }
      const entry = {clock: ++clock, actor: actorId, edit: clone(edit)};
      const msg = {type: 'edit', room, actor: actorId, entry};
      if (registers.size >= MAX_STATE && !registers.has(key(edit.nodeId, edit.field))) { report(new RangeError('State limit exceeded')); return false; }
      if (new TextEncoder().encode(JSON.stringify(msg)).length > MAX_BYTES) { report(new RangeError('Edit exceeds message limit')); return false; }
      apply(entry);
      return post(msg);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat); clearInterval(expiry);
      post({type: 'bye', room, actor: actorId});
      if (typeof channel.removeEventListener === 'function') channel.removeEventListener('message', receive);
      else if (channel.onmessage === receive) channel.onmessage = null;
      try { channel.close?.(); } catch (e) { report(e); }
      peers.clear();
    }
  };
}
