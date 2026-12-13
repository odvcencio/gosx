package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/runtimetest"
)

func TestEdgeWorkerSessionCacheBoundaries(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the generated worker")
	}
	dir := t.TempDir()
	worker := edgeWorkerSource(exportManifest{Routes: []exportRoute{
		{Path: "/", File: "index.html"},
		{Path: "/news", File: "news/index.html", RevalidateSeconds: 60},
	}}, "")
	if err := os.WriteFile(filepath.Join(dir, "worker.mjs"), []byte(worker), 0644); err != nil {
		t.Fatal(err)
	}
	script := `import assert from "node:assert/strict";
import worker from "./worker.mjs";

// Node requires duplex for streamed request bodies; the worker runtime does not.
const NativeRequest = globalThis.Request;
globalThis.Request = class extends NativeRequest {
  constructor(input, init) {
    if (init?.body instanceof ReadableStream) init = { ...init, duplex: "half" };
    super(input, init);
  }
};

let staticCalls = 0;
let originCalls = 0;
let assetHeaders = { "Content-Type": "text/html", "Vary": "Accept-Encoding" };
const env = {
  GOSX_ORIGIN: "http://origin.example",
  ASSETS: { fetch: async request => {
    staticCalls++;
    return new Response("anonymous", { headers: assetHeaders });
  } },
};
globalThis.fetch = async request => {
  originCalls++;
  return new Response("origin", { headers: { "Cache-Control": "private, no-store" } });
};

let response = await worker.fetch(new Request("https://app.example/"), env);
assert.equal(await response.text(), "anonymous");
assert.equal(staticCalls, 1);
assert.equal(originCalls, 0);
assert.equal(response.headers.get("Cache-Control"), "public, max-age=0, must-revalidate");
assert.ok(response.headers.get("Vary").includes("Cookie"));
assert.ok(response.headers.get("Vary").includes("Authorization"));
assert.ok(response.headers.get("Vary").includes("Accept-Encoding"));

response = await worker.fetch(new Request("https://app.example/news"), env);
assert.equal(response.headers.get("Cache-Control"), "public, max-age=0, stale-while-revalidate=60");

for (const headers of [{ Cookie: "gosx_session=example" }, { Authorization: "Bearer example" }]) {
  const previousStatic = staticCalls;
  response = await worker.fetch(new Request("https://app.example/", { headers }), env);
  assert.equal(await response.text(), "origin");
  assert.equal(staticCalls, previousStatic);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
}

let previousStatic = staticCalls;
response = await worker.fetch(new Request("https://app.example/__actions/subscribe", { method: "POST", body: "email=reader" }), env);
assert.equal(await response.text(), "origin");
assert.equal(staticCalls, previousStatic);

response = await worker.fetch(new Request("https://app.example/index.html", { headers: { Cookie: "gosx_session=example" } }), env);
assert.equal(await response.text(), "origin");
assert.equal(staticCalls, previousStatic);

response = await worker.fetch(new Request("https://app.example/styles.css", { headers: { Cookie: "gosx_session=example" } }), env);
assert.equal(await response.text(), "anonymous");
assert.equal(staticCalls, previousStatic + 1);

for (const headers of [{ "Set-Cookie": "session=example" }, { "Cache-Control": "private, max-age=60" }]) {
  assetHeaders = headers;
  response = await worker.fetch(new Request("https://app.example/"), env);
  assert.equal(await response.text(), "origin");
}
`
	path := filepath.Join(dir, "check.mjs")
	if err := os.WriteFile(path, []byte(script), 0644); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command(node, path).CombinedOutput(); err != nil {
		t.Fatalf("generated edge worker: %v\n%s", err, output)
	}
}

