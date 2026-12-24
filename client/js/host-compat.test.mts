import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { readBuilt } from "./built-runtime.mts";
import {
  bootstrapFeatureEnginesSource, bootstrapRuntimeSource, bootstrapSource, buildNavigatedDocument,
  createContext, flushAsyncWork, hostCompatibilityBundle, navigationRuntimeMinifiedSource, runScript,
} from "./runtime-test-harness.ts";

const emitted = (name: string) => fs.readFileSync(new URL(name, import.meta.url), "utf8");
const patch = readBuilt("patch.js");
const relay = readBuilt("relay.js");

test("standalone navigation, patch and relay each boot in a fresh realm", () => {
  for (const [source, role, alias, method] of [
    [navigationRuntimeMinifiedSource, "navigation", "__gosx_page_nav"],
    [patch, "patch", "__gosx_apply_patches", "applyJSON"],
    [relay, "relay", "__gosx_relay_send", "send"],
  ]) {
    const env = createContext({ hostCompatibility: false });
    assert.equal(env.context.__gosx.host, undefined);
    runScript(source, env.context, role + ".js");
    const service = env.context.__gosx.host[role];
    assert.ok(service);
    assert.equal(env.context[alias], method ? service[method] : service);
  }
});

test("the emitted provider preserves identities and guards its namespace on re-evaluation", () => {
  const env = createContext({ hostCompatibility: false });
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  const host = env.context.__gosx.host;
  const identity = [host.compatibility, host.compatibility.metadata, host.dom, host.regions, host.surfaces, host.lifecycle, host.attributes];
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  [host.compatibility, host.compatibility.metadata, host.dom, host.regions, host.surfaces, host.lifecycle, host.attributes]
    .forEach((value, index) => assert.equal(value, identity[index]));
  for (const op of ["install", "read", "clear", "forward"]) {
    assert.throws(() => host.compatibility[op]("__gosx_unregistered", 1), /unowned ambient compatibility/);
  }
  assert.equal(host.attributes.isReservedDispatchName("DATA-GOSX-ON-CLICK"), true);
});

test("feature registers before the provider and the selective runtime", async () => {
  const env = createContext({ hostCompatibility: false });
  runScript(bootstrapFeatureEnginesSource, env.context, "bootstrap-feature-engines.js");
  assert.equal(env.context.__gosx.host, undefined);
  assert.equal(typeof env.context.__gosx_bootstrap_features.engines, "function");
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  assert.equal(typeof env.context.__gosx_bootstrap_features.engines, "function");
});

test("soft navigation evaluates the provider before a managed patch", async () => {
  const provider = "http://localhost:3000/host-compat.js";
  const patchURL = "http://localhost:3000/patch-managed.js";
  const roles: Record<string, string> = { [provider]: "host-compat", [patchURL]: "patch" };
  const order: string[] = [];
  const env = createContext({
    hostCompatibility: false,
    fetchRoutes: { "http://localhost:3000/next": { text: "next" } },
    parseHTML() {
      const page = buildNavigatedDocument({ title: "Next" });
      for (const src of [patchURL, provider]) {
        const tag = page.createElement("script");
        tag.setAttribute("src", src);
        tag.setAttribute("data-gosx-script", roles[src]);
        page.head.appendChild(tag);
      }
      return page;
    },
  });
  runScript(navigationRuntimeMinifiedSource, env.context, "navigation-runtime.min.js");
  env.document.scriptLoader = (src, script) => {
    if (!roles[src]) return;
    order.push(roles[src]);
    runScript(src === provider ? hostCompatibilityBundle : emitted("../runtime/host/patch-managed.js"), env.context, roles[src]);
    script.onload!();
  };
  assert.equal(await env.context.__gosx.navigation.navigate("/next"), true);
  assert.deepEqual(order, ["host-compat", "patch"]);
  assert.equal(env.context.__gosx_apply_patches, env.context.__gosx.host.patch.applyJSON);
});

for (const namespace of [undefined, {}]) {
  test("bootstrap waits safely for its host provider: " + String(namespace), async () => {
    const env = createContext({ hostCompatibility: false });
    env.context.__gosx = namespace;
    runScript(bootstrapSource, env.context, "bootstrap.js");
    assert.deepEqual(env.consoleLogs.warn, ["[gosx] bootstrap.js ran before host-compat.js; the runtime did not start. Load host-compat.js first."]);
    assert.equal(env.context.__gosx?.ready, undefined);
    runScript(hostCompatibilityBundle, env.context, "host-compat.js");
    runScript(bootstrapSource, env.context, "bootstrap.js");
    await flushAsyncWork();
    assert.equal(env.consoleLogs.warn.length, 1, "managed startup adds no warning");
    assert.equal(env.context.__gosx.ready, true);
    assert.equal(typeof env.context.__gosx.host.lifecycle.bootstrapPage, "function");
    assert.equal(typeof env.context.__gosx.runtime.loader.load, "function");
  });
}
