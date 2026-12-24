import test from "node:test";
import { hostFragmentScope } from "./host-test-source.ts";
import { transpileRuntimeSource } from "./runtime-source.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FakeElement, RuntimeTestEnv, RuntimeTestOptions } from "./runtime-test-harness.ts";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const harness = require("./runtime-test-harness.ts");

const repoRoot = path.resolve(__dirname, "../..");

let cachedFreshBootstrap: string | null = null;
function freshBootstrapSource() {
  if (cachedFreshBootstrap) return cachedFreshBootstrap;
  const raw = harness
    .bootstrapChunkSources("bootstrap.js")
    .map((rel) => fs.readFileSync(path.join(__dirname, rel), "utf8"))
    .join("\n");
  cachedFreshBootstrap = transpileRuntimeSource("bootstrap.fresh.ts", raw);
  return cachedFreshBootstrap;
}

let cachedDirectSources: { name: string; code: string }[] | null = null;
function directRuntimeSources() {
  if (cachedDirectSources) return cachedDirectSources;
  const files = [
    "../runtime/host/compatibility.ts",
    "../runtime/generated/runtime-abi.ts",
    "../runtime/wasm/abi.ts",
    "../runtime/wasm/loader.ts",
    "../runtime/host/events.ts",
    "../runtime/host/disposal.ts",
    "../runtime/host/patch.ts",
    "../runtime/host/hydration.ts",
  ];
  cachedDirectSources = files.map((rel) => ({
    name: path.basename(rel),
    code: rel.endsWith("/compatibility.ts") ? hostFragmentScope : transpileRuntimeSource(rel),
  }));
  return cachedDirectSources;
}

