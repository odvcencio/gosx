// Classic bridge: optics-tonemap-wgpu.mts is concatenated ahead of this file
// in bootstrap-feature-scene3d-optics.js.
declare const OPTICS_HDR_FORMAT: string;
declare const OPTICS_DISPLAY_GAMUT: any;
declare const WGSL_AGX_TONEMAP: string;
declare const WGSL_PBR_NEUTRAL_TONEMAP: string;
declare const WGSL_OPTICS_GLARE: string;
declare function createOpticsTonemapWGSL(...args: any[]): string;
declare function agxToneMap(...args: any[]): any;
declare function pbrNeutralToneMap(...args: any[]): any;
declare function toneMapOptics(...args: any[]): any;
declare function opticsTonemapParams(...args: any[]): any;
declare const OPTICS_TONEMAP_WGSL: string;
declare const OPTICS_PBR_NEUTRAL_WGSL: string;
declare const OPTICS_TONEMAP_AGX_WGSL: string;
declare const OPTICS_TONEMAP_PBR_NEUTRAL_WGSL: string;
declare const OPTICS_TONEMAP_GLARE_WGSL: string;
declare const OPTICS_TONEMAP_DEFAULTS: any;
declare function createOpticsTonemapShader(...args: any[]): string;
declare function opticsToneMap(...args: any[]): any;
declare function opticsToneMapAgx(...args: any[]): any;
declare function opticsToneMapPbrNeutral(...args: any[]): any;
declare function opticsToneMapParams(...args: any[]): any;
declare const OPTICS_OUTPUT: any;

function disposeOpticsBridgeState(state: any): void {
  for (const resource of [state?.uniformBuffer, state?.sampler, state?.vertexShader, state?.fragmentShader, state?.pipeline]) {
    try { resource?.destroy?.(); } catch (_error) {}
  }
}

const unknownOpticsCurves = new Set();
// An authored OpticsConfig.ToneMapping that names no curve draws AgX; say so once.
function reportUnknownOpticsCurve(value: any) {
  const name = String(value || "").toLowerCase().replace("_", "-");
  if (!name || name === "agx" || name === "pbr-neutral" || unknownOpticsCurves.has(name)) return;
  unknownOpticsCurves.add(name);
  console.warn(`[gosx] Optics has no tone mapping "${name}"; it draws AgX. Use "agx" or "pbr-neutral".`);
}

