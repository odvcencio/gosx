// WebGPU auto exposure: center-weighted 64x64 downsampled log-luminance histogram.
// Clip the brightest and darkest 5% before adaptation; apply before tone mapping.
const WGSL_AUTO_EXPOSURE_MEASURE = `
struct ExposureParams { dt: f32, minExposure: f32, maxExposure: f32, key: f32, speedUp: f32, speedDown: f32, compensation: f32, reset: f32, luminanceScale: f32 };
struct ExposureState { exposure: f32, averageLuminance: f32, valid: f32, pad: f32 };
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: ExposureParams;
@group(0) @binding(2) var<storage, read_write> state: ExposureState;
var<workgroup> bins: array<atomic<u32>, 64>;
@compute @workgroup_size(256) fn measure(@builtin(local_invocation_index) index: u32) {
    if (index < 64u) { atomicStore(&bins[index], 0u); } workgroupBarrier();
    let size = vec2f(textureDimensions(scene));
    for (var k = 0u; k < 16u; k = k + 1u) {
        let cell = index * 16u + k; let uv = (vec2f(f32(cell % 64u), f32(cell / 64u)) + vec2f(0.5)) / 64.0;
        let px = vec2i(min(uv * size, size - vec2f(1.0))); let color = textureLoad(scene, px, 0).rgb;
        let rawLum = dot(color, vec3f(0.2126, 0.7152, 0.0722));
        let scale = max(params.luminanceScale, 0.0001);
        let lum = clamp(select(0.0001, rawLum / scale, rawLum == rawLum && abs(rawLum) < 65504.0), 0.0001, 64.0);
        let bin = u32(clamp((log2(clamp(lum, 0.0001, 64.0)) + 10.0) * 4.0, 0.0, 63.0));
        let d = uv - vec2f(0.5); let weight = u32(round(exp(-dot(d, d) * 2.2) * 1024.0));
        atomicAdd(&bins[bin], max(weight, 1u));
    }
    workgroupBarrier();
    if (index == 0u) {
        var total = 0u; for (var i = 0u; i < 64u; i = i + 1u) { total += atomicLoad(&bins[i]); }
        let low = total / 20u; let high = total - low;
        var cumulative = 0u; var kept = 0u; var logSum = 0.0;
        for (var i = 0u; i < 64u; i = i + 1u) {
            let count = atomicLoad(&bins[i]); let a = max(cumulative, low); let b = min(cumulative + count, high);
            if (b > a) { let n = b - a; kept += n; logSum += f32(n) * (-10.0 + (f32(i) + 0.5) * 0.25); }
            cumulative += count;
        }
        let average = exp2(logSum / max(f32(kept), 1.0)) * max(params.luminanceScale, 0.0001);
        let best = clamp(params.key / max(average, 0.0001) * exp2(params.compensation), params.minExposure, params.maxExposure);
        var current = state.exposure;
        if (params.reset > 0.5 || state.valid < 0.5 || !(current > 0.0)) { current = best; }
        let rate = select(params.speedDown, params.speedUp, best > current);
        state.exposure = current + (best - current) * (1.0 - exp(-max(params.dt, 0.0) * rate));
        state.averageLuminance = average; state.valid = 1.0;
    }
}`;
function wgpuExposureApplyWGSL(separate: boolean): string {
  return `
struct ExposureState { exposure: f32, averageLuminance: f32, valid: f32, pad: f32 };
@group(0) @binding(0) var<storage, read> state: ExposureState;
${separate ? "@group(0) @binding(1) var source: texture_2d<f32>;" : ""}
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
let e = state.exposure;
${separate ? "let color = textureLoad(source, vec2i(position.xy), 0); return vec4f(color.rgb * e, color.a);" : "return vec4f(e, e, e, 1.0);"}
}`;
}
// wgpuAutoExposureSettings reads the environment record the scene state
// already normalized (same defaults), or null when auto exposure is off.
function wgpuAutoExposureSettings(raw: any) {
  if (!raw || typeof raw !== "object") return null;
  var positive = function(value: any, fallback: number) { var n = Number(value); return isFinite(n) && n > 0 ? Math.min(65504, n) : fallback; };
  var paperWhite = Math.min(65504, Math.max(0.0001, positive(raw.paperWhite, 1)));
  var hdrHeadroom = Math.min(1024, Math.max(1, positive(raw.hdrHeadroom, 1)));
  var low = positive(raw.minExposure, 0.1), high = positive(raw.maxExposure, 8), comp = Number(raw.compensation);
  var minExposure = Math.min(low, high) / hdrHeadroom;
  var maxExposure = Math.max(low, high);
  var key = Math.min(65504, positive(raw.key, 0.18) * paperWhite);
  return { minExposure: minExposure, maxExposure: maxExposure, key: key,
    speedUp: positive(raw.speedUp, 3), speedDown: positive(raw.speedDown, 1), compensation: isFinite(comp) ? Math.max(-8, Math.min(8, comp)) : 0 };
}
function wgpuExposureCalibrationScale(raw: any) {
  if (!raw || typeof raw !== "object") return 1;
  var white = Number(raw.paperWhite), headroom = Number(raw.hdrHeadroom);
  white = isFinite(white) && white > 0 ? Math.min(65504, Math.max(0.0001, white)) : 1;
  headroom = isFinite(headroom) && headroom > 0 ? Math.min(1024, Math.max(1, headroom)) : 1;
  return white * headroom;
}