func TestEdgeWorkerNavigationStaleHashRevalidates(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the generated worker")
	}
	for _, tc := range []struct{ name, mount, ref, file string }{
		{"legacy", "", runtimehost.NavigationRuntimePath, "navigation-runtime.min.js"},
		{"mounted managed", "/app", runtimehost.ManagedNavigationAsset.Path, "navigation-managed.js"},
		{"mounted countdown companion", "/app", runtimehost.NavigationCompanionAssets()[1].Path, "navigation-countdown.js"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			body := string(runtimetest.ReadFile(t, tc.file))
			writeTempFile(t, dir, "static"+tc.mount+tc.ref, body)
			writeTempFile(t, dir, "worker.mjs", edgeWorkerSource(exportManifest{BasePath: tc.mount}, dir))
			script := `import assert from "node:assert/strict";
import worker from "./worker.mjs";
const current = ` + strconv.Quote(tc.mount+tc.ref) + `;
const navigationBody = ` + strconv.Quote(body) + `;
const stale = current.replace(/[0-9a-f]{64}\.js$/, "0".repeat(64) + ".js");
const invalid = current.replace(/[0-9a-f]{64}\.js$/, "wrong.js");
let calls = [];
const env = { ASSETS: { fetch: async request => {
  const path = new URL(request.url).pathname;
  calls.push(path);
  if (path !== current) return new Response("missing", { status: 404 });
  const headers = { "Content-Type": "application/javascript", "Cache-Control": "public, max-age=31536000, immutable", "ETag": '"current"' };
  if (request.headers.get("If-None-Match") === '"current"') return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : navigationBody, { headers });
} } };
for (const options of [{}, { method: "HEAD" }, { headers: { "If-None-Match": '"current"' } }]) {
  calls = [];
  const response = await worker.fetch(new Request("https://app.example" + stale, options), env);
  assert.equal(response.status, options.headers ? 304 : 200);
  assert.equal(response.headers.get("Cache-Control"), "no-cache");
  assert.equal(response.headers.get("ETag"), '"current"');
  assert.equal(await response.text(), options.method === "HEAD" || options.headers ? "" : navigationBody);
  assert.deepEqual(calls, [stale, current]);
}
calls = [];
let response = await worker.fetch(new Request("https://app.example" + current), env);
assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
assert.deepEqual(calls, [current]);
calls = [];
response = await worker.fetch(new Request("https://app.example" + invalid), env);
assert.equal(response.status, 404);
assert.deepEqual(calls, [invalid]);
`
			writeTempFile(t, dir, "check.mjs", script)
			if output, err := exec.Command(node, filepath.Join(dir, "check.mjs")).CombinedOutput(); err != nil {
				t.Fatalf("generated edge worker navigation fallback: %v\n%s", err, output)
			}
		})
	}
}

func TestEdgeBuildEdgeSSRBundleProvidersAndExecution(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute generated edge adapters")
	}

	manifest := exportManifest{
		BasePath: "/app",
		Pages:    []string{"/", "/arena"},
		Routes: []exportRoute{
			{Path: "/arena", File: "arena/index.html", RevalidateSeconds: 120, Tags: []string{"arena", "live"}},
			{Path: "/", File: "index.html"},
		},
		AssetRefs: []string{"/gosx/assets/runtime/bootstrap.abc.js"},
	}

	for _, tc := range []struct {
		provider     string
		wantEntry    string
		wantConfig   string
		configNeedle string
	}{
		{EdgeProviderCloudflare, "edge/worker.js", "platform/wrangler.toml", "compatibility_date"},
		{EdgeProviderFastly, "edge/fastly-compute.js", "platform/fastly.toml", "manifest_version = 3"},
		{EdgeProviderDeno, "edge/deno-deploy.js", "platform/deno.json", "deno run"},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			distDir := t.TempDir()
			res, err := BuildEdgeSSRBundle(EdgeSSRBundleOptions{
				Provider:      tc.provider,
				DistDir:       distDir,
				Manifest:      manifest,
				BuiltServer:   true,
				PrewarmRoutes: []string{"/docs"},
				IslandChunks:  []string{"/gosx/assets/runtime/aot-counter.wasm"},
			})
			if err != nil {
				t.Fatalf("BuildEdgeSSRBundle(%s): %v", tc.provider, err)
			}
			if res.Provider != tc.provider || res.EntryFile != tc.wantEntry || res.ConfigFile != tc.wantConfig {
				t.Fatalf("unexpected bundle metadata: %+v", res)
			}
			if res.PrewarmManifest.ManifestHash == "" {
				t.Fatal("expected deterministic manifestHash")
			}
			if len(res.PrewarmManifest.Routes) != 3 {
				t.Fatalf("prewarm routes = %d, want 3", len(res.PrewarmManifest.Routes))
			}
			if !strings.Contains(res.AdapterConfig, tc.configNeedle) {
				t.Fatalf("adapter config missing %q:\n%s", tc.configNeedle, res.AdapterConfig)
			}

			// Verify determinism across repeated calls.
			res2, err := BuildEdgeSSRBundle(EdgeSSRBundleOptions{
				Provider:      tc.provider,
				Manifest:      manifest,
				BuiltServer:   true,
				PrewarmRoutes: []string{"/docs"},
				IslandChunks:  []string{"/gosx/assets/runtime/aot-counter.wasm"},
			})
			if err != nil {
				t.Fatalf("repeat BuildEdgeSSRBundle(%s): %v", tc.provider, err)
			}
			if res.PrewarmManifest.ManifestHash != res2.PrewarmManifest.ManifestHash {
				t.Fatalf("non-deterministic manifestHash: %s vs %s", res.PrewarmManifest.ManifestHash, res2.PrewarmManifest.ManifestHash)
			}

			// Execute the generated adapter module under Node with runtime shims.
			checkScript := `import assert from "node:assert/strict";
const NativeRequest = globalThis.Request;
globalThis.Request = class extends NativeRequest {
  constructor(input, init) {
    if (init?.body instanceof ReadableStream) init = { ...init, duplex: "half" };
    super(input, init);
  }
};
let denoServed = false;
globalThis.Deno = {
  env: { get(k) { return k === "GOSX_ORIGIN" ? "http://origin.example" : ""; } },
  serve(fn) { denoServed = typeof fn === "function"; },
};
let fetchListener = null;
globalThis.addEventListener = (type, fn) => { if (type === "fetch") fetchListener = fn; };
globalThis.fastly = { env: { GOSX_ORIGIN: "http://origin.example" } };

const mod = await import("./` + tc.wantEntry + `");
assert.equal(mod.GOSX_EDGE_PREWARM_MANIFEST.provider, "` + tc.provider + `");
assert.equal(mod.GOSX_EDGE_PREWARM_MANIFEST.routes.length, 3);

const env = {
  GOSX_ORIGIN: "http://origin.example",
  ASSETS: {
    fetch: async (req) => new Response("prewarmed:" + new URL(req.url).pathname, {
      headers: { "Content-Type": "text/html", "Vary": "Accept-Encoding" },
    }),
  },
};
globalThis.fetch = async (req) => new Response("origin:" + new URL(req.url).pathname, {
  headers: { "Cache-Control": "private, no-store" },
});

const r1 = await mod.default.fetch(new Request("https://edge.test/arena"), env);
assert.equal(r1.status, 200);
assert.equal(await r1.text(), "prewarmed:/arena/index.html");
assert.equal(r1.headers.get("Cache-Control"), "public, max-age=0, stale-while-revalidate=120");

const r2 = await mod.default.fetch(new Request("https://edge.test/arena", { headers: { Cookie: "s=1" } }), env);
assert.equal(await r2.text(), "origin:/arena");

if ("` + tc.provider + `" === "fastly") {
  assert.equal(typeof fetchListener, "function");
}
if ("` + tc.provider + `" === "deno") {
  assert.equal(denoServed, true);
}
`
			checkPath := filepath.Join(distDir, "check-adapter.mjs")
			if err := os.WriteFile(checkPath, []byte(checkScript), 0644); err != nil {
				t.Fatal(err)
			}
			if output, err := exec.Command(node, checkPath).CombinedOutput(); err != nil {
				t.Fatalf("node adapter check (%s): %v\n%s", tc.provider, err, output)
			}
		})
	}
}

