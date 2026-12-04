type CaptureCamera = Record<string, number>;
interface CaptureHandle {
  getFrameStats(): {completeFrames: number; width: number; height: number; failedResources: number; pendingResources: number};
  getCamera(): CaptureCamera;
  getAnimationClock(): {pending: boolean; paused: boolean; timeSeconds: number};
  setAnimationClock(clock: {timeSeconds: number; paused: boolean}): void;
  applyCommands(commands: {kind: number; data: object}[]): Promise<void>;
  __gosxClipFrameStats?: {accepted: number};
}
interface CaptureMount extends HTMLElement {
  __gosxScene3DHandle: CaptureHandle;
  __gosxScene3DWebGPUStats?: Record<string, number>;
}
interface CaptureGallery extends HTMLElement {
  sampleExhibits(time: number): {applied: boolean; pending: boolean};
}
type CaptureRegion = {x: number; y: number; w: number; h: number; stride: number; depth?: boolean};
type CaptureFrame = {at: number; regions: CaptureRegion[]; still?: boolean};
type CaptureReader = (texture: GPUTexture, consume: (rgba: Uint8Array<ArrayBuffer>, eye: Float32Array<ArrayBuffer> | null) => void) => Promise<void>;
interface CaptureTarget {
  config: {device: GPUDevice; format: string};
  configure(config: CaptureTarget["config"]): void;
  unconfigure(): void;
  getCurrentTexture(): GPUTexture;
}
interface CaptureMovie {
  ready(): Promise<void>;
  encode(rgba: Uint8Array<ArrayBuffer>, index: number, fps: number): void;
  finish(expected: number): Promise<Uint8Array<ArrayBuffer>>;
}
interface CaptureBatch {parts: BlobPart[]; frames: unknown[]; proof: unknown}
interface CaptureState {
  mount: CaptureMount; gallery: CaptureGallery; handle: CaptureHandle;
  target: CaptureTarget; plan: unknown; camera: CaptureCamera; scale: number;
  expectedRender: number[]; read?: CaptureReader; movie?: CaptureMovie;
  retained?: (CaptureBatch | null)[]; gpuError?: string;
}
interface Window {
  __gosx_scene3d_api: {
    SCENE_GPU_DRIVEN_HIZ_DOWNSAMPLE_WGSL: string;
    SCENE_GPU_DRIVEN_HIZ_SEED_MS_WGSL: string;
    SCENE_GPU_DRIVEN_HIZ_SEED_WGSL: string;
    sceneGPUDrivenHiZLevels(width: number, height: number): {total: number; levels: {width: number; height: number; offset: number}[]};
    sceneGPUDrivenPackHiZ(width: number, height: number, levels: {width: number; height: number; offset: number}[]): ArrayBufferView;
    timeline: {sample(plan: unknown, time: number): {data: CaptureCamera}[]};
  };
  __gosx: {scene3d: {playTimeline(handle: CaptureHandle, plan: unknown): Promise<{finished: Promise<void>; duration: number}>}};
  __museumReferenceSetup: (scale: number, upscale: boolean, vendor: string, movie: boolean, duration: number) => Promise<unknown>;
  __museumReferenceSequence: (requests: CaptureFrame[][], fps: number) => Promise<void>;
  __museumReferencePack: (index: number) => Promise<unknown>;
  __museumReferenceBatch: (request: CaptureFrame[], fps: number) => Promise<unknown>;
  __museumReferenceMovie: (expected: number) => Promise<number>;
  __museumReferenceData: (start: number, end: number) => string;
}
// Uint8Array.toBase64 is newer than the runtime's ES2022 type library.
interface Uint8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> { toBase64(): string }