function wgpuCreateAutoExposure(resources: () => any) {
  var measurePipeline: any = null, applyPipeline: any = null, measureLayout: any = null, applyLayout: any = null;
  var separatePipeline: any = null, separateLayout: any = null;
  var stateBuffer: any = null, paramBuffer: any = null, staging: any = null, stagingBusy = false, disposed = false;
  var bindGroups: Record<string, { layout: any; resources: any[]; group: any }> = {}, device: any = null, paramResource: any = null, stateResource: any = null;
  var params = new Float32Array(12), lastAt = -1, frames = 0, last = { exposure: 0, averageLuminance: 0 }, previousEye: number[] | null = null, active = false;
  function bindGroup(slot: string, layout: any, resources: any[]): any {
    var cached = bindGroups[slot];
    if (cached && cached.layout === layout && cached.resources.length === resources.length && cached.resources.every((resource, i) => resource === resources[i])) return cached.group;
    return (bindGroups[slot] = { layout, resources: resources.slice(), group: device.createBindGroup({ layout, entries: resources.map((resource, binding) => ({ binding, resource })) }) }).group;
  }
  function ensure(r: any) {
    device = r.device;
    if (disposed || measurePipeline) return;
    measureLayout = r.device.createBindGroupLayout({ label: "gosx-exposure-measure", entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    ] });
    applyLayout = r.device.createBindGroupLayout({ label: "gosx-exposure-apply", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
    ] });
    measurePipeline = wgpuCreateValidatedPipeline(r.device, "compute", { label: "gosx-exposure-measure",
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [measureLayout] }),
      compute: { module: r.device.createShaderModule({ label: "exposure-measure", code: WGSL_AUTO_EXPOSURE_MEASURE }), entryPoint: "measure" } });
    var applyModule = r.device.createShaderModule({ label: "exposure-apply", code: wgpuExposureApplyWGSL(false) });
    applyPipeline = wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-exposure-apply",
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [applyLayout] }),
      vertex: { module: applyModule, entryPoint: "vertexMain" },
      fragment: { module: applyModule, entryPoint: "fragmentMain", targets: [{ format: "rgba16float", blend: {
        color: { operation: "add", srcFactor: "zero", dstFactor: "src" }, alpha: { operation: "add", srcFactor: "zero", dstFactor: "one" } } }] },
      primitive: { topology: "triangle-list" } });
    stateBuffer = r.device.createBuffer({ label: "gosx-exposure-state", size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    paramBuffer = r.device.createBuffer({ label: "gosx-exposure-params", size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    staging = r.device.createBuffer({ label: "gosx-exposure-readback", size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    paramResource = { buffer: paramBuffer }; stateResource = { buffer: stateBuffer };
  }
  function ensureSeparate(r: any) {
    if (separatePipeline) return;
    separateLayout = r.device.createBindGroupLayout({ label: "gosx-exposure-apply-separate", entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
    ] });
    var module = r.device.createShaderModule({ label: "exposure-apply-separate", code: wgpuExposureApplyWGSL(true) });
    separatePipeline = wgpuCreateValidatedPipeline(r.device, "render", { label: "gosx-exposure-apply-separate",
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [separateLayout] }),
      vertex: { module, entryPoint: "vertexMain" }, fragment: { module, entryPoint: "fragmentMain", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" } });
  }
  // A camera jump of more than 2 units is a cut: adapt at once.
  function cut(camera: any): boolean {
    var eye = [sceneNumber(camera && camera.x, 0), sceneNumber(camera && camera.y, 0), sceneNumber(camera && camera.z, 0)];
    var jumped = !previousEye || Math.hypot(eye[0] - previousEye[0], eye[1] - previousEye[1], eye[2] - previousEye[2]) > 2;
    previousEye = eye;
    return jumped;
  }
  return {
    // prepare creates the exposure pipelines with the frame's other pipelines.
    prepare: function(environment: any, postProcessing: boolean, separate = false) {
      if (postProcessing && wgpuAutoExposureSettings(environment && environment.autoExposure)) {
        var r = resources(); ensure(r);
        if (separate) ensureSeparate(r);
      }
    },
    // apply measures and adapts on the GPU, then multiplies the scene target.
    // It returns false (and does nothing) unless the scene asked for it.
    apply: function(encoder: any, environment: any, target: any, camera: any, nowMS: number): boolean {
      var settings = wgpuAutoExposureSettings(environment && environment.autoExposure);
      if (disposed || !settings || !target || !target.colorView) { active = false; lastAt = -1; return false; }
      var calibrationScale = wgpuExposureCalibrationScale(environment && environment.autoExposure);
      var r = resources();
      ensure(r);
    var separate = !!target.outputColorView;
    if (separate) ensureSeparate(r);
      var dt = lastAt < 0 || nowMS - lastAt > 250 ? 0 : (nowMS - lastAt) / 1000;
      var reset = cut(camera) || !active;
      active = true; lastAt = nowMS;
      params[0] = dt; params[1] = settings.minExposure; params[2] = settings.maxExposure; params[3] = settings.key;
      params[4] = settings.speedUp; params[5] = settings.speedDown; params[6] = settings.compensation; params[7] = reset ? 1 : 0; params[8] = calibrationScale;
      r.device.queue.writeBuffer(paramBuffer, 0, params);
      var compute = encoder.beginComputePass({ label: "gosx-exposure-measure" });
      compute.setPipeline(wgpuRequirePipeline(measurePipeline));
      compute.setBindGroup(0, bindGroup("measure", measureLayout, [target.colorView, paramResource, stateResource]));
      compute.dispatchWorkgroups(1);
      compute.end();
      var pass = encoder.beginRenderPass({ label: "gosx-exposure-apply", colorAttachments: [{ view: target.outputColorView || target.colorView, loadOp: separate ? "clear" : "load", storeOp: "store" }] });
      pass.setPipeline(wgpuRequirePipeline(separate ? separatePipeline : applyPipeline));
      pass.setBindGroup(0, bindGroup(separate ? "apply-separate" : "apply", separate ? separateLayout : applyLayout, separate ? [stateResource, target.colorView] : [stateResource]));
      pass.draw(3); pass.end(); frames += 1;
      if (!disposed && !stagingBusy && frames % 30 === 1 && staging) {
        stagingBusy = wgpuExposureScheduleReadback(r, stateBuffer, staging, encoder, function() { return disposed; }, function(e: number, l: number) { last = { exposure: e, averageLuminance: l }; }, function() { stagingBusy = false; });
      }
      return true;
    },
    stats: function() { return { autoExposure: active ? Math.round(last.exposure * 1000) / 1000 : 0, autoExposureLuminance: active ? last.averageLuminance : 0 }; },
    dispose: function() {
      disposed = true; active = false;
      wgpuExposureDrop(stateBuffer); wgpuExposureDrop(paramBuffer); stateBuffer = paramBuffer = null;
      if (!stagingBusy) wgpuExposureDrop(staging); staging = null; bindGroups = {}; paramResource = stateResource = null;
      measurePipeline = applyPipeline = measureLayout = applyLayout = separatePipeline = separateLayout = null;
    },
  };
}
function wgpuExposureDrop(b: any) { if (b) try { b.destroy(); } catch (_err) {} }
function wgpuExposureScheduleReadback(r: any, stateBuffer: any, copy: any, encoder: any, isDisposed: () => boolean, onValues: (e: number, l: number) => void, onDone: () => void): boolean {
  if (typeof copy.mapAsync !== "function") return false;
  encoder.copyBufferToBuffer(stateBuffer, 0, copy, 0, 16);
  (r.device.queue.onSubmittedWorkDone ? r.device.queue.onSubmittedWorkDone() : Promise.resolve()).then(function() {
    if (isDisposed()) { wgpuExposureDrop(copy); onDone(); return; }
    return copy.mapAsync(typeof GPUMapMode !== "undefined" ? GPUMapMode.READ : 1).then(function() {
      if (isDisposed()) { try { copy.unmap(); } catch (_err) {} wgpuExposureDrop(copy); onDone(); return; }
      var values = new Float32Array(copy.getMappedRange().slice(0));
      copy.unmap();
      onValues(values[0], values[1]);
      onDone();
    });
  }).catch(function() { if (isDisposed()) wgpuExposureDrop(copy); onDone(); });
  return true;
}
