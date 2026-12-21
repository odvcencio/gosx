interface LitLiveSurface { handle: LitSurfaceHandle; status: string }
const litSurfaces = new Map<string, LitLiveSurface>();

function litMaterial(name: string): LitScreenMaterial {
  const material = LIT_MATERIALS[name];
  if (!material) throw new Error("lit2d: unknown screen material " + name);
  return material;
}

async function litMount(entry: LitEngineEntry, mount: HTMLElement): Promise<LitSurfaceHandle> {
  if (entry.thread === "worker") throw new Error("lit2d: main-thread engines only");
  const config = litParseConfig(entry.litSurface), fallback = Array.from(mount.childNodes);
  let canvas: HTMLCanvasElement, driver: LitDriver, targets: LitTargets;
  let unlit = litNewUnlit(), presented: "image" | "frame" | "lit" = "image", liveFrameBytes: Uint8Array | null = null;
  let disposed = false, lastImage = "image", observer: ResizeObserver | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const live = { status: "preparing" } as LitLiveSurface;
  async function prepare(): Promise<void> {
    const create = async (backend: LitBackend): Promise<{ canvas: HTMLCanvasElement; driver: LitDriver } | null> => {
      // A failed WebGPU attempt can claim its canvas. Fallback always uses
      // a fresh one, as Scene3D's backend negotiation requires.
      const candidate = document.createElement("canvas");
      candidate.width = config.width; candidate.height = config.height;
      const next = backend === "webgpu" ? await litCreateWebGPU(candidate) : litCreateWebGL2(candidate);
      if (!next) return null;
      if (config.width > next.facts.maxTextureSize || config.height > next.facts.maxTextureSize) { next.dispose(); throw new Error("lit2d: surface exceeds device texture limit"); }
      return { canvas: candidate, driver: next };
    };
    const next = await litChooseBackend(config.backend, () => create("webgpu"), () => create("webgl2"));
    if (disposed) { next.driver.dispose(); throw new Error("lit2d: mount disposed"); }
    canvas = next.canvas; driver = next.driver; targets = new LitTargets(driver); unlit = litNewUnlit(); presented = "image";
    try { targets.allocate("image", { width: config.width, height: config.height, format: "rgba8unorm" }); }
    catch (error) { targets.dispose(); driver.dispose(); throw error; }
    canvas.style.cssText = "display:block;width:100%;height:100%;image-rendering:pixelated";
    canvas.setAttribute("data-gosx-lit2d", "true");
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("gosx:lit2d:lost", lost);
  }
  function check(): void { if (disposed || live.status !== "ready") throw new Error("lit2d: surface " + live.status); }
  function queue<T>(fn: () => Promise<T>): Promise<T> {
    const task = tail.then(() => { check(); return fn(); });
    tail = task.catch(() => undefined); return task;
  }
  function resize(): void {
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round((mount.clientWidth || config.width) * ratio));
    const height = Math.max(1, Math.round((mount.clientHeight || config.height) * ratio));
    if (width > driver.facts.maxTextureSize || height > driver.facts.maxTextureSize) throw new Error("lit2d: display exceeds device texture limit");
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  }
  async function draw(name: string): Promise<void> {
    resize();
    const image = targets.get(name);
    await driver.run(litMaterial("present"), null, { image }, {
      view: litScalingTransform(image.width, image.height, canvas.width, canvas.height, config.scaling),
      background: config.clearColor.map(value => value / 255),
    });
    lastImage = name; presented = "image";
  }
  function unlitContext(): LitUnlitContext { return { driver, targets, config, material: litMaterial }; }
  async function drawFrame(): Promise<void> {
    resize();
    const frame = unlit.frame; if (!frame) throw new Error("lit2d: no frame submitted");
    const view = litScalingTransform(config.width, config.height, canvas.width, canvas.height, config.scaling);
    await driver.run(litMaterial("present_classes"), null, { snapped: targets.get("final"), ui: targets.get("ui") },
      litPresentUniforms(frame, view, config.clearColor.map(value => value / 255)));
    presented = "frame";
  }
  async function drawLiveFrame(): Promise<void> {
    if (!liveFrameBytes) throw new Error("lit2d: no live frame submitted");
    const submit = (driver as LitDriver & { submitLitFrame?: (bytes: Uint8Array) => Promise<void> }).submitLitFrame;
    if (!submit) throw new Error("lit2d: live textured renderer unavailable");
    resize();
    await submit(liveFrameBytes);
    presented = "lit";
  }
  function redraw(): Promise<void> { return presented === "frame" ? drawFrame() : presented === "lit" ? drawLiveFrame() : draw(lastImage); }
  function publish(): void {
    mount.replaceChildren(canvas);
    mount.setAttribute("data-gosx-lit2d-mounted", "true");
    mount.setAttribute("data-gosx-lit2d-backend", driver.facts.backend);
    mount.setAttribute("data-gosx-lit2d-status", live.status);
  }
  function lost(event: Event): void {
    event.preventDefault();
    if (disposed || live.status !== "ready") return;
    live.status = "lost"; mount.setAttribute("data-gosx-lit2d-status", "lost");
    // Rebuild storage and let the engine resend scene data; never pretend that
    // lost textures still contain their previous contents.
    const specs = targets.specs();
    tail = tail.catch(() => undefined).then(async () => {
      if (disposed) return;
      targets.dispose(); driver.dispose();
      try {
        await prepare();
        for (const spec of specs) targets.allocate(spec.name, spec);
        live.status = "ready"; publish();
        mount.dispatchEvent(new CustomEvent("gosx:lit2d:restored", { detail: { resend: true, surface: live.handle } }));
      } catch (error) {
        targets.dispose(); driver.dispose();
        canvas.removeEventListener("webglcontextlost", lost as EventListener);
        live.status = "failed";
        mount.replaceChildren(...fallback); mount.removeAttribute("data-gosx-lit2d-mounted");
        mount.setAttribute("data-gosx-lit2d-status", "failed");
        mount.dispatchEvent(new CustomEvent("gosx:lit2d:error", { detail: { message: String(error) } }));
      }
    });
  }
  await prepare();
  live.status = "ready";
  const handle: LitSurfaceHandle = {
    get canvas() { return canvas; }, config, get facts() { return driver.facts; },
    get targets() { return targets; }, materials: LIT_MATERIALS,
    upload(bytes, name = "image") {
      const copy = bytes.slice();
      return queue(async () => { driver.upload(targets.get(name), copy); });
    },
    pass(material, output, inputs = {}, uniforms = {}, depth) {
      return queue(async () => {
        const textures: Record<string, LitTarget> = {};
        for (const [binding, name] of Object.entries(inputs)) textures[binding] = targets.get(name);
        await driver.run(material, targets.get(output), textures, uniforms, depth === undefined ? undefined : targets.get(depth));
      });
    },
    present(name = "image") { return queue(() => draw(name)); },
    setPalette(input) { return queue(async () => { litUnlitSetPalette(unlitContext(), unlit, input); }); },
    setGrade(options) { return queue(async () => { litUnlitSetGrade(unlit, options); }); },
    submit(bytes) {
      const copy = bytes.slice();
      const frame = litReadFrame(copy);
      return queue(async () => {
        const liveSubmit = (driver as LitDriver & { submitLitFrame?: (bytes: Uint8Array) => Promise<void> }).submitLitFrame;
        if ((frame.spriteCount > 0 || frame.lightCount > 0) && driver.facts.backend === "webgpu" && liveSubmit) {
          liveFrameBytes = copy;
          await drawLiveFrame();
          return;
        }
        liveFrameBytes = null;
        await litUnlitSubmit(unlitContext(), unlit, frame);
        await drawFrame();
      });
    },
    capture(name) {
      return queue(async () => {
        // WebGPU expires swapchain textures at the next rendering opportunity.
        // Redraw before queuing a canvas readback, in the same task.
        if (name === undefined) { await redraw(); return driver.capture(null); }
        return driver.capture(targets.get(name));
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true; live.status = "disposed";
      observer?.disconnect(); targets.dispose(); driver.dispose();
      canvas.removeEventListener("webglcontextlost", lost); canvas.removeEventListener("gosx:lit2d:lost", lost);
      canvas.remove(); litSurfaces.delete(entry.id);
      mount.removeAttribute("data-gosx-lit2d-mounted"); mount.removeAttribute("data-gosx-lit2d-backend"); mount.removeAttribute("data-gosx-lit2d-status");
      if (!mount.childNodes.length) mount.replaceChildren(...fallback);
    },
  };
  live.handle = handle; litSurfaces.set(entry.id, live); publish();
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver(() => { if (!disposed && live.status === "ready") void queue(() => redraw()).catch(error => mount.dispatchEvent(new CustomEvent("gosx:lit2d:error", { detail: String(error) }))); });
    observer.observe(mount);
  }
  return handle;
}

registerFeature("lit2d", () => {
  const host = window as LitRuntimeWindow, previous = host.__gosx_prepare_engine_surface;
  host.__gosx_prepare_engine_surface = async (entry, mount) => {
    if (!entry.litSurface) {
      if (entry.capabilities?.includes("lit-surface")) throw new Error("lit2d: missing surface config");
      return previous?.(entry, mount);
    }
    if (!mount) throw new Error("lit2d: missing mount");
    try { return await litMount(entry, mount); }
    catch (error) { mount.setAttribute("data-gosx-lit2d-status", "failed"); throw error; }
  };
  host.__gosx_lit2d_debug = {
    surfaces: () => Array.from(litSurfaces.keys()),
    inspect(id) {
      const live = litSurfaces.get(id); if (!live) throw new Error("lit2d: unknown surface " + id);
      return { facts: live.handle.facts, config: live.handle.config, gpuBytes: live.handle.targets.bytes, status: live.status };
    },
    async capture(id, target) {
      const live = litSurfaces.get(id); if (!live) throw new Error("lit2d: unknown surface " + id);
      return Array.from(await live.handle.capture(target));
    },
  };
  return {};
});
