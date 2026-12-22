// Inspector reads the frame's actual attachments after compositing. Only
// the presentation view changes. Temporal history and pass inputs stay intact.
function wgpuInspectorShader(kind: string) {
  const depth = kind.startsWith("texture_depth");
  const ids = kind.endsWith("<u32>"); // the visibility buffer: meshlet in r and g, triangle in b
  const inspect = depth ? `
    if (cfg.z == 0.0) { return vec4f(vec3f(v), 1); }
    let d = cfg.x / max(cfg.y - v * (cfg.y - cfg.x), 1e-7);
    let z = select(1.0 + log2(max(d, 1e-7)) / log2(cfg.y / cfg.x), v, cfg.z == 2.0);
    return vec4f(vec3f(1.0 - z), 1);` : ids ? `
    let cluster = v.x | (v.y << 16u);
    if (cluster == 0xffffffffu) { return vec4f(0,0,0,1); }
    let hash = (cluster + 1u) * 2654435769u ^ select(0u, v.z * 2246822519u, cfg.z == 6.0);
    return vec4f(vec3f(vec3u(hash, hash >> 8u, hash >> 16u) & vec3u(255u)) / 255.0, 1);` : `
    if (cfg.z == 3.0) { return vec4f(vec3f(v.a), 1); }
    if (cfg.z == 4.0) { return vec4f(vec3f(v.r), 1); }
    if (cfg.z == 5.0) { return vec4f(pow(max(v.rgb, vec3f(0)), vec3f(1.0/2.2)), 1); }
    return vec4f(v.rgb, 1);`;
  return `
    @group(0) @binding(0) var src: ${kind};
    @group(0) @binding(1) var<uniform> cfg: vec4f;
    struct Vertex { @builtin(position) clip: vec4f, @location(0) uv: vec2f }
    @vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return Vertex(vec4f(p * 2.0 - 1.0, 0, 1), vec2f(p.x, 1.0 - p.y));
    }
    @fragment fn fs(in: Vertex) -> @location(0) vec4f {
      let size = textureDimensions(src);
      let coord = min(vec2u(in.uv * vec2f(size)), size - vec2u(1u));
      let v = textureLoad(src, coord, 0);
      ${inspect}
    }`;
}

function wgpuInspectorSource(s: any, f: any, key: string) {
  switch (key) {
    case "meshlets": case "triangles": return f.vis?.visView;
    case "ddgi": return f.irradianceView;
    case "normal": case "rough": return f.normalRoughnessView;
    case "sss": return f.sssMaskView;
    case "albedo": return f.diffuseAlbedoView;
    case "depth": return f.depthView;
    case "atlas": return s.shadowAtlasBinding?.renderView();
    case "vsm": return wgpuLazyFlag(f.bundle.environment?.vsm) && wgpuLazyGlobal("vsm_wgpu_api")?.getBindings?.(s)?.vsmPhysicalPoolView;
    default: return s.drawState.shadowSlots[0]?.layerViews?.[Number(key.slice(1))];
  }
}

function wgpuInspectBuffer(s: any, encoder: any, f: any, target: any) {
  const control = f.meta.inspectBuffer, key = control.view;
  const source = wgpuInspectorSource(s, f, key);
  if (!source) return control.report("Buffer unavailable this frame. Showing final color.");
  const kind = key === "meshlets" || key === "triangles" ? (f.samples > 1 ? "texture_multisampled_2d<u32>" : "texture_2d<u32>") :
    key === "depth" && f.samples > 1 ? "texture_depth_multisampled_2d" :
    key === "depth" || key === "atlas" || key === "vsm" || key[0] === "c" ? "texture_depth_2d" : "texture_2d<f32>";
  const device = s.device, label = "gosx-inspector";
  const state = s.inspectState ??= {
    pipelines: new Map(), groups: new WeakMap(), data: new Float32Array(4),
    buffer: device.createBuffer({ label, size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
  };
  if (!state.pipelines.has(kind)) {
    const module = device.createShaderModule({ label, code: wgpuInspectorShader(kind) });
    state.pipelines.set(kind, wgpuCreateValidatedPipeline(device, "render", {
      label, layout: "auto", vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format: s.presentationFormat }] },
    }));
  }
  const pipeline = wgpuRequirePipeline(state.pipelines.get(kind));
  let group = state.groups.get(source);
  if (!group) {
    group = device.createBindGroup({ label, layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: source }, { binding: 1, resource: { buffer: state.buffer } },
    ] });
    state.groups.set(source, group);
  }
  const data = state.data;
  data[0] = Math.max(1e-5, sceneNumber(f.cam.near, 0.05));
  data[1] = Math.max(data[0] * 1.001, sceneNumber(f.cam.far, 128));
  data[2] = wgpuInspectorMode(key, f.cam.kind === "orthographic");
  device.queue.writeBuffer(state.buffer, 0, data);
  const pass = encoder.beginRenderPass({ label, colorAttachments: [{ view: target, loadOp: "clear", storeOp: "store" }] });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.draw(3);
  pass.end();
  control.report("");
}

function wgpuInspectorMode(key: string, ortho: boolean) {
  switch (key) {
    case "depth": return ortho ? 2 : 1;
    case "rough": return 3;
    case "sss": return 4;
    case "albedo": case "ddgi": return 5;
    case "triangles": return 6;
    default: return 0;
  }
}
