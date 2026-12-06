  const WGSL_CLUSTERED_LIGHTS = `
@group(0) @binding(18) var<storage, read> lightGrid: array<u32>;
fn gosxLightSpan(pixel: vec2f, position: vec3f) -> vec2u {
    if (frame.clusteredLighting == 0u) { return vec2u(0u, min(frame.lightCount, arrayLength(&lights))); }
    let depth = max(-(frame.viewMatrix * vec4f(position, 1.0)).z, bitcast<f32>(lightGrid[5]));
    let near = bitcast<f32>(lightGrid[5]);
    var slice = depth - near;
    if (lightGrid[3] == 0u) { slice = log2(depth / near); }
    let z = u32(clamp(slice * bitcast<f32>(lightGrid[6]), 0.0, f32(lightGrid[4] - 1u)));
    let xy = min(vec2u(pixel) / lightGrid[2], vec2u(lightGrid[0] - 1u, lightGrid[1] - 1u));
    let cell = (z * lightGrid[1] + xy.y) * lightGrid[0] + xy.x;
    let span = lightGrid[8u + cell];
    if (lightGrid[7] == 0u) { return vec2u(span, lightGrid[9u + cell]); }
    let start = span & 0xfffffu;
    return vec2u(start, start + (span >> 20u));
}
fn gosxClusterLightIndex(slot: u32) -> u32 {
    let word = lightGrid[slot >> 1u];
    return (word >> ((slot & 1u) << 4u)) & 0xffffu;
}`;

  function wgpuReleaseLightGrid(gpuRes: any) {
    destroyRendererGPUResource(gpuRes.lightGridState?.cpuBuffer);
    gpuRes.lightGridState?.gpu?.dispose();
    gpuRes.lightGridState = null;
  }

  function wgpuPrepareLightGrid(renderer: any, view: any) {
    const { gpuRes, uniformState: uniform, device, telemetryState: telemetry, pipelineGuard } = renderer;
    // uploadFrameUniforms starts each view with the forward flag cleared.
    if (!view.enabled) {
      if (gpuRes.lightGridState) wgpuReleaseLightGrid(gpuRes);
      return null;
    }
    const state = gpuRes.lightGridState ||= {};
    const api = window.__gosx_scene3d_clustered_lights_api;
    if (!api) {
      if (!state.loading) {
        const load = window.__gosx_scene3d_api?.loadClusteredLights;
        state.loading = load ? "loading" : "unavailable";
        load?.().then(() => gpuRes.textureCache?._gosxGeneration?.onResourceReady?.(), () => {
          state.loading = "unavailable";
          gpuRes.textureCache?._gosxGeneration?.onResourceReady?.();
        });
      }
      return { reason: state.loading };
    }
    if (api.indexBits !== 16) return { reason: "grid-layout" };
    const count = uniform._lightCountBuf[0];
    if (count >= 16 && api.createGPU && !pipelineGuard.disabled.has("clusterGrid")) {
      const result = wgpuBuildElioLightGrid(renderer, state, api, view, count);
      if (result) return result;
    }
    return wgpuUploadCPULightGrid(uniform, device, view, telemetry, state, api);
  }

  function wgpuBuildElioLightGrid(renderer: any, state: any, api: any, view: any, count: number) {
    const { gpuRes, uniformState: uniform, device, pipelineGuard, timingState, telemetryState: telemetry } = renderer;
    try {
      state.gpu ||= api.createGPU(device, wgpuCreateValidatedPipeline, wgpuPipelineValidation);
      const result = state.gpu.build({
        ...view, count, view: uniform.scratchViewMatrix, projection: uniform.scratchProjMatrix,
        lights: gpuRes.lightStorageBuffer, frame: gpuRes.frameUniformBuffer, lightRevision: uniform._lightUpload?.revision || 0,
        timestamps: (edge: string) => gpuPassTimestampWrites(timingState, edge),
      });
      if (!result) return null;
      if (result !== state.gpuResult) {
        telemetry.clusterInputBytes = (telemetry.clusterInputBytes || 0) + result.inputBytes;
        queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-input-bytes", String(telemetry.clusterInputBytes));
        wgpuEmitGPUTiming({ source: "cluster-grid-host", builder: "elio", ms: result.buildMS, inputBytes: result.inputBytes });
        state.gpuResult = result;
      }
      state.buffer = result.buffer;
      return result;
    } catch (error) {
      state.gpu?.dispose(); state.gpu = null;
      state.buffer = null;
      pipelineGuard.fail("gosx-elio-cluster-grid", String(error));
      return null;
    }
  }

  function wgpuUploadCPULightGrid(uniform: any, device: any, view: any, telemetry: any, state: any, api: any) {
    state.build ||= api.create(16);
    const result = state.build(view.width, view.height, view.camera, uniform.scratchViewMatrix, uniform.scratchProjMatrix,
      uniform._lightDataF, uniform._lightCountBuf[0], SCENE_WEBGPU_LIGHT_FLOATS);
    if (!result.data) return result;
    if (state.result !== result) {
      if (!state.cpuBuffer || state.cpuBuffer.size < result.words * 4) {
        destroyRendererGPUResource(state.cpuBuffer);
        state.cpuBuffer = device.createBuffer({ label: "gosx-clustered-lights", size: result.data.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      }
      device.queue.writeBuffer(state.cpuBuffer, 0, result.data, 0, result.words);
      state.result = result;
      telemetry.clusterUploads = (telemetry.clusterUploads || 0) + 1;
      telemetry.clusterUploadBytes = (telemetry.clusterUploadBytes || 0) + result.words * 4;
      queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-uploads", String(telemetry.clusterUploads));
      queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-upload-bytes", String(telemetry.clusterUploadBytes));
      wgpuEmitGPUTiming({ source: "cluster-grid-host", builder: "cpu", ms: result.buildMS, inputBytes: result.words * 4 });
    }
    state.buffer = state.cpuBuffer;
    return result;
  }

  function wgpuReportLightGrid(telemetry: any, grid: any, count: number) {
    if (!grid && !telemetry.hadLightGrid) return;
    telemetry.hadLightGrid = Boolean(grid);
    const builder = grid?.builder || (grid?.data ? "cpu" : "");
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-clustering", builder ? "clustered" : "forward");
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-builder", builder);
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-reason", grid?.reason || "");
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-count", String(count));
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-count", String(grid?.cells || 0));
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-mean", grid?.data ? (grid.references / grid.cells).toFixed(2) : "");
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-max", grid?.data ? String(grid.max) : "");
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-bytes", String((grid?.words || 0) * 4));
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-build-ms", (grid?.buildMS || 0).toFixed(3));
    if (builder) { telemetry.clusteredFrames = (telemetry.clusteredFrames || 0) + 1; telemetry.clusteredLightCount = count; }
    else { telemetry.clusteredLightCount = 0; if (grid) telemetry.clusterFallbackFrames = (telemetry.clusterFallbackFrames || 0) + 1; }
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-frames", String(telemetry.clusteredFrames || 0));
    queueWebGPUAttribute(telemetry, "data-gosx-scene3d-light-cluster-fallback-frames", String(telemetry.clusterFallbackFrames || 0));
  }

  function wgpuUpdateLightGrid(renderer: any, enabled: boolean, width: number, height: number, camera: any, encoder: any) {
    const { gpuRes, uniformState, device, telemetryState } = renderer;
    if (!enabled && !gpuRes.lightGridState) return;
    const grid = wgpuPrepareLightGrid(renderer, { enabled, width, height, camera, encoder });
    if (grid?.data || grid?.builder === "elio") {
      uniformState._frameUniformU[39] = 1;
      device.queue.writeBuffer(gpuRes.frameUniformBuffer, 156, uniformState._frameUniformU, 39, 1);
    }
    wgpuReportLightGrid(telemetryState, grid, uniformState._lightCountBuf[0]);
  }
