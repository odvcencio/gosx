import assert from "node:assert/strict";
import test from "node:test";
import { installWasmMeter } from "./wasm.mts";

const memoryExportModule = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x05, 0x03, 0x01, 0x00, 0x01,
  0x07, 0x05, 0x01, 0x01, 0x6d, 0x02, 0x00,
]);
const importedMemoryModule = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x02, 0x08, 0x01, 0x01, 0x6d, 0x01, 0x78, 0x02, 0x00, 0x01,
  0x07, 0x05, 0x01, 0x01, 0x6d, 0x02, 0x00,
]);

test("meters distinct WebAssembly memories across creation and instantiation", async () => {
  const meter = installWasmMeter();
  const imported = new WebAssembly.Memory({ initial: 1 });
  assert.deepEqual(meter.snapshot(), { liveBytes: 65_536, peakBytes: 65_536 });

  const importedModule = new WebAssembly.Module(importedMemoryModule);
  const viaInstance = new WebAssembly.Instance(importedModule, { m: { x: imported } });
  assert.equal(viaInstance.exports.m, imported);
  assert.deepEqual(meter.snapshot(), { liveBytes: 65_536, peakBytes: 65_536 });

  imported.grow(1);
  assert.deepEqual(meter.snapshot(), { liveBytes: 131_072, peakBytes: 131_072 });

  const definedModule = new WebAssembly.Module(memoryExportModule);
  const viaModule = await WebAssembly.instantiate(definedModule);
  const viaBuffer = await WebAssembly.instantiate(memoryExportModule);
  const viaStreaming = await WebAssembly.instantiateStreaming(
    new Response(memoryExportModule, { headers: { "content-type": "application/wasm" } }),
  );
  assert.ok(viaModule.exports.m instanceof WebAssembly.Memory);
  assert.ok(viaBuffer.instance.exports.m instanceof WebAssembly.Memory);
  assert.ok(viaStreaming.instance.exports.m instanceof WebAssembly.Memory);
  assert.deepEqual(meter.snapshot(), { liveBytes: 327_680, peakBytes: 327_680 });
});