function renderOpticsTonemapFrame(ctx: any): any {
  const owner = ctx?.owner;
  const device = ctx?.device;
  const encoder = ctx?.encoder;
  const sourceView = ctx?.sourceView ?? ctx?.colorView;
  const outputView = ctx?.outputView ?? ctx?.hdrOutputView;
  if (!owner || !device || !encoder || typeof encoder.beginRenderPass !== "function" || !sourceView || !outputView || sourceView === outputView) return null;

  const suppliedConfig = ctx.config ?? ctx.environment?.optics ?? {};
  const rawConfig = suppliedConfig && typeof suppliedConfig === "object" ? suppliedConfig : {};
  const named = String(rawConfig.mapper ?? rawConfig.toneMapping ?? "agx").toLowerCase().replace("_", "-");
  const mapper = named === "pbr-neutral" ? "pbr-neutral" : "agx";
  reportUnknownOpticsCurve(rawConfig.toneMapping);
  const encode = rawConfig.encode === true;
  const gamut = rawConfig.gamut === "srgb" ? "srgb" : "display-p3";
  const requestedLook = rawConfig.look;
  const look = requestedLook === "punchy" || requestedLook === "golden" || requestedLook === "noir" ? requestedLook : "default";
  const frame = ctx.frame ?? {};
  const format = ctx.format ?? frame.opticsTargetFormat ?? frame.canvasFormat ?? frame.targetFormat ?? OPTICS_HDR_FORMAT ?? "rgba16float";
  const config = Object.assign({}, rawConfig, { mapper, gamut, look });
  const key = `${mapper}:${look}:${gamut}:${format}:${encode}`;
  let state = owner._gosxOpticsBridgeState;

  try {
    if (!state || state.key !== key || state.device !== device) {
      if (state) disposeOpticsBridgeState(state);
      delete owner._gosxOpticsBridgeState;
      const fragmentShader = device.createShaderModule({
        label: "gosx-optics-tonemap",
        code: createOpticsTonemapWGSL(encode ? { mapper, gamut, look, encode } : { mapper, gamut, look }),
      });
      const vertexShader = device.createShaderModule({
        label: "gosx-optics-fullscreen",
        code: "struct VertexOut { @builtin(position) position: vec4f, @location(0) uv: vec2f }; @vertex fn vertexMain(@builtin(vertex_index) i: u32) -> VertexOut { var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0)); var uv = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0)); var out: VertexOut; out.position = vec4f(p[i], 0.0, 1.0); out.uv = uv[i]; return out; }",
      });
      const pipeline = device.createRenderPipeline({
        label: "gosx-optics-tonemap-pipeline",
        layout: "auto",
        vertex: { module: vertexShader, entryPoint: "vertexMain" },
        fragment: { module: fragmentShader, entryPoint: "fragmentMain", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
      });
      state = {
        key,
        device,
        mapper,
        look,
        gamut,
        format,
        fragmentShader,
        vertexShader,
        pipeline,
        sampler: device.createSampler({ magFilter: "linear", minFilter: "linear" }),
        uniformBuffer: device.createBuffer({ label: "gosx-optics-tonemap-uniforms", size: 48, usage: 64 | 8 }),
        // Post chains rotate source views; each keeps its own bind group.
        bindGroups: new WeakMap(),
      };
      owner._gosxOpticsBridgeState = state;
    }

    device.queue.writeBuffer(state.uniformBuffer, 0, opticsTonemapParams(config));
    device.queue.writeBuffer(state.uniformBuffer, 32, new Float32Array(config.background || 4));
    let bindGroup = state.bindGroups.get(sourceView);
    if (!bindGroup) {
      bindGroup = device.createBindGroup({
        layout: state.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: sourceView },
          { binding: 1, resource: state.sampler },
          { binding: 2, resource: { buffer: state.uniformBuffer } },
        ],
      });
      state.bindGroups.set(sourceView, bindGroup);
    }
    const pass = encoder.beginRenderPass({
      label: "gosx-optics-tonemap",
      colorAttachments: [{ view: outputView, loadOp: "clear", storeOp: "store" }],
    });
    pass.setPipeline(state.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    return { rendered: true, outputView, mapper, look, gamut };
  } catch (_error) {
    return null;
  }
}

function disposeOpticsTonemap(owner: object): void {
  const state = (owner as any)?._gosxOpticsBridgeState;
  if (!state) return;
  disposeOpticsBridgeState(state);
  delete (owner as any)._gosxOpticsBridgeState;
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_optics_tonemap_api = {
    OPTICS_HDR_FORMAT,
    OPTICS_DISPLAY_GAMUT,
    WGSL_AGX_TONEMAP,
    WGSL_PBR_NEUTRAL_TONEMAP,
    WGSL_OPTICS_GLARE,
    createOpticsTonemapWGSL,
    agxToneMap,
    pbrNeutralToneMap,
    toneMapOptics,
    opticsTonemapParams,
    OPTICS_TONEMAP_WGSL,
    OPTICS_PBR_NEUTRAL_WGSL,
    OPTICS_TONEMAP_AGX_WGSL,
    OPTICS_TONEMAP_PBR_NEUTRAL_WGSL,
    OPTICS_TONEMAP_GLARE_WGSL,
    OPTICS_TONEMAP_DEFAULTS,
    createOpticsTonemapShader,
    opticsToneMap,
    opticsToneMapAgx,
    opticsToneMapPbrNeutral,
    opticsToneMapParams,
    OPTICS_OUTPUT,
    renderOpticsTonemapFrame,
    disposeOpticsTonemap,
  };
}
