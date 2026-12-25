  // Buffers, bind group layouts and render pipelines of the WebGPU renderer.
  // Buffer / Uniform Helpers

  // Align a byte count up to the specified alignment (typically 256 for uniform buffers).
  function wgpuAlignUp(size: any, alignment: any) {
    return Math.ceil(size / alignment) * alignment;
  }

  // Create a GPU buffer with the given usage flags and initial data (or size).
  function wgpuCreateBuffer(device: any, usage: any, dataOrSize: any) {
    var mapped = typeof dataOrSize !== "number";
    var buffer = device.createBuffer({ size: wgpuAlignUp(Math.max(mapped ? dataOrSize.byteLength : dataOrSize, 4), 4), usage, mappedAtCreation: mapped });
    if (mapped) { new dataOrSize.constructor(buffer.getMappedRange()).set(dataOrSize); buffer.unmap(); }
    return buffer;
  }

  // Frustum extraction uses the depth-remapped WebGPU projection (near = R2).
  // Pipeline depth state: `depth` is the depth-write boolean, or "always" / "bias" / "bias:<slope>:<units>" for an overlay object (never writes depth).
  function wgpuDepthStencil(depth: any) { var bias: any = depth === "bias" ? sceneOverlayBias() : (typeof depth === "string" && depth.indexOf("bias:") === 0 ? { slope: +depth.slice(5).split(":")[0], units: +depth.slice(5).split(":")[1] } : null);
    return { format: "depth24plus", depthWriteEnabled: Boolean(depth) && !bias && depth !== "always", depthCompare: depth === "always" ? "always" : "less-equal", ...(bias && { depthBias: bias.units, depthBiasSlopeScale: bias.slope }) }; }
  function wgpuPipelineKey(shaderVariant: any, blendMode: any, depthWrite: any, targetFormat: any, depthFormat: any, sampleCount: any) {
    return shaderVariant + "|" + blendMode + "|" + (depthWrite === "always" || depthWrite === "bias" || (typeof depthWrite === "string" && depthWrite.indexOf("bias:") === 0) ? depthWrite : depthWrite ? "1" : "0") + "|" + targetFormat + "|" + (depthFormat || "") + "|" + Math.max(1, Math.floor(sampleCount || 1));
  }

  // Bind Group Layout Definitions
  function wgpuCreateFrameBindGroupLayout(device: any, label = "gosx-frame") {
    const F = GPUShaderStage.FRAGMENT, b = (binding: number, extra: any, visibility: number = F) => Object.assign({ binding, visibility }, extra);
    const entries: any[] = [
      b(0, { buffer: { type: "uniform" } }, GPUShaderStage.VERTEX | F), b(1, { buffer: { type: "read-only-storage" } }),
      b(2, { buffer: { type: "uniform" } }), b(3, { buffer: { type: "uniform" } }),
      b(4, { texture: { sampleType: "depth", viewDimension: "2d-array" } }), b(5, { sampler: { type: "comparison" } }),
      b(6, { texture: { sampleType: "depth", viewDimension: "2d-array" } }), b(7, { sampler: { type: "comparison" } }),
      b(8, { buffer: { type: "uniform" } }), b(9, { texture: { sampleType: "float", viewDimension: "cube-array" } }),
      b(10, { texture: { sampleType: "float", viewDimension: "cube-array" } }), b(11, { texture: { sampleType: "float", viewDimension: "2d" } }), b(12, { sampler: { type: "filtering" } }),
    ];
    if (label !== "gosx-frame-lean") entries.push(b(13, { texture: { sampleType: "float", viewDimension: "2d" } }), b(14, { sampler: { type: "filtering" } }));
    if (label === "gosx-frame") entries.push(b(15, { texture: {} }), b(16, { sampler: {} }));
    entries.push(b(17, { buffer: { type: "uniform" } }), b(18, { buffer: { type: "read-only-storage" } }), b(19, { buffer: { type: "uniform" } }), b(20, { buffer: { type: "read-only-storage" } }));
    return device.createBindGroupLayout({ label, entries });
  }
  function wgpuCreateMaterialBindGroupLayout(device: any, models = false, maxPairs = 9, compact = false) {
    var entries: any[] = [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }];
    for (var binding = 1; binding < 1 + maxPairs * 2; binding += 2) entries.push(
      { binding: binding, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: binding + 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} });
    if (models) entries.push({ binding: 19, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
      buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SCENE_WEBGPU_CUTAWAY_SLOT_BYTES } });
    entries.push({ binding: 22, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage", minBindingSize: 8 } });
    return device.createBindGroupLayout({ label: "gosx-material", entries: compact ? entries.filter(e => e.binding !== 13 && e.binding !== 14) : entries });
  }
  function wgpuLeanPBRFragmentWGSL(src: string): string {
    return wgpuPBRWithoutScreenTransmission(src.replace(WGSL_PBR_LOBE_MAP, WGSL_PBR_NO_LOBE_MAP)).split("\n").filter((l: string) => !/@group\((0\) @binding\(1[34]|1\) @binding\(1[3-8])\)/.test(l)).join("\n")
      .replace(/textureSample\((specularIntensity|specularColor|thickness)Tex[^)]*\)\.(a|rgb|g)/g, (_, _n, sw) => sw === "rgb" ? "vec3f(1.0)" : "1.0")
      .replace(/textureSampleLevel\(envMapTex,[^,]+,\s*envEquirectUV\([^)]*\),\s*[^)]*\)\.rgb/g, "vec3f(0.0)");
  }
  function wgpuBundleNeedsFullLayouts(bundle: any, pipeState: any): boolean {
    if (pipeState.wboitActive || bundle?.transmission || bundle?.environment?.transmission || bundle?.environment?.envMap) return true;
    var mats = Array.isArray(bundle?.materials) ? bundle.materials : [];
    for (var i = 0; i < mats.length; i++) {
      var m = mats[i];
      if (m && (m.specularIntensityMap || m.specularColorMap || m.thicknessMap || m.transmission > 0 || m.detail || m.customFragmentWGSL || m.shaderBackend || m.envMap ||
        wgpuHasLobeMaps(m) || m.textureDescriptors?.specularIntensity || m.textureDescriptors?.specularColor || m.textureDescriptors?.thickness ||
        ((m.heightMap || m.textureDescriptors?.height) && m.parallaxScale > 0 && sceneReliefBindings(m, WGPU_SURFACE_SLOTS, true)?.source === 7))) return true;
    }
    return false;
  }
  function wgpuBGL(device: any, label: string, defs: any[]) {
    return device.createBindGroupLayout({ label, entries: defs.map(([extra, vis]: any, binding: number) => Object.assign({ binding, visibility: vis === 1 ? GPUShaderStage.VERTEX : (vis === 3 ? (GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT) : (vis === 4 ? GPUShaderStage.COMPUTE : GPUShaderStage.FRAGMENT)) }, extra)) });
  }
  const _uB = { buffer: { type: "uniform" } }, _fT = { texture: { sampleType: "float" } }, _s = { sampler: {} };
  function wgpuCreatePointsBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-points", [[_uB, 3], [{ buffer: { type: "read-only-storage" } }, 1]]); }
  function wgpuCreatePointsUniformBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-points-uniform", [[_uB, 3]]); }
  function wgpuCreateShadowBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-shadow-frame", [[{ buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 64 } }, 1]]); }
  function wgpuCreatePostBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-post", [[_fT], [_s]]); }
  function wgpuCreatePostWithParamsBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-post-params", [[_fT], [_s], [_uB]]); }
  function wgpuCreateBloomCompositeBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-bloom-composite", [[_fT], [_s], [_fT], [_s], [_uB]]); }
  function wgpuCreateSSAOBindGroupLayout(device: any) { return wgpuBGL(device, "gosx-ssao", [[_fT], [_s], [{ texture: { sampleType: "depth" } }], [_uB]]); }
  const wgpuVBL = (...defs: [number, string][]) => defs.map(([arrayStride, format], shaderLocation) => ({ arrayStride, stepMode: "vertex", attributes: [{ format, offset: 0, shaderLocation }] }));
  const _wgpuMat4Attrs = [0, 16, 32, 48].map((offset, i) => ({ format: "float32x4", offset, shaderLocation: 4 + i }));
  var WGPU_PBR_VERTEX_LAYOUT = wgpuVBL([12, "float32x3"], [12, "float32x3"], [8, "float32x2"], [16, "float32x4"]);
  var WGPU_PBR_INSTANCED_VERTEX_LAYOUT = WGPU_PBR_VERTEX_LAYOUT.concat([
    { arrayStride: 64, stepMode: "instance", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 4 }, { format: "float32x4", offset: 16, shaderLocation: 5 }, { format: "float32x4", offset: 32, shaderLocation: 6 }, { format: "float32x4", offset: 48, shaderLocation: 7 }] },
    { arrayStride: 16, stepMode: "instance", attributes: [{ format: "float32x4", offset: 0, shaderLocation: 8 }] },
  ]);
  var WGPU_PBR_INSTANCED_CULL_VERTEX_LAYOUT = WGPU_PBR_VERTEX_LAYOUT.concat([
    { arrayStride: 80, stepMode: "instance", attributes: _wgpuMat4Attrs.concat([{ format: "uint32x4", offset: 64, shaderLocation: 8 }]) },
  ]);
  var WGPU_SHADOW_VERTEX_LAYOUT = wgpuVBL([12, "float32x3"]);
  var WGPU_SHADOW_INSTANCED_VERTEX_LAYOUT = WGPU_SHADOW_VERTEX_LAYOUT.concat([{ arrayStride: 64, stepMode: "instance", attributes: _wgpuMat4Attrs }]);
  var WGPU_SCENE_COLOR_VERTEX_LAYOUT = wgpuVBL([12, "float32x3"], [16, "float32x4"], [12, "float32x3"]);
  var WGPU_SURFACE_VERTEX_LAYOUT = wgpuVBL([12, "float32x3"], [8, "float32x2"]);
  var WGPU_THICK_LINE_VERTEX_LAYOUT = wgpuVBL([12, "float32x3"], [12, "float32x3"], [16, "float32x4"], [16, "float32x4"], [4, "float32"], [4, "float32"], [4, "float32"], [8, "float32x2"]);
  var WGPU_POINTS_INSTANCE_VERTEX_LAYOUT = [
    { arrayStride: 32, stepMode: "instance", attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }, { format: "float32", offset: 12, shaderLocation: 1 }, { format: "float32x4", offset: 16, shaderLocation: 2 }] },
  ];
  function wgpuBlendState(mode: any) {
    if (mode !== "alpha" && mode !== "additive") return undefined;
    var dstFactor = mode === "alpha" ? "one-minus-src-alpha" : "one";
    return { color: { srcFactor: "src-alpha", dstFactor, operation: "add" }, alpha: { srcFactor: "one", dstFactor, operation: "add" } };
  }
  function wgpuPBRCullMode(blendMode: any, targetFormat: any): any {
    var ds = typeof targetFormat === "object" && targetFormat && targetFormat.doubleSided === true;
    return ds ? "none" : "back";
  }
  function wgpuPBRFragmentStage(fragmentModule: any, targetFormat: any, blendMode: any, cullMode: any) {
    if (typeof targetFormat === "object" && targetFormat) {
      if (targetFormat.wboit === true) {
        var wboitStage: any = { module: fragmentModule, entryPoint: cullMode === "none" ? "fragmentMainWBOITDoubleSided" : "fragmentMainWBOIT", targets: targetFormat.targets };
        if (targetFormat.wboitParams) wboitStage.constants = { GOSX_WBOIT_WEIGHT_POWER: targetFormat.wboitParams.weightPower, GOSX_WBOIT_DEPTH_SCALE: targetFormat.wboitParams.depthScale };
        return wboitStage;
      }
      if (targetFormat.sssMask === true && targetFormat.diffuseAlbedo === true) return { module: fragmentModule, entryPoint: cullMode === "none" ? "fragmentMainNormalSSSAlbedoDoubleSided" : "fragmentMainNormalSSSAlbedo", targets: [{ format: "rgba16float" }, { format: "rgba8unorm" }, { format: "rgba16float" }] };
      if (targetFormat.sssMask === true) return { module: fragmentModule, entryPoint: cullMode === "none" ? "fragmentMainNormalSSSDoubleSided" : "fragmentMainNormalSSS", targets: [{ format: "rgba16float" }, { format: "rgba8unorm" }] };
      if (targetFormat.diffuseAlbedo === true) return { module: fragmentModule, entryPoint: cullMode === "none" ? "fragmentMainNormalAlbedoDoubleSided" : "fragmentMainNormalAlbedo", targets: [{ format: "rgba16float" }, { format: "rgba16float" }] };
      if (targetFormat.normalRoughness === true) return { module: fragmentModule, entryPoint: cullMode === "none" ? "fragmentMainNormalRoughnessDoubleSided" : "fragmentMainNormalRoughness", targets: [{ format: "rgba16float" }] };
      if (targetFormat.mrt === true) return { module: fragmentModule, entryPoint: cullMode === "none" ? "fragmentMainMRTDoubleSided" : "fragmentMainMRT", targets: targetFormat.targets };
    }
    var frag = sceneWebGPUColorFragment(fragmentModule, targetFormat, wgpuBlendState(blendMode));
    if (cullMode === "none" && typeof targetFormat === "object" && targetFormat && targetFormat.pbrShader) {
      frag.entryPoint = frag.entryPoint + "DoubleSided";
    }
    return frag;
  }
  function wgpuRenderPipe(device: any, label: string, layout: any, vertex: any, fragment: any, primitive: any, depthWrite: boolean, sampleCount?: number) {
    var desc: any = { label, layout, vertex, primitive, depthStencil: { format: "depth24plus", depthWriteEnabled: depthWrite, depthCompare: "less-equal" } };
    if (fragment) desc.fragment = fragment;
    if (sampleCount) desc.multisample = { count: Math.max(1, Math.floor(sampleCount || 1)) };
    return wgpuCreateValidatedPipeline(device, "render", desc);
  }
  function wgpuVertexStage(module: any, buffers: any) { return { module, entryPoint: "vertexMain", buffers }; }
  function wgpuSimpleFragment(module: any, format: any, blend: string) { return { module, entryPoint: "fragmentMain", targets: [{ format, blend: wgpuBlendState(blend) }] }; }
  function wgpuCreatePBRPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, blendMode: any, depthWrite: any, targetFormat: any, signedSampleCount: any) {
    var cullMode = wgpuPBRCullMode(blendMode, targetFormat), instance = targetFormat.instance, variant = targetFormat.variant;
    var buffers = instance === "instanced-cull" ? WGPU_PBR_INSTANCED_CULL_VERTEX_LAYOUT :
      instance ? WGPU_PBR_INSTANCED_VERTEX_LAYOUT : vertexModule.gosxVertexLayout || WGPU_PBR_VERTEX_LAYOUT;
    var fragment = wgpuPBRFragmentStage(fragmentModule, targetFormat, blendMode, cullMode);
    var authoredVertex = instance === "instanced-cull" ? variant?.instancedCullVertex : instance ? variant?.instancedVertex : variant?.vertex;
    if (variant?.constants) fragment.constants = variant.constants.fragment;
    return wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-pbr-" + (instance ? instance + "-" : "") + blendMode, layout: pipelineLayout,
      vertex: { module: vertexModule, entryPoint: "vertexMain", buffers, constants: authoredVertex && variant.constants?.vertex || undefined },
      fragment,
      primitive: { topology: "triangle-list", cullMode: cullMode, frontFace: signedSampleCount < 0 ? "cw" : "ccw" },
      depthStencil: wgpuDepthStencil(depthWrite),
      multisample: { count: Math.max(1, Math.floor(Math.abs(signedSampleCount) || 1)) },
    });
  }
  // Both shadow pipelines set cullMode "front" and set no frontFace, so the
  // WebGPU default "ccw" stands. 12-scene-geometry.ts and 16c-scene-shared-pbr.ts
  // wind their solids counter-clockwise as seen from outside, so the lit face is
  // front-facing and gets discarded. The map therefore records the far wall of a
  // caster, which pushes the stored depth a caster thickness past the receiver
  // and is the standard mitigation for peter-panning.
  //
  // render/bundle/renderer.go keeps the OPPOSITE face on the native path.
  // render/bundle/shadow_drift_test.go pins both settings and states why they
  // differ. Change either side there, not here alone.
  function wgpuCreateShadowPipeline(device: any, shadowLayout: any, vertexModule: any, frontFace: any) {
    return wgpuRenderPipe(device, "gosx-shadow", device.createPipelineLayout({ bindGroupLayouts: [shadowLayout] }), wgpuVertexStage(vertexModule, WGPU_SHADOW_VERTEX_LAYOUT), null, { topology: "triangle-list", cullMode: "front", frontFace: frontFace || "ccw" }, true);
  }
  function wgpuCreateShadowInstancedPipeline(device: any, shadowLayout: any, vertexModule: any, fragmentModule: any) {
    return wgpuRenderPipe(device, "gosx-shadow-instanced", device.createPipelineLayout({ bindGroupLayouts: [shadowLayout] }), wgpuVertexStage(vertexModule, WGPU_SHADOW_INSTANCED_VERTEX_LAYOUT), { module: fragmentModule, entryPoint: "fragmentMain", targets: [] }, { topology: "triangle-list", cullMode: "none", frontFace: "ccw" }, true);
  }
  function wgpuCreateSceneColorPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, topology: any, blendMode: any, depthWrite: any, targetFormat: any, sampleCount: any) {
    return wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-scene-color-" + topology + "-" + blendMode, layout: pipelineLayout,
      vertex: { module: vertexModule, entryPoint: "vertexMain", buffers: WGPU_SCENE_COLOR_VERTEX_LAYOUT },
      fragment: { module: fragmentModule, entryPoint: "fragmentMain", targets: [{ format: targetFormat, blend: wgpuBlendState(blendMode) }] },
      primitive: { topology: topology },
      depthStencil: { format: "depth24plus", depthWriteEnabled: depthWrite, depthCompare: "less-equal" },
      multisample: { count: Math.max(1, Math.floor(sampleCount || 1)) },
    });
  }
  function wgpuCreateSurfacePipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, blendMode: any, depthWrite: any, targetFormat: any, sampleCount: any) {
    return wgpuRenderPipe(device, "gosx-surface-" + blendMode, pipelineLayout, wgpuVertexStage(vertexModule, WGPU_SURFACE_VERTEX_LAYOUT), wgpuSimpleFragment(fragmentModule, targetFormat, blendMode), { topology: "triangle-list", cullMode: "none" }, depthWrite, sampleCount || 1);
  }
  function wgpuCreateThickLinePipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, blendMode: any, depthWrite: any, targetFormat: any, sampleCount: any) {
    return wgpuRenderPipe(device, "gosx-thick-line-" + blendMode, pipelineLayout, wgpuVertexStage(vertexModule, WGPU_THICK_LINE_VERTEX_LAYOUT), wgpuSimpleFragment(fragmentModule, targetFormat, blendMode), { topology: "triangle-list", cullMode: "none" }, depthWrite, sampleCount || 1);
  }
  function wgpuCreatePointsPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, blendMode: any, depthWrite: any, targets: any[], sampleCount: any) {
    return wgpuRenderPipe(device, "gosx-points-" + blendMode, pipelineLayout, wgpuVertexStage(vertexModule, []), { module: fragmentModule, entryPoint: "fragmentMain", targets }, { topology: "triangle-list" }, depthWrite, sampleCount || 1);
  }
  function wgpuCreatePointsVertexPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, blendMode: any, depthWrite: any, targetFormat: any, sampleCount: any) {
    return wgpuRenderPipe(device, "gosx-points-vertex-" + blendMode, pipelineLayout, wgpuVertexStage(vertexModule, WGPU_POINTS_INSTANCE_VERTEX_LAYOUT), wgpuSimpleFragment(fragmentModule, targetFormat, blendMode), { topology: "triangle-list" }, depthWrite, sampleCount || 1);
  }

  var wgpuPostVertexModules = new WeakMap();
  function wgpuCreatePostPipeline(device: any, layout: any, fragmentModule: any, targetFormat: any, name: any, selena = false) {
    var vertModule = fragmentModule;
    if (!selena) {
      vertModule = wgpuPostVertexModules.get(device);
      if (!vertModule) {
        vertModule = device.createShaderModule({ label: "post-vert", code: WGSL_POST_VERTEX });
        wgpuPostVertexModules.set(device, vertModule);
      }
    }
    return wgpuCreateValidatedPipeline(device, "render", {
      label: "gosx-post" + (name ? "-" + name : ""),
      layout: layout,
      vertex: {
        module: vertModule,
        entryPoint: "vertexMain",
        buffers: [],
      },
      fragment: {
        module: fragmentModule,
        entryPoint: "fragmentMain",
        targets: [{ format: targetFormat }],
      },
      primitive: selena ? { topology: "triangle-list" } : { topology: "triangle-strip", stripIndexFormat: "uint32" },
    });
  }

  function wgpuIsErrorScopeLifecycleMessage(message: any) {
    var text = String(message || "").toLowerCase();
    return text.indexOf("poperrorscope") >= 0 && text.indexOf("instance dropped") >= 0;
  }

  // wgpuPopScopedErrorScope pops ONE device error scope.
  //
  // ONLY TWO CALLERS MAY EXIST, and both already do: ensureFBOs' allocation
  // guard below, and the per-frame validation scope
  // (beginWebGPUErrorScope / endWebGPUErrorScope), plus pipeline/module
  // creation scopes. Every resource scope is popped in the same synchronous
  // block that pushes it; no asynchronous build pops another build's scope.
  function wgpuPopScopedErrorScope(scopedDevice: any) {
    if (!scopedDevice || typeof scopedDevice.popErrorScope !== "function") {
      return Promise.resolve(null);
    }
    try {
      return scopedDevice.popErrorScope().then(function(scopeErr: any) {
        return scopeErr || null;
      }).catch(function(error: any) {
        var message = error && error.message ? error.message : String(error);
        if (wgpuIsErrorScopeLifecycleMessage(message)) return null;
        return error || new Error(message);
      });
    } catch (error) {
      var message = error && (error as Error).message ? (error as Error).message : String(error);
      if (wgpuIsErrorScopeLifecycleMessage(message)) {
        return Promise.resolve(null);
      }
      return Promise.resolve(error || new Error(message));
    }
  }

  // Shadow Resources

  // Post-Processing Manager (WebGPU)

  // The renderer owns the Selena uniform packer in a sibling closure.
  // Inject it into the post processor for custom passes.
  function sceneWebGPUPostFrameContext(frame: any) { return Array.isArray(frame) ? { lights: frame } : frame || {}; }
  function wgpuIsBuiltinSelenaPost(name: string): boolean { return name === "toneMapping" || name === "bloomBright"; }

  // At 1:1 a point sample copies exactly one pixel.
  // Before writing UNORM directly, match the intermediate RGBA16F mantissa.
  function wgpuCanvasPostShader(name: string, fragmentSource: string, outputFormat: string, targetFormat: string) {
    if (name === "bloomBright" || name === "present" || outputFormat === targetFormat) return fragmentSource;
    // Packing matches RGBA16F writes on D3D11 and SwiftShader. Their
    // rounding differs, and quantizeToF16 can truncate on both.
    var roundSource = "\nfn _r(color: vec4f) -> vec4f {" +
      " return vec4f(unpack2x16float(pack2x16float(color.xy)),unpack2x16float(pack2x16float(color.zw))); }";
    if (name === "toneMapping") {
      return fragmentSource.replace(
        "@fragment fn fragmentMain(in:PostInput)->@location(0) vec4f", "fn forCanvas(in:PostInput)->vec4f") +
        roundSource + "\n@fragment fn fragmentMain(in:PostInput)->@location(0) vec4f { return _r(forCanvas(in)); }";
    }
    return fragmentSource.replace(
      "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f", "fn _p(uv: vec2f) -> vec4f") +
      roundSource + "\n@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return _r(_p(uv)); }";
  }

  function wgpuPostCanPresent(kind: string, width: number, height: number, canvasWidth: number, canvasHeight: number, format: string, last: boolean, disabled: boolean = false) {
    if (disabled || !last) return false;
    if (width !== canvasWidth || height !== canvasHeight) return false;
    if (format !== "rgba8unorm" && format !== "bgra8unorm" && format !== "rgba16float") return false;
    if (kind === SCENE_POST_TONE_MAPPING || kind === SCENE_POST_COLOR_GRADE || kind === "smaa" ||
        kind === SCENE_POST_FXAA || kind === SCENE_POST_VIGNETTE) return true;
    return kind === "taa" && (width & (width - 1)) === 0 && (height & (height - 1)) === 0;
  }

  function wgpuPostOutput(direct: boolean, canvasOutput: any, intermediateOutput: any) { return direct ? canvasOutput : intermediateOutput; }
  function wgpuPostSupportsTemporalUpscale(effect: any): boolean {
    // These effects consume reconstructed color. Post passes that need scene
    // pixels of depth or velocity keep their render-resolution inputs.
    if (effect?.kind === SCENE_POST_CUSTOM_POST) { const req = effect.shaderLayout?.requires, tex = effect.shaderLayout?.textures; return !(req?.sceneDepth || Array.isArray(tex) && tex.some((t: any) => t && (t.dimension === "depth2d" || t.engine === "opaqueDepth"))); }
    return ["taa", SCENE_POST_TONE_MAPPING, SCENE_POST_BLOOM, SCENE_POST_COLOR_GRADE,
      SCENE_POST_VIGNETTE, SCENE_POST_FXAA, "smaa"].includes(effect.kind);
  }
  function wgpuDepthFxPass(state: any, effect: any, i: number, ...rest: any[]) { var api = effect.kind === "smaa" ? window.__gosx_scene3d_smaa_api : window.__gosx_scene3d_depthfx_api; return api ? api.webgpuRun(state, effect, i, ...rest) : rest[1]; } // decals, motion blur (depthfx.ts) and SMAA (smaa.ts)
  function wgpuDepthFxDispose(state: any) { window.__gosx_scene3d_smaa_api?.dispose(state); window.__gosx_scene3d_depthfx_api?.dispose(state); }
  function wgpuPostPipelineName(name: string, canvasVariant: boolean) { return canvasVariant && name !== "present" ? "canvas-" + name : name; }

  function wgpuWarmPostOutputs(name: string, source: string, layout: any, canvasVariant: boolean, presentation: string, target: string, getPipeline: any) {
    // Create both variants and the blit together so resize reuses ready paths.
    if (name !== "present") getPipeline("present", WGSL_POST_BLIT_FRAGMENT, layout);
    if (["toneMapping", "colorGrade", "fxaa", "vignette"].includes(name) && presentation !== target) {
      getPipeline(name, source, layout, canvasVariant ? target : presentation);
    }
  }