interface CounterFixture {
  wasmBytes: Uint8Array<ArrayBuffer>; brotliBytes: Uint8Array<ArrayBuffer>;
  meta: { component: string; rawBytes: number; brBytes: number };
}
let cachedFixture: CounterFixture | null = null;
function compileCounterAOTFixture() {
  if (cachedFixture) return cachedFixture;
  const tmpDir = fs.mkdtempSync(path.join(repoRoot, "aot-js-test-"));
  const helperGo = path.join(tmpDir, "emit_counter_test.go");
  const outWasm = path.join(tmpDir, "counter.wasm");
  const outBr = path.join(tmpDir, "counter.wasm.br");
  const outMeta = path.join(tmpDir, "counter.meta.json");

  const goSource = `package main

import (
	"encoding/json"
	"os"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/aot"
)

func TestEmitCounterWASM(t *testing.T) {
	const src = \`package app

import "m31labs.dev/gosx/signal"

type CounterProps struct {
	Initial int
}

//gosx:island
component Counter(props: CounterProps) {
	count := signal.New(props.Initial)
	inc := func() { count.Set(count.Get() + 1) }

	return <div><span data-testid="val">{count.Get()}</span><button type="button" onClick={inc}>+</button></div>
}
\`
	ast, err := gosx.Compile([]byte(src))
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}
	ast.Dir = t.TempDir()
	ast.PackagePath = "example.test/app"
	idx := -1
	for i, c := range ast.Components {
		if c.IsIsland {
			idx = i
			break
		}
	}
	if idx < 0 {
		t.Fatal("missing island component")
	}
	unit, err := ir.LowerIslandAOT(ast, idx)
	if err != nil {
		t.Fatalf("LowerIslandAOT: %v", err)
	}
	art, err := aot.Link([]aot.Unit{unit})
	if err != nil {
		t.Fatalf("aot.Link: %v", err)
	}
	if err := os.WriteFile(os.Getenv("AOT_OUT_WASM"), art.Bytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv("AOT_OUT_BR"), art.Brotli, 0o644); err != nil {
		t.Fatal(err)
	}
	metaJSON, err := json.Marshal(map[string]any{
		"component": art.Programs[0].Identity.Component,
		"rawBytes":  len(art.Bytes),
		"brBytes":   len(art.Brotli),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv("AOT_OUT_META"), metaJSON, 0o644); err != nil {
		t.Fatal(err)
	}
}
`;

  try {
    fs.writeFileSync(helperGo, goSource, "utf8");
    const relPkg = "./" + path.relative(repoRoot, tmpDir);
    execFileSync("go", ["test", "-count=1", "-run", "^TestEmitCounterWASM$", relPkg], {
      cwd: repoRoot,
      env: Object.assign({}, process.env, {
        GOWORK: "off",
        AOT_OUT_WASM: outWasm,
        AOT_OUT_BR: outBr,
        AOT_OUT_META: outMeta,
      }),
      stdio: "pipe",
    });
    const wasmBytes = fs.readFileSync(outWasm);
    const brotliBytes = fs.readFileSync(outBr);
    const meta = JSON.parse(fs.readFileSync(outMeta, "utf8"));
    cachedFixture = { wasmBytes, brotliBytes, meta };
    return cachedFixture;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

interface CounterMarkup { id?: string; initialText?: string; hydrate?: string; program?: string; props?: { Initial: number } }

function buildCounterElements(options: CounterMarkup) {
  const opts = options || {};
  const host = new harness.FakeElement("div", null);
  host.id = opts.id || "counter-1";
  host.setAttribute("id", host.id);
  host.setAttribute("data-gosx-island", "Counter");
  if (opts.hydrate !== undefined) {
    host.setAttribute("data-gosx-hydrate", opts.hydrate);
  }
  if (opts.program !== undefined) {
    host.setAttribute("data-gosx-program", opts.program);
  }
  if (opts.props !== undefined) {
    host.setAttribute("data-gosx-props", JSON.stringify(opts.props));
  }

  const rootDiv = new harness.FakeElement("div", null);
  const span = new harness.FakeElement("span", null);
  span.setAttribute("data-testid", "val");
  const initialText = String(opts.initialText !== undefined ? opts.initialText : (opts.props && opts.props.Initial != null ? opts.props.Initial : 0));
  span.appendChild(new harness.FakeTextNode(initialText, null));

  const button = new harness.FakeElement("button", null);
  button.setAttribute("type", "button");
  button.setAttribute("data-gosx-on-click", "inc");
  button.appendChild(new harness.FakeTextNode("+", null));

  rootDiv.appendChild(span);
  rootDiv.appendChild(button);
  host.appendChild(rootDiv);

  return { host, rootDiv, span, button };
}

type WasmRoutes = Record<string, Uint8Array<ArrayBuffer>>;

function installStreamingEnv(env: RuntimeTestEnv, wasmRoutes: WasmRoutes) {
  const fetchedUrls: string[] = [];
  const streamingUrls: string[] = [];
  const responseURLs = new WeakMap<Response, string>();
  env.context.WebAssembly = {
    instantiate: WebAssembly.instantiate.bind(WebAssembly),
    compile: WebAssembly.compile.bind(WebAssembly),
    instantiateStreaming: WebAssembly.instantiateStreaming.bind(WebAssembly),
    async compileStreaming(responsePromise: Response | PromiseLike<Response>) {
      const response = await responsePromise;
      const url = responseURLs.get(response);
      if (url !== undefined) streamingUrls.push(url);
      return WebAssembly.compileStreaming(response);
    },
  };
  env.context.TextEncoder = TextEncoder;
  env.context.TextDecoder = TextDecoder;
  env.context.Response = Response;
  env.context.Go = undefined;
  delete env.context.__gosx_action;
  delete env.context.__gosx_hydrate;

  function makeWasmResponse(bytes: Uint8Array<ArrayBuffer>, url: string) {
    const resp = new Response(bytes, {
      status: 200,
      headers: { "content-type": "application/wasm" },
    });
    responseURLs.set(resp, url);
    const origClone = resp.clone.bind(resp);
    resp.clone = function() {
      const cloned = origClone();
      responseURLs.set(cloned, url);
      return cloned;
    };
    return resp;
  }

  env.context.fetch = function(url: string | URL) {
    const target = String(url);
    fetchedUrls.push(target);
    if (Object.prototype.hasOwnProperty.call(wasmRoutes, target)) {
      return Promise.resolve(makeWasmResponse(wasmRoutes[target], target));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };

  return { fetchedUrls, streamingUrls };
}

function setupDirectContext(wasmRoutes: WasmRoutes, options?: Pick<RuntimeTestOptions, "elements" | "manifest">) {
  const opts = options || {};
  const env = harness.createContext({
    elements: opts.elements || [],
    manifest: opts.manifest,
  });
  const { fetchedUrls, streamingUrls } = installStreamingEnv(env, wasmRoutes);
  // Provide the enclosing runtime globals expected by direct host/wasm runtime files.
  harness.runScript(
    `var gosxRuntime = {}; var gosxHost = {};
     function logStructured(level, scope, message) {}
     function runtimeCapabilityStatus() { return { ready: true }; }
     function applyRuntimeCapabilityState() {}
     function inferProgramFormat(ref) { return String(ref || "").endsWith(".wasm") ? "aot" : "vm"; }
     function fetchProgram(ref, format) { return Promise.resolve({ data: null, format: format || "aot" }); }
     function activateInputProviders() { return null; }
     function releaseInputProviders() {}
     function capabilityList() { return []; }`,
    env.context,
    "aot-unit-prelude.js",
  );
  for (const mod of directRuntimeSources()) {
    harness.runScript(mod.code, env.context, mod.name);
  }
  return { env, fetchedUrls, streamingUrls };
}

// WebAssembly compiles on a thread of its own, so a busy machine can need more
// turns than flushAsyncWork gives it.
async function hydrated(host: FakeElement) {
  const end = Date.now() + 10_000;
  while (host.getAttribute("data-gosx-hydrate-state") !== "hydrated" && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await harness.flushAsyncWork();
}

test("compiled Counter AOT module is < 5 KiB brotli and streams via bootstrap without core.wasm or wasm_exec.js", async () => {
  const { wasmBytes, brotliBytes, meta } = compileCounterAOTFixture();
  assert.ok(wasmBytes.length > 0, "expected non-empty AOT WASM bytes");
  assert.ok(
    brotliBytes.length < 5 * 1024,
    `expected Counter AOT .wasm.br < 5 KiB (5120 bytes), got ${brotliBytes.length} bytes`,
  );
  assert.ok(meta.component.endsWith("Counter"), `expected component ending with Counter, got ${meta.component}`);

  const wasmURL = "/gosx/islands/Counter.test.wasm";
  const { host, span, button } = buildCounterElements({
    id: "counter-main",
    initialText: "5",
  });

  const manifest = {
    version: 1,
    islands: [
      {
        id: "counter-main",
        component: "Counter",
        programRef: wasmURL,
        programFormat: "aot",
        props: { Initial: 5 },
        events: [{ eventType: "click" }],
      },
    ],
  };

  const env = harness.createContext({
    elements: [host],
    manifest,
  });
  const { fetchedUrls, streamingUrls } = installStreamingEnv(env, { [wasmURL]: wasmBytes });

  harness.runScript(freshBootstrapSource(), env.context, "bootstrap.js");
  await hydrated(host);

  assert.deepEqual(fetchedUrls, [wasmURL]);
  assert.deepEqual(streamingUrls, [wasmURL]);
  assert.equal(
    fetchedUrls.some((u) => u.includes("core.wasm") || u.includes("wasm_exec.js")),
    false,
    `unexpected VM runtime fetches: ${fetchedUrls.join(", ")}`,
  );
  assert.equal(env.context.__gosx_action, undefined);
  assert.equal(host.getAttribute("data-gosx-hydrate-state"), "hydrated");
  assert.equal(span.textContent, "5");

  await host.dispatchEvent({ type: "click", target: button });
  await harness.flushAsyncWork();
  assert.equal(span.textContent, "6");

  await host.dispatchEvent({ type: "click", target: button });
  await harness.flushAsyncWork();
  assert.equal(span.textContent, "7");
});

test("isAOTOnlyManifest and loader.load skip Go/core.wasm only when every manifest island uses AOT", async () => {
  const { wasmBytes } = compileCounterAOTFixture();
  const wasmURL = "/gosx/islands/Counter.check.wasm";
  const { env, fetchedUrls } = setupDirectContext({ [wasmURL]: wasmBytes });

  const runtimeRef = { path: "/gosx/core.wasm", hash: "0000000000000000", format: "wasm", bridge: "go" };
  const aotOnlyManifest = {
    runtime: runtimeRef,
    islands: [{ id: "c1", component: "Counter", programRef: wasmURL, programFormat: "aot" }],
  };
  const mixedManifest = {
    runtime: runtimeRef,
    islands: [
      { id: "c1", component: "Counter", programRef: wasmURL, programFormat: "aot" },
      { id: "vm1", component: "Live", programRef: "/gosx/islands/Live.gxi" },
    ],
  };

  assert.equal(env.context.gosxRuntime.loader.isAOTOnlyManifest(aotOnlyManifest), true);
  assert.equal(env.context.gosxRuntime.loader.isAOTOnlyManifest(mixedManifest), false);
  assert.equal(env.context.gosxRuntime.loader.isAOTOnlyManifest({ islands: [] }), false);

  await env.context.gosxRuntime.loader.load(runtimeRef, aotOnlyManifest);
  assert.deepEqual(fetchedUrls, []);
});

test("resumable data-gosx-hydrate=\"interaction\" defers AOT streaming until first interaction", async () => {
  const { wasmBytes } = compileCounterAOTFixture();
  const wasmURL = "/gosx/islands/Counter.resumable.wasm";
  const { host, span, button } = buildCounterElements({
    id: "counter-lazy",
    hydrate: "interaction",
    program: wasmURL,
    props: { Initial: 10 },
    initialText: "10",
  });

  const { env, fetchedUrls, streamingUrls } = setupDirectContext(
    { [wasmURL]: wasmBytes },
    { elements: [host] },
  );

  await env.context.gosxHost.hydration.hydrateAll({ islands: [] });
  await harness.flushAsyncWork();

  assert.deepEqual(fetchedUrls, []);
  assert.deepEqual(streamingUrls, []);
  assert.equal(host.getAttribute("data-gosx-hydrate-state"), "resumable");
  assert.equal(span.textContent, "10");

  await host.dispatchEvent({ type: "click", target: button });
  await hydrated(host);

  assert.deepEqual(fetchedUrls, [wasmURL]);
  assert.deepEqual(streamingUrls, [wasmURL]);
  assert.equal(host.getAttribute("data-gosx-hydrate-state"), "hydrated");
  assert.equal(span.textContent, "11");

  await host.dispatchEvent({ type: "click", target: button });
  await harness.flushAsyncWork();
  assert.deepEqual(fetchedUrls, [wasmURL]);
  assert.equal(span.textContent, "12");
});

test("resumable data-gosx-hydrate=\"<url>\" hydrates eagerly without manifest entry or core.wasm", async () => {
  const { wasmBytes } = compileCounterAOTFixture();
  const wasmURL = "/gosx/islands/Counter.eager.wasm";
  const { host, span, button } = buildCounterElements({
    id: "counter-eager",
    hydrate: wasmURL,
    props: { Initial: 20 },
    initialText: "20",
  });

  const env = harness.createContext({
    elements: [host],
    manifest: { islands: [] },
  });
  const { fetchedUrls, streamingUrls } = installStreamingEnv(env, { [wasmURL]: wasmBytes });

  harness.runScript(freshBootstrapSource(), env.context, "bootstrap.js");
  await hydrated(host);

  assert.deepEqual(fetchedUrls, [wasmURL]);
  assert.deepEqual(streamingUrls, [wasmURL]);
  assert.equal(host.getAttribute("data-gosx-hydrate-state"), "hydrated");
  assert.equal(span.textContent, "20");

  await host.dispatchEvent({ type: "click", target: button });
  await harness.flushAsyncWork();
  assert.equal(span.textContent, "21");
});
