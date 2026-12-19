  // wgpuSameItems reports whether two arrays hold the same items, compared by identity.
  function wgpuSameItems(a: any[], b: any[]) {
    if (!a || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }


  function wgpuEmitGPUTiming(sample: any) {
    if (typeof window !== "undefined" && window.__gosx_scene3d_perf === true) {
      document.dispatchEvent(new CustomEvent("gosx:scene3d:perf", { detail: sample }));
    }
  }

  function wgpuCreatePipelineGuard(canvas: any): any {
    var guard: any = { frameAbort: null, pending: 0, created: 0, shadersCreated: 0, pipelinesCreated: 0, frameShadersStart: 0, framePipelinesStart: 0, disposed: false, frameEncoder: null, framePass: null, frameCleanup: null, coreError: "", failures: [], disabled: new Set(), fail: fail, uncaptured: uncaptured, wrapFrame: wrapFrame, release: release, snapshot: snapshot, changed: changed };
    var notificationPending = false;
    function changed() {
      if (guard.disposed || notificationPending) return;
      notificationPending = true;
      Promise.resolve().then(function() {
        notificationPending = false;
        if (!guard.disposed && !guard.pending) {
          canvas.dispatchEvent?.(new CustomEvent("gosx:scene3d:resource-ready"));
        }
      });
    }
    function fail(label: string, message: string) {
      wgpuRecoverPipeline(guard, canvas, renderTruth(), label, message);
    }
    function uncaptured(event: any) {
      event?.preventDefault?.();
      var error = event && event.error;
      fail("", String(error && error.message || error || "unknown WebGPU error"));
    }
    function wrapFrame(render: any, endFrame: any) {
      return function(bundle: any, viewport: any, frameMeta: any) {
        try { return render(bundle, viewport, frameMeta); }
        catch (error) {
          wgpuSubmitPendingFrame(guard, error);
          if (!error || !error.pipelineValidation) fail("frame", String(error && error.message || error));
          return error && error.pipelineValidation ? "pending" : "failed";
        } finally { guard.frameEncoder = guard.framePass = guard.frameCleanup = guard.frameAbort = null; endFrame(); }
      };
    }
    function release(raw: any) {
      guard.disposed = true;
      if (raw.removeEventListener) raw.removeEventListener("uncapturederror", uncaptured);
      else if (raw.onuncapturederror === uncaptured) raw.onuncapturederror = null;
    }
    function snapshot(out: any) {
      Object.assign(out, { pipelineCoreError: guard.coreError, pipelineFailures: guard.failures.slice(), disabledPipelinePasses: Array.from(guard.disabled), pipelinePending: guard.pending });
      out.postProcessing = out.postProcessing && !guard.disabled.has("post");
    }
    return guard;
  }

  // A pipeline object can exist even when validation rejected it. Pop each
  // scope before returning, while the device stack still belongs to this call.
  // Only the result promise is asynchronous; scopes never settle out of order.
  var wgpuPipelineValidation = new WeakMap();

  function wgpuRequirePipeline(pipeline: any): any {
    var state = pipeline && wgpuPipelineValidation.get(pipeline);
    if (state && !state.ready) throw state;
    return state && state.pipeline || pipeline;
  }

  function wgpuCreateValidatedPipeline(device: any, kind: string, descriptor: any): any {
    var guard = device.__gosxPipelineGuard;
    var state: any = { ready: false, pipelineValidation: true };
    var pipeline: any;
    var scoped = false;
    var error: any = null;
    if (guard) { guard.pending++; guard.created++; }
    function finish(failure: any) {
      state.ready = !failure;
      if (guard) {
        guard.pending--;
        if (failure && !guard.disposed) guard.fail(descriptor.label || kind, failure.message || String(failure));
        if (!guard.pending) guard.changed();
      }
    }
    var createAsync = kind === "render" ? device.createRenderPipelineAsync : device.createComputePipelineAsync;
    if (typeof createAsync === "function") {
      // Async creation reports validation on this descriptor's promise, without
      // sharing a device error scope with parallel builds or frame encoding.
      pipeline = {};
      wgpuPipelineValidation.set(pipeline, state);
      try {
        createAsync.call(device, descriptor).then(function(result: any) {
          state.pipeline = result;
          finish(null);
        }, finish);
      } catch (failure) { finish(failure); }
      return pipeline;
    }
    try {
      device.pushErrorScope("validation");
      scoped = true;
      pipeline = kind === "render" ? device.createRenderPipeline(descriptor) : device.createComputePipeline(descriptor);
    } catch (failure) {
      error = failure;
      pipeline = {};
    }
    wgpuPipelineValidation.set(pipeline, state);
    // popErrorScope removes the scope synchronously, even though its result
    // arrives later. Nested frame scopes therefore keep their own errors.
    if (scoped) {
      try {
        device.popErrorScope().then(function(failure: any) { finish(error || failure); }, finish);
      } catch (failure) { finish(error || failure); }
    } else finish(error);
    return pipeline;
  }

  // Pipeline validation can pause a frame after compute commands have advanced
  // CPU-side simulation state. Submit those valid commands before retrying so
  // seed flags, consumed events and ping-pong indices still describe the GPU.
  function wgpuSubmitPendingFrame(guard: any, error: any) {
    if (!error || !error.pipelineValidation || !guard.frameEncoder) return;
    try {
      if (guard.framePass) guard.framePass.end();
      if (guard.frameAbort) guard.frameAbort();
      if (guard.frameCleanup) guard.frameCleanup();
      guard.submit([guard.frameEncoder.finish()]);
    } catch (failure) { guard.fail("frame", String(failure && failure.message || failure)); }
  }

  function wgpuFinishGPUDrivenEncoding(host: any, encoder: any) {
    if (host) host.finishEncoding(encoder);
  }

  function wgpuDeferredCanvasView(guard: any, context: any): any {
    guard.canvasContext = context;
    guard.canvasTexture = guard.framePipelinesReady ? context.getCurrentTexture() : null;
    return guard.canvasTexture?.createView() ?? (guard.canvasView ??= {});
  }

  function wgpuReplayFrameCommands(encoder: any, guard: any, commands: any[], view: any) {
    for (var i = 0; i < commands.length; i += 4) {
      var record = commands[i], method = commands[i + 1], args = commands[i + 2], group = commands[i + 3];
      if (method === "beginRenderPass" || method === "beginComputePass") {
        var descriptor = args[0];
        if (record.canvas) descriptor = Object.assign({}, descriptor, { colorAttachments: descriptor.colorAttachments.map(function(attachment: any) {
          if (!attachment) return attachment;
          var resolved = Object.assign({}, attachment);
          if (resolved.view === guard.canvasView) resolved.view = view;
          if (resolved.resolveTarget === guard.canvasView) resolved.resolveTarget = view;
          return resolved;
        }) });
        record.pass = encoder[method](descriptor);
      } else {
        if (group) {
          if (group.view !== view) { group.group = group.create(view); group.view = view; }
          args[1] = group.group;
        }
        var target = record ? record.pass : encoder;
        target[method].apply(target, args);
      }
    }
  }

  var commonMethods = ["setPipeline", "setBindGroup", "pushDebugGroup", "popDebugGroup", "insertDebugMarker", "end"];
  var renderMethods = new Set(commonMethods.concat(["setVertexBuffer", "setIndexBuffer", "setViewport", "setScissorRect", "setBlendConstant", "setStencilReference", "draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect", "executeBundles", "beginOcclusionQuery", "endOcclusionQuery"]));
  var computeMethods = new Set(commonMethods.concat(["dispatchWorkgroups", "dispatchWorkgroupsIndirect"]));
  function wgpuFramePassProxy(record: any, prototype: any, guard: any, commands: any[], state: any, kind: string) {
    var wrappers: any = Object.create(null), active: any;
    active = new Proxy({}, { get: function(_, method) {
      if (wrappers[method]) return wrappers[method];
      var source = record.pass || prototype;
      var member = source ? Reflect.get(source, method, source) : null;
      if (source && typeof member !== "function") return member;
      if (!source && (typeof method !== "string" || !(kind === "render" ? renderMethods : computeMethods).has(method))) return undefined;
      if (!source && method === "executeBundles" && !guard.supportsBundles) return undefined;
      if (!state.recording && record.pass && method !== "end") return wrappers[method] = member.bind(source);
      return wrappers[method] = function(...args: any[]) {
        if (method === "end" && guard.framePass === active) guard.framePass = null;
        if (state.recording) {
          var group = method === "setBindGroup" && guard.canvasGroups && guard.canvasGroups.get(args[1]);
          if (method === "setBindGroup" && args[2] && typeof args[2] === "object") args[2] = args[2].slice ? args[2].slice() : Array.from(args[2]);
          commands.push(record, method, args, group || null);
        } else return record.pass[method].apply(record.pass, args);
      };
    } });
    guard.framePass = active;
    return active;
  }

  function wgpuTrackFrameEncoder(encoder: any, guard: any): any {
    guard.frameEncoder = encoder;
    guard.framePass = null;
    guard.frameAbort = null;
    if (guard.framePipelinesReady && !guard._lazyNext) return encoder; // Lazy passes can still suspend for a newly validated pipeline.
    var commands: any[] = [], state = { recording: false }, methods: any = Object.create(null);
    guard.frameAbort = function() { state.recording = false; commands.length = 0; };
    return new Proxy(encoder, { get: function(target, key) {
      var value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (methods[key]) return methods[key];
      if (key === "finish") return methods[key] = function(descriptor: any) {
        var view = state.recording ? guard.canvasContext.getCurrentTexture().createView() : null;
        wgpuReplayFrameCommands(target, guard, commands, view);
        return target.finish(descriptor);
      };
      if (key !== "beginRenderPass" && key !== "beginComputePass") return methods[key] = function(...args: any[]) {
        if (state.recording) { commands.push(null, key, args, null); return; }
        return value.apply(target, args);
      };
      return methods[key] = function(descriptor: any) {
        var kind = key === "beginRenderPass" ? "render" : "compute";
        var canvasPass = guard.canvasView && kind === "render" && descriptor.colorAttachments.some(function(attachment: any) {
          return attachment && (attachment.view === guard.canvasView || attachment.resolveTarget === guard.canvasView);
        });
        if (canvasPass) state.recording = true;
        if (state.recording) {
          descriptor = Object.assign({}, descriptor);
          if (descriptor.colorAttachments) descriptor.colorAttachments = descriptor.colorAttachments.map(function(attachment: any) { return attachment && Object.assign({}, attachment); });
          if (descriptor.depthStencilAttachment) descriptor.depthStencilAttachment = Object.assign({}, descriptor.depthStencilAttachment);
        }
        var pass: any = state.recording ? null : value.call(target, descriptor);
        var types: any = globalThis, constructor = types[kind === "render" ? "GPURenderPassEncoder" : "GPUComputePassEncoder"];
        var prototype = constructor && constructor.prototype || guard[kind + "PassPrototype"];
        if (pass && !prototype) {
          prototype = Object.create(null);
          (kind === "render" ? renderMethods : computeMethods).forEach(function(method: string) {
            if (typeof pass[method] === "function") prototype[method] = pass[method];
          });
          guard[kind + "PassPrototype"] = prototype;
        }
        var record: any = { pass: pass, canvas: canvasPass };
        if (state.recording) commands.push(record, key, [descriptor], null);
        return wgpuFramePassProxy(record, prototype, guard, commands, state, kind);
      };
    } });
  }

  function wgpuGuardDevice(raw: any, guard: any): any {
    var methods = Object.create(null);
    guard.submit = raw.queue.submit.bind(raw.queue);
    guard.supportsBundles = typeof raw.createRenderBundleEncoder === "function";
    return new Proxy(raw, {
      get: function(target, key) {
        if (key === "__gosxPipelineGuard") return guard;
        if (key === "__gosxRawDevice") return raw; if (typeof methods[key] === "function") return methods[key];
        if (key === "createCommandEncoder") return (methods[key] = function(descriptor: any) {
          var encoder = target.createCommandEncoder(descriptor);
          return descriptor?.label === "gosx-frame" ? wgpuTrackFrameEncoder(encoder, guard) : encoder;
        });
        if (key === "createBindGroup") return (methods[key] = function(descriptor: any) {
          if (guard.canvasView && descriptor.entries.some((entry: any) => entry.resource === guard.canvasView)) {
            var handle = {}, record: any = { view: null, group: null, create: function(view: any) {
              return target.createBindGroup({ ...descriptor, entries: descriptor.entries.map((entry: any) =>
                entry.resource === guard.canvasView ? { ...entry, resource: view } : entry
              ) });
            } };
            if (!guard.canvasGroups) guard.canvasGroups = new WeakMap();
            guard.canvasGroups.set(handle, record);
            return handle;
          }
          return target.createBindGroup(descriptor);
        });
        if (key === "createShaderModule") return (methods[key] = function(descriptor: any) {
          guard.shadersCreated++;
          target.pushErrorScope("validation");
          try { return target.createShaderModule(descriptor); }
          finally { target.popErrorScope().catch(function() {}); }
        });
        if ((key === "createRenderPipeline" || key === "createRenderPipelineAsync" || key === "createComputePipeline" || key === "createComputePipelineAsync") && typeof Reflect.get(target, key) === "function") {
          return (methods[key] = function(descriptor: any) { guard.pipelinesCreated++; return target[key](descriptor); });
        }
        var value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (!methods[key] || methods[key].source !== value) methods[key] = { source: value, bound: value.bind(target) };
        return methods[key].bound;
      },
    });
  }

//
  function sceneLatestGPUCompletion(previous: any, next: any) {
    return previous && previous.frameSeq > next.frameSeq ? previous : next;
  }

//
  function sceneWebGPUCompletionSnapshot(status: any, sample: any, disposed: any, lost: any) {
    var state = "measured";
    if (!sample) state = "pending";
    else if (performance.now() - sample.atMS > 1000) state = "stale";
    if (!status.available) state = "unavailable";
    if (status.failed || lost) state = "failed";
    if (disposed) state = "disposed";
    return Object.assign({ status: state, source: "gpu-timestamp", scope: "frame",
      gpuMS: null, frameSeq: 0, atMS: 0 }, state === "measured" ? sample : {});
  }

  // webgpu.ts — WebGPU rendering backend for GoSX Scene3D.
  // @ts-check
  //
  // Parallel implementation of the PBR WebGL2 renderer (16-scene-webgl.js)
  // using the WebGPU API. Provides Cook-Torrance BRDF with per-pixel
  // lighting, shadow maps, fog, and post-processing. Points are rendered
  // as instanced camera-facing quads since WebGPU has no gl_PointSize.

  /**
   * @typedef {object} GoSXSceneWebGPURenderer
   * @property {(bundle: object, frame?: number) => void} render
   * @property {() => void} dispose
   */

  // renderTruth resolves the shared render-truth helpers published by
  // 15a-scene-postfx-shared.ts. This chunk (bootstrap-feature-scene3d-webgpu.js)
  // is a SEPARATE <script> whose IIFE does not concatenate 15a, so the only
  // link is the global. Resolved per call rather than cached at chunk-load
  // time because the main scene3d bundle and this chunk race on slow networks.
  // The no-op fallback keeps the renderer working when 15a is absent (an old
  // cached main bundle) instead of throwing mid-frame.
  var WEBGPU_RENDER_TRUTH_NOOP = {
    enabled: function() { return false; },
    chain: function(): any[] { return []; },
    mark: function() {},
    publish: function() {},
    record: function() {},
    latch: function() {},
    captureShaderInfo: function() {},
    pipelineFailure: function() {},
    implementation: function() { return "unknown"; },
    PIPELINE_MISSING: "missing",
    PIPELINE_PENDING: "pending",
    PIPELINE_FAILED: "failed",
    PIPELINE_OK: "ok",
  };

  function renderTruth() {
    if (typeof window !== "undefined" && window && window.__gosx_scene3d_render_truth_api) {
      return window.__gosx_scene3d_render_truth_api;
    }
    return WEBGPU_RENDER_TRUTH_NOOP;
  }

  function sceneWebGPUSRGBChannelToLinear(value: any) {
    var channel = Math.max(0, Math.min(1, sceneNumber(value, 0)));
    return channel <= 0.04045
      ? channel / 12.92
      : Math.pow((channel + 0.055) / 1.055, 2.4);
  }

  // -----------------------------------------------------------------------
  // WGSL Shader Sources
  // -----------------------------------------------------------------------

  var WGSL_COMMON_CONSTANTS = "const PI: f32 = 3.14159265359;";
  const WGSL_ENCODE_SRGB = `fn gosxEncodeSRGB(radiance: vec3f) -> vec3f { let c = max(radiance, vec3f(0.0)); return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }`;
  var SCENE_WEBGPU_IBL_BRDF_MODEL = "ggx-split-sum/smith-schlick-k=alpha-over-2/schlick-fresnel";

  var WGSL_FRAME_STRUCTS = [
    "struct Light {",
    "    position: vec4f,",
    "    direction: vec4f,",
    "    color: vec4f,",
    "    params: vec4f,",
    "    groundPenumbra: vec4f,",
    "    areaHalfWidth: vec4f,",
    "    areaHalfHeight: vec4f,",
    "};",
    "struct FrameUniforms { viewMatrix: mat4x4f, projMatrix: mat4x4f, cameraPos: vec3f, lightCount: u32, viewportWidth: f32, viewportHeight: f32, toneMap: u32, clusteredLighting: u32, };",
    "struct FogUniforms { fogColor: vec3f, fogDensity: f32, hasFog: u32, _pad0: u32, _pad1: u32, _pad2: u32, };",
    WGSL_ENVIRONMENT_PROBE,
    "struct EnvUniforms { ambientColor: vec3f, ambientIntensity: f32, skyColor: vec3f, skyIntensity: f32, groundColor: vec3f, groundIntensity: f32, envIntensity: f32, envRotation: f32, hasIBL: u32, radianceMipLevels: u32, hasEnvMap: u32, envMapMaxLod: f32, lightModel: u32, probeCount: u32, probes: array<GosxProbeVolume, 4>, };",
    WGSL_SHADOW_UNIFORMS_STRUCT,
  ].join("\n");

  var WGSL_MATERIAL_STRUCT = `struct MaterialUniforms {
albedo: vec3f, roughness: f32, metalness: f32, emissive: f32, opacity: f32, clearcoat: f32, sheen: f32, transmission: f32, iridescence: f32, anisotropy: f32,
unlit: u32, hasAlbedoMap: u32, hasNormalMap: u32, hasRoughnessMap: u32, hasMetalnessMap: u32, hasEmissiveMap: u32, receiveShadow: u32, hasOcclusionMap: u32,
modelMatrix: mat4x4f, modelScaleSigns: vec4f, dielectricF0: f32, hasSpecularIntensityMap: u32, alphaCutoff: f32, normalUVScaleV: f32,
specularF0: vec3f, specularF90: f32, specularColorLog: vec3f, hasSpecularColorMap: u32,
normalScale: f32, occlusionStrength: f32, hasEmissiveColor: u32, rimPower: f32, emissiveColor: vec3f, rimStrength: f32, rimColor: vec3f,
specularAAVariance: f32, volume: vec4f, attenuationColor: vec3f, hasThicknessMap: u32, clearcoatRoughness: f32, clearcoatNormalScale: f32,
sheenRoughness: f32, iridescenceIOR: f32, sheenColor: vec3f, iridescenceThicknessMin: f32, iridescenceThicknessMax: f32, anisotropyRotation: f32, dispersion: f32, pbrLobeMapMask: u32,
};`;

  var WGSL_AFFINE_NORMAL = "fn gosxAffineNormal(m:mat4x4f,n:vec3f)->vec4f{let e=max(max(abs(m[0].xyz),abs(m[1].xyz)),abs(m[2].xyz));let s=max(e.x,max(e.y,e.z));if(s==0.0){return vec4f(normalize(n),1.0);}let a=m[0].xyz/s;let b=m[1].xyz/s;let c=m[2].xyz/s;let x=cross(b,c);let y=cross(c,a);let z=cross(a,b);let d=dot(a,x);if(abs(d)<=1e-12){return vec4f(normalize(n),1.0);}let o=select(-1.0,1.0,d>0.0);return vec4f(normalize(mat3x3f(x,y,z)*n*o),o);}";

  // -----------------------------------------------------------------------
  // PBR Vertex Shader (WGSL)
  // -----------------------------------------------------------------------

  var WGSL_PBR_VOUT = "struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) worldPos: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec3f, @location(4) bitangent: vec3f, @location(5) @interpolate(flat) instanceColor: vec4f, };";
  var WGSL_PBR_VERTEX = [
    WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_AFFINE_NORMAL,
    "struct VertexInput { @location(0) position: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec4f, };",
    WGSL_PBR_VOUT,
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;",
    "@group(1) @binding(0) var<uniform> material: MaterialUniforms;",
    "@group(1) @binding(19) var<uniform> objectModel: mat4x4f;",
    "@vertex fn vertexMain(in: VertexInput) -> VertexOutput {",
    "var out: VertexOutput; let worldPosition = objectModel * vec4f(in.position, 1.0); let an = gosxAffineNormal(objectModel, in.normal);",
    "out.worldPos = worldPosition.xyz; out.normal = an.xyz; out.uv = in.uv;",
    "let rawT = (objectModel * vec4f(in.tangent.xyz, 0.0)).xyz; let N = out.normal; var tangentFrame = rawT - N * dot(N, rawT);",
    "if (dot(tangentFrame, tangentFrame) < 1e-12) { let axis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(N.x) < 0.8); tangentFrame = axis - N * dot(N, axis); }",
    "let T = normalize(tangentFrame); out.tangent = T; out.bitangent = cross(N, T) * in.tangent.w * an.w;",
    "out.instanceColor = vec4f(1.0, 1.0, 1.0, 1.0); out.clipPos = frame.projMatrix * frame.viewMatrix * worldPosition; return out; }",
  ].join("\n");

  // Extends Elio's stdlib.Skin() position blend to skin normals and tangents.
  // The runtime pads each dispatch buffer to the 64-wide workgroup size.
  //
  // One dispatch writes three contiguous regions of a single tracked output
  // buffer, each paddedCount elements wide: positions (vec3) first, then
  // normals (vec3), then tangents (vec4). Each invocation blends the four
  // bone influences into ONE weighted mat4x4 blend: its translation
  // column skins the position while the linear xyz columns skin the packed
  // source normal and tangent, safe-normalized so degenerate vectors pass
  // through as zero instead of NaN. Tangent w is carried through untouched so
  // bitangent handedness survives skinning. paddedCount comes from
  // arrayLength(&verts) to place the normal/tangent region bases.
  var SCENE_ELIO_SKIN_LBS_SOURCE = [
    WGSL_AFFINE_NORMAL,
    "",
    "struct SkinVertex { px : f32, py : f32, pz : f32, w0 : f32, w1 : f32, w2 : f32, w3 : f32, b0 : u32, b1 : u32, b2 : u32, b3 : u32, nx : f32, ny : f32, nz : f32, tx : f32, ty : f32, tz : f32, tw : f32 };",
    "@group(0) @binding(0) var<storage, read> bones : array<mat4x4<f32>>;",
    "@group(0) @binding(1) var<storage, read> verts : array<SkinVertex>;",
    "@group(0) @binding(2) var<storage, read_write> out : array<f32>;",
    "@compute @workgroup_size(64)",
    "fn skin(@builtin(global_invocation_id) gid : vec3<u32>) {",
    "  let i = gid.x;",
    "  let paddedCount = arrayLength(&verts);",
    "  let v = verts[i];",
    "  let m = (bones[v.b0] * v.w0 + bones[v.b1] * v.w1) + (bones[v.b2] * v.w2 + bones[v.b3] * v.w3);",
    "  let skinned = (m * vec4f(v.px, v.py, v.pz, 1.0)).xyz;",
    "  let an = gosxAffineNormal(m, vec3f(v.nx, v.ny, v.nz));",
    "  let rn = an.xyz;",
    "  let rt = (m * vec4f(v.tx, v.ty, v.tz, 0.0)).xyz;",
    "  let nLen = length(rn); let sn = select(rn, rn / nLen, nLen > 0.000001);",
    "  let ot = rt - sn * dot(sn, rt); let tLen = length(ot); let st = select(ot, ot / tLen, tLen > 0.000001);",
    "  let posBase = i * 3u; out[posBase] = skinned.x; out[posBase + 1u] = skinned.y; out[posBase + 2u] = skinned.z;",
    "  let normBase = (paddedCount * 3u) + posBase; out[normBase] = sn.x; out[normBase + 1u] = sn.y; out[normBase + 2u] = sn.z;",
    "  let tanBase = (paddedCount * 6u) + (i * 4u); out[tanBase] = st.x; out[tanBase + 1u] = st.y; out[tanBase + 2u] = st.z; out[tanBase + 3u] = v.tw * an.w;",
    "}",
  ].join("\n");

  var SCENE_COMPUTED_MORPH_SOURCE = [
    WGSL_AFFINE_NORMAL,
    "",
    "struct MorphUniforms {",
    "  model : mat4x4<f32>,",
    "  alpha : f32,",
    "  count : f32,",
    "  _pad0 : f32,",
    "  _pad1 : f32,",
    "};",
    "",
    "@group(0) @binding(0) var<storage, read> sourcePacked : array<f32>;",
    "@group(0) @binding(1) var<storage, read> targetPacked : array<f32>;",
    "@group(0) @binding(2) var<storage, read_write> outPositions : array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> outNormals : array<f32>;",
    "@group(0) @binding(4) var<storage, read_write> outTangents : array<f32>;",
    "@group(0) @binding(5) var<uniform> morph : MorphUniforms;",
    "",
    "fn safeNormalize(v : vec3<f32>, fallback : vec3<f32>) -> vec3<f32> {",
    "  let len = length(v);",
    "  if (len > 0.000001) {",
    "    return v / len;",
    "  }",
    "  return fallback;",
    "}",
    "",
    "@compute @workgroup_size(64)",
    "fn morphPose(@builtin(global_invocation_id) gid : vec3<u32>) {",
    "  let i = gid.x;",
    "  if (f32(i) >= morph.count) {",
    "    return;",
    "  }",
    "  let p = i * 3u;",
    "  let t = i * 4u;",
    "  let packed = i * 10u;",
    "  let a = clamp(morph.alpha, 0.0, 1.0);",
    "  let localPosition = mix(",
    "    vec3<f32>(sourcePacked[packed], sourcePacked[packed + 1u], sourcePacked[packed + 2u]),",
    "    vec3<f32>(targetPacked[packed], targetPacked[packed + 1u], targetPacked[packed + 2u]),",
    "    a",
    "  );",
    "  let worldPosition = morph.model * vec4<f32>(localPosition, 1.0);",
    "  outPositions[p] = worldPosition.x;",
    "  outPositions[p + 1u] = worldPosition.y;",
    "  outPositions[p + 2u] = worldPosition.z;",
    "",
    "  let localNormal = mix(",
    "    vec3<f32>(sourcePacked[packed + 3u], sourcePacked[packed + 4u], sourcePacked[packed + 5u]),",
    "    vec3<f32>(targetPacked[packed + 3u], targetPacked[packed + 4u], targetPacked[packed + 5u]),",
    "    a",
    "  );",
    "  let an = gosxAffineNormal(morph.model, localNormal);",
    "  let wn = an.xyz;",
    "  outNormals[p] = wn.x;",
    "  outNormals[p + 1u] = wn.y;",
    "  outNormals[p + 2u] = wn.z;",
    "",
    "  let localTangent = mix(",
    "    vec3<f32>(sourcePacked[packed + 6u], sourcePacked[packed + 7u], sourcePacked[packed + 8u]),",
    "    vec3<f32>(targetPacked[packed + 6u], targetPacked[packed + 7u], targetPacked[packed + 8u]),",
    "    a",
    "  );",
    "  let rt = (morph.model * vec4<f32>(localTangent, 0.0)).xyz;",
    "  let wt = safeNormalize(rt-wn*dot(wn,rt), vec3<f32>(1.0, 0.0, 0.0));",
    "  outTangents[t] = wt.x;",
    "  outTangents[t + 1u] = wt.y;",
    "  outTangents[t + 2u] = wt.z;",
    "  outTangents[t + 3u] = mix(sourcePacked[packed + 9u], targetPacked[packed + 9u], a) * an.w;",
    "}",
  ].join("\n");

  function sceneWebGPUWaterDebugSkipsUpdate(mode: any) {
    return mode === "no-water" || mode === "no-update";
  }

  function sceneWebGPUWaterDebugSkipsDraw(mode: any) {
    return mode === "compute-only" || mode === "no-draw" || sceneWebGPUWaterDebugSkipsUpdate(mode);
  }

  function sceneEmptyUpdateWaterSystemsStats(records: any[], waterState: any) {
    return {
      records: records,
      waterSystems: records.length,
      waterCells: 0,
      waterVertices: 0,
      waterComputeDispatches: 0,
      waterSimulationTicks: 0,
      waterSolverSubsteps: 0,
      waterDroppedTicks: 0,
      waterDroppedTicksThisFrame: 0,
      waterSimulationCatchUpCap: 1,
      waterSimulationTickSeq: 0,
      waterSolverSubstepSeq: 0,
      waterNormalDispatches: 0,
      waterNormalDispatchSeq: 0,
      waterSampledStateCopies: 0,
      waterSampledStateSyncSeq: 0,
      // M5 at-rest gating (water-parity-campaign) -- see
      // WATER_REST_ENERGY_EPSILON's comment above for the mechanism.
      // waterAtRestSystems: how many systems are parked (skipping sim
      // substeps/normal/state-copy/caustics THIS frame) right now.
      // waterRestSubstepsSkipped: cumulative solver substeps NOT dispatched
      // because their system was at rest -- the direct measure of the win.
      waterAtRestSystems: 0,
      waterRestSubstepsSkipped: 0,
      // M6 per-frame churn audit -- see waterUniformSnapshotChanged's
      // comment (near sceneWaterUniformData). Direct measure of the
      // uniform-upload dedup: how many "commit" writeBuffer calls actually
      // hit the GPU (waterUniformUploads) vs were skipped because nothing
      // but the volatile time/frameIndex header changed (waterUniformUploadsSkipped).
      waterUniformUploads: 0,
      waterUniformUploadsSkipped: 0,
      waterQualityTier: "full",
      waterQualityRevision: 0,
      waterSurfaceResolution: 0,
      waterActiveCausticsResolution: 0,
      waterActiveObjectShadowResolution: 0,
      waterActiveObjectTextureWidth: 0,
      waterActiveObjectTextureHeight: 0,
      waterActiveObjectTexturePixelBudget: 0,
      waterQualityAllocationPending: 0,
      waterQualityAllocationFailures: 0,
      waterQualityAllocationRetryFrame: 0,
      waterQualityDPRCap: records.length ? Infinity : 1,
      waterExpensivePassCadence: 1,
      waterAuthoredComputeSystems: 0,
      waterAuthoredComputeDispatches: 0,
      waterAuthoredComputeFallbacks: 0,
      // Compute kernels routed through the generic descriptor-driven Selena
      // feedback-compute path (getSelenaComputePipeline/
      // createSelenaComputeBindGroup, dispatchWaterComputeStage above).
      // waterSelenaComputeSystems counts a system once if ANY of its 5
      // kernels have Selena WGSL+descriptor configured (mirrors
      // waterAuthoredComputeSystems' "was authored, not necessarily
      // dispatched-this-frame" semantics); waterSelenaComputeDispatches/
      // waterSelenaComputeFallbacks aggregate across all 5 kernels and every
      // dispatch call site (continuous + one-shot events), mirroring the
      // render passes' waterSelenaXxxPasses/waterSelenaXxxFallbacks pattern.
      waterSelenaComputeSystems: 0,
      waterSelenaComputeDispatches: 0,
      waterSelenaComputeFallbacks: 0,
      waterDropDispatches: 0,
      waterDropDispatchTotal: 0,
      waterLastDropEventID: 0,
      waterObjectSystems: 0,
      waterObjectDispatches: 0,
      waterObjectEventDispatches: 0,
      waterLastObjectDisplacementEventID: 0,
      waterObjectSpheres: 0,
      waterRoundedSystems: 0,
      waterCornerRadius: 0,
      waterLightDirX: 0,
      waterLightDirY: 0,
      waterLightDirZ: 0,
      waterCausticSystems: 0,
      waterCausticPasses: 0,
      waterCausticTexturePixels: 0,
      waterAuthoredCausticSystems: 0,
      waterAuthoredCausticPasses: 0,
      waterAuthoredCausticFallbacks: 0,
      waterAuthoredCausticFallbackReason: "",
      waterAuthoredCausticSourceBytes: 0,
      waterEntryCausticSourceBytes: 0,
      waterResolvedCausticSourceBytes: 0,
      waterAuthoredSurfaceSourceBytes: 0,
      waterEntrySurfaceSourceBytes: 0,
      waterResolvedSurfaceSourceBytes: 0,
      waterManifestShaderSystems: 0,
      waterManifestShaderFields: 0,
      waterManifestCausticSourceBytes: 0,
      waterManifestSurfaceSourceBytes: 0,
      waterBundleShaderSystems: waterState.activeWaterShaderSourcesByID ? waterState.activeWaterShaderSourcesByID.size : 0,
      waterBundleCausticSourceBytes: 0,
      waterBundleSurfaceSourceBytes: 0,
      waterObjectTexturePasses: 0,
      waterObjectTextureTargets: 0,
      waterObjectTexturePixels: 0,
      waterObjectTextureWidth: 0,
      waterObjectTextureHeight: 0,
      waterObjectTexturePixelBudget: 0,
      waterObjectTextureMeshPasses: 0,
      waterObjectTextureMeshDrawCalls: 0,
      waterObjectTextureSelenaDrawCalls: 0,
      waterObjectTextureFallbackPasses: 0,
      waterObjectTextureCandidateObjects: 0,
      waterObjectTextureSelectedObjects: 0,
      waterObjectTextureFallbackMissingObjects: 0,
      waterObjectTextureFallbackMissingResources: 0,
      waterObjectTextureCandidateProfile: "",
      waterObjectShadowPasses: 0,
      waterObjectShadowTexturePixels: 0,
      waterObjectShadowMeshPasses: 0,
      waterObjectShadowMeshDrawCalls: 0,
      waterAuthoredObjectShadowPasses: 0,
      waterAuthoredObjectShadowFallbacks: 0,
      waterAuthoredObjectMeshShadowPasses: 0,
      waterAuthoredObjectMeshShadowFallbacks: 0,
      waterObjectShadowFallbackPasses: 0,
      waterObjectShadowFallbackMissingObjects: 0,
      waterObjectShadowFallbackMissingResources: 0,
      waterReflectionSystems: 0,
      waterRefractionSystems: 0,
      waterObjectOpticsSystems: 0,
      // Caustics/object-shadow/compound-shadow/object-mesh-shadow passes
      // routed through the generic descriptor-driven Selena WebGPU render
      // path. See sceneWaterCausticsUsesSelena/getWaterCausticsSelenaDraw,
      // getWaterObjectShadowSelenaDraw, getWaterObjectMeshShadowSelenaDraw
      // above (the surface/surface-below/pool equivalents are aggregated by
      // drawWaterSystemEntries/drawWaterPoolEntries instead).
      waterSelenaCausticPasses: 0,
      waterSelenaCausticFallbacks: 0,
      waterSelenaObjectShadowPasses: 0,
      waterSelenaObjectShadowFallbacks: 0,
      waterSelenaObjectMeshShadowPasses: 0,
      waterSelenaObjectMeshShadowFallbacks: 0,
    };
  }
  function sceneEmptyRenderWaterObjectSceneTexturePassesStats() {
    return {
      waterObjectTexturePasses: 0,
      waterObjectTextureTargets: 0,
      waterObjectTexturePixels: 0,
      waterObjectTextureWidth: 0,
      waterObjectTextureHeight: 0,
      waterObjectTexturePixelBudget: 0,
      waterObjectTextureMeshPasses: 0,
      waterObjectTextureMeshDrawCalls: 0,
      waterObjectTextureSelenaDrawCalls: 0,
      waterObjectTextureFallbackPasses: 0,
      waterObjectTextureCandidateObjects: 0,
      waterObjectTextureSelectedObjects: 0,
      waterObjectTextureFallbackMissingObjects: 0,
      waterObjectTextureFallbackMissingResources: 0,
      waterObjectTextureCandidateProfile: "",
    };
  }
  function webGPUActiveCrowdHost(state: any, device: any) {
    if (!device || device !== state.device || state.telemetryState.rendererResourcesDisposed || state.initFailed)
      throw new Error("crowd renderer device is no longer active");
    if (!(window as any).__gosx_scene3d_webgpu_crowd_api) throw new Error("crowd shaders unavailable");
    return webGPUCrowdHost(state.drawState, device);
  }
  function webGPUPrepareCrowdAtlas(state: any, atlas: any, ownsRenderer?: () => boolean) {
    const device = state.device;
    const prepare = () => {
      if (ownsRenderer && !ownsRenderer()) throw new Error("crowd renderer changed during hydration");
      return webGPUActiveCrowdHost(state, device).prepareCrowdAtlas(atlas);
    };
    if ((window as any).__gosx_scene3d_webgpu_crowd_api) return prepare();
    return window.__gosx_scene3d_api.ensureLazyChunkLoaded("webgpu-crowd").then(prepare);
  }

  function sceneWebGPUFailureReason(state: any) {
    return state.leafFailure || (state.pipelineGuard.coreError ? "webgpu-pipeline-failed" : "");
  }
  function sceneWebGPURequestLeaf(state: any, key: string) {
    const pending = state.pendingLeafLoads ||= new Set();
    if (!pending.has(key)) {
      pending.add(key);
      const settled = (failed: boolean) => {
        pending.delete(key);
        if (state.telemetryState.rendererResourcesDisposed) return;
        if (failed) state.leafFailure = key + "-chunk-failed";
        state.canvas?.parentNode?.dispatchEvent?.(new CustomEvent("gosx:scene3d:program-ready"));
      };
      window.__gosx_scene3d_api.ensureLazyChunkLoaded(key).then(() => settled(false), () => settled(true));
    }
    return "pending";
  }
  let sceneWaterImplementation: any;
  function sceneWebGPUWaterAPI() {
    const api = (window as any).__gosx_scene3d_webgpu_water_api;
    if (api && !sceneWaterImplementation) sceneWaterImplementation = api.create(
      sceneMat4MultiplyInto, scenePBRProjectionMatrix, scenePBRProjectionMatrixForCamera,
      wgpuCreatePBRPipeline, wgpuPipelineKey,
      WGPU_PBR_VERTEX_LAYOUT, WGSL_COMMON_CONSTANTS, WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT,
      WGSL_PBR_VOUT, createMaterialBindGroup, createSelenaBindGroup,
      createSelenaComputeBindGroup, createSelenaPostBindGroup, getSelenaComputePipeline,
      getSelenaPipeline, getSelenaPostPipeline, sceneBool,
      sceneColorRGBA, sceneEmptyRenderWaterObjectSceneTexturePassesStats,
      sceneEmptyUpdateWaterSystemsStats, sceneNumber, scenePBRObjectRenderPass,
      sceneRenderCamera, sceneSelenaResourceRef, sceneWebGPUIsSelenaMaterial,
      uploadFrameUniforms, uploadLights,
      webGPUBindComputedMorphBuffer, webGPUBindElioSelenaAttribute, webGPUBindElioSkinnedBuffers,
      webGPUBindRetainedMeshAttribute, webGPUBindSceneMeshVertexBuffer,
      webGPUObjectComputedMorphDrawRecord, webGPUObjectIsSkinned, wgpuBlendState,
      wgpuBundlePhysicalLights, wgpuCreateTrackedBuffer, wgpuCreateValidatedPipeline,
      wgpuLoadCubeTexture, wgpuLoadTexture, wgpuRequirePipeline, wgpuBGL,
      wgpuSceneSelenaTextureDescriptors, wgpuSceneSelenaTextureURL,
    );
    return sceneWaterImplementation;
  }
  // The base renderer still publishes zero water counters while the optional leaf is absent.
  const sceneIdleWater = {
    updateWaterSystems(...args: any[]) { return sceneEmptyUpdateWaterSystemsStats([], args[10]); },
    renderWaterObjectSceneTexturePasses: sceneEmptyRenderWaterObjectSceneTexturePassesStats,
    drawWaterPoolEntries: () => ({}),
    drawWaterSystemEntries: () => ({}),
    sceneWaterShaderSourcesFromEntries: (): any => null,
    sceneHydrateWaterEntriesFromSources: (entries: any) => entries,
  };
  var WGSL_PBR_INSTANCED_VERTEX = [
    WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT,
    WGSL_AFFINE_NORMAL,
    "struct VertexInput { @location(0) position: vec3f, @location(1) normal: vec3f, @location(2) uv: vec2f, @location(3) tangent: vec4f, @location(4) instanceMatrix0: vec4f, @location(5) instanceMatrix1: vec4f, @location(6) instanceMatrix2: vec4f, @location(7) instanceMatrix3: vec4f, @location(8) instanceColor: vec4f, };",
    WGSL_PBR_VOUT,
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;", "@group(1) @binding(0) var<uniform> material: MaterialUniforms;", "fn gosxWindSway(m: mat4x4f, p: vec3f) -> vec4f { let w = m * vec4f(p, 1.0); let s = material.modelMatrix[2]; if (s.x <= 0.0) { return w; } let a = material.modelMatrix[0]; let b = material.modelMatrix[1]; let o = m[3].xz; let ph = (dot(o, a.xy) - b.z * a.w) * 6.2831853 / b.y + 0.35 * sin(dot(o, vec2f(a.y, -a.x)) * 6.2831853 / (b.y * 1.7)); let k = clamp(p.y / s.y, 0.0, 1.0); let f = s.x * a.z * 0.1 * (1.0 + b.x * sin(ph)) * (0.75 + 0.25 * sin(6.2831853 * b.w * a.w + o.x * 0.37 + o.y * 0.53)) * k * k * s.y * length(m[1].xyz); return vec4f(w.x + a.x * f, w.y - 0.3 * abs(f) * k, w.z + a.y * f, 1.0); }",
    "@vertex fn vertexMain(in: VertexInput) -> VertexOutput {",
    "var out: VertexOutput; let model = mat4x4f(in.instanceMatrix0, in.instanceMatrix1, in.instanceMatrix2, in.instanceMatrix3);",
    "let world = gosxWindSway(model, in.position); out.worldPos = world.xyz; let an = gosxAffineNormal(model, in.normal); out.normal = an.xyz; out.uv = in.uv;",
    "let rawT = (model * vec4f(in.tangent.xyz, 0.0)).xyz; let N = out.normal; var tangentFrame = rawT - N * dot(N, rawT);",
    "if (dot(tangentFrame, tangentFrame) < 1e-12) { let axis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(N.x) < 0.8); tangentFrame = axis - N * dot(N, axis); }",
    "let T = normalize(tangentFrame); out.tangent = T; out.bitangent = cross(N, T) * in.tangent.w * an.w; out.instanceColor = in.instanceColor;",
    "out.clipPos = frame.projMatrix * frame.viewMatrix * world; return out; }",
  ].join("\n");

  // Cull-path instanced vertex shader: location 8 = pickData (vec4u) instead
  // of instanceColor (vec4f). The output struct drops instanceColor — material
  // color is read from the per-material uniform in the fragment shader, so no
  // per-instance color interpolation is needed on the cull path. VertexOutput
  // is identical to the non-cull variant (same locations 0-4) so it is
  // compatible with WGSL_PBR_FRAGMENT without modification. pickData is read
  // in vertex but not forwarded to fragment (gpu picking consumes it natively).
  var WGSL_PBR_INSTANCED_CULL_VERTEX = WGSL_PBR_INSTANCED_VERTEX
    .replace("instanceColor: vec4f,", "pickData: vec4u,")
    .replace("out.instanceColor = in.instanceColor;", "out.instanceColor = vec4f(1.0, 1.0, 1.0, 1.0);");

  // -----------------------------------------------------------------------
  // PBR Fragment Shader (WGSL)
  // -----------------------------------------------------------------------

  var WGSL_PBR_FRAGMENT = [
    "var<private> gosxSpecularRadiance: vec3f;",
    "var<private> gosxFrontFacing: bool = true;",
    "var<private> gosxLastNR: vec4f = vec4f(0.5, 0.5, 1.0, 0.5);",
    "var<private> gosxLastDiffuseAlbedo: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);",
    WGSL_COMMON_CONSTANTS, WGSL_ENCODE_SRGB, WGSL_FRAME_STRUCTS, WGSL_MATERIAL_STRUCT, WGSL_SHADOW_ATLAS_STRUCTS,
    WGSL_PBR_VOUT,
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;",
    "@group(0) @binding(1) var<storage, read> lights: array<Light>;",
    "@group(0) @binding(2) var<uniform> fog: FogUniforms;",
    "@group(0) @binding(3) var<uniform> env: EnvUniforms;",
    "@group(0) @binding(4) var shadowMap0: texture_depth_2d_array;",
    "@group(0) @binding(5) var shadowSampler0: sampler_comparison;",
    "@group(0) @binding(6) var shadowMap1: texture_depth_2d_array;",
    "@group(0) @binding(7) var shadowSampler1: sampler_comparison;",
    "@group(0) @binding(8) var<uniform> shadow: ShadowUniforms;",
    "@group(0) @binding(9) var iblIrradiance: texture_cube_array<f32>;",
    "@group(0) @binding(10) var iblRadiance: texture_cube_array<f32>;",
    "@group(0) @binding(11) var iblBRDFLUT: texture_2d<f32>;",
    "@group(0) @binding(12) var iblSampler: sampler;",
    "@group(0) @binding(13) var envMapTex: texture_2d<f32>;",
    "@group(0) @binding(14) var envMapSampler: sampler;",
    "@group(1) @binding(0) var<uniform> material: MaterialUniforms;",
    SCENE_WEBGPU_CUTAWAY_DECL_WGSL,
    "@group(1) @binding(1) var albedoTex: texture_2d<f32>; @group(1) @binding(2) var albedoSamp: sampler;",
    "@group(1) @binding(3) var normalTex: texture_2d<f32>; @group(1) @binding(4) var normalSamp: sampler;",
    "@group(1) @binding(5) var roughnessTex: texture_2d<f32>; @group(1) @binding(6) var roughnessSamp: sampler;",
    "@group(1) @binding(7) var metalnessTex: texture_2d<f32>; @group(1) @binding(8) var metalnessSamp: sampler;",
    "@group(1) @binding(9) var emissiveTex: texture_2d<f32>; @group(1) @binding(10) var emissiveSamp: sampler;",
    "@group(1) @binding(11) var occlusionTex: texture_2d<f32>; @group(1) @binding(12) var occlusionSamp: sampler;",
    "@group(1) @binding(13) var specularIntensityTex: texture_2d<f32>; @group(1) @binding(14) var specularIntensitySamp: sampler;",
    "@group(1) @binding(15) var specularColorTex: texture_2d<f32>; @group(1) @binding(16) var specularColorSamp: sampler;",
    "@group(1) @binding(17) var thicknessTex: texture_2d<f32>; @group(1) @binding(18) var thicknessSamp: sampler;",
    "@group(0) @binding(19) var<uniform> shadowAtlas: ShadowAtlasUniforms;",
    WGSL_SHADOW_CASCADE_FNS, WGSL_SHADOW_ATLAS_FNS,
    "fn gosxSampleShadowAtlas(lightIdx: i32, worldPos: vec3f) -> f32 { if (shadowAtlas.lightCount == 0u || shadowAtlas.tileCount == 0u) { return 1.0; } let vd = length(worldPos - frame.cameraPos); let count = min(shadowAtlas.lightCount, 16u); for (var a = 0u; a < count; a = a + 1u) { let al = shadowAtlas.lights[a]; if (al.lightIndex == lightIdx) { return shadowAtlasFactor(shadowMap1, shadowSampler1, al, shadowAtlas.tiles, worldPos, vd, shadowAtlas.atlasTexel); } } return 1.0; }",
    "fn rotateEnvY(dir: vec3f, radians: f32) -> vec3f { let c = cos(radians); let s = sin(radians); return vec3f(dir.x * c + dir.z * s, dir.y, -dir.x * s + dir.z * c); }",
    "fn envEquirectUV(dir: vec3f) -> vec2f { let d = normalize(dir); return vec2f(atan2(d.z, d.x) / (2.0 * PI) + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI); }",
    "fn pointLightAttenuation(distance: f32, range: f32, decay: f32) -> f32 { if (range > 0.0) { let fraction = distance / range; let squared = fraction * fraction; let ratio = clamp(1.0 - squared * squared, 0.0, 1.0); return ratio * ratio / max(distance * distance, 0.0001); } return 1.0 / max(pow(distance, decay), 0.0001); }",
    "fn spotConeAttenuation(L: vec3f, spotDir: vec3f, outerCos: f32, innerCos: f32) -> f32 {",
    "    let cosAngle = dot(L, spotDir);",
    "    ",
    "    ",
    "    return clamp((cosAngle - outerCos) / max(innerCos - outerCos, 0.001), 0.0, 1.0);",
    "}",
    "fn gsxSpecularRoughness(n: vec3f, r: f32, aa: vec2f) -> f32 { let dx = dpdx(n); let dy = dpdy(n); let kernel = min(2.0 * aa.x * (dot(dx, dx) + dot(dy, dy)), aa.y); if (kernel > 0.0) { return sqrt(sqrt(min(r*r*r*r + kernel, 1.0))); } return r; }",
    "fn gosxLobeMap(layer: i32, uv: vec2f) -> vec4f { return vec4f(0.0); }",
    WGSL_BRDF, WGSL_LOCAL_IMAGE_LIGHT, WGSL_CLUSTERED_LIGHTS, WGSL_TRANSMISSION,
    "fn gosxApplySheen(lit: GosxLit, NoV: f32, envDiffuse: vec3f) -> GosxLit { let pk = max(gosxSheenColor.x, max(gosxSheenColor.y, gosxSheenColor.z)); if (pk <= 0.0001) { return lit; } let sE = gosxSheenAlbedo(NoV, gosxSheenRoughness); let sS = 1.0 - pk * sE; let sI = gosxSheenColor * sE * envDiffuse; return GosxLit(lit.color * sS + sI, lit.specular * sS + sI); }",
    "fn gosxPBRColor(in: VertexOutput) -> vec4f {",
    SCENE_WEBGPU_CUTAWAY_DISCARD_WGSL,
    "var albedo = material.albedo; var texAlpha = 1.0;",
    "if (material.hasAlbedoMap != 0u) { let texAlbedo = textureSample(albedoTex, albedoSamp, in.uv); albedo = albedo * texAlbedo.rgb; texAlpha = texAlbedo.a; }",
    "albedo = albedo * in.instanceColor.rgb; let finalOpacity = material.opacity * clamp(in.instanceColor.a, 0.0, 1.0); let cutoff = material.alphaCutoff; let alphaEnabled = cutoff >= 0.0; let coverage = finalOpacity * texAlpha; let blendOpacity = select(finalOpacity, coverage, cutoff < -1.5);",
    "var roughness = material.roughness; if (material.hasRoughnessMap != 0u) { roughness = roughness * textureSample(roughnessTex, roughnessSamp, in.uv).g; }",
    "roughness = clamp(roughness, 0.04, 1.0);",
    "let volumePathLength = volumeThickness(in.uv) * volumeThicknessScale(gosxObject.model);",
    "var metalness = material.metalness; if (material.hasMetalnessMap != 0u) { metalness = metalness * textureSample(metalnessTex, metalnessSamp, in.uv).b; } metalness = clamp(metalness, 0.0, 1.0);",
    "var ambientOcclusion = 1.0;",
    "if (material.hasOcclusionMap != 0u) { let occlusionSample = clamp(textureSample(occlusionTex, occlusionSamp, in.uv).r, 0.0, 1.0); ambientOcclusion = mix(1.0, occlusionSample, clamp(material.occlusionStrength, 0.0, 1.0)); }",
    "let emissiveStrength = material.emissive; var emissiveColor: vec3f;",
    "if (material.hasEmissiveColor != 0u) { emissiveColor = material.emissiveColor; if (material.hasEmissiveMap != 0u) { emissiveColor = emissiveColor * textureSample(emissiveTex, emissiveSamp, in.uv).rgb; } } else if (material.hasEmissiveMap != 0u) { emissiveColor = textureSample(emissiveTex, emissiveSamp, in.uv).rgb; } else { emissiveColor = albedo; }",
    "if (material.unlit != 0u) { gosxLastNR = vec4f(normalize(in.normal) * 0.5 + 0.5, roughness); var color = albedo + emissiveColor * emissiveStrength; if (alphaEnabled && coverage < cutoff) { discard; } gosxLastDiffuseAlbedo = vec4f(albedo, 1.0); if (frame.toneMap != 4u && frame.toneMap != 3u) { color = gosxEncodeSRGB(color); } return vec4f(color, select(blendOpacity, 1.0, alphaEnabled)); }",
    "if (alphaEnabled && coverage < cutoff) { discard; }",
    "var N = normalize(in.normal); if (!gosxFrontFacing) { N = -N; }",
    "if (material.hasNormalMap != 0u) { let T = normalize(in.tangent); let B = normalize(in.bitangent) * select(-1.0, 1.0, gosxFrontFacing); let TBN = mat3x3f(T, B, N); var mapNormal = textureSample(normalTex, normalSamp, in.uv * vec2f(material.modelScaleSigns.w, material.normalUVScaleV)).rgb * 2.0 - 1.0; mapNormal = vec3f(mapNormal.xy * material.normalScale, mapNormal.z); N = normalize(TBN * mapNormal); } roughness = gsxSpecularRoughness(N, roughness, vec2f(material.specularAAVariance, material.volume.w));",
    "let surfaceClearcoat = material.clearcoat; var surfaceClearcoatRoughness = material.clearcoatRoughness; let surfaceSheen = material.sheen; var surfaceTransmission = material.transmission;",
    "/* @selena:frag:surface-override */ gosxLastNR = vec4f(N * 0.5 + 0.5, roughness);",
    "    let V = normalize(frame.cameraPos - in.worldPos);",
    "let NoV = max(dot(N, V), 0.0);",
    "var specIntensity = 1.0; if (material.hasSpecularIntensityMap != 0u) { specIntensity = textureSample(specularIntensityTex, specularIntensitySamp, in.uv).a; }",
    "var specF0 = material.specularF0 * specIntensity; let specF90 = material.specularF90 * specIntensity;",
    "if (material.hasSpecularColorMap != 0u) {",
    "    let texColor = textureSample(specularColorTex, specularColorSamp, in.uv).rgb;",
    "    var texF0 = vec3f(0.0);",
    "    if (texColor.r == 1.0) { texF0.r = specF0.r; }",
    "    else if (texColor.r > 0.0 && material.specularColorLog.r > -1e29) { texF0.r = exp2(min(material.specularColorLog.r + log2(texColor.r), 0.0)) * specF90; }",
    "    if (texColor.g == 1.0) { texF0.g = specF0.g; }",
    "    else if (texColor.g > 0.0 && material.specularColorLog.g > -1e29) { texF0.g = exp2(min(material.specularColorLog.g + log2(texColor.g), 0.0)) * specF90; }",
    "    if (texColor.b == 1.0) { texF0.b = specF0.b; }",
    "    else if (texColor.b > 0.0 && material.specularColorLog.b > -1e29) { texF0.b = exp2(min(material.specularColorLog.b + log2(texColor.b), 0.0)) * specF90; }",
    "    specF0 = texF0;",
    "}",
    "var F0 = mix(specF0, albedo, metalness); var F90 = mix(specF90, 1.0, metalness); if (metalness >= 1.0) { F0 = albedo; F90 = 1.0; }",
    "let geoN = select(-normalize(in.normal), normalize(in.normal), gosxFrontFacing);",
    "let lobes = gosxSetupLobes(geoN, N, normalize(in.tangent), normalize(in.bitangent), in.uv, surfaceClearcoatRoughness, material.clearcoatNormalScale, material.sheenRoughness, material.sheenColor, surfaceSheen, material.iridescenceThicknessMin, material.iridescenceThicknessMax, material.anisotropy, material.anisotropyRotation, surfaceTransmission, material.pbrLobeMapMask);",
    "surfaceClearcoatRoughness = lobes.x; let transmission = lobes.y * (1.0 - metalness); gosxLastDiffuseAlbedo = vec4f(albedo * (1.0 - metalness) * (1.0 - transmission), 1.0); let iridescence = clamp(material.iridescence, 0.0, 1.0);",
    "if (iridescence > 0.0001) { F0 = mix(F0, gosxThinFilm(mix(1.0, 1.5, clamp(surfaceClearcoat, 0.0, 1.0)), material.iridescenceIOR, lobes.z, F0, NoV), iridescence); }",
    "let gosxLayer = gosxLayerSetup(NoV, roughness, F0, surfaceClearcoat, surfaceClearcoatRoughness); var Lo = vec3f(0.0); var indirectLight = vec3f(0.0);",
    "    let span = gosxLightSpan(in.clipPos.xy, in.worldPos);",
    "for (var ordinal = span.x; ordinal < span.y; ordinal++) { var i = ordinal; if (frame.clusteredLighting != 0u) { i = gosxClusterLightIndex(ordinal); }",
    "let light = lights[i]; let lightType = u32(light.position.w); let lightColor = light.color.rgb; let intensity = light.direction.w; let range = light.color.a; let decay = light.params.x;",
    "if (lightType == 0u) { if (env.lightModel == 1u) { indirectLight = indirectLight + lightColor * intensity; } else { Lo = Lo + albedo * lightColor * intensity; } continue; }",
    "if (lightType == 4u) { let hBlend = N.y * 0.5 + 0.5; let hemiColor = mix(light.groundPenumbra.rgb, lightColor, hBlend); if (env.lightModel == 1u) { indirectLight = indirectLight + hemiColor * intensity; } else { Lo = Lo + albedo * hemiColor * intensity; } continue; }",
    "if (gosxUseRectArea && lightType == 5u) { Lo = Lo + rectAreaLightRadiance(light, in.worldPos, N, V, albedo, roughness, metalness, F0, F90, NoV); continue; }",
    "var L: vec3f; var attenuation: f32 = 1.0;",
    "if (lightType == 1u) { L = light.areaHalfHeight.xyz; } else { let toLight = light.position.xyz - in.worldPos; let lightDist2 = dot(toLight, toLight); if (dot(N, toLight) <= 0.0 || (range > 0.0 && lightDist2 >= range * range)) { continue; } let dist = sqrt(lightDist2); L = toLight / max(dist, 0.0001); var cone: f32 = 1.0; if (lightType == 3u) { cone = spotConeAttenuation(L, light.areaHalfHeight.xyz, light.areaHalfWidth.x, light.areaHalfWidth.y); if (cone == 0.0) { continue; } } attenuation = pointLightAttenuation(dist, range, decay); if (lightType == 3u) { attenuation *= cone; } }",
    "let NdotL = max(dot(N, L), 0.0); if (attenuation == 0.0 || NdotL == 0.0) { continue; }",
    "var shadowAtten: f32 = 1.0;",
    "if (material.receiveShadow != 0u && i32(i) == shadow.lightIndex.x) { shadowAtten = shadowSlotFactor(shadowMap0, shadowSampler0, shadow.slot0, in.worldPos); }",
    "if (!gosxHardCascadePair && material.receiveShadow != 0u && i32(i) == shadow.lightIndex.y) { shadowAtten = shadowSlotFactor(shadowMap1, shadowSampler1, shadow.slot1, in.worldPos); }",
    "var atlasAtten: f32 = 1.0;",
    "if (!gosxHardCascadePair && material.receiveShadow != 0u && shadowAtlas.lightCount > 0u) { atlasAtten = gosxSampleShadowAtlas(i32(i), in.worldPos); }",
    "shadowAtten = min(shadowAtten, atlasAtten); if (shadowAtten == 0.0) { continue; }",
    "let lit = gosxDirectBRDF(N, V, L, albedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer, NoV, NdotL);",
    "let radiance = lightColor * intensity * attenuation; Lo = Lo + lit.color * radiance * NdotL * shadowAtten; gosxSpecularRadiance += lit.specular * radiance * NdotL * shadowAtten; }",
    "    // Environment hemisphere lighting.",
    "var ambient: vec3f; var specularEnvironment = vec3f(0.0);",
    "if (env.hasIBL != 0u) { let ibl = gosxImageLight(N, V, NoV, albedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer); ambient = ibl.color * env.envIntensity; specularEnvironment = ibl.specular * env.envIntensity;",
    "} else if (env.hasEnvMap != 0u) {",
    "let Nr = rotateEnvY(N, env.envRotation); let Rr = rotateEnvY(reflect(-V, gosxAnisoBentNormal(N, V, gosxAnisoB, roughness, gosxAnisoStrength)), env.envRotation); let Rc = rotateEnvY(reflect(-V, gosxCoatNormal), env.envRotation); let maxLod = env.envMapMaxLod;",
    "let envDiffuse = textureSampleLevel(envMapTex, envMapSampler, envEquirectUV(Nr), maxLod).rgb * albedo;",
    "let envSpecular = textureSampleLevel(envMapTex, envMapSampler, envEquirectUV(Rr), roughness * maxLod).rgb;",
    "let Fenv = fresnelSchlickRoughness(NoV, F0, F90, roughness); let FdielEnv = fresnelSchlickRoughness(NoV, specF0, specF90, roughness);",
    "let kDenv = (1.0 - max(FdielEnv.x, max(FdielEnv.y, FdielEnv.z))) * (1.0 - metalness);",
    "let envSh = gosxApplySheen(GosxLit((kDenv * envDiffuse * (1.0 - transmission) + envSpecular * Fenv * (1.0 - roughness * 0.65)) * env.envIntensity, envSpecular * Fenv * (1.0 - roughness * 0.65) * env.envIntensity), NoV, envDiffuse);",
    "let envLit = gosxCoatOver(envSh, textureSampleLevel(envMapTex, envMapSampler, envEquirectUV(Rc), gosxLayer.coatRoughness * maxLod).rgb * env.envIntensity, max(dot(gosxCoatNormal, V), 0.0), gosxLayer);",
    "ambient = envLit.color; specularEnvironment = envLit.specular;",
    "} else {",
    "let eA = env.ambientColor * env.ambientIntensity; let eS = env.skyColor * env.skyIntensity; let eG = env.groundColor * env.groundIntensity; let hemi = N.y * 0.5 + 0.5; let envDiffuse = eA + mix(eG, eS, hemi); let envHemiSpec = select(vec3f(0.0), (eA + mix(eG, eS, clamp(reflect(-V, N).y * 0.5 + 0.5, 0.0, 1.0))) * fresnelSchlickRoughness(NoV, F0, F90, roughness) * (1.0 - roughness * 0.65), env.lightModel == 1u);",
    "let hSh = gosxApplySheen(GosxLit(envDiffuse * albedo * (1.0 - transmission) * select(1.0, 1.0 - metalness, env.lightModel == 1u) + envHemiSpec, envHemiSpec), NoV, envDiffuse);",
    "let hemiLit = gosxCoatOver(hSh, envDiffuse, max(dot(gosxCoatNormal, V), 0.0), gosxLayer); ambient = hemiLit.color; specularEnvironment = hemiLit.specular; }",
    "if (env.hasIBL == 0u && env.hasEnvMap == 0u) { let reflectedTransmission = transmission * transmissionEnvironment(reflect(-V, N), roughness) * fresnelSchlickRoughness(NoV, specF0, specF90, roughness); ambient += reflectedTransmission; specularEnvironment += reflectedTransmission; }",
    "if (env.probeCount > 0u) { let probeLight = gosxLocalImageLight(GosxLit(ambient, specularEnvironment), in.worldPos, N, V, NoV, albedo, metalness, roughness, F0, F90, specF0, specF90, transmission, gosxLayer); ambient = probeLight.color; specularEnvironment = probeLight.specular; }",
    "if (env.lightModel == 1u) { ambient += indirectLight * albedo * (1.0 - metalness) * (1.0 - transmission); } ambient *= ambientOcclusion;",
    "gosxSpecularRadiance += specularEnvironment * ambientOcclusion;",
    "let emission = emissiveColor * emissiveStrength; var color = ambient + Lo + emission;",
    "if (material.rimStrength > 0.0001) { let rim = pow(clamp(1.0 - NoV, 0.0, 1.0), max(material.rimPower, 0.0001)) * material.rimStrength; color = color + material.rimColor * rim; }",
    "if (transmission > 0.0001) { let Ft = fresnelSchlickRoughness(NoV, specF0, specF90, roughness); color = color + transmission * (vec3f(1.0) - Ft) * volumeTransmission(in.worldPos, N, V, roughness, volumePathLength); }",
    "if (fog.hasFog != 0u) { let fogDist = length(in.worldPos - frame.cameraPos); let fogFactor = exp(-fog.fogDensity * fog.fogDensity * fogDist * fogDist); color = mix(fog.fogColor, color, clamp(fogFactor, 0.0, 1.0)); gosxSpecularRadiance *= clamp(fogFactor, 0.0, 1.0); }",
    "if (frame.toneMap != 4u) { if (frame.toneMap == 1u) { color = (color * (2.51 * color + vec3f(0.03))) / (color * (2.43 * color + vec3f(0.59)) + vec3f(0.14)); } else if (frame.toneMap == 2u) { color = color / (color + vec3f(1.0)); } else if (frame.toneMap == 3u) { let hejl = max(vec3f(0.0), color - vec3f(0.004)); color = clamp((hejl * (6.2 * hejl + vec3f(0.5))) / (hejl * (6.2 * hejl + vec3f(1.7)) + vec3f(0.06)), vec3f(0.0), vec3f(1.0)); } if (frame.toneMap != 3u) { color = gosxEncodeSRGB(color); } }",
    "return vec4f(color, select(blendOpacity, 1.0, alphaEnabled)); }",
    "@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f { return gosxPBRColor(in); }",
    "struct GosxSpecularOutput { @location(0) color: vec4f, @location(1) specular: vec4f };",
    "@fragment fn fragmentMainSpecular(in: VertexOutput) -> GosxSpecularOutput { let color = gosxPBRColor(in); return GosxSpecularOutput(color, vec4f(max(gosxSpecularRadiance, vec3f(0)), color.a)); }",
    "@fragment fn fragmentMainDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f { gosxFrontFacing = frontFacing; return gosxPBRColor( in ); }",
    "@fragment fn fragmentMainSpecularDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxSpecularOutput { gosxFrontFacing = frontFacing; let color = gosxPBRColor( in ); return GosxSpecularOutput(color, vec4f(max(gosxSpecularRadiance, vec3f(0)), color.a)); }",
    "struct GosxWBOITOutput { @location(0) accum: vec4f, @location(1) reveal: vec4f };",
    "override GOSX_WBOIT_WEIGHT_POWER: f32 = 3.0;",
    "override GOSX_WBOIT_DEPTH_SCALE: f32 = 1.0;",
    "fn gosxWBOITAccumOut(color: vec4f, viewZ: f32) -> GosxWBOITOutput { let a = clamp(color.a, 0.0, 1.0); let z = clamp(abs(viewZ) * GOSX_WBOIT_DEPTH_SCALE * 0.01, 0.0, 1.0); let w = clamp(a * pow(min(1.0, a * 10.0) + 0.01, 3.0) * 1e4 * pow(max(0.05, 1.0 - z * 0.9), clamp(GOSX_WBOIT_WEIGHT_POWER, 0.5, 8.0)), 0.01, 3000.0); return GosxWBOITOutput(vec4f(color.rgb * a * w, a * w), vec4f(a, 0.0, 0.0, 1.0)); }",
    "@fragment fn fragmentMainWBOIT(in: VertexOutput) -> GosxWBOITOutput { return gosxWBOITAccumOut(gosxPBRColor( in ), length(in.worldPos - frame.cameraPos)); }",
    "@fragment fn fragmentMainWBOITDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxWBOITOutput { gosxFrontFacing = frontFacing; return gosxWBOITAccumOut(gosxPBRColor( in ), length(in.worldPos - frame.cameraPos)); }",
    "struct GosxMRTOutput { @location(0) color: vec4f, @location(1) normalRoughness: vec4f };",
    "@fragment fn fragmentMainMRT(in: VertexOutput) -> GosxMRTOutput { return GosxMRTOutput(gosxPBRColor( in ), gosxLastNR); }",
    "@fragment fn fragmentMainMRTDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxMRTOutput { gosxFrontFacing = frontFacing; return GosxMRTOutput(gosxPBRColor( in ), gosxLastNR); }",
    "@fragment fn fragmentMainNormalRoughness(in: VertexOutput) -> @location(0) vec4f { let _c = gosxPBRColor( in ); return gosxLastNR; }",
    "@fragment fn fragmentMainNormalRoughnessDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f { gosxFrontFacing = frontFacing; let _c = gosxPBRColor( in ); return gosxLastNR; }",
    "struct GosxNormalSSS { @location(0) normalRoughness: vec4f, @location(1) mask: vec4f };",
    "@fragment fn fragmentMainNormalSSS(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxNormalSSS { gosxFrontFacing = frontFacing; let _c = gosxPBRColor(in); let strength = f32(material.pbrLobeMapMask >> 24u) / 255.0; return GosxNormalSSS(gosxLastNR, vec4f(0.0, 0.0, 0.0, select(strength, 0.0, material.unlit != 0u))); }",
    "struct GosxNormalAlbedo { @location(0) normalRoughness: vec4f, @location(1) diffuseAlbedo: vec4f };",
    "@fragment fn fragmentMainNormalAlbedo(in: VertexOutput) -> GosxNormalAlbedo { let _c = gosxPBRColor( in ); return GosxNormalAlbedo(gosxLastNR, gosxLastDiffuseAlbedo); }",
    "@fragment fn fragmentMainNormalAlbedoDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxNormalAlbedo { gosxFrontFacing = frontFacing; let _c = gosxPBRColor( in ); return GosxNormalAlbedo(gosxLastNR, gosxLastDiffuseAlbedo); }",
    "struct GosxNormalSSSAlbedo { @location(0) normalRoughness: vec4f, @location(1) mask: vec4f, @location(2) diffuseAlbedo: vec4f };",
    "@fragment fn fragmentMainNormalSSSAlbedo(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxNormalSSSAlbedo { gosxFrontFacing = frontFacing; let _c = gosxPBRColor( in ); let strength = f32(material.pbrLobeMapMask >> 24u) / 255.0; return GosxNormalSSSAlbedo(gosxLastNR, vec4f(0.0, 0.0, 0.0, select(strength, 0.0, material.unlit != 0u)), gosxLastDiffuseAlbedo); }",
    "@fragment fn fragmentMainNormalSSSAlbedoDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxNormalSSSAlbedo { gosxFrontFacing = frontFacing; let _c = gosxPBRColor( in ); let strength = f32(material.pbrLobeMapMask >> 24u) / 255.0; return GosxNormalSSSAlbedo(gosxLastNR, vec4f(0.0, 0.0, 0.0, select(strength, 0.0, material.unlit != 0u)), gosxLastDiffuseAlbedo); }",
    "@fragment fn fragmentMainNormalSSSDoubleSided(in: VertexOutput, @builtin(front_facing) frontFacing: bool) -> GosxNormalSSS { gosxFrontFacing = frontFacing; let _c = gosxPBRColor( in ); let strength = f32(material.pbrLobeMapMask >> 24u) / 255.0; return GosxNormalSSS(gosxLastNR, vec4f(0.0, 0.0, 0.0, select(strength, 0.0, material.unlit != 0u))); }",
  ].join("\n");
  var WGSL_SHADOW_VERTEX = `struct ShadowFrameUniforms { lightViewProjection: mat4x4f, };
@group(0) @binding(0) var<uniform> shadowFrame: ShadowFrameUniforms;
@vertex fn vertexMain(@location(0) position: vec3f) -> @builtin(position) vec4f { return shadowFrame.lightViewProjection * vec4f(position, 1.0); }`;
  var WGSL_SHADOW_INSTANCED_VERTEX = [
    WGSL_AFFINE_NORMAL,
    "struct ShadowFrameUniforms { lightViewProjection: mat4x4f, };",
    "struct VertexOutput { @builtin(position) clipPos: vec4f, @location(0) @interpolate(flat) orientation: f32, };",
    "struct VertexInput { @location(0) position: vec3f, @location(4) instanceMatrix0: vec4f, @location(5) instanceMatrix1: vec4f, @location(6) instanceMatrix2: vec4f, @location(7) instanceMatrix3: vec4f, };",
    "@group(0) @binding(0) var<uniform> shadowFrame: ShadowFrameUniforms;",
    "@vertex fn vertexMain(in: VertexInput) -> VertexOutput {",
    "let model = mat4x4f(in.instanceMatrix0, in.instanceMatrix1, in.instanceMatrix2, in.instanceMatrix3);",
    "return VertexOutput(shadowFrame.lightViewProjection * model * vec4f(in.position, 1.0), gosxAffineNormal(model, vec3f(0.0,0.0,1.0)).w);",
    "}",
  ].join("\n");
  var WGSL_SHADOW_FRAGMENT = `struct VertexOutput { @location(0) @interpolate(flat) orientation: f32, };
@fragment fn fragmentMain(in: VertexOutput, @builtin(front_facing) frontFacing: bool) { if (frontFacing != (in.orientation > 0.0)) { discard; } }`;
  var WGSL_COLOR_OUTPUT_STRUCT = "struct ColorOutput { @builtin(position) clipPos: vec4f, @location(0) color: vec4f, @location(1) material: vec3f, };";
  var WGSL_COLOR_INPUT_STRUCT = "struct ColorInput { @location(0) position: vec3f, @location(1) color: vec4f, @location(2) material: vec3f, };";
  var WGSL_SCENE_COLOR_FRAGMENT = `${WGSL_COLOR_OUTPUT_STRUCT}
@fragment fn fragmentMain(in: ColorOutput) -> @location(0) vec4f {
var c = in.color; var rgb = c.rgb; let k = floor(in.material.x + 0.5); let e = max(in.material.y, 0.0); let t = clamp(in.material.z, 0.0, 1.0);
if (k > 3.5) { rgb *= mix(0.78, 1.0, t); } else if (k > 2.5) { rgb *= (1.0 + e * 0.75); }
else if (k > 1.5) { rgb = mix(rgb, vec3f(0.92, 0.98, 1.0), 0.28 + t * 0.16); c.a *= 0.84; }
else if (k > 0.5) { rgb = mix(rgb, vec3f(0.84, 0.94, 1.0), 0.18 + t * 0.12); c.a *= 0.9; } else { rgb *= mix(0.9, 1.0, t); }
return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), clamp(c.a, 0.0, 1.0));
}`;
  var WGSL_SCENE_WORLD_COLOR_VERTEX = [
    WGSL_FRAME_STRUCTS,
    WGSL_COLOR_INPUT_STRUCT,
    WGSL_COLOR_OUTPUT_STRUCT,
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;",
    "@vertex fn vertexMain(in: ColorInput) -> ColorOutput { return ColorOutput(frame.projMatrix * frame.viewMatrix * vec4f(in.position, 1.0), in.color, in.material); }",
  ].join("\n");
  var WGSL_SCENE_CLIP_COLOR_VERTEX = [
    WGSL_COLOR_INPUT_STRUCT,
    WGSL_COLOR_OUTPUT_STRUCT,
    "@vertex fn vertexMain(in: ColorInput) -> ColorOutput { return ColorOutput(vec4f(in.position, 1.0), in.color, in.material); }",
  ].join("\n");
  var WGSL_SURFACE_VERTEX = [
    WGSL_FRAME_STRUCTS,
    "struct SurfaceInput { @location(0) position: vec3f, @location(1) uv: vec2f, };",
    "struct SurfaceOutput { @builtin(position) clipPos: vec4f, @location(0) uv: vec2f, };",
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;",
    "@vertex fn vertexMain(in: SurfaceInput) -> SurfaceOutput { return SurfaceOutput(frame.projMatrix * frame.viewMatrix * vec4f(in.position, 1.0), in.uv); }",
  ].join("\n");
  var WGSL_SURFACE_FRAGMENT = `${WGSL_MATERIAL_STRUCT}
struct SurfaceOutput { @builtin(position) clipPos: vec4f, @location(0) uv: vec2f, };
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(1) @binding(1) var albedoTex: texture_2d<f32>; @group(1) @binding(2) var albedoSamp: sampler;
@fragment fn fragmentMain(in: SurfaceOutput) -> @location(0) vec4f {
let sc = textureSample(albedoTex, albedoSamp, in.uv);
return vec4f(clamp(sc.rgb * material.albedo * (1.0 + max(material.emissive, 0.0) * 0.5), vec3f(0.0), vec3f(1.0)), clamp(sc.a * material.opacity, 0.0, 1.0));
}`;
  var WGSL_THICK_LINE_VERTEX = [
    WGSL_FRAME_STRUCTS,
    "struct ThickLineInput { @location(0) positionA: vec3f, @location(1) positionB: vec3f, @location(2) colorA: vec4f, @location(3) colorB: vec4f, @location(4) side: f32, @location(5) endpoint: f32, @location(6) width: f32, };",
    "struct ThickLineOutput { @builtin(position) clipPos: vec4f, @location(0) color: vec4f, };",
    "@group(0) @binding(0) var<uniform> frame: FrameUniforms;",
    "fn safeNDC(clip: vec4f) -> vec2f { return clip.xy / max(clip.w, 0.0001); }",
    "@vertex fn vertexMain(in: ThickLineInput) -> ThickLineOutput {",
    "let cA = frame.projMatrix * frame.viewMatrix * vec4f(in.positionA, 1.0); let cB = frame.projMatrix * frame.viewMatrix * vec4f(in.positionB, 1.0);",
    "let base = mix(cA, cB, clamp(in.endpoint, 0.0, 1.0)); let vp = max(vec2f(frame.viewportWidth, frame.viewportHeight), vec2f(1.0));",
    "var dir = safeNDC(cB) * (vp * 0.5) - safeNDC(cA) * (vp * 0.5); let len = length(dir);",
    "dir = select(vec2f(1.0, 0.0), dir / max(len, 0.0001), len >= 0.0001);",
    "let ndcOff = (vec2f(-dir.y, dir.x) * (in.side * max(in.width, 1.0) * 0.5)) / max(vp * 0.5, vec2f(0.0001));",
    "return ThickLineOutput(base + vec4f(ndcOff * base.w, 0.0, 0.0), mix(in.colorA, in.colorB, clamp(in.endpoint, 0.0, 1.0))); }",
  ].join("\n");
  var WGSL_THICK_LINE_FRAGMENT = `struct ThickLineOutput { @builtin(position) clipPos: vec4f, @location(0) color: vec4f, };
@fragment fn fragmentMain(in: ThickLineOutput) -> @location(0) vec4f { return vec4f(clamp(in.color.rgb, vec3f(0.0), vec3f(1.0)), clamp(in.color.a, 0.0, 1.0)); }`;

  // -----------------------------------------------------------------------
  // Post-processing shaders (WGSL)
  // -----------------------------------------------------------------------

  var WGSL_POST_VERTEX = `struct VertexOutput { @builtin(position) position: vec4f, @location(0) uv: vec2f, };
const positions = array<vec2f, 4>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(1.0, 1.0));
const uvs = array<vec2f, 4>(vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0), vec2f(1.0, 0.0));
@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> VertexOutput { return VertexOutput(vec4f(positions[vi], 0.0, 1.0), uvs[vi]); }`;
  var WGSL_POST_BLIT_FRAGMENT = "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;\n@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSample(inputTex, inputSamp, uv); }";
  // Complete Selena emissions, shared byte for byte with the native embeds.
  var WGSL_POST_TONEMAPPING_FRAGMENT = SCENE_SELENA_COMPOSE_PRESENT_WGSL;
  var WGSL_POST_BLOOM_BRIGHT_FRAGMENT = SCENE_SELENA_BLOOM_BRIGHT_WGSL;
  // -----------------------------------------------------------------------
  // shader-f16 in the post chain
  // -----------------------------------------------------------------------
  //
  // Half precision cuts register pressure and lets a GPU issue two lanes of
  // arithmetic per cycle. The win lands on the integrated and mobile parts where
  // GoSX is weakest, and it lands hardest on a shader that is a weighted average
  // of many texture taps.
  //
  // The post textures use RGBA16float. Blur and FXAA use bounded weights,
  // while tone mapping, bright extraction, and depth reconstruction stay f32.
  // Tests cover HDR inputs through the half and full precision variants.
  //
  // Where it is NOT safe, and why these shaders stay f32:
  //
  //   tone mapping   multiplies by exposure BEFORE clamping, so it is the one
  //                  post stage that handles values above 1 by design.
  //   SSAO and DOF   reconstruct view-space position from depth. A depth value
  //                  near the far plane loses metres of precision in f16.
  //   PBR lighting   sums an unbounded number of lights into an HDR colour, and
  //                  the GGX distribution divides by alpha squared. At roughness
  //                  0.02 that term is 1.6e-7, below the smallest normal f16
  //                  (6.1e-5), so it underflows to zero and the highlight
  //                  vanishes. This is the precision hazard f16 is famous for.
  //
  // vignette, colour grading, the bloom bright pass and the bloom composite are
  // one or two taps each. They are safe, but a single tap is not bandwidth bound,
  // so converting them would add bytes and buy nothing measurable.
  //
  // The variant is a two-line preamble. The body is written once against the
  // aliases, so there is no second copy of the shader to keep in step.
  function sceneWebGPUPostPrecisionPreamble(useF16: any) {
    if (!useF16) {
      return ["alias pf = f32;", "alias pf3 = vec3f;", ""];
    }
    return ["enable f16;", "alias pf = f16;", "alias pf3 = vec3h;", ""];
  }
  function sceneWebGPUPostShaderSource(bodyLines: any, useF16: any) {
    return sceneWebGPUPostPrecisionPreamble(useF16).concat(bodyLines).join("\n");
  }

  var WGSL_POST_BLUR_BODY = [
    "struct BlurParams { direction: vec2f, radius: f32, _pad0: f32, };",
    "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: BlurParams;",
    "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
    "let texDim = vec2f(textureDimensions(inputTex)); let texelSize = 1.0 / texDim; var result = pf3(textureSample(inputTex, inputSamp, uv).rgb) * pf(0.227027);",
    "let weights = vec4<pf>(pf(0.1945946), pf(0.1216216), pf(0.054054), pf(0.016216)); let radiusStep = clamp(params.radius * 0.35, 1.0, 4.0);",
    "for (var i = 0u; i < 4u; i = i + 1u) { let offset = params.direction * texelSize * f32(i + 1u) * radiusStep; result = result + pf3(textureSample(inputTex, inputSamp, uv + offset).rgb) * weights[i]; result = result + pf3(textureSample(inputTex, inputSamp, uv - offset).rgb) * weights[i]; }",
    "return vec4f(vec3f(result), 1.0); }",
  ];

  var WGSL_POST_BLUR_FRAGMENT = sceneWebGPUPostShaderSource(WGSL_POST_BLUR_BODY, false);
  var WGSL_POST_BLUR_FRAGMENT_F16 = sceneWebGPUPostShaderSource(WGSL_POST_BLUR_BODY, true);

  var WGSL_POST_BLOOM_COMPOSITE_FRAGMENT = `struct BloomCompositeParams { intensity: f32, _pad0: f32, _pad1: f32, _pad2: f32, };
@group(0) @binding(0) var sceneTex: texture_2d<f32>; @group(0) @binding(1) var sceneSamp: sampler; @group(0) @binding(2) var bloomTex: texture_2d<f32>; @group(0) @binding(3) var bloomSamp: sampler; @group(0) @binding(4) var<uniform> params: BloomCompositeParams;
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return vec4f(textureSample(sceneTex, sceneSamp, uv).rgb + textureSample(bloomTex, bloomSamp, uv).rgb * params.intensity, 1.0); }`;
  var WGSL_POST_VIGNETTE_FRAGMENT = `struct VignetteParams { intensity: f32, _pad0: f32, _pad1: f32, _pad2: f32, };
@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: VignetteParams;
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { let sampled = textureSample(inputTex, inputSamp, uv); return vec4f(sampled.rgb * (1.0 - smoothstep(0.3, 0.7, length(uv - 0.5) * params.intensity)), sampled.a); }`;
  var WGSL_POST_COLORGRADE_FRAGMENT = `struct ColorGradeParams { exposure: f32, contrast: f32, saturation: f32, _pad0: f32, };
@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var<uniform> params: ColorGradeParams;
@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { let sampled = textureSample(inputTex, inputSamp, uv); var color = mix(vec3f(0.5), sampled.rgb * params.exposure, params.contrast); let gray = dot(color, vec3f(0.2126, 0.7152, 0.0722)); return vec4f(max(mix(vec3f(gray), color, params.saturation), vec3f(0.0)), sampled.a); }`;

  // FXAA 3.11 quality-preset edge anti-aliasing — the chain-end pass. Uses
  // the same 2-binding (texture + sampler) layout as WGSL_POST_BLIT_FRAGMENT
  // (getPostBlitLayout) since FXAA has no tunable uniforms. Algorithm
  // mirrors the native render/bundle FXAA pass (render/bundle/postfx.go,
  // fxaa311WGSLTemplate) for cross-backend parity: green-channel luma edge
  // detection, local contrast search, 2-tap + 2-tap subpixel blend.
  // FXAA reads nine taps and blends four more. Every tap is an 8-bit UNORM in
  // [0, 1] and every blend weight is at most 1, so half precision is exact
  // against the storage format. The edge-direction vector stays f32: it is
  // divided by a reduction term as small as 1/128, and its result is multiplied
  // by the texel size, so a half-precision reciprocal would quantize the sample
  // offsets and shift where FXAA looks.
  var WGSL_POST_FXAA_BODY = [
    "@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler;",
    "fn greenLuma(c: pf3) -> pf { return c.g; }",
    "fn fxaaTap(uv: vec2f, o: vec2f, t: vec2f) -> pf3 { return pf3(textureSample(inputTex, inputSamp, uv + o * t).rgb); }",
    "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {",
    "let ts = 1.0 / vec2f(textureDimensions(inputTex));",
    "let nw = fxaaTap(uv, vec2f(-1.0, -1.0), ts); let ne = fxaaTap(uv, vec2f(1.0, -1.0), ts); let sw = fxaaTap(uv, vec2f(-1.0, 1.0), ts); let se = fxaaTap(uv, vec2f(1.0, 1.0), ts); let rgbM = fxaaTap(uv, vec2f(0.0), ts);",
    "let lNW = greenLuma(nw); let lNE = greenLuma(ne); let lSW = greenLuma(sw); let lSE = greenLuma(se); let lM = greenLuma(rgbM);",
    "let lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE))); let lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));",
    "var dir = vec2f(-f32((lNW + lNE) - (lSW + lSE)), f32((lNW + lSW) - (lNE + lSE)));",
    "let dr = max(f32(lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);",
    "dir = clamp(dir * (1.0 / (min(abs(dir.x), abs(dir.y)) + dr)), vec2f(-8.0), vec2f(8.0)) * ts;",
    "let rgbA = pf(0.5) * (fxaaTap(uv, dir, vec2f(1.0 / 3.0 - 0.5)) + fxaaTap(uv, dir, vec2f(2.0 / 3.0 - 0.5)));",
    "let rgbB = rgbA * pf(0.5) + pf(0.25) * (fxaaTap(uv, dir, vec2f(-0.5)) + fxaaTap(uv, dir, vec2f(0.5)));",
    "let lB = greenLuma(rgbB); return vec4f(vec3f(select(rgbB, rgbA, lB < lMin || lB > lMax)), 1.0); }",
  ];

  var WGSL_POST_FXAA_FRAGMENT = sceneWebGPUPostShaderSource(WGSL_POST_FXAA_BODY, false);
  var WGSL_POST_FXAA_FRAGMENT_F16 = sceneWebGPUPostShaderSource(WGSL_POST_FXAA_BODY, true);

  var POST_DEPTH_VIEW_WGSL = "\n@group(0) @binding(0) var inputTex: texture_2d<f32>; @group(0) @binding(1) var inputSamp: sampler; @group(0) @binding(2) var depthTex: texture_depth_2d;\nfn depthAt(uv: vec2f) -> f32 { let dims = vec2f(textureDimensions(depthTex)); let p = vec2i(clamp(uv * dims, vec2f(0), dims - vec2f(1))); return textureLoad(depthTex, p, 0); }\nfn viewAt(uv: vec2f, d: f32) -> vec3f { let m = params.projection; let ndc = vec3f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, d * 2.0 - 1.0); let z = (m[3].z - ndc.z * m[3].w) / (ndc.z * m[2].w - m[2].z); let w = m[2].w * z + m[3].w; return vec3f((ndc.xy * w - m[2].xy * z - m[3].xy) / vec2f(m[0].x, m[1].y), z); }\nfn normalAt(uv: vec2f, p: vec3f) -> vec3f { let t = 1.0 / vec2f(textureDimensions(depthTex)); let l = viewAt(uv - vec2f(t.x, 0), depthAt(uv - vec2f(t.x, 0))); let r = viewAt(uv + vec2f(t.x, 0), depthAt(uv + vec2f(t.x, 0))); let a = viewAt(uv - vec2f(0, t.y), depthAt(uv - vec2f(0, t.y))); let b = viewAt(uv + vec2f(0, t.y), depthAt(uv + vec2f(0, t.y))); let dx = select(p - l, r - p, abs(r.z - p.z) < abs(p.z - l.z)); let dy = select(p - b, a - p, abs(a.z - p.z) < abs(p.z - b.z)); var n = cross(dx, dy); n = n / max(length(n), 0.000001); let viewRay = select(p, vec3f(0, 0, -1), params.projection[2].w == 0.0); return select(n, -n, dot(n, viewRay) > 0.0); }";
  var WGSL_POST_SSAO_FRAGMENT = [
    "struct SSAOParams { projection: mat4x4f, settings: vec4f, texel: vec4f, };\n@group(0) @binding(3) var<uniform> params: SSAOParams;",
    POST_DEPTH_VIEW_WGSL,
    "@fragment fn fragmentMain(@builtin(position) pos: vec4f, @location(0) uv: vec2f) -> @location(0) vec4f {",
    "let src = textureSample(inputTex, inputSamp, uv); let centerDepth = depthAt(uv); if (centerDepth >= 0.9999) { return src; }",
    "let p = viewAt(uv, centerDepth); let n = normalAt(uv, p); let pxRadius = clamp(params.settings.x, 1.0, 64.0); let bias = max(params.settings.z, 0.005);",
    "let ang0 = fract(52.9829189 * fract(dot(pos.xy, vec2f(0.06711056, 0.00583715)))) * 6.2831853; let maxR = max(0.08, pxRadius * max(abs(p.z), 0.5) * params.texel.x * 2.0);",
    "var occlusion = 0.0; for (var i = 0u; i < 8u; i = i + 1u) { let a = ang0 + f32(i) * 2.3999632; let suv = uv + vec2f(cos(a), sin(a)) * params.texel.xy * (pxRadius * (f32(i) + 0.5) * 0.125); let sd = depthAt(suv); if (sd < 0.9999) { let diff = viewAt(suv, sd) - p; let dist = length(diff); if (dist > 1e-4) { occlusion += clamp(dot(n, diff / dist) - bias, 0.0, 1.0) * (1.0 - smoothstep(0.0, maxR, dist)); } } }",
    "return vec4f(src.rgb * (1.0 - clamp((occlusion * 0.2) * clamp(params.settings.y, 0.0, 2.0), 0.0, 0.92)), src.a); }",
  ].join("\n");

  // -----------------------------------------------------------------------
  // Buffer / Uniform Helpers
  // -----------------------------------------------------------------------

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

  // -----------------------------------------------------------------------
  // Frustum Plane Extraction (browser-side parity with native cull.go)
  // -----------------------------------------------------------------------
  // extractFrustumPlanesJS + instancePassesCullTest are defined in
  // 11-scene-math.ts (shared by both this WebGPU renderer and 16-scene-webgl.js).
  //
  // This renderer passes scratchSelenaViewProjection (post-depth-remap, WebGPU
  // [0,1] clip convention) so the near=R2 half-depth formula is correct for
  // what the GPU actually clips.

  // -----------------------------------------------------------------------
  // Pipeline Cache
  // -----------------------------------------------------------------------

  // Build a cache key from pipeline configuration parameters.
  // Pipeline depth state: `depth` is the depth-write boolean, or "always" / "bias" for an overlay object (never writes depth).
  function wgpuDepthStencil(depth: any) { var bias = depth === "bias" ? sceneOverlayBias() : null;
    return { format: "depth24plus", depthWriteEnabled: Boolean(depth) && !bias && depth !== "always", depthCompare: depth === "always" ? "always" : "less-equal", ...(bias && { depthBias: bias.units, depthBiasSlopeScale: bias.slope }) }; }
  function wgpuPipelineKey(shaderVariant: any, blendMode: any, depthWrite: any, targetFormat: any, depthFormat: any, sampleCount: any) {
    return shaderVariant + "|" + blendMode + "|" + (depthWrite === "always" || depthWrite === "bias" ? depthWrite : depthWrite ? "1" : "0") + "|" + targetFormat + "|" + (depthFormat || "") + "|" + Math.max(1, Math.floor(sampleCount || 1));
  }

  // -----------------------------------------------------------------------
  // Texture Management
  // -----------------------------------------------------------------------

  // KTX2 block-texture path.
  //
  // 19a-scene-ktx2.ts publishes window.__gosx_scene3d_ktx2 and ships in the
  // lazily fetched glTF chunk, because only a model asset carries a .ktx2
  // texture. This renderer therefore resolves the reader at call time and
  // falls back to the image path when the chunk is absent.
  //
  // Registering wgpuUploadKTX2Texture on
  // window.__gosx_scene3d_ktx2_texture_loader is what opens the variant swap in
  // 19-scene-gltf.js. Until a renderer registers a loader, the swap keeps
  // serving the PNG or JPEG URI, because a .ktx2 URI in an image element is a
  // broken texture.
  function wgpuIsKTX2URL(url: any) {
    return typeof url === "string" && /\.ktx2(\?|#|$)/.test(url);
  }

  function wgpuKTX2API() {
    return typeof window !== "undefined" && window.__gosx_scene3d_ktx2
      ? window.__gosx_scene3d_ktx2
      : null;
  }
  function wgpuNotifyTextureSettled(record: any) {
    if (record && typeof notifySceneTextureLoaded === "function") {
      notifySceneTextureLoaded(record.src, Boolean(record.loaded && !record.failed));
    }
    var generation = record && record.generation;
    if (
      !record ||
      record.disposed ||
      !generation ||
      generation.disposed ||
      typeof generation.onResourceReady !== "function"
    ) {
      return;
    }
    generation.onResourceReady();
  }
  // wgpuUploadKTX2Texture fetches, decodes and uploads one KTX2 container into
  // an existing cache record.
  //
  // Every failure marks the record failed and warns. It never leaves the record
  // in the loaded state with the 1x1 placeholder still bound, because a blank
  // texture that reports success is worse than a visible failure: the three
  // failure paths the reader raises are a fetch that does not return 200, a
  // format this device cannot sample, and a level whose byte length disagrees
  // with its block arithmetic.
  // The signature is (context, url, record), the same shape the WebGL2
  // uploader uses, because both are published on the one gate global.
  function wgpuUploadKTX2Texture(device: any, url: any, record: any) {
    var ktx2 = wgpuKTX2API();
    if (!ktx2 || typeof ktx2.load !== "function" || typeof ktx2.uploadWebGPU !== "function") {
      wgpuFailTextureRecord(record);
      return Promise.resolve(record);
    }
    return ktx2.load(url).then(function(image: any) {
      var texture = ktx2.uploadWebGPU(device, image, { label: "gosx.ktx2:" + url, copySrc: image.faces === 6 });
      if (wgpuTextureRecordDisposed(record)) { destroyRendererGPUResource(texture); return record; }
      destroyRendererGPUResource(record.texture);
      Object.assign(record, {
        texture, view: texture.createView({ dimension: image.faces === 6 ? "cube" : "2d" }),
        width: image.width, height: image.height, faces: image.faces, layers: image.layers,
        levels: image.levels.length, vkFormat: image.vkFormat, keyValues: image.keyValues || {},
        ktx2: true, loaded: true, pending: false,
      });
      wgpuNotifyTextureSettled(record);
      return record;
    }).catch(function(error: any) {
      if (wgpuTextureRecordDisposed(record)) return record;
      wgpuFailTextureRecord(record, error?.message ? error.message : String(error));
      try { console.warn("[gosx] KTX2 " + url + " failed: " + record.error); } catch (_e) {}
      return record;
    });
  }
  async function wgpuPublishMipStreamTexture(device: any, ktx2: any, record: any, image: any, url: string, preview: boolean) {
    if (wgpuTextureRecordDisposed(record)) return false;
    let texture, view, failure;
    device.pushErrorScope("validation");
    try {
      texture = ktx2.uploadWebGPU(device, image, { label: "gosx.ktx2:" + url });
      view = texture.createView({ dimension: "2d" });
    } catch (error) {
      failure = error;
    }
    const gpuError = await device.popErrorScope();
    if (wgpuTextureRecordDisposed(record) || failure || gpuError) {
      destroyRendererGPUResource(texture);
      if (failure || gpuError) throw failure || gpuError;
      return false;
    }
    if (record.refining) record.generation.retiredTextures.push(record.texture);
    else destroyRendererGPUResource(record.texture);
    Object.assign(record, {
      texture, view, width: image.width, height: image.height, levels: image.levels.length,
      faces: 1, layers: 1, vkFormat: image.vkFormat, keyValues: image.keyValues,
      ktx2: true, loaded: true, pending: preview, refining: preview,
    });
    wgpuNotifyTextureSettled(record);
    return true;
  }
  async function wgpuLoadMipStream(device: any, ktx2: any, record: any) {
    const { previewURI, refinementURI } = record.descriptor;
    const controller = record.mipStreamRequest = new AbortController();
    const load = (url: string) => ktx2.load(url, { credentials: "same-origin", signal: controller.signal });
    const warn = (url: string, error: any) => console.warn("[gosx] KTX2 mip " + url + ": " + (error?.message || error));
    let stage = previewURI;
    try {
      const preview = ktx2.mipPart(await load(previewURI), "preview");
      if (!await wgpuPublishMipStreamTexture(device, ktx2, record, preview, previewURI, true)) return;
      // Defer refinement until the mount has submitted a usable preview.
      await new Promise<void>(resolve => record.generation.textureRefinements.add(resolve));
      if (wgpuTextureRecordDisposed(record)) return;
      stage = refinementURI;
      const full = ktx2.mipPart(await load(refinementURI), "head", preview);
      await wgpuPublishMipStreamTexture(device, ktx2, record, full, refinementURI, false);
    } catch (error) {
      if (wgpuTextureRecordDisposed(record)) return;
      warn(stage, error);
      try {
        const fallback = ktx2.mipPart(await load(record.src), "fallback");
        await wgpuPublishMipStreamTexture(device, ktx2, record, fallback, record.src, false);
      } catch (fallbackError) {
        if (wgpuTextureRecordDisposed(record)) return;
        warn(record.src, fallbackError);
        record.pending = record.refining = false;
        record.failed = !record.loaded;
        record.refinementFailed = record.loaded;
        wgpuNotifyTextureSettled(record);
      }
    } finally {
      record.mipStreamRequest = null;
    }
  }
  function wgpuStartTextureRefinements(generation: any) {
    for (const start of generation.textureRefinements) start();
    generation.textureRefinements.clear();
  }
  function wgpuReleaseRetiredTextures(generation: any) {
    for (const texture of generation.retiredTextures) destroyRendererGPUResource(texture);
    generation.retiredTextures.length = 0;
  }
  function wgpuTextureDescriptor(raw: any, url: any, fallbackRole: any, fallbackColorSpace: any) {
    var descriptor = raw && typeof raw === "object" ? raw : {}, t = function(s: any) { return typeof s === "string" ? s.trim() : ""; };
    return {
      uri: (typeof sceneTextAtlasURL === "function" ? sceneTextAtlasURL : String)(t(descriptor.uri) || String(url || "").trim()),
      role: typeof descriptor.role === "string" ? descriptor.role.trim().toLowerCase() : String(fallbackRole || ""),
      colorSpace: t(descriptor.colorSpace)
        .toLowerCase()
        || String(fallbackColorSpace || "linear"),
      view: t(descriptor.view).toLowerCase() || "2d",
      format: t(descriptor.format).toLowerCase(),
      mipLevels: Math.max(0, Math.floor(sceneNumber(descriptor.mipLevels, 0))),
      width: Math.max(0, Math.floor(sceneNumber(descriptor.width, 0))),
      height: Math.max(0, Math.floor(sceneNumber(descriptor.height, 0))),
      faces: Math.max(0, Math.floor(sceneNumber(descriptor.faces, 0))),
      previewURI: t(descriptor.previewURI),
      refinementURI: t(descriptor.refinementURI),
      wrapS: [33071, 33648, 10497].indexOf(descriptor.wrapS) >= 0 ? descriptor.wrapS : ((descriptor.role || fallbackRole) === "normal" ? 10497 : 33071),
      wrapT: [33071, 33648, 10497].indexOf(descriptor.wrapT) >= 0 ? descriptor.wrapT : ((descriptor.role || fallbackRole) === "normal" ? 10497 : 33071),
    };
  }
  function wgpuTextureCacheKey(descriptor: any, generation?: any) {
    var parts = [descriptor.uri, descriptor.role, descriptor.colorSpace, descriptor.view, descriptor.format, descriptor.width, descriptor.height, descriptor.faces, descriptor.mipLevels, descriptor.previewURI, descriptor.refinementURI, descriptor.wrapS, descriptor.wrapT];
    var uri = descriptor.uri, preview = descriptor.previewURI, refinement = descriptor.refinementURI;
    if (generation && !generation.disposed && typeof uri === "string" && uri.length >= 512 && uri.length + (typeof preview === "string" ? preview.length : 0) + (typeof refinement === "string" ? refinement.length : 0) <= 131072) {
      var keys = generation.longTextureKeys || (generation.longTextureKeys = new Map());
      var previous = keys.get(uri);
      if (previous && parts.every((part: any, index: number) => Object.is(part, previous.parts[index])))
        return previous.key;
      var key = parts.join("\u0000");
      if (keys.size >= 8) {
        keys.delete(keys.keys().next().value);
      }
      keys.set(uri, { parts: parts.slice(), key: key });
      return key;
    }
    return parts.join("\u0000");
  }
  var wgpuMaterialSamplerCache = new WeakMap();
  function wgpuMaterialSampler(device: any, linearSampler: any, rawDescriptor: any, role: any, owner?: any) {
    var descriptor = wgpuTextureDescriptor(rawDescriptor, "", role, "linear"), keyOwner = owner || device;
    var cache = wgpuMaterialSamplerCache.get(keyOwner);
    if (!cache) wgpuMaterialSamplerCache.set(keyOwner, cache = new Map());
    var key = descriptor.wrapS + ":" + descriptor.wrapT;
    if (!cache.has(key)) {
      const am = (w: number) => w === 33071 ? "clamp-to-edge" : (w === 33648 ? "mirror-repeat" : "repeat");
      cache.set(key, device.createSampler({ addressModeU: am(descriptor.wrapS), addressModeV: am(descriptor.wrapT), magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", maxAnisotropy: 8 }));
    }
    return cache.get(key);
  }
  // Owner-keyed mip pipeline cache (falls back to device when owner omitted).
  var wgpuTextureMipCaches = new WeakMap();
  function wgpuGenerateTextureMips(device: any, texture: any, format: string, levels: number, owner?: any) {
    if (levels <= 1) return Promise.resolve();
    var keyOwner = owner || device;
    var cache = wgpuTextureMipCaches.get(keyOwner);
    if (!cache) wgpuTextureMipCaches.set(keyOwner, cache = new Map());
    var resources = cache.get(format);
    var error: any = null;
    device.pushErrorScope("validation");
    try {
      if (!resources) {
        var layout = wgpuBGL(device, "", [[_fT], [{ sampler: { type: "filtering" } }]]);



        resources = {
          layout: layout,
          sampler: device.createSampler({ minFilter: "linear", magFilter: "linear" }),
          pipeline: device.createRenderPipeline({
            label: "gosx-texture-mips-" + format,
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            vertex: { module: device.createShaderModule({ code: WGSL_POST_VERTEX }), entryPoint: "vertexMain" },
            fragment: { module: device.createShaderModule({ code: WGSL_POST_BLIT_FRAGMENT }), entryPoint: "fragmentMain", targets: [{ format: format }] },
            primitive: { topology: "triangle-strip" },
          }),
        };
        cache.set(format, resources);
      }
      var encoder = device.createCommandEncoder({ label: "gosx-texture-mips" });
      for (var level = 1; level < levels; level++) {
        var group = device.createBindGroup({ layout: resources.layout, entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: resources.sampler },
        ] });
        var pass = encoder.beginRenderPass({ label: "gosx-texture-mip-" + level, colorAttachments: [{
          view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }),
          loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store",
        }] });
        pass.setPipeline(resources.pipeline);
        pass.setBindGroup(0, group);
        pass.draw(4);
        pass.end();
      }
      // Queue order keeps mip generation between upload and publication.
      device.queue.submit([encoder.finish()]);
    } catch (failure) { error = failure; }
    // Pop before yielding: concurrent image loads cannot swap device scopes.
    return Promise.resolve(device.popErrorScope()).then(function(failure) {
      if (error || failure) throw error || failure;
    }).catch(function(failure) {
      if (cache.get(format) === resources) cache.delete(format);
      throw failure;
    });
  }
  function wgpuCreateImageTexture(device: any, width: number, height: number, colorSpace: string) {
    var format = colorSpace === "srgb" ? "rgba8unorm-srgb" : "rgba8unorm";
    var levels = Math.floor(Math.log2(Math.max(1, width, height))) + 1;
    return { format: format, levels: levels, texture: device.createTexture({
      size: [width, height, 1], format: format, mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    }) };
  }
  function wgpuTextureRecordDisposed(record: any): boolean { return !!(record.disposed || record.generation && record.generation.disposed); }
  function wgpuEnvMapMaxLod(envMap: any): number {
    return envMap.active ? Math.max(0, sceneNumber(envMap.record && envMap.record.levels, 1) - 1) : 0;
  }
  function wgpuLoadTexture(device: any, url: any, cache: any, rawDescriptor: any, fallbackRole: any, fallbackColorSpace: any, retryFailed = false) {
    if (!cache) return null;
    var descriptor = wgpuTextureDescriptor(rawDescriptor, url, fallbackRole, fallbackColorSpace);
    var key = descriptor.uri;
    if (!key) return null;
    var cacheKey = wgpuTextureCacheKey(descriptor, cache._gosxGeneration);
    var cached = cache.get(cacheKey);
    if (cached) {
      if (retryFailed && cached.failed && !wgpuTextureRecordDisposed(cached)) {
        cached.failed = false;
        cached.loaded = false;
        cached.pending = true;
        cached.error = undefined;
        wgpuStartTextureLoad(device, cached);
      }
      return cached;
    }
    // Placeholder: 1x1 white pixel.
    var cube = descriptor.view === "cube";
    var placeholderTex = cube ? wgpuCreatePlaceholderCubeTexture(device) : device.createTexture({
      size: [1, 1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (!cube) {
      device.queue.writeTexture(
        { texture: placeholderTex },
        new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4 },
        [1, 1, 1]
      );
    }
    var record = {
      texture: placeholderTex,
      view: placeholderTex.createView({ dimension: cube ? "cube" : "2d" }),
      src: key,
      descriptor: descriptor,
      colorSpace: "",
      levels: 1,
      loaded: false,
      pending: true,
      failed: false,
      generation: cache._gosxGeneration || null,
      disposed: false,
    };
    cache.set(cacheKey, record);
    wgpuStartTextureLoad(device, record);
    return record;
  }
  function wgpuLooksHDR(url: any): boolean {
    var key = typeof url === "string" ? url.trim().toLowerCase() : "";
    return key.endsWith(".hdr") || key.indexOf(".hdr?") >= 0 || key.indexOf(".hdr#") >= 0;
  }
  function wgpuFailTextureRecord(record: any, message?: string) {
    record.failed = true;
    record.pending = false;
    if (message) record.error = message;
    wgpuNotifyTextureSettled(record);
  }
  function wgpuApplyUploadedTex(record: any, tex: any, levels: number, colorSpace: string, hdr?: boolean) {
    record.texture.destroy();
    record.texture = tex; record.view = tex.createView(); record.levels = levels;
    record.colorSpace = colorSpace; if (hdr) record.hdr = true;
    record.loaded = true; record.pending = false;
    wgpuNotifyTextureSettled(record);
  }
  function wgpuLoadHDRTexture(device: any, record: any): boolean {
    var key = record.src;
    if (record.descriptor.view === "cube" || !wgpuLooksHDR(key)) return false;
    window.__gosx_scene3d_api.loadHDR(key).then(async function([buffer, api]: [ArrayBuffer, any]) {
      if (wgpuTextureRecordDisposed(record)) return;
      var half = api.half(api.parse(buffer));
      var levels = Math.floor(Math.log2(Math.max(1, half.width, half.height))) + 1;
      var tex = device.createTexture({
        size: [half.width, half.height, 1], format: "rgba16float", mipLevelCount: levels,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      try {
        device.queue.writeTexture({ texture: tex }, half.data, { bytesPerRow: half.width * 8, rowsPerImage: half.height }, [half.width, half.height, 1]);
        await wgpuGenerateTextureMips(device, tex, "rgba16float", levels, record.generation?._owner);
        if (wgpuTextureRecordDisposed(record)) { tex.destroy(); return; }
        wgpuApplyUploadedTex(record, tex, levels, "linear", true);
      } catch (err) { tex.destroy(); throw err; }
    }).catch(function(err: any) {
      if (!wgpuTextureRecordDisposed(record)) wgpuFailTextureRecord(record, String(err?.message || err));
    });
    return true;
  }
  function wgpuStartKTX2Load(device: any, record: any): boolean {
    var descriptor = record.descriptor, key = record.src, ktx2 = wgpuKTX2API();
    if (!wgpuIsKTX2URL(key) || !ktx2) return false;
    if (typeof ktx2.mipPart === "function" && descriptor.view !== "cube" && descriptor.colorSpace === "linear" && record.generation?.textureRefinements &&
        device.features?.has("texture-compression-bc") &&
        wgpuIsKTX2URL(descriptor.previewURI) && wgpuIsKTX2URL(descriptor.refinementURI)) {
      void wgpuLoadMipStream(device, ktx2, record);
      return true;
    }
    wgpuUploadKTX2Texture(device, key, record);
    return true;
  }
  function wgpuStartTextureLoad(device: any, record: any) {
    var descriptor = record.descriptor, key = record.src;
    var cube = descriptor.view === "cube";
    if (typeof wgpuLoadHDRTexture === "function" && wgpuLoadHDRTexture(device, record)) return record;
    // KTX2 uploads supplied mips through its decoder, outside the Image path.
    if (typeof wgpuStartKTX2Load === "function" && wgpuStartKTX2Load(device, record)) return record;
    if (cube) {
      wgpuFailTextureRecord(record, "cube descriptors require a KTX2 upload path");
    } else if (typeof Image === "function") {
      var image = new Image();
      record.image = image;
      image.onload = function() {
        if (record.image !== image || wgpuTextureRecordDisposed(record)) return;
        // Preserve base/specular RGB under transparent pixels and MASK alpha
        // by decoding/copying these roles unpremultiplied.
        var needsUnpremultipliedAlpha = ["specular-color", "base-color"].indexOf(descriptor.role) >= 0;
        var w = image.width;
        var h = image.height;
        if (!w || !h) { image.onerror(""); return; }
        var imageTexture = wgpuCreateImageTexture(device, w, h, descriptor.colorSpace);
        var tex = imageTexture.texture;
        // Canvas makes SVG foreignObject pixels readable by Chromium WebGPU.
        var isHTMLTexture = key.indexOf("data:image/svg+xml") === 0 && key.indexOf("foreignObject") >= 0;
        var htmlCanvas = null;
        if (isHTMLTexture && typeof document !== "undefined" && document.createElement) {
          htmlCanvas = document.createElement("canvas");
          htmlCanvas.width = w; htmlCanvas.height = h;
          var htmlContext = htmlCanvas.getContext("2d");
          if (htmlContext) htmlContext.drawImage(image, 0, 0);
        }
        if (htmlCanvas && htmlContext) {
          var imagePromise = Promise.resolve(htmlCanvas);
        } else if (typeof createImageBitmap === "function") {
          var bitmapOptions = needsUnpremultipliedAlpha ? { premultiplyAlpha: "none" } : undefined;
          imagePromise = createImageBitmap(image, bitmapOptions as any) as any;
        }
        if (imagePromise) {
          imagePromise.then(async function(bitmap) {
            try {
              if (record.image !== image || wgpuTextureRecordDisposed(record)) { tex.destroy(); return; }
              device.queue.copyExternalImageToTexture(
                { source: bitmap },
                needsUnpremultipliedAlpha || isHTMLTexture ? { texture: tex, premultipliedAlpha: false } : { texture: tex },
                [w, h]
              );
              await wgpuGenerateTextureMips(device, tex, imageTexture.format, imageTexture.levels, record.generation?._owner);
              if (record.image !== image || wgpuTextureRecordDisposed(record)) { tex.destroy(); return; }
              wgpuApplyUploadedTex(record, tex, imageTexture.levels, descriptor.colorSpace === "srgb" ? "srgb" : "linear");
            } finally {
              if (typeof ImageBitmap !== "undefined" && bitmap instanceof ImageBitmap) bitmap.close();
            }
          }).catch(function() {
            tex.destroy();
            if (record.image === image && !wgpuTextureRecordDisposed(record)) wgpuFailTextureRecord(record);
          });
        } else {
          wgpuFailTextureRecord(record);
        }
      };
      image.onerror = function() {
        if (record.image === image && !wgpuTextureRecordDisposed(record)) wgpuFailTextureRecord(record);
      };
      image.crossOrigin = "anonymous";
      image.src = key;
    } else {
      wgpuFailTextureRecord(record);
    }
  }
  function wgpuWaterCubeMapFaceURLs(value: any) {
    var base = typeof value === "string" ? value.trim() : "";
    if (!base) return null;
    if (base.indexOf("{face}") >= 0) {
      return ["xpos", "xneg", "ypos", "yneg", "zpos", "zneg"].map(function(face) {
        return base.replace("{face}", face);
      });
    }
    if (base.charAt(base.length - 1) !== "/") base += "/";
    return ["xpos.jpg", "xneg.jpg", "ypos.jpg", "yneg.jpg", "zpos.jpg", "zneg.jpg"].map(function(face) {
      return base + face;
    });
  }
  function wgpuCreatePlaceholderCubeTexture(device: any) {
    var tex = device.createTexture({
      size: [1, 1, 6],
      format: "rgba8unorm",
      dimension: "2d",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    var faces = new Uint8Array([
      150, 190, 210, 255,
      110, 155, 180, 255,
      190, 220, 232, 255,
      190, 220, 232, 255,
      125, 170, 195, 255,
      90, 135, 165, 255,
    ]);
    for (var i = 0; i < 6; i++) {
      device.queue.writeTexture(
        { texture: tex, origin: [0, 0, i] },
        faces.subarray(i * 4, i * 4 + 4),
        { bytesPerRow: 4, rowsPerImage: 1 },
        [1, 1, 1]
      );
    }
    return tex;
  }
  function wgpuLoadCubeTexture(device: any, value: any, cache: any) {
    if (!cache) return null;
    var urls = wgpuWaterCubeMapFaceURLs(value);
    if (!urls) return null;
    var key = "cube:" + urls.join("|");
    if (cache.has(key)) return cache.get(key);
    var placeholder = wgpuCreatePlaceholderCubeTexture(device);
    var record = {
      texture: placeholder,
      view: placeholder.createView({ dimension: "cube" }),
      src: key,
      faces: urls,
      loaded: false,
      pending: true,
      failed: false,
    };
    const fail = () => { record.failed = true; record.pending = false; wgpuNotifyTextureSettled(record); };
    cache.set(key, record);
    if (typeof Image !== "function" || typeof createImageBitmap !== "function") { fail(); return record; }
    var images = new Array(6), loaded = 0, failed = false;
    function finishIfReady() {
      if (failed || loaded !== 6) return;
      var w = images[0].width, h = images[0].height;
      if (!w || !h) { fail(); return; }
      var tex = device.createTexture({ size: [w, h, 6], format: "rgba8unorm", dimension: "2d", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      Promise.all(images.map((im: any) => createImageBitmap(im))).then((bitmaps: any[]) => {
        if (wgpuTextureRecordDisposed(record)) {
          bitmaps.forEach((bitmap) => bitmap.close());
          tex.destroy();
          return;
        }
        bitmaps.forEach((bitmap, faceIndex) => {
          try { device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex, origin: [0, 0, faceIndex] }, [w, h]); }
          finally { bitmap.close(); }
        });
        record.texture.destroy(); record.texture = tex; record.view = tex.createView({ dimension: "cube" });
        record.loaded = true; record.pending = false;
        wgpuNotifyTextureSettled(record);
      }).catch(() => { tex.destroy(); fail(); });
    }
    urls.forEach(function(url, index) {
      var image = new Image();
      image.onload = () => { images[index] = image; loaded++; finishIfReady(); };
      image.onerror = () => { failed = true; fail(); };
      image.crossOrigin = "anonymous"; image.src = url;
    });
    return record;
  }
  // -----------------------------------------------------------------------
  // Bind Group Layout Definitions
  // -----------------------------------------------------------------------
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
    entries.push(b(17, { buffer: { type: "uniform" } }), b(18, { buffer: { type: "read-only-storage" } }), b(19, { buffer: { type: "uniform" } }));
    return device.createBindGroupLayout({ label, entries });
  }
  function wgpuCreateMaterialBindGroupLayout(device: any, models = false, maxPairs = 9) {
    var entries: any[] = [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } }];
    for (var binding = 1; binding < 1 + maxPairs * 2; binding += 2) entries.push(
      { binding: binding, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: binding + 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} });
    if (models) entries.push({ binding: 19, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
      buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SCENE_WEBGPU_CUTAWAY_SLOT_BYTES } });
    return device.createBindGroupLayout({ label: "gosx-material", entries: entries });
  }
  function wgpuLeanPBRFragmentWGSL(src: string): string {
    return wgpuPBRWithoutScreenTransmission(src).split("\n").filter((l: string) => !/@group\((0\) @binding\(1[34]|1\) @binding\(1[3-8])\)/.test(l)).join("\n")
      .replace(/textureSample\((specularIntensity|specularColor|thickness)Tex[^)]*\)\.(a|rgb|g)/g, (_, _n, sw) => sw === "rgb" ? "vec3f(1.0)" : "1.0")
      .replace(/textureSampleLevel\(envMapTex,[^,]+,\s*envEquirectUV\([^)]*\),\s*[^)]*\)\.rgb/g, "vec3f(0.0)");
  }
  function wgpuBundleNeedsFullLayouts(bundle: any, pipeState: any): boolean {
    if (pipeState.wboitActive || bundle?.transmission || bundle?.environment?.transmission || bundle?.environment?.envMap) return true;
    var mats = Array.isArray(bundle?.materials) ? bundle.materials : [];
    for (var i = 0; i < mats.length; i++) {
      var m = mats[i];
      if (m && (m.specularIntensityMap || m.specularColorMap || m.thicknessMap || m.transmissionFactor > 0 || m.transmissionMap || m.detail || m.customFragmentWGSL || m.shaderBackend || m.envMap)) return true;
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
  var WGPU_THICK_LINE_VERTEX_LAYOUT = wgpuVBL([12, "float32x3"], [12, "float32x3"], [16, "float32x4"], [16, "float32x4"], [4, "float32"], [4, "float32"], [4, "float32"]);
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
    return blendMode === "opaque" && !ds ? "back" : "none";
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
  function wgpuCreatePointsPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, blendMode: any, depthWrite: any, targetFormat: any, sampleCount: any) {
    return wgpuRenderPipe(device, "gosx-points-" + blendMode, pipelineLayout, wgpuVertexStage(vertexModule, []), wgpuSimpleFragment(fragmentModule, targetFormat, blendMode), { topology: "triangle-list" }, depthWrite, sampleCount || 1);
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
      var message = error && error.message ? error.message : String(error);
      if (wgpuIsErrorScopeLifecycleMessage(message)) {
        return Promise.resolve(null);
      }
      return Promise.resolve(error || new Error(message));
    }
  }

  // -----------------------------------------------------------------------
  // Shadow Resources
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // Post-Processing Manager (WebGPU)
  // -----------------------------------------------------------------------

  // onAllocationError (optional): called with an error message when the
  // HDR/post-FX render-target allocation below (ensureFBOs) fails — e.g. a
  // GPUOutOfMemoryError on a memory-tight browser. See ensureFBOs' error-scope
  // guard: WebGPU resource creation never throws synchronously, so an
  // allocation failure would otherwise silently poison sceneTex/auxTex/
  // depthTex and get reused (and fail validation) EVERY frame thereafter —
  // this is precisely what a memory-tight-browser "Buffer/Texture is invalid"
  // persistent-error session looks like. Guarding makes the failure a
  // detectable event (reported once, cache invalidated so the next
  // ensureFBOs call retries) instead of a poisoned resource used forever.
  // sceneWebGPUDeviceHasF16 reports whether the device negotiated shader-f16.
  // 16z requests the feature when the page asks for optional features, so the
  // gate already exists; this only reads the result.
  function sceneWebGPUDeviceHasF16(device: any) {
    var features = device && device.features;
    if (!features) return false;
    if (typeof features.has === "function") return features.has("shader-f16");
    return false;
  }

  // sceneWebGPUPostPrecisionMode names which post variant a device gets.
  // A page can force f32 with window.__gosx_scene3d_webgpu_post_f16 = false,
  // which is the first thing to try if a blur ever looks banded.
  function sceneWebGPUPostPrecisionMode(device: any) {
    if (typeof window !== "undefined" && window.__gosx_scene3d_webgpu_post_f16 === false) return "f32-forced";
    return sceneWebGPUDeviceHasF16(device) ? "f16" : "f32";
  }

  // packSelenaUniforms is injected by the caller (createSceneWebGPURenderer)
  // because the Selena uniform packer — sceneSelenaUniformData and the
  // sceneSelenaMaterialLayout / sceneSelenaUniformValue helpers it needs — lives
  // inside the RENDERER closure, which is a SIBLING of this factory, not an
  // enclosing scope. Calling it by bare name from here throws ReferenceError.
  // That crash sat undiscovered because the customPost case was unreachable:
  // normalizeScenePostEffect lowercased the kind, so this pass never ran and
  // never reached the uniform upload on the frame after its pipeline resolved.
  function sceneWebGPUPostFrameContext(frame: any) { return Array.isArray(frame) ? { lights: frame } : frame || {}; }
  // Preserve the HDR attachment rounding and the removed present sampler.
  function wgpuIsBuiltinSelenaPost(name: string): boolean { return name === "toneMapping" || name === "bloomBright"; }

  function wgpuCanvasPostShader(name: string, fragmentSource: string, outputFormat: string, targetFormat: string) {
    if (wgpuIsBuiltinSelenaPost(name) || name === "present" || outputFormat === targetFormat) return fragmentSource;
    fragmentSource = fragmentSource.replace(
      "@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f",
      "fn _p(uv: vec2f) -> vec4f");
    var roundSource = "\nfn _r(color: vec4f) -> vec4f {" +
      " let bits = bitcast<vec4u>(clamp(color, vec4f(0.0), vec4f(1.0)));" +
      " let rounded = bits + vec4u(0xfffu) + ((bits >> vec4u(13u)) & vec4u(1u));" +
      " return bitcast<vec4f>(rounded & vec4u(0xffffe000u)); }";
    if (name === "colorGrade") {
      // A pointwise effect can reproduce the removed present sampler's
      // fractional texel blend. Mip zero is the only level on post targets;
      // explicit LOD lets aligned texels skip neighbour work safely.
      fragmentSource = fragmentSource.replace("textureSample(inputTex, inputSamp, uv)", "textureSampleLevel(inputTex, inputSamp, uv, 0.0)");
      fragmentSource += roundSource +
        "\n@fragment fn fragmentMain(@location(0) uv: vec2f, @builtin(position) position: vec4f) -> @location(0) vec4f {" +
        " let size = vec2f(textureDimensions(inputTex)); let samplePos = uv * size - vec2f(0.5);" +
        " let delta = floor(samplePos) - floor(position.xy); let w = fract(samplePos);" +
        " let dx = dpdx(uv); let dy = dpdy(uv); let start = uv + dx * delta.x + dy * delta.y;" +
        " let a = _r(_p(start));" +
        " if (all(w == vec2f(0.0))) { return a; }" +
        " if (w.y == 0.0) { return mix(a, _r(_p(start + dx)), w.x); }" +
        " let c = _r(_p(start + dy)); if (w.x == 0.0) { return mix(a, c, w.y); }" +
        " let b = _r(_p(start + dx)); let d = _r(_p(start + dx + dy));" +
        " return mix(mix(a, b, w.x), mix(c, d, w.x), w.y); }";
    } else {
      fragmentSource += roundSource + "\n@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f { return _r(_p(uv)); }";
    }
    return fragmentSource;
  }

  function wgpuPostCanPresent(kind: string, width: number, height: number, canvasWidth: number, canvasHeight: number, format: string, last: boolean, disabled: boolean = false) {
    if (disabled || !last) return false;
    if (width !== canvasWidth || height !== canvasHeight) return false;
    if (format !== "rgba8unorm" && format !== "bgra8unorm" && format !== "rgba16float") return false;
    if (kind === SCENE_POST_TONE_MAPPING || kind === SCENE_POST_COLOR_GRADE || kind === "smaa") return true; // SMAA's passes address whole pixels
    // Edge/UV-dependent effects require exactly representable pixel centres.
    return (kind === SCENE_POST_FXAA || kind === "taa" || kind === SCENE_POST_VIGNETTE) &&
      (width & (width - 1)) === 0 && (height & (height - 1)) === 0;
  }

  function wgpuPostOutput(direct: boolean, canvasOutput: any, intermediateOutput: any) { return direct ? canvasOutput : intermediateOutput; }
  function wgpuPostSupportsTemporalUpscale(effect: any): boolean {
    // These effects consume reconstructed color. Post passes that need scene
    // pixels of depth or velocity keep their render-resolution inputs.
    if (effect?.kind === SCENE_POST_CUSTOM_POST) { const req = effect.shaderLayout?.requires, tex = effect.shaderLayout?.textures; return !(req?.sceneDepth || Array.isArray(tex) && tex.some((t: any) => t && (t.dimension === "depth2d" || t.engine === "opaqueDepth"))); }
    return ["taa", SCENE_POST_TONE_MAPPING, SCENE_POST_BLOOM, SCENE_POST_COLOR_GRADE,
      SCENE_POST_VIGNETTE, SCENE_POST_FXAA, "smaa", "sharpen"].includes(effect.kind);
  }
  function wgpuDepthFxPass(state: any, effect: any, i: number, ...rest: any[]) { var api = effect.kind === "smaa" ? window.__gosx_scene3d_smaa_api : window.__gosx_scene3d_depthfx_api; return api ? api.webgpuRun(state, effect, i, ...rest) : rest[1]; } // decals, motion blur (depthfx.ts) and SMAA (smaa.ts)
  function wgpuDepthFxDispose(state: any) { window.__gosx_scene3d_smaa_api?.dispose(state); window.__gosx_scene3d_depthfx_api?.dispose(state); }
  function wgpuPostPipelineName(name: string, canvasVariant: boolean) { return canvasVariant && name !== "present" ? "canvas-" + name : name; }

  function wgpuWarmPostOutputs(name: string, source: string, layout: any, canvasVariant: boolean, presentation: string, target: string, getPipeline: any) {
    // Create both variants and the blit together so resize reuses ready paths.
    if (name !== "present") getPipeline("present", WGSL_POST_BLIT_FRAGMENT, layout);
    if (["toneMapping", "colorGrade", "fxaa", "vignette", "sharpen"].includes(name) && presentation !== target) {
      getPipeline(name, source, layout, canvasVariant ? target : presentation);
    }
  }

  function wgpuCreateExtendedPostHandlers(device: any) {
    const res = () => ({ device });
    return { gtaoPost: wgpuPostfxGTAO(res), ssrPost: wgpuPostfxSSR(res), wboitPass: wgpuPostfxWBOIT(res) };
  }
  function wgpuPrepareExtendedPostEffect(effect: any, getPipeline: any, postParamsLayout: any) {
    if (effect && effect.kind === "sharpen") {
      var layout = typeof postParamsLayout === "function" ? postParamsLayout() : postParamsLayout;
      getPipeline("sharpen", wgpuPostfxRCASFragment(), layout);
    }
  }
  function wgpuPostfxApplySSAOOrGTAO(ext: any, effect: any, encoder: any, currentTexView: any, outputView: any, depthTexView: any, opts: any) {
    var ac = opts.atmosphereContext || {};
    var applyOpts = { width: opts.scaledW, height: opts.scaledH, projMatrix: (opts.lights && opts.lights.proj) || ac.proj, viewMatrix: ac.viewMatrix, normalRoughnessView: ac.normalRoughnessView, environment: ac.environment, outputFormat: opts.outputFormat };
    if (ext.gtaoPost.apply(encoder, currentTexView, outputView, depthTexView, effect, opts.camera, applyOpts)) {
      opts.stats.postSSAOPasses += 1;
      return outputView;
    }
    var ssaoPipeline = opts.getPipeline("ssao", WGSL_POST_SSAO_FRAGMENT, opts.getSSAOLayout());
    var ssaoBuf = opts.getParamBuffer("ssao:" + (opts.index ?? 0), 96);
    const sd = sceneWebGPUSSAOUniforms(effect, opts.camera, opts.scaledW, opts.scaledH);
    opts.device.queue.writeBuffer(ssaoBuf, 0, sd);
    // SSAOParams declares 96 bytes (projection mat4x4f + settings + texel).
    // Matches WGSL_POST_SSAO_FRAGMENT binding 3 layout.
    var ssaoEntries = [{ binding: 0, resource: currentTexView }, { binding: 1, resource: opts.linearSampler }, { binding: 2, resource: depthTexView }, { binding: 3, resource: { buffer: ssaoBuf } }];
    var ssaoBG = opts.postCachedBindGroup && opts.bindGroupOwner ? opts.postCachedBindGroup(opts.bindGroupOwner, opts.getSSAOLayout(), ssaoEntries) : opts.device.createBindGroup({ layout: opts.getSSAOLayout(), entries: ssaoEntries });
    opts.fullscreenPass(encoder, ssaoPipeline, ssaoBG, outputView);
    opts.stats.postSSAOPasses += 1;
    return outputView;
  }
  function wgpuPostfxExtendedOrDepthPass(ext: any, effect: any, i: number, encoder: any, currentTexView: any, outputView: any, opts: any) {
    var ac = opts.atmosphereContext || {};
    var applyOpts = { width: opts.scaledW, height: opts.scaledH, projMatrix: (opts.lights && opts.lights.proj) || ac.proj, viewMatrix: ac.viewMatrix, normalRoughnessView: ac.normalRoughnessView, environment: ac.environment, outputFormat: opts.outputFormat };
    if (effect.kind === "gtao") {
      return wgpuPostfxApplySSAOOrGTAO(ext, effect, encoder, currentTexView, outputView, opts.depthTexView, opts);
    }
    if (effect.kind === "ssr") {
      return ext.ssrPost.apply(encoder, currentTexView, outputView, opts.depthTexView, effect, opts.camera, applyOpts) ? outputView : currentTexView;
    }
    if (effect.kind === "sharpen") {
      var spPipe = opts.getPipeline("sharpen", wgpuPostfxRCASFragment(), opts.getPostParamsLayout(), opts.outputFormat);
      var spBuf = opts.getParamBuffer("sharpen:" + i, 16);
      opts.device.queue.writeBuffer(spBuf, 0, wgpuPostfxRCASParams(effect, opts.scaledW, opts.scaledH));
      var spBG = opts.postCachedBindGroup(opts.bindGroupOwner, opts.getPostParamsLayout(), [{ binding: 0, resource: currentTexView }, { binding: 1, resource: opts.linearSampler }, { binding: 2, resource: { buffer: spBuf } }]);
      opts.fullscreenPass(encoder, spPipe, spBG, outputView);
      return outputView;
    }
    return wgpuDepthFxPass(opts.depthFx, effect, i, encoder, currentTexView, outputView, opts.outputFormat, opts.depthTexView, opts.scaledW, opts.scaledH, opts.atmosphereContext, opts.postChain);
  }

  function wgpuNeedsDepthResolve(effects: any[], samples: number, force = false): boolean {
    return samples > 1 && (force || effects.some(e => e && ([SCENE_POST_SSAO, "gtao", "ssr", "wboit", SCENE_POST_DOF, "contactShadows", SCENE_POST_CUSTOM_POST, "decals", "motionBlur", "taa", "taau"].includes(e.kind) || wgpuIsVolumetricEffect(e))));
  }
  function wgpuPostAtmosphereVolumetrics(atmospherePost: any, volumetricsPost: any, postRG: any, nextColorTarget: any, encoder: any, currentTexView: any, depthTexView: any, outputView: any, effect: any, width: number, height: number, ctx: any, outputFormat: string, rgActive: boolean) {
    var afterAtmos = atmospherePost.apply({ encoder: encoder, input: currentTexView, effect: effect, output: outputView, width: width, height: height, context: ctx });
    if (!wgpuIsVolumetricEffect(effect, ctx && ctx.environment)) return afterAtmos;
    var volOut = (rgActive ? postRG.otherColorView(afterAtmos) : null) || nextColorTarget(afterAtmos, width, height);
    if (volOut && volumetricsPost.apply(encoder, afterAtmos, depthTexView, volOut, effect, ctx ? ctx.camera : null, ctx, outputFormat)) {
      return volOut;
    }
    return afterAtmos;
  }

  function wgpuCreatePostProcessor(device: any, presentationFormat: any, onAllocationError: any, packSelenaUniforms: any) {
    var targetFormat = "rgba16float";
    let specularSource: any = null;
    // Resolve the precision variant once per post processor, not per frame.
    var postPrecisionMode = sceneWebGPUPostPrecisionMode(device);
    var postUsesF16 = postPrecisionMode === "f16";
    var disposed = false;
    var sceneTex: any = null, sceneTexView: any = null;
    const texUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const postColors = wgpuCreatePostColors(createPostColor);
    var pingPongA: any = null, pingPongAView: any = null;
    var pingPongB: any = null, pingPongBView: any = null;
    var pingPongWidth = 0, pingPongHeight = 0;
    var depthTex: any = null, depthTexView: any = null, depthResolvePipeline: any = null, depthResolveLayout: any = null;
    var currentWidth = 0, currentHeight = 0, depthFx: any = { device: device }; // decals and motion blur: see depthfx.ts
    var linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    var builtinSelenaPost = wgpuCreateBuiltinSelenaPost({ device, sampler: linearSampler, getPipeline, getParamBuffer, fullscreenPass });
    var atmospherePost = createSceneAtmospherePostWebGPU({ device, format: targetFormat, sampler: linearSampler, getPipeline, getParamBuffer, fullscreenPass });
    var mipBloom = createSceneWebGPUMipBloom({ device: device, format: targetFormat, sampler: linearSampler, getPipeline: getPipeline, getParamBuffer: getParamBuffer, paramsLayout: getPostParamsLayout, compositeLayout: getBloomCompositeLayout, fullscreenPass: fullscreenPass, compositeSource: WGSL_POST_BLOOM_COMPOSITE_FRAGMENT }), extPost = wgpuCreateExtendedPostHandlers(device);
    var gtaoPost = extPost.gtaoPost, ssrPost = extPost.ssrPost, wboitPass = extPost.wboitPass;
    var volumetricsPost = wgpuPostfxVolumetrics(function() { return { device: device }; }), postRG = wgpuCreatePostRenderGraphManager(device, presentationFormat, targetFormat);
    // Same memoization pattern as the renderer's wgpuCachedBindGroup: a bind
    // group stays valid while the layout and every bound resource identity
    // are unchanged, and per-frame recreation churns GPU wrapper objects.
    // The device is fixed for this processor's lifetime, so it needs no
    // check. Resize replaces the texture views, which invalidates naturally.
    var postBindGroupOwners: { blit: any; depthResolve: any; effects: Map<string, any> } = { blit: {}, depthResolve: {}, effects: new Map() };
    var postBlitBGCache = new WeakMap<object, any>(), postParamScratchBufs: Record<string, Float32Array> = Object.create(null);
    var postParamScratch = (key: string, data: any) => wgpuPostParamScratch(postParamScratchBufs, key, data);
    var postKeyOwner = (key: string) => wgpuPostKeyOwner(postBindGroupOwners.effects, key);
    var postCachedBindGroup = (owner: any, layout: any, entries: any) => wgpuPostCachedBindGroup(device, owner, layout, entries);
    var postEffectBindGroupOwner = (effect: any, index?: number) => postKeyOwner((typeof effect.name === "string" && effect.name) ? effect.name : ((typeof effect?.kind === "string" && effect.kind) ? effect.kind : "custom") + ":" + (index ?? 0));
    // Render-truth chain state, owned by apply() but hoisted here so
    // fullscreenPass -- the ONE function every post pass funnels through --
    // can attribute its dispatch to the effect currently being processed.
    // Counting at the funnel instead of in each switch case means bloom's four
    // internal passes are counted honestly (dispatched=4), and it is impossible
    // to add a new effect case that forgets to report itself.
    var activePostChain: any = null, activePostIndex = -1;
    // Lazily compiled pipelines and layouts.
    var pipelines: Record<string, any> = {};
    var postParamsLayout: any = null, bloomCompositeLayout: any = null, postBlitLayout: any = null, ssaoLayout: any = null;
    // Uniform buffers for post params (reused each frame).
    var postParamBuffers: Record<string, any> = {};

    // ---- Custom post (Selena kind:"post") ----
    // Per-name async pipeline cache. Keys are "<name>:<wgslPrefix>".
    // Values: { pending: true } | { pipeline, bgl } | { failed: true }
    var customPostPipelineCache = new Map();
    // Per-name failure flag to emit console.warn only once.
    var customPostFailed = new Set();

    // wgpuCreateSelenaPostBGL: @group(0) for the Selena post contract.
    //   binding(0) texture_2d<f32> sceneColor
    //   binding(1) sampler
    //   binding(2) texture_depth_2d sceneDepth
    //   binding(3) sampler
    //   binding(4) uniform UserUniforms  (always present — placeholder 16 bytes when no params)
    var selenaPostBGL: any = null;
    function getSelenaPostBGL() {
      if (!selenaPostBGL) {
        selenaPostBGL = wgpuBGL(device, "gosx-selena-post", [[_fT, 3], [_s, 3], [{ texture: { sampleType: "depth" } }], [_s], [_uB, 3]]);









      }
      return selenaPostBGL;
    }

    // depthSampler: non-comparison sampler for sceneDepth (binding 3).
    var depthSampler: any = null;
    function getDepthSampler() {
      if (!depthSampler) depthSampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
      return depthSampler;
    }

    // buildCustomPostPipelineAsync: async-validates + caches a Selena post pipeline.
    function customPostWGSLModuleSource(effect: any) {
      var fragment = wgpuTrim(effect.fragmentWGSL);
      var vertex = wgpuTrim(effect.vertexWGSL);
      if (fragment && vertex && fragment === vertex) {
        return fragment;
      }
      if (fragment && vertex) {
        return (fragment + "\n" + vertex).trim();
      }
      return (fragment || vertex).trim();
    }

    function buildCustomPostPipelineAsync(effect: any) {
      var wgsl = customPostWGSLModuleSource(effect);
      if (!wgsl) return null;
      var name = (typeof effect.name === "string" && effect.name) ? effect.name : "custom";
      var cacheKey = name + "\x00" + wgsl;
      var cached = customPostPipelineCache.get(cacheKey);
      if (cached) return cached.failed ? null : cached;

      var pending = { pending: true };
      customPostPipelineCache.set(cacheKey, pending);

      var scopedDevice = device;
      if (!scopedDevice) {
        customPostPipelineCache.delete(cacheKey);
        return null;
      }
      var module = scopedDevice.createShaderModule({ label: "selena-post-" + name, code: wgsl });
      renderTruth().captureShaderInfo(module, "selena-post-" + name);
      var bgl = wgpuResolveSelenaPostBGL(scopedDevice, getSelenaPostBGL(), effect);
      var pipelineLayout = scopedDevice.createPipelineLayout({ bindGroupLayouts: [bgl] });

      function markFailed(reason: any) {
        sceneReportPipelineFailure("post", name, reason);
        if (!customPostFailed.has(name)) {
          console.warn("[gosx] custom post pass '" + name + "' failed validation.", reason);
          customPostFailed.add(name);
        }
        customPostPipelineCache.set(cacheKey, { failed: true });
      }

      // Validated per object: the promise is the verdict, getCompilationInfo
      // the reason. No device error scope — it would be popped by whichever
      // other async build settled first. See wgpuPopScopedErrorScope.
      scopedDevice.createRenderPipelineAsync({
        label: "gosx-selena-post-" + name,
        layout: pipelineLayout,
        vertex: { module: module, entryPoint: "vertexMain", buffers: [] },
        fragment: {
          module: module,
          entryPoint: "fragmentMain",
          targets: [{ format: targetFormat }],
        },
        primitive: { topology: "triangle-list" },
      }).then(function(pipeline: any) {
        return sceneShaderModuleError([module]).then(function(compileErr) {
          if (disposed) return;
          if (compileErr) {
            markFailed(compileErr);
            return;
          }
          customPostPipelineCache.set(cacheKey, { pipeline: pipeline, bgl: bgl });
        });
      }).catch(function(err: any) {
        return sceneShaderModuleError([module]).then(function(compileErr) {
          if (disposed) return;
          markFailed(compileErr || err);
        });
      });
      return null; // pending this frame
    }

    var customPostUniformBuffers = new Map(); // passKey → buffer
    function ensureCustomPostUniformBuffer(effect: any, passIndex = 0) {
      var name = (typeof effect.name === "string" && effect.name) ? effect.name : "custom", key = passIndex + ":" + name;
      var uniformData = typeof packSelenaUniforms === "function" ? packSelenaUniforms({ customUniforms: effect.uniforms, shaderLayout: effect.shaderLayout }) : null;
      if (!uniformData || uniformData.byteLength === 0) uniformData = new Float32Array(4);
      var existing = customPostUniformBuffers.get(key);
      if (!existing || existing.size < uniformData.byteLength) {
        if (existing) existing.destroy();
        existing = device.createBuffer({ size: Math.max(16, uniformData.byteLength), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: "gosx-selena-post-uniforms-" + name });
        customPostUniformBuffers.set(key, existing);
      }
      device.queue.writeBuffer(existing, 0, uniformData);
      return existing;
    }

    function getPostParamsLayout() { return postParamsLayout || (postParamsLayout = wgpuCreatePostWithParamsBindGroupLayout(device)); }
    function getBloomCompositeLayout() { return bloomCompositeLayout || (bloomCompositeLayout = wgpuCreateBloomCompositeBindGroupLayout(device)); }
    function getPostBlitLayout() { return postBlitLayout || (postBlitLayout = wgpuCreatePostBindGroupLayout(device)); }
    function getSSAOLayout() { return ssaoLayout || (ssaoLayout = wgpuCreateSSAOBindGroupLayout(device)); }

    function getPipeline(name: string, fragmentSource: string, layout: any, outputFormat: string = targetFormat) {
      if (name === "present") { outputFormat = presentationFormat; layout = getPostBlitLayout(); }
      var cacheKey = name + ":" + outputFormat;
      if (pipelines[cacheKey]) return pipelines[cacheKey];
      var shader = wgpuCanvasPostShader(name, fragmentSource, outputFormat, targetFormat);
      var fragModule = device.createShaderModule({ label: "post-" + name, code: shader });
      var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
      var canvasVariant = outputFormat !== targetFormat;
      var pipeline = wgpuCreatePostPipeline(device, pipelineLayout, fragModule, outputFormat, wgpuPostPipelineName(name, canvasVariant), wgpuIsBuiltinSelenaPost(name));
      pipelines[cacheKey] = pipeline;
      wgpuWarmPostOutputs(name, fragmentSource, layout, canvasVariant, presentationFormat, targetFormat, getPipeline);
      return pipeline;
    }

    function getParamBuffer(name: string, byteSize: number) {
      if (postParamBuffers[name] && postParamBuffers[name].size >= byteSize) {
        return postParamBuffers[name];
      }
      if (postParamBuffers[name]) postParamBuffers[name].destroy();
      postParamBuffers[name] = device.createBuffer({
        size: wgpuAlignUp(byteSize, 16),
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      return postParamBuffers[name];
    }

    function createPostColor(width: number, height: number) {
      const texture = device.createTexture({ label: "gosx-post-color", size: [width, height, 1], format: targetFormat,
        usage: texUsage });
      return { texture, view: texture.createView() };
    }

    function nextColorTarget(source: any, width: number, height: number) {
      const nativeSize = width === currentWidth && height === currentHeight;
      return postColors.next(source, width, height, nativeSize ? sceneTexView : null);
    }

    function ensureFBOs(width: any, height: any) {
      if (width === currentWidth && height === currentHeight && sceneTex) return;
      // Destroy old.
      mipBloom.dispose(); atmospherePost.dispose();
      if (sceneTex) sceneTex.destroy();
      postColors.release();
      if (depthTex) depthTex.destroy();

      // Guard allocation with an out-of-memory error scope: createTexture()
      // never throws synchronously in WebGPU (a failed allocation still
      // returns a texture object immediately, just an invalid one), so
      // without this the failure would be silent until something tries to
      // USE the invalid texture — and by then it's cached and reused every
      // frame. Nested inside whatever whole-frame scope the caller may
      // already have open (WebGPU error scopes stack); "out-of-memory" is a
      // distinct filter from the "validation" scope the frame loop uses, so
      // this doesn't steal or duplicate that reporting.
      var scopedAlloc = !!(device && typeof device.pushErrorScope === "function");
      if (scopedAlloc) {
        try { device.pushErrorScope("out-of-memory"); } catch (_err) { scopedAlloc = false; }
      }

      sceneTex = device.createTexture({ size: [width, height, 1], format: targetFormat, usage: texUsage });
      sceneTexView = sceneTex.createView();
      depthTex = device.createTexture({
        size: [width, height, 1],
        format: "depth24plus",
        usage: texUsage,
      });
      depthTexView = depthTex.createView();

      currentWidth = width;
      currentHeight = height;

      if (scopedAlloc) {
        wgpuPopScopedErrorScope(device).then(function(error: any) {
          if (!error || disposed) return;
          // Invalidate so the NEXT ensureFBOs call retries allocation
          // instead of reusing the poisoned textures forever — this frame's
          // views are already handed out and may still render garbage, but
          // every subsequent frame gets a fresh attempt.
          currentWidth = -1;
          currentHeight = -1;
          if (typeof onAllocationError === "function") {
            onAllocationError(error.message || String(error));
          }
        });
      }
    }

    // Lazily (re)allocate the bloom ping-pong pair at a specific resolution.
    // Called from inside the bloom effect case with dims derived from
    // effect.scale, so Bloom.Scale reaches the WebGPU backend at parity with
    // the WebGL backend. Keeps the textures cached across frames and only
    // tears them down when the target resolution changes.
    function ensureBloomPingPong(w: any, h: any) {
      if (w === pingPongWidth && h === pingPongHeight && pingPongA) return;
      releaseBloomPingPong();

      // These are fallback attachments. The graph pools its own bloom pair.
      pingPongA = device.createTexture({ size: [w, h, 1], format: targetFormat, usage: texUsage });
      pingPongAView = pingPongA.createView();
      pingPongB = device.createTexture({ size: [w, h, 1], format: targetFormat, usage: texUsage });
      pingPongBView = pingPongB.createView();
      pingPongWidth = w;
      pingPongHeight = h;
    }
    function releaseBloomPingPong() {
      pingPongA?.destroy(); pingPongB?.destroy();
      pingPongA = pingPongAView = pingPongB = pingPongBView = null; pingPongWidth = pingPongHeight = 0;
    }

    function fullscreenPass(encoder: any, pipeline: any, bindGroup: any, targetView: any, options?: any) {
      var opts = options && typeof options === "object" ? options : {};
      var pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: targetView,
          loadOp: opts.loadOp === "load" ? "load" : "clear",
          storeOp: "store",
          clearValue: opts.clearValue || { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      if (opts.scissor && opts.scissor.width > 0 && opts.scissor.height > 0 && typeof pass.setScissorRect === "function") {
        pass.setScissorRect(opts.scissor.x, opts.scissor.y, opts.scissor.width, opts.scissor.height);
      }
      pass.setPipeline(wgpuRequirePipeline(pipeline));
      pass.setBindGroup(0, bindGroup);
      pass.draw(opts.vertexCount || 4);
      pass.end();
      // Render truth: this is a real, encoded, submitted draw -- the only
      // point in the post chain where "the pixels were written" becomes true.
      if (opts.markTruth !== false && activePostChain && activePostIndex >= 0) {
        renderTruth().mark(activePostChain, activePostIndex, "ok", 1);
      }
    }

    function copyPostTexture(encoder: any, pipeline: any, inputView: any, outputView: any) {
      fullscreenPass(encoder, pipeline, wgpuPostBlitBindGroup(device, postBlitBGCache, postBindGroupOwners.blit, getPostBlitLayout(), linearSampler, inputView), outputView, { markTruth: false });
    }

    // Resolve covered MSAA depth before a depth-reading post pass.
    function prepareSceneDepth(effects: any[], samples: number, force = false) {
      if (!wgpuNeedsDepthResolve(effects, samples, force)) return false;
      if (!depthResolvePipeline) {
        depthResolveLayout = wgpuBGL(device, "", [[{ texture: { sampleType: "depth", multisampled: true } }]]);
        const WGSL_POST_DEPTH_RESOLVE = `@group(0) @binding(0) var source: texture_depth_multisampled_2d;
@fragment fn fragmentMain(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  var depth = 1.0; for (var sample = 0; sample < 4; sample++) { depth = min(depth, textureLoad(source, vec2i(pos.xy), sample)); } return depth;
}`; var module = device.createShaderModule({ label: "post-depth-resolve", code: WGSL_POST_DEPTH_RESOLVE });
        depthResolvePipeline = wgpuCreateValidatedPipeline(device, "render", { label: "gosx-post-depth-resolve", layout: device.createPipelineLayout({ bindGroupLayouts: [depthResolveLayout] }),
          vertex: { module: device.createShaderModule({ code: WGSL_POST_VERTEX }), entryPoint: "vertexMain" }, fragment: { module: module, entryPoint: "fragmentMain", targets: [] },
          primitive: { topology: "triangle-strip" }, depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "always" } });
      }
      return true;
    }
    function resolveSceneDepth(encoder: any, sourceView: any, effects: any[], samples: number, force = false) {
      if (!prepareSceneDepth(effects, samples, force)) return null;
      var group = postCachedBindGroup(postBindGroupOwners.depthResolve, depthResolveLayout, [{ binding: 0, resource: sourceView }]);
      var pass = encoder.beginRenderPass({ label: "gosx-post-depth-resolve", colorAttachments: [], depthStencilAttachment: { view: depthTexView, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "store" } });
      pass.setPipeline(wgpuRequirePipeline(depthResolvePipeline)); pass.setBindGroup(0, group); pass.draw(4); pass.end();
      return depthTexView;
    }
    function preparePipelines(effects: any[], samples: number) {
      prepareSceneDepth(effects, samples);
      var pb = getPostBlitLayout(), pp = getPostParamsLayout(), sl = getSSAOLayout();
      for (const n of ["blit", "present"]) getPipeline(n, WGSL_POST_BLIT_FRAGMENT, pb);
      for (var effect of effects) {
        if (wgpuIsVolumetricEffect(effect)) volumetricsPost.prepare(targetFormat);
        if (effect.kind === "wboit") wboitPass.prepare(0, 0, targetFormat);
        if (effect.kind === SCENE_POST_BLOOM) {
          if (effect.mode === "mip") mipBloom.preparePipelines();
          else { getPipeline("bloomBright", WGSL_POST_BLOOM_BRIGHT_FRAGMENT, builtinSelenaPost.layout(false)); getPipeline("blur", postUsesF16 ? WGSL_POST_BLUR_FRAGMENT_F16 : WGSL_POST_BLUR_FRAGMENT, pp); getPipeline("bloomComposite", WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, getBloomCompositeLayout()); }
        } else if (effect.kind === SCENE_POST_CUSTOM_POST) buildCustomPostPipelineAsync(effect);
        else {
          var hit = ([
            [SCENE_POST_TONE_MAPPING, "toneMapping", WGSL_POST_TONEMAPPING_FRAGMENT, builtinSelenaPost.layout(true)], ["contactShadows", "contactShadows", WGSL_POST_CONTACT_SHADOWS_FRAGMENT, sl],
            [SCENE_POST_SSAO, "ssao", WGSL_POST_SSAO_FRAGMENT, sl], [SCENE_POST_DOF, "dof", wgpuPostfxDOFFragment(), sl],
            ["taa", "fxaa", postUsesF16 ? WGSL_POST_FXAA_FRAGMENT_F16 : WGSL_POST_FXAA_FRAGMENT, pb], [SCENE_POST_FXAA, "fxaa", postUsesF16 ? WGSL_POST_FXAA_FRAGMENT_F16 : WGSL_POST_FXAA_FRAGMENT, pb],
            [SCENE_POST_VIGNETTE, "vignette", WGSL_POST_VIGNETTE_FRAGMENT, pp], [SCENE_POST_COLOR_GRADE, "colorGrade", WGSL_POST_COLORGRADE_FRAGMENT, pp],
          ] as any[]).find((r) => r[0] === effect.kind);
          if (hit) getPipeline(hit[1], hit[2], hit[3]); else wgpuPrepareExtendedPostEffect(effect, getPipeline, pp);
        }
      }
    }
    function preparePostGraph(effects: any, scaledW: number, scaledH: number, canvasW: number, canvasH: number, atmosphereContext: any, currentTexView: any, finalView: any) {
      try {
        if (!postRG.ensure(effects, scaledW, scaledH, canvasW, canvasH, Boolean(atmosphereContext.inlineTiming), device.__gosxPipelineGuard.disabled.has("directOutput"))) return false;
        const input = postColors.graphInput(currentTexView);
        const texture = currentTexView === sceneTexView ? sceneTex : input ?? atmosphereContext.reconstructedTexture;
        postRG.setExternals(currentTexView, finalView, texture, atmosphereContext.canvasTexture);
        releaseBloomPingPong();
        return true;
      } catch (error) {
        onAllocationError?.(String(error));
        throw error;
      }
    }

    return {
      preparePipelines: preparePipelines,
      nextColorTarget: nextColorTarget,
      copySceneColor: (encoder: any, input: any, output: any) =>
        copyPostTexture(encoder, getPipeline("blit", WGSL_POST_BLIT_FRAGMENT, getPostBlitLayout()), input, output),
      resolveSceneDepth: resolveSceneDepth,
      wboitPass: wboitPass,
      volumetricsPost: volumetricsPost,
      renderGraphStats: function() { return postRG.stats(); },
      setSpecularSource: function(view: any) { specularSource = view; },
      getSceneTarget: function(width: any, height: any) {
        ensureFBOs(width, height);
        return { colorView: sceneTexView, depthView: depthTexView, colorFormat: targetFormat };
      },

      apply: function(encoder: any, effects: any, scaledW: any, scaledH: any, canvasW: any, canvasH: any, finalView: any, camera: any, lights: any) {
        var atmosphereContext = sceneWebGPUPostFrameContext(lights); lights = atmosphereContext.lights; atmospherePost.begin(effects);
        ensureFBOs(scaledW, scaledH);
        var didDepthResolve = !atmosphereContext.depthResolved && Boolean(resolveSceneDepth(encoder, atmosphereContext.depthView, effects, atmosphereContext.samples));

        var currentTexView = atmosphereContext.reconstructedColor || atmosphereContext.sceneColorView || sceneTexView;
        if (atmosphereContext.reconstructedColor) { scaledW = canvasW; scaledH = canvasH; }
        var rgActive = preparePostGraph(effects, scaledW, scaledH, canvasW, canvasH, atmosphereContext, currentTexView, finalView);
        var blitPipeline = getPipeline("blit", WGSL_POST_BLIT_FRAGMENT, getPostBlitLayout());
        var truth = renderTruth(), postTruthOn = truth.enabled(), postChain = postTruthOn ? truth.chain(effects) : null;
        var stats: any = wgpuMakePostStats(effects.length, { postPrecision: postPrecisionMode, postColorFormat: targetFormat }, postChain, didDepthResolve);
        activePostChain = postChain;

        const runPostParamPass = (name: string, src: string, data: any, inV: any, outV: any, outF?: any, key = name) => {
          var pl = getPostParamsLayout(), buf = getParamBuffer(key, 16);
          device.queue.writeBuffer(buf, 0, postParamScratch(key, data));
          fullscreenPass(encoder, getPipeline(name, src, pl, outF), postCachedBindGroup(postKeyOwner("param:" + key), pl, [{ binding: 0, resource: inV }, { binding: 1, resource: linearSampler }, { binding: 2, resource: { buffer: buf } }]), outV, null);
        };
        const runPostDepthPass = (name: string, src: string, data: any, outV: any, key = name + ":" + activePostIndex, sz = 32) => {
          var sl = getSSAOLayout(), buf = getParamBuffer(key, sz);
          device.queue.writeBuffer(buf, 0, postParamScratch(key, data));
          fullscreenPass(encoder, getPipeline(name, src, sl), postCachedBindGroup(postKeyOwner("depth:" + key), sl, [{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }, { binding: 2, resource: depthTexView }, { binding: 3, resource: { buffer: buf } }]), outV, null);
          currentTexView = outV;
        };

        for (var i = 0; i < effects.length; i++) {
          var effect = effects[i], beforeTexView = currentTexView;
          var directPresent = wgpuPostCanPresent(effect.kind, scaledW, scaledH, canvasW, canvasH, presentationFormat, i === effects.length - 1, device.__gosxPipelineGuard.disabled.has("directOutput"));
          var outputView = directPresent ? finalView : (rgActive ? postRG.outputViewForPass(i, currentTexView, finalView, directPresent) : nextColorTarget(currentTexView, scaledW, scaledH));
          var outputFormat = wgpuPostOutput(directPresent, presentationFormat, targetFormat);
          var passW = scaledW, passH = scaledH;
          activePostIndex = i;
          switch (effect.kind) {
            case "atmosphere": currentTexView = wgpuPostAtmosphereVolumetrics(atmospherePost, volumetricsPost, postRG, nextColorTarget, encoder, currentTexView, depthTexView, outputView, effect, scaledW, scaledH, atmosphereContext, outputFormat, rgActive); wgpuTrackVolumetricDims(stats, effect, atmosphereContext.environment, volumetricsPost); break;
            case "volumetrics": case "volumetricFog": case "volumetricClouds": case "volumetric":
              if (volumetricsPost.apply(encoder, currentTexView, depthTexView, outputView, effect, camera, atmosphereContext, outputFormat)) { currentTexView = outputView; stats.volumetricGridDims = volumetricsPost.gridSize(); }
              break;
            case SCENE_POST_TONE_MAPPING:
              builtinSelenaPost.run(encoder, "toneMapping", WGSL_POST_TONEMAPPING_FRAGMENT, [0, 0, 0, 0, sceneWebGPUToneMapMode(effect.mode), sceneNumber(effect.exposure, 1.0), sceneNumber(effect.contrast, 1.0), 0, 1, 0, 0, 0], currentTexView, outputView, outputFormat, "toneMapping:" + i);
              currentTexView = outputView;
              break;
            case SCENE_POST_BLOOM: {
              const bloomSource = effect.source === "specular" ? specularSource : currentTexView;
              if (!bloomSource) break;
              if (effect.mode === "mip") { currentTexView = mipBloom.apply({ encoder: encoder, input: currentTexView, source: bloomSource, effect: effect, output: outputView, width: scaledW, height: scaledH, index: i }); break; }
              var bloomScale = (effect.scale > 0 && effect.scale <= 1) ? effect.scale : 0.5;
              var halfW = Math.max(1, Math.floor(scaledW * bloomScale)), halfH = Math.max(1, Math.floor(scaledH * bloomScale));
              var rgBloom = rgActive ? postRG.bloomTargets(i) : null;
              if (!rgBloom) ensureBloomPingPong(halfW, halfH);
              var bloomA = rgBloom ? rgBloom.aView : pingPongAView, bloomB = rgBloom ? rgBloom.bView : pingPongBView;
              var threshold = sceneNumber(effect.threshold, 0.8), radius = sceneNumber(effect.radius, 5.0), intensity = sceneNumber(effect.intensity, 0.5);
              var blurSrc = postUsesF16 ? WGSL_POST_BLUR_FRAGMENT_F16 : WGSL_POST_BLUR_FRAGMENT;
              builtinSelenaPost.run(encoder, "bloomBright", WGSL_POST_BLOOM_BRIGHT_FRAGMENT, [threshold, 0, 0, 0], bloomSource, bloomA, undefined, "bloomBright:" + i);
              runPostParamPass("blur", blurSrc, [1.0, 0.0, radius, 0], bloomA, bloomB, undefined, "bloomBlurH:" + i);
              runPostParamPass("blur", blurSrc, [0.0, 1.0, radius, 0], bloomB, bloomA, undefined, "bloomBlurV:" + i);
              var ck = "bloomComposite:" + i, bl = getBloomCompositeLayout(), compBuf = getParamBuffer(ck, 16);
              var compScratch = postParamScratch(ck, [intensity, 0, 0, 0]);
              device.queue.writeBuffer(compBuf, 0, compScratch);
              fullscreenPass(encoder, getPipeline("bloomComposite", WGSL_POST_BLOOM_COMPOSITE_FRAGMENT, bl), postCachedBindGroup(postKeyOwner(ck), bl, [{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }, { binding: 2, resource: bloomA }, { binding: 3, resource: linearSampler }, { binding: 4, resource: { buffer: compBuf } }]), outputView, null);
              currentTexView = outputView;
              break;
            }
            case SCENE_POST_SSAO:
              runPostDepthPass("ssao", WGSL_POST_SSAO_FRAGMENT, sceneWebGPUSSAOUniforms(effect, camera, scaledW, scaledH), outputView, "ssao:" + activePostIndex, 96);
              stats.postSSAOPasses += 1; break;
            case "contactShadows":
              runPostDepthPass("contactShadows", WGSL_POST_CONTACT_SHADOWS_FRAGMENT, sceneWebGPUContactUniforms(effect, camera, canvasW, canvasH, lights), outputView, "contactShadows:" + activePostIndex, 96);
              break;
            case SCENE_POST_DOF:
              runPostDepthPass("dof", wgpuPostfxDOFFragment(), wgpuPostfxDOFParams(effect, camera, scaledW, scaledH), outputView);
              stats.postDOFPasses += 1; break;
            case "taa":
            case SCENE_POST_FXAA: {
              fullscreenPass(encoder, getPipeline("fxaa", postUsesF16 ? WGSL_POST_FXAA_FRAGMENT_F16 : WGSL_POST_FXAA_FRAGMENT, getPostBlitLayout(), outputFormat), postCachedBindGroup(postKeyOwner("fxaa:" + i), getPostBlitLayout(), [{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }]), outputView, null);
              currentTexView = outputView; break;
            }
            case SCENE_POST_VIGNETTE:
              runPostParamPass("vignette", WGSL_POST_VIGNETTE_FRAGMENT, [sceneNumber(effect.intensity, 1.0), 0, 0, 0], currentTexView, outputView, outputFormat, "vignette:" + i);
              currentTexView = outputView; break;
            case SCENE_POST_COLOR_GRADE:
              runPostParamPass("colorGrade", WGSL_POST_COLORGRADE_FRAGMENT, [sceneNumber(effect.exposure, 1.0), sceneNumber(effect.contrast, 1.0), sceneNumber(effect.saturation, 1.0), 0], currentTexView, outputView, outputFormat, "colorGrade:" + i);
              currentTexView = outputView; break;
            case SCENE_POST_CUSTOM_POST: {
              // Selena post contract: WGSL fullscreen triangle, vertexMain/fragmentMain,
              // @group(0) bindings: 0=sceneColor, 1=sceneColorSampler, 2=sceneDepth,
              //   3=sceneDepthSampler, 4=UserUniforms (16-byte placeholder when absent).
              var cpRes = buildCustomPostPipelineAsync(effect);
              if (!cpRes || cpRes.pending || cpRes.failed) {
                // Not yet compiled (first frame) or failed → identity passthrough.
                // currentTexView is unchanged; the output falls through to the blit.
                //
                // THIS is the branch that produced zero pixels for three
                // sessions while every health attribute read green. Distinguish
                // the three causes explicitly: no WGSL at all (missing), still
                // compiling (pending -- benign for a frame or two, a defect if
                // it persists), or rejected by the browser's own WGSL compiler
                // (failed -- and note that Selena validates with naga while
                // Edge compiles with Tint, so "failed" here on Edge alone is a
                // Tint/naga divergence, not necessarily a bad shader).
                if (postChain) {
                  const cpName = (typeof effect.name === "string" && effect.name) ? effect.name : "custom";
                  const cpState = cpRes?.pending ? truth.PIPELINE_PENDING : (cpRes?.failed || customPostFailed.has(cpName)) ? truth.PIPELINE_FAILED : customPostWGSLModuleSource(effect) ? truth.PIPELINE_PENDING : truth.PIPELINE_MISSING;
                  truth.mark(postChain, i, cpState, 0);
                }
                break;
              }
              var cpUniformBuf = ensureCustomPostUniformBuffer(effect, i);
              var roi = scenePostDOMRegionPixelBounds(effect, passW, passH);
              if (roi.mode === "union" && !roi.bounds) {
                stats.postDOMRegionBoundedSkips += 1;
                if (postChain) truth.mark(postChain, i, "skipped", 0);
                break;
              }
              var cpBG = postCachedBindGroup(postEffectBindGroupOwner(effect, i), cpRes.bgl, wgpuBuildSelenaPostEntries([{ binding: 0, resource: currentTexView }, { binding: 1, resource: linearSampler }, { binding: 2, resource: depthTexView }, { binding: 3, resource: getDepthSampler() }, { binding: 4, resource: { buffer: cpUniformBuf } }], effect, packSelenaUniforms));
              if (roi.mode === "union") {
                copyPostTexture(encoder, blitPipeline, currentTexView, outputView);
                fullscreenPass(encoder, cpRes.pipeline, cpBG, outputView, { loadOp: "load", scissor: roi.bounds });
                stats.postDOMRegionBoundedPasses += 1;
                stats.postDOMRegionBoundedPixels += roi.bounds.width * roi.bounds.height;
              } else {
                fullscreenPass(encoder, cpRes.pipeline, cpBG, outputView);
              }
              currentTexView = outputView;
              break;
            }
            default: currentTexView = wgpuPostfxExtendedOrDepthPass(extPost, effect, i, encoder, currentTexView, outputView, { scaledW, scaledH, camera, lights, outputFormat, stats, depthTexView, getPipeline, getParamBuffer, getSSAOLayout, getPostParamsLayout, postCachedBindGroup, bindGroupOwner: postEffectBindGroupOwner(effect, i), linearSampler, fullscreenPass, device, depthFx, atmosphereContext, postChain, index: i }); break;
          }
          wgpuTrackPostPassEffect(stats, currentTexView !== beforeTexView, effect.kind);
        }
        activePostIndex = -1;

        // If no effects matched or we need a final blit.
        if (currentTexView !== finalView) {
          var blitBG = postCachedBindGroup(postBindGroupOwners.blit, getPostBlitLayout(), [
            { binding: 0, resource: currentTexView },
            { binding: 1, resource: linearSampler },
          ]);
          fullscreenPass(encoder, getPipeline("present", WGSL_POST_BLIT_FRAGMENT, getPostBlitLayout()), blitBG, finalView);
          stats.postExecutedPasses.push("post-present");
        }
        activePostChain = null;
        var rgStats = postRG.stats(); if (rgStats) Object.assign(stats, { renderGraphSlots: rgStats.slotCount, renderGraphTextures: rgStats.textureCount, renderGraphSavedBytes: rgStats.savedBytes });
        return stats;
      },

      trimTargets: function() { postColors.release(); releaseBloomPingPong(); mipBloom.dispose(); postRG.dispose(); for (const r of [sceneTex, depthTex]) r?.destroy?.(); sceneTex = sceneTexView = depthTex = depthTexView = null; currentWidth = currentHeight = 0; },
      dispose: function() {
        wgpuDepthFxDispose(depthFx); disposed = true; this.trimTargets();
        for (const r of [atmospherePost, gtaoPost, ssrPost, wboitPass, volumetricsPost]) r?.dispose?.();
        for (var key in postParamBuffers) postParamBuffers[key]?.destroy();
        customPostUniformBuffers.forEach(buf => buf?.destroy());
        customPostUniformBuffers.clear(); customPostPipelineCache.clear(); customPostFailed.clear();
        selenaPostBGL = depthSampler = null;
      },
    };
  }

  // -----------------------------------------------------------------------
  // GPU picking (r32uint ID attachment + async 1x1 readback)
  // -----------------------------------------------------------------------
  //
  // Port of the native design in render/bundle/pick.go. The GPU answers ONE
  // question exactly: which pickable draw covers the pointer pixel. A separate
  // pick pass rasterizes only pickable geometry into an r32uint ID texture with
  // its own depth buffer. A 1x1 copyTextureToBuffer + mapAsync reads the ID
  // back. The frame never blocks on the readback.
  //
  // Deviation from pick.go, stated plainly: pick.go writes the ID as a second
  // color attachment of the main pass. This renderer keeps a SEPARATE pass
  // instead. A second main-pass attachment forces every one of the 31 main-pass
  // pipelines to declare a matching @location(1) u32 fragment output; one miss
  // is a pipeline/pass format mismatch that kills the whole frame. A separate
  // pass has the same result, costs nothing on frames with no queued pick, and
  // needs no edit to the existing pipelines.
  //
  // Parity rule: the ID only resolves IDENTITY. Every geometric field
  // (triangleIndex, uv, localPosition, worldPosition, depth, distance) comes
  // from the SAME shared CPU raycast helpers that 17-scene-input.ts runs on
  // WebGL2 (sceneRaycastPickGroup / sceneRaycastPickInstancedMeshes, exported
  // on window.__gosx_scene3d_api). Both backends therefore return the same hit
  // record shape with the same numbers. See sceneWebGPUPickResolve.

  var SCENE_WEBGPU_PICK_ID_FORMAT = "r32uint";
  // WebGPU requires bytesPerRow of a texture-to-buffer copy to be a multiple
  // of 256. 256 is also the smallest legal copy target, so one row holds the
  // single pixel we read.
  var SCENE_WEBGPU_PICK_ROW_ALIGNMENT = 256;
  // PickUniforms is two mat4x4f values plus four u32: 144 bytes. Each draw
  // gets its own 256-byte slot, because 256 is also the default
  // minUniformBufferOffsetAlignment that a dynamic offset must respect.
  var SCENE_WEBGPU_PICK_SLOT_BYTES = 144;
  // Upper bound on pickable draws per pass. 4096 slots is 1 MiB of uniform
  // space. Instanced meshes cost one slot per MESH, not per instance, so real
  // scenes stay far below this.
  var SCENE_WEBGPU_PICK_MAX_SLOTS = 4096;
  // Mirror of SCENE_PICK_MIN_EXTENT_X / _Y in 17-scene-input.ts. Keep the two
  // in sync; sceneWebGPUPickAllowsObject must accept exactly the objects that
  // sceneObjectAllowsPointerPick accepts, or the pick pass can hide a pickable
  // object behind a non-pickable one.
  var SCENE_WEBGPU_PICK_MIN_EXTENT_X = 0.12;
  var SCENE_WEBGPU_PICK_MIN_EXTENT_Y = 0.08;

  // Declarations shared by the three pick shaders. Keep them in one constant so
  // the vertex and fragment stages cannot drift apart, and so the bundle ships
  // one copy instead of three.
  var WGSL_PICK_OUTPUT_STRUCT = `struct PickOutput { @builtin(position) clipPos: vec4f, @location(0) @interpolate(flat) id: u32, };`;
  var WGSL_PICK_UNIFORM_STRUCT = `struct PickUniforms { viewProjection: mat4x4f, baseID: u32, _pad0: u32, _pad1: u32, _pad2: u32, modelMatrix: mat4x4f, };
@group(0) @binding(0) var<uniform> pick: PickUniforms;`;
  var WGSL_PICK_VERTEX = `${WGSL_PICK_UNIFORM_STRUCT}
${WGSL_PICK_OUTPUT_STRUCT}
@vertex fn vertexMain(@location(0) position: vec3f) -> PickOutput { return PickOutput(pick.viewProjection * pick.modelMatrix * vec4f(position, 1.0), pick.baseID); }`;
  var WGSL_PICK_INSTANCED_VERTEX = `${WGSL_PICK_UNIFORM_STRUCT}
${WGSL_PICK_OUTPUT_STRUCT}
struct PickVertexInput { @location(0) position: vec3f, @location(4) instanceMatrix0: vec4f, @location(5) instanceMatrix1: vec4f, @location(6) instanceMatrix2: vec4f, @location(7) instanceMatrix3: vec4f, };
@vertex fn vertexMain(in: PickVertexInput, @builtin(instance_index) instance: u32) -> PickOutput { return PickOutput(pick.viewProjection * mat4x4f(in.instanceMatrix0, in.instanceMatrix1, in.instanceMatrix2, in.instanceMatrix3) * vec4f(in.position, 1.0), pick.baseID + instance); }`;
  var WGSL_PICK_FRAGMENT = `${WGSL_PICK_OUTPUT_STRUCT}
@fragment fn fragmentMain(in: PickOutput) -> @location(0) u32 { return in.id; }`;

  // cullMode "none" and depthCompare "less-equal" match wgpuCreatePBRPipeline,
  // so the pick pass resolves the same front-most surface the main pass paints.
  // Double-sided rasterization also matches the CPU raycast, which accepts both
  // triangle windings.
  function wgpuCreatePickPipeline(device: any, pipelineLayout: any, vertexModule: any, fragmentModule: any, vertexLayout: any, label: any) {
    return wgpuRenderPipe(device, label, pipelineLayout, wgpuVertexStage(vertexModule, vertexLayout), { module: fragmentModule, entryPoint: "fragmentMain", targets: [{ format: SCENE_WEBGPU_PICK_ID_FORMAT }] }, { topology: "triangle-list", cullMode: "none" }, true);
  }

  function sceneWebGPUPickSharedAPI() {
    if (typeof window === "undefined") return null;
    return window.__gosx_scene3d_api || null;
  }

  function sceneWebGPUPickSharedFn(name: any) {
    var api = sceneWebGPUPickSharedAPI();
    var fn = api ? api[name] : null;
    return typeof fn === "function" ? fn : null;
  }

  // Port of sceneBoundsSize in 17-scene-input.ts: absolute extents, largest
  // first.
  function sceneWebGPUPickBoundsExtents(bounds: any) {
    if (!bounds || typeof bounds !== "object") return [0, 0, 0];
    return [
      Math.abs(sceneNumber(bounds.maxX, 0) - sceneNumber(bounds.minX, 0)),
      Math.abs(sceneNumber(bounds.maxY, 0) - sceneNumber(bounds.minY, 0)),
      Math.abs(sceneNumber(bounds.maxZ, 0) - sceneNumber(bounds.minZ, 0)),
    ].sort(function(a, b) { return b - a; });
  }

  // Port of sceneObjectAllowsPointerPick in 17-scene-input.ts. The pick pass
  // must draw exactly the set that file picks, so a non-pickable object never
  // occludes a pickable one in the ID buffer.
  function sceneWebGPUPickAllowsObject(object: any) {
    if (!object || object.viewCulled || object._crowdBatch === true || object._crowdSkin) return false;
    if (typeof object.pickable === "boolean") return object.pickable;
    if (object.kind === "plane") return false;
    var extents = sceneWebGPUPickBoundsExtents(object.bounds);
    return extents[0] > SCENE_WEBGPU_PICK_MIN_EXTENT_X && extents[1] > SCENE_WEBGPU_PICK_MIN_EXTENT_Y;
  }

  // sceneWebGPUPickIDPlan assigns pick IDs over a bundle. ID 0 stays reserved
  // for background, so the first target gets ID 1 — the same convention as
  // buildInstancedPickTargets(meshes, 1) in render/bundle/pick.go.
  //
  // Group order matches sceneRaycastPick in 17-scene-input.ts: mesh objects
  // first, then instanced meshes. Each entry records the group, the index
  // within that group, and the instance span, so a returned ID maps back to one
  // exact draw.
  function sceneWebGPUPickIDPlan(bundle: any) {
    var plan: any = { entries: [], meshBases: [], instancedBases: [], nextID: 1 };
    if (!bundle) return plan;

    var meshObjects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    for (var m = 0; m < meshObjects.length; m += 1) {
      plan.meshBases[m] = 0;
      var obj = meshObjects[m];
      if (!obj || !sceneWebGPUPickAllowsObject(obj)) continue;
      var vertexCount = Math.floor(sceneNumber(obj.vertexCount, 0));
      if (!Number.isFinite(sceneNumber(obj.vertexOffset, NaN)) || vertexCount <= 0) continue;
      plan.meshBases[m] = plan.nextID;
      plan.entries.push({ id: plan.nextID, group: "mesh", index: m, count: 1, slot: plan.entries.length });
      plan.nextID += 1;
    }

    var instanced = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    for (var i = 0; i < instanced.length; i += 1) {
      plan.instancedBases[i] = 0;
      var mesh = instanced[i];
      if (!mesh || !sceneWebGPUPickAllowsObject(mesh)) continue;
      var transforms = mesh.transforms;
      if (!transforms || typeof transforms.length !== "number") continue;
      var count = Math.min(
        Math.max(0, Math.floor(sceneNumber(mesh.count, 0))),
        Math.floor(transforms.length / 16)
      );
      if (count <= 0) continue;
      plan.instancedBases[i] = plan.nextID;
      plan.entries.push({ id: plan.nextID, group: "instanced", index: i, count: count, slot: plan.entries.length });
      plan.nextID += count;
    }
    return plan;
  }

  // sceneWebGPUPickEntryForID finds the plan entry that owns an ID and reports
  // the instance offset inside it.
  function sceneWebGPUPickEntryForID(plan: any, id: any) {
    var wanted = Math.floor(sceneNumber(id, 0));
    if (!plan || !Array.isArray(plan.entries) || wanted <= 0) return null;
    for (var i = 0; i < plan.entries.length; i += 1) {
      var entry = plan.entries[i];
      if (!entry) continue;
      if (wanted >= entry.id && wanted < entry.id + entry.count) {
        return { entry: entry, instanceIndex: wanted - entry.id };
      }
    }
    return null;
  }

  // sceneWebGPUPickSingleInstanceMesh clones a mesh down to the one instance
  // the GPU selected. sceneRaycastPickInstancedMeshes then computes the hit for
  // that instance with the identical math WebGL2 uses, instead of re-running
  // its nearest-instance search (which uses a sphere approximation and can
  // disagree with the exact rasterized answer).
  function sceneWebGPUPickSingleInstanceMesh(mesh: any, instanceIndex: any) {
    var transforms = mesh && mesh.transforms;
    var base = instanceIndex * 16;
    if (!transforms || typeof transforms.length !== "number" || base + 15 >= transforms.length) {
      return null;
    }
    var slice = new Float32Array(16);
    for (var k = 0; k < 16; k += 1) {
      slice[k] = sceneNumber(transforms[base + k], 0);
    }
    var clone = Object.create(Object.getPrototypeOf(mesh) || Object.prototype);
    for (var key in mesh) {
      if (Object.prototype.hasOwnProperty.call(mesh, key)) clone[key] = mesh[key];
    }
    clone.count = 1;
    clone.transforms = slice;
    return clone;
  }

  // Port of sceneNearestRaycastHit in 17-scene-input.ts.
  function sceneWebGPUPickNearestHit(current: any, candidate: any) {
    if (!candidate) return current;
    if (!current || candidate.distance < current.distance) return candidate;
    return current;
  }

  // sceneWebGPUPickRefineHit turns an ID into the full hit record by running
  // the shared CPU raycast on the ONE target the GPU selected.
  function sceneWebGPUPickRefineHit(bundle: any, plan: any, id: any, ray: any) {
    var found = sceneWebGPUPickEntryForID(plan, id);
    if (!found || !ray) return null;
    var entry = found.entry;

    if (entry.group === "mesh") {
      var raycastGroup = sceneWebGPUPickSharedFn("sceneRaycastPickGroup");
      var meshObjects = Array.isArray(bundle && bundle.meshObjects) ? bundle.meshObjects : [];
      var obj = meshObjects[entry.index];
      if (!raycastGroup || !obj) return null;
      return raycastGroup(ray, [obj], bundle.worldMeshPositions, entry.index, bundle.worldMeshUVs);
    }

    var raycastInstanced = sceneWebGPUPickSharedFn("sceneRaycastPickInstancedMeshes");
    var instanced = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [];
    var mesh = instanced[entry.index];
    if (!raycastInstanced || !mesh) return null;
    var single = sceneWebGPUPickSingleInstanceMesh(mesh, found.instanceIndex);
    if (!single) return null;
    var hit = raycastInstanced(ray, [single], entry.index);
    if (!hit) return null;
    // Report the real mesh and the real instance index, not the single-instance
    // clone the raycast ran against.
    hit.object = mesh;
    hit.instanceIndex = found.instanceIndex;
    return hit;
  }

  // sceneWebGPUPickResolve produces the final hit record for a read-back ID.
  // It returns exactly what sceneRaycastPick returns on WebGL2: the same
  // fields, from the same helpers, plus `ray`. null means background.
  //
  // The third CPU group (bundle.objects over bundle.worldPositions) is merged
  // in on the CPU. The WebGPU renderer rasterizes bundle.worldPositions as a
  // line list, never as triangles, so that group has no ID-buffer draw to
  // resolve. Merging by nearest distance keeps coverage identical to
  // sceneRaycastPick.
  function sceneWebGPUPickResolve(bundle: any, plan: any, id: any, ray: any) {
    if (!bundle || !ray) return null;
    var hit = sceneWebGPUPickRefineHit(bundle, plan, id, ray);
    var raycastGroup = sceneWebGPUPickSharedFn("sceneRaycastPickGroup");
    if (raycastGroup && Array.isArray(bundle.objects) && bundle.objects.length > 0) {
      hit = sceneWebGPUPickNearestHit(
        hit,
        raycastGroup(ray, bundle.objects, bundle.worldPositions, 0, null)
      );
    }
    if (hit) hit.ray = ray;
    return hit;
  }

  function sceneWebGPUPickSnapshotBundle(bundle: any) {
    if (!bundle || !Array.isArray(bundle.meshObjects)) return bundle;
    var copy = Object.assign({}, bundle);
    copy.meshObjects = bundle.meshObjects.map(function(obj: any) {
      if (!obj || !obj.retainedGeometry || !obj.modelMatrix || obj.modelMatrix.length < 16) {
        return obj;
      }
      return Object.assign({}, obj, { modelMatrix: new Float32Array(obj.modelMatrix) });
    });
    return copy;
  }

  // createSceneWebGPUPicker owns the pick textures, pipelines, and the single
  // in-flight readback. The adapter supplies the renderer-scoped closures the
  // pick pass needs; keeping the picker at module scope stops
  // createSceneWebGPURenderer from growing further.
  //
  // adapter fields:
  //   viewProjection()          -> Float32Array(16), WebGPU-convention VP
  //   meshPositions()           -> { buffer, components } or null
  //   bindMeshPositions(...)    -> bool, binds a vertex slice by vertex range
  //   instancedGeometry(mesh)   -> { positions, vertexCount, ... } or null
  //   instancedGeometryBuffer(geom, slot, data) -> GPUBuffer
  //   instancedTransformBuffer(mesh, data)      -> GPUBuffer
  //   instancedCount(mesh)      -> int
  //   instancedTransforms(mesh, count) -> Float32Array or null
  //   onError(message)          -> void
  function createSceneWebGPUPicker(device: any, adapter: any) {
    if (!device || !adapter) return null;

    var vertexModule = null;
    var instancedVertexModule = null;
    var fragmentModule = null;
    var bindGroupLayout: any = null;
    var pipelineLayout = null;
    var pipeline: any = null;
    var instancedPipeline: any = null;
    var uniformBuffer: any = null;
    var bindGroup: any = null;
    var idTexture: any = null;
    var idView: any = null;
    var depthTexture: any = null;
    var depthView: any = null;
    var idWidth = 0;
    var idHeight = 0;
    var initFailed = false;
    var uniformSlots = 0;
    var uniformData: any = null;
    var uniformIDs = null;
    var pending: any = null;
    // Superseded requests whose copy is already on the GPU. Their callbacks
    // never fire, but their staging buffers must still be mapped and released
    // or the buffer leaks. Mirrors retiredPicks in render/bundle/pick.go.
    var retired: any[] = [];
    var stats = { requests: 0, drops: 0, passes: 0, draws: 0, readbacks: 0, skipped: 0, lastID: 0, lastError: "" };

    function ensureResources() {
      if (initFailed) return false;
      if (pipeline && instancedPipeline) return true;
      try {
        vertexModule = device.createShaderModule({ label: "pick-vert", code: WGSL_PICK_VERTEX });
        instancedVertexModule = device.createShaderModule({ label: "pick-instanced-vert", code: WGSL_PICK_INSTANCED_VERTEX });
        fragmentModule = device.createShaderModule({ label: "pick-frag", code: WGSL_PICK_FRAGMENT });
        // hasDynamicOffset is what makes one buffer serve every draw. Without
        // it each draw would need its own writeBuffer, and because
        // queue.writeBuffer lands BEFORE the submitted commands run, every draw
        // in the pass would read the LAST baseID written. One slot per draw plus
        // a dynamic offset is the only correct single-buffer form.
        bindGroupLayout = wgpuBGL(device, "gosx-pick-frame", [[{ buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: SCENE_WEBGPU_PICK_SLOT_BYTES } }, 1]]);







        pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
        pipeline = wgpuCreatePickPipeline(
          device, pipelineLayout, vertexModule, fragmentModule,
          WGPU_SHADOW_VERTEX_LAYOUT, "gosx-pick"
        );
        instancedPipeline = wgpuCreatePickPipeline(
          device, pipelineLayout, instancedVertexModule, fragmentModule,
          WGPU_SHADOW_INSTANCED_VERTEX_LAYOUT, "gosx-pick-instanced"
        );
        return true;
      } catch (err) {
        initFailed = true;
        stats.lastError = String(err && (err.message || err) || "pick-init-failed");
        adapter.onError?.(stats.lastError);
        return false;
      }
    }

    function ensureTargets(width: any, height: any) {
      if (idTexture && idWidth === width && idHeight === height) return true;
      if (idTexture) idTexture.destroy();
      if (depthTexture) depthTexture.destroy();
      idTexture = depthTexture = null;
      idView = depthView = null;
      idWidth = idHeight = 0;
      try {
        idTexture = device.createTexture({
          label: "gosx-pick-id",
          size: [width, height, 1],
          format: SCENE_WEBGPU_PICK_ID_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        depthTexture = device.createTexture({
          label: "gosx-pick-depth",
          size: [width, height, 1],
          format: "depth24plus",
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        idView = idTexture.createView();
        depthView = depthTexture.createView();
        idWidth = width;
        idHeight = height;
        return true;
      } catch (err) {
        stats.lastError = String(err && (err.message || err) || "pick-target-failed");
        adapter.onError?.(stats.lastError);
        return false;
      }
    }

    // ensureUniformSlots grows the uniform buffer to hold one 256-byte slot per
    // plan entry, and rebuilds the bind group to match. Returns the slot count
    // the buffer can serve; entries past it are skipped and counted.
    function ensureUniformSlots(wanted: any) {
      var need = Math.max(1, Math.min(wanted, SCENE_WEBGPU_PICK_MAX_SLOTS));
      if (uniformBuffer && uniformSlots >= need) return uniformSlots;
      if (uniformBuffer) uniformBuffer.destroy();
      uniformBuffer = device.createBuffer({
        label: "gosx-pick-uniforms",
        size: need * SCENE_WEBGPU_PICK_ROW_ALIGNMENT,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [{
          binding: 0,
          resource: { buffer: uniformBuffer, offset: 0, size: SCENE_WEBGPU_PICK_ROW_ALIGNMENT },
        }],
      });
      uniformSlots = need;
      uniformData = new Float32Array(need * SCENE_WEBGPU_PICK_ROW_ALIGNMENT / 4);
      uniformIDs = new Uint32Array(uniformData.buffer);
      return uniformSlots;
    }

    // uploadPickUniforms fills every slot and uploads them in ONE writeBuffer,
    // before the pass begins. Slot i holds the view-projection matrix and the
    // base ID of plan entry i.
    function uploadPickUniforms(plan: any, viewProjection: any, bundle: any) {
      var slots = ensureUniformSlots(plan.entries.length);
      var floatsPerSlot = SCENE_WEBGPU_PICK_ROW_ALIGNMENT / 4;
      var used = Math.min(plan.entries.length, slots);
      for (var i = 0; i < used; i += 1) {
        var base = i * floatsPerSlot;
        if (viewProjection && viewProjection.length >= 16) {
          for (var k = 0; k < 16; k += 1) uniformData[base + k] = viewProjection[k];
        }
        uniformIDs[base + 16] = plan.entries[i].id >>> 0;
        uniformIDs[base + 17] = 0;
        uniformIDs[base + 18] = 0;
        uniformIDs[base + 19] = 0;
        var entry = plan.entries[i];
        var meshObjects = bundle && Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
        var obj = entry && entry.group === "mesh" ? meshObjects[entry.index] : null;
        var model = obj && obj.retainedGeometry && obj.modelMatrix && obj.modelMatrix.length >= 16
          ? obj.modelMatrix
          : null;
        for (var mk = 0; mk < 16; mk++) {
          uniformData[base + 20 + mk] = model
            ? sceneNumber(model[mk], mk % 5 === 0 ? 1 : 0)
            : (mk % 5 === 0 ? 1 : 0);
        }
      }
      if (plan.entries.length > slots) stats.skipped += plan.entries.length - slots;
      device.queue.writeBuffer(uniformBuffer, 0, uniformData, 0, used * floatsPerSlot);
      return used;
    }

    // queuePick records a request in the caller's pointer space. x, y, width,
    // and height must be the SAME values the caller feeds sceneScreenToRay, so
    // the GPU pixel and the CPU ray agree. Only one pick may wait at a time;
    // a newer request replaces an older one that has not been submitted yet,
    // matching QueuePickResult in render/bundle/pick.go.
    function queuePick(x: any, y: any, width: any, height: any, callback: any) {
      if (typeof callback !== "function") return false;
      stats.requests += 1;
      if (pending) {
        stats.drops += 1;
        pending.superseded = true;
        if (pending.submitted && !pending.reading) {
          // The GPU already owns this copy. Keep the request so finishReadback
          // still maps and frees its staging buffer.
          retired.push(pending);
        } else if (!pending.submitted && pending.staging) {
          try { pending.staging.destroy(); } catch {}
        }
        // A request already reading owns its own cleanup.
      }
      pending = {
        x: sceneNumber(x, 0),
        y: sceneNumber(y, 0),
        width: Math.max(1, sceneNumber(width, 1)),
        height: Math.max(1, sceneNumber(height, 1)),
        callback: callback,
        submitted: false,
        superseded: false,
        reading: false,
        staging: null,
        bundle: null,
        plan: null,
        ray: null,
      };
      return true;
    }

    function failPending(request: any) {
      if (!request || request.superseded) return;
      if (pending === request) pending = null;
      request.callback(null);
    }

    // recordPickPass draws the pickable geometry of `bundle` into the ID
    // texture and records the 1x1 copy. Call it with the frame encoder AFTER
    // the main pass has ended, so every vertex and transform buffer exists.
    // targetWidth/targetHeight are the render-target size in device pixels.
    function recordPickPass(encoder: any, bundle: any, targetWidth: any, targetHeight: any) {
      var request = pending;
      if (!request || request.submitted || !encoder || !bundle) return false;
      var deviceWidth = Math.max(1, Math.floor(targetWidth));
      var deviceHeight = Math.max(1, Math.floor(targetHeight));

      var scaleX = deviceWidth / request.width;
      var scaleY = deviceHeight / request.height;
      var px = Math.floor(request.x * scaleX);
      var py = Math.floor(request.y * scaleY);
      if (px < 0 || py < 0 || px >= deviceWidth || py >= deviceHeight) {
        // Outside the surface. Report background, exactly like the
        // out-of-bounds branch of recordPickCopy in render/bundle/pick.go.
        failPending(request);
        return false;
      }

      var plan = sceneWebGPUPickIDPlan(bundle);
      var screenToRay = sceneWebGPUPickSharedFn("sceneScreenToRay");
      if (!screenToRay) {
        failPending(request);
        return false;
      }
      var ray = screenToRay(request.x, request.y, request.width, request.height, bundle.camera);
      if (!ensureResources() || !ensureTargets(deviceWidth, deviceHeight)) {
        failPending(request);
        return false;
      }

      var staging = null;
      try {
        staging = device.createBuffer({
          label: "gosx-pick-staging",
          size: SCENE_WEBGPU_PICK_ROW_ALIGNMENT,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
        });
      } catch (err) {
        stats.lastError = String(err && (err.message || err) || "pick-staging-failed");
        failPending(request);
        return false;
      }

      // Fill every uniform slot BEFORE the pass. queue.writeBuffer lands ahead
      // of the submitted commands, so per-draw writes would all collapse onto
      // the last value.
      var slots = uploadPickUniforms(
        plan,
        adapter.viewProjection?.() ?? null,
        bundle
      );

      var pass = encoder.beginRenderPass({
        label: "gosx-pick-pass",
        colorAttachments: [{
          view: idView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        }],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: "clear",
          depthClearValue: 1.0,
          depthStoreOp: "discard",
        },
      });
      // Only the pointer pixel is ever read back, so scissor the pass to it.
      // Vertex work still runs, fragment work does not.
      pass.setScissorRect(px, py, 1, 1);
      var draws = drawPickPass(pass, bundle, plan, slots);
      pass.end();

      encoder.copyTextureToBuffer(
        { texture: idTexture, origin: { x: px, y: py, z: 0 } },
        { buffer: staging, bytesPerRow: SCENE_WEBGPU_PICK_ROW_ALIGNMENT, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 }
      );

      request.staging = staging;
      // Retained objects intentionally reuse one compact model-matrix array
      // across animation frames. Pick readback completes later, so snapshot
      // only those 64-byte matrices here; otherwise CPU hit refinement could
      // observe a newer transform than the GPU ID pass rasterized.
      request.bundle = sceneWebGPUPickSnapshotBundle(bundle);
      request.plan = plan;
      request.ray = ray;
      request.submitted = true;
      stats.passes += 1;
      stats.draws += draws;
      return true;
    }

    // drawPickPass records one draw per plan entry, each bound to its own
    // uniform slot through a dynamic offset. `slots` is the number of entries
    // the uniform buffer can serve; entries past it are dropped, not misdrawn.
    function drawPickPass(pass: any, bundle: any, plan: any, slots: any) {
      var draws = 0;
      var meshRecord = adapter.meshPositions?.() ?? null;
      var meshObjects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
      var instanced = Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      var boundPipeline = "";

      for (var e = 0; e < plan.entries.length && e < slots; e += 1) {
        var entry = plan.entries[e];
        if (!entry) continue;
        var offset = [entry.slot * SCENE_WEBGPU_PICK_ROW_ALIGNMENT];

        if (entry.group === "mesh") {
          var obj = meshObjects[entry.index];
          if (!obj) continue;
          var count = Math.floor(sceneNumber(obj.vertexCount, 0));
          if (count <= 0) continue;
          if (boundPipeline !== "mesh") {
            pass.setPipeline(wgpuRequirePipeline(pipeline));
            boundPipeline = "mesh";
          }
          pass.setBindGroup(0, bindGroup, offset);
          if (!adapter.bindMeshPositions(pass, 0, meshRecord, sceneNumber(obj.vertexOffset, 0), count, obj)) continue;
          pass.draw(count);
          draws += 1;
          continue;
        }

        var mesh = instanced[entry.index];
        if (!mesh) continue;
        var instanceCount = adapter.instancedCount(mesh);
        var transformData = adapter.instancedTransforms(mesh, instanceCount);
        if (!transformData) continue;
        var geom = adapter.instancedGeometry(mesh);
        if (!geom || geom.vertexCount <= 0) continue;
        if (boundPipeline !== "instanced") {
          pass.setPipeline(wgpuRequirePipeline(instancedPipeline));
          boundPipeline = "instanced";
        }
        pass.setBindGroup(0, bindGroup, offset);
        pass.setVertexBuffer(0, adapter.instancedGeometryBuffer(geom, "_gosxWGPUInstancedShadowPositionBuffer", geom.positions));
        pass.setVertexBuffer(1, adapter.instancedTransformBuffer(mesh, transformData));
        // Draw every instance in one call so occlusion between a mesh's own
        // instances is right. The shader stamps baseID + instance_index, so the
        // read-back ID still names one exact instance.
        pass.draw(geom.vertexCount, Math.min(instanceCount, entry.count));
        draws += 1;
      }
      return draws;
    }

    // finishReadback starts the async map for a submitted request. It never
    // blocks: mapAsync resolves on a later task, and the callback runs then.
    // Call it right after device.queue.submit.
    function finishReadback() {
      // Drain superseded requests first so their staging buffers are freed even
      // though nothing consumes their result.
      if (retired.length > 0) {
        var stale = retired;
        retired = [];
        for (var i = 0; i < stale.length; i += 1) startReadback(stale[i]);
      }
      return startReadback(pending);
    }

    function startReadback(request: any) {
      if (!request || !request.submitted || !request.staging || request.reading) return false;
      request.reading = true;
      var staging = request.staging;
      staging.mapAsync(GPUMapMode.READ).then(function() {
        var id = 0;
        try {
          id = new Uint32Array(staging.getMappedRange(0, 4).slice(0))[0] >>> 0;
        } catch (err) {
          stats.lastError = String(err && (err.message || err) || "pick-map-failed");
        }
        try { staging.unmap(); } catch {}
        staging.destroy();
        stats.readbacks += 1;
        stats.lastID = id;
        if (request.superseded) return;
        if (pending === request) pending = null;
        request.callback(sceneWebGPUPickResolve(request.bundle, request.plan, id, request.ray));
      }).catch(function(err: any) {
        stats.lastError = String(err && (err.message || err) || "pick-readback-failed");
        try { staging.destroy(); } catch {}
        if (request.superseded) return;
        if (pending === request) pending = null;
        request.callback(null);
      });
      return true;
    }

    function hasPending() {
      return Boolean(pending);
    }

    function diagnostics() {
      return {
        pickRequests: stats.requests,
        pickDrops: stats.drops,
        pickPasses: stats.passes,
        pickDraws: stats.draws,
        pickSkippedDraws: stats.skipped,
        pickReadbacks: stats.readbacks,
        pickLastID: stats.lastID,
        pickLastError: stats.lastError,
      };
    }

    function dispose() {
      for (const r of retired.concat(pending ? [pending] : [])) {
        r.superseded = true;
        if (r.staging && !r.reading) { try { r.staging.destroy(); } catch {} }
      }
      for (const t of [idTexture, depthTexture, uniformBuffer]) t?.destroy();
      retired = []; pending = idTexture = depthTexture = uniformBuffer = idView = depthView = bindGroup = pipeline = instancedPipeline = uniformData = uniformIDs = null;
      idWidth = idHeight = uniformSlots = 0;
    }

    return {
      preparePipelines: ensureResources,
      queuePick: queuePick,
      recordPickPass: recordPickPass,
      finishReadback: finishReadback,
      hasPending: hasPending,
      diagnostics: diagnostics,
      dispose: dispose,
    };
  }

  // Publish the pure pick helpers so tests and tooling can check them against
  // the WebGL2 pick contract without a GPU.
  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    window.__gosx_scene3d_api.sceneWebGPUPickIDPlan = sceneWebGPUPickIDPlan;
    window.__gosx_scene3d_api.sceneWebGPUPickEntryForID = sceneWebGPUPickEntryForID;
    window.__gosx_scene3d_api.sceneWebGPUPickAllowsObject = sceneWebGPUPickAllowsObject;
    window.__gosx_scene3d_api.sceneWebGPUPickResolve = sceneWebGPUPickResolve;
    window.__gosx_scene3d_api.createSceneWebGPUPicker = createSceneWebGPUPicker;
  }

  // -----------------------------------------------------------------------
  // Lights
  // -----------------------------------------------------------------------
  //
  // GoSX declares seven light kinds. This renderer shades six of them
  // directly and folds LightProbe into the ambient term:
  //
  //   ambient      -> code 0, flat term
  //   light-probe  -> code 0, flat term (coefficients ignored)
  //   directional  -> code 1, plus the two shadow slots
  //   point        -> code 2, distance falloff
  //   spot         -> code 3, cone falloff times distance falloff
  //   hemisphere   -> code 4, sky/ground blend by normal Y
  //   rect-area    -> code 5, polygon form factor plus representative-point
  //                   specular
  //
  // Codes 0..4 are the same numbers the WebGL2 renderer writes, so a scene
  // reads the same type on both GPU backends.

  // One Light is 7 * vec4f. Keep in step with the WGSL struct.
  var SCENE_WEBGPU_LIGHT_FLOATS = 28;
  var SCENE_WEBGPU_LIGHT_BYTES = SCENE_WEBGPU_LIGHT_FLOATS * 4;

  // The storage buffer starts at 8 lights and doubles on demand. WGSL bounds
  // the loop with arrayLength(&lights), so the cap below only limits how much
  // memory one scene may claim. Exceeding it reports through reportIssue
  // instead of dropping lights in silence.
  var SCENE_WEBGPU_LIGHT_CAPACITY_MIN = 8;
  var SCENE_WEBGPU_LIGHT_CAPACITY_MAX = 256;

  // sceneWebGPULightCapacityFor returns the storage capacity that holds count
  // lights: a power of two, at least the minimum, never past the maximum.
  function sceneWebGPULightCapacityFor(count: any) {
    var wanted = Math.max(0, Math.floor(Number(count) || 0)), c = SCENE_WEBGPU_LIGHT_CAPACITY_MIN;
    while (c < wanted && c < SCENE_WEBGPU_LIGHT_CAPACITY_MAX) c *= 2;
    return Math.min(c, SCENE_WEBGPU_LIGHT_CAPACITY_MAX);
  }

  // sceneWebGPULightTypeCode maps a light IR kind to its WGSL type code.
  //
  // light-probe maps to ambient, not point. A LightProbe carries no position,
  // so a point light would invent a falloff the author never asked for. The
  // WebGL2 renderer makes the same choice, which keeps the two backends equal.
  // Neither renderer reads LightProbe.Coefficients; see the light-probe-sh
  // cell in scene/capability/capability.go.
  function sceneWebGPULightTypeCode(kind: any) {
    switch (kind) {
      case "ambient": return 0;
      case "light-probe": return 0;
      case "directional": return 1;
      case "point": return 2;
      case "spot": return 3;
      case "hemisphere": return 4;
      case "rect-area": return 5;
      default: return 2;
    }
  }

  // sceneWebGPUCachedColor parses a light color once per distinct string.
  function sceneWebGPUCachedColor(value: any, fallback: any, cache: any) {
    var cached = typeof value === "string" ? cache?.[value] : null;
    if (cached) return cached;
    var rgba = sceneColorRGBA(value, fallback);
    if (typeof value === "string" && cache) cache[value] = rgba;
    return rgba;
  }

  // sceneWebGPURectAreaBasis writes the world-space half-width and half-height
  // vectors of a rect-area light into out[0..5].
  //
  // GoSX authors a RectAreaLight as a position, an emission direction, a width
  // and a height. The WGSL form factor needs the two in-plane edge vectors, so
  // build an orthonormal frame around the direction here, once per light per
  // frame, instead of per fragment.
  //
  // Sign convention: three.js lights the side where
  // dot(cross(halfWidth, halfHeight), P - center) < 0. Negating the up vector
  // puts that lit side on the +direction side, so a rect-area light shines the
  // way its Direction points, like every other GoSX light.
  function sceneWebGPURectAreaBasis(light: any, out: any) {
    const norm3 = (x: number, y: number, z: number, fx: number, fy: number, fz: number) => {
      const l = Math.hypot(x, y, z);
      return l > 1e-6 ? [x / l, y / l, z / l] : [fx, fy, fz];
    };
    const [nx, ny, nz] = norm3(sceneNumber(light?.directionX, 0), sceneNumber(light?.directionY, -1), sceneNumber(light?.directionZ, 0), 0, -1, 0);
    const [ax, ay, az] = Math.abs(nz) > 0.9 ? [1, 0, 0] : [0, 0, 1];
    const [rx, ry, rz] = norm3(ay * nz - az * ny, az * nx - ax * nz, ax * ny - ay * nx, 1, 0, 0);
    const hw = Math.max(0, sceneNumber(light?.width, 1)) * 0.5, hh = Math.max(0, sceneNumber(light?.height, 1)) * 0.5;
    out[0] = rx * hw; out[1] = ry * hw; out[2] = rz * hw;
    out[3] = (nz * ry - ny * rz) * hh; out[4] = (nx * rz - nz * rx) * hh; out[5] = (ny * rx - nx * ry) * hh;
    return out;
  }

  var _sceneWebGPURectBasis = new Float32Array(6);

  // sceneWebGPUPackLights writes count lights into out as SCENE_WEBGPU_LIGHT_FLOATS
  // floats each, in the WGSL Light layout. It returns a census the caller turns
  // into author diagnostics.
  //
  // Defaults match the WebGL2 renderer field for field, so neither backend
  // invents a value the other does not have. That includes angle: an unset
  // cone angle stays 0 on both backends, which draws nothing. The caller
  // reports that case instead of silently widening the cone here.
  function sceneWebGPUPackLights(lightArray: any, count: any, out: any, colorCache: any, physical: any = false) {
    var census = {
      count: 0,
      spot: 0,
      spotEmptyCone: 0,
      hemisphere: 0,
      rectArea: 0,
      lightProbe: 0,
      lightProbeWithCoefficients: 0,
    };
    var list = Array.isArray(lightArray) ? lightArray : [], sn = sceneNumber;
    var limit = Math.max(0, Math.min(Math.floor(Number(count) || 0), list.length));
    for (var i = 0; i < limit; i++) {
      var light = list[i] || {}, kind = typeof light.kind === "string" ? light.kind.toLowerCase() : "", typeCode = sceneWebGPULightTypeCode(kind), b = i * SCENE_WEBGPU_LIGHT_FLOATS;
      var lc = sceneWebGPUCachedColor(light.color, [1, 1, 1, 1], colorCache), gc = sceneWebGPUCachedColor(light.groundColor, [0, 0, 0, 1], colorCache);
      out.set([
        sn(light.x, 0), sn(light.y, 0), sn(light.z, 0), typeCode,
        sn(light.directionX, 0), sn(light.directionY, -1), sn(light.directionZ, 0), sn(light.intensity, 1),
        wgpuLightChannel(lc[0], physical), wgpuLightChannel(lc[1], physical), wgpuLightChannel(lc[2], physical), sn(light.range, 0),
        sn(light.decay, 2), sn(light.shadowBias, 0.005), light.castShadow ? 1 : 0, sn(light.angle, 0),
        wgpuLightChannel(gc[0], physical), wgpuLightChannel(gc[1], physical), wgpuLightChannel(gc[2], physical), clamp01(sn(light.penumbra, 0)),
      ], b);
      if (typeCode === 5) {
        sceneWebGPURectAreaBasis(light, _sceneWebGPURectBasis);
        out.set([_sceneWebGPURectBasis[0], _sceneWebGPURectBasis[1], _sceneWebGPURectBasis[2], 0, _sceneWebGPURectBasis[3], _sceneWebGPURectBasis[4], _sceneWebGPURectBasis[5], 0], b + 20);
      } else {
        out.fill(0, b + 20, b + 28); if (typeCode === 1 || typeCode === 3) { var directionLength = Math.hypot(out[b + 4], out[b + 5], out[b + 6]); if (directionLength > 0) { out[b + 24] = -out[b + 4] / directionLength; out[b + 25] = -out[b + 5] / directionLength; out[b + 26] = -out[b + 6] / directionLength; } }
        // Spot lights reuse areaHalfWidth.xy for outer and inner cone cosines.
        if (typeCode === 3) {
          out[b + 20] = Math.cos(out[b + 15]);
          out[b + 21] = Math.cos(Math.fround(out[b + 15] * Math.fround(1 - out[b + 19])));
        }
      }
      census.count += 1;
      if (typeCode === 3) { census.spot += 1; if (!(sn(light.angle, 0) > 0)) census.spotEmptyCone += 1; }
      else if (typeCode === 4) census.hemisphere += 1;
      else if (typeCode === 5) census.rectArea += 1;
      if (kind === "light-probe") { census.lightProbe += 1; if (Array.isArray(light.coefficients) && light.coefficients.length > 0) census.lightProbeWithCoefficients += 1; }
    }
    return census;
  }

  // sceneWebGPUReportLightingIssue routes one lighting diagnostic to the shared
  // issue channel. Authors cannot see a wrong image on a backend they do not
  // run, so every known deviation reports itself.
  function sceneWebGPUReportLightingIssue(record: any) {
    try {
      if (typeof window !== "undefined" && window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue(record);
        return true;
      }
    } catch (e) {
      // Fall through to the console below.
    }
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("[gosx] scene3d lighting: " + (record && record.message));
    }
    return false;
  }

  // sceneWebGPULightIssues turns a census plus a light total into the list of
  // diagnostics an author must see. Pure, so a test can check it without a GPU.
  function sceneWebGPULightIssues(census: any, requested: any, capacity: any) {
    var issues = [];
    var total = Math.max(0, Math.floor(Number(requested) || 0));
    var cap = Math.max(0, Math.floor(Number(capacity) || 0));
    if (total > cap) {
      issues.push({
        code: "light-cap",
        message: total + " lights declared; WebGPU draws the first " + cap + ".",
      });
    }
    if (census && census.spotEmptyCone > 0) {
      issues.push({
        code: "spot-empty-cone",
        message: census.spotEmptyCone + " spot light(s) have Angle 0: the cone is empty and adds no light.",
      });
    }
    if (census && census.rectArea > 0) {
      issues.push({
        code: "rect-area-specular",
        message: census.rectArea + " rect-area light(s): diffuse is exact, specular is a representative-point approximation (no LTC tables).",
      });
    }
    if (census && census.lightProbeWithCoefficients > 0) {
      issues.push({
        code: "light-probe-sh",
        message: census.lightProbeWithCoefficients + " light probe(s): spherical-harmonic coefficients are ignored, the probe shades as ambient.",
      });
    }
    return issues;
  }

  // Publish the pure light helpers so tests can check the packing, the type
  // mapping, and the diagnostics without a GPU.
  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    Object.assign(window.__gosx_scene3d_api, {
      sceneWebGPULightTypeCode, sceneWebGPUPackLights, sceneWebGPURectAreaBasis, sceneWebGPULightCapacityFor, sceneWebGPULightIssues,
      SCENE_WEBGPU_LIGHT_FLOATS, SCENE_WEBGPU_LIGHT_BYTES, SCENE_WEBGPU_LIGHT_CAPACITY_MAX,
    });
  }

  // SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES is the instance count above which
  // the renderer's own cull kernel pays for itself. Below it, one compute
  // dispatch, one uniform upload and one indirect draw cost more than drawing
  // every instance.
  var SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES = 256;

  // -----------------------------------------------------------------------
  // Render bundles
  // -----------------------------------------------------------------------
  //
  // A GPURenderBundle records a set of draws once and replays them with one
  // executeBundles call. Replay removes every per-draw crossing into the
  // browser's WebGPU implementation, and it removes the per-draw validation the
  // implementation repeats on a plain pass.
  //
  // The hard part is invalidation. A bundle holds its pipelines, bind groups and
  // buffers BY REFERENCE. Buffer CONTENTS may change freely — a uniform written
  // with queue.writeBuffer between frames reaches the replayed draw, which is
  // the whole point. What must never change is the command stream itself: the
  // object identities and the numeric arguments. Replaying a bundle whose draw
  // set moved on renders the wrong image, silently.
  //
  // This renderer does not guess at the determinants. It records the exact
  // command stream a frame WOULD encode, using a recorder that implements the
  // encoder subset the draw functions call, and compares that stream against the
  // stream the cached bundle was built from. The comparison is the command
  // stream, so it has no blind spots by construction: any change in a pipeline,
  // a bind group, a buffer, an offset, a vertex count or an instance count
  // changes a token and forces a re-encode.
  //
  // The recorder costs one walk of the draw list per frame and issues no WebGPU
  // calls. The saving is every setPipeline, setBindGroup, setVertexBuffer and
  // draw call the frame would otherwise make.

  var SCENE_WEBGPU_BUNDLE_OP_PIPELINE = 1;
  var SCENE_WEBGPU_BUNDLE_OP_BIND_GROUP = 2;
  var SCENE_WEBGPU_BUNDLE_OP_VERTEX_BUFFER = 3;
  var SCENE_WEBGPU_BUNDLE_OP_INDEX_BUFFER = 4;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW = 5;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED = 6;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW_INDIRECT = 7;
  var SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED_INDIRECT = 8;

  // sceneWebGPUBundleObjectID stamps a stable small integer on a GPU object so
  // the recorder can compare identities with a number rather than a reference.
  // A WeakMap would work too; a hidden property avoids the lookup cost on the
  // hot path and lets a test read the id back.
  function sceneWebGPUBundleObjectID(value: any, counter: any) {
    if (value === null || value === undefined) return 0;
    if (typeof value !== "object" && typeof value !== "function") return 0;
    var id = value.__gosxWGPUBundleID;
    if (typeof id === "number") return id;
    id = counter.next++;
    try {
      Object.defineProperty(value, "__gosxWGPUBundleID", {
        value: id,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    } catch (_stampError) {
      // A frozen or exotic object cannot carry the stamp. Return 0, which never
      // matches a stamped id, so such a frame simply never replays a bundle.
      return 0;
    }
    return id;
  }

  // createSceneWebGPUDrawRecorder returns an object with the GPURenderPassEncoder
  // subset the bundled draw paths use. It appends every call to a reusable
  // numeric token array. It never allocates after the first few frames.
  function createSceneWebGPUDrawRecorder(keepResources = false) {
    var tokens: any[] = [];
    var length = 0;
    var counter = { next: 1 };
    var drawCount = 0;
    var unsupported = 0;

    function push(value: any) {
      tokens[length++] = value;
    }

    function pushID(value: any) {
      // A partial pass also needs the resources to emit commands on a
      // cache miss, without rerunning uploads or advancing draw counters.
      if (keepResources) { push(value); return; }
      var id = sceneWebGPUBundleObjectID(value, counter);
      if (id === 0 && value !== null && value !== undefined) unsupported++;
      tokens[length++] = id;
    }

    return {
      reset: function() {
        length = 0;
        drawCount = 0;
        unsupported = 0;
      },
      length: function() { return length; },
      drawCount: function() { return drawCount; },
      // unsupportedCount counts objects that refused an identity stamp. A
      // non-zero count makes the frame ineligible rather than risking a false
      // match on id 0.
      unsupportedCount: function() { return unsupported; },
      tokens: function() { return tokens; },

      setPipeline: function(pipeline: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_PIPELINE);
        pushID(pipeline);
      },
      setBindGroup: function(index: any, group: any, offsets?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_BIND_GROUP);
        push(index);
        pushID(group);
        // Dynamic offsets are numbers, and a changed offset changes the draw, so
        // they belong in the stream.
        if (offsets === null || offsets === undefined) {
          push(-1);
        } else if (typeof offsets === "number") {
          push(1);
          push(offsets);
        } else {
          push(offsets.length);
          for (var i = 0; i < offsets.length; i++) push(offsets[i]);
        }
      },
      setVertexBuffer: function(slot: any, buffer: any, offset?: any, size?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_VERTEX_BUFFER);
        push(slot);
        pushID(buffer);
        push(offset === undefined ? 0 : offset);
        push(size === undefined ? -1 : size);
      },
      setIndexBuffer: function(buffer: any, format: any, offset?: any, size?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_INDEX_BUFFER);
        pushID(buffer);
        push(format === "uint16" ? 16 : 32);
        push(offset === undefined ? 0 : offset);
        push(size === undefined ? -1 : size);
      },
      draw: function(vertexCount: any, instanceCount?: any, firstVertex?: any, firstInstance?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW);
        push(vertexCount);
        push(instanceCount === undefined ? 1 : instanceCount);
        push(firstVertex === undefined ? 0 : firstVertex);
        push(firstInstance === undefined ? 0 : firstInstance);
        drawCount++;
      },
      drawIndexed: function(indexCount: any, instanceCount?: any, firstIndex?: any, baseVertex?: any, firstInstance?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED);
        push(indexCount);
        push(instanceCount === undefined ? 1 : instanceCount);
        push(firstIndex === undefined ? 0 : firstIndex);
        push(baseVertex === undefined ? 0 : baseVertex);
        push(firstInstance === undefined ? 0 : firstInstance);
        drawCount++;
      },
      drawIndirect: function(buffer: any, offset?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW_INDIRECT);
        pushID(buffer);
        push(offset === undefined ? 0 : offset);
        drawCount++;
      },
      drawIndexedIndirect: function(buffer: any, offset?: any) {
        push(SCENE_WEBGPU_BUNDLE_OP_DRAW_INDEXED_INDIRECT);
        pushID(buffer);
        push(offset === undefined ? 0 : offset);
        drawCount++;
      },
    };
  }

  // The numeric snapshot holds no GPU resources.
  function sceneWebGPUCopyBundleTokens(tokens: any, length: any) {
    var out = new Array(length);
    for (var i = 0; i < length; i++) out[i] = tokens[i];
    return out;
  }

  // createSceneWebGPUBundleCache owns one cached GPURenderBundle and the token
  // stream it was built from. Call plan() with a function that drives an encoder,
  // then act on the verdict.
  function createSceneWebGPUBundleCache() {
    var recorder = createSceneWebGPUDrawRecorder();
    var savedTokens: any = null;
    var savedLayout = "";
    var bundle: any = null;
    var encodes = 0;
    var replays = 0;
    var lastDrawCount = 0;
    var consecutiveMisses = 0, previousMissTokens: any = null;

    return {
      recorder: recorder,
      // plan records the frame's command stream and reports whether the cached
      // bundle still matches it. layoutKey covers everything OUTSIDE the command
      // stream that a bundle encoder bakes in: the colour formats, the depth
      // format and the sample count.
      plan: function(layoutKey: any, encodeFn: any) {
        recorder.reset();
        encodeFn(recorder);
        lastDrawCount = recorder.drawCount();
        if (recorder.unsupportedCount() > 0) {
          return { reusable: false, eligible: false, reason: "unstamped-object" };
        }
        if (recorder.drawCount() === 0) {
          return { reusable: false, eligible: false, reason: "no-draws" };
        }
        // Ping-pong bindings never settle. Encode directly until two command
        // streams agree again, so temporary churn does not disable bundles forever.
        if (consecutiveMisses >= 4) {
          if (!sceneWebGPUBundleTokensMatch(recorder.tokens(), recorder.length(), previousMissTokens)) {
            previousMissTokens = sceneWebGPUCopyBundleTokens(recorder.tokens(), recorder.length());
            return { reusable: false, eligible: false, reason: "binding-thrash" };
          }
          consecutiveMisses = 0;
        }
        var reusable = bundle !== null &&
          savedLayout === layoutKey &&
          sceneWebGPUBundleTokensMatch(recorder.tokens(), recorder.length(), savedTokens);
        consecutiveMisses = reusable ? 0 : consecutiveMisses + 1;
        previousMissTokens = !reusable && consecutiveMisses >= 3 ? sceneWebGPUCopyBundleTokens(recorder.tokens(), recorder.length()) : null;
        if (consecutiveMisses >= 4) return { reusable: false, eligible: false, reason: "binding-thrash" };
        return { reusable: reusable, eligible: true, reason: reusable ? "replay" : "re-encode" };
      },
      // adopt stores a freshly finished bundle together with the stream the
      // recorder holds right now. Call it immediately after plan() reported a
      // miss and the caller encoded for real.
      adopt: function(layoutKey: any, finished: any) {
        bundle = finished;
        savedLayout = layoutKey;
        savedTokens = sceneWebGPUCopyBundleTokens(recorder.tokens(), recorder.length());
        encodes++;
      },
      markReplayed: function() { replays++; },
      bundle: function() { return bundle; },
      invalidate: function() {
        bundle = null;
        savedTokens = null;
        savedLayout = "";
        consecutiveMisses = 0; previousMissTokens = null;
      },
      stats: function() {
        return { encodes: encodes, replays: replays, draws: lastDrawCount };
      },
    };
  }

  // sceneWebGPUBundleLayoutKey names the render-target shape a bundle encoder
  // bakes in. A bundle built for one shape is invalid for another.
  function sceneWebGPUBundleLayoutKey(colorFormat: any, depthFormat: any, sampleCount: any) {
    return String(colorFormat) + "|" + String(depthFormat) + "|" + String(sampleCount);
  }

  // sceneWebGPUBundleIneligibleReason names the first scene feature that keeps a
  // frame off the bundled path, or "" when the frame qualifies.
  //
  // The bundled set is the PBR mesh draws plus the instanced mesh draws. Every
  // other draw path stays on the direct encoder, and a frame that holds one of
  // them does not bundle at all. Two reasons:
  //
  //   1. Draw ORDER inside one render pass decides the image. Bundling a subset
  //      and interleaving direct draws around it would need the bundle split at
  //      every boundary, which throws the saving away.
  //   2. The excluded paths rebuild bind groups or reallocate vertex buffers per
  //      frame, so their command stream rarely repeats. Recording them would
  //      cost the walk and never earn a replay.
  //
  // Skinned and computed-morph draws bind buffers a compute pass rewrites.
  // The recorder would catch resource changes; these paths stay direct
  // because they rarely reuse the same command stream.
  function sceneWebGPUBundleIneligibleReason(flags: any) {
    if (!flags) return "no-flags";
    if (flags.disabled) return "disabled";
    if (flags.gpuDrivenSplit) return "gpu-driven-occlusion";
    if (flags.hasWater) return "water";
    if (flags.hasPoints) return "points";
    if (flags.hasLabels) return "labels";
    if (flags.hasScreenLines) return "screen-lines";
    if (flags.hasSurfaces) return "surfaces";
    if (flags.hasWorldLines) return "world-lines";
    if (flags.hasDynamicMeshes) return "dynamic-meshes";
    if (!flags.hasBundleableDraws) return "nothing-to-bundle";
    return "";
  }

  // SCENE_GPU_DRIVEN_INERT_HOST stands in for the GPU-driven instancing host
  // (indirect-instancing.ts, compute chunk) until that chunk publishes its factory.
  // Every method reports "not handled", so render() needs no branch for it.
  var SCENE_GPU_DRIVEN_INERT_HOST = {
    beginFrame: function() { return false; },
    owns: function() { return false; },
    drawMesh: function() { return false; },
    lightView: function() { return false; },
    drawShadowMesh: function() { return false; },
    splitsMainPass: function() { return false; },
    encodeLateCull: () => false, drawLatePass() {},
    prepareMainPass: function() { return false; },
    splitMainPass: function() { return arguments[1]; }, resumeMainPass: function() {},
    finishEncoding: function() { return false; },
    endFrame: function() { return false; },
    dispose: function() {},
  };

  function wgpuPrepareOcclusionMainPass(descriptor: any, gpuDriven: any, crowd: any) {
    if (!gpuDriven.splitsMainPass() && !crowd.splitsMainPass()) return null;
    var resolveTargets = descriptor.colorAttachments.map((c: any) => c.resolveTarget);
    var timestamps = descriptor.timestampWrites;
    crowd.prepareMainPass(descriptor); gpuDriven.prepareMainPass(descriptor);
    return { resolveTargets, timestamps, gpuDriven, crowd };
  }
  function wgpuExecuteOcclusionMainPassSplit(encoder: any, pass: any, descriptor: any, splitCtx: any, frameBindGroup: any, materials: any, opaque: any) {
    if (!splitCtx) return pass;
    pass.end();
    var gpuDriven = splitCtx.gpuDriven, crowd = splitCtx.crowd;
    var depthView = descriptor.depthStencilAttachment.view;
    if (gpuDriven.splitsMainPass()) gpuDriven.encodeLateCull(encoder, depthView);
    if (crowd.splitsMainPass()) crowd.encodeLateCull(encoder, depthView);
    var latePass = encoder.beginRenderPass({ label: "gosx-main-late", colorAttachments: descriptor.colorAttachments.map((c: any, idx: number) => ({ ...c, loadOp: "load", storeOp: "store", resolveTarget: splitCtx.resolveTargets[idx] })), depthStencilAttachment: { view: depthView, depthLoadOp: "load", depthStoreOp: "store" }, timestampWrites: splitCtx.timestamps || undefined });
    if (gpuDriven.splitsMainPass()) gpuDriven.drawLatePass(latePass, frameBindGroup, materials, opaque);
    if (crowd.splitsMainPass()) crowd.drawLatePass(latePass, frameBindGroup, materials);
    gpuDriven.resumeMainPass(descriptor); crowd.resumeMainPass(descriptor);
    for (var idx = 0; idx < splitCtx.resolveTargets.length; idx++) descriptor.colorAttachments[idx].resolveTarget = splitCtx.resolveTargets[idx];
    return latePass;
  }

  // sceneWebGPUDrawListHasDynamicMesh reports whether any object in the three
  // pass lists draws through a path the bundled set excludes.
  function sceneWebGPUDrawListHasDynamicMesh(drawList: any, isDynamic: any) {
    if (!drawList) return false;
    var passes = ["opaque", "alpha", "additive"];
    for (var p = 0; p < passes.length; p++) {
      var list = drawList[passes[p]];
      if (!Array.isArray(list)) continue;
      for (var i = 0; i < list.length; i++) {
        if (isDynamic(list[i])) return true;
      }
    }
    return false;
  }

  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    window.__gosx_scene3d_api.createSceneWebGPUDrawRecorder = createSceneWebGPUDrawRecorder;
    window.__gosx_scene3d_api.createSceneWebGPUBundleCache = createSceneWebGPUBundleCache;
    window.__gosx_scene3d_api.sceneWebGPUBundleLayoutKey = sceneWebGPUBundleLayoutKey;
    window.__gosx_scene3d_api.sceneWebGPUBundleIneligibleReason = sceneWebGPUBundleIneligibleReason;
    window.__gosx_scene3d_api.sceneWebGPUDrawListHasDynamicMesh = sceneWebGPUDrawListHasDynamicMesh;
    window.__gosx_scene3d_api.sceneWebGPUBundleObjectID = sceneWebGPUBundleObjectID;
    window.__gosx_scene3d_api.SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES = SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES;
  }

  // -----------------------------------------------------------------------
  // WebGPU Renderer
  // -----------------------------------------------------------------------

  // The pipeline prepare pass, the colour pass and every shadow pass each ask whether an object's
  // model matrix mirrors it. The answer is read once per rendered frame and kept on the draw record,
  // which the scene rebuilds each frame; a record drawn again in a later render() reads it afresh.
  var webGPUReflectSerial = 0;
  function sceneWebGPUObjectReflected(obj: any) {
    if (!obj.directVertices) return obj.directVertices;
    if (obj._gosxWGPUReflectSerial === webGPUReflectSerial && obj._gosxWGPUReflectMatrix === obj.modelMatrix) return obj._gosxWGPUReflectValue;
    var reflectedDirect = sceneAffineDeterminant(obj.modelMatrix, 0) < 0;
    obj._gosxWGPUReflectSerial = webGPUReflectSerial; obj._gosxWGPUReflectMatrix = obj.modelMatrix; obj._gosxWGPUReflectValue = reflectedDirect;
    return reflectedDirect;
  }

  function sceneWebGPUPipelineKind(reflected: any, base: any) {
    return reflected ? base + "-cw" : base;
  }

  function sceneWebGPUSelenaPipelineOptions(obj: any, reflectedDirect: any) {
    var selenaPipelineOptions = obj.doubleSided
      ? { cullMode: "none" }
      : (reflectedDirect ? { frontFace: "cw" } : null);
    return selenaPipelineOptions;
  }

  function sceneWebGPUSelenaPipelineSuffix(obj: any, reflectedDirect: any) {
    return obj.doubleSided ? ":ds" : (reflectedDirect ? ":cw" : "");
  }

  function sceneSelenaAttributeSource(name: any) {
    switch (name) {
    case "position": return "positions";
    case "normal": return "normals";
    case "uv": return "uvs";
    default: return "";
    }
  }
//
  function sceneSelenaAttributeComponents(type: any) {
    switch (String(type || "")) {
    case "vec2": return 2;
    case "vec3": return 3;
    case "vec4": return 4;
    // float scalars bind one component. Unknown declared types are invalid
    // descriptor metadata: report 0 so program creation fails closed instead
    // of silently widening a scalar stream to a vec3 fetch. Kept in sync with
    // webgl.ts's copy: in the monolith bundle both files share one scope, and
    // the later-concatenated function declaration silently shadows the other.
    case "float": return 1;
    default: return 0;
    }
  }

  function sceneSelenaWGPUFormat(type: any) {
    switch (sceneSelenaAttributeComponents(type)) {
    case 2: return "float32x2";
    case 4: return "float32x4";
    default: return "float32x3";
    }
  }

  function selenaPipelineFrontFace(options: any) {
    return options?.frontFace === "cw" ? "cw" : "ccw";
  }

  function sceneWebGPUPointModelMatrix(entry: any, _pointsTilt: any, _pointsModelMat: any) {
    var pointsModelMat = _pointsModelMat;
    if (entry.parentMatrix) {
      sceneMat4MultiplyInto(_pointsTilt, entry.parentMatrix, _pointsModelMat);
      pointsModelMat = _pointsTilt;
    }
    return pointsModelMat;
  }

  // Shared light matrices use WebGL's [-w,+w] clip-Z convention. WebGPU
  // clips depth to [0,w], so fold z'=(z+w)/2 into a fresh matrix used by
  // both the depth pass and receiver sampling. Keeping one converted value
  // prevents producer/consumer drift and never mutates shared input.
  function sceneWebGPUShadowDepthMatrix(matrix: any) {
    if (!matrix || matrix.length < 16) return null;
    var out = new Float32Array(16);
    for (var col = 0; col < 4; col++) {
      out[col * 4] = matrix[col * 4];
      out[col * 4 + 1] = matrix[col * 4 + 1];
      out[col * 4 + 2] = (matrix[col * 4 + 2] + matrix[col * 4 + 3]) * 0.5;
      out[col * 4 + 3] = matrix[col * 4 + 3];
    }
    return out;
  }

  // Night layer (Sky.Night): seeded stars on a cube-face grid, a moon disc with phase and its halo. px is the pixel angle in radians.
  var WGSL_SCENE_SKY_NIGHT = `fn gosxNightHash(x0: u32) -> u32 { var x = x0; x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; return x ^ (x >> 16u); }
fn gosxNightRand(x: u32) -> f32 { return f32(gosxNightHash(x) >> 8u) / 16777216.0; }
fn gosxNightSky(ray: vec3f, moon: vec4f, star: vec4f, ph: vec4f, px: f32) -> vec3f {
var c = vec3f(0.0); let ct = dot(ray, moon.xyz); var edge = 0.0;
if (ph.z > 0.0 && ct > 0.0) {
let sinR = sqrt(max(1.0 - moon.w * moon.w, 1e-8));
let right = normalize(cross(moon.xyz, vec3f(0.0, 1.0, 0.0)) + vec3f(1e-6, 0.0, 0.0));
let d = vec2f(dot(ray, right), dot(ray, cross(right, moon.xyz))) / sinR;
let r = length(d); let aa = max(px / sinR, 1e-4);
edge = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
let lit = smoothstep(-0.03, 0.06, dot(vec3f(d, sqrt(max(1.0 - r * r, 0.0))), vec3f(ph.x, 0.0, -ph.y)));
c += edge * ph.z * 1.5 * vec3f(1.0, 0.97, 0.9) * (0.82 + 0.18 * sin(d.x * 5.3 + d.y * 2.1) * sin(d.y * 4.7 - d.x * 1.3)) * (0.006 + 0.994 * lit);
}
let ang = sqrt(max(2.0 * (1.0 - ct), 0.0));
c += ph.w * vec3f(0.5, 0.65, 1.0) * (0.5 * exp(-ang * 18.0) + 0.05 * exp(-ang * 4.0));
if (star.x > 0.0) {
let a = abs(ray);
var uv = ray.xy / a.z; var fid = select(5.0, 4.0, ray.z > 0.0);
if (a.x >= a.y && a.x >= a.z) { uv = ray.yz / a.x; fid = select(1.0, 0.0, ray.x > 0.0); }
else if (a.y >= a.z) { uv = ray.xz / a.y; fid = select(3.0, 2.0, ray.y > 0.0); }
let g = (uv * 0.5 + 0.5) * 64.0; let cell = clamp(floor(g), vec2f(0.0), vec2f(63.0)); let f = g - cell; let cc = (cell + 0.5) / 32.0 - 1.0;
let k = 1.0 + dot(cc, cc);
let key = u32(cell.x) + 64u * u32(cell.y) + 4096u * u32(fid) + 24576u * u32(star.z);
if (gosxNightRand(key) < star.y / (k * sqrt(k))) {
let pos = 0.2 + 0.6 * vec2f(gosxNightRand(key ^ 0x68bc21ebu), gosxNightRand(key ^ 0x02e5be93u));
var mag = gosxNightRand(key ^ 0x9e3779b9u); mag *= mag; mag *= mag;
let dist = length(f - pos) / (32.0 * k); let rad = px * (1.1 + 0.8 * mag);
c += star.x * (1.0 - edge) * smoothstep(0.0, 0.1, ray.y) * exp(-1.5 * dist * dist / (rad * rad)) * (0.12 + 0.88 * mag) * mix(vec3f(1.0, 0.82, 0.66), vec3f(0.7, 0.82, 1.0), gosxNightRand(key ^ 0x85ebca6bu));
}
}
return c + star.w * vec3f(0.004, 0.007, 0.014) * (1.2 - 0.6 * clamp(ray.y, 0.0, 1.0));
}`;
  var WGSL_SCENE_SKY = `${WGSL_ENCODE_SRGB}
struct Sky { right: vec4f, up: vec4f, forward: vec4f, top: vec4f, horizon: vec4f, bottom: vec4f, output: vec4f, betaR: vec4f, betaM: vec4f, sun: vec4f, extra: vec4f, moon: vec4f, stars: vec4f, phase: vec4f };
@group(0) @binding(0) var<uniform> sky: Sky; @group(0) @binding(1) var skySampler: sampler; @group(0) @binding(2) var skyImage: texture_2d<f32>; @group(0) @binding(3) var skyCube: texture_cube<f32>;
struct SkyVertex { @builtin(position) position: vec4f, @location(0) ndc: vec2f };
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> SkyVertex {
var p = array<vec2f, 3>(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
var out: SkyVertex; out.position = vec4f(p[i], 1, 1); out.ndc = p[i]; return out;
}
fn gosxSkyColor(in: SkyVertex) -> vec4f {
let ray = normalize(sky.forward.xyz + sky.right.xyz * in.ndc.x * sky.right.w + sky.up.xyz * in.ndc.y * sky.up.w); let px = length(dpdx(ray));
var color = mix(sky.horizon.xyz, select(sky.bottom.xyz, sky.top.xyz, ray.y >= 0), abs(ray.y));
let c = cos(sky.forward.w); let s = sin(sky.forward.w);
let d = vec3f(ray.x*c + ray.z*s, ray.y, -ray.x*s + ray.z*c);
if (sky.bottom.w == 1) {
let uv = vec2f(atan2(d.z,d.x)/6.28318530718+0.5, 0.5-asin(clamp(d.y,-1.0,1.0))/3.14159265359);
color = textureSampleLevel(skyImage, skySampler, uv, sky.horizon.w).rgb;
} else if (sky.bottom.w == 2) { color = textureSampleLevel(skyCube, skySampler, d, sky.horizon.w).rgb;
} else if (sky.bottom.w == 3) { color = sky.horizon.xyz; } else if (sky.bottom.w == 4) { color = gosxPhysicalSky(ray, sky.betaR, sky.betaM, sky.sun, sky.extra.x, sky.extra.yzw); if (sky.stars.x > 0 || sky.stars.w > 0 || sky.phase.z > 0) { color = color * (1.0 - 0.85 * sky.stars.w) + gosxNightSky(ray, sky.moon, sky.stars, sky.phase, px) / max(sky.top.w, 0.001); } }
color = max(color * sky.top.w, vec3f(0));
if (sky.output.x == 0) { color = gosxEncodeSRGB(color); }
return vec4f(color, 1);
}
@fragment fn fragmentMain(in: SkyVertex) -> @location(0) vec4f { return gosxSkyColor(in); }
struct GosxSkyOutput { @location(0) color: vec4f, @location(1) specular: vec4f };
@fragment fn fragmentMainSpecular(in: SkyVertex) -> GosxSkyOutput { return GosxSkyOutput(gosxSkyColor(in), vec4f(0)); }`;

  //
  function wgpuCreateSkyRenderer(device: any, textureCache: any, imagePlaceholder: any, cubePlaceholder: any) {
    var data = new Float32Array(56);
    var uniform = device.createBuffer({ label: "gosx-sky", size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    var sampler = device.createSampler({ addressModeU: "repeat", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
    var layout = wgpuBGL(device, "", [[_uB], [_s], [_fT], [{ texture: { sampleType: "float", viewDimension: "cube" } }]]);





    var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    var module = device.createShaderModule({ label: "gosx-sky", code: WGSL_SCENE_SKY + "\n" + sceneSkyPhysicalSource("wgsl") + "\n" + WGSL_SCENE_SKY_NIGHT });
    var pipelines = new Map();
    //
    var cached: any = { group: null, image: null, cube: null };
    return {
      //
      draw: function(pass: any, opts: any) {
        var env = opts.environment, sky = env.sky;
        sceneSkyUniformData(data, env, opts.view, opts.camera, opts.aspect, opts.linear, true);
        var image = imagePlaceholder, cube = cubePlaceholder, state = sky.mode === "physical" ? "physical" : "gradient";
        if (sky.mode === "environment") {
          var desc = env.ibl && env.ibl.radiance;
          var record = desc && desc.view === "cube" && desc.uri
            ? wgpuLoadTexture(device, desc.uri, textureCache, desc, "environment-radiance", "linear") : null;
          if (record && record.loaded && !record.failed) { cube = record.view; data[23] = 2; state = "environment-cube"; }
          else {
            record = env.envMap ? wgpuLoadTexture(device, env.envMap, textureCache, null, "environment-radiance", "srgb") : record;
            if (record && record.loaded && !record.failed) { image = record.view; data[23] = 1; state = "environment-map"; }
            else state = record && !record.failed ? "environment-pending" : "environment-unavailable";
          }
          data[19] = Math.max(0, sceneNumber(record && record.levels, 1) - 1) * Math.max(0, Math.min(1, sceneNumber(sky.blur, 0)));
        }
        device.queue.writeBuffer(uniform, 0, data);
        var key = opts.format + ":" + opts.samples + ":" + !!opts.specular;
        var pipeline = pipelines.get(key);
        if (!pipeline) {
          pipeline = wgpuCreateValidatedPipeline(device, "render", { label: "gosx-sky", layout: pipelineLayout,
            vertex: { module: module, entryPoint: "vertexMain" },
            fragment: sceneWebGPUColorFragment(module, sceneWebGPUColorTarget(opts.format, !!opts.specular), undefined),
            primitive: { topology: "triangle-list" }, multisample: { count: opts.samples },
            depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "equal" } });
          pipelines.set(key, pipeline);
        }
        if (!cached.group || image !== cached.image || cube !== cached.cube) {
          cached.group = device.createBindGroup({ layout: layout, entries: [
            { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: sampler },
            { binding: 2, resource: image }, { binding: 3, resource: cube },
          ] });
          cached.image = image; cached.cube = cube;
        }
        pass.setPipeline(wgpuRequirePipeline(pipeline)); pass.setBindGroup(0, cached.group); pass.draw(3);
        return state;
      },
      dispose: function() { uniform.destroy(); pipelines.clear(); cached.group = null; },
    };
  }

  function wgpuArrayContentsMatch(a: ArrayLike<unknown> | null | undefined, b: ArrayLike<unknown> | null | undefined): boolean {
    if (!a || !b) return !a && !b;
    if (a.length !== b.length) return false;
    if (!a.length) return true;
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && a.byteLength === b.byteLength && !(a.byteLength % 4 || a.byteOffset % 4 || b.byteOffset % 4)) {
      a = new Uint32Array(a.buffer, a.byteOffset, a.byteLength / 4);
      b = new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    }
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function wgpuIsPackedInstanceColors(data: any, count: number): boolean { return data instanceof Float32Array && data.length >= count * 4; }
  function wgpuShadowFrameBindGroup(device: any, groups: any[], layout: any, buffer: any) {
    var cached = groups[0];
    if (!cached || cached.buffer !== buffer) {
      cached = groups[0] = { buffer: buffer, group: device.createBindGroup({
        layout: layout, entries: [{ binding: 0, resource: { buffer: buffer, offset: 0, size: 64 } }],
      }) };
    }
    return cached.group;
  }

  function wgpuBindWorldMeshBuffers(pass: any, buffers: any): boolean {
    if (!buffers) return false;
    var attributes = [buffers.positions, buffers.normals, buffers.uvs, buffers.tangents];
    for (var slot = 0; slot < 4; slot++) {
      var record = attributes[slot];
      if (!record || !record.buffer) return false;
      pass.setVertexBuffer(slot, record.buffer, 0);
    }
    return true;
  }

  function wgpuUpdateFrameProof(stats: any, proof: any) {
    for (const k of ["frameSeq", "frameAt", "waterSystems", "waterComputeDispatches", "waterDrawCalls", "waterSimulationTickSeq", "waterSolverSubstepSeq", "waterDroppedTicks", "waterNormalDispatchSeq", "waterSampledStateSyncSeq", "waterAtRestSystems", "waterQualityRevision", "waterSurfaceResolution"]) proof[k] = stats[k] || 0;
    for (const k of ["CausticsResolution", "ObjectShadowResolution", "ObjectTextureWidth", "ObjectTextureHeight", "ObjectTexturePixelBudget"]) proof["water" + k] = stats["waterActive" + k] || 0;
    proof.waterQualityAllocationPending = stats.waterQualityAllocationPending || 0;
    proof.waterQualityAllocationFailures = stats.waterQualityAllocationFailures || 0;
    proof.waterQualityAllocationRetryFrame = stats.waterQualityAllocationRetryFrame || 0;
    proof.waterQualityTier = stats.waterQualityTier || "full";
    proof.waterDPRCap = stats.waterQualityDPRCap || 1;
    proof.waterExpensivePassCadence = stats.waterExpensivePassCadence || 1;
    proof.shadowCasterCount = stats.shadowCasterCount || 0;
    proof.shadowCasterDraws = stats.shadowCasterDraws || 0;
    proof.clusteredLightCount = stats.clusteredLightCount || 0;
    proof.shadersCreated = stats.shadersCreated || 0;
    proof.pipelinesCreated = stats.pipelinesCreated || 0;
    proof.frameShadersCreated = stats.frameShadersCreated || 0;
    proof.framePipelinesCreated = stats.framePipelinesCreated || 0;
    proof.executedPasses = Array.isArray(stats.executedPasses) ? stats.executedPasses.slice() : [];
    proof.volumetricGridDims = Array.isArray(stats.volumetricGridDims) ? stats.volumetricGridDims.slice() : [0, 0, 0];
  }

  function wgpuResetFrameStats(stats: any, proof: any) {
    for (var key in stats) stats[key] = undefined;
    // Pending pipelines retain the last submitted frame's progress.
    stats.frameSeq = proof.frameSeq || 0;
    stats.frameAt = proof.frameAt;
  }

  function webGPUPerformanceTelemetry() {
    var config = typeof window !== "undefined" && window.__gosx_telemetry_config;
    return typeof window !== "undefined" && (window.__gosx_scene3d_webgpu_telemetry === true ||
      (config && (config.scene3dDiagnostics === true || config.scene3dPerfTelemetry === true)));
  }

  function webGPUVerboseTelemetry() {
    return webGPUPerformanceTelemetry() || (typeof window !== "undefined" && window.__gosx_scene3d_cull_telemetry === true);
  }

  // An instanced PBR batch draws with the plain program, the detail variant
  // (detail === true) or a Selena surface variant (an object). These helpers
  // keep that choice out of the renderer closure.
  function wgpuInstancedSurface(variant: any) { return variant && variant !== true ? variant : null; }
  function wgpuPBRTarget(target: any, doubleSided: boolean) {
    return {
      format: typeof target === "string" ? target : target.format,
      specular: typeof target !== "string" && !!target.specular,
      doubleSided: Boolean(doubleSided),
      pbrShader: true,
    };
  }
  function wgpuInstancedPipelineParts(detail: any, plainLayout: any, detailResources: any, pbrFragment: any, base = "pbr-instanced") {
    const surface = wgpuInstancedSurface(detail);
    if (surface) return { name: surface.key + ":" + base, layout: surface.pipelineLayout, fragment: surface.fragment, vertex: base === "pbr-instanced-cull" ? surface.instancedCullVertex : surface.instancedVertex };
    if (detail) return { name: base + "-detail", layout: detailResources.pipelineLayout, fragment: pbrFragment(true) };
    return { name: base, layout: plainLayout, fragment: pbrFragment(false) };
  }
  function wgpuBindInstancedSurfaceGroup(pass: any, device: any, resources: any, material: any, surface: any, frame: any) {
    if (surface && surface.groupLayout) pass.setBindGroup(2, sceneWebGPUSelenaSurfaceGroup(device, resources, material, surface, frame));
  }
  function wgpuInstancedCullReady(cullSys: any, _surface: any) { return Boolean(cullSys && cullSys.isReady()); }

  // wgpuStaticShadowBounds is the bounding box of the bundle's static casters for
  // a directional light, computed once per frame, or null when there are none.
  function wgpuStaticShadowBounds(frame: any, light: any) {
    if (!light || typeof light.kind !== "string" || light.kind.toLowerCase() !== "directional") return null;
    if (frame.staticBounds === undefined) frame.staticBounds = sceneShadowComputeBounds(frame.bundle, true);
    return frame.staticBounds;
  }
  // renderLightShadowCascades fills one shadow slot (webgpu-shadows module)
  // and renders every cascade layer. Casters cull once per light against its
  // full-scene fit, a superset of every cascade; each cascade writes its own
  // shadow-matrix arena slot, so no pass overwrites another's matrix.
  function renderLightShadowCascades(s: any, encoder: any, light: any, lightIndex: number, slot: number, rawLightMatrix: any, bounds: any, frame: any) { var uniformState = s.uniformState, drawState = s.drawState;
    var cascades = sceneWebGPUShadowCascadeCount(light, frame.camera);
    var size = Math.max(256, Math.min(4096, sceneNumber(light.shadowSize, 1024)));
    // A directional light with static casters gets one more layer for them.
    var staticBounds = wgpuStaticShadowBounds(frame, light);
    // The authored memory cap covers every layer of the light, the static layer too.
    size = resolveShadowSize(size, frame.maxPixels, cascades + (staticBounds ? 1 : 0));
    var shadowSlot = drawState.shadowSlots[slot] = wgpuFitShadowSlot(wgpuEnsureShadowSlot(s.device, drawState.shadowSlots[slot], size, cascades, destroyRendererGPUResource, Boolean(staticBounds)), light, rawLightMatrix,
      { view: uniformState.scratchViewMatrix, camera: frame.camera, aspect: frame.aspect, bounds: bounds });
    var staticDrawn = 0;
    if (shadowSlot.hasStatic && wgpuFitStaticShadow(shadowSlot, light, rawLightMatrix, staticBounds)) {
      // Drawn again only when the light direction, the size or a static caster changes.
      var staticKey = sceneShadowStaticKey(frame.bundle, light, size);
      if (shadowSlot.staticKey !== staticKey) {
        // Pipeline validation can submit an interrupted pass with only its clear.
        shadowSlot.staticKey = null;
        var draws = renderShadowPass(drawState, s.device, encoder, shadowSlot.staticMatrix, frame.bundle, { view: shadowSlot.staticView, lightSlot: slot, arenaSlot: 8, arenaSlots: 10, staticLayer: true }, frame.buffers);
        shadowSlot.staticReady = draws > 0;
        if (shadowSlot.staticReady) {
          staticDrawn = 1;
          (frame.staticKeys ??= new Map()).set(shadowSlot, staticKey);
        }
      }
    }
    var lightMatrix = sceneWebGPUShadowDepthMatrix(rawLightMatrix);
    frame.matrices[slot] = lightMatrix;
    frame.indices[slot] = lightIndex;
    frame.gpuDriven.lightView(encoder, lightMatrix, slot, frame.crowdEncoder !== encoder ? frame.crowdEncoder : null);
    frame.crowd.lightView(frame.crowdEncoder, lightMatrix, slot);
    var casterDraws = 0;
    for (var c = 0; c < cascades; c++) {
      casterDraws += renderShadowPass(drawState, s.device, encoder, shadowSlot.cascades[c].lightMatrix, frame.bundle, { view: shadowSlot.layerViews[c], lightSlot: slot, arenaSlot: c * 2 + slot, arenaSlots: 10, skipStatic: shadowSlot.staticReady, bundleOwner: s }, frame.buffers);
    }
    // Static layer passes drawn since mount (it is drawn only when its key changes), and the lights that hold one now.
    s.telemetryState.staticShadowPassesTotal = (s.telemetryState.staticShadowPassesTotal || 0) + staticDrawn;
    s.telemetryState.staticShadowLayers = (slot === 0 ? 0 : s.telemetryState.staticShadowLayers || 0) + (shadowSlot.staticReady ? 1 : 0);
    // Caster draws of this frame's shadow passes, over every cascade and light. The passes are encoded before
    // the frame's stats are reset, so the count waits on the telemetry state until the frame is published.
    s.telemetryState.shadowCasterDraws = (slot === 0 ? 0 : s.telemetryState.shadowCasterDraws || 0) + casterDraws;
  }
  // Post-processing, then the frame-end marker: it loads the view post-processing presented (on replay of a frame recorded until its
  // pipelines were ready, the canvas view is patched in as post-processing does); it is frame work, so the caller ends the frame timer after it.
  function wgpuSafeDispose(fn: () => void) { try { fn(); } catch (_err) {} }
  function wgpuHasEnvAny(env: any, keys: string[]): boolean {
    return Boolean(env && keys.some((k) => wgpuLazyFlag(env[k])));
  }
  function wgpuEnvUsesHDR(env: any): boolean {
    return wgpuHasEnvAny(env, ["taau", "gi", "pathTracer", "hairSSS", "elioVFX", "wboit", "visBuffer"]) || Boolean(env?.areaLights?.length);
  }
  function wgpuLazyOutputEffects(effects: any[], env: any): any[] {
    // An AgX atmosphere pass already tone-maps and encodes; treat it as the
    // output transform so lazy HDR frames are not tone-mapped twice.
    if (!wgpuEnvUsesHDR(env) || effects.some(e => (e.kind === SCENE_POST_TONE_MAPPING || (e.kind === "atmosphere" && e.agx)) && e.enabled !== false)) return effects;
    return effects.concat(sceneTransmissionEffects([], env));
  }
  function wgpuComputeFrameScaling(s: any, bundle: any, postEffects: any[], width: number, height: number) {
    var env = bundle && bundle.environment;
    var hasPostFX = postEffects.length > 0 || wgpuEnvUsesHDR(env);
    var usePost = hasPostFX && !s.postFXForceDisabled && !s.pipelineGuard.disabled.has("post");
    var taauCfg = env?.taau?.enabled ? env.taau : postEffects.find((e: any) => e && e.kind === "taau" && e.enabled !== false);
    var rs = taauCfg && typeof taauCfg.renderScale === "number" && Number.isFinite(taauCfg.renderScale) && taauCfg.renderScale > 0 ? Math.max(0.5, Math.min(1, taauCfg.renderScale)) : 1;
    var postFXMaxPixels = typeof bundle.postFXMaxPixels === "number" ? bundle.postFXMaxPixels : 0;
    var postfxFactor = usePost ? resolvePostFXFactor(postFXMaxPixels, width * height) * rs : 1;
    var scaledW = Math.max(1, Math.floor(width * postfxFactor)), scaledH = Math.max(1, Math.floor(height * postfxFactor));
    var notOrtho = bundle.camera?.kind !== "orthographic" && bundle.camera?.mode !== "ortho2d";
    var taaUpscale = postEffects.some((e: any) => e && e.kind === "taa" && e.upscale === true) && postEffects.every(wgpuPostSupportsTemporalUpscale);
    var temporalUpscale = usePost && (scaledW < width || scaledH < height) && notOrtho && (Boolean(taauCfg) || taaUpscale);
    return { usePostProcessing: usePost, scaledW, scaledH, temporalUpscale };
  }
  function wgpuSyncLeanFrameState(s: any, frameBindGroup: any) {
    var lean = s.pipeState._lp;
    s.uniformState._ffg = frameBindGroup;
    s.uniformState._lfg = lean ? wgpuReducedFrameGroup(s.uniformState, s.gpuRes, s.device, s.gpuRes._lfb, "_lfc") : null;
  }
  function wgpuDrawTerrain(s: any, pass: any, context: any) {
    var terrain = window.__gosx_scene3d_terrain_api;
    if (!terrain) return;
    var o = { ...context, time: s.selenaState.frame.time, frameBuffer: s.gpuRes.frameUniformBuffer, textureCache: s.gpuRes.textureCache, load: wgpuLoadTexture };
    if (context.environment?.terrain) {
      o.frameLayout = s.gpuRes.terrainFrameLayout;
      o.frameGroup = wgpuReducedFrameGroup(s.uniformState, s.gpuRes, s.device, o.frameLayout, "_tfc");
      o.fragment = s.pipeState.terrainFragment ||= wgpuPBRWithoutScreenTransmission(WGSL_PBR_FRAGMENT);
    }
    terrain.webgpu(s.terrainResources, pass, o);
  }
  function wgpuResolveFrameDepth(s: any, encoder: any, f: any) {
    f.resolvedDepthView = f.depthView;
    if (f.samples > 1 && s.postProcessor?.resolveSceneDepth) {
      var env = f.bundle?.environment;
      var force = wgpuHasEnvAny(env, ["gi", "hairSSS", "elioVFX", "wboit", "visBuffer", "taau"]) || Boolean(env?.areaLights?.length);
      f.resolvedDepthView = s.postProcessor.resolveSceneDepth(encoder, f.depthView, f.postEffects, f.samples, force) || f.depthView;
    }
  }
  function wgpuRenderNormalRoughnessPass(s: any, encoder: any, f: any) {
    var env = f.bundle?.environment, ps = s.pipeState;
    var wantSSS = wgpuLazyFlag(env?.hairSSS) && env.hairSSS.subsurface !== false;
    var wantAlb = wgpuLazyFlag(env?.gi) || Boolean(env?.areaLights?.length);
    var needNR = f.postEffects.some((e: any) => e && (e.kind === "gtao" || e.kind === "ssr")) ||
      wgpuHasEnvAny(env, ["gi", "hairSSS"]) || Boolean(env?.areaLights?.length);
    if (!needNR || (!f.drawList?.opaque.length && !f.instancedDrawList?.opaque?.length)) { f.normalRoughnessView = null; f.diffuseAlbedoView = null; return; }
    if (!ps.nrT || ps.nrW !== f.scaledW || ps.nrH !== f.scaledH) {
      ps.nrT?.destroy(); ps.nrD?.destroy(); ps.sssT?.destroy(); ps.sssT = ps.sssV = null; ps.albT?.destroy(); ps.albT = ps.albV = null;
      const mkNR = (format: string, usage: number) => s.device.createTexture({ size: [f.scaledW, f.scaledH, 1], format, usage });
      ps.nrT = mkNR("rgba16float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING); ps.nrV = ps.nrT.createView();
      ps.nrD = mkNR("depth24plus", GPUTextureUsage.RENDER_ATTACHMENT); ps.nrDV = ps.nrD.createView(); ps.nrW = f.scaledW; ps.nrH = f.scaledH; ps._nrDrawn = false;
    }
    if (wantSSS && !ps.sssT) {
      ps.sssT = s.device.createTexture({ label: "gosx-sss-mask", size: [f.scaledW, f.scaledH, 1], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      ps.sssV = ps.sssT.createView(); ps._sssDrawn = false;
    }
    if (!wantAlb && ps.albT) { ps.albT.destroy?.(); ps.albT = ps.albV = null; }
    if (wantAlb && !ps.albT) {
      ps.albT = s.device.createTexture({ label: "gosx-diffuse-albedo", size: [f.scaledW, f.scaledH, 1], format: "rgba16float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      ps.albV = ps.albT.createView(); ps._albDrawn = false;
    }
    // GOSX-01 cadence gate (NR/AO/SSR prepass): skipped frames reuse the retained NR/SSS/albedo textures; a never-drawn texture always draws.
    var nrNeverDrawn = !ps._nrDrawn || (wantSSS && !ps._sssDrawn) || (wantAlb && !ps._albDrawn);
    if (!wgpuExpensivePassDue(s.timingState ? s.timingState.gpuTimingFrameSeq : 0, wgpuActiveExpensivePassCadence(s.drawState, f.bundle), nrNeverDrawn)) { f.normalRoughnessView = ps.nrV; f.sssMaskView = wantSSS ? ps.sssV : null; f.diffuseAlbedoView = wantAlb ? ps.albV : null; return; }
    var colorAttachments = [{ view: ps.nrV, loadOp: "clear", storeOp: "store", clearValue: { r: 0.5, g: 0.5, b: 1, a: 0.5 } }];
    if (wantSSS) colorAttachments.push({ view: ps.sssV, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } });
    if (wantAlb) colorAttachments.push({ view: ps.albV, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } });
    var pass = encoder.beginRenderPass({ label: "gosx-normal-roughness", colorAttachments,
      depthStencilAttachment: { view: ps.nrDV, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "discard" } });
    ps._nrP = true; ps._sssP = wantSSS; ps._albP = wantAlb;
    try {
      wgpuDrawOpaqueRun(s, pass, "gosx-normal-opaque", f.drawList.opaque.length + (f.instancedDrawList?.opaque?.length || 0),
        wantSSS || wantAlb ? "" : "rgba16float", (target: any) => {
          if (f.drawList.opaque.length) drawPBRObjects(s.drawState, s.device, target, f.drawList.opaque, f.bundle, f.materials, f.frameGroup, "opaque", true, f.pbrBuffers, null);
          if (f.instancedDrawList?.opaque?.length) { target.setBindGroup(0, f.frameGroup); drawInstancedMeshes(s.drawState, s.device, target, f.instancedDrawList.opaque, f.materials, "opaque", true); }
        });
    } finally {
      ps._nrP = ps._sssP = ps._albP = false; pass.end();
    }
    ps._nrDrawn = true; if (wantSSS) ps._sssDrawn = true; if (wantAlb) ps._albDrawn = true;
    f.normalRoughnessView = ps.nrV;
    f.sssMaskView = wantSSS ? ps.sssV : null;
    f.diffuseAlbedoView = wantAlb ? ps.albV : null;
  }
  function wgpuShadowAtlasInstancedHash(bundle: any, mix: any, sc: number, dc: number, sh: number, dh: number) {
    var j = 0;
    for (var m of bundle?.instancedMeshes || []) { j++; if (!m?.castShadow) continue;
      var rev = m._instanceStreamRevision;
      if (typeof rev === "number" && Number.isFinite(rev)) { sc++; sh = mix(sh, (j + 12) * 2654435761 ^ Math.imul(rev | 0, 40503)); continue; }
      if ((m._cachedTransforms || m.transforms) && typeof (m._cachedTransforms || m.transforms).length === "number") {
        // No reliable revision: hash the instance transforms themselves so a
        // moved instance changes the static signature (WebGL hash parity).
        sc++; sh = mix(sh, (j + 12) * 2654435761 ^ (sceneNumber(m.instanceCount, sceneNumber(m.count, 0)) | 0));
        var tr = m._cachedTransforms || m.transforms;
        for (var ti = 0; ti < tr.length; ti++) sh = mix(sh, Math.imul((sceneNumber(tr[ti], 0) * 10000) | 0, 2654435761) ^ ti);
      } else { dc++; dh = mix(dh, j + 12); }
    }
    return { sc, dc, sh, dh };
  }
  function wgpuShadowAtlasCastersHash(bundle: any) {
    var mix = (h: number, v: number) => ((h ^ v) * 16777619) >>> 0, sc = 0, dc = 0, sh = 0, dh = 0;
    for (var o of bundle?.meshObjects || []) if (o?.castShadow) {
      var h = (o.id ? String(o.id).length : 1) + (o.vertexOffset | 0) * 31 + (o.vertexCount | 0) * 7;
      if (o.isDynamic || o.skin || o.computedMorph || o.dynamic || o._crowdBatch) { dc++; dh = mix(dh, h); } else { sc++; sh = mix(sh, h); }
    }
    var inst = wgpuShadowAtlasInstancedHash(bundle, mix, sc, dc, sh, dh);
    sc = inst.sc; dc = inst.dc; sh = inst.sh; dh = inst.dh;
    return { staticHash: sc + ":" + sh, dynamicHash: dc + ":" + dh, hasDynamicCasters: dc > 0 };
  }
  function wgpuCompositeFrameTransparency(post: any, encoder: any, colorView: any, f: any) {
    if (!f.wboitAccumulated) return colorView;
    var effect = f.postEffects.find((e: any) => e.kind === "wboit" && e.enabled !== false);
    var output = post.nextColorTarget?.(colorView, f.scaledW, f.scaledH) ?? post.wboitPass.ensureCompositeView(f.scaledW, f.scaledH, f.targetFormat);
    return post.wboitPass.resolve(encoder, colorView, output, effect, f.scaledW, f.scaledH, f.targetFormat) ? output : colorView;
  }
  function encodeWebGPUPostAndFrameEnd(s: any, encoder: any, usePostProcessing: any, f: any) {
    var screenView: any = null, b = f.bundle, pp = s.postProcessor, ta = s.temporalAA;
    if (usePostProcessing && pp) {
      wgpuResolveFrameDepth(s, encoder, f);
      wgpuRenderNormalRoughnessPass(s, encoder, f);
      wgpuLazyPostFrame(s, encoder, f);
      var rdv = f.resolvedDepthView, dr = f.samples === 1 || rdv !== f.depthView;
      var hdrColor = wgpuCompositeFrameTransparency(pp, encoder, f.postTarget.colorView, f);
      screenView = wgpuDeferredCanvasView(s.pipelineGuard, s.gpuCtx);
      var effects = f.postEffects.filter((e: any) => e.kind !== "wboit");
      var chain = ta.resolve(encoder, effects, { colorView: hdrColor, colorFormat: f.targetFormat, depthView: f.depthView, resolvedDepthView: dr ? rdv : null, samples: f.samples, objects: b.meshObjects, instancedDrawList: f.instancedDrawList, particles: f.particles, frameGroup: f.frameGroup, bundle: b, viewProjection: f.viewProj, view: f.viewMatrix, deformableHost: s.deformableHost });
      if (chain !== effects || ta.stats?.()?.taaActive) wgpuRecordPass(s.telemetryState, "taa");
      var rec = ta.reconstructedView();
      // Upscaled TAA history stays in its own texture. Native TAA already
      // copied history into HDR, which exposure can multiply in place.
      var expT = { colorView: rec || hdrColor, outputColorView: rec && b.environment?.autoExposure ? pp.nextColorTarget(rec, f.width, f.height) : null };
      if (s.autoExposure.apply(encoder, b.environment, expT, f.cam, f.now)) {
        wgpuRecordPass(s.telemetryState, "auto-exposure");
        if (expT.outputColorView) rec = expT.outputColorView;
      }
      var inlineTiming = Boolean(s.timingState?.gpuTiming && !s.timingState.gpuFrameTimerUnusable), sr = s.skyResources?.renderer;
      var postStats = pp.apply(encoder, chain, f.scaledW, f.scaledH, f.width, f.height, screenView, b.camera, { lights: b.lights, environment: b.environment, camera: f.cam, proj: s.uniformState.scratchProjMatrix, viewMatrix: f.viewMatrix, viewProj: f.viewProj, depthView: rdv, depthResolved: dr, samples: f.samples, meta: f.meta, normalRoughnessView: f.normalRoughnessView, sceneColorView: hdrColor, shadowView: f.shadowView, shadowSampler: f.shadowSampler, shadowMatrix: f.shadowMatrix, skyTransmittanceLUT: sr?.transmittanceView?.(), skyViewLUT: sr?.skyViewLUT?.(), reconstructedColor: rec, reconstructedTexture: rec && ta.reconstructedTexture?.(), canvasTexture: s.pipelineGuard?.canvasTexture, motion: { velocityView: ta.velocityView() }, inlineTiming, computeBudgetScale: typeof b.computeBudgetScale === "number" ? b.computeBudgetScale : 1 });
      if (postStats && Array.isArray(postStats.postExecutedPasses)) {
        if (Array.isArray(s.telemetryState?.executedPasses)) Array.prototype.push.apply(s.telemetryState.executedPasses, postStats.postExecutedPasses);
        delete postStats.postExecutedPasses;
      }
      Object.assign(s.telemetryState.frameStats, postStats, ta.stats(), s.autoExposure.stats());
    }
    endGPUPassTimingFrame(s.timingState, encoder, screenView);
  }
  function wgpuSceneShadowBounds(drawState: any, device: any, bundle: any) {
    const procedural = drawState.proceduralGeometry?.shadowBounds;
    const mesh = webGPUShadowComputeBounds(drawState, device, bundle, procedural ? null : undefined);
    if (!mesh || !procedural) return mesh || procedural;
    return {
      minX: Math.min(mesh.minX, procedural.minX), minY: Math.min(mesh.minY, procedural.minY), minZ: Math.min(mesh.minZ, procedural.minZ),
      maxX: Math.max(mesh.maxX, procedural.maxX), maxY: Math.max(mesh.maxY, procedural.maxY), maxZ: Math.max(mesh.maxZ, procedural.maxZ),
    };
  }
  function wgpuRenderShadowAtlasTiles(s: any, drawState: any, encoder: any, bundle: any, cam: any, sceneBounds: any, opts: any) {
    const us = s.uniformState; s.shadowAtlasActive = false; s.shadowSlotLimit = 2; s.shadowAtlasBinding = null; s.shadowAtlasOwnedLights = new Set();
    if (us) us.shadowAtlasView = us.shadowAtlasUniformBuffer = null;
    var lightArray = Array.isArray(bundle.lights) ? bundle.lights : [];
    if (!bundle?.shadowAtlas || !wgpuShadowNeedsAtlas(lightArray)) return sceneBounds;
    if (!sceneBounds) sceneBounds = wgpuSceneShadowBounds(drawState, s.device, bundle);
    var shadowAtlasSize = wgpuNormalizeShadowAtlasSize(sceneNumber(bundle.shadowAtlasSize, 4096));
    if (!s.shadowAtlas) s.shadowAtlas = wgpuCreateShadowAtlasRenderer(s.device, shadowAtlasSize);
    var atlasPlan = wgpuPlanShadowAtlas(lightArray, cam, opts.viewMatrix, sceneBounds, opts.aspect, shadowAtlasSize, (typeof bundle.shadowAtlasMaxPixels === "number" && bundle.shadowAtlasMaxPixels > 0) ? bundle.shadowAtlasMaxPixels : (typeof bundle.shadowMaxPixels === "number" ? bundle.shadowMaxPixels : 0));
    const casters = wgpuShadowAtlasCastersHash(bundle);
    casters.hasDynamicCasters ||= typeof drawState.proceduralGeometry?.drawShadow === "function";
    s.shadowAtlas.renderTiles(encoder, atlasPlan, (tile: any, atlasView: any, idx: number) => renderShadowPass(drawState, s.device, encoder, tile.matrix, bundle, { view: atlasView, viewport: { x: tile.x, y: tile.y, width: tile.size, height: tile.size, loadOp: "load" }, arenaSlot: 10 + idx, arenaSlots: 10 + atlasPlan.tiles.length }, opts.pbrSceneBuffers), casters);
    if (atlasPlan?.tiles?.length) {
      s.shadowAtlasOwnedLights = new Set((atlasPlan?.lights || []).map((l: any) => l.lightIndex));
      s.shadowAtlasActive = true; s.shadowSlotLimit = 1; s.shadowAtlasBinding = s.shadowAtlas;
      wgpuRecordPass(s.telemetryState, "shadow-atlas");
      if (s.telemetryState) s.telemetryState.shadowCasterCount = (s.telemetryState.shadowCasterCount || 0) + atlasPlan.tiles.length;
      if (us) { us.shadowAtlasView = s.shadowAtlas.atlasView?.() || null; us.shadowAtlasUniformBuffer = s.shadowAtlas.uniformBuffer?.() || null; }
    }
    return sceneBounds;
  }
  function wgpuInitMaterialFrameExtra(uniformState: any) {
    uniformState.materialFrame.uniformState = uniformState;
    wgpuPackPBRMaterialExtra(uniformState, null);
  }
  function encodeWebGPUWBOITAlphaDraws(s: any, o: any) {
    if (!o.wboitEnabled || !s.postProcessor || !s.postProcessor.wboitPass) return null;
    if (o.drawList.alpha.length === 0 && o.instancedDrawList.alpha.length === 0) return null;
    o.mainPass.end();
    var depthView = o.mainDepthTargetView;
    if (o.sampleCount > 1 && typeof s.postProcessor.resolveSceneDepth === "function") {
      s.postProcessor.resolveSceneDepth(o.encoder, o.mainDepthTargetView, o.postEffects, o.sampleCount);
      var sceneTarget = s.postProcessor.getSceneTarget(o.scaledW, o.scaledH);
      if (sceneTarget && sceneTarget.depthView) depthView = sceneTarget.depthView;
    }
    var accumPass = s.postProcessor.wboitPass.beginAccumulationPass(o.encoder, depthView, o.scaledW, o.scaledH);
    if (accumPass) {
      var prevTargets = s.pipeState.wboitTargets;
      var prevWBOITWeightPower = s.pipeState.wboitWeightPower, prevWBOITDepthScale = s.pipeState.wboitDepthScale;
      var wboitEffect = (o.postEffects || []).find((e: any) => e && e.kind === "wboit" && e.enabled !== false);
      s.pipeState.wboitWeightPower = Math.max(0.5, Math.min(8, sceneNumber(wboitEffect && wboitEffect.weightPower, 3.0)));
      s.pipeState.wboitDepthScale = Math.max(0.001, sceneNumber(wboitEffect && wboitEffect.depthScale, 1.0));
      s.pipeState.wboitActive = true;
      try {
        s.pipeState.wboitTargets = typeof s.postProcessor.wboitPass.pipelineTargets === "function" ? s.postProcessor.wboitPass.pipelineTargets() : prevTargets;
        if (o.drawList.alpha.length > 0) drawPBRObjects(s.drawState, s.device, accumPass, o.drawList.alpha, o.bundle, o.materials, o.frameBindGroup, "alpha", false, o.pbrSceneBuffers, s.telemetryState.frameStats, o.frameRequest);
        if (o.instancedDrawList.alpha.length > 0) { accumPass.setBindGroup(0, o.frameBindGroup); drawInstancedMeshes(s.drawState, s.device, accumPass, o.instancedDrawList.alpha, o.materials, "alpha", false); }
        accumPass.end();
        wgpuRecordPass(s.telemetryState, "wboit");
      } finally {
        s.pipeState.wboitActive = false;
        s.pipeState.wboitTargets = prevTargets;
        s.pipeState.wboitWeightPower = prevWBOITWeightPower;
        s.pipeState.wboitDepthScale = prevWBOITDepthScale;
      }
    }
    o.gpuDriven.resumeMainPass(o.mainPassDescriptor); o.crowd.resumeMainPass(o.mainPassDescriptor);
    o.mainColorAttachment.loadOp = "load"; if (o.specularAttachment) o.specularAttachment.loadOp = "load";
    o.mainPassDescriptor.depthStencilAttachment.depthLoadOp = "load"; delete o.mainPassDescriptor["timestampWrites"];
    return { pass: o.encoder.beginRenderPass(o.mainPassDescriptor), handledPBRAlpha: Boolean(accumPass) };
  }
  function render(s: any, bundle: any, viewport: any, frameMeta?: any) { var timingState = s.timingState, meshState = s.meshState, uniformState = s.uniformState, pipeState = s.pipeState, selenaState = s.selenaState, waterState = s.waterState, drawState = s.drawState, telemetryState = s.telemetryState, gpuRes = s.gpuRes, pipelineGuard = s.pipelineGuard;
    if (typeof inflateSceneShaderLib === "function") {
      inflateSceneShaderLib(bundle);
    }
    adaptOrtho2DBoardBundle(bundle);
    if (!s.device) {
      startInit();
      return "pending";
    }
    if (s.initFailed || sceneWebGPUFailureReason(s)) return "failed";
    if (pipelineGuard.pending) return "pending";
    if (!bundle) return "empty";
    // Client-side producers own GPU resources and record commands into the
    // active frame. Scene3D owns pass lifetimes and submission. Shadow and
    // velocity hooks return draw counts for telemetry.
    const layer = frameMeta?.proceduralGeometry;
    const procedural = drawState.proceduralGeometry = typeof layer?.prepare === "function" && typeof layer?.drawColor === "function" ? layer : null;
    pipelineGuard.frameShadersStart = pipelineGuard.shadersCreated; pipelineGuard.framePipelinesStart = pipelineGuard.pipelinesCreated;
    telemetryState.executedPasses = []; telemetryState.shadowCasterCount = 0; telemetryState.clusteredLightCount = 0;

    const sceneFlags = (b: any) => ({
      hasPBRData: Boolean(b.worldMeshPositions && b.worldMeshNormals && Array.isArray(b.meshObjects) && b.meshObjects.length > 0),
      hasPointsData: (Array.isArray(b.points) && b.points.length > 0) || (Array.isArray(b.computeParticles) && b.computeParticles.length > 0),
      hasInstancedData: Array.isArray(b.instancedMeshes) && b.instancedMeshes.length > 0,
      hasWorldLines: hasWorldLineData(b), hasScreenLines: hasScreenLineData(b), hasSurfaces: hasSurfaceData(b), hasLabels: hasLabelData(b),
      hasWaterData: Array.isArray(b.waterSystems) && b.waterSystems.length > 0,
    });
    var { hasPBRData, hasPointsData, hasInstancedData, hasWorldLines, hasScreenLines, hasSurfaces, hasLabels, hasWaterData } = sceneFlags(bundle);
    if (hasWaterData && !(window as any).__gosx_scene3d_webgpu_water_api) {
      return sceneWebGPURequestLeaf(s, "webgpu-water");
    }
    if (!(window as any).__gosx_scene3d_webgpu_crowd_api && bundle.meshObjects?.some((o: any) => o?._crowdBatch || o?._crowdSkin)) {
      return sceneWebGPURequestLeaf(s, "webgpu-crowd");
    }
    const { updateWaterSystems, renderWaterObjectSceneTexturePasses, drawWaterPoolEntries, drawWaterSystemEntries,
      sceneWaterShaderSourcesFromEntries, sceneHydrateWaterEntriesFromSources } = sceneWebGPUWaterAPI() || sceneIdleWater;
    var incomingWaterShaderSourcesByID = bundle?.waterShaderSourcesByID && typeof bundle.waterShaderSourcesByID === "object" && Object.keys(bundle.waterShaderSourcesByID).length > 0 ? bundle.waterShaderSourcesByID : sceneWaterShaderSourcesFromEntries(bundle?.waterSystems);
    var pNode = s.canvas?.parentNode;
    if (pNode?.setAttribute) {
      var wMax = 0, wEnt = Array.isArray(bundle?.waterSystems) ? bundle.waterSystems : [];
      for (var iwe = 0; iwe < wEnt.length; iwe++) wMax = Math.max(wMax, typeof wEnt[iwe]?.causticsWGSL === "string" ? wEnt[iwe].causticsWGSL.trim().length : 0);
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-water-incoming-entry-caustic-source-bytes", String(wMax));
      queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-webgpu-water-incoming-shader-systems", String(incomingWaterShaderSourcesByID && typeof incomingWaterShaderSourcesByID === "object" ? Object.keys(incomingWaterShaderSourcesByID).length : 0));
    }
    if (bundle && Array.isArray(bundle.waterSystems)) {
      bundle.waterSystems = sceneHydrateWaterEntriesFromSources(bundle.waterSystems, incomingWaterShaderSourcesByID);
      if (incomingWaterShaderSourcesByID && Object.keys(incomingWaterShaderSourcesByID).length > 0) bundle.waterShaderSourcesByID = incomingWaterShaderSourcesByID;
    }
    var preparedScene = typeof prepareScene === "function" ? prepareScene(bundle, bundle.camera, viewport, s.lastPreparedScene, { mount: pNode || null, sentinels: pNode?.__gosxScene3DSentinels || null }) : null;
    if (preparedScene) {
      s.lastPreparedScene = preparedScene;
      bundle = preparedScene.ir || bundle;
      if (bundle && Array.isArray(bundle.waterSystems)) {
        bundle.waterSystems = sceneHydrateWaterEntriesFromSources(bundle.waterSystems, incomingWaterShaderSourcesByID);
        if (incomingWaterShaderSourcesByID && Object.keys(incomingWaterShaderSourcesByID).length > 0) bundle.waterShaderSourcesByID = incomingWaterShaderSourcesByID;
      }
      if (pNode) pNode.__gosxScene3DCSSDynamic = Boolean(preparedScene.cssDynamic);
      ({ hasPBRData, hasPointsData, hasInstancedData, hasWorldLines, hasScreenLines, hasSurfaces, hasLabels, hasWaterData } = sceneFlags(bundle));
    }
    webGPUReflectSerial++; webGPUBeginRetainedMeshFrame(meshState, bundle);
    webGPUPrepareMaterialFrame(uniformState.materialFrame, s.device, bundle, meshState.retainedMeshAttributeEpoch, function(usage: any, size: any) { return wgpuCreateTrackedBuffer(meshState, s.device, usage, size); }, meshState.pointsEntryGPUBuffers);
    meshState.instancedCacheOwnerEpoch += 1;
    webGPUSweepInstancedCacheOwners(drawState, s.device);
    if (!procedural && !hasPBRData && !hasPointsData && !(Array.isArray(bundle.ribbons) && bundle.ribbons.length > 0) && !(Array.isArray(bundle.deformables) && bundle.deformables.length > 0) && !(Array.isArray(bundle.splats) && bundle.splats.length > 0) && !hasInstancedData && !hasWorldLines && !hasScreenLines && !hasSurfaces && !hasLabels && !hasWaterData && !(bundle.environment && (bundle.environment.sky || bundle.environment.ocean || bundle.environment.terrain)) && !s.skyResources.renderer && !s.oceanResources.renderer) {
      webGPUSweepMaterialFrame(uniformState.materialFrame, meshState.pointsEntryGPUBuffers);
      webGPUSweepRetainedMeshBuffers(meshState);
      return "empty";
    }

    var width = s.canvas.width;
    var height = s.canvas.height;
    if (width <= 0 || height <= 0) return "empty";

    // Opt-in perf instrumentation. Mirrors the WebGL renderer: when
    // window.__gosx_scene3d_perf is truthy, emit performance.mark +
    // measure pairs so a PerformanceObserver (installed by gosx perf's
    // instrument.js) can collect per-frame wall-clock durations.
    var perfEnabled = typeof window !== "undefined" && window.__gosx_scene3d_perf === true;
    if (perfEnabled) {
      performance.mark("scene3d-render-start");
    }

    // Reconfigure the context ONLY if the surface actually changed (see
    // configureWebGPUCanvas: an unconditional configure() here was a per-frame
    // swapchain re-creation and a hard stall on Metal).
    configureWebGPUCanvas(telemetryState, s.device, s.canvas);

    // Determine post-processing. postFXForceDisabled (set by
    // disablePostProcessing(), the frame-error resilience "demote" step)
    // permanently overrides the authored post-FX chain for this renderer
    // instance — a scene that persistently fails post-FX allocation/
    // validation retries RAW rendering instead of drawing dead frames
    // forever with a poisoned post-FX target.
    bundle = sceneAtmosphereBundle(bundle, frameMeta);
    var postEffects = (Array.isArray(bundle.postEffects) ? bundle.postEffects : []).filter(function(effect: any) { return !pipelineGuard.disabled.has(effect.kind); });
    postEffects = sceneSpecularBloomEffects(bundle, postEffects, "webgpu", hasWorldLines || hasScreenLines || hasSurfaces || hasPointsData || hasWaterData || !!(bundle.environment && bundle.environment.ocean) || sceneWebGPUCloudsEnabled(bundle.environment, frameMeta), s.canvas.parentNode);
    var authoredPostEffects = postEffects.length > 0;
    var hasTransmission = sceneTransmissionPresent(bundle);
    var transmissionSettings = sceneTransmissionSettings(frameMeta, s.canvas.parentNode);
    transmissionSettings.screen = transmissionSettings.screen && hasTransmission && !s.postFXForceDisabled && !pipelineGuard.disabled.has("post");
    if (transmissionSettings.screen) postEffects = sceneTransmissionEffects(postEffects, bundle.environment);
    postEffects = wgpuLazyOutputEffects(postEffects, bundle.environment);
    var scaleRes = wgpuComputeFrameScaling(s, bundle, postEffects, width, height);
    var usePostProcessing = scaleRes.usePostProcessing, scaledW = scaleRes.scaledW, scaledH = scaleRes.scaledH, temporalUpscale = scaleRes.temporalUpscale;
    pipeState.targetFormat = usePostProcessing ? "rgba16float" : s.presentationFormat;
    pipeState.selectiveBloom = usePostProcessing && sceneSpecularBloomRequested(postEffects);
    var sampleCount = resolveWebGPUSampleCount(drawState, bundle);
    pipeState.activeSampleCount = sampleCount;
    pipeState.detailResources = sceneWebGPUEnsureDetailResources(s.device, pipeState.detailResources, bundle.materials, gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, WGSL_PBR_FRAGMENT);
    pipeState.detailEnabled = frameMeta?.detailEnabled !== false;
    if (pipeState.detailEnabled && pipeState.detailResources) sceneWebGPUDetailBakeResources(s.device, pipeState.detailResources, gpuRes.placeholderView);
    if (drawState.scenePicker && drawState.scenePicker.hasPending()) drawState.scenePicker.preparePipelines();
    prepareBundlePipelines(s, s.device, bundle, preparedScene, postEffects, usePostProcessing, frameMeta?.warmup);
    s.temporalAA.prepare(postEffects, usePostProcessing, sampleCount, temporalUpscale, bundle);
    s.autoExposure.prepare(bundle.environment, usePostProcessing, temporalUpscale);
    if (pipelineGuard.coreError) return "failed";
    if (pipelineGuard.pending) return "pending";
    // Rigs drawn for the first time upload in budgeted batches over a few frames, not in one stall.
    if (webGPUStageSkinFirstUse(meshState, s.device, bundle, meshState.skinFirstUseBudget)) { pipelineGuard.changed(); return "pending"; }
    var wboitEnabled = usePostProcessing && Boolean(s.postProcessor?.wboitPass) && postEffects.some((e: any) => e?.kind === "wboit" && e.enabled !== false);
    var startPipeCount = pipelineGuard.pipelinesCreated;
    pipelineGuard.framePipelinesReady = wgpuFrameReady(
      s, drawState, pipelineGuard, bundle, postEffects,
      hasInstancedData || hasWorldLines || hasScreenLines || hasSurfaces || hasLabels || hasWaterData || hasTransmission || wboitEnabled,
      hasPointsData, startPipeCount);

    // Upload per-frame uniforms (use scaled dims so point sprites and
    // projection aspect match the actual render target, not the canvas).
    var cam = uploadFrameUniforms(uniformState, gpuRes, s.device,
      bundle.camera,
      scaledW,
      scaledH,
      wgpuToneMapMode(bundle.environment, usePostProcessing)
    );
    var frameLightCensus = uploadLights(uniformState, gpuRes, s.device, bundle.lights, wgpuPhysicalLights(bundle.environment));
    uploadFogUniforms(uniformState, gpuRes, s.device, bundle.environment);
    uploadEnvUniforms(uniformState, gpuRes, s.device, selenaState.frame, bundle.environment); wgpuMirrorProbeStatus(telemetryState, uniformState.localProbes);
    var lazyCamera = wgpuLazyCameraBeforeJitter(bundle.environment, uniformState);
    if (s.temporalAA.beginFrame(postEffects, { postProcessing: usePostProcessing, perspective: !!cam && cam.kind !== "orthographic" && !(bundle.camera && bundle.camera.mode === "ortho2d"), width: scaledW, height: scaledH,
      outputWidth: temporalUpscale ? width : scaledW, outputHeight: temporalUpscale ? height : scaledH, bundle: bundle, samples: sampleCount,
      view: uniformState.scratchViewMatrix, projection: uniformState._frameUniformF, projectionOffset: 16, viewProjection: uniformState.scratchSelenaViewProjection, now: performance.now() })) { s.device.queue.writeBuffer(gpuRes.frameUniformBuffer, 64, uniformState._frameUniformF, 16, 16); sceneMat4MultiplyInto(uniformState.scratchSelenaViewProjection, uniformState._frameUniformF.subarray(16, 32), uniformState.scratchViewMatrix); }

    // --- Shadow Pass ---
    var shadowLightMatrices: any = [null, null];
    var shadowLightIndices = [-1, -1];
    var activeShadowCount = 0;

    var encoder = s.device.createCommandEncoder({ label: "gosx-frame" }), crowdEncoder = encoder;
    timingState.gpuTimingFrameSeq += 1;
    drainDeferredGPUResources(timingState, false);
    var gpuTimingToken = beginGPUFrameTiming(timingState, s.device, encoder);
    // Per-pass stamps ride on the render-pass descriptors, so the slot must be
    // chosen before the shadow pass opens.
    pollGPUPassTimingReadback(timingState);
    beginGPUPassTimingFrame(timingState, s.device); pipelineGuard.frameCleanup = function() { if (crowdEncoder !== encoder) { s.device.queue.submit([crowdEncoder.finish()]); crowdEncoder = encoder; } endGPUPassTimingFrame(timingState, encoder); endGPUFrameTiming(timingState, encoder, gpuTimingToken); wgpuFinishGPUDrivenEncoding(gpuDriven, encoder); };
    var scopedFrameErrors = beginWebGPUErrorScope(telemetryState, s.device); wgpuUpdateLightGrid(s, bundle.environment?.clusteredLighting === true, scaledW, scaledH, cam, encoder); wgpuRecordClusteredPass(telemetryState);
    // Retain ownership before an atlas bake can suspend this frame for pipeline validation.
    sceneWebGPUSelenaSurfaceFrame(pipeState.selenaSurfaces, frameLightCensus, s.webGPUBundleCache);
    pipeState.detailResources = sceneWebGPUPrepareDetailFrame(s.device, pipeState.detailResources, bundle.materials, gpuRes.textureCache, {
      placeholderView: gpuRes.placeholderView, enabled: pipeState.detailEnabled,
    });
    // Reuse uniforms when color or detail controls change; retire buffers and
    // atlases that no longer belong to the active draw set.

    var frameNowMS = Number.isFinite(frameMeta?.nowMS) ? frameMeta.nowMS : performance.now();
    var frameActive = frameMeta?.active !== false, frameQualityEnabled = frameMeta?.qualityEnabled === true;
    var frameQualityProfile = frameQualityEnabled && frameMeta.qualityProfile ? frameMeta.qualityProfile : null;
    var frameQualityRevision = frameQualityEnabled ? (Number.isFinite(frameMeta.qualityRevision) ? frameMeta.qualityRevision : (Number.isFinite(frameQualityProfile?.revision) ? frameQualityProfile.revision : (Number.isFinite(frameMeta.revision) ? frameMeta.revision : 0))) : 0;
    var frameTimeSeconds = frameNowMS / 1000;
    // Shader time is seekable; telemetry and compute retain wall time.
    selenaState.frame.time = frameMeta?.sceneTime ?? frameTimeSeconds; selenaState.frame.cameraProximity = Math.max(0, Math.min(1, sceneNumber(bundle.cameraProximity, 0))); wgpuSyncSelenaFrameState(selenaState, s.autoExposure, bundle, null, null, null);
    var computeParticleRecords = updateComputeParticleSystems(drawState, s.device, bundle.computeParticles, encoder, frameTimeSeconds);
    var computedMorphStats = updateComputedMorphMeshes(meshState, s.device, bundle, encoder);
    s.temporalAA.capturePreviousSkins(encoder, bundle.meshObjects); var elioSkinStats = updateElioSkinnedMeshes(meshState, s.device, bundle, encoder, function() { return gpuPassTimestampWrites(timingState, "skin"); }); wgpuSyncElioSceneGraphs(s, encoder, bundle, cam, selenaState.frame.time, frameMeta, selenaState, false);
    var pbrSceneBuffers = hasPBRData ? ensurePBRSceneAttributeBuffers(meshState, s.device, bundle) : null;
    drawState.activePickMeshPositions = pbrSceneBuffers;
    if (incomingWaterShaderSourcesByID && Object.keys(incomingWaterShaderSourcesByID).length > 0) {
      bundle.waterSystems = sceneHydrateWaterEntriesFromSources(bundle.waterSystems, incomingWaterShaderSourcesByID);
      bundle.waterShaderSourcesByID = incomingWaterShaderSourcesByID;
    }
    var waterDebugMode = sceneWebGPUWaterDebugMode(s.canvas);
    var waterUpdateStats = sceneWebGPUWaterDebugSkipsUpdate(waterDebugMode)
      ? updateWaterSystems([], encoder, frameNowMS, frameActive, frameQualityProfile, frameQualityRevision, bundle, pbrSceneBuffers, scaledW, scaledH, waterState, s.device)
      : updateWaterSystems(bundle.waterSystems, encoder, frameNowMS, frameActive, frameQualityProfile, frameQualityRevision, bundle, pbrSceneBuffers, scaledW, scaledH, waterState, s.device);
    // After frame uniform upload, cull before render passes.
    // Meshes without a cull kernel retain draw-all behavior.
    var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    var instancedDrawList = hasInstancedData
      ? buildInstancedDrawList(drawState, s.device, bundle, materials)
      : { opaque: [] as any[], alpha: [] as any[], additive: [] as any[], overlay: [] as any[] };
    var unjitteredViewProjection = new Float32Array(uniformState.scratchSelenaViewProjection);
    var gpuDriven = webGPUGPUDrivenHost(drawState, s.device);
    crowdEncoder = bundle.gpuDriven ? s.device.createCommandEncoder({ label: "gosx-crowd-cull" }) : encoder;
    gpuDriven.beginFrame(bundle, encoder, { viewProjection: unjitteredViewProjection, cullEncoder: crowdEncoder !== encoder ? crowdEncoder : null, camera: cam, width: scaledW,
      height: scaledH, sampleCount: sampleCount, targetFormat: pipeState.targetFormat, specular: pipeState.selectiveBloom,
      opaque: instancedDrawList.opaque, materials: materials });
    var crowd = webGPUCrowdHost(drawState, s.device);
    // The crowd's frustum cull passes (the camera's and each light's) go in a command buffer of their own, submitted before the
    // frame's: on Metal (Apple M4 Pro, Chrome 157) a command buffer that holds them and the frame-end timestamp fails with "Insufficient
    // Memory" and loses the device. Dawn records each submit as one Metal command buffer. The occlusion cull reads this frame's depth.
    crowd.beginFrame(bundle, crowdEncoder, { now: selenaState.frame.time, viewProjection: uniformState.scratchSelenaViewProjection, width: scaledW, height: scaledH, sampleCount: sampleCount, targetFormat: pipeState.targetFormat, specular: pipeState.selectiveBloom });
    updateInstancedCullSystems(drawState, s.device, bundle.instancedMeshes, encoder, uniformState.scratchSelenaViewProjection);
    var webGPUCullTotals = webGPUSummarizeCullSystems(drawState, s.device);

    var lightArray = Array.isArray(bundle.lights) ? bundle.lights : [], sceneBounds = null, shadowMaxPixels = (typeof bundle.shadowMaxPixels === "number") ? bundle.shadowMaxPixels : 0;
    var shadowFrame = { staticKeys: null as Map<any, number> | null, bundle: bundle, camera: cam, maxPixels: shadowMaxPixels, gpuDriven: gpuDriven, crowd: crowd, crowdEncoder: crowdEncoder, aspect: scaledW / scaledH, buffers: pbrSceneBuffers, matrices: shadowLightMatrices, indices: shadowLightIndices };
    wgpuLazyCameraAfterJitter(lazyCamera);
    procedural?.prepare(encoder, { device: s.device, time: selenaState.frame.time, viewProjection: uniformState.scratchSelenaViewProjection, width: scaledW, height: scaledH });
    var vis = wgpuLazyPreFrame(s, encoder, bundle, { ...lazyCamera, cam, width: scaledW, height: scaledH,
      time: selenaState.frame.time, dt: frameMeta?.dt, usePostProcessing,
      pbrBuffers: pbrSceneBuffers,
    });
    if (bundle.deformables?.length || s.deformableHost) (s.deformableHost || (window as any).__gosx_scene3d_deformable_api?.createDeformableHost?.({ s, createValidatedPipeline: wgpuCreateValidatedPipeline, requirePipeline: wgpuRequirePipeline, shadowInfo: () => ({ bgl: pipeState?.shadowBindGroupLayout }) }))?.syncAndStep(encoder, bundle, frameMeta, undefined, timingState.gpuPassTimingSlot?.slot); sceneBounds = wgpuRenderShadowAtlasTiles(s, drawState, encoder, bundle, cam, sceneBounds, { viewMatrix: uniformState.scratchViewMatrix, aspect: scaledW / scaledH, pbrSceneBuffers });

    for (var li = 0; li < lightArray.length && activeShadowCount < s.shadowSlotLimit; li++) {
      if (s.shadowAtlasOwnedLights && s.shadowAtlasOwnedLights.has(li)) continue;
      var light = lightArray[li];
      if (!wgpuShadowCaster(light)) continue;

      if (!sceneBounds) sceneBounds = wgpuSceneShadowBounds(drawState, s.device, bundle);

      // Projection validation happens before authored-order slot selection.
      // A malformed or unsupported spot consumes no slot and cannot crowd
      // out a later eligible light.
      var rawLightMatrix = sceneShadowLightSpaceMatrix(light, sceneBounds);
      if (!rawLightMatrix) continue;

      renderLightShadowCascades(s, encoder, light, li, activeShadowCount, rawLightMatrix, sceneBounds, shadowFrame);
      wgpuRecordShadowCasterPass(telemetryState, activeShadowCount);
      activeShadowCount++;
    }
    if (crowdEncoder !== encoder) { s.device.queue.submit([crowdEncoder.finish()]); crowdEncoder = encoder; }

    // A light removal or newly invalid spot releases its no-longer-active
    // texture immediately. This mirrors WebGL slot retirement instead of
    // retaining stale GPU allocations until whole-renderer disposal.
    for (var staleShadowSlot = activeShadowCount; staleShadowSlot < drawState.shadowSlots.length; staleShadowSlot++) {
      if (drawState.shadowSlots[staleShadowSlot]) {
        destroyRendererGPUResource(drawState.shadowSlots[staleShadowSlot].texture);
        drawState.shadowSlots[staleShadowSlot] = null;
      }
    }

    pipeState.pbrShadowsActive = activeShadowCount > 0 || Boolean(s.shadowAtlasActive);
    pipeState.selenaSurfaces.hardCascadePair = wgpuHardCascadePair(activeShadowCount, s.shadowAtlasActive, drawState.shadowSlots[0], lightArray[shadowLightIndices[0]]);
    uploadShadowUniforms(uniformState, gpuRes, s.device, drawState.shadowSlots, shadowLightMatrices, shadowLightIndices, bundle.lights); sceneSelenaFrameLighting(selenaState.frame, cam, uniformState.scratchViewMatrix, bundle, drawState.shadowSlots, shadowLightIndices, shadowLightMatrices, "gpu");

    // Create frame bind group.
    var shadowView0 = drawState.shadowSlots[0] ? drawState.shadowSlots[0].view : null;
    var shadowView1 = drawState.shadowSlots[1] ? drawState.shadowSlots[1].view : null;
    if (!uniformState.transmissionResources) uniformState.transmissionResources = wgpuCreateTransmissionResources(s.device);
    uniformState.transmissionView = uniformState.transmissionResources.prepare(scaledW, scaledH, pipeState.targetFormat, transmissionSettings);
    if (!uniformState.transmissionView) uniformState.transmissionResources.fallback();
    sceneTransmissionPublish(s.canvas.parentNode, hasTransmission ? uniformState.transmissionView ? "screen" : "environment" : "none");
    var frameBindGroup = createFrameBindGroup(uniformState, gpuRes, s.device, shadowView0, shadowView1, s.shadowAtlasBinding); wgpuSyncLeanFrameState(s, frameBindGroup);
    var wots = renderWaterObjectSceneTexturePasses(sceneWebGPUWaterDebugSkipsDraw(waterDebugMode) ? [] : waterUpdateStats.records, encoder, bundle, materials, frameBindGroup, pbrSceneBuffers, scaledW, scaledH, !usePostProcessing, waterState, s.device);
    for (const k of ["Passes", "Targets", "Pixels", "MeshPasses", "MeshDrawCalls", "SelenaDrawCalls", "FallbackPasses", "CandidateObjects", "SelectedObjects", "FallbackMissingObjects", "FallbackMissingResources"]) {
      const f = "waterObjectTexture" + k; waterUpdateStats[f] += wots[f];
    }
    for (const k of ["Width", "Height", "PixelBudget"]) {
      const f = "waterObjectTexture" + k; waterUpdateStats[f] = Math.max(waterUpdateStats[f] || 0, wots[f] || 0);
    }
    waterUpdateStats.waterObjectTextureCandidateProfile = wots.waterObjectTextureCandidateProfile || waterUpdateStats.waterObjectTextureCandidateProfile;
    var mainColorView: any, mainResolveView: any = null, mainDepthTargetView: any, postTarget: any = null;
    if (usePostProcessing && !s.postProcessor) {
      s.postProcessor = wgpuCreatePostProcessor(s.device, s.presentationFormat, (msg: any) => reportWebGPUFrameError(telemetryState, msg), wgpuCreateSelenaPostBridge(selenaState));
    }
    var tw = usePostProcessing ? scaledW : width, th = usePostProcessing ? scaledH : height;
    var baseColor = usePostProcessing ? (postTarget = s.postProcessor.getSceneTarget(scaledW, scaledH), wgpuSyncSelenaFrameState(selenaState, null, null, postTarget, null, null), postTarget.colorView) : wgpuDeferredCanvasView(pipelineGuard, s.gpuCtx);
    if (sampleCount > 1) {
      mainColorView = ensureMSAAColor(pipeState, s.device, pipeState.targetFormat, tw, th, sampleCount); mainResolveView = baseColor;
      ensureMainDepth(pipeState, s.device, tw, th, sampleCount); mainDepthTargetView = pipeState.mainDepthView;
    } else {
      mainColorView = baseColor;
      if (usePostProcessing) mainDepthTargetView = postTarget.depthView;
      else { ensureMainDepth(pipeState, s.device, width, height, sampleCount); mainDepthTargetView = pipeState.mainDepthView; }
    }
    mainDepthTargetView = s.temporalAA.selectDepthView(mainDepthTargetView);

    // Clear color.
    var bg = sceneRenderBackground(bundle.background, usePostProcessing && !authoredPostEffects ? postEffects[0] : null);


    var mainColorAttachment: any = {
      view: mainColorView,
      loadOp: "clear",
      storeOp: sampleCount > 1 && mainResolveView ? "discard" : "store",
      clearValue: { r: bg[0], g: bg[1], b: bg[2], a: bg[3] },
    };
    if (mainResolveView) {
      mainColorAttachment.resolveTarget = mainResolveView;
    }

    const specularAttachment = s.specularTarget.prepare(scaledW, scaledH, sampleCount, pipeState.selectiveBloom);
    if (s.postProcessor) s.postProcessor.setSpecularSource(s.specularTarget.view());
    var mainPassDescriptor: any = {
      colorAttachments: specularAttachment ? [mainColorAttachment, specularAttachment] : [mainColorAttachment],
      depthStencilAttachment: {
        view: mainDepthTargetView,
        depthLoadOp: "clear",
        depthClearValue: 1.0,
        depthStoreOp: "store",
      },
    };
    var mainStamps = gpuPassTimestampWrites(timingState, "main");
    if (mainStamps) mainPassDescriptor.timestampWrites = mainStamps;
    var occlusionSplitCtx = wgpuPrepareOcclusionMainPass(mainPassDescriptor, gpuDriven, crowd); (window as any).__gosx_scene3d_splat_api?.prepareWebGPU?.(encoder, { owner: s, canvas: s.canvas, device: s.device, bundle, camera: cam, view: uniformState.scratchViewMatrix, proj: uniformState.scratchProjMatrix, viewProj: uniformState.scratchSelenaViewProjection, width: tw, height: th, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, depthFormat: "depth24plus", deformableHost: s.deformableHost, frameMeta });
    var mainPass = encoder.beginRenderPass(wgpuCloneRenderPassDescriptor(mainPassDescriptor));
    var drawBackground = () => {
      const opts = { environment: bundle.environment, meta: frameMeta, view: uniformState.scratchViewMatrix, camera: cam, aspect: scaledW/scaledH, linear: usePostProcessing, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, timeSeconds: frameTimeSeconds };
      const skyState = opts.environment?.sky ? (s.skyResources.renderer ||= wgpuCreateSkyRenderer(s.device, gpuRes.textureCache, gpuRes.placeholderView, gpuRes.placeholderCubeView)).draw(mainPass, opts) : "none";
      sceneCloudWebGPUDraw(s.skyResources, s.device, mainPass, opts); if (s.canvas.parentNode) queueWebGPUAttribute(telemetryState, "data-gosx-scene3d-sky", skyState);
    };
    var drawList = hasPBRData
      ? (preparedScene && preparedScene.pbrPasses ? preparedScene.pbrPasses : buildDrawList(bundle))
      : { opaque: [], alpha: [], additive: [] };
    var thickLineRecord = hasWorldLines ? webGPUThickLineRecord(drawState, bundle) : null;
    var worldLineEntries = hasWorldLines && !thickLineRecord ? webGPUWorldLinePasses(drawState, bundle) : [];
    var pointStats = webGPUPlannedPointStats(bundle, computeParticleRecords);
    var customMaterialStats = webGPUCustomMaterialStats(materials);
    wgpuResetFrameStats(telemetryState.frameStats, telemetryState.webGPUFrameProof);
    Object.assign(telemetryState.frameStats, {
      renderer: "webgpu", sampleCount, targetFormat: pipeState.targetFormat,
      meshObjects: Array.isArray(bundle.meshObjects) ? bundle.meshObjects.length : 0,
      retainedMeshObjects: sceneNumber(bundle.retainedMeshObjectCount, 0), retainedMeshVertices: sceneNumber(bundle.retainedMeshVertexCount, 0),
      worldBakedMeshObjects: sceneNumber(bundle.worldBakedMeshObjectCount, 0), worldBakedMeshVertices: sceneNumber(bundle.worldBakedMeshVertexCount, 0),
      bundleBuildCPUms: sceneNumber(bundle.bundleBuildCPUms, 0),
      plannerCPUms: sceneNumber(bundle.plannerTelemetry?.lastPlannerCPUms, 0),
      plannerFullVertexHashScans: sceneNumber(bundle.plannerTelemetry?.fullVertexHashScans, 0),
      meshDrawCalls: 0, meshViewCulled: webGPUCountViewCulledMeshObjects(bundle), meshUndrawable: webGPUCountUndrawableMeshObjects(bundle),
      skinnedMeshObjects: webGPUCountSkinnedMeshes(bundle),
      instancedMeshes: Array.isArray(bundle.instancedMeshes) ? bundle.instancedMeshes.length : 0,
      instancedInstances: webGPUPlannedInstanceCount(bundle.instancedMeshes),
      cullDispatches: webGPUCullTotals.dispatches, cullSkippedDispatches: webGPUCullTotals.skipped, cullBuiltinSystems: webGPUCullTotals.builtin,
      lineEntries: thickLineRecord ? 1 : worldLineEntries.length, surfaceEntries: Array.isArray(bundle.surfaces) ? bundle.surfaces.length : 0,
    }, pointStats, computedMorphStats, elioSkinStats, customMaterialStats);
    telemetryState.frameStats.customMaterialFallbacks = customMaterialStats.customMaterialFallbacks;
    for (const k in waterUpdateStats) if (k !== "records") telemetryState.frameStats[k] = waterUpdateStats[k];
    telemetryState.frameStats.waterLightDirX = waterUpdateStats.waterLightDirX;
    telemetryState.frameStats.waterAuthoredCausticSourceBytes = waterUpdateStats.waterAuthoredCausticSourceBytes;
    telemetryState.frameStats.waterResolvedCausticSourceBytes = waterUpdateStats.waterResolvedCausticSourceBytes;
    telemetryState.frameStats.waterBundleCausticSourceBytes = waterUpdateStats.waterBundleCausticSourceBytes;
    // --- Render bundle decision ---
    // Non-bundleable paths retain the direct encoder.
    var bundleableDraws = (hasPBRData && (drawList.opaque.length + drawList.alpha.length + drawList.additive.length) > 0) ||
      (hasInstancedData && (instancedDrawList.opaque.length + instancedDrawList.alpha.length + instancedDrawList.additive.length) > 0);
    var bundleReason = sceneWebGPUBundleIneligibleReason({
      // Both halves must exist. An implementation that can build a bundle but
      // not replay one would leave the frame blank.
      disabled: Boolean(frameMeta?.frameRequest) || Boolean(bundle.splats?.length) || pipeState.selectiveBloom || hasTransmission || !!s.deformableHost?.hasActive() || (wboitEnabled && (drawList.alpha.length > 0 || instancedDrawList.alpha.length > 0)) || !webGPURenderBundlesEnabled() || Boolean(bundle.environment && bundle.environment.wind) ||
        typeof s.device.createRenderBundleEncoder !== "function" ||
        typeof mainPass.executeBundles !== "function",
      gpuDrivenSplit: gpuDriven.splitsMainPass(),
      hasWater: hasWaterData || Boolean(bundle.environment && bundle.environment.ocean),
      hasPoints: hasPointsData,
      hasLabels: hasLabels,
      hasScreenLines: hasScreenLines,
      hasSurfaces: hasSurfaces,
      hasWorldLines: hasWorldLines,
      hasDynamicMeshes: sceneWebGPUDrawListHasDynamicMesh(drawList, function(obj: any) {
        return webGPUObjectBlocksBundle(obj, materials);
      }),
      hasBundleableDraws: bundleableDraws,
    });
    var opaqueDepthWriter = (o: any) => o && o.depthWrite !== false && !sceneOverlayMode(o);
    var lateSky = bundleReason !== "" && !vis && !procedural && hasPBRData && !!bundle.environment?.sky &&
      !bundle.environment.terrain && !hasTransmission && !pipeState.selectiveBloom && !pipeState.wboitActive &&
      crowd.opaqueOnly() && drawList.opaque.length > 0 && drawList.opaque.every(opaqueDepthWriter) && instancedDrawList.opaque.every(opaqueDepthWriter);
    // Only direct, opaque, depth-writing draws can precede backdrop.
    if (!lateSky) drawBackground();
    var visAPI = vis && wgpuLazyGlobal("visbuffer_wgpu_api");
    visAPI?.seedForwardPass({ owner: s, device: s.device, pass: mainPass, vis, samples: sampleCount, specular: pipeState.selectiveBloom,
      createPipeline: wgpuCreateValidatedPipeline, requirePipeline: wgpuRequirePipeline });
    telemetryState.frameStats.bundleState = "direct";
    telemetryState.frameStats.bundleReason = bundleReason;
    telemetryState.frameStats.bundleEncodes = 0;
    telemetryState.frameStats.bundleReplays = 0;
    telemetryState.frameStats.bundleDraws = 0;

    if (bundleReason === "" && !vis) {
      if (!s.webGPUBundleCache) s.webGPUBundleCache = createSceneWebGPUBundleCache();
      var bundleLayoutKey = sceneWebGPUBundleLayoutKey(pipeState.targetFormat, "depth24plus", sampleCount);
      var bundleContext = {
        drawList: drawList,
        instancedDrawList: instancedDrawList,
        bundle: bundle,
        materials: materials,
        frameBindGroup: frameBindGroup,
        pbrBuffers: pbrSceneBuffers,
      };
      var verdict = s.webGPUBundleCache.plan(bundleLayoutKey, function(recorder: any) {
        encodeBundleableSceneDraws(drawState, s.device, recorder, bundleContext);
      });
      if (!verdict.eligible) {
        bundleReason = verdict.reason;
        telemetryState.frameStats.bundleReason = bundleReason;
      } else if (verdict.reusable) {
        mainPass.executeBundles([s.webGPUBundleCache.bundle()]);
        s.webGPUBundleCache.markReplayed();
        telemetryState.frameStats.bundleState = "replayed";
      } else {
        var bundleEncoder = s.device.createRenderBundleEncoder({
          label: "gosx-scene-bundle",
          colorFormats: [pipeState.targetFormat],
          depthStencilFormat: "depth24plus",
          sampleCount: sampleCount,
        });
        encodeBundleableSceneDraws(drawState, s.device, bundleEncoder, bundleContext);
        var finishedBundle = bundleEncoder.finish({ label: "gosx-scene-bundle" });
        s.webGPUBundleCache.adopt(bundleLayoutKey, finishedBundle);
        mainPass.executeBundles([finishedBundle]);
        telemetryState.frameStats.bundleState = "encoded";
      }
      if (telemetryState.frameStats.bundleState !== "direct") {
        var bundleStats = s.webGPUBundleCache.stats();
        telemetryState.frameStats.bundleEncodes = bundleStats.encodes;
        telemetryState.frameStats.bundleReplays = bundleStats.replays;
        telemetryState.frameStats.bundleDraws = bundleStats.draws;
      }
    }

    // Draw PBR meshes, WebGPU-native instanced meshes, world lines, and textured surfaces.
    var waterDrawnBeforeAlpha = false, oceanOpts = { publishAttribute: (name: any, value: any) => queueWebGPUAttribute(telemetryState, name, value), device: s.device, environment: bundle.environment, camera: cam, meta: frameMeta, view: uniformState.scratchViewMatrix, aspect: scaledW/scaledH, viewProj: uniformState.scratchSelenaViewProjection, timeSeconds: selenaState.frame.time, quality: frameMeta?.oceanTier, linear: usePostProcessing, format: pipeState.targetFormat, samples: sampleCount, textureCache: gpuRes.textureCache, frameBindGroup: frameBindGroup, mount: s.canvas.parentNode, drawn: false, reflection: {} };
    const sharedEnvCtx = { device: s.device, environment: bundle.environment, camera: cam, viewProj: uniformState.scratchSelenaViewProjection, height: scaledH, frameGroup: frameBindGroup, frameLayout: gpuRes.frameBindGroupLayout, materialLayout: gpuRes.materialBindGroupLayout, fragment: WGSL_PBR_FRAGMENT, frameStructs: WGSL_FRAME_STRUCTS, material: (m: any, r: any) => { var u = materialUniformData(uniformState, m, r); wgpuPackPBRMaterialExtra(uniformState, m); return u; }, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, create: wgpuCreateValidatedPipeline, validation: wgpuPipelineValidation };
    wgpuDrawTerrain(s, mainPass, { ...sharedEnvCtx, attr: oceanOpts.publishAttribute });
    const prepareOceanReflection = () => { if (pipelineGuard.disabled.has("reflections")) return; const r = sceneReflectWebGPU(s.oceanResources, s.device, { environment: bundle.environment, meta: frameMeta, pass: mainPass, encoder, descriptor: mainPassDescriptor, width: scaledW, height: scaledH, view: uniformState.scratchViewMatrix, proj: uniformState.scratchProjMatrix, camera: cam, linear: usePostProcessing, format: pipeState.targetFormat, samples: sampleCount, colorView: mainResolveView || mainColorView, depthView: mainDepthTargetView, frameData: uniformState._frameUniformF, frameGroup: (buffer = false) => _createFrameBindGroupUncached(uniformState, gpuRes, s.device, [shadowView0, shadowView1], buffer), draw: (pass = mainPass,group = frameBindGroup) => { pass.setPipeline(wgpuRequirePipeline(getPBRPipeline(pipeState, s.device, "opaque", true, "cw"))); pass.setBindGroup(0,group); drawPBRObjects(drawState, s.device, pass, sceneReflectOpaqueList(drawList.opaque, materials), bundle, materials, group, "opaque", true, pbrSceneBuffers, null); } }); mainPass = r.pass; oceanOpts.reflection = r.record; };
    window.__gosx_scene3d_crowd_api?.webgpu(mainPass, { ...sharedEnvCtx, owner: s, proj: uniformState.scratchProjMatrix, time: bundle.timeSeconds, mount: s.canvas.parentNode });
    procedural?.drawColor(mainPass, { format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, viewProjection: uniformState.scratchSelenaViewProjection });
    const drawSurfacesAndLines = (mode: string) => {
      if (hasSurfaces) drawSurfaceEntries(drawState, s.device, mainPass, bundle, materials, mode, frameBindGroup);
      if (thickLineRecord) drawThickWorldLineEntries(drawState, s.device, mainPass, thickLineRecord, mode, frameBindGroup);
      else if (worldLineEntries.length > 0) drawWorldLineEntries(drawState, s.device, mainPass, worldLineEntries, mode, frameBindGroup);
    };
    if (telemetryState.frameStats.bundleState === "direct" && (hasPBRData || hasInstancedData || hasWorldLines || hasSurfaces)) {
      var opaque = visAPI ? visAPI.forwardOpaque(vis, drawList.opaque) : drawList.opaque;
      const runFormat = sampleCount === 1 && !specularAttachment && !vis && !frameMeta?.frameRequest &&
        !hasTransmission && !gpuDriven.splitsMainPass() && !hasSurfaces && !hasWorldLines ? pipeState.targetFormat : "";
      if (opaque.length > 0) {
        wgpuDrawOpaqueRun(s, mainPass, "gosx-main-opaque", opaque.length, runFormat, (target: any) =>
          drawPBRObjects(drawState, s.device, target, opaque, bundle, materials, frameBindGroup, "opaque", true, pbrSceneBuffers, telemetryState.frameStats, frameMeta?.frameRequest));
        telemetryState.executedPasses.push("main-pbr");
      }
      telemetryState.frameStats.meshDrawCalls += crowd.drawColor(mainPass, frameBindGroup, materials);
      if (instancedDrawList.opaque.length > 0) {
        wgpuDrawOpaqueRun(s, mainPass, "gosx-instanced-opaque", instancedDrawList.opaque.length, runFormat, (target: any) => {
          target.setBindGroup(0, frameBindGroup);
          drawInstancedMeshes(drawState, s.device, target, instancedDrawList.opaque, materials, "opaque", true);
        });
        telemetryState.executedPasses.push("instanced-pbr");
      }
      if (lateSky) { drawBackground(); mainPass.setBindGroup(0, frameBindGroup); }
      drawSurfacesAndLines("opaque");

      // Two-phase occlusion: end the early pass, cull against its depth, and
      // draw the newly visible instances in a late pass that loads it.
      mainPass = wgpuExecuteOcclusionMainPassSplit(encoder, mainPass, mainPassDescriptor, occlusionSplitCtx, frameBindGroup, materials, instancedDrawList.opaque);

      prepareOceanReflection(); wgpuSyncSelenaFrameState(selenaState, null, null, null, oceanOpts.reflection, null);
      if (hasWaterData && !sceneWebGPUWaterDebugSkipsDraw(waterDebugMode)) {
        Object.assign(telemetryState.frameStats, drawWaterPoolEntries(mainPass, waterUpdateStats.records, frameBindGroup, waterState, s.device));
        Object.assign(telemetryState.frameStats, drawWaterSystemEntries(mainPass, waterUpdateStats.records, frameBindGroup, cam, waterState, s.device));
        waterDrawnBeforeAlpha = true;
      }
      oceanOpts.drawn = wgpuOceanDraw(s.oceanResources, mainPass, oceanOpts);
      if (uniformState.transmissionView && postTarget) {
        mainPass.end();
        uniformState.transmissionResources.capture(encoder, postTarget.colorView); wgpuSyncSelenaFrameState(selenaState, null, null, postTarget, null, uniformState.transmissionView);
        gpuDriven.resumeMainPass(mainPassDescriptor); crowd.resumeMainPass(mainPassDescriptor);
        mainColorAttachment.loadOp = "load";
        if (specularAttachment) specularAttachment.loadOp = "load";
        mainPassDescriptor.depthStencilAttachment.depthLoadOp = "load";
        delete mainPassDescriptor["timestampWrites"];
        mainPass = encoder.beginRenderPass(mainPassDescriptor);
      }

      var wboitAlphaRes = encodeWebGPUWBOITAlphaDraws(s, { wboitEnabled, drawList, instancedDrawList, mainPass, mainPassDescriptor, mainColorAttachment, specularAttachment, mainDepthTargetView, encoder, scaledW, scaledH, sampleCount, postEffects, bundle, materials, frameBindGroup, pbrSceneBuffers, gpuDriven, crowd, frameRequest: frameMeta?.frameRequest });
      if (wboitAlphaRes) mainPass = wboitAlphaRes.pass;
      if (!wboitAlphaRes || !wboitAlphaRes.handledPBRAlpha) {
        if (drawList.alpha.length > 0) drawPBRObjects(drawState, s.device, mainPass, drawList.alpha, bundle, materials, frameBindGroup, "alpha", false, pbrSceneBuffers, telemetryState.frameStats, frameMeta?.frameRequest);
        if (instancedDrawList.alpha.length > 0) { mainPass.setBindGroup(0, frameBindGroup); drawInstancedMeshes(drawState, s.device, mainPass, instancedDrawList.alpha, materials, "alpha", false); }
      }
      drawSurfacesAndLines("alpha");

      // Additive pass.
      if (drawList.additive.length > 0) drawPBRObjects(drawState, s.device, mainPass, drawList.additive, bundle, materials, frameBindGroup, "additive", false, pbrSceneBuffers, telemetryState.frameStats, frameMeta?.frameRequest);
      if (instancedDrawList.additive.length > 0) { mainPass.setBindGroup(0, frameBindGroup); drawInstancedMeshes(drawState, s.device, mainPass, instancedDrawList.additive, materials, "additive", false); }
      drawSurfacesAndLines("additive");
    }

    if (hasWaterData && !waterDrawnBeforeAlpha && !sceneWebGPUWaterDebugSkipsDraw(waterDebugMode)) {
      Object.assign(telemetryState.frameStats, drawWaterPoolEntries(mainPass, waterUpdateStats.records, frameBindGroup, waterState, s.device), drawWaterSystemEntries(mainPass, waterUpdateStats.records, frameBindGroup, cam, waterState, s.device));
    }
    if (!oceanOpts.drawn) { prepareOceanReflection(); wgpuOceanDraw(s.oceanResources, mainPass, oceanOpts); } wgpuDrawOverlayPass({ drawState, device: s.device, frameBindGroup, buffers: pbrSceneBuffers, stats: telemetryState.frameStats, frameRequest: frameMeta?.frameRequest }, mainPass, drawList, instancedDrawList, bundle, materials);

    // Board label glyphs (M1 GPU-text slice 2). Drawn after the opaque/alpha
    // board fills so the alpha-blended glyphs composite over the rects. Lives
    // outside the (hasPBRData || …) block above so a labels-only board still
    // paints text. blendMode "alpha", depthWriteEnabled false.
    if (hasLabels) {
      drawBoardLabels(drawState, s.device, mainPass, bundle, "alpha", false);
    }

    if (hasScreenLines) {
      drawScreenLines(drawState, s.device, mainPass, bundle, frameBindGroup);
    }

    // Draw points.
    if (hasPointsData) {
      mainPass.setBindGroup(0, frameBindGroup);
      wgpuPackPBRMaterialExtra(uniformState, null);
      // Create a dummy material bind group for group 1 (points pipeline layout requires it).
      var dummyMatBG = createMaterialBindGroup(uniformState, gpuRes, meshState, s.device, null, false, gpuRes.defaultMaterialOwner);
      mainPass.setBindGroup(1, dummyMatBG, [0]);
      Object.assign(telemetryState.frameStats, drawPointsEntries(drawState, s.device, mainPass, bundle, cam, selenaState.frame.time));
      mainPass = s.drawComputeParticlePasses(encoder, mainPass, mainPassDescriptor, frameBindGroup, computeParticleRecords, bundle.environment, frameTimeSeconds, mainDepthTargetView);
    }

    if (bundle.ribbons?.length) window.__gosx_scene3d_ribbon_api?.webgpu(mainPass, { owner: s, device: s.device, create: wgpuCreateValidatedPipeline, require: wgpuRequirePipeline, format: pipeState.targetFormat, samples: pipeState.activeSampleCount, specular: pipeState.selectiveBloom, ribbons: bundle.ribbons, view: uniformState.scratchViewMatrix, proj: uniformState.scratchProjMatrix, height: s.canvas.clientHeight || scaledH }); (window as any).__gosx_scene3d_splat_api?.drawWebGPU?.(mainPass, { owner: s, canvas: s.canvas, bundle, format: pipeState.targetFormat, samples: sampleCount, specular: pipeState.selectiveBloom, depthFormat: "depth24plus" }); mainPass.end(); // Ribbons (ribbon.ts); screen widths are CSS pixels, so the height is the displayed canvas height, not the render target's draw just before the main pass ends

    // GPU pick pass. Records only when a pick waits, and only ever touches
    // its own ID and depth textures. Runs after the main pass so every vertex
    // and instance-transform buffer the pick draws from already exists.
    // Pick coordinates map onto the main render target, so use the same
    // width/height the main pass used: scaled dimensions under post-FX,
    // canvas dimensions otherwise.
    if (drawState.scenePicker && drawState.scenePicker.hasPending()) {
      drawState.scenePicker.recordPickPass(encoder, bundle, usePostProcessing ? scaledW : width, usePostProcessing ? scaledH : height);
    }

    encodeWebGPUPostAndFrameEnd(s, encoder, usePostProcessing, { ...lazyCamera, postEffects: postEffects, wboitAccumulated: wboitAlphaRes?.handledPBRAlpha, postTarget: postTarget, depthView: mainDepthTargetView, samples: sampleCount, particles: computeParticleRecords, frameGroup: frameBindGroup, bundle: bundle, cam: cam, now: frameNowMS, dt: frameMeta?.dt, time: selenaState.frame.time, scaledW: scaledW, scaledH: scaledH, width: width, height: height, meta: frameMeta, targetFormat: pipeState.targetFormat, drawList: drawList, instancedDrawList: instancedDrawList, materials: materials, pbrBuffers: pbrSceneBuffers, viewMatrix: uniformState.scratchViewMatrix, viewProj: uniformState.scratchSelenaViewProjection, shadowView: shadowView0, shadowSampler: gpuRes.comparisonSampler, shadowMatrix: drawState.shadowSlots[0]?.cascades?.[0]?.lightMatrix || shadowLightMatrices[0] });
    endGPUFrameTiming(timingState, encoder, gpuTimingToken);
    gpuDriven.finishEncoding(encoder);
    crowd.finishEncoding(encoder);
    if (crowdEncoder !== encoder) { s.device.queue.submit([crowdEncoder.finish()]); crowdEncoder = encoder; }
    s.device.queue.submit([encoder.finish()]); if (meshState.elioPending) { for (var pendingIndex = 0; pendingIndex + 3 < meshState.elioPending.length; pendingIndex += 4) { var pendingRecord = meshState.elioPending[pendingIndex]; pendingRecord.submittedGroup = meshState.elioPending[pendingIndex + 1]; pendingRecord.submittedPose = meshState.elioPending[pendingIndex + 2]; pendingRecord.submittedVertices = meshState.elioPending[pendingIndex + 3]; } meshState.elioPending.length = 0; }
    shadowFrame.staticKeys?.forEach((key, slot) => { slot.staticKey = key; });
    wgpuTrackInFlight(telemetryState, s.device);
    wgpuReleaseRetiredTextures(gpuRes.textureCache._gosxGeneration);
    webGPUSweepMaterialFrame(uniformState.materialFrame, meshState.pointsEntryGPUBuffers);
    Object.assign(telemetryState.frameStats, gpuDriven.endFrame(s.webGPUAttributeSink), crowd.endFrame());
    pollGPUTimingReadback(timingState, s.device);
    // Pick readback starts after submit and does not wait in this frame.
    if (drawState.scenePicker) drawState.scenePicker.finishReadback();
    webGPUSweepRetainedMeshBuffers(meshState);
    Object.assign(telemetryState.frameStats, webGPURetainedMeshFrameStats(meshState));
    publishWebGPUFrameStats(telemetryState, telemetryState.frameStats);
    if (scopedFrameErrors) endWebGPUErrorScope(telemetryState, s.device, true);

    if (perfEnabled) {
      performance.mark("scene3d-render-end");
      performance.measure("scene3d-render", "scene3d-render-start", "scene3d-render-end");
      performance.clearMarks("scene3d-render-start");
      performance.clearMarks("scene3d-render-end");
    }
    s.initialPipelinesReady = true; wgpuFrameSettled(pipelineGuard, startPipeCount);
    if (s.preparedPipelineKey && !pipelineGuard.pending) s.warmPipelineKey = s.preparedPipelineKey;
    return "submitted";
  }
  function dispose(s: any) { var timingState = s.timingState, meshState = s.meshState, uniformState = s.uniformState, pipeState = s.pipeState, selenaState = s.selenaState, waterState = s.waterState, drawState = s.drawState, telemetryState = s.telemetryState, gpuRes = s.gpuRes, ext = typeof window !== "undefined" ? window.__gosx_scene3d_asset_ext : null; s.pipelineGuard.release(s.rawDevice); window.__gosx_scene3d_splat_api?.dispose?.(s); window.__gosx_scene3d_splat_api?.dispose?.(s.canvas?.parentNode?.id || s.canvas?.id || "");
    if (telemetryState.rendererResourcesDisposed) return;
    s.opaqueRuns = null;
    telemetryState.rendererResourcesDisposed = true; if (meshState) meshState.elioSkinUploadScratch = null; telemetryState.capacityResume = null; clearTimeout(telemetryState.webGPUAttributeTimer); telemetryState.webGPUAttributeTimer = null; if (telemetryState.webGPUFrameProof) telemetryState.webGPUFrameProof.inFlight = 0;
    for (const fn of [
      () => s.skyResources.renderer?.dispose(), () => s.terrainResources.dispose?.(), () => sceneCloudDispose(s.skyResources),
      () => s.oceanResources.renderer?.dispose(), () => s.oceanResources.fft?.dispose(), () => sceneReflectDispose(s.oceanResources),
      () => wgpuSyncElioSceneGraphs(s, null, null, null, 0, null, selenaState, true), () => uniformState.transmissionResources?.dispose(),
      () => window.__gosx_scene3d_data_texture_api?.release?.(s.device),
      () => s.shadowAtlas?.dispose(), () => destroyGPUTimingResources(timingState.gpuTiming), () => destroyGPUPassTimingResources(timingState),
      () => s.webGPUBundleCache?.invalidate(), () => drawState.scenePicker?.dispose(), () => pipeState.nrT?.destroy(), () => pipeState.nrD?.destroy(), () => pipeState.sssT?.destroy(), () => pipeState.albT?.destroy(),
      () => ext?.uv1?.gpuDispose?.(s), () => ext?.color0?.gpuDispose?.(s), () => window.__gosx_scene3d_crowd_api?.dispose?.(s), () => window.__gosx_scene3d_crowd_api?.dispose(s.device), () => window.__gosx_scene3d_ribbon_api?.dispose(s), () => { s.deformableHost?.dispose(); s.deformableHost = drawState.deformableHost = null; },
      () => destroyRendererGPUResource(s.vsmCasterState?.shadowFrameBuffer), () => wgpuLazyDispose(s),
    ]) wgpuSafeDispose(fn);
    uniformState.transmissionResources = uniformState.transmissionView = s.shadowAtlas = s.skyResources.renderer = s.webGPUBundleCache = timingState.gpuTiming = drawState.scenePicker = drawState.activePickMeshPositions = pipeState.nrT = pipeState.nrV = pipeState.nrD = pipeState.nrDV = pipeState.sssT = pipeState.sssV = pipeState.albT = pipeState.albV = uniformState._ffg = uniformState._lfg = uniformState._lfc = uniformState._tfc = null;
    s.vsmCasterState = null;
    wgpuMaterialSamplerCache.delete(s); wgpuTextureMipCaches.delete(s);
    timingState.gpuTimingDisposed = true; timingState.lastGPUCompletionSample = timingState.lastGPUPerformanceSample = null;
    for (const ft of timingState.failedGPUTimings) wgpuSafeDispose(() => destroyGPUTimingResources(ft.timing));
    timingState.failedGPUTimings.length = 0;
    wgpuSafeDispose(() => drainDeferredGPUResources(timingState, true));
    timingState.deferredWaterTextureRetirements.length = timingState.deferredWaterSystemRetirements.length = 0;
    meshState.retainedMeshAttributeCache.forEach((v: any, k: any) => webGPURetireRetainedMeshEntry(meshState, k, v));
    for (const buffer of [gpuRes.frameUniformBuffer, gpuRes.lightStorageBuffer, gpuRes.fogUniformBuffer, gpuRes.envUniformBuffer, gpuRes.shadowUniformBuffer, gpuRes.dummyShadowAtlasUniformBuffer]) destroyRendererGPUResource(buffer);
    gpuRes.frameUniformBuffer = gpuRes.lightStorageBuffer = gpuRes.fogUniformBuffer = gpuRes.envUniformBuffer = gpuRes.shadowUniformBuffer = gpuRes.dummyShadowAtlasUniformBuffer = null;
    wgpuReleaseLightGrid(gpuRes);
    for (const rb of uniformState._retiredLightBuffers) destroyRendererGPUResource(rb);
    uniformState._retiredLightBuffers.length = 0;
    for (const resource of [meshState.positionBuffer, meshState.normalBuffer, meshState.tangentBuffer, s.uvBuffer, s.shadowPositionBuffer, drawState.shadowFrameBuffer, pipeState.mainDepthTexture, pipeState.mainMSAATexture]) destroyRendererGPUResource(resource);
    meshState.positionBuffer = meshState.normalBuffer = meshState.tangentBuffer = s.uvBuffer = s.shadowPositionBuffer = drawState.shadowFrameBuffer = null;
    pipeState.mainDepthTexture = pipeState.mainMSAATexture = null;
    s.startupTextures.forEach(destroyRendererGPUResource); s.startupTextures.length = 0;
    drawState.shadowFrameBindGroups.length = 0;
    meshState.pointsEntryGPUBuffers.forEach(destroyRendererGPUResource);
    uniformState.materialFrame.groups = []; uniformState.materialFrame.buffer = uniformState.materialFrame.data = null;
    drawState.boardGlyphAtlases.forEach((a: any) => { if (a) destroyRendererGPUResource(a.texture); });
    disposeComputeParticleSystems(drawState); sceneWebGPUWaterAPI()?.disposeWaterSystems(waterState);
    for (const r of drawState.instancedCullSystems.values()) wgpuSafeDispose(() => r?.system?.dispose?.());
    drawState.gpuDrivenHosts.forEach((h: any) => h.dispose());
    waterState.waterPoolPipelineCache = {}; pipeState.waterObjectMeshPipelineCache = {};
    pipeState.mainDepthView = pipeState.mainMSAAView = gpuRes.dummyShadowView = gpuRes.dummyShadowArrayView = gpuRes.placeholderView = gpuRes.placeholderCubeView = gpuRes.placeholderCubeArrayView = null;
    wgpuReleaseProbeArrays(uniformState.localProbes);
    for (var si = 0; si < drawState.shadowSlots.length; si++) { destroyRendererGPUResource(drawState.shadowSlots[si]?.texture); drawState.shadowSlots[si] = null; }
    s.shadowAtlasActive = false;
    var gen = gpuRes.textureCache._gosxGeneration;
    gen.disposed = true; gen.onResourceReady(); wgpuStartTextureRefinements(gen); wgpuReleaseRetiredTextures(gen);
    for (var record of gpuRes.textureCache.values()) if (record) {
      record.disposed = true; record.mipStreamRequest?.abort();
      if (record.image) record.image.onload = record.image.onerror = null;
      destroyRendererGPUResource(record.texture);
    }
    wgpuSafeDispose(() => { sceneWebGPUDisposeDetail(pipeState.detailResources); sceneWebGPUDisposeSelenaSurfaces(pipeState.selenaSurfaces); }); pipeState.detailResources = null;
    for (const c of [meshState.pointsEntryGPUBuffers, uniformState.materialFrame.resources, drawState.boardGlyphAtlases, drawState.boardTextOwners, drawState.instancedCullSystems, drawState.instancedCacheOwners, drawState.gpuDrivenHosts, waterState.waterRenderPipelineCache, drawState.pointsAuthoredPipelineCache, drawState.pointsAuthoredLayerFailed, gpuRes.textureCache, selenaState.pipelineCache, selenaState.computePipelineCache, selenaState.postPipelineCache]) c.clear();
    pipeState.pipelineCache = {}; drawState.instancedGeometryCache = {}; meshState.pbrSceneAttributeCache = {};
    telemetryState.webGPUEssentialAttributeCache = Object.create(null);
    wgpuSafeDispose(() => { if (typeof wgpuDisposeShadowAlphaCutoutCache === "function") wgpuDisposeShadowAlphaCutoutCache(gpuRes); });
    gpuRes.defaultMaterialOwner = {}; drawState.thickLineOwner = {}; drawState.screenLineOwner = {};
    uniformState._frameBindGroupCache = s.lastPreparedScene = telemetryState.lastWebGPUFrameStats = null;
    s.preparedPipelineKey = s.warmPipelineKey = "";
    waterState.waterManifestShaderSourcesByID = null; waterState.activeWaterShaderSourcesByID = null;
    for (const r of [s.temporalAA, s.autoExposure, s.specularTarget, s.postProcessor]) wgpuSafeDispose(() => r?.dispose());
    s.postProcessor = s.device = null; telemetryState.configuredSurfaceKey = ""; s.postFXForceDisabled = false;
  }
  function wgpuMakePostStats(postEffects: number, { postPrecision, postColorFormat }: { postPrecision: string; postColorFormat: string }, postChain: any, didDepthResolve: boolean) {
    return { postEffects, postSSAOPasses: 0, postDOFPasses: 0, postDOMRegionBoundedPasses: 0, postDOMRegionBoundedSkips: 0, postDOMRegionBoundedPixels: 0, postPrecision, postColorFormat, postChain, postExecutedPasses: didDepthResolve ? ["post-depth-resolve"] : [], volumetricGridDims: [0, 0, 0] };
  }
  function wgpuTrackVolumetricDims(stats: any, effect: any, env: any, volumetricsPost: any) { if (wgpuIsVolumetricEffect(effect, env)) stats.volumetricGridDims = volumetricsPost.gridSize(); }
  function wgpuTrackPostPassEffect(stats: any, changed: boolean, kind: string) { if (changed) stats.postExecutedPasses.push("post-" + kind); }
  function wgpuRecordPass(t: any, name: string) { if (t && Array.isArray(t.executedPasses)) t.executedPasses.push(name); }
  function wgpuRecordClusteredPass(t: any) { if (t && t.clusteredLightCount > 0) wgpuRecordPass(t, "clustered-lights"); }
  function wgpuRecordComputeParticlePass(t: any, s: any) { if (s && s.computeParticleDrawCalls > 0) wgpuRecordPass(t, "compute-particles"); }
  function wgpuRecordShadowCasterPass(t: any, slot: number) { if (t) { t.shadowCasterCount += 1; if (slot === 0) wgpuRecordPass(t, "shadow"); } }
  function wgpuAssignDiagnosticsPassMetrics(out: any, stats: any, pipelineGuard: any) {
    out.postChain = stats && stats.postChain || null;
    out.executedPasses = stats && Array.isArray(stats.executedPasses) ? stats.executedPasses.slice() : [];
    out.clusteredLightCount = stats && stats.clusteredLightCount || 0;
    out.shadowCasterCount = stats && stats.shadowCasterCount || 0;
    out.shadowCasterDraws = stats && stats.shadowCasterDraws || 0;
    out.volumetricGridDims = stats && Array.isArray(stats.volumetricGridDims) ? stats.volumetricGridDims.slice() : [0, 0, 0];
    out.shadersCreated = pipelineGuard.shadersCreated || 0;
    out.pipelinesCreated = pipelineGuard.pipelinesCreated || 0;
    out.frameShadersCreated = stats && stats.frameShadersCreated || 0;
    out.framePipelinesCreated = stats && stats.framePipelinesCreated || 0;
  }
  function diagnostics(s: any) { var timingState = s.timingState, meshState = s.meshState, uniformState = s.uniformState, pipeState = s.pipeState, selenaState = s.selenaState, waterState = s.waterState, drawState = s.drawState, telemetryState = s.telemetryState, gpuRes = s.gpuRes, pipelineGuard = s.pipelineGuard;
    var base = typeof sceneWebGPUDiagnostics === "function" ? sceneWebGPUDiagnostics() : {};
    var out: any = Object.assign({}, base);
    var ls: any = telemetryState.lastWebGPUFrameStats || {}, truthApi = renderTruth();
    var resourceCacheEntries = drawState.pointsAuthoredPipelineCache.size + drawState.pointsAuthoredLayerFailed.size + drawState.computeParticleSystems.size +
      waterState.waterSystems.size + drawState.instancedCullSystems.size + gpuRes.textureCache.size + selenaState.pipelineCache.size +
      selenaState.computePipelineCache.size + selenaState.postPipelineCache.size + Object.keys(pipeState.pipelineCache).length +
      Object.keys(waterState.waterPoolPipelineCache).length + Object.keys(pipeState.waterObjectMeshPipelineCache).length;
    Object.assign(out, {
      renderer: "webgpu", targetFormat: pipeState.targetFormat, activeSampleCount: pipeState.activeSampleCount,
      presentationAlphaMode: s.activePresentation.alphaMode, presentationColorSpace: s.activePresentation.colorSpace,
      presentationToneMappingMode: s.activePresentation.toneMappingMode, powerPreference: s.activePowerPreference,
      ready: !!s.device && !s.initFailed, initFailed: !!s.initFailed, initError: s.initError || "",
      resourcesDisposed: telemetryState.rendererResourcesDisposed, resourceCacheEntries,
      deviceLost: !!s.lastDeviceLostInfo || !!(base && base.lost),
      deviceLostInfo: s.lastDeviceLostInfo || (base && base.lost ? base.lost : null),
      frameSeq: timingState.webGPUFrameSeq,
      customMaterialFallbackReason: (ls.customMaterialFallbacks || 0) > 0 ? "custom-wgsl-hooks-unsupported" : "",
      computedMorphKernel: ls.computedMorphKernel || "", elioSkinningKernel: ls.elioSkinningKernel || "",
      postProcessing: !!s.postProcessor, initialPipelinesReady: s.initialPipelinesReady,
      lastError: telemetryState.webGPULastError, frameErrorStreak: telemetryState.webGPUConsecutiveFrameErrors, frameCleanStreak: telemetryState.webGPUConsecutiveCleanFrames,
      postFXDisabled: s.postFXForceDisabled, gpuPicking: true,
    });
    for (const k of ["frameAt", "waterSimulationTickSeq", "waterSolverSubstepSeq", "waterDroppedTicks", "waterNormalDispatchSeq", "waterSampledStateSyncSeq", "customMaterialFallbacks", "skinnedMeshObjects", "computedMorphDispatches", "computedMorphVertices", "elioSkinningDispatches", "elioSkinningVertices"]) out[k] = ls[k] || 0;
    pipelineGuard.snapshot(out);
    if (drawState.scenePicker) Object.assign(out, drawState.scenePicker.diagnostics());
    Object.assign(out, {
      implementation: truthApi.implementation(out.adapterInfo || {}),
      browserEngine: truthApi.browserEngine?.() ?? "",
      renderTruthEvents: truthApi.events?.() ?? [],
      shaderDiagnostics: truthApi.shaderCounts?.() ?? { messages: 0, errors: 0 },
      uniformTime: selenaState.frame.time,
      textureVariantContext: { backend: s.textureVariantContext.backend, uploadReady: s.textureVariantContext.uploadReady, tokens: s.textureVariantContext.tokens.slice() },
      retainedGeometry: webGPURetainedMeshBufferStats(meshState),
    });
    wgpuAssignDiagnosticsPassMetrics(out, telemetryState.lastWebGPUFrameStats, pipelineGuard);
    out.ibl = Object.assign({}, uniformState.iblResources.diagnostics);
    return out;
  }
  function createSceneWebGPURenderer(canvas: any, options?: any) {
    if (typeof navigator === "undefined" || !navigator.gpu) return sceneWebGPUFactoryFailure(canvas, "navigator-gpu-unavailable");
    if (!canvas || typeof canvas.getContext !== "function") return sceneWebGPUFactoryFailure(canvas, "canvas-context-unavailable");
    var telemetryMount = canvas.parentNode && typeof canvas.parentNode.setAttribute === "function" ? canvas.parentNode : null;

    // Device + adapter come from the main-bundle probe (16z). The
    // probe has already verified BOTH requestAdapter AND requestDevice
    // succeed — if we're here, WebGPU is genuinely usable. Reusing the
    // probed device (instead of requesting another) sidesteps a subtle
    // failure mode where requestAdapter works twice but requestDevice
    // fails on the second call (seen on some mobile GPUs).
    var probe = _externalProbe();
    if (!probe || !probe.ready || !probe.adapter || !probe.device) {
      var probeError = probe && probe.error ? ": " + probe.error : "";
      return sceneWebGPUFactoryFailure(canvas, "probe-not-ready" + probeError);
    }
    var adapter = probe.adapter;
    var rawDevice = probe.device;
    var pipelineGuard = wgpuCreatePipelineGuard(canvas);
    var s: any = { device: wgpuGuardDevice(rawDevice, pipelineGuard), lastDeviceLostInfo: null, canvas: canvas, rawDevice: rawDevice, pipelineGuard: pipelineGuard };
    var rendererOptions = options && typeof options === "object" ? options : {};
    var gpuCtx = canvas.getContext("webgpu");
    if (!gpuCtx) return sceneWebGPUFactoryFailure(canvas, "canvas-webgpu-context-unavailable");
    var presentationFormat = navigator.gpu.getPreferredCanvasFormat();
    Object.assign(s, { drawComputeParticlePasses: drawComputeParticlePasses, initFailed: false, initError: "", gpuCtx: gpuCtx, presentationFormat: presentationFormat, specularTarget: sceneWebGPUSpecularTarget(s.device), postProcessor: null, shadowAtlas: null, postFXForceDisabled: false, initialPipelinesPrepared: false, initialPipelinesReady: false, preparedPipelineKey: "" });
    var presentationOptions = rendererOptions.presentation && typeof rendererOptions.presentation === "object" ? rendererOptions.presentation : {};
    var probeOptions = probe.probeOptions && typeof probe.probeOptions === "object" ? probe.probeOptions : {};
    s.activePowerPreference = sceneWebGPUCanvasPowerPreference(probeOptions.powerPreference);
    s.activePresentation = { alphaMode: sceneWebGPUCanvasAlphaMode(presentationOptions.alphaMode), colorSpace: sceneWebGPUCanvasColorSpace(presentationOptions.colorSpace), toneMappingMode: sceneWebGPUCanvasToneMappingMode(presentationOptions.toneMappingMode) };

    // GPU resources (initialized after device is ready).
    var gpuRes: any = { frameBindGroupLayout: undefined, materialBindGroupLayout: undefined, frameUniformBuffer: null, lightStorageBuffer: null, fogUniformBuffer: null, envUniformBuffer: null, shadowUniformBuffer: null, linearSampler: null, comparisonSampler: null, envMapSampler: null, dummyShadowArrayView: null, dummyShadowView: null, placeholderView: undefined, placeholderCubeView: null, defaultMaterialOwner: {}, textureCache: new Map() };
    var pipeState: any = {
      mainDepthTexture: null, mainDepthView: null, mainDepthWidth: 0, mainDepthHeight: 0, mainDepthSampleCount: 1,
      mainMSAATexture: null, mainMSAAView: null, mainMSAAWidth: 0, mainMSAAHeight: 0, mainMSAAFormat: "", mainMSAASampleCount: 1,
      shadowPipeline: null, shadowReflectedPipeline: null, shadowInstancedPipeline: null,
      elioSkinShaderModule: null, computedMorphShaderModule: null,
      targetFormat: presentationFormat, selectiveBloom: false, activeSampleCount: 1,
      pipelineCache: {}, waterObjectMeshPipelineCache: {},
      pbrUnshadowedFragmentModule: null, pbrShadowsActive: false,
      waterObjectMeshRefractionFragmentModule: null, waterObjectMeshClippedFragmentModule: null,
      detailResources: undefined, detailEnabled: true, selenaSurfaces: sceneWebGPUSelenaSurfaceResources(),
    };
    // waterManifestShaderSourcesByID/waterState.activeWaterShaderSourcesByID remain as a
    // generic bundle/manifest water-source diagnostic cache (see
    // sceneWaterManifestShaderSources/updateWaterSystems below); they no
    // longer feed any pipeline decision now that the hand-written
    // data-prop/entry-field WGSL resolution tier has been retired in favor of
    // Selena-primary -> builtin-fallback (see getWaterPoolPipeline /
    // getWaterRenderPipeline / renderWaterCausticsPass / etc.).
    // waterAuthoredCausticsPipelineLastError/waterAuthoredSurfacePipelineLastError
    // are kept (always "") as stable no-op reads for the
    // waterAuthoredCausticFallbackReason/waterAuthoredSurfaceFallbackReason
    // stats fields below -- the authored render/compute pipeline tier itself
    // (and its caches/failure sets) has been removed since Selena is now the
    // sole primary WGSL source ahead of the builtin SCENE_WATER_*_SOURCE
    // fallback.

    if (typeof window !== "undefined") { window.__gosx_scene3d_asset_ext = window.__gosx_scene3d_asset_ext || {}; window.__gosx_scene3d_asset_ext.uv1 = Object.assign({ gpuWanted() { return ""; }, gpuModules(): any { return null; }, gpuDraw() {}, gpuDispose() {} }, window.__gosx_scene3d_asset_ext.uv1); }

    // Pipeline cache.

    // Shadow resources.

    // GPU picking (drawState.scenePicker) is created on the first queuePick call, so a scene that never
    // picks pays nothing — no textures, no pipelines, no extra pass.

    // Persistent GPU buffers.
    s.uvBuffer = null;

    // Points buffers.
    //
    // Each points entry owns its uniform/storage buffers. Uniform data can
    // move every frame (spin/fog/opacity), so it reuses per-entry GPUBuffer
    // storage with writeBuffer. Particle storage is keyed by the stable
    // typed-array payload and uploads only when source/count/color inputs
    // change.
    // Retained geometry buffers belong to this renderer/device, never to the
    // shared vertex object; enumerable map supports epoch sweeping.
    var meshState: any = {
      pointsEntryGPUBuffers: new Set(), pbrSceneAttributeCache: {},
      retainedMeshAttributeCache: new Map(), retainedMeshAttributeEpoch: 0, instancedCacheOwnerEpoch: 0,
      retainedMeshBufferStats: { liveBytes: 0, hits: 0, misses: 0, uploadCalls: 0, uploadBytes: 0, allocations: 0, rebuilds: 0, revisionInvalidations: 0, retirements: 0 },
      scratchPositions: null, scratchNormals: null, scratchUVs: null, scratchTangents: null,
      positionBuffer: null, normalBuffer: null, tangentBuffer: null,
      elioSkinBindGroupLayout: null, computedMorphBindGroupLayout: null,
      elioSkinPipeline: null, computedMorphPipeline: null,
      ensureElioSkinPipeline: function() { return ensureElioSkinPipeline(pipeState, meshState, s.device); }, ensureComputedMorphPipeline: function() { return ensureComputedMorphPipeline(pipeState, meshState, s.device); },
    };
    // Hoisted scratches so uniform uploads don't allocate fresh 128-byte
    // ArrayBuffers per entry per frame. The WGSL PointsUniforms layout is
    // vec4-aligned: mat4 + vec4 color/size + vec4 flags + vec4 params +
    // vec4 fog color. Wrapped Float32Array / Uint32Array views are created
    // once for the same underlying storage.
    var pointsUniformScratch = new ArrayBuffer(128);
    s.temporalAA = wgpuPostfxTemporalAA(function() {
      return { device: s.device, linearSampler: gpuRes.linearSampler, frameLayout: gpuRes.frameBindGroupLayout, materialLayout: gpuRes.materialBindGroupLayout, pointsLayout: drawState.pointsBindGroupLayout, pointsVertex: pipeState.pointsVertexModule,
        materialGroup: function() { return createMaterialBindGroup(uniformState, gpuRes, meshState, s.device, null, false, gpuRes.defaultMaterialOwner); }, previousSkin: function(obj: any) { return webGPUObjectResourceOwner(obj)._gosxTAAPreviousSkin || null; },
        // The owner's buffer, so the capture before this frame's dispatch sees last frame's skin.
        skinRecord: function(obj: any) { return webGPUObjectIsSkinned(obj) && webGPUObjectSkinOutputRecord(meshState, obj) || null; },
        bindPositions: function(pass: any, slot: number, obj: any) { return webGPUBindRetainedMeshAttribute(meshState, s.device, pass, slot, obj, "positions", 3); },
        bindIndices: function(pass: any, obj: any) { return webGPUBindRetainedMeshIndexBuffer(meshState, s.device, pass, obj); }, canvas: function() { return s.canvas; }, instanced: { count: instancedMeshCount, data: function(mesh: any, count: any) { return instancedMeshTransformData(drawState, s.device, mesh, count); }, geometry: function(mesh: any) { return getInstancedGeometry(drawState, s.device, mesh); }, positions: function(geom: any) { return ensureInstancedGeometryGPUBuffer(drawState, s.device, geom, "_gosxWGPUInstancedShadowPositionBuffer", geom.positions); } } };
    });
    s.autoExposure = wgpuPostfxAutoExposure(function() { return { device: s.device }; });
    s.softParticles = wgpuCreateSoftParticles(function() {
      return { device: s.device, frame: gpuRes.frameBindGroupLayout, material: gpuRes.materialBindGroupLayout, points: drawState.pointsBindGroupLayout, vertex: pipeState.pointsVertexModule,
        scratchF: drawState.pointsUniformScratchF, scratchU: drawState.pointsUniformScratchU, format: pipeState.targetFormat, samples: pipeState.activeSampleCount, bindGroup: function(owner: any, slot: string, layout: any, entries: any) { return wgpuCachedBindGroup(s.device, owner, slot, layout, entries); },
        buffer: function(owner: any, data: Float32Array) { return wgpuCachedTrackedBuffer(meshState, s.device, owner, "_gosxWGPUSoftPointsUniformBuffer", data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, true); },
        materialGroup: function() { return createMaterialBindGroup(uniformState, gpuRes, meshState, s.device, null, false, gpuRes.defaultMaterialOwner); } };
    });
    s.lastPreparedScene = null;
    // gpuTimingEncodingAvailable: standard pass timestamp writes bracket all commands in the frame encoder.
    var timingState: any = {
      gpuTiming: null, gpuTimingFailed: false, gpuTimingEncodingAvailable: null,
      failedGPUTimings: [], lastGPUPerformanceSample: null, lastGPUCompletionSample: null,
      gpuTimingDisposed: false, gpuTimingFrameSeq: 0, webGPUFrameSeq: 0,
      deferredWaterTextureRetirements: [], deferredWaterSystemRetirements: [],
      gpuPassTiming: null, gpuPassTimingSlot: null, gpuPassTimingShadowUsed: false,
      lastGPUPassSample: null, gpuFrameTimerZeroReads: 0, gpuFrameTimerUnusable: false, mount: telemetryMount, queue: function(name: any, value: any) { queueWebGPUAttribute(telemetryState, name, value); },
    };
    // Helper renderers publish through the same queue as the main renderer.
    var telemetryState: any = {
      canvas: canvas, timing: timingState, sink: null, draw: null, rawDevice: rawDevice, gpuCtx: gpuCtx, presentationFormat: presentationFormat, activePresentation: s.activePresentation, pipelineGuard: pipelineGuard,
      configuredSurfaceKey: "", rendererResourcesDisposed: false, webGPUEssentialAttributeCache: Object.create(null), webGPUPendingAttributes: Object.create(null), webGPUAttributeMount: null,
      lastWebGPUDiagnosticAttributeAt: null, webGPUAttributeTimer: null, webGPUAttributeFormatting: false, webGPUFrameAttributesSeeded: false,
      frameStats: {}, lastWebGPUFrameStats: null, spareFrameStats: {}, webGPULastError: "", webGPUFrameProof: {},
      pendingWebGPUErrorScope: false, webGPUErrorReportCount: 0, webGPUConsecutiveFrameErrors: 0, webGPUConsecutiveCleanFrames: 0,
    };
    s.webGPUAttributeSink = { setAttribute: function(name: any, value: any) { queueWebGPUAttribute(telemetryState, name, value); } };
    telemetryState.sink = s.webGPUAttributeSink;

    // Cull telemetry: frame counter for throttling readback (~every 30 frames)
    // and the last aggregated survivor snapshot written to the mount attribute.
    // webGPUConsecutiveFrameErrors: consecutive frames (not capped, unlike
    // webGPUErrorReportCount's 3-report emit cap above) that ended with a
    // reported validation/OOM error — reset to 0 on the next clean frame.
    // Drives the mount-level demote (tear down post-FX, retry raw) / backend
    // fallback resilience in 20-scene-mount.js; see diagnostics().frameErrorStreak
    // and disablePostProcessing() below.
    // webGPUConsecutiveCleanFrames: the complement of webGPUConsecutiveFrameErrors
    // above — consecutive frames that ended with NO reported validation/OOM
    // error, reset to 0 the moment a frame errors (see reportWebGPUFrameError).
    // Drives the mount-level RESTORE step of the resilience ladder (see
    // diagnostics().frameCleanStreak and enablePostProcessing() below): once
    // a demoted scene has run clean for long enough, the mount re-enables
    // post-FX.
    // postFXForceDisabled: set by disablePostProcessing() (the "demote" step
    // of the frame-error resilience ladder) — once true, render() never
    // rebuilds or uses the post-FX chain again for this renderer instance,
    // until enablePostProcessing() (the "restore" step, called by the mount
    // once webGPUConsecutiveCleanFrames crosses its threshold) clears it, or
    // a fresh mount/renderer swap replaces this closure entirely.
    // webGPUBundleCache holds the cached GPURenderBundle and the command stream
    // it was built from. Created on the first eligible frame.
    s.webGPUBundleCache = null;
    s.opaqueRuns = null;

    // Shadow pass buffer.
    s.shadowPositionBuffer = null;

    // 1x1 dummy depth texture for shadow map bind group when no shadows.
    s.startupTextures = [];

    // Water simulation resources.
    var _waterUniformBuf = new ArrayBuffer(256);
    var waterState: any = {
      waterSystems: new Map(), waterManifestScanKey: [], waterManifestShaderSourcesByID: null, activeWaterShaderSourcesByID: null,
      waterSystemRetireSerial: 0, lastWaterTimeSeconds: null, waterAuthoredCausticsPipelineLastError: "", waterAuthoredSurfacePipelineLastError: "",
      waterUniformScratch: _waterUniformBuf, waterUniformScratchF: new Float32Array(_waterUniformBuf), waterUniformScratchU: new Uint32Array(_waterUniformBuf),
      waterObjectSphereScratch: new Float32Array(32 * 4), waterObjectMeshShadowUniformScratch: new Float32Array(8), waterObjectTextureMatrixScratch: new Float32Array(32),
      gpuRes, pipeState, meshState, selenaState: null, uniformState: null, sceneWaterKnotArrayCache: undefined, waterPoolPipelineCache: {}, waterRenderPipelineCache: new Map(),
      waterClockAPI: (typeof window !== "undefined" && window.__gosx_scene3d_api) ? window.__gosx_scene3d_api : null, timingState, canvas,
    };

    var _frameUniformBuf = new ArrayBuffer(160), _fogUniformBuf = new ArrayBuffer(32), _shadowUniformBuf = new ArrayBuffer(SCENE_WEBGPU_SHADOW_UNIFORM_BYTES), _envUniformBuf = new ArrayBuffer(80), _materialUniformBuf = new ArrayBuffer(336);
    var uniformState: any = {
      scratchViewMatrix: new Float32Array(16), scratchProjMatrix: new Float32Array(16), scratchSelenaViewProjection: new Float32Array(16),
      _frameUniformF: new Float32Array(_frameUniformBuf), _frameUniformU: new Uint32Array(_frameUniformBuf),
      _fogUniformF: new Float32Array(_fogUniformBuf), _fogUniformU: new Uint32Array(_fogUniformBuf),
      _shadowUniformF: new Float32Array(_shadowUniformBuf), _shadowUniformI: new Int32Array(_shadowUniformBuf),
      _envUniformF: new Float32Array(_envUniformBuf), _envUniformU: new Uint32Array(_envUniformBuf),
      _lightCountBuf: new Uint32Array(1), _lightColorCache: {}, _retiredLightBuffers: [], _lightIssuesReported: Object.create(null),
      _materialUniformF: new Float32Array(_materialUniformBuf), _materialUniformU: new Uint32Array(_materialUniformBuf),
      iblResources: { key: "", irradiance: null, radiance: null, brdfLUT: null, active: false, diagnostics: { requested: false, active: false, state: "not-requested", reason: "", radianceMipLevels: 0 } },
      envMapResources: { key: "", record: null, active: false },
      materialFrame: { resources: new Map(), groups: [], signatures: [], textureRevision: 0, buffer: null, capacity: 0, data: null, words: null, offsets: new WeakMap(), uniformState: null },
      _lightCapacity: SCENE_WEBGPU_LIGHT_CAPACITY_MIN, _lightDataF: new Float32Array(SCENE_WEBGPU_LIGHT_CAPACITY_MIN * SCENE_WEBGPU_LIGHT_FLOATS),
      _frameBindGroupCache: null, transmissionResources: null, transmissionView: null,
    };
    wgpuInitMaterialFrameExtra(uniformState);
    gpuRes.owner = s; pipeState._owner = s;
    gpuRes.textureCache._gosxGeneration = {
      _owner: s, disposed: false, textureRefinements: new Set(), retiredTextures: [],
      onResourceReady: function() {
        uniformState.materialFrame.textureRevision++;
        if (typeof canvas.dispatchEvent === "function") {
          var event = typeof CustomEvent === "function" ? new CustomEvent("gosx:scene3d:resource-ready") : { type: "gosx:scene3d:resource-ready" };
          canvas.dispatchEvent(event);
        }
      },
    };
    //
    s.skyResources = { renderer: null as any }; s.oceanResources = { renderer: null as any, failed: false }; s.terrainResources = {};
    var selenaState: any = { pipelineCache: new Map(), computePipelineCache: new Map(), postPipelineCache: new Map(), frame: { viewProjection: uniformState.scratchSelenaViewProjection, time: 0, cameraProximity: 0, environmentInfo: [0, 0, 0, 0] }, textureContext: null, waterPostBGL: null, waterPostDepthSampler: null, waterSystems: waterState.waterSystems, gpuRes: gpuRes, instancedCacheOwner: function(meshId?: any, fallback?: any, namespace?: any) { return webGPUInstancedCacheOwner(drawState, s.device, meshId, fallback, namespace); } }; waterState.selenaState = selenaState; waterState.uniformState = uniformState;
    var drawState: any = {
      meshState: meshState, pipeState: pipeState, uniformState: uniformState, gpuRes: gpuRes, selenaState: selenaState, timingState: timingState, pipelineGuard: pipelineGuard,
      shadowSlots: [null, null], shadowFrameBindGroups: [], instancedGeometryCache: {}, modelDynamicOffsets: [0],
      instancedCullSystems: new Map(), // meshId → { system, signature }
      instancedCacheOwners: new Map(), // meshId → owner of that mesh's cached GPU buffers and bind groups
      gpuDrivenHosts: new Map(), // "host" → GPU-driven instancing host; a Map keeps it typed any
      shadowFrameBuffer: null, shadowFrameBufferStride: 256, shadowFrameBufferCapacity: 0,
      _shadowCombinedMatrixScratch: null, // per-caster combined (lightVP × model) matrix for retained casters; allocated lazily, reused every frame
      cullTelemetryFrameCount: 0, lastCullSurvivors: null, // null | string (JSON)
      pointsBindGroupLayout: null, pointsUniformBindGroupLayout: null, pointsAuthoredUserUniformBGL: null, // the user-uniform BGL is a minimal @group(1) @binding(0) uniform layout for authored Points and ComputeParticle uniforms
      pointsAuthoredVertexPipelineLayout: null, /* [frame, userUniform, pointsUniform] for Points layers */ pointsAuthoredStoragePipelineLayout: null, /* [frame, userUniform, pointsStorage] for ComputeParticle render */
      pointsAuthoredPipelineCache: new Map(), /* keyed by "wgsl|blend|depth|format|samples" */ pointsAuthoredLayerFailed: new Map(), /* layerID → true: the authored pipeline failed; fall back to builtin and warn once */
      worldDrawScratch: typeof createSceneWorldDrawScratch === "function" ? createSceneWorldDrawScratch() : null, thickLineScratch: typeof createSceneThickLineScratch === "function" ? createSceneThickLineScratch() : null, thickLineOwner: {}, screenLineOwner: {},
      pointsUniformScratchF: new Float32Array(pointsUniformScratch), pointsUniformScratchU: new Uint32Array(pointsUniformScratch), computeParticleSystems: new Map(), lastComputeParticleTimeSeconds: null,
      boardGlyphAtlases: new Map(), boardTextOwners: new Map(), scenePicker: null, activePickMeshPositions: null, rendererOptions: rendererOptions, deviceStillActive: function(scopedDevice: any) { return rendererDeviceStillActive(s.device, scopedDevice); },
    }; telemetryState.draw = drawState; Object.assign(s, { timingState, pipeState, meshState, gpuRes, selenaState, telemetryState, waterState, drawState, uniformState });

    // Everything below used to be inside the .then() chain after
    // requestDevice resolved. It's now run synchronously so the
    // returned renderer is fully ready before the factory call returns.
    (function initGPUResources() {
      try {
        // Handle device loss post-factory. Record the loss detail on THIS
        // renderer (lastDeviceLostInfo, read back by diagnostics() below)
        // for diagnosis, and run our own local cleanup — but do NOT also
        // invalidate the shared probe here. 16z-scene-webgpu-probe.ts's own
        // sceneWebGPUWatchDeviceLoss already has a `.then()` listener on
        // this EXACT device (it is the same object handed to us as
        // probe.device above), and is the probe's single owner for
        // invalidation/reprobe bookkeeping. A single device.lost event
        // resolves every listener attached to it, so having both this
        // handler AND 16z's call sceneWebGPUInvalidateProbe counted one
        // real loss as two against WEBGPU_LOST_REPROBE_MAX_PER_WINDOW,
        // arming its reprobe backoff after a single device loss instead of
        // the intended three.
        s.device.lost.then(function(info: any) {
          console.warn("[gosx] WebGPU device lost:", info && info.message);
          // Journal the loss with a timestamp. A device that mounts healthy and
          // dies seconds later (observed on Firefox under GPU-memory pressure)
          // is indistinguishable from "never had WebGPU" in any single sample;
          // only an ordered timeline separates the two.
          renderTruth().record("device-lost", (info && info.reason ? info.reason + " " : "") + String(info && info.message || ""));
          s.lastDeviceLostInfo = {
            reason: (info && info.reason) || "",
            message: (info && info.message) || "",
          };
          s.initFailed = true;
          // Eagerly free every renderer-owned resource and logical cache. The
          // probe-based recovery path
          // (gosx:scene3d:webgpu-probe-ready → recoverSceneWebGPURenderer in
          // 20-scene-mount.js) creates a fresh renderer whose first render()
          // call rebuilds resources on the new device. dispose() shares this
          // idempotent path, so mount teardown after the loss is a safe no-op.
          dispose(s);
        }).catch(function() {});

        if (typeof rawDevice.addEventListener === "function") {
          rawDevice.addEventListener("uncapturederror", pipelineGuard.uncaptured);
        } else {
          rawDevice.onuncapturederror = pipelineGuard.uncaptured;
        }
        renderTruth().record("webgpu-device-ready", renderTruth().implementation(webGPUAdapterInfoSnapshot()));
//
        (configureWebGPUCanvas as any)(telemetryState, s.device);

        // Create bind group layouts.
        gpuRes.frameBindGroupLayout = wgpuCreateFrameBindGroupLayout(s.device);
        gpuRes._lfb = wgpuCreateFrameBindGroupLayout(s.device, "gosx-frame-lean");
        gpuRes.terrainFrameLayout = wgpuCreateFrameBindGroupLayout(s.device, "gosx-frame-terrain");
        gpuRes.materialBindGroupLayout = wgpuCreateMaterialBindGroupLayout(s.device, true);
        gpuRes._lmb = wgpuCreateMaterialBindGroupLayout(s.device, true, 6);
        const mkPL = (...bindGroupLayouts: any[]) => s.device.createPipelineLayout({ bindGroupLayouts });
        const ros = { buffer: { type: "read-only-storage" } }, st = { buffer: { type: "storage" } };
        meshState.elioSkinBindGroupLayout = wgpuBGL(s.device, "gosx-elio-skin-lbs", [[ros, 4], [ros, 4], [st, 4]]);
        meshState.computedMorphBindGroupLayout = wgpuBGL(s.device, "gosx-computed-morph", [[ros, 4], [ros, 4], [st, 4], [st, 4], [st, 4], [_uB, 4]]);
        waterState._frameBindGroupLayout = gpuRes.frameBindGroupLayout;
        drawState.pointsBindGroupLayout = wgpuCreatePointsBindGroupLayout(s.device);
        drawState.pointsUniformBindGroupLayout = wgpuCreatePointsUniformBindGroupLayout(s.device);
        drawState.pointsAuthoredUserUniformBGL = wgpuBGL(s.device, "gosx-points-authored-user", [[_uB, 3]]);
        drawState.pointsAuthoredVertexPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, drawState.pointsAuthoredUserUniformBGL, drawState.pointsUniformBindGroupLayout);
        drawState.pointsAuthoredStoragePipelineLayout = mkPL(gpuRes.frameBindGroupLayout, drawState.pointsAuthoredUserUniformBGL, drawState.pointsBindGroupLayout);
        pipeState.shadowBindGroupLayout = wgpuCreateShadowBindGroupLayout(s.device);
        pipeState.pbrPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout);
        pipeState._lpL = mkPL(gpuRes._lfb, gpuRes._lmb);
        pipeState.elioSkinPipelineLayout = mkPL(meshState.elioSkinBindGroupLayout);
        pipeState.computedMorphPipelineLayout = mkPL(meshState.computedMorphBindGroupLayout);
        pipeState.pointsPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, drawState.pointsBindGroupLayout);
        pipeState.pointsVertexPipelineLayout = mkPL(gpuRes.frameBindGroupLayout, gpuRes.materialBindGroupLayout, drawState.pointsUniformBindGroupLayout);

        wgpuInstallLazyShaderModules(pipeState, s);

        const bu = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
        const mkBuf = (size: number, usage: number = bu, label?: string) => s.device.createBuffer(label ? { label, size, usage } : { size, usage });
        gpuRes.frameUniformBuffer = mkBuf(256);
        gpuRes.lightStorageBuffer = mkBuf(uniformState._lightCapacity * SCENE_WEBGPU_LIGHT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, "gosx-lights");
        gpuRes.fogUniformBuffer = mkBuf(32); gpuRes.envUniformBuffer = mkBuf(SCENE_WEBGPU_PROBE_BUFFER_BYTES);
        gpuRes.shadowUniformBuffer = mkBuf(SCENE_WEBGPU_SHADOW_UNIFORM_BYTES);
        gpuRes.dummyShadowAtlasUniformBuffer = mkBuf(6672);
        drawState.shadowFrameBufferStride = Math.max(256, Math.floor(sceneNumber(s.device?.limits?.minUniformBufferOffsetAlignment, 256)));
        drawState.shadowFrameBufferCapacity = 1;
        drawState.shadowFrameBuffer = mkBuf(drawState.shadowFrameBufferStride);

        const lin = (addressModeU: string, addressModeV: string = addressModeU) => s.device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU, addressModeV });
        gpuRes.linearSampler = lin("clamp-to-edge");
        gpuRes.comparisonSampler = s.device.createSampler({ compare: "less", magFilter: "linear", minFilter: "linear" });
        gpuRes.envMapSampler = lin("repeat", "clamp-to-edge");
        const dummyShadowTexture = s.device.createTexture({ size: [1, 1, 1], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
        s.startupTextures.push(dummyShadowTexture);
        gpuRes.dummyShadowView = dummyShadowTexture.createView(); gpuRes.dummyShadowArrayView = dummyShadowTexture.createView({ dimension: "2d-array" });
        var initEncoder = s.device.createCommandEncoder();
        initEncoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: gpuRes.dummyShadowView, depthLoadOp: "clear", depthClearValue: 1.0, depthStoreOp: "store" } }).end();
        s.device.queue.submit([initEncoder.finish()]);
        const placeholderTexture = s.device.createTexture({ size: [1, 1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        s.startupTextures.push(placeholderTexture);
        s.device.queue.writeTexture({ texture: placeholderTexture }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1, 1]);
        gpuRes.placeholderView = placeholderTexture.createView();
        const placeholderCubeTexture = wgpuCreatePlaceholderCubeTexture(s.device);
        s.startupTextures.push(placeholderCubeTexture);
        gpuRes.placeholderCubeView = placeholderCubeTexture.createView({ dimension: "cube" }); gpuRes.placeholderCubeArrayView = placeholderCubeTexture.createView({ dimension: "cube-array" });
      } catch (err) {
        // Synchronous GPU resource setup failed — the probe said the
        // device was good, but something in the texture/buffer/shader
        // creation path failed anyway. Mark the renderer broken so
        // render() no-ops. The canvas is tainted at this point (we
        // already called getContext("webgpu") above), so the mount
        // code can't fall back to WebGL — but at least we log loudly
        // and stop doing broken work.
        s.initError = String(err && (err.message || err) || "unknown error");
        console.warn("[gosx] WebGPU sync init failed:", err);
        s.initFailed = true;
      }
    })();

    selenaState.textureContext = {
      device: s.device, textureCache: gpuRes.textureCache, iblResources: uniformState.iblResources, placeholderCubeView: gpuRes.placeholderCubeView, placeholderView: gpuRes.placeholderView,
      envMapSampler: gpuRes.envMapSampler, linearSampler: gpuRes.linearSampler, liveView: function(m: any, t: any) { return sceneSelenaLiveTextureView(selenaState, m, t); }, url: wgpuSceneSelenaTextureURL, frame: selenaState.frame,
    };

    // Water RENDER passes route through generic Selena WebGPU render/post paths; feedback compute kernels are out of scope.


    // -----------------------------------------------------------------------
    // drawComputeParticlePasses draws hard systems in the main pass, then soft
    // systems in the read-only depth continuation pass when any exist.
    function drawComputeParticlePasses(encoder: any, pass: any, descriptor: any, frameGroup: any, records: any[], environment: any, timeSeconds: number, depthView: any) {
      var soft = s.softParticles.plan(records, depthView);
      var cpStats = drawComputeParticleEntries(drawState, s.device, pass, soft ? s.softParticles.hard(records) : records, environment, timeSeconds);
      Object.assign(telemetryState.frameStats, cpStats);
      wgpuRecordComputeParticlePass(telemetryState, cpStats);
      if (!soft) return pass;
      pass = s.softParticles.beginPass(encoder, pass, descriptor);
      pass.setBindGroup(0, frameGroup);
      wgpuSoftParticleMergeStats(telemetryState.frameStats, s.softParticles.draw(pass, records, environment, timeSeconds, depthView));
      wgpuRecordPass(telemetryState, "soft-particles");
      return pass;
    }
    if (s.initFailed && !pipelineGuard.coreError && !pipelineGuard.pending) return sceneWebGPUFactoryFailure(canvas, "init-failed: " + s.initError);

    var textureVariantTokens = [];
    try {
      if (typeof window !== "undefined" && typeof window.__gosx_scene3d_texture_tokens === "function") {
        textureVariantTokens = window.__gosx_scene3d_texture_tokens(
          "webgpu",
          s.device && s.device.features ? Array.from(s.device.features) : []
        );
      }
    } catch (_textureVariantError) {
      textureVariantTokens = [];
    }
    s.textureVariantContext = {
      backend: "webgpu",
      // wgpuUploadKTX2Texture is this renderer's concrete upload path. The
      // reader/parser module may load later with glTF, so construction must not
      // freeze a false result from a page-global readiness gate.
      uploadReady: typeof wgpuUploadKTX2Texture === "function",
      tokens: Array.isArray(textureVariantTokens) ? textureVariantTokens.slice().sort() : [],
    };


    return {
      kind: "webgpu",
      type: "webgpu",
      supportsRetainedGeometry: true,
      supportsBundle: supportsBundle,
      prepareCrowdAtlas: function(atlas: any, ownsRenderer?: () => boolean) { return webGPUPrepareCrowdAtlas(s, atlas, ownsRenderer); },
      prepareCrowdMotionShaders: function() { return webGPUActiveCrowdHost(s, s.device).prepareCrowdMotionShaders(); }, texturePreparation: { generation: gpuRes.textureCache["_gosxGeneration"], load: (url: any, descriptor: any, role: any, colorSpace: any, retryFailed = false) => wgpuLoadTexture(s.device, url, gpuRes.textureCache, descriptor, role, colorSpace, retryFailed) },
      queuePick: function(x: any, y: any, width: any, height: any, callback: any) { return queuePick(drawState, s.device, x, y, width, height, callback); },
      setLifecycle: function(state: any) { return wgpuSetLifecycle(s, state); },
      pollPerformanceSample: function() { return pollPerformanceSample(timingState, s.device); },
      getPerformanceTimingStatus: function() { return getPerformanceTimingStatus(timingState, s.device); },
      getFrameTiming: function() { return getFrameTiming(timingState, s.device, s.lastDeviceLostInfo); },
      diagnostics: function() { return diagnostics(s); }, iblStatus: function() { return wgpuIBLStatus(s); },
      textureReadiness: function() { return wgpuTextureReadiness(gpuRes.textureCache); }, getFrameProgress: function() { return telemetryState.webGPUFrameProof; }, onFrameCapacity: function(resume: () => void) { wgpuOnFrameCapacity(telemetryState, resume); }, recordBackpressure: function() { wgpuRecordBackpressure(telemetryState); }, shaderPrograms: function() { return { total: pipelineGuard.created, pending: pipelineGuard.pending, failed: pipelineGuard.failures.length, shaders: pipelineGuard.shadersCreated, pipelines: pipelineGuard.pipelinesCreated }; },
      startTextureRefinements: function() { wgpuStartTextureRefinements(gpuRes.textureCache._gosxGeneration); },
      render: pipelineGuard.wrapFrame(function(bundle: any, viewport: any, frameMeta: any) { return render(s, bundle, viewport, frameMeta); }, function() { wgpuFinishWrappedFrame(s); }),
      getFailureReason: function() { return sceneWebGPUFailureReason(s); },
      dispose: function() { return dispose(s); },
      disablePostProcessing: function() { return disablePostProcessing(s); },
      enablePostProcessing: function() { return enablePostProcessing(s); },
      textureVariantContext: s.textureVariantContext,
    };
  }

  function sceneWebGPUCommandSequence(bundle: any, viewport: any, previousPrepared?: any) {
    return scenePreparedCommandSequence(prepareScene(bundle || {}, bundle && bundle.camera || {}, viewport || {}, previousPrepared || null));
  }

  // -----------------------------------------------------------------------
  // Integration
  // -----------------------------------------------------------------------

  // Probe/fallback dispatch lives in the main scene3d bundle; this chunk publishes its renderer API.
  function sceneWebGPUAvailable() {
    var probe = _externalProbe();
    return probe.ready && probe.adapter !== false && probe.adapter !== null;
  }

  function sceneWebGPUUsesSharedMeshStreams(obj: any) { return obj && !obj.directVertices; }

  // KTX2 variants stay gated by the active uploader; PNG/JPEG remains fallback.
  if (typeof window !== "undefined") {
    window.__gosx_scene3d_ktx2_texture_loader = wgpuUploadKTX2Texture;
  }
  // JSON signatures still include every material field; snapshots skip repeat descriptor walks.
  var materialCacheFields = "kind materialKind color roughness metalness emissive opacity clearcoat clearcoatRoughness clearcoatNormalScale sheen sheenColor sheenRoughness transmission dispersion iridescence iridescenceIOR iridescenceThicknessMin iridescenceThicknessMax anisotropy anisotropyRotation unlit normalUVScale ior alphaCutoff specularIntensity specularColor normalScale occlusionStrength emissiveColor rimPower rimStrength rimColor specularAA thickness attenuationDistance attenuationColor texture normalMap roughnessMap metalnessMap emissiveMap occlusionMap specularIntensityMap specularColorMap thicknessMap clearcoatRoughnessMap clearcoatNormalMap sheenColorMap sheenRoughnessMap iridescenceThicknessMap anisotropyMap transmissionMap textureDescriptors blendMode renderPass revision version".split(" ");
  // Ordered private snapshots avoid stringify work while detecting edits.
  function webGPUTextureDescriptorSnapshot(value: any, previous: any) {
    function plain(object: any) {
      if (!object || typeof object !== "object") return false;
      var proto = Object.getPrototypeOf(object); if (proto !== null && proto !== Object.prototype || "toJSON" in object) return false;
      for (var key in object) if (!Object.prototype.hasOwnProperty.call(object, key)) return false; return true;
    }
    function matches(object: any, keys: any[], values: any[]) {
      if (!plain(object)) return false; var index = 0;
      for (var key in object) {
        if (!Object.prototype.hasOwnProperty.call(object, key) || index >= keys.length || key !== keys[index]) return false;
        var item = object[key]; if (item !== null && typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean" || !Object.is(item, values[index++])) return false;
      }
      return index === keys.length;
    }
    if (!plain(value)) return null;
    if (previous && previous.kind === 3) {
      var index = 0, equal = true;
      for (var key in value) {
        var descriptor = value[key], saved = previous.descriptors[index];
        if (!Object.prototype.hasOwnProperty.call(value, key) || index >= previous.keys.length || key !== previous.keys[index] || !saved || !matches(descriptor, saved.keys, saved.values)) { equal = false; break; }
        index++;
      }
      if (equal && index === previous.keys.length) return previous;
    }
    var keys = Object.keys(value), descriptors = new Array(keys.length);
    for (var i = 0; i < keys.length; i++) {
      var descriptor = value[keys[i]]; if (!plain(descriptor)) return null;
      var fieldKeys = Object.keys(descriptor), fieldValues = new Array(fieldKeys.length);
      for (var j = 0; j < fieldKeys.length; j++) { var item = descriptor[fieldKeys[j]];
        if (item !== null && typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") return null; fieldValues[j] = item;
      }
      descriptors[i] = { keys: fieldKeys, values: fieldValues };
    }
    return { kind: 3, keys: keys, descriptors: descriptors };
  }
  var webGPUSignatureReads = new WeakMap();
  function webGPUIsPrimitiveMaterialVector(value: any) {
    if (!Array.isArray(value) || value.length > 8 || Object.getPrototypeOf(value) !== Array.prototype || "toJSON" in value) return false;
    for (var i = 0; i < value.length; i++) {
      var item = value[i];
      if (item !== null && (typeof item === "object" || typeof item === "function")) return false;
    }
    return true;
  }
  function webGPUPrimitiveMaterialVectorEqual(value: any[], snapshot: any) {
    if (!snapshot || snapshot.kind !== 1 || value.length !== snapshot.values.length) return false;
    for (var i = 0; i < value.length; i++) if (!Object.is(value[i], snapshot.values[i])) return false;
    return true;
  }
  function webGPUMaterialFieldSnapshot(name: string, value: any, previous: any) {
    if (value === null || typeof value !== "object") return value;
    if (name === "textureDescriptors") {
      var descriptors = webGPUTextureDescriptorSnapshot(value, previous && previous.kind === 3 ? previous : null);
      if (descriptors) return descriptors;
    }
    if (webGPUIsPrimitiveMaterialVector(value)) {
      if (webGPUPrimitiveMaterialVectorEqual(value, previous)) return previous;
      var components = new Array(value.length);
      for (var i = 0; i < value.length; i++) components[i] = value[i];
      return { kind: 1, values: components };
    }
    var serialized = JSON.stringify(value);
    return previous && previous.kind === 2 && Object.is(serialized, previous.value) ? previous : { kind: 2, value: serialized };
  }
  function webGPUMaterialSignature(material: any): string {
    var counters = window.__gosx_scene3d_counters;
    var mat = material || {}, last = material && typeof material === "object" ? webGPUSignatureReads.get(material) : undefined;
    var values = last && last.values.length === materialCacheFields.length ? null : new Array(materialCacheFields.length), same = Boolean(last && values === null);
    for (var i = 0; i < materialCacheFields.length; i++) {
      var field = materialCacheFields[i], previous = last && last.values[i];
      var snapshot = webGPUMaterialFieldSnapshot(field, mat[field], previous);
      if (same && Object.is(snapshot, previous)) continue;
      if (same) { same = false; values = last.values.slice(0, i); }
      values[i] = snapshot;
    }
    if (same) return last.signature;
    if (counters) counters.materialSignatures = (counters.materialSignatures || 0) + 1;
    var signature = JSON.stringify(materialCacheFields.map(function (field: string) { return mat[field]; }));
    if (material && typeof material === "object") webGPUSignatureReads.set(material, { values: values, signature: signature });
    return signature;
  }

  function webGPUPrepareMaterialFrame(materialFrame: any, device: any, bundle: any, epoch: number, createBuffer: any, buffers: Set<any>) {
    materialFrame.epoch = epoch;
    var objects = Array.isArray(bundle.meshObjects) ? bundle.meshObjects : [];
    var alignment = Math.max(16, sceneNumber(device.limits && device.limits.minUniformBufferOffsetAlignment, 256));
    materialFrame.stride = Math.ceil(SCENE_WEBGPU_CUTAWAY_SLOT_BYTES / alignment) * alignment;
    var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
    var scan = webGPUMaterialFrameObjectScan(objects, materials);
    var resized = webGPUMaterialFrameEnsureBuffer(materialFrame, device, createBuffer, buffers, scan.required);
    var slotIndex = 0;
    var cutState = materialFrame.cutState && materialFrame.cutState.length >= materialFrame.capacity
      ? materialFrame.cutState
      : (materialFrame.cutState = new Uint8Array(materialFrame.capacity));
    var dirtySlots = materialFrame.dirtySlots || (materialFrame.dirtySlots = []);
    var dirtyBytes = materialFrame.dirtyBytes || (materialFrame.dirtyBytes = []);
    var dirtyCount = 0;
    for (var i = 0; i < objects.length; i++) {
      var object = objects[i];
      if (!webGPUCutawayHasSlot(object)) continue;
      var matrix = object.retainedGeometry ? webGPUObjectModelMatrix(object) : null;
      var offset = ++slotIndex * materialFrame.stride;
      var slotKey = webGPUCutawayKey(object, matrix);
      if (slotKey) materialFrame.offsets.set(slotKey, offset);
      var changed = webGPUMaterialFrameWriteMatrix(materialFrame, matrix, offset, resized);
      var cutChanged = webGPUMaterialFrameWriteCutaway(materialFrame, object, offset, slotIndex, cutState);
      if (changed || cutChanged) { dirtySlots[dirtyCount] = slotIndex; dirtyBytes[dirtyCount++] = cutChanged || resized ? SCENE_WEBGPU_CUTAWAY_SLOT_BYTES : 64; }
    }
    wgpuWriteDirtyRuns(device, materialFrame.buffer, materialFrame.data, materialFrame.stride, dirtySlots, dirtyBytes, dirtyCount, true);
    webGPUMaterialFrameRefreshSignatures(materialFrame, materials, scan.missingMaterial);
  }
  function webGPUMaterialFrameObjectScan(objects: any, materials: any): any {
    var required = 1, missingMaterial = false;
    for (var oi = 0; oi < objects.length; oi++) {
      if (webGPUCutawayHasSlot(objects[oi])) required++;
      if (objects[oi] && !materials[objects[oi].materialIndex]) missingMaterial = true;
    }
    return { required: required, missingMaterial: missingMaterial };
  }
  function webGPUMaterialFrameEnsureBuffer(materialFrame: any, device: any, createBuffer: any, buffers: Set<any>, required: number): boolean {
    var resized = !materialFrame.buffer || required > materialFrame.capacity;
    if (!resized) return false;
    var capacity = Math.max(1, materialFrame.capacity);
    while (capacity < required) capacity *= 2;
    if (materialFrame.buffer) {
      buffers.delete(materialFrame.buffer);
      destroyRendererGPUResource(materialFrame.buffer);
    }
    materialFrame.capacity = capacity;
    materialFrame.buffer = createBuffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      capacity * materialFrame.stride);
    materialFrame.data = new Float32Array(capacity * materialFrame.stride / 4);
    materialFrame.words = new Uint32Array(materialFrame.data.buffer);
    materialFrame.cutState = new Uint8Array(capacity);
    for (var mi = 0; mi < 16; mi++) materialFrame.data[mi] = mi % 5 === 0 ? 1 : 0;
    device.queue.writeBuffer(materialFrame.buffer, 0, materialFrame.data.subarray(0, 16));
    return true;
  }
  function webGPUMaterialFrameWriteMatrix(materialFrame: any, matrix: any, offset: number, resized: boolean): boolean {
    var changed = resized;
    // Object.is distinguishes -0 from 0; re-reading catches in-place
    // edits to a retained Float32Array matrix.
    var column = 0;
    if (!resized && matrix instanceof Float32Array) {
      for (; column < 16; column++) {
        var value = matrix[column];
        if (!Number.isFinite(value) || !Object.is(value, materialFrame.data[offset / 4 + column])) break;
      }
    }
    for (; column < 16; column++) {
      var index = offset / 4 + column, before = materialFrame.words[index];
      materialFrame.data[index] = matrix
        ? webGPUFiniteOr(matrix[column], column % 5 === 0 ? 1 : 0) : (column % 5 === 0 ? 1 : 0);
      // Compare stored float32 bits, including the rounding of wire numbers.
      if (materialFrame.words[index] !== before) changed = true;
    }
    return changed;
  }
  function webGPUMaterialFrameWriteCutaway(materialFrame: any, object: any, offset: number, slotIndex: number, cutState: any): boolean {
    var cutChanged = false;
    // Physical slots are reused between objects, so a previously cut slot
    // must be cleared when its new object is uncut. An uncut slot with no
    // previous cut is already zero in the buffer and needs no cutaway write;
    // a changed matrix still uploads via `changed` below.
    if (object.cut || cutState[slotIndex]) {
      cutChanged = webGPUCutawayWrite(materialFrame, offset, object.cut);
      cutState[slotIndex] = object.cut ? 1 : 0;
    }
    return cutChanged;
  }
  function webGPUMaterialFrameRefreshSignatures(materialFrame: any, materials: any, missingMaterial: boolean) {
    var signatures = materialFrame.signatures, epoch = materialFrame.epoch;
    signatures.length = materials.length + (missingMaterial ? 1 : 0);
    var groups = materialFrame.groups ||= []; groups.length = signatures.length;
    var groupKeys = materialFrame.groupKeys ||= new Map();
    for (var index = 0; index < signatures.length; index++) {
      var signature = signatures[index] = webGPUMaterialSignature(materials[index]);
      var group = groups[index] || (groups[index] = []); group.length = 0;
      var keys = groupKeys.get(signature);
      if (!keys) { // Keep resource keys stable without constructing compound strings during roster churn.
        keys = { epoch: -1, slots: [{}, {}, {}, {}] }; groupKeys.set(signature, keys);
      }
      if (keys.epoch === epoch) continue;
      keys.epoch = epoch;
      for (var slot = 0; slot < 4; slot++) {
        var record = materialFrame.resources.get(keys.slots[slot]);
        if (record) record.seenEpoch = epoch;
      }
    }
  }
  function webGPUSweepMaterialFrame(materialFrame: any, buffers: Set<any>) {
    materialFrame.resources.forEach(function(record: any, key: any) {
      if (record.seenEpoch === materialFrame.epoch) return;
      for (var slot of ["_gosxWGPUMaterialUniform", "_gosxWGPUMaterialShadowUniform"]) { var b = record.owner[slot]; if (b) { buffers.delete(b); destroyRendererGPUResource(b); } }
      materialFrame.resources.delete(key);
    });
    materialFrame.groupKeys?.forEach((record: any, signature: string) => { if (record.epoch !== materialFrame.epoch) materialFrame.groupKeys.delete(signature); });
  }
  function webGPUFrameMaterialGroup(materialFrame: any, index: number, material: any, receiveShadow: boolean, lean: boolean, createGroup: any): any {
    var slot = (receiveShadow ? 1 : 0) + (lean ? 2 : 0), groups = materialFrame.groups[index] || (materialFrame.groups[index] = []);
    if (groups[slot]) return groups[slot];
    var signature = materialFrame.signatures[index] || webGPUMaterialSignature(material), cachedKeys = materialFrame.groupKeys?.get(signature);
    var key = cachedKeys ? cachedKeys.slots[slot] : signature + ":" + slot, record = materialFrame.resources.get(key);
    if (!record) { record = { owner: {}, bg: null, textureRevision: -1, modelBuffer: null, seenEpoch: materialFrame.epoch }; materialFrame.resources.set(key, record); }
    record.seenEpoch = materialFrame.epoch;
    if (!record.bg || record.textureRevision !== materialFrame.textureRevision || record.modelBuffer !== materialFrame.buffer) {
      wgpuPackPBRMaterialExtra(materialFrame.uniformState, material); record.bg = createGroup(material, receiveShadow, record.owner); wgpuPackPBRMaterialExtra(materialFrame.uniformState, null);
      record.textureRevision = materialFrame.textureRevision; record.modelBuffer = materialFrame.buffer;
    }
    return groups[slot] = record.bg;
  }
  function wgpuTrim(s: any) { return typeof s === "string" ? s.trim() : ""; }
  function sceneWebGPUIsSelenaMaterial(material: any) { return Boolean(material && material.shaderBackend === "selena" && sceneSelenaMaterialLayout(material) && !sceneWebGPUSelenaSurfaceHook(material) && (wgpuTrim(material.customVertexWGSL) || wgpuTrim(material.customFragmentWGSL))); }
  function webGPUCustomMaterialStats(materials: any) {
    var stats = { customMaterialFallbacks: 0, customWGSLFallbacks: 0, customUniformFallbacks: 0 }, source = Array.isArray(materials) ? materials : [];
    for (var i = 0; i < source.length; i++) {
      var material = source[i] || {};
      if (sceneWebGPUIsSelenaMaterial(material) || sceneWebGPUSelenaSurfaceHook(material)) continue;
      var hasWGSL = wgpuTrim(material.customVertexWGSL) || wgpuTrim(material.customFragmentWGSL);
      var hasCustomUniforms = material.customUniforms && typeof material.customUniforms === "object" && Object.keys(material.customUniforms).length > 0;
      if (!hasWGSL && !hasCustomUniforms) continue;
      stats.customMaterialFallbacks += 1; if (hasWGSL) stats.customWGSLFallbacks += 1; if (hasCustomUniforms) stats.customUniformFallbacks += 1;
    }
    return stats;
  }
  function wgpuSyncElioSceneGraphs(s: any, encoder: any, bundle: any, cam: any, time: number, frameMeta: any, selenaState: any, disposeOnly: boolean) {
    if (disposeOnly) { if (s.oceanResources) s.oceanResources._gosxElioLastTime = null; window.__gosx_elio_graph?.syncSceneGraphs?.(s.oceanResources, null, "webgpu", null, null, true); if (selenaState) selenaState.elioExports = null; return; }
    window.__gosx_scene3d_ocean_fft_api?.frame(s.oceanResources, { device: s.device, encoder: encoder, environment: bundle.environment, camera: cam, time: time, tier: frameMeta?.oceanTier, create: wgpuCreateValidatedPipeline, validation: wgpuPipelineValidation, guard: s.pipelineGuard });
    const prev = s.oceanResources && s.oceanResources._gosxElioLastTime, clock = typeof prev === "number" ? Math.max(0, time - prev) : 0, dt = Math.min(0.25, clock);
    if (s.oceanResources) s.oceanResources._gosxElioLastTime = time;
    const nodePose = (id: string) => (window as any).__gosx_scene3d_node_poses?.[id] || null;
    const custom = window.__gosx_elio_graph?.syncSceneGraphs?.(s.oceanResources, bundle.computeGraphs, "webgpu", { device: s.device, create: wgpuCreateValidatedPipeline, validation: wgpuPipelineValidation, guard: s.pipelineGuard, nodePose }, { encoder, time, dt, accumulateDt: clock, cameraX: cam ? Number(cam.x) || 0 : 0, cameraY: cam ? Number(cam.y) || 0 : 0, cameraZ: cam ? Number(cam.z) || 0 : 0, nodePose, computeBudgetScale: typeof bundle?.computeBudgetScale === "number" ? bundle.computeBudgetScale : 1 });
    selenaState.elioExports = Object.assign(Object.create(null), custom || {}, s.oceanResources?.fft?.exports?.() ? { ocean: s.oceanResources.fft.exports() } : {});
  }
  function wgpuCloneRenderPassDescriptor(d: any) { return { ...d, colorAttachments: d.colorAttachments.map((c: any) => ({ ...c })), depthStencilAttachment: { ...d.depthStencilAttachment } }; }
  function wgpuInstallLazyShaderModules(pipeState: any, s: any) {
    const mk = (fn: () => any) => { var v: any = null; return { configurable: true, enumerable: true, get: () => v || (v = fn()), set: (x: any) => { v = x; } }; };
    const sm = (l: string, c: string) => mk(() => s.device.createShaderModule({ label: l, code: c }));
    pipeState.pbrUnshadowedFragmentModule = pipeState._lpu = null;
    Object.defineProperties(pipeState, {
      _lpS: mk(() => wgpuLeanPBRFragmentWGSL(WGSL_PBR_FRAGMENT)), _lpM: mk(() => s.device.createShaderModule({ label: "pbr-frag-lean", code: pipeState._lpS })), _nrM: mk(() => pipeState._lpM),
      pbrVertexModule: sm("pbr-vert", WGSL_PBR_VERTEX), pbrInstancedVertexModule: sm("pbr-instanced-vert", WGSL_PBR_INSTANCED_VERTEX), pbrInstancedCullVertexModule: sm("pbr-instanced-cull-vert", WGSL_PBR_INSTANCED_CULL_VERTEX), pbrFragmentModule: sm("pbr-frag", WGSL_PBR_FRAGMENT),
      shadowVertexModule: sm("shadow-vert", WGSL_SHADOW_VERTEX), shadowInstancedVertexModule: sm("shadow-instanced-vert", WGSL_SHADOW_INSTANCED_VERTEX), shadowFragmentModule: sm("shadow-frag", WGSL_SHADOW_FRAGMENT),
      sceneWorldColorVertexModule: sm("scene-world-color-vert", WGSL_SCENE_WORLD_COLOR_VERTEX), sceneClipColorVertexModule: sm("scene-clip-color-vert", WGSL_SCENE_CLIP_COLOR_VERTEX), sceneColorFragmentModule: sm("scene-color-frag", WGSL_SCENE_COLOR_FRAGMENT),
      surfaceVertexModule: sm("surface-vert", WGSL_SURFACE_VERTEX), surfaceFragmentModule: sm("surface-frag", WGSL_SURFACE_FRAGMENT), thickLineVertexModule: sm("thick-line-vert", WGSL_THICK_LINE_VERTEX), thickLineFragmentModule: sm("thick-line-frag", WGSL_THICK_LINE_FRAGMENT),
      pointsVertexModule: sm("points-vert", WGSL_POINTS_VERTEX), pointsInstancedVertexModule: sm("points-instanced-vert", WGSL_POINTS_INSTANCED_VERTEX), pointsFragmentModule: sm("points-frag", WGSL_POINTS_FRAGMENT),
    });
  }
  function wgpuOnFrameCapacity(telemetryState: any, resume: () => void) {
    var fp = telemetryState.webGPUFrameProof;
    if (!telemetryState.rendererResourcesDisposed && fp && fp.inFlight === 2) telemetryState.capacityResume = resume;
  }

  function wgpuRecordBackpressure(telemetryState: any) {
    var fp = telemetryState.webGPUFrameProof;
    if (fp) fp.busyTicks = (fp.busyTicks || 0) + 1;
  }

  function wgpuFinishWrappedFrame(s: any) { if (s.pipelineGuard.pending) s.warmPipelineKey = ""; endWebGPUErrorScope(s.telemetryState, s.device); }
  function wgpuTrackInFlight(telemetryState: any, device: any) {
    var q = device && device.queue, fp = telemetryState && telemetryState.webGPUFrameProof; if (!fp || !q || typeof q.onSubmittedWorkDone !== "function") return;
    fp.inFlight = (fp.inFlight || 0) + 1; const started = Date.now();
    if (typeof fp.inFlightAt === "number" && started - fp.inFlightAt > 25) fp.submissionGaps = (fp.submissionGaps || 0) + 1;
    fp.inFlightAt = started;
    var done = () => { fp.inFlight = Math.max(0, (fp.inFlight || 1) - 1); };
    try { Promise.resolve(q.onSubmittedWorkDone()).then(() => {
      fp.queueCompletionMS = Math.max(0, Date.now() - started);
      fp.queueCompletions = (fp.queueCompletions || 0) + 1;
      fp.queueTotalMS = (fp.queueTotalMS || 0) + fp.queueCompletionMS;
      if (fp.queueCompletionMS > 25) fp.slowCompletions = (fp.slowCompletions || 0) + 1;
      done();
      var resume = telemetryState.capacityResume; telemetryState.capacityResume = null;
      if (resume && !telemetryState.rendererResourcesDisposed && telemetryState.webGPUFrameProof === fp && fp.inFlight < 2) {
        try { Promise.resolve(resume()).catch(function(error) { console.error(error); }); } catch (error) { console.error(error); }
      }
    }, function() { done(); telemetryState.capacityResume = null; }); } catch (_e) { done(); telemetryState.capacityResume = null; }
  }
  function wgpuTrimTransientTargets(s: any) {
    if (!s || s.telemetryState?.rendererResourcesDisposed) return; var ps = s.pipeState;
    s.opaqueRuns = null;
    wgpuSafeDispose(() => s.postProcessor?.trimTargets?.()); wgpuSafeDispose(() => s.specularTarget?.dispose?.());
    for (const r of [ps.mainDepthTexture, ps.mainMSAATexture, ps.nrT, ps.nrD, ps.sssT, ps.albT]) destroyRendererGPUResource(r);
    ps.mainDepthTexture = ps.mainDepthView = ps.mainMSAATexture = ps.mainMSAAView = ps.nrT = ps.nrV = ps.nrD = ps.nrDV = ps.sssT = ps.sssV = ps.albT = ps.albV = null;
    ps.mainDepthWidth = ps.mainDepthHeight = ps.mainMSAAWidth = ps.mainMSAAHeight = ps.nrW = ps.nrH = 0;
  }
  function wgpuSetLifecycle(s: any, state: any) { if (state && state.trim) wgpuTrimTransientTargets(s); return sceneWebGPUWaterAPI()?.setLifecycle(s.waterState, state); }
  function wgpuFrameReady(s: any, drawState: any, pipelineGuard: any, bundle: any, postEffects: any[], hasLazy: boolean, hasPoints: boolean, startPipeCount: number): boolean {
    const env = bundle.environment;
    let sk = 0;
    for (const f of [hasLazy, webGPUCrowdHost(drawState, s.device).present(bundle), bundle.deformables?.length, env?.sky, env?.ocean, env?.clouds, env?.terrain, env && (env.autoExposure || wgpuEnvUsesHDR(env) || wgpuLazyFlag(env.vsm) || wgpuLazyFlag(env.visBuffer)), postEffects.some((e: any) => e.kind === SCENE_POST_CUSTOM_POST || e.kind === "taa" || e.kind === "wboit" || wgpuIsVolumetricEffect(e))]) sk = sk * 2 + (f ? 1 : 0);
    pipelineGuard._lazyNext = sk;
    const warmed = Boolean(s.preparedPipelineKey && s.warmPipelineKey === s.preparedPipelineKey);
    return (!sk || (warmed && pipelineGuard._lazySettledCount === startPipeCount && pipelineGuard._lazySettledKey === sk && s.initialPipelinesReady === true)) && (!(hasPoints || (bundle.materials || []).some(sceneWebGPUIsSelenaMaterial)) || warmed);
  }
  function wgpuFrameSettled(g: any, n: number): void { g._lazySettledCount = (!g.pending && g.pipelinesCreated === n) ? n : -1; g._lazySettledKey = g._lazySettledCount >= 0 ? g._lazyNext : -1; }
