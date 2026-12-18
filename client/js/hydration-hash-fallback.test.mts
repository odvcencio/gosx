import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, webcrypto } from "node:crypto";
import vm from "node:vm";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");

const source = await readFile(new URL("../runtime/host/hydration.ts", import.meta.url), "utf8");
const start = source.indexOf("  async function instantiateAOTModule(");
const end = source.indexOf("\n  function eventSlotsFromMetadata", start);
assert.ok(start >= 0 && end > start, "instantiateAOTModule source must exist");
const functionSource = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

async function invoke({ bytes, expectedHash }: { bytes: Uint8Array; expectedHash?: string }) {
  const calls: unknown[][] = [];
  const response = {
    ok: true,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    clone() { return this; },
  };
  const context: any = {
    gosxRuntime: {},
    fetch: async () => response,
    window: { crypto: webcrypto },
    WebAssembly: {
      instantiate: async (payload: ArrayBuffer) => { calls.push(["instantiate", payload]); return { instance: "ok" }; },
      instantiateStreaming: async () => { calls.push(["stream"]); return { instance: "ok" }; },
    },
  };
  vm.runInNewContext(`${functionSource}\nthis.run = instantiateAOTModule;`, context);
  const result = await context.run("asset.wasm", {}, expectedHash);
  return { result, calls, bytes };
}

test("hashed fallback verifies matching bytes before instantiation", async () => {
  const bytes = new TextEncoder().encode("wasm bytes");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const { result, calls } = await invoke({ bytes, expectedHash: hash });
  assert.equal(result.instance, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "instantiate");
});

test("hashed fallback rejects mismatched bytes before instantiation", async () => {
  const bytes = new TextEncoder().encode("wasm bytes");
  await assert.rejects(invoke({ bytes, expectedHash: "0000" }), /runtime asset hash mismatch/);
});

test("unhashed fallback retains streaming instantiation", async () => {
  const bytes = new TextEncoder().encode("wasm bytes");
  const { calls } = await invoke({ bytes });
  assert.deepEqual(calls.map(([kind]) => kind), ["stream"]);
});
