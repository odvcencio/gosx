// GoSX typed WASM loader. It verifies artifact bytes, gates the ready callback,
// and enforces exact manifest/variant/feature/ABI identity before hydration.
// @ts-check

/**
 * @typedef {object} GoSXRuntimeReference
 * @property {string} path
 * @property {string} hash
 * @property {string} manifestHash
 * @property {number} featureMask
 * @property {string} variant
 *
 * @typedef {object} GoSXRuntimeLoader
 * @property {(runtimeRef: GoSXRuntimeReference, manifest?: object, signal?: AbortSignal) => Promise<void>} load
 * @property {(programRef: string, importObject?: WebAssembly.Imports, expectedHash?: string) => Promise<WebAssembly.WebAssemblyInstantiatedSource>} loadAOTIsland
 * @property {(manifest: object) => boolean} isAOTOnlyManifest
 * @property {() => object|null} handshake
 * @property {(requiredMask?: number) => boolean} supports
 */

(function() {
  "use strict";
  if (typeof window === "undefined" || gosxRuntime.loader) return;

  // A download that its caller can end, and that counts the parts that have arrived.
  type AssetDownload = AbortController & { parts: number };

  let activeLoad: any = null;
  // The address of the last download that its caller ended.
  let endedRef = "";
  // Navigation can visit many hashed revisions. Share verified compilation
  // across mounts, never an instance or its import object.
  const aotModuleCache = new Map<string, Promise<{ module?: WebAssembly.Module, bytes?: ArrayBuffer }>>();

  function reportRuntimeIssue(runtimeRef: any, message: any, error: any) {
    console.error("[gosx] " + message, error || "");
    if ((window as any).__gosx && typeof (window as any).__gosx.reportIssue === "function") {
      (window as any).__gosx.reportIssue({
        scope: "bootstrap",
        type: "runtime",
        source: runtimeRef && runtimeRef.path,
        ref: runtimeRef && runtimeRef.path,
        message: message,
        error: error,
        fallback: "server",
      });
    }
  }

  function referenceError(runtimeRef: any) {
    const support = gosxRuntime.support;
    if (!support || typeof support.referenceError !== "function") return "generated runtime ABI support is missing";
    return support.referenceError(runtimeRef);
  }

  function isAOTIslandEntry(entry: any) {
    if (!entry || entry.static) return true;
    const fmt = String(entry.programFormat || "").toLowerCase();
    if (fmt === "aot" || fmt === "wasm") return true;
    if (!fmt && typeof entry.programRef === "string" && entry.programRef.endsWith(".wasm")) return true;
    return false;
  }

  function isAOTOnlyManifest(manifest: any) {
    if (!manifest || typeof manifest !== "object") return false;
    if (manifest.preview) return false;
    if (Array.isArray(manifest.computeIslands) && manifest.computeIslands.length > 0) return false;
    if (Array.isArray(manifest.engines) && manifest.engines.some(function(entry: any) {
      return entry && (entry.runtime === "shared" || entry.runtime === "kernel");
    })) return false;
    const islands = Array.isArray(manifest.islands) ? manifest.islands : [];
    const activeIslands = islands.filter(function(entry: any) { return entry && !entry.static; });
    if (activeIslands.length === 0) return false;
    return activeIslands.every(isAOTIslandEntry);
  }

  function readPageManifest() {
    const memo = (window as any).__gosx_manifest;
    if (memo && typeof memo === "object") {
      if (memo.value && typeof memo.value === "object") return memo.value;
      if (Array.isArray(memo.islands)) return memo;
    }
    if (typeof document !== "undefined" && typeof document.getElementById === "function") {
      const el = document.getElementById("gosx-manifest");
      if (el && el.textContent) {
        try { return JSON.parse(el.textContent); } catch (_) { return null; }
      }
    }
    return null;
  }

  /**
   * @param {GoSXRuntimeReference} runtimeRef
   * @param {object} [manifest]
   * @param {AssetDownload} [download]
   */
  function load(runtimeRef: any, manifest?: any, download?: AssetDownload): Promise<any> {
    if (activeLoad) return activeLoad;
    activeLoad = loadVerified(runtimeRef, manifest, download).finally(function() { activeLoad = null; });
    return activeLoad;
  }

  /**
   * @param {GoSXRuntimeReference} runtimeRef
   * @param {object} [manifest]
   * @param {AssetDownload} [download]
   */
  async function loadVerified(runtimeRef: any, manifest?: any, download?: AssetDownload) {
    try {
      const pageManifest = manifest || readPageManifest();
      if (isAOTOnlyManifest(pageManifest)) {
        if (typeof (window as any).__gosx_runtime_ready === "function") {
          (window as any).__gosx_runtime_ready();
        }
        return;
      }

      const refError = referenceError(runtimeRef);
      if (refError) throw new Error(refError);
      if (typeof Go === "undefined") throw new Error("wasm_exec.js must be loaded before bootstrap.js");

      const go = new Go();
      const result = await instantiateAsset(runtimeRef.path, runtimeRef.hash, go.importObject, "runtime", download);
      await runUntilVerifiedReady(go, result.instance, runtimeRef);
    } catch (error) {
      reportRuntimeIssue(runtimeRef, "failed to load verified WASM runtime", error);
      throw error;
    }
  }

  /**
   * Stream-compile and instantiate a standalone AOT island WASM module without
   * requiring wasm_exec.js or core.wasm.
   *
   * @param {string} programRef
   * @param {WebAssembly.Imports} [importObject]
   * @param {string} [expectedHash]
   */
  async function loadAOTIsland(programRef: any, importObject?: any, expectedHash?: any): Promise<any> {
    const ref = String(programRef || "").trim();
    if (!ref) throw new Error("AOT island programRef is missing");
    return instantiateAsset(ref, expectedHash, importObject || {}, "AOT island");
  }

  async function instantiateAsset(ref: string, hash: string | undefined, imports: WebAssembly.Imports, label: string, download?: AssetDownload) {
    const key = moduleCacheKey(ref, hash);
    let pending = aotModuleCache.get(key);
    if (pending) aotModuleCache.delete(key);
    else {
      pending = prepareAsset(ref, hash, label, download);
      if (aotModuleCache.size >= 32) aotModuleCache.delete(aotModuleCache.keys().next().value!);
    }
    aotModuleCache.set(key, pending);
    const verified = await pending.catch(error => {
      if (aotModuleCache.get(key) === pending) aotModuleCache.delete(key);
      if (download?.signal.aborted) endedRef = ref;
      throw error;
    });
    if (verified.module) {
      const instance = await WebAssembly.instantiate(verified.module, imports);
      return { instance, module: verified.module };
    }
    const result = await WebAssembly.instantiate(verified.bytes!, imports);
    if (result.module && aotModuleCache.get(key) === pending) {
      aotModuleCache.set(key, Promise.resolve({ module: result.module }));
    }
    return result;
  }

  function moduleCacheKey(ref: any, expectedHash: any) {
    let url = String(ref);
    try { url = new URL(url, window.location.href).href; } catch (_) { /* retain the caller's URL */ }
    return JSON.stringify([url, String(expectedHash || "").toLowerCase()]);
  }

  async function verifyAssetHash(expectedHash: any, bytes: any) {
    const subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof subtle.digest !== "function") throw new Error("Web Crypto SHA-256 is required to verify the runtime artifact");
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    let actual = "";
    for (const value of digest) actual += value.toString(16).padStart(2, "0");
    const expected = String(expectedHash || "").toLowerCase();
    if (actual.slice(0, expected.length) !== expected) throw new Error("runtime asset hash mismatch");
  }

  // countParts counts what arrives of a download, so that its caller can tell a
  // slow one from one that stands still.
  async function countParts(response: Response, download: AssetDownload) {
    const reader = response.clone().body!.getReader();
    do download.parts++; while (!(await reader.read()).done);
  }

  async function prepareAsset(ref: string, expectedHash: string | undefined, label: string, download?: AssetDownload) {
    // The browser's cache may still wait for a download that has just ended. Only
    // "reload" keeps the next one from waiting there too.
    const response = await fetch(ref, { signal: download?.signal, cache: ref === endedRef ? "reload" : "default" });
    if (!response || !response.ok) throw new Error(label + " fetch failed with status " + (response ? response.status : "unknown"));
    if (download) countParts(response, download).catch(() => {}); // The download itself reports its error.
    const stream = typeof WebAssembly.compileStreaming === "function" && typeof response.clone === "function";
    const bytesResponse = stream ? response.clone() : response;
    const verified = bytesResponse.arrayBuffer().then(async function(bytes: any) {
      if (expectedHash) await verifyAssetHash(expectedHash, bytes);
      return bytes;
    });
    // Compile during hash verification, then instantiate the verified artifact.
    // A failed streaming compile (for example, a wrong Content-Type) falls back
    // to the verified bytes while instantiation errors propagate to the caller.
    const compiled = stream
      ? Promise.resolve().then(function() { return WebAssembly.compileStreaming(response); }).catch(function() { return null; })
      : null;
    const [bytes, module]: any = await Promise.all([verified, compiled]);
    return module ? { module } : { bytes };
  }

  async function runUntilVerifiedReady(go: any, instance: any, runtimeRef: any) {
    const previousReady = (window as any).__gosx_runtime_ready;
    let settled = false;
    let resolveReady: any;
    const readySignal = new Promise<any>(function(resolve: any) { resolveReady = resolve; });
    (window as any).__gosx_runtime_ready = function() {
      if (!settled) {
        settled = true;
        resolveReady();
      }
    };

    try {
      let runResult: any;
      try {
        runResult = go.run(instance);
      } catch (error) {
        throw error;
      }
      const runFailure = runResult && typeof runResult.then === "function"
        ? runResult.then(function() { throw new Error("WASM runtime exited before readiness"); }, function(error: any) { throw error; })
        : new Promise(function() {});
      const configuredTimeout = Number((window as any).__gosx_runtime_ready_timeout_ms);
      const timeoutMS = configuredTimeout > 0 ? configuredTimeout : 10000;
      const timeout = new Promise<any>(function(_: any, reject: any) {
        setTimeout(function() { reject(new Error("WASM runtime did not signal readiness")); }, timeoutMS);
      });
      await Promise.race([readySignal, runFailure, timeout]);

      const current = handshake();
      const support = gosxRuntime.support;
      const validationError = support && typeof support.validationError === "function"
        ? support.validationError(current, runtimeRef)
        : "generated runtime ABI support is missing";
      if (validationError) throw new Error(validationError);
      publishBatchExports(instance);
    } finally {
      (window as any).__gosx_runtime_ready = previousReady;
    }

    if (typeof previousReady === "function") previousReady();
  }

  // The runtime's exports, hung on the function that takes a signal batch. A TinyGo runtime that
  // exports gosx_batch_apply takes a batch through them without the goroutine and stack that a call
  // through that function costs; the engine context checks for the exports before it sends a batch.
  function publishBatchExports(instance: any) {
    const batch = (window as any).__gosx_set_input_batch;
    if (typeof batch === "function" && instance && instance.exports) batch.exports = instance.exports;
  }

  function handshake(): any {
    const abi = gosxRuntime.abi;
    if (!abi || typeof abi.handshake !== "function") return null;
    return abi.handshake();
  }

  /** @param {number} [requiredMask] */
  function supports(requiredMask?: any) {
    const current = handshake();
    const support = gosxRuntime.support;
    return !!(support && typeof support.validateHandshake === "function" && support.validateHandshake(current, requiredMask || 0));
  }

  /** @type {GoSXRuntimeLoader} */
  gosxRuntime.loader = {
    load: load,
    loadAOTIsland: loadAOTIsland,
    isAOTOnlyManifest: isAOTOnlyManifest,
    handshake: handshake,
    supports: supports,
  };
})();