func TestEdgeBuildEdgeSSRBundleValidation(t *testing.T) {
	if _, err := BuildEdgeSSRBundle(EdgeSSRBundleOptions{Provider: "unknown-cdn"}); err == nil {
		t.Fatal("expected error for unsupported edge provider")
	}
	if _, err := BuildEdgeSSRBundle(EdgeSSRBundleOptions{
		Provider: EdgeProviderCloudflare,
		Manifest: exportManifest{Routes: []exportRoute{{Path: "/", File: "../secret.html"}}},
	}); err == nil {
		t.Fatal("expected error for traversal route file")
	}
}

func TestEdgeWorkerProxyKeepsConfiguredOriginForNetworkPathRequest(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required to execute the generated worker")
	}
	dir := t.TempDir()
	worker := edgeWorkerSource(exportManifest{}, "")
	if err := os.WriteFile(filepath.Join(dir, "worker.mjs"), []byte(worker), 0644); err != nil {
		t.Fatal(err)
	}
	script := `import assert from "node:assert/strict";
import worker from "./worker.mjs";
const NativeRequest = globalThis.Request;
globalThis.Request = class extends NativeRequest {
  constructor(input, init) {
    if (init?.body instanceof ReadableStream) init = { ...init, duplex: "half" };
    super(input, init);
  }
};
let upstreamURL = "";
globalThis.fetch = async request => {
  upstreamURL = request.url;
  return new Response("origin", { headers: { "Cache-Control": "private, no-store" } });
};
const env = { GOSX_ORIGIN: "http://origin.example", ASSETS: { fetch: async () => new Response("static") } };
const response = await worker.fetch(new Request("https://app.example//evil.example/phish?x=1", {
  method: "POST",
  headers: { Authorization: "Bearer secret" },
  body: "payload",
}), env);
assert.equal(await response.text(), "origin");
const upstream = new URL(upstreamURL);
assert.equal(upstream.host, "origin.example");
assert.equal(upstream.pathname, "//evil.example/phish");
assert.equal(upstream.search, "?x=1");
`
	path := filepath.Join(dir, "check.mjs")
	if err := os.WriteFile(path, []byte(script), 0644); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command(node, path).CombinedOutput(); err != nil {
		t.Fatalf("generated edge worker: %v\n%s", err, output)
	}
}
