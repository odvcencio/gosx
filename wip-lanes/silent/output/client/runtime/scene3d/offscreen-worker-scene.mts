// Entry of bootstrap-feature-scene3d-offscreen-worker.js: draws a mount's
// frames on its transferred canvas. It follows offscreen-worker-runner.mts and
// offscreen-worker-mirror.ts in the bundle.
//
// The real renderers are the page's own chunks, loaded with importScripts. This
// file gives them the little DOM they read; the chunk URLs arrive with "init"
// from the data attributes of the page's Scene3D script, so optional feature
// chunks load here the same way they load on the page.

function installSceneWorkerRealm(scope: any, options: any) {
  const baseURL = String(options.baseURL || scope.location.href);
  const absolute = function(url: any) {
    try { return new URL(String(url), baseURL).href; } catch (_e) { return String(url); }
  };
  const listeners = { addEventListener() {}, removeEventListener() {} };

  scope.window = scope;
  scope.devicePixelRatio = Number(options.devicePixelRatio) || 1;
  scope.matchMedia = function(query: string) { return { matches: options.highDynamicRange === true && query === "(dynamic-range: high)", media: query, addListener() {}, removeListener() {}, ...listeners }; };
  const pageFetch = scope.fetch.bind(scope);
  scope.fetch = function(input: any, init?: any) { return pageFetch(typeof input === "string" ? absolute(input) : input, init); };

  // An image element that decodes through createImageBitmap. ImageBitmap
  // ignores the WebGL unpack state, so it is decoded the way an <img> uploads
  // by default: not premultiplied.
  class WorkerImage {
    bitmap: any = null;
    onload: any = null;
    onerror: any = null;
    crossOrigin = "";
    complete = false;
    _src = "";
    _decoded: Promise<void> = Promise.resolve();
    get src() { return this._src; }
    set src(value: string) {
      this._src = String(value);
      this.complete = false;
      const url = absolute(value);
      this._decoded = scope.fetch(url, { credentials: this.crossOrigin === "use-credentials" ? "include" : "same-origin" })
        .then(function(response: any) {
          if (!response.ok) throw new Error("image request failed: " + response.status);
          return response.blob();
        })
        .then((blob: any) => pageCreateImageBitmap(blob, { premultiplyAlpha: "none" }))
        .then((bitmap: any) => {
          if (this._src !== value) return;
          this.bitmap = bitmap;
          this.complete = true;
          this.onload?.({ target: this });
        })
        .catch((error: any) => {
          if (this._src === value) this.onerror?.(error);
        });
    }
    get width() { return this.bitmap ? this.bitmap.width : 0; }
    get height() { return this.bitmap ? this.bitmap.height : 0; }
    get naturalWidth() { return this.width; }
    get naturalHeight() { return this.height; }
    decode() { return this._decoded; }
  }
  const pageCreateImageBitmap = scope.createImageBitmap.bind(scope);
  const unwrap = function(value: any) { return value instanceof WorkerImage ? value.bitmap : value; };
  scope.Image = WorkerImage;
  scope.createImageBitmap = function(source: any, ...rest: any[]) { return pageCreateImageBitmap(unwrap(source), ...rest); };
  for (const name of ["WebGL2RenderingContext", "WebGLRenderingContext"]) {
    const proto = scope[name]?.prototype;
    if (!proto) continue;
    for (const method of ["texImage2D", "texSubImage2D"]) {
      const original = proto[method];
      proto[method] = function(...args: any[]) { return original.apply(this, args.map(unwrap)); };
    }
  }

  const element = function(tag: string): any {
    if (String(tag).toLowerCase() === "canvas") return new scope.OffscreenCanvas(1, 1);
    return {
      tagName: String(tag).toUpperCase(), style: {}, dataset: {}, childNodes: [], children: [],
      setAttribute() {}, getAttribute(): null { return null; }, hasAttribute() { return false; }, removeAttribute() {},
      appendChild(child: any) { return child; }, removeChild(child: any) { return child; },
      querySelector(): null { return null; }, querySelectorAll(): never[] { return []; }, ...listeners,
    };
  };
  const chunkTag = { dataset: options.dataset || {} };
  scope.document = {
    baseURI: baseURL, readyState: "complete", visibilityState: "visible", hidden: false, currentScript: null,
    head: element("head"), body: element("body"), documentElement: element("html"),
    createElement: element,
    createElementNS(_ns: string, tag: string) { return element(tag); },
    getElementById(): null { return null; },
    querySelector(selector: string): any { return String(selector).indexOf("feature-scene3d") >= 0 ? chunkTag : null; },
    querySelectorAll(): never[] { return []; },
    ...listeners,
  };

  const loaded = new Set<string>();
  scope.__gosx = {
    host: {
      scripts: {
        load(request: any) {
          return new Promise(function(resolve, reject) {
            try {
              const url = absolute(request.src);
              // importScripts has no integrity option; the URL is content-versioned
              // and same-origin, and the page verified the same file.
              if (!loaded.has(url)) { scope.importScripts(url); loaded.add(url); }
              resolve(request.ready ? request.ready() : true);
            } catch (error) {
              reject(request.failure ? request.failure(error) : error);
            }
          });
        },
      },
    },
  };
  scope.__gosx_runtime_api = {};
  scope.__gosx_register_engine_factory = function() {};
  return { absolute, load(url: string) { return scope.__gosx.host.scripts.load({ src: url }); } };
}

function installSceneWorker(scope: any) {
  let host: any = null;
  createOffscreenWorkerRunner<any>(scope, {
    async createRenderer(canvas: any, options: any) {
      const realm = installSceneWorkerRealm(scope, options);
      await realm.load(options.coreURL);
      if (options.hostURL) await realm.load(options.hostURL);
      if (!scope.__gosx_scene3d_worker_host) throw new Error("the offscreen host chunk did not publish its worker host");
      host = await scope.__gosx_scene3d_worker_host.create(canvas, options, {
        decoder: scope.__gosx_scene3d_worker_host.createDecoder(),
        post(message: any) { scope.postMessage(message); },
      });
      return host;
    },
    renderFrame(_renderer: any, _canvas: any, frame: any) { return host.render(frame); },
    control(_renderer: any, command: string, payload: any) { host?.control(command, payload); },
    dispose() { host?.dispose(); host = null; },
  });
}

if (typeof (globalThis as any).importScripts === "function") installSceneWorker(globalThis);
