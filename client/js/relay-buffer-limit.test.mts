import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const relaySource = fs.readFileSync(new URL("../runtime/host/relay.ts", import.meta.url), "utf8");
const relayScript = ts.transpileModule(relaySource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

test("pre-WASM relay buffer caps messages and drains retained entries in order", () => {
  let messageHandler: ((event: any) => void) | undefined;
  const source = {};
  const sandbox: any = {
    console: { warn() {}, error() {} },
    location: { search: "", origin: "https://store.example" },
    sessionStorage: { getItem() { return null; }, setItem() {} },
    addEventListener(type: string, handler: (event: any) => void) {
      if (type === "message") messageHandler = handler;
    },
    parent: null,
    frames: [],
    __gosx: { host: { compatibility: { install() {} } } },
  };
  sandbox.window = sandbox;
  sandbox.parent = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInContext(relayScript, vm.createContext(sandbox), { filename: "relay.ts" });

  sandbox.__gosx.host.relay.configure([{ prefix: "$preview.", allowedOrigin: "https://editor.example" }]);
  sandbox.__gosx.host.relay.registerPeer(source, "https://editor.example");
  assert.ok(messageHandler);
  for (let i = 0; i < 300; i++) {
    messageHandler!({
      data: { type: "gosx:shared-signal", name: "$preview." + i, valueJSON: i === 0 ? "x".repeat(100_000) : String(i) },
      origin: "https://editor.example",
      source,
    });
  }
  const state = sandbox.__gosx.relay;
  assert.equal(state.inboundBuffer.length, 256);

  const received: Array<[string, string, string]> = [];
  sandbox.__gosx_relay_dispatch_inbound = (name: string, value: string, origin: string) => received.push([name, value, origin]);
  sandbox.__gosx.host.relay.flushInbound();
  assert.equal(received.length, 256);
  assert.deepEqual(received.map(([name]) => name), Array.from({ length: 256 }, (_, i) => "$preview." + (i + 1)));
  assert.equal(received[0][1], "1");
  assert.ok(received.every(([, , origin]) => origin === "https://editor.example"));
  assert.equal(state.inboundBuffer.length, 0);
  assert.equal(state.inboundLength, 0);

  // Keep each individual message within its limit and fill the aggregate budget.
  delete sandbox.__gosx_relay_dispatch_inbound;
  const origin = "https://editor.example", name = "$preview.large";
  const valueJSON = "1".repeat(65536 - origin.length - name.length);
  const send = () => messageHandler!({ data: { type: "gosx:shared-signal", name, valueJSON }, origin, source });
  for (let i = 0; i < 80; i++) send();
  assert.equal(state.inboundBuffer.length, 64);
  assert.equal(state.inboundLength, 4 * 1024 * 1024);
  sandbox.__gosx_relay_dispatch_inbound = () => {};
  sandbox.__gosx.host.relay.flushInbound();
  delete sandbox.__gosx_relay_dispatch_inbound;
  send();
  assert.equal(state.inboundBuffer.length, 1);
  assert.equal(state.inboundLength, 65536);
});
