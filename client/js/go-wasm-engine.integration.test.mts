import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..");

type EngineFactory = (context: object) => Promise<{ dispose?: () => void }>;
declare const globalThis: {
  Go?: object;
  __gosx_register_go_wasm_engine_factory?: (token: string, component: string, factory: EngineFactory) => boolean;
  __gosx_standard_go_wasm_ctor?: new () => {
    env: Record<string, string>;
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
  };
};

test("engine/wasm registers and disposes through the version-matched standard-Go runtime", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-go-wasm-engine-"));
  const wasmPath = path.join(tempDir, "fixture.wasm");
  try {
    // The former 30-tail.js is now the 30a..30k file set. Read every part so
    // this contract check survives a later move between the tail files.
    const tailDir = path.join(repoRoot, "client", "js", "bootstrap-src");
    const loaderSource = fs
      .readdirSync(tailDir)
      .filter((name) => /^30[a-z]-tail-.*\.(js|ts)$/.test(name))
      .sort()
      .map((name) => fs.readFileSync(path.join(tailDir, name), "utf8"))
      .join("\n");
    const envContract = loaderSource.match(
      /goWASMEngineRegistrationTokenEnv\s*=\s*"([^"]+)"/,
    );
    assert.ok(envContract, "Go-WASM loader registration-token environment contract is missing");
    assert.match(
      loaderSource,
      /__gosx_register_go_wasm_engine_factory\s*=\s*function\(token, name, factory\)/,
      "Go-WASM loader registrar must accept token, component name, and factory",
    );

    execFileSync("go", ["build", "-o", wasmPath, "./engine/wasm/testdata/fixture"], {
      cwd: repoRoot,
      env: { ...process.env, GOOS: "js", GOARCH: "wasm", CGO_ENABLED: "0" },
      stdio: "pipe",
    });
    const goroot = execFileSync("go", ["env", "GOROOT"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    const wasmExecPath = [
      path.join(goroot, "lib", "wasm", "wasm_exec.js"),
      path.join(goroot, "misc", "wasm", "wasm_exec.js"),
    ].find((candidate) => fs.existsSync(candidate));
    assert.ok(wasmExecPath, `wasm_exec.js not found under ${goroot}`);
    const standardGoWrapper = [
      `(function(global){var had=Object.prototype.hasOwnProperty.call(global,"Go");var previous=global.Go;var captured;try{`,
      fs.readFileSync(wasmExecPath, "utf8"),
      `captured=global.Go;}finally{if(had)global.Go=previous;else delete global.Go;}Object.defineProperty(global,"__gosx_standard_go_wasm_ctor",{value:captured,writable:false,configurable:true});})(globalThis);`,
    ].join("\n");
    const sharedRuntimeCtor = function SharedRuntimeGo() {};
    globalThis.Go = sharedRuntimeCtor;
    vm.runInThisContext(standardGoWrapper, { filename: wasmExecPath });
    assert.equal(globalThis.Go, sharedRuntimeCtor, "standard-Go shim must restore the shared runtime constructor");

    const token = "integration-registration-token";
    const factories = new Map<string, EngineFactory>();
    let registered: () => void;
    const registration = new Promise<void>((resolve) => { registered = resolve; });
    globalThis.__gosx_register_go_wasm_engine_factory = (candidate, component, callback) => {
      if (candidate !== token || typeof component !== "string" || typeof callback !== "function") {
        return false;
      }
      factories.set(component, callback);
      if (factories.size === 2) registered();
      return true;
    };

    const go = new globalThis.__gosx_standard_go_wasm_ctor!();
    go.env[envContract[1]] = token;
    const result = await WebAssembly.instantiate(fs.readFileSync(wasmPath), go.importObject);
    const runPromise = go.run(result.instance);
    await registration;
    const factory = factories.get("GoWASMFixture");
    assert.equal(typeof factory, "function");
    assert.equal(typeof factories.get("GoWASMFixtureAlias"), "function");

    const mount: { dataset: Record<string, string>; textContent: string } = { dataset: {}, textContent: "server fallback" };
    let emitted = null;
    const handle = await factory!({
      id: "real-go-wasm-engine",
      kind: "surface",
      component: "GoWASMFixture",
      programRef: "/engines/fixture.wasm",
      runtimeMode: "go-wasm",
      mount,
      props: { label: "real standard-Go mount" },
      capabilities: [],
      requiredCapabilities: ["wasm"],
      emit(name: string, detail: unknown) { emitted = { name, detail }; },
    });
    assert.equal(mount.textContent, "real standard-Go mount");
    assert.equal(mount.dataset.engineID, "real-go-wasm-engine");
    assert.equal(mount.dataset.wasmCapability, "true");
    assert.equal(mount.dataset.emitErrorSafe, "true");
    assert.deepEqual(emitted, {
      name: "mounted",
      detail: {
        engineID: "real-go-wasm-engine",
        payload: { label: "real standard-Go mount", mounted: true },
      },
    });

    handle.dispose!();
    assert.equal(mount.dataset.disposeCount, "1");
    assert.equal(handle.dispose, undefined, "the Go callback releases itself after exact-once disposal");
    void runPromise;
  } finally {
    delete globalThis.__gosx_register_go_wasm_engine_factory;
    delete globalThis.__gosx_standard_go_wasm_ctor;
    delete globalThis.Go;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function stalledWasmFixture(wasmAPI: object = WebAssembly) {
  const src = fs.readFileSync(path.join(__dirname,"bootstrap-src/30b-tail-engine-mounting.ts"),"utf8");
  const body = src.slice(src.indexOf("async function compileGoWASMEngine"),src.indexOf("function invalidateGoWASMEngineModule"));
  const requests: {url:string;options:{signal:AbortSignal}; resolve:(r:Response)=>void; reject:(e:Error)=>void}[] = [];
  let timer: (()=>void) | null = null;
  let cancel: (error:Error)=>void;
  const record = {programRef:"/client.wasm", controller:new AbortController(), cancellation:new Promise((_,reject)=>{cancel=reject})};
  const compile = vm.runInNewContext(body+";compileGoWASMEngine",{
    URL, AbortController, WebAssembly: wasmAPI, location: {origin:"https://example.test"}, document:{baseURI:"https://example.test/"},
    setTimeout(callback:()=>void, ms:number) {assert.equal(ms,8000);timer=callback;return 1},
    clearTimeout() {timer=null},
    goWASMEngineError(code:string) {return Error(code)},
    fetch(url:string,options:{signal:AbortSignal}) {
      return new Promise<Response>((resolve,reject)=>{requests.push({url,options,resolve,reject})});
    },
  });
  const wasm = () => new Response(new Uint8Array([0,97,115,109,1,0,0,0]),{headers:{"Content-Type":"application/wasm"}});
  return {requests, wasm, record, start:()=>compile(record), expire:async()=>{if(!timer)throw Error("preload timer missing");timer();await new Promise(resolve=>setImmediate(resolve))}, cancel:()=>cancel(Error("disposed"))};
}

test("a stalled WASM preload gets one fresh compilation before registration", async () => {
  const f = stalledWasmFixture();
  const module = f.start();
  assert.equal(f.requests.length,1);
  await f.expire();
  assert.equal(f.requests.length,2);
  assert.equal(f.requests[1].url,"https://example.test/client.wasm?__gosx_retry=1");
  f.requests[1].resolve(f.wasm());
  assert.ok(await module instanceof WebAssembly.Module);
  assert.ok(f.requests[0].options.signal.aborted);
});

test("slow original WASM can win even after a retry fails", async () => {
  const f = stalledWasmFixture();
  const module = f.start();
  await f.expire();
  f.requests[1].reject(Error("offline"));
  f.requests[0].resolve(f.wasm());
  assert.ok(await module instanceof WebAssembly.Module);
});

test("disposal cancels a hedged WASM download", async () => {
  const f = stalledWasmFixture();
  const module = f.start();
  await f.expire();
  f.record.controller.abort();
  f.cancel();
  await assert.rejects(module,/disposed/);
  assert.ok(f.requests.every(r=>r.options.signal.aborted));
});

test("a valid WASM response needs only one fetch, including the non-streaming fallback", async () => {
  const f = stalledWasmFixture();
  const module = f.start();
  const response = f.wasm();
  response.headers.set("Content-Type","application/octet-stream");
  f.requests[0].resolve(response);
  assert.ok(await module instanceof WebAssembly.Module);
  assert.equal(f.requests.length,1);
});

test("a rejected streaming compilation uses the bytes that are already downloaded", async () => {
  let streams = 0;
  const f = stalledWasmFixture({
    compileStreaming: async () => { streams++; throw Error("stream rejected"); },
    compile: (bytes: ArrayBuffer) => WebAssembly.compile(bytes),
  });
  const module = f.start();
  f.requests[0].resolve(f.wasm());
  assert.ok(await module instanceof WebAssembly.Module);
  assert.equal(streams,1);
  assert.equal(f.requests.length,1);
});
