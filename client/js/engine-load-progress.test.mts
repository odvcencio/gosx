import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("./bootstrap-src/30b-tail-engine-mounting.ts", import.meta.url), "utf8");
const block = source.slice(
  source.indexOf("// engine-load-progress:begin"),
  source.indexOf("// engine-load-progress:end"),
);

function page(now = { t: 1000 }) {
  const attrs = new Map<string, string>();
  const props = new Map<string, string>();
  const root = {
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    style: { setProperty: (k: string, v: string) => props.set(k, v) },
  };
  const context: Record<string, unknown> = {
    document: { documentElement: root },
    Date: { now: () => now.t },
    ReadableStream, Response, Number, Math, Map,
  };
  vm.createContext(context);
  vm.runInContext(block, context);
  return { attrs, props, context, now };
}

function stream(chunks: Uint8Array[], headers: Record<string, string>) {
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers });
}

test("download progress reaches the document root and never goes down", async () => {
  const p = page();
  const record = { programRef: "/a.wasm", programSize: 400 };
  const chunks = [100, 100, 100, 100].map((n) => new Uint8Array(n));
  const tracked = (p.context as any).trackGoWASMEngineDownload(record, stream(chunks, { "content-type": "application/wasm" }));
  assert.equal(p.attrs.get("data-gosx-engine-load-state"), "loading");
  const reader = tracked.body.getReader();
  const seen: number[] = [];
  for (;;) {
    p.now.t += 150; // past the 100 ms limit, so each chunk writes
    const chunk = await reader.read();
    if (chunk.done) break;
    seen.push(Number(p.attrs.get("data-gosx-engine-load")));
  }
  assert.deepEqual(seen, [0.25, 0.5, 0.75, 1]);
  assert.equal(Number.isInteger(Number(p.props.get("--gosx-engine-load-percent"))), true);
  assert.equal(p.props.get("--gosx-engine-load"), "1.000");
  assert.equal(p.props.get("--gosx-engine-load-percent"), "100");
  assert.equal(tracked.headers.get("content-type"), "application/wasm", "the response keeps its headers");
  (p.context as any).finishGoWASMEngineDownload(record, "ready");
  assert.equal(p.attrs.get("data-gosx-engine-load-state"), "ready");
  assert.equal(p.attrs.get("data-gosx-engine-load"), "1.000");
});

test("writes are limited to ten a second", async () => {
  const p = page();
  const record = { programRef: "/b.wasm", programSize: 1000 };
  const chunks = Array.from({ length: 10 }, () => new Uint8Array(100));
  const tracked = (p.context as any).trackGoWASMEngineDownload(record, stream(chunks, {}));
  const writes = new Set<string>();
  const reader = tracked.body.getReader();
  for (;;) {
    const chunk = await reader.read(); // the clock stands still: 10 chunks inside one 100 ms window
    if (chunk.done) break;
    writes.add(String(p.attrs.get("data-gosx-engine-load")));
  }
  assert.equal(writes.size, 1, "chunks inside one window write nothing after the first write");
  assert.equal([...writes][0], "0.000", "the number stays at the first write");
});

test("a compressed response's Content-Length is not the total", () => {
  const p = page();
  const ctx = p.context as any;
  assert.equal(ctx.goWASMEngineExpectedBytes({ programSize: 0 }, new Response("x", { headers: { "content-length": "900" } })), 900);
  assert.equal(ctx.goWASMEngineExpectedBytes({ programSize: 0 }, new Response("x", { headers: { "content-length": "900", "content-encoding": "br" } })), 0);
  assert.equal(ctx.goWASMEngineExpectedBytes({ programSize: 5000 }, new Response("x", { headers: { "content-length": "900", "content-encoding": "br" } })), 5000);
});

test("with no known size the state says loading and no number is written until ready", async () => {
  const p = page();
  const record = { programRef: "/c.wasm", programSize: 0 };
  const ctx = p.context as any;
  const tracked = ctx.trackGoWASMEngineDownload(record, stream([new Uint8Array(10)], { "content-encoding": "br" }));
  const reader = tracked.body.getReader();
  p.now.t += 200;
  await reader.read();
  assert.equal(p.attrs.get("data-gosx-engine-load-state"), "loading");
  assert.equal(p.attrs.has("data-gosx-engine-load"), false);
  ctx.finishGoWASMEngineDownload(record, "ready");
  assert.equal(p.attrs.get("data-gosx-engine-load"), "1.000");
});

test("a failed download says failed", () => {
  const p = page();
  const ctx = p.context as any;
  ctx.finishGoWASMEngineDownload({ programRef: "/d.wasm" }, "failed");
  assert.equal(p.attrs.get("data-gosx-engine-load-state"), "failed");
});

test("the engine context asks the browser whether it has a capability", () => {
  const contextSource = source.slice(source.indexOf("function createEngineContext("), source.indexOf("async function mountEngine("));
  const asked: string[] = [];
  const context: Record<string, unknown> = {
    requiredCapabilityList: () => [], engineCapabilityStatus: () => ({}), pendingEngineOwned: () => true,
    browserCapabilitySupported: (name: string) => { asked.push(name); return name === "webgl2"; },
  };
  vm.createContext(context);
  vm.runInContext(contextSource, context);
  const ctx = (context as any).createEngineContext({ id: "g", component: "G" }, {}, {}, { required: ["wasm"] }, {});
  assert.equal(ctx.supports("webgl2"), true);
  assert.equal(ctx.supports("webgpu"), false);
  assert.deepEqual(asked, ["webgl2", "webgpu"]);
});
