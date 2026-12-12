// The loader and the worker use the same two factories. Serialize functions,
// not a second parser, codec or extraction algorithm. Factory arguments are
// explicit because the release minifier renames closure bindings.
(function () {
  const win: any = window;
  let worker: any, url: string, failed = false, serial = 0;
  const waiting = new Map<any, any[]>();
  const active = new Map<number, any>();

  function execute(job: any, codec: any, decode: any): any {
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
    port.onmessage = ({ data }: any) => {
      try {
        const result = run(data, codec, decoder.decode);
        // Structured clone preserves typed-array offsets and aliases. Send
        // each backing store once, including views of the BIN or codec output.
        const buffers = new Set<ArrayBuffer>();
        for (const buffer of [result.binaryBuffer].flat()) if (buffer) buffers.add(buffer);
        for (const bytes of result.decoded || result.meshoptDecoded) if (bytes) buffers.add(bytes.buffer);
        for (const entry of result.staticGeometry || []) {
          for (const value of Object.values(entry)) if (ArrayBuffer.isView(value)) buffers.add(value.buffer as ArrayBuffer);
        }
        result.usedWorker = true;
        port.postMessage({ id: data.id, result }, Array.from(buffers));
      } catch (error: any) {
        port.postMessage({ id: data.id, error: error.message || String(error) });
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
          active.get(data.id)?.finish(data.error ? new Error(data.error) : null, data.result);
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
          const value = execute({ ...opts, tasks, arrayBuffer: input }, codec, gltfDecodeJob);
          finish(null, { ...value, usedWorker: false });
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
          target.postMessage({ id, arrayBuffer, document: opts.document, deferExternal: opts.deferExternal, tasks: batch, decodeMeshopt: opts.decodeMeshopt,
            overlay: opts.overlay, extractStatic: opts.extractStatic, retainMorphs: opts.retainMorphs },
            batch ? batch.map(t => t.bytes.buffer) : input ? [arrayBuffer] : [...new Set(sources)]);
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