(() => {
  const width = 1920, height = 1080, pixels = width * height;
  const targets = new WeakMap<HTMLCanvasElement, CaptureTarget>(), views = new WeakMap<GPUTextureView, GPUTexture>();
  const canvasContext = HTMLCanvasElement.prototype.getContext;
  const createView = GPUTexture.prototype.createView;
  const beginRender = GPUCommandEncoder.prototype.beginRenderPass;
  let mainDepth: GPUTextureView, mainFrames = 0, temporal: {history: boolean; jitter: number[]}, temporalFrames = 0;

  GPUTexture.prototype.createView = function(...args) {
    const view = createView.apply(this, args);
    views.set(view, this);
    return view;
  };
  GPUCommandEncoder.prototype.beginRenderPass = function(desc) {
    const depth = desc.depthStencilAttachment;
    const texture = views.get(depth?.view!);
    if (capture && texture && depth!.depthLoadOp === 'clear' && depth!.depthStoreOp === 'store' && desc.colorAttachments[0]?.loadOp === 'clear' &&
        texture.width === capture.expectedRender[0] && texture.height === capture.expectedRender[1]) {
      mainDepth = depth!.view;
      mainFrames++;
    }
    return beginRender.call(this, desc);
  };
  HTMLCanvasElement.prototype.getContext = function(this: HTMLCanvasElement, kind: string, ...args: unknown[]) {
    if (kind !== 'webgpu') return (canvasContext as (this: HTMLCanvasElement, kind: string, ...args: unknown[]) => RenderingContext | null).call(this, kind, ...args);
    if (!targets.has(this)) {
      const canvas = this;
      let texture: GPUTexture | null | undefined;
      targets.set(canvas, {
        configure(config: CaptureTarget["config"]) { this.config = config; this.unconfigure(); },
        unconfigure() { texture?.destroy(); texture = null; },
        getCurrentTexture() {
          if (texture?.width !== canvas.width || texture.height !== canvas.height) {
            this.unconfigure();
            texture = this.config.device.createTexture({size: [canvas.width, canvas.height], format: this.config.format,
              usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING});
          }
          return texture;
        },
      } as CaptureTarget);
    }
    return targets.get(this);
  } as typeof canvasContext;
  const writeBuffer = GPUQueue.prototype.writeBuffer;
  GPUQueue.prototype.writeBuffer = function(buffer, offset, data, ...rest) {
    if (buffer.label === 'gosx-taa-params') {
      temporal = {history: !!(data as Float32Array)[50], jitter: [(data as Float32Array)[52], (data as Float32Array)[53]]};
      temporalFrames++;
    }
    return writeBuffer.call(this, buffer, offset, data, ...rest);
  };

  // Read the presentation color without browser compositing. Reference color
  // is averaged in display-linear light. Foreground depth uses the nearest tap.
  async function makeReader(device: GPUDevice, scale: number, camera: CaptureCamera): Promise<CaptureReader> {
    const reference = scale > 1;
    const code = `
      @group(0) @binding(0) var color: texture_2d<f32>;
      @group(0) @binding(1) var<storage, read_write> rgba: array<u32>;
      ${reference ? `@group(0) @binding(2) var depth: texture_depth_2d;
      @group(0) @binding(3) var<storage, read_write> eye: array<f32>;` : ''}
      fn linear(c: vec3f) -> vec3f {
        return select(c / 12.92, pow((c + 0.055) / 1.055, vec3f(2.4)), c > vec3f(0.04045));
      }
      fn srgb(c: vec3f) -> vec3f {
        return select(12.92 * c, 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c > vec3f(0.0031308));
      }
      @compute @workgroup_size(8, 8) fn capture(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= ${width}u || id.y >= ${height}u) { return; }
        let idx = id.y * ${width}u + id.x;
        let p = vec2i(id.xy);
        ${reference ? `var sum = vec3f(0.0);
        var closest = 1.0;
        for (var y = 0; y < ${scale}; y++) {
          for (var x = 0; x < ${scale}; x++) {
            let q = p * ${scale} + vec2i(x, y);
            sum += linear(textureLoad(color, q, 0).rgb);
            closest = min(closest, textureLoad(depth, q, 0));
          }
        }
        rgba[idx] = pack4x8unorm(vec4f(srgb(sum / ${scale * scale}.0), 1.0));
        let near = ${Number(camera.near).toPrecision(9)};
        let far = ${Number(camera.far).toPrecision(9)};
        eye[idx] = near * far / (far - closest * (far - near));` :
        'rgba[idx] = pack4x8unorm(vec4f(textureLoad(color, p, 0).rgb, 1.0));'}
      }`;
    const shader = device.createShaderModule({label: 'museum-reference-readback', code});
    const problems = (await shader.getCompilationInfo()).messages.filter(m => m.type === 'error');
    if (problems.length) throw Error(problems.map(m => m.message).join('\n'));
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module: shader, entryPoint: 'capture'}});
    const size = pixels * 4;
    const storage = () => device.createBuffer({size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
    const colorOutput = storage(), depthOutput = reference ? storage() : null;
    const readable = device.createBuffer({size: size * (reference ? 2 : 1), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    return async (texture: GPUTexture, consume: Parameters<CaptureReader>[1]) => {
      const entries: GPUBindGroupEntry[] = [{binding: 0, resource: texture.createView()}, {binding: 1, resource: {buffer: colorOutput}}];
      if (reference) entries.push({binding: 2, resource: mainDepth}, {binding: 3, resource: {buffer: depthOutput!}});
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries}));
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      pass.end();
      encoder.copyBufferToBuffer(colorOutput, 0, readable, 0, size);
      if (reference) encoder.copyBufferToBuffer(depthOutput!, 0, readable, size, size);
      device.queue.submit([encoder.finish()]);
      await readable.mapAsync(GPUMapMode.READ);
      try {
        const mapped = readable.getMappedRange();
        return consume(new Uint8Array(mapped, 0, size), reference ? new Float32Array(mapped, size, pixels) : null);
      } finally { readable.unmap(); }
    };
  }

  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const readStats = (mount: CaptureMount) => mount.__gosxScene3DWebGPUStats || {};
  let capture: CaptureState, binary: Uint8Array<ArrayBuffer>;

  function proof() {
    const {mount, handle} = capture;
    const stats = readStats(mount);
    return {truth: JSON.parse(mount.dataset.gosxScene3dRenderBackendTruth!), frames: handle.getFrameStats(),
      lights: Number(mount.dataset.gosxScene3dLightCount), clustering: mount.dataset.gosxScene3dLightClustering,
      probes: Number(mount.dataset.gosxScene3dProbesActive), msaa: Number(mount.dataset.gosxScene3dWebgpuSampleCount),
      taa: stats.taaActive || 0, taaRender: [stats.taaRenderWidth, stats.taaRenderHeight],
      taaOutput: [stats.taaOutputWidth, stats.taaOutputHeight], jitterPhases: stats.taaJitterPhases || 0,
      autoExposure: stats.autoExposure,
      skinnedMeshes: stats.skinnedMeshObjects || 0, clipFrames: handle.__gosxClipFrameStats?.accepted || 0,
      resources: performance.getEntriesByType('resource').filter(r => (r as PerformanceResourceTiming).responseStatus === 200).map(r => new URL(r.name).pathname)};
  }

  async function draw(time: number) {
    const {handle, plan, camera, gallery, scale} = capture;
    const pose = window.__gosx_scene3d_api.timeline.sample(plan, time)[0].data;
    const complete = handle.getFrameStats().completeFrames, prevMain = mainFrames, prevTemporal = temporalFrames;
    await handle.applyCommands([{kind: 5, data: {...camera, ...pose}}]);
    const receipt = gallery.sampleExhibits(time);
    handle.setAnimationClock({timeSeconds: time, paused: true});
    for (let n = 0; n < 120 && handle.getAnimationClock().pending; n++) await nextFrame();
    const actual = handle.getCamera(), clock = handle.getAnimationClock();
    if (!receipt?.applied || receipt.pending || clock.pending || !clock.paused || clock.timeSeconds !== time ||
        handle.getFrameStats().completeFrames !== complete + 1 || mainFrames !== prevMain + 1 ||
        temporalFrames !== prevTemporal + Number(scale === 1) ||
        !Object.keys(pose).every(k => Math.abs(pose[k] - actual[k]) < 1e-6)) {
      throw Error('unmatched museum step ' + JSON.stringify({time, clock, mainFrames, prevMain, temporalFrames, prevTemporal, pose, actual, receipt}));
    }
    return {time, pose, ...(scale === 1 ? temporal : {})};
  }

  window.__museumReferenceSetup = async (scale, upscale, vendor, movie, duration) => {
    const mount = document.querySelector<CaptureMount>('[data-gosx-scene3d-mounted]')!;
    const handle = mount.__gosxScene3DHandle;
    const gallery = document.querySelector<CaptureGallery>('#bench3d-gallery')!;
    const plan = JSON.parse(gallery.dataset.timeline!);
    const target = targets.get(mount.querySelector('canvas')!);
    if (!target || !gallery.sampleExhibits || typeof GPUTexture === 'undefined') throw Error('museum stress mode did not mount on WebGPU');
    target.config.device.addEventListener('uncapturederror', e => { capture.gpuError = e.error.message; });
    const camera = {fov: 54, near: .08, far: 164, rotationZ: 0, transitionMS: 0};
    const expectedRender = upscale ? [1280, 720] : [width * scale, height * scale];
    capture = {mount, gallery, handle, target, plan, camera, scale, expectedRender} as CaptureState;
    // The gallery honors reduced motion. Load its timeline sampler without
    // leaving an autonomous playback active during the stepped take.
    const timeline = await window.__gosx.scene3d.playTimeline(handle, plan);
    await timeline.finished;
    await handle.applyCommands([{kind: 13, data: {autoExposure: null}}]);
    handle.setAnimationClock({timeSeconds: 0, paused: true});
    await nextFrame();
    await nextFrame();
    capture.read = await makeReader(target.config.device, scale, camera);
    if (movie) capture.movie = await makeMovie();
    const p = proof();
    if (timeline.duration !== duration || p.truth.backend !== 'webgpu' || (vendor && p.truth.adapterInfo.vendor !== vendor) ||
        p.truth.deviceLost || p.truth.shaderDiagnostics.errors || p.frames.failedResources || p.frames.pendingResources ||
        p.frames.width !== width * scale || p.frames.height !== height * scale || p.lights !== 174 || p.clustering !== 'clustered' ||
        p.probes !== 2 || p.msaa !== 1 || p.skinnedMeshes < 6 || p.taa !== Number(scale === 1) || p.autoExposure !== 0 ||
        (scale === 1 && ([...p.taaRender, ...p.taaOutput].join() !== [...expectedRender, width, height].join() ||
          p.jitterPhases !== (upscale ? 18 : 8)))) throw Error('unexpected museum setup ' + JSON.stringify(p));
    if (scale === 1) {
      let aligned = false;
      for (let i = 0; i < p.jitterPhases * 2; i++) {
        const step = await draw(0);
        if (step.history && step.jitter![0] === 0 && step.jitter![1] > 0) { aligned = true; break; }
      }
      if (!aligned) throw Error('could not align TAA jitter');
      for (let i = 0; i < 72; i++) await draw(0);
    }
    return p;
  };

  function measure(rgba: Uint8Array<ArrayBuffer>, eye: Float32Array<ArrayBuffer> | null, region: CaptureRegion): BlobPart[] {
    const {x, y, w, h, stride} = region;
    const luma = new Uint8Array(w * h);
    const depth = eye && region.depth ? new Float32Array(luma.length) : null;
    let i = 0;
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++, i++) {
        const p = (y + row * stride) * width + x + col * stride;
        luma[i] = (54 * rgba[p * 4] + 183 * rgba[p * 4 + 1] + 19 * rgba[p * 4 + 2] + 128) >> 8;
        if (depth) depth[i] = eye![p];
      }
    }
    return depth ? [luma, new Uint8Array(depth.buffer)] : [luma];
  }

  function checkColor(rgba: Uint8Array, eye: Float32Array | null, at: number) {
    let darkest = 255, brightest = 0;
    for (let p = 0; p < pixels; p += 113) {
      const color = (rgba[p * 4] + rgba[p * 4 + 1] + rgba[p * 4 + 2]) / 3;
      darkest = Math.min(darkest, color);
      brightest = Math.max(brightest, color);
      if (eye && !(eye[p] > 0 && eye[p] < 165)) throw Error('invalid depth at frame ' + at);
    }
    if (brightest - darkest < 25 || brightest < 40) throw Error('empty color at frame ' + at);
  }

  async function makeMovie() {
    const config: VideoEncoderConfig = {codec: 'avc1.42002A', width, height, bitrate: 18000000, framerate: 60,
      latencyMode: 'quality', avc: {format: 'annexb'}};
    if (!(await VideoEncoder.isConfigSupported(config)).supported) throw Error('1080p H.264 WebCodecs encoding is unavailable');
    const chunks: Uint8Array<ArrayBuffer>[] = [], timestamps = new Set<number>();
    let failure: DOMException | undefined;
    const encoder = new VideoEncoder({output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      chunks.push(bytes);
      timestamps.add(chunk.timestamp);
    }, error(error) { failure = error; }});
    encoder.configure(config);
    return {
      async ready() {
        while (!failure && encoder.encodeQueueSize > 4) await nextFrame();
        if (failure) throw failure;
      },
      encode(rgba: Uint8Array<ArrayBuffer>, index: number, fps: number) {
        const frame = new VideoFrame(rgba, {format: 'RGBA', codedWidth: width, codedHeight: height,
          timestamp: Math.round(index * 1e6 / fps), duration: Math.round(1e6 / fps),
          colorSpace: {primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true}});
        try { encoder.encode(frame, {keyFrame: index % fps === 0}); } finally { frame.close(); }
      },
      async finish(expected: number) {
        await encoder.flush();
        encoder.close();
        if (failure) throw failure;
        if (chunks.length !== expected || timestamps.size !== expected) throw Error('video encoder dropped or duplicated frames');
        return new Uint8Array(await new Blob(chunks).arrayBuffer());
      },
    };
  }

  async function recordBatch(request: CaptureFrame[], fps: number, continuous: boolean): Promise<CaptureBatch> {
    const {scale, target, read, movie} = capture;
    const parts: BlobPart[] = [], frames: unknown[] = [];
    for (const {at, regions, still} of request) {
      const record = movie && at >= 12 * fps;
      if (scale > 1 && !still && !regions.length && !record) continue;
      if (record) await movie!.ready();
      const step = await draw(at / fps);
      if (continuous && step.history !== ![12, 14, 16].some(cut => at === cut * fps)) {
        throw Error('unexpected TAA history state at frame ' + at + ': ' + step.history);
      }
      frames.push({at, ...step});
      if (!still && !regions.length && !record) continue;
      const texture = target.getCurrentTexture();
      if (texture.width !== width * scale || texture.height !== height * scale || capture.gpuError) throw Error(capture.gpuError || 'presentation size changed');
      await read!(texture, (rgba, eye) => {
        checkColor(rgba, eye, at);
        for (const region of regions) parts.push(...measure(rgba, eye, region));
        if (still) parts.push(rgba.slice());
        if (record) movie!.encode(rgba, at - 12 * fps, fps);
      });
    }
    return {parts, frames, proof: proof()};
  }

  async function pack({parts, frames, proof}: CaptureBatch) {
    binary = new Uint8Array(await new Response(new Blob(parts).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    return {frames, bytes: binary.length, proof};
  }

  // Finish the candidate take before compression or CDP transfer. A long
  // pause between steps otherwise invalidates the renderer's TAA history.
  window.__museumReferenceSequence = async (requests, fps) => {
    capture.retained = [];
    for (const request of requests) capture.retained!.push(await recordBatch(request, fps, true));
  };
  window.__museumReferencePack = i => {
    const batch = capture.retained![i];
    capture.retained![i] = null;
    return pack(batch!);
  };
  window.__museumReferenceBatch = async (request, fps) => pack(await recordBatch(request, fps, false));
  window.__museumReferenceMovie = async expected => {
    binary = await capture.movie!.finish(expected);
    return binary.length;
  };
  window.__museumReferenceData = (start, end) => binary.subarray(start, end).toBase64();
})();
