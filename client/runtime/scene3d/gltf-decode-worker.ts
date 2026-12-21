// The loader and the worker use the same two factories. Serialize functions,
// not a second parser, codec or extraction algorithm. Factory arguments are
// explicit because the release minifier renames closure bindings.
(function () {
  const win: any = window;
  let worker: any, url: string, failed = false, serial = 0;
  const waiting = new Map<any, any[]>();
  const active = new Map<number, any>();

  async function execute(job: any, codec: any, decode: any): Promise<any> {
    if (job.codecTask) {
      const task = job.codecTask;
      let module: any;
      try {
        if (task.baseURL) {
          const base = new URL(task.baseURL.endsWith("/") ? task.baseURL : task.baseURL + "/", self.location.href);
          if (base.origin !== self.location.origin) throw new Error("Codec worker requires a same-origin directory");
          const draco = task.kind === "draco";
          const file = draco ? "draco_wasm_wrapper.js" : "basis_transcoder.js";
          const loadScript = (globalThis as any).importScripts;
          if (typeof loadScript !== "function") throw new Error("Worker importScripts unavailable");
          loadScript(new URL(file, base).href);
          const factory = (globalThis as any)[draco ? "DracoDecoderModule" : "BASIS"];
          if (typeof factory !== "function") throw new Error("Missing worker codec factory");
          module = await factory({ locateFile: (path: string) =>
            new URL(draco && path === "draco_decoder_gltf.wasm" ? "draco_decoder.wasm" : path, base).href });
        } else {
          if (!task.factory) throw new Error("Codec factory cannot run in worker");
          const factory = new Function("return (" + task.factory + ")")();
          if (typeof factory !== "function") throw new Error("Invalid worker codec factory");
          module = await factory();
        }
        if (task.kind === "basis") module.initializeBasis();
      } catch (error: any) {
        error.workerFallback = true;
        throw error;
      }
      return new Function("module", "task", task.handlerSource)(module, task);
    }
    if (!job.tasks) return decode(job);
    return { decoded: job.tasks.map((t: any, i: number) => {
      try {
        return codec.decode(t.count, t.byteStride, t.bytes, t.mode, t.filter);
      } catch (e: any) {
        throw new Error("tasks[" + i + "]: " + e.message);
      }
    }) };
  }

  function serve(port: any, codec: any, factory: any, run: any, limits: any) {
    const decoder = factory({ __gosx_scene3d_asset_ext: { meshopt: codec } }, () => limits);
    port.onmessage = async ({ data }: any) => {
      try {
        const result = await run(data, codec, decoder.decode);
        // Structured clone preserves typed-array offsets and aliases. Send each
        // backing store once, including arbitrarily nested codec outputs.
        const buffers = new Set<ArrayBuffer>();
        const collect = (value: any) => {
          if (value instanceof ArrayBuffer) buffers.add(value);
          else if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer) buffers.add(value.buffer);
          else if (value && typeof value === "object") for (const item of Object.values(value)) collect(item);
        };
        collect(result);
        if (result && typeof result === "object" && !Array.isArray(result)) result.usedWorker = true;
        port.postMessage({ id: data.id, result }, Array.from(buffers));
      } catch (error: any) {
        port.postMessage({ id: data.id, error: error.message || String(error), fallback: !!error.workerFallback });
      }
    };
  }

  function available() {
    return !failed && !!(win.Worker && win.Blob && win.URL?.createObjectURL);
  }

  function dispose() {
    // Unlink the queues before finish() can pump them into a new worker.
    // Queued inputs are still owned here and can always run inline.
    const pending = [...active.values(), ...Array.from(waiting.values()).flat()];
    waiting.clear();
    if (worker) worker.onerror = worker.onmessageerror = worker.onmessage = null;
    worker?.terminate();
    worker = null;
    if (url) win.URL.revokeObjectURL(url);
    url = "";
    for (const entry of pending) entry.retry();
  }

  function getWorker(codec: any) {
    if (!worker && available()) {
      try {
        const source = "(" + serve + ")(self,(" + codec.factory + ")()," + gltfDecoder + "," + execute + "," + JSON.stringify(gltfDecodeLimits()) + ")";
        url = win.URL.createObjectURL(new win.Blob([source], { type: "application/javascript" }));
        worker = new win.Worker(url);
        worker.onmessage = ({ data }: any) => {
          active.get(data.id)?.[data.fallback ? "retry" : "finish"](data.fallback ? undefined : data.error ? new Error(data.error) : null, data.result);
        };
        worker.onmessageerror = worker.onerror = () => {
          failed = true;
          dispose();
        };
      } catch {
        failed = true;
        dispose();
      }
    }
    return worker;
  }

  // Rotate nonempty queues after dispatch. Only the two live entries retain
  // their scopes. A canceled running job still occupies its physical slot
  // until its reply or a worker crash.
  function pump() {
    for (const [scope, queue] of waiting) {
      if (active.size >= 2) break;
      if (Array.from(active.values()).some(item => item.scope === scope)) continue;
      const entry = queue.shift();
      waiting.delete(scope);
      if (queue.length) waiting.set(scope, queue);
      active.set(entry.id, entry);
      entry.start();
    }
  }

  function schedule(input: ArrayBuffer | null, tasks: any[] | null, opts: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const { signal, scope = null, inline, keepInput } = opts;
      const codec = win.__gosx_scene3d_asset_ext?.meshopt;
      const id = ++serial;
      const queue = waiting.get(scope) || [];
      const entry = { id, scope, start, finish, retry };
      const sources: ArrayBuffer[] = [input || opts.document?.binaryBuffer].flat().filter(b => b?.byteLength);
      let transferred = false;
      function cancel() {
        const i = queue.indexOf(entry);
        if (i >= 0) {
          queue.splice(i, 1);
          if (!queue.length) waiting.delete(scope);
        }
        reject(gltfAbortError());
      }
      function finish(error: any, value?: any) {
        signal?.removeEventListener("abort", cancel);
        active.delete(id);
        if (error) reject(error);
        else resolve(value);
        pump();
      }
      function retry() {
        if (signal?.aborted) return finish(gltfAbortError());
        if (transferred && sources.some(buffer => buffer.byteLength === 0)) {
          return finish(Object.assign(new Error("Worker failed with detached GLB input"), {
            transport: true, transferred, detached: true,
          }));
        }
        try {
          if (opts.codecTask) {
            Promise.resolve(opts.decode()).then(value => finish(null, Array.isArray(value) ? value : { ...value, usedWorker: false }), finish);
          } else {
            Promise.resolve(execute({ ...opts, tasks, arrayBuffer: input }, codec, gltfDecodeJob))
              .then(value => finish(null, { ...value, usedWorker: false }), finish);
          }
        } catch (error) {
          finish(error);
        }
      }
      function start() {
        const target = !inline && getWorker(codec);
        if (!active.has(id)) return; // constructor failure already drained the queue
        if (!target) return retry();
        try {
          const arrayBuffer = keepInput ? input?.slice(0) : input;
          transferred = sources.length > 0 && !keepInput;
          // Batch sources belong to the caller. Clone just the requested
          // windows at dispatch, so queued work holds no extra copies.
          const batch = tasks?.map(t => ({ ...t, bytes: new Uint8Array(t.bytes) }));
          const codecTask = opts.codecTask && { ...opts.codecTask,
            bytes: opts.codecTask.bytes instanceof Uint8Array ? new Uint8Array(opts.codecTask.bytes) : opts.codecTask.bytes };
          const transfer = codecTask ? [codecTask.bytes.buffer] : batch ? batch.map(t => t.bytes.buffer) : input ? [arrayBuffer] : [...new Set(sources)];
          target.postMessage({ id, arrayBuffer, document: opts.document, deferExternal: opts.deferExternal, tasks: batch, codecTask, decodeMeshopt: opts.decodeMeshopt,
            overlay: opts.overlay, extractStatic: opts.extractStatic, retainMorphs: opts.retainMorphs }, transfer);
        } catch {
          retry();
        }
      }
      if (signal?.aborted) return cancel();
      if (queue.length >= 64) throw new Error("glTF decode queue is full for this mount");
      signal?.addEventListener("abort", cancel, { once: true });
      queue.push(entry);
      waiting.set(scope, queue);
      pump();
    });
  }

  win.__gosx_scene3d_gltf_worker = {
    isAvailable: available, dispose,
    async decodeCodecTask(kind: "draco" | "basis", task: any, options: any = {}) {
      if (!task?.bytes || !(task.bytes instanceof Uint8Array) || !task.bytes.byteLength) throw new Error("Invalid codec task bytes");
      if (options.signal?.aborted) throw gltfAbortError();
      const codecTask = { ...task, kind, baseURL: options.baseURL, factory: options.factory,
        handlerSource: options.handlerSource };
      return schedule(null, null, { ...options, codecTask, decode: options.decode });
    },
    async decodeGLB(input: ArrayBuffer, options: any = {}) {
      if (!input?.byteLength) throw new Error("glTF input empty or detached");
      return schedule(input, null, options);
    },
    decodeDocument(json: any, binaryBuffer: any, options: any = {}) {
      return schedule(null, null, { ...options, keepInput: false, document: { json, binaryBuffer } });
    },
    async decodeMeshoptBatch(tasks: any[], options: any = {}) {
      let total = 0;
      const batch = tasks.map(({ count, byteStride, bytes, mode, filter }, i) => {
        try {
          win.__gosx_scene3d_asset_ext.meshopt.validate(count, byteStride, mode, filter);
          if ((total += count * byteStride) > GLTF_MAX_AGGREGATE_DECODED_BYTES) throw new Error("aggregate decoded size exceeds budget");
          return { count, byteStride, bytes, mode, filter };
        } catch (e: any) {
          throw new Error("tasks[" + i + "]: " + e.message);
        }
      });
      return schedule(null, batch, options);
    },
  };
})();
