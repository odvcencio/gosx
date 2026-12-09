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
 * @property {(runtimeRef: GoSXRuntimeReference, manifest?: object) => Promise<void>} load
 * @property {(programRef: string, importObject?: WebAssembly.Imports, expectedHash?: string) => Promise<WebAssembly.WebAssemblyInstantiatedSource>} loadAOTIsland
 * @property {(manifest: object) => boolean} isAOTOnlyManifest
 * @property {() => object|null} handshake
 * @property {(requiredMask?: number) => boolean} supports
 */

(function() {
  "use strict";
  if (typeof window === "undefined" || gosxRuntime.loader) return;

  let activeLoad = null;
  const aotModuleCache = new Map();

  function reportRuntimeIssue(runtimeRef, message, error) {
    console.error("[gosx] " + message, error || "");
    if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
      window.__gosx.reportIssue({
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

  function referenceError(runtimeRef) {
    const support = gosxRuntime.support;
    if (!support || typeof support.referenceError !== "function") return "generated runtime ABI support is missing";
    return support.referenceError(runtimeRef);
  }

  function isAOTIslandEntry(entry) {
    if (!entry || entry.static) return true;
    const fmt = String(entry.programFormat || "").toLowerCase();
    if (fmt === "aot" || fmt === "wasm") return true;
    if (!fmt && typeof entry.programRef === "string" && entry.programRef.endsWith(".wasm")) return true;
    return false;
  }

  function isAOTOnlyManifest(manifest) {
    if (!manifest || typeof manifest !== "object") return false;
    if (manifest.preview) return false;
    if (Array.isArray(manifest.computeIslands) && manifest.computeIslands.length > 0) return false;
    if (Array.isArray(manifest.engines) && manifest.engines.some(function(entry) {
      return entry && (entry.runtime === "shared" || entry.runtime === "kernel");
    })) return false;
    const islands = Array.isArray(manifest.islands) ? manifest.islands : [];
    const activeIslands = islands.filter(function(entry) { return entry && !entry.static; });
    if (activeIslands.length === 0) return false;
    return activeIslands.every(isAOTIslandEntry);
  }

  function readPageManifest() {
    const memo = window.__gosx_manifest;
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
   */
  function load(runtimeRef, manifest) {
    if (activeLoad) return activeLoad;
    activeLoad = loadVerified(runtimeRef, manifest).finally(function() { activeLoad = null; });
    return activeLoad;
  }

  /**
   * @param {GoSXRuntimeReference} runtimeRef
   * @param {object} [manifest]
   */
  async function loadVerified(runtimeRef, manifest) {
    try {
      const pageManifest = manifest || readPageManifest();
      if (isAOTOnlyManifest(pageManifest)) {
        if (typeof window.__gosx_runtime_ready === "function") {
          window.__gosx_runtime_ready();
        }
        return;
      }

      const refError = referenceError(runtimeRef);
      if (refError) throw new Error(refError);
      if (typeof Go === "undefined") throw new Error("wasm_exec.js must be loaded before bootstrap.js");

      const go = new Go();
      const response = await fetch(runtimeRef.path);
      if (!response.ok) throw new Error("runtime fetch failed with status " + response.status);
      const result = await instantiateVerified(response, go.importObject, runtimeRef.hash);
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
  async function loadAOTIsland(programRef, importObject, expectedHash) {
    const ref = String(programRef || "").trim();
    if (!ref) throw new Error("AOT island programRef is missing");
    const expected = String(expectedHash || "").toLowerCase();
    const cached = aotModuleCache.get(ref);
    if (cached && cached.module && (!expected || cached.hash === expected)) {
      const instance = await WebAssembly.instantiate(cached.module, importObject || {});
      return { instance: instance, module: cached.module };
    }

    const response = await fetch(ref);
    if (!response || !response.ok) {
      throw new Error("AOT island fetch failed with status " + (response ? response.status : "unknown"));
    }

    const result = await instantiateVerified(response, importObject || {}, expected);

    if (result && result.module) {
      aotModuleCache.set(ref, { module: result.module, hash: expected });
    }
    return result;
  }

  async function verifyAssetHash(expectedHash, bytes) {
    const subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof subtle.digest !== "function") throw new Error("Web Crypto SHA-256 is required to verify the runtime artifact");
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    let actual = "";
    for (const value of digest) actual += value.toString(16).padStart(2, "0");
    const expected = String(expectedHash || "").toLowerCase();
    if (actual.slice(0, expected.length) !== expected) throw new Error("runtime asset hash mismatch");
  }

  async function instantiateVerified(response: Response, importObject: WebAssembly.Imports, expectedHash?: string): Promise<WebAssembly.WebAssemblyInstantiatedSource> {
    const stream = typeof WebAssembly.compileStreaming === "function" && typeof response.clone === "function";
    const bytesResponse = stream ? response.clone() : response;
    const verified = bytesResponse.arrayBuffer().then(async function(bytes) {
      if (expectedHash) await verifyAssetHash(expectedHash, bytes);
      return bytes;
    });
    // Compile during hash verification, then instantiate the verified artifact.
    // A failed streaming compile (for example, a wrong Content-Type) falls back
    // to the verified bytes while instantiation errors propagate to the caller.
    const compiled = stream
      ? Promise.resolve().then(function() { return WebAssembly.compileStreaming(response); }).catch(function() { return null; })
      : null;
    const [bytes, module] = await Promise.all([verified, compiled]);
    if (!module) return WebAssembly.instantiate(bytes, importObject);
    const instance = await WebAssembly.instantiate(module, importObject);
    return { instance: instance, module: module };
  }

  async function runUntilVerifiedReady(go, instance, runtimeRef) {
    const previousReady = window.__gosx_runtime_ready;
    let settled = false;
    let resolveReady;
    const readySignal = new Promise(function(resolve) { resolveReady = resolve; });
    window.__gosx_runtime_ready = function() {
      if (!settled) {
        settled = true;
        resolveReady();
      }
    };

    try {
      let runResult;
      try {
        runResult = go.run(instance);
      } catch (error) {
        throw error;
      }
      const runFailure = runResult && typeof runResult.then === "function"
        ? runResult.then(function() { throw new Error("WASM runtime exited before readiness"); }, function(error) { throw error; })
        : new Promise(function() {});
      const configuredTimeout = Number(window.__gosx_runtime_ready_timeout_ms);
      const timeoutMS = configuredTimeout > 0 ? configuredTimeout : 10000;
      const timeout = new Promise(function(_, reject) {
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
      window.__gosx_runtime_ready = previousReady;
    }

    if (typeof previousReady === "function") previousReady();
  }

  // The runtime's exports, hung on the function that takes a signal batch. A TinyGo runtime that
  // exports gosx_batch_apply takes a batch through them without the goroutine and stack that a call
  // through that function costs; the engine context checks for the exports before it sends a batch.
  function publishBatchExports(instance) {
    const batch = window.__gosx_set_input_batch;
    if (typeof batch === "function" && instance && instance.exports) batch.exports = instance.exports;
  }

  function handshake() {
    const abi = gosxRuntime.abi;
    if (!abi || typeof abi.handshake !== "function") return null;
    return abi.handshake();
  }

  /** @param {number} [requiredMask] */
  function supports(requiredMask) {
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
