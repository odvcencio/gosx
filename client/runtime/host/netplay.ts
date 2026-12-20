// @ts-check
// GoSX netplay browser binding: owns RTCPeerConnection and one unreliable data
// channel per connection, and exposes a polled datagram API to Go WASM
// (netplay/client). Applications write no JavaScript. The signaling messages
// match package netplay/signal; Go carries them over the hub WebSocket.
(function() {
  "use strict";
  const MAX_PACKET = 1200;      // netplay.MaxPacketSize
  const QUEUE_SLOTS = 128;      // received datagrams held per connection
  const MAX_BUFFERED = 16 * 1024; // above this the channel drops sends
  const MAX_CONNECTIONS = 8;
  const MAX_SDP = 16 * 1024;
  const MAX_CANDIDATES = 64;

  const conns = new Map<number, any>();
  let nextID = 1;

  function supported() { return typeof window.RTCPeerConnection === "function"; }

  // A connection reports each of "open", "failed" and "closed" at most once,
  // and nothing after it has failed or closed.
  function notify(c: any, next: any) {
    if (c.state === next || c.state === "closed" || c.state === "failed") return;
    c.state = next;
    try { if (c.cfg.onState) c.cfg.onState(next); } catch (_) { /* a callback error must not break the connection */ }
  }

  function emit(c: any, event: any, data: any) {
    try { c.cfg.onSignal(event, JSON.stringify(data)); } catch (_) { /* Go side gone */ }
  }

  function release(c: any) {
    try { if (c.dc) { c.dc.onopen = c.dc.onmessage = c.dc.onclose = c.dc.onerror = null; c.dc.close(); } } catch (_) {}
    try { c.pc.onicecandidate = c.pc.onconnectionstatechange = null; c.pc.close(); } catch (_) {}
  }

  function fail(c: any) {
    if (c.state === "closed" || c.state === "failed") return;
    notify(c, "failed");
    release(c);
  }

  function pushIncoming(c: any, data: any) {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    // An engine worker asks for datagrams to be pushed to it (cfg.onDatagram)
    // instead of polled: it owns the Go side but cannot reach this queue.
    if (bytes && typeof c.cfg.onDatagram === "function" && bytes.length > 0 && bytes.length <= MAX_PACKET) {
      c.received++;
      try { c.cfg.onDatagram(bytes.slice()); } catch (_) { /* the receiver is gone */ }
      return;
    }
    if (!bytes || bytes.length > MAX_PACKET || bytes.length === 0 || c.count === QUEUE_SLOTS) { c.receiveDropped++; return; }
    const slot = (c.head + c.count) % QUEUE_SLOTS;
    c.queue.set(bytes, slot * MAX_PACKET);
    c.lens[slot] = bytes.length;
    c.count++;
    c.received++;
  }

  function open(cfg: any) {
    if (!cfg || typeof cfg.onSignal !== "function") return 0;
    const failEarly = () => { try { if (cfg.onState) cfg.onState("failed"); } catch (_) {} return 0; };
    if (!supported() || conns.size >= MAX_CONNECTIONS) return failEarly();
    let pc: any = undefined, dc: any = undefined;
    try {
      pc = new window.RTCPeerConnection({ iceServers: Array.isArray(cfg.iceServers) ? cfg.iceServers : [] });
      dc = pc.createDataChannel("netplay", { ordered: false, maxRetransmits: 0, negotiated: true, id: 0 });
    } catch (_) {
      try { if (pc) pc.close(); } catch (_) {}
      return failEarly();
    }
    dc.binaryType = "arraybuffer";
    // An engine worker can take over the channel (cfg.adopt transfers it, which
    // a browser allows only right after creation). The worker then sends and
    // receives datagrams itself, off the page's main thread. If the transfer
    // is refused, the page keeps the channel and relays datagrams.
    let adoptedChannel = false;
    if (typeof cfg.adopt === "function") {
      try { adoptedChannel = cfg.adopt(dc) === true; } catch (_) { adoptedChannel = false; }
    }
    const id = nextID++;
    const c = {
      id, cfg, pc, dc: adoptedChannel ? null : dc, adopted: adoptedChannel, state: "connecting", session: String(cfg.session || ""),
      queue: new Uint8Array(QUEUE_SLOTS * MAX_PACKET), lens: new Int32Array(QUEUE_SLOTS), head: 0, count: 0,
      received: 0, receiveDropped: 0, sent: 0, sendDropped: 0,
      sendDroppedInvalid: 0, sendDroppedCongested: 0, sendDroppedDisconnected: 0, sendDroppedError: 0,
      offered: false, held: [] as any[], remoteSet: false, remoteReady: false, early: [] as any[], remoteCandidates: 0,
    };
    conns.set(id, c);
    if (!adoptedChannel) {
      dc.onopen = () => notify(c, "open");
      dc.onclose = () => { if (c.state === "connecting") fail(c); else notify(c, "closed"); };
      dc.onmessage = (ev: any) => pushIncoming(c, ev.data);
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") fail(c);
      else if (pc.connectionState === "closed") notify(c, c.state === "connecting" ? "failed" : "closed");
    };
    pc.onicecandidate = (ev: any) => {
      const cand = ev.candidate
        ? { session: c.session, candidate: ev.candidate.candidate, sdpMid: ev.candidate.sdpMid || "", sdpMLineIndex: ev.candidate.sdpMLineIndex || 0, usernameFragment: ev.candidate.usernameFragment || "" }
        : { session: c.session, candidate: "", sdpMLineIndex: 0 };
      if (!c.offered) c.held.push(cand);
      else emit(c, "netplay.candidate", cand);
    };
    (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const sdp = (pc.localDescription && pc.localDescription.sdp) || offer.sdp;
        if (typeof sdp !== "string" || sdp.length > MAX_SDP) throw new Error("offer size");
        if (c.state !== "connecting") return;
        emit(c, "netplay.offer", { session: c.session, sdp });
        c.offered = true;
        for (const cand of c.held) emit(c, "netplay.candidate", cand);
        c.held = [];
      } catch (_) { fail(c); }
    })();
    return id;
  }

  function applyRemote(c: any, data: any) {
    c.pc.addIceCandidate({ candidate: data.candidate, sdpMid: data.sdpMid, sdpMLineIndex: data.sdpMLineIndex }).catch(() => {});
  }

  function signal(id: any, event: any, json: any) {
    const c = conns.get(id);
    if (!c || c.state === "closed" || c.state === "failed") return;
    let data: any;
    try { data = JSON.parse(json); } catch (_) { return; }
    if (!data || typeof data !== "object" || data.session !== c.session) return;
    if (event === "netplay.answer") {
      if (c.remoteSet || typeof data.sdp !== "string" || data.sdp.length > MAX_SDP || data.sdp.indexOf("v=0") !== 0) return;
      c.remoteSet = true;
      c.pc.setRemoteDescription({ type: "answer", sdp: data.sdp }).then(() => {
        c.remoteReady = true;
        for (const cand of c.early) applyRemote(c, cand);
        c.early = [];
      }).catch(() => fail(c));
    } else if (event === "netplay.candidate") {
      if (typeof data.candidate !== "string" || data.candidate === "" || data.candidate.length > 1024) return;
      if (++c.remoteCandidates > MAX_CANDIDATES) return;
      if (!c.remoteReady) { c.early.push(data); return; }
      applyRemote(c, data);
    } else if (event === "netplay.failure") {
      fail(c);
    }
  }

  function send(id: any, bytes: any, n: any) {
    const c = conns.get(id);
    if (!c) return false;
    if (!c.dc || c.state !== "open") { c.sendDroppedDisconnected++; return false; }
    if (!bytes) return false;
    if (!(n > 0) || n > MAX_PACKET || n > bytes.length) { c.sendDropped++; c.sendDroppedInvalid++; return false; }
    if (c.dc.bufferedAmount > MAX_BUFFERED) { c.sendDropped++; c.sendDroppedCongested++; return false; }
    try {
      c.dc.send(bytes.subarray(0, n));
      c.sent++;
      return true;
    } catch (_) { c.sendDropped++; c.sendDroppedError++; return false; }
  }

  function recv(id: any, dst: any) {
    const c = conns.get(id);
    if (!c || c.count === 0 || !dst) return -1;
    const n = Math.min(c.lens[c.head], dst.length);
    dst.set(c.queue.subarray(c.head * MAX_PACKET, c.head * MAX_PACKET + n));
    c.head = (c.head + 1) % QUEUE_SLOTS;
    c.count--;
    return n;
  }

  // The worker that adopted a channel reports its "open" and "closed" here,
  // so failure and closure keep their meaning for the connection.
  function adopted(id: any, next: any) {
    const c = conns.get(id);
    if (c && c.adopted && (next === "open" || next === "closed")) notify(c, next);
  }

  function state(id: any) { const c = conns.get(id); return c ? c.state : "closed"; }

  function stats(id: any) {
    const c = conns.get(id);
    if (!c) return null;
    return {
      received: c.received, receiveDropped: c.receiveDropped, sent: c.sent, sendDropped: c.sendDropped,
      sendDroppedInvalid: c.sendDroppedInvalid, sendDroppedCongested: c.sendDroppedCongested,
      sendDroppedDisconnected: c.sendDroppedDisconnected, sendDroppedError: c.sendDroppedError, queued: c.count,
    };
  }

  function close(id: any) {
    const c = conns.get(id);
    if (!c) return;
    if (c.state !== "failed") c.state = "closed";
    release(c);
    conns.delete(id);
  }

  const api = { version: 1, supported, open, signal, send, recv, state, stats, close, adopted };
  // The typed host namespace, like __gosx.workbench. No new ambient global.
  const host: any = (window as any).__gosx;
  if (!host) return;
  host.netplay = api;

  const register: any = (window as any).__gosx_register_bootstrap_feature;
  if (typeof register === "function") {
    register("netplay", function() {
      return {
        disposePage() { for (const id of Array.from(conns.keys())) close(id); },
      };
    });
  }
})();
