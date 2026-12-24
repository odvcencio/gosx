  // indirect-instancing.ts — GPU-driven instancing for the Scene3D WebGPU renderer.
  //
  // With bundle.gpuDriven set, the WebGPU renderer hands every eligible opaque
  // InstancedMesh to one host made here. The host keeps all their instance
  // records in one storage buffer, culls every instance of a view with one
  // compute dispatch, and draws each mesh with drawIndirect from a list of
  // survivor indices that the vertex shader resolves to a record.
  //
  // Views and slots: every owned mesh has four survivor lists and four
  // indirect-args entries. Slot 0 is the camera (early phase when occlusion is
  // on), slot 1 the camera late phase, slots 2 and 3 the two shadow lights.
  //
  // The cull kernel comes from Elio's stdlib/gpudriven. The embedded WGSL
  // must match the checked-in golden. The WebGPU depth pyramid uses
  // workgroup reductions and preserves the layout read by that kernel.

  var SCENE_GPU_DRIVEN_CULL_WGSL = [
    "struct GDInstance {",
    "  model : mat4x4<f32>,",
    "  color : vec4<f32>,",
    "  meshIndex : u32,",
    "  pickId : u32,",
    "  _pad0 : u32,",
    "  _pad1 : u32,",
    "};",
    "",
    "struct GDMesh {",
    "  sphere : vec4<f32>,",
    "  firstInstance : u32,",
    "  instanceCount : u32,",
    "  argsBase : u32,",
    "  listBase : u32,",
    "  castShadow : u32,",
    "  vertexCount : u32,",
    "  _pad0 : u32,",
    "  _pad1 : u32,",
    "};",
    "",
    "struct GDView {",
    "  viewProj : mat4x4<f32>,",
    "  planes : array<vec4<f32>, 6>,",
    "  viewport : vec4<f32>,",
    "  eye : vec4<f32>,",
    "  params : vec4<f32>,",
    "  control : vec4<u32>,",
    "  hzbLevels : array<vec4<u32>, 16>,",
    "};",
    "",
    "@group(0) @binding(0) var<uniform> gdView : GDView;",
    "@group(0) @binding(1) var<storage, read> gdInstances : array<GDInstance>;",
    "@group(0) @binding(2) var<storage, read> gdMeshes : array<GDMesh>;",
    "@group(0) @binding(3) var<storage, read_write> gdArgs : array<atomic<u32>>;",
    "@group(0) @binding(4) var<storage, read_write> gdVisible : array<u32>;",
    "@group(0) @binding(5) var<storage, read_write> gdVisibility : array<u32>;",
    "@group(0) @binding(6) var<storage, read> gdHzb : array<f32>;",
    "",
    "@compute @workgroup_size(64)",
    "fn cull(@builtin(global_invocation_id) gid : vec3<u32>) {",
    "  let i = gid.x;",
    "  if ((i >= gdView.control.x)) {",
    "    return;",
    "  }",
    "  let phase = gdView.control.z;",
    "  let slot = gdView.control.y;",
    "  let rec = gdInstances[i];",
    "  let gm = gdMeshes[rec.meshIndex];",
    "  let m = rec.model;",
    "  let ls = gm.sphere;",
    "  let center = ((((m[0].xyz * ls.x) + (m[1].xyz * ls.y)) + (m[2].xyz * ls.z)) + m[3].xyz);",
    "  let c0 = m[0].xyz;",
    "  let c1 = m[1].xyz;",
    "  let c2 = m[2].xyz;",
    "  let l0 = dot(c0, c0);",
    "  let l1 = dot(c1, c1);",
    "  let l2 = dot(c2, c2);",
    "  let d01 = dot(c0, c1);",
    "  let d02 = dot(c0, c2);",
    "  let d12 = dot(c1, c2);",
    "  var scale2 = ((l0 + l1) + l2);",
    "  if (((d01 * d01) <= ((0.00000001 * l0) * l1))) {",
    "    if (((d02 * d02) <= ((0.00000001 * l0) * l2))) {",
    "      if (((d12 * d12) <= ((0.00000001 * l1) * l2))) {",
    "        scale2 = max(l0, max(l1, l2));",
    "      }",
    "    }",
    "  }",
    "  let scale = sqrt(scale2);",
    "  var radius = ls.w;",
    "  if ((scale > 0.0)) {",
    "    radius = (ls.w * scale);",
    "  }",
    "  var keep = true;",
    "  if ((phase == 2u)) {",
    "    if ((gm.castShadow == 0u)) {",
    "      keep = false;",
    "    }",
    "  }",
    "  for (var p : i32 = 0; (p < 6); p = (p + 1)) {",
    "    let plane = gdView.planes[p];",
    "    if (((dot(plane.xyz, center) + plane.w) < -radius)) {",
    "      keep = false;",
    "      break;",
    "    }",
    "  }",
    "  if ((phase < 2u)) {",
    "    if (keep) {",
    "      if ((gdView.eye.w > 0.0)) {",
    "        if (((distance(center, gdView.eye.xyz) - radius) > gdView.eye.w)) {",
    "          keep = false;",
    "        }",
    "      }",
    "    }",
    "    var testRect = false;",
    "    if (keep) {",
    "      if ((gdView.params.x > 0.0)) {",
    "        testRect = true;",
    "      }",
    "      if ((phase == 1u)) {",
    "        if ((gdView.control.w > 0u)) {",
    "          testRect = true;",
    "        }",
    "      }",
    "    }",
    "    if (testRect) {",
    "      let vp = gdView.viewProj;",
    "      var behind = false;",
    "      var firstCorner = true;",
    "      var minX = 0.0;",
    "      var minY = 0.0;",
    "      var maxX = 0.0;",
    "      var maxY = 0.0;",
    "      var minZ = 0.0;",
    "      for (var c : u32 = 0u; (c < 8u); c = (c + 1u)) {",
    "        var sx = -1.0;",
    "        if (((c % 2u) == 1u)) {",
    "          sx = 1.0;",
    "        }",
    "        var sy = -1.0;",
    "        if ((((c / 2u) % 2u) == 1u)) {",
    "          sy = 1.0;",
    "        }",
    "        var sz = -1.0;",
    "        if ((((c / 4u) % 2u) == 1u)) {",
    "          sz = 1.0;",
    "        }",
    "        let clip = ((((vp[0] * (center.x + (sx * radius))) + (vp[1] * (center.y + (sy * radius)))) + (vp[2] * (center.z + (sz * radius)))) + vp[3]);",
    "        if ((clip.w <= 0.0001)) {",
    "          behind = true;",
    "        } else {",
    "          let nx = (clip.x / clip.w);",
    "          let ny = (clip.y / clip.w);",
    "          let nz = (clip.z / clip.w);",
    "          if (firstCorner) {",
    "            minX = nx;",
    "            maxX = nx;",
    "            minY = ny;",
    "            maxY = ny;",
    "            minZ = nz;",
    "            firstCorner = false;",
    "          } else {",
    "            minX = min(minX, nx);",
    "            maxX = max(maxX, nx);",
    "            minY = min(minY, ny);",
    "            maxY = max(maxY, ny);",
    "            minZ = min(minZ, nz);",
    "          }",
    "        }",
    "      }",
    "      if (!behind) {",
    "        let w = gdView.viewport.x;",
    "        let h = gdView.viewport.y;",
    "        let x0 = clamp((((minX * 0.5) + 0.5) * w), 0.0, w);",
    "        let x1 = clamp((((maxX * 0.5) + 0.5) * w), 0.0, w);",
    "        let y0 = clamp(((0.5 - (maxY * 0.5)) * h), 0.0, h);",
    "        let y1 = clamp(((0.5 - (minY * 0.5)) * h), 0.0, h);",
    "        let extent = max((x1 - x0), (y1 - y0));",
    "        if ((gdView.params.x > 0.0)) {",
    "          if ((extent < gdView.params.x)) {",
    "            keep = false;",
    "          }",
    "        }",
    "        if ((phase == 1u)) {",
    "          if ((gdView.control.w > 0u)) {",
    "            if (keep) {",
    "              var level = u32(max((ceil(log2(max(extent, 1.0))) - 1.0), 0.0));",
    "              if ((level >= gdView.control.w)) {",
    "                level = (gdView.control.w - 1u);",
    "              }",
    "              let lv = gdView.hzbLevels[level];",
    "              let texel = exp2((f32(level) + 1.0));",
    "              let tx0 = min(u32((x0 / texel)), (lv.y - 1u));",
    "              let tx1 = min(u32((x1 / texel)), (lv.y - 1u));",
    "              let ty0 = min(u32((y0 / texel)), (lv.z - 1u));",
    "              let ty1 = min(u32((y1 / texel)), (lv.z - 1u));",
    "              let z00 = gdHzb[((lv.x + (ty0 * lv.y)) + tx0)];",
    "              let z10 = gdHzb[((lv.x + (ty0 * lv.y)) + tx1)];",
    "              let z01 = gdHzb[((lv.x + (ty1 * lv.y)) + tx0)];",
    "              let z11 = gdHzb[((lv.x + (ty1 * lv.y)) + tx1)];",
    "              let farthest = max(max(z00, z10), max(z01, z11));",
    "              if ((minZ > farthest)) {",
    "                keep = false;",
    "              }",
    "            }",
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "  if ((phase == 1u)) {",
    "    let prev = gdVisibility[i];",
    "    if (keep) {",
    "      gdVisibility[i] = 1u;",
    "    } else {",
    "      gdVisibility[i] = 0u;",
    "    }",
    "    if ((prev == 1u)) {",
    "      keep = false;",
    "    }",
    "  }",
    "  if ((phase == 0u)) {",
    "    if ((gdView.control.w > 0u)) {",
    "      if ((gdVisibility[i] == 0u)) {",
    "        keep = false;",
    "      }",
    "    }",
    "  }",
    "  if (keep) {",
    "    let n = atomicAdd(&gdArgs[(((gm.argsBase + slot) * 4u) + 1u)], 1u);",
    "    gdVisible[((gm.listBase + (slot * gm.instanceCount)) + n)] = i;",
    "  }",
    "}",
  ].join("\n");

  // Hi-Z pyramid pass: source = (width, height, offset, output level count), levels[i] = (offset, width, height, 0).
  // All 8x8 lanes participate with edge clamping so odd dimensions reduce as 2x2 max filters; each stride writer owns a disjoint square.
  var SCENE_GPU_DRIVEN_HIZ_WGSL = `
struct GDHiZTile {
  source: vec4u,
  levels: array<vec4u, 4>,
};
@group(0) @binding(0) var<uniform> gdHiZ: GDHiZTile;
@group(0) @binding(1) var<storage, read_write> gdHzb: array<f32>;
var<workgroup> gdTile: array<f32, 64>;

GD_DEPTH_READER

fn gdWriteLevel(level: u32, p: vec2u, depth: f32) {
  let levelInfo = gdHiZ.levels[level];
  if (all(p < levelInfo.yz)) {
    gdHzb[levelInfo.x + p.y * levelInfo.y + p.x] = depth;
  }
}

@compute @workgroup_size(8, 8)
fn build(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let edge = gdHiZ.source.xy - vec2u(1u);
  let p0 = min(gid.xy, gdHiZ.levels[0].yz - vec2u(1u)) * 2u;
  let p1 = min(p0 + vec2u(1u), edge);
  let a = gdDepthAt(p0);
  let b = gdDepthAt(vec2u(p1.x, p0.y));
  let c = gdDepthAt(vec2u(p0.x, p1.y));
  let d = gdDepthAt(p1);
  let first = max(max(a, b), max(c, d));
  let lane = lid.y * 8u + lid.x;
  gdTile[lane] = first;
  gdWriteLevel(0u, gid.xy, first);

  for (var level = 1u; level < gdHiZ.source.w; level += 1u) {
    workgroupBarrier();
    let stride = 1u << level;
    if (all((lid.xy & vec2u(stride - 1u)) == vec2u(0u))) {
      let halfStride = stride / 2u;
      let top = max(gdTile[lane], gdTile[lane + halfStride]);
      let bottom = max(gdTile[lane + 8u * halfStride], gdTile[lane + 9u * halfStride]);
      let depth = max(top, bottom);
      gdTile[lane] = depth;
      gdWriteLevel(level, gid.xy / vec2u(stride), depth);
    }
  }
}
`;

  var SCENE_GPU_DRIVEN_HIZ_DOWNSAMPLE_WGSL = SCENE_GPU_DRIVEN_HIZ_WGSL.replace("GD_DEPTH_READER", `
fn gdDepthAt(p: vec2u) -> f32 {
  return gdHzb[gdHiZ.source.z + p.y * gdHiZ.source.x + p.x];
}
`);
  var SCENE_GPU_DRIVEN_HIZ_SEED_WGSL = SCENE_GPU_DRIVEN_HIZ_WGSL.replace("GD_DEPTH_READER", `
@group(0) @binding(2) var gdDepth: texture_depth_2d;
fn gdDepthAt(p: vec2u) -> f32 {
  return textureLoad(gdDepth, p, 0);
}
`);
  // Multisampled Hi-Z seed reads all 4 samples (uncovered samples hold far-depth clear value).
  var SCENE_GPU_DRIVEN_HIZ_SEED_MS_WGSL = SCENE_GPU_DRIVEN_HIZ_WGSL.replace("GD_DEPTH_READER", `
@group(0) @binding(2) var gdDepth: texture_depth_multisampled_2d;
fn gdDepthAt(p: vec2u) -> f32 {
  var depth = textureLoad(gdDepth, p, 0);
  for (var sample = 1u; sample < textureNumSamples(gdDepth); sample += 1u) {
    depth = max(depth, textureLoad(gdDepth, p, sample));
  }
  return depth;
}
`);

  var SCENE_GPU_DRIVEN_INSTANCE_STRUCT_WGSL = [
    "struct GDInstance {",
    "    model: mat4x4f,",
    "    color: vec4f,",
    "    meshIndex: u32,",
    "    pickId: u32,",
    "    _pad0: u32,",
    "    _pad1: u32,",
    "};",
  ].join("\n");

  var SCENE_GPU_DRIVEN_INSTANCE_BYTES = 96;
  var SCENE_GPU_DRIVEN_MESH_BYTES = 48;
  // Quantized TRS streams (InstanceStreamQuantizedTRS) keep a 24-byte record per
  // instance, five wire words and a mesh index, and expand it in WGSL. Their
  // mesh table rows grow by the stream's cell origin and step (80 bytes).
  var SCENE_GPU_DRIVEN_QINSTANCE_WORDS = 6;
  var SCENE_GPU_DRIVEN_QINSTANCE_BYTES = 24;
  var SCENE_GPU_DRIVEN_QMESH_BYTES = 80;
  var SCENE_GPU_DRIVEN_VIEW_STRIDE = 512;
  var SCENE_GPU_DRIVEN_VIEW_BYTES = 480;
  var SCENE_GPU_DRIVEN_HIZ_LEVELS_PER_DISPATCH = 4;
  var SCENE_GPU_DRIVEN_HIZ_BINDING_SIZE = 80;
  var SCENE_GPU_DRIVEN_HIZ_STRIDE = 256;
  var SCENE_GPU_DRIVEN_MAX_LEVELS = 16;
  // The instance-rate attribute that carries one survivor index per instance.
  var SCENE_GPU_DRIVEN_SLOT_LAYOUT = {
    arrayStride: 4,
    stepMode: "instance",
    attributes: [{ format: "uint32", offset: 0, shaderLocation: 4 }],
  };

  var SCENE_GPU_DRIVEN_QMESH_STRUCT_WGSL = [
    "struct GDMesh {",
    "  sphere : vec4<f32>,",
    "  firstInstance : u32,",
    "  instanceCount : u32,",
    "  argsBase : u32,",
    "  listBase : u32,",
    "  castShadow : u32,",
    "  vertexCount : u32,",
    "  _pad0 : u32,",
    "  _pad1 : u32,",
    "  cellOrigin : vec4<f32>,",
    "  cellStep : vec4<f32>,",
    "};",
  ].join("\n");

  // gdQLoad expands record i of a quantized stream: 16-bit lattice position
  // (one fma per axis against the mesh's cell), smallest-three quaternion,
  // float16 scale and unorm8 color. It returns the same GDInstance the cull
  // kernel and the vertex shaders read from the 96-byte buffer. The math
  // mirrors expandQuantized in instance-stream.ts and scene/instance_stream_quant.go.
  var SCENE_GPU_DRIVEN_QLOAD_WGSL = [
    "fn gdQLoad(i : u32) -> GDInstance {",
    "  let base = i * 6u;",
    "  let w0 = gdInstances[base];",
    "  let w1 = gdInstances[base + 1u];",
    "  let w2 = gdInstances[base + 2u];",
    "  let w3 = gdInstances[base + 3u];",
    "  let w4 = gdInstances[base + 4u];",
    "  let mi = gdInstances[base + 5u];",
    "  let cell = gdMeshes[mi];",
    "  let lattice = vec3<f32>(f32(w0 & 0xffffu), f32(w0 >> 16u), f32(w1 & 0xffffu));",
    "  let pos = fma(lattice, cell.cellStep.xyz, cell.cellOrigin.xyz);",
    "  let sx = unpack2x16float(w1 >> 16u).x;",
    "  let syz = unpack2x16float(w2);",
    "  let kHalf = 0.7071067811865476;",
    "  let kStep = 1.4142135623730951 / 1023.0;",
    "  let qa = fma(f32((w3 >> 2u) & 1023u), kStep, -kHalf);",
    "  let qb = fma(f32((w3 >> 12u) & 1023u), kStep, -kHalf);",
    "  let qc = fma(f32((w3 >> 22u) & 1023u), kStep, -kHalf);",
    "  let ql = sqrt(max(0.0, 1.0 - qa * qa - qb * qb - qc * qc));",
    "  var q = vec4<f32>(ql, qa, qb, qc);",
    "  let which = w3 & 3u;",
    "  if (which == 1u) { q = vec4<f32>(qa, ql, qb, qc); }",
    "  else if (which == 2u) { q = vec4<f32>(qa, qb, ql, qc); }",
    "  else if (which == 3u) { q = vec4<f32>(qa, qb, qc, ql); }",
    "  let xx = q.x * q.x; let yy = q.y * q.y; let zz = q.z * q.z;",
    "  let xy = q.x * q.y; let xz = q.x * q.z; let yz = q.y * q.z;",
    "  let wx = q.w * q.x; let wy = q.w * q.y; let wz = q.w * q.z;",
    "  var r : GDInstance;",
    "  r.model = mat4x4<f32>(",
    "    vec4<f32>((1.0 - 2.0 * (yy + zz)) * sx, 2.0 * (xy + wz) * sx, 2.0 * (xz - wy) * sx, 0.0),",
    "    vec4<f32>(2.0 * (xy - wz) * syz.x, (1.0 - 2.0 * (xx + zz)) * syz.x, 2.0 * (yz + wx) * syz.x, 0.0),",
    "    vec4<f32>(2.0 * (xz + wy) * syz.y, 2.0 * (yz - wx) * syz.y, (1.0 - 2.0 * (xx + yy)) * syz.y, 0.0),",
    "    vec4<f32>(pos, 1.0));",
    "  r.color = unpack4x8unorm(w4);",
    "  r.meshIndex = mi;",
    "  r.pickId = 0u;",
    "  r._pad0 = 0u;",
    "  r._pad1 = 0u;",
    "  return r;",
    "}",
  ].join("\n");

  // sceneGPUDrivenQuantizedCull rewrites a cull kernel to read quantized
  // records. The golden kernel stays untouched; only its instance binding, its
  // mesh struct and the record load change.
  function sceneGPUDrivenQuantizedCull(source: string) {
    var s = sceneGPUDrivenReplace(source, /struct\s+GDMesh\s*\{[^}]*\}\s*;/, SCENE_GPU_DRIVEN_QMESH_STRUCT_WGSL, "cull mesh struct");
    s = sceneGPUDrivenReplace(s, /var<storage\s*,\s*read>\s*gdInstances\s*:\s*array<GDInstance>\s*;/, "var<storage, read> gdInstances : array<u32>;", "cull instance binding");
    s = sceneGPUDrivenReplace(s, /let\s+([A-Za-z_][A-Za-z_0-9]*)\s*=\s*gdInstances\[i\];/, "let $1 = gdQLoad(i);", "cull record load");
    return s + "\n" + SCENE_GPU_DRIVEN_QLOAD_WGSL + "\n";
  }

  // sceneGPUDrivenReplace swaps one anchor and throws when it is missing, so a
  // renderer edit that moves an anchor fails loudly in tests instead of
  // shipping a shader that still reads the old instance inputs. An anchor is
  // an exact string or a RegExp. The bundle build strips the spacing of the
  // renderer's WGSL and renames its locals, so the anchors are RegExps that
  // allow any spacing and capture the name of a local.
  function sceneGPUDrivenReplace(source: any, anchor: any, replacement: any, label: string) {
    var found = typeof source === "string" && (typeof anchor === "string" ? source.indexOf(anchor) >= 0 : anchor.test(source));
    if (!found) throw new Error("gpu-driven: vertex shader anchor missing: " + label);
    return source.replace(anchor, replacement);
  }

  // The renderer's per-instance vertex inputs, at any indentation and spacing.
  // The color pass also has a color; the shadow pass does not.
  var SCENE_GPU_DRIVEN_INPUTS_ANCHOR = /[ \t]*@location\(4\)\s*instanceMatrix0\s*:\s*vec4f\s*,\s*@location\(5\)\s*instanceMatrix1\s*:\s*vec4f\s*,\s*@location\(6\)\s*instanceMatrix2\s*:\s*vec4f\s*,\s*@location\(7\)\s*instanceMatrix3\s*:\s*vec4f\s*,(?:\s*@location\(8\)\s*instanceColor\s*:\s*vec4f\s*,)?/;

  // The model-matrix declaration, at any indentation and spacing. Shader packing
  // may rename the local, so the name is captured; the four authored
  // per-instance matrix columns remain part of this renderer contract.
  var SCENE_GPU_DRIVEN_MODEL_ANCHOR = /[ \t]*\blet\s+([A-Za-z_][A-Za-z_0-9]*)\s*=\s*mat4x4f\(\s*in\.instanceMatrix0\s*,\s*in\.instanceMatrix1\s*,\s*in\.instanceMatrix2\s*,\s*in\.instanceMatrix3\s*\)\s*;/;

  // sceneGPUDrivenQuantizedBindings is the instance binding block of a vertex
  // shader that reads quantized records: the raw words, the mesh table (for
  // the stream's cell) and the decoder.
  function sceneGPUDrivenQuantizedBindings(group: number) {
    return SCENE_GPU_DRIVEN_INSTANCE_STRUCT_WGSL + "\n" + SCENE_GPU_DRIVEN_QMESH_STRUCT_WGSL +
      "\n@group(" + group + ") @binding(0) var<storage, read> gdInstances: array<u32>;" +
      "\n@group(" + group + ") @binding(1) var<storage, read> gdMeshes: array<GDMesh>;\n" + SCENE_GPU_DRIVEN_QLOAD_WGSL;
  }

  function sceneGPUDrivenPBRVertexWGSL(base: any, instanceGroup = 2, quantized = false) {
    var s = sceneGPUDrivenReplace(base, SCENE_GPU_DRIVEN_INPUTS_ANCHOR, "    @location(4) gdSlot: u32,", "pbr inputs");
    s = sceneGPUDrivenReplace(s, /@group\(0\)\s*@binding\(0\)\s*var<uniform>\s*frame\s*:\s*FrameUniforms\s*;/,
      "$&\n" + (quantized ? sceneGPUDrivenQuantizedBindings(instanceGroup) : SCENE_GPU_DRIVEN_INSTANCE_STRUCT_WGSL +
      "\n@group(" + instanceGroup + ") @binding(0) var<storage, read> gdInstances: array<GDInstance>;"), "pbr binding");
    var load = quantized ? "gdQLoad(in.gdSlot)" : "gdInstances[in.gdSlot]";
    s = sceneGPUDrivenReplace(s, SCENE_GPU_DRIVEN_MODEL_ANCHOR,
      function(_match: any, name: any) { return "    let gdInstance = " + load + ";\n    let " + name + " = gdInstance.model;"; }, "pbr model");
    s = sceneGPUDrivenReplace(s, /[ \t]*out\.instanceColor\s*=\s*in\.instanceColor\s*;/,
      "    out.instanceColor = gdInstance.color;", "pbr color");
    return s;
  }

  function sceneGPUDrivenShadowVertexWGSL(base: any, quantized = false) {
    var s = sceneGPUDrivenReplace(base, SCENE_GPU_DRIVEN_INPUTS_ANCHOR, "    @location(4) gdSlot: u32,", "shadow inputs");
    s = sceneGPUDrivenReplace(s, /@group\(0\)\s*@binding\(0\)\s*var<uniform>\s*shadowFrame\s*:\s*ShadowFrameUniforms\s*;/,
      "$&\n" + (quantized ? sceneGPUDrivenQuantizedBindings(1) : SCENE_GPU_DRIVEN_INSTANCE_STRUCT_WGSL +
      "\n@group(1) @binding(0) var<storage, read> gdInstances: array<GDInstance>;"), "shadow binding");
    var load = quantized ? "gdQLoad(in.gdSlot)" : "gdInstances[in.gdSlot]";
    s = sceneGPUDrivenReplace(s, SCENE_GPU_DRIVEN_MODEL_ANCHOR,
      function(_match: any, name: any) { return "    let " + name + " = " + load + ".model;"; }, "shadow model");
    return s;
  }

  // sceneGPUDrivenConfig normalizes bundle.gpuDriven. Null means the scene
  // did not opt in.
  function sceneGPUDrivenConfig(raw: any) {
    if (!raw || typeof raw !== "object") return null;
    return { occlusion: raw.occlusion === true, shadowCulling: raw.shadowCulling !== false };
  }

  // sceneGPUDrivenMeshEligible reports whether the host may own one mesh of
  // the renderer's opaque instanced list. A mesh with an authored cull kernel
  // keeps it. The id keys every per-mesh record, because the render bundle
  // hands the renderer a fresh copy of each mesh every frame.
  function sceneGPUDrivenMeshEligible(mesh: any, count: number) {
    if (!mesh || typeof mesh.id !== "string" || mesh.id === "") return false;
    // The late pass changes draw order. Keep batches without depth writes
    // in the classic pass, where their original order is preserved.
    if (mesh.depthWrite === false) return false;
    if (typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim() !== "") return false;
    if (!(count > 0)) return false;
    if (sceneGPUDrivenQuantizedMesh(mesh, count)) return true;
    var transforms = mesh.transforms;
    return !!transforms && typeof transforms.length === "number" && transforms.length >= count * 16;
  }

  // sceneGPUDrivenQuantizedMesh reports whether the mesh streams quantized TRS
  // records the host can expand on the GPU. A mesh composed with a group parent
  // keeps its float matrices, so it never takes this path.
  function sceneGPUDrivenQuantizedMesh(mesh: any, count: number) {
    var q = mesh && mesh._quantizedTRS;
    if (!q || !q.words || !(count > 0) || q.count < count || q.words.length < count * 5) return false;
    return !(typeof mesh.parentNode === "string" && mesh.parentNode !== "");
  }

  // sceneGPUDrivenHiZLevels lays out the Hi-Z pyramid for a depth target of
  // width x height: level 0 is the target reduced 2x2, each next level halves
  // again (rounding up) until 1x1 or 16 levels. Levels pack into one float
  // buffer, level k starting at levels[k].offset.
  function sceneGPUDrivenHiZLevels(width: number, height: number) {
    var levels = [];
    var w = Math.max(1, Math.ceil(Math.max(1, width) / 2));
    var h = Math.max(1, Math.ceil(Math.max(1, height) / 2));
    var offset = 0;
    for (;;) {
      levels.push({ offset: offset, width: w, height: h });
      offset += w * h;
      if ((w === 1 && h === 1) || levels.length === SCENE_GPU_DRIVEN_MAX_LEVELS) break;
      w = Math.ceil(w / 2);
      h = Math.ceil(h / 2);
    }
    return { levels: levels, total: offset };
  }

  // One uniform record per dispatch. The first reads the depth attachment.
  // Later records read the last level written by the previous dispatch.
  function sceneGPUDrivenPackHiZ(width: number, height: number, levels: any) {
    var batchSize = SCENE_GPU_DRIVEN_HIZ_LEVELS_PER_DISPATCH;
    var stride = SCENE_GPU_DRIVEN_HIZ_STRIDE / 4;
    var table = new Uint32Array(Math.ceil(levels.length / batchSize) * stride);
    for (var first = 0, word = 0; first < levels.length; first += batchSize, word += stride) {
      var source = first === 0 ? { offset: 0, width: width, height: height } : levels[first - 1];
      var count = Math.min(batchSize, levels.length - first);
      table.set([source.width, source.height, source.offset, count], word);
      for (var i = 0; i < count; i++) {
        var level = levels[first + i];
        table.set([level.offset, level.width, level.height, 0], word + 4 * (i + 1));
      }
    }
    return table;
  }

  // sceneGPUDrivenFrustumPlanes writes the six normalized planes of a
  // column-major WebGPU view-projection (clip z in [0, 1]) into
  // out[offset .. offset+23]: left, right, bottom, top, near, far. A point p
  // is inside a plane when dot(n, p) + d >= 0. Same rows as
  // extractFrustumPlanesJS in 11-scene-math.ts.
  function sceneGPUDrivenFrustumPlanes(m: any, out: any, offset: number) {
    var base = offset || 0;
    function put(p: any, x: number, y: number, z: number, w: any) {
      var len = Math.sqrt(x * x + y * y + z * z);
      var inv = len > 0 ? 1 / len : 1;
      out[base + p * 4] = x * inv;
      out[base + p * 4 + 1] = y * inv;
      out[base + p * 4 + 2] = z * inv;
      out[base + p * 4 + 3] = w * inv;
    }
    put(0, m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12]);
    put(1, m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12]);
    put(2, m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13]);
    put(3, m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13]);
    put(4, m[2], m[6], m[10], m[14]);
    put(5, m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14]);
    return out;
  }

  // sceneGPUDrivenPackView writes one GDView (480 bytes, appendix B6) at word
  // index base of f32 and u32, two views of one ArrayBuffer. view carries
  // viewProj, passAll, width, height, eye {x,y,z}, maxDistance, minPixel,
  // total, slot, phase and levels (null, or the Hi-Z level list to enable).
  function sceneGPUDrivenPackView(f32: any, u32: any, base: any, view: any) {
    var vp = view.viewProj;
    for (var k = 0; k < 16; k++) f32[base + k] = vp[k];
    if (view.passAll) {
      for (var p = 0; p < 6; p++) {
        f32[base + 16 + p * 4] = 0;
        f32[base + 17 + p * 4] = 0;
        f32[base + 18 + p * 4] = 0;
        f32[base + 19 + p * 4] = 1;
      }
    } else {
      sceneGPUDrivenFrustumPlanes(vp, f32, base + 16);
    }
    var width = view.width > 0 ? view.width : 1;
    var height = view.height > 0 ? view.height : 1;
    f32[base + 40] = width;
    f32[base + 41] = height;
    f32[base + 42] = 1 / width;
    f32[base + 43] = 1 / height;
    var eye = view.eye || null;
    f32[base + 44] = eye ? Number(eye.x) || 0 : 0;
    f32[base + 45] = eye ? Number(eye.y) || 0 : 0;
    f32[base + 46] = eye ? Number(eye.z) || 0 : 0;
    f32[base + 47] = view.maxDistance > 0 ? view.maxDistance : 0;
    f32[base + 48] = view.minPixel > 0 ? view.minPixel : 0;
    f32[base + 49] = 0;
    f32[base + 50] = 0;
    f32[base + 51] = 0;
    var levels = view.levels || null;
    u32[base + 52] = view.total >>> 0;
    u32[base + 53] = view.slot >>> 0;
    u32[base + 54] = view.phase >>> 0;
    u32[base + 55] = levels ? levels.length : 0;
    for (var l = 0; l < SCENE_GPU_DRIVEN_MAX_LEVELS; l++) {
      var level = levels && l < levels.length ? levels[l] : null;
      u32[base + 56 + l * 4] = level ? level.offset : 0;
      u32[base + 57 + l * 4] = level ? level.width : 0;
      u32[base + 58 + l * 4] = level ? level.height : 0;
      u32[base + 59 + l * 4] = 0;
    }
  }

  var SCENE_GPU_DRIVEN_CULL_2D_WGSL = SCENE_GPU_DRIVEN_CULL_WGSL.replace(
    /fn cull\(@builtin\(global_invocation_id\) ?gid ?: ?vec3<u32>\) ?\{\n[ \t]*let i ?= ?gid\.x;/,
    "fn cull(@builtin(workgroup_id) wgid : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>, @builtin(num_workgroups) nwg : vec3<u32>) {\n  let i = (wgid.y * nwg.x + wgid.x) * 64u + lid.x;"
  );

  var SCENE_GPU_DRIVEN_CULL_Q_WGSL = sceneGPUDrivenQuantizedCull(SCENE_GPU_DRIVEN_CULL_WGSL);
  var SCENE_GPU_DRIVEN_CULL_2D_Q_WGSL = sceneGPUDrivenQuantizedCull(SCENE_GPU_DRIVEN_CULL_2D_WGSL);

  function sceneGPUDrivenSplitState(descriptor: any) {
    if (!descriptor || typeof descriptor !== "object") return null;
    if (!descriptor._gosxSplit) {
      Object.defineProperty(descriptor, "_gosxSplit", {
        value: { hizDone: false, latePass: null, hzb: null },
        configurable: true,
        writable: true,
      });
    }
    return descriptor._gosxSplit;
  }

  // sceneGPUDrivenMaxInstances is the most instances one frame may own: one
  // dispatch covers 65535 workgroups of 64, and the instance buffer must fit
  // one storage binding and maxBufferSize. A missing limit means the WebGPU default.
  function sceneGPUDrivenMaxInstances(limits: any) {
    var binding = limits && typeof limits.maxStorageBufferBindingSize === "number"
      ? limits.maxStorageBufferBindingSize
      : 134217728;
    var maxBuf = limits && typeof limits.maxBufferSize === "number"
      ? limits.maxBufferSize
      : binding;
    var capBytes = Math.min(binding, maxBuf);
    return Math.min(65535 * 64, Math.floor(capBytes / SCENE_GPU_DRIVEN_INSTANCE_BYTES));
  }

  // sceneGPUDrivenInstanceCapacity keeps buffer growth within the admission
  // limit used by selectOwned, so the full instance buffer remains bindable.
  function sceneGPUDrivenInstanceCapacity(instances: any, limits: any) {
    return Math.min(sceneGPUDrivenMaxInstances(limits), Math.max(64, Math.ceil(instances * 1.25)));
  }

  // createSceneGPUDrivenHost makes the per-renderer host. hooks carries the
  // renderer's own factories, shader sources and instanced-mesh helpers, so
  // the host builds pipelines that match the renderer's without reading its
  // private state. Every method returns false (or its input) when the host is
  // inactive this frame, and the renderer then takes its classic path.
  function createSceneGPUDrivenHost(device: any, hooks: any) {
    var disposed = false;
    var layouts: any = null;
    var compute: Record<string, any> = { cull: null as any, cull2D: null as any, cullQ: null as any, cull2DQ: null as any, downsample: null as any, seed: null as any, seedMS: null as any };
    var computeStarted: Record<string, any> = { cull: false, cull2D: false, cullQ: false, cull2DQ: false, downsample: false, seed: false, seedMS: false };
    var pendingRetire = 0;
    var failed = "";
    var renderPipelines = new Map();
    var shaderModules: Record<string, any> = { pbrVertex: null as any, pbrSurfaceVertex: null as any, pbrFragment: null as any, shadowVertex: null as any, shadowFragment: null as any };
    var buffers: Record<string, any> = { instances: null as any, meshes: null as any, args: null as any, visible: null as any, visibility: null as any, views: null as any, hzb: null as any, hzbLevels: null as any, readback: null as any };
    var capacityInstances = 0;
    var capacityMeshes = 0;
    // quantized is true while the owned meshes stream quantized TRS records:
    // 24-byte instance records and 80-byte mesh rows instead of 96 and 48.
    var quantized = false;
    var capacityQuantized = false;
    var instanceBytes = SCENE_GPU_DRIVEN_INSTANCE_BYTES;
    var meshBytes = SCENE_GPU_DRIVEN_MESH_BYTES;
    var capacityHzbFloats = 0;
    var instanceStaging: any = null;
    var instanceF32: any = null;
    var instanceU32 = null;
    var meshStaging: any = null;
    var meshF32 = null;
    var meshU32: any = null;
    var argsTemplate: any = null;
    var viewStaging = new ArrayBuffer(4 * SCENE_GPU_DRIVEN_VIEW_STRIDE);
    var viewF32 = new Float32Array(viewStaging);
    var viewU32 = new Uint32Array(viewStaging);
    var cullGroups: any[] = [null, null, null, null];
    var instancesGroup: any = null;
    var levelGroups: any[] = [];
    var seedGroup: any = null;
    var seedGroupView: any = null;
    var records = new Map();
    var rings = new Map(), lodShown = new Set();
    var lastView = { viewProjection: new Float32Array(16), planes: new Float32Array(24), width: 1, height: 1 };
    var owned: any[] = [];
    var layoutKey = "";
    var total = 0;
    var frameSerial = 0;
    // Stamps every record write, across records that leave and return.
    var contentSerial = 0;
    var active = false;
    var reason = "idle";
    var config: any = null;
    var cameraSlot = 0;
    var target = { width: 1, height: 1, sampleCount: 1, format: "", specular: false };
    var lightDispatched = [0, 0];
    var hiz = { width: 0, height: 0, levels: [] as any[], total: 0 };
    var occlusion = { thisFrame: false, lastFrame: false, prepared: false, split: false, resolveTargets: [] as any[], timestamps: null as any };
    var readback = { busy: false, pending: false, meshes: 0, camera: 0, late: 0, shadow: 0 };
    var counters = { dispatches: 0, uploads: 0, uploadedBytes: 0, draws: 0, shadowDraws: 0 };
    var published = "", visibilityOnes: Uint32Array | null = null;

    function ensureLayouts() {
      if (layouts) return layouts;
      var C = GPUShaderStage.COMPUTE;
      function entry(binding: number, type: any) {
        return { binding: binding, visibility: C, buffer: { type: type } };
      }
      function seedLayout(label: string, multisampled: any) {
        return device.createBindGroupLayout({ label: label, entries: [
          entry(0, "uniform"), entry(1, "storage"),
          { binding: 2, visibility: C, texture: { sampleType: "depth", viewDimension: "2d", multisampled: multisampled } },
        ] });
      }
      layouts = {
        cull: device.createBindGroupLayout({ label: "gosx-gpu-driven-cull", entries: [
          entry(0, "uniform"), entry(1, "read-only-storage"), entry(2, "read-only-storage"),
          entry(3, "storage"), entry(4, "storage"), entry(5, "storage"), entry(6, "read-only-storage"),
        ] }),
        downsample: device.createBindGroupLayout({ label: "gosx-gpu-driven-hiz-downsample", entries: [
          entry(0, "uniform"), entry(1, "storage"),
        ] }),
        seed: seedLayout("gosx-gpu-driven-hiz-seed", false),
        seedMS: seedLayout("gosx-gpu-driven-hiz-seed-ms", true),
        instances: device.createBindGroupLayout({ label: "gosx-gpu-driven-instances", entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        ] }),
        // Quantized streams also read the mesh table, where the stream's cell lives.
        instancesQ: device.createBindGroupLayout({ label: "gosx-gpu-driven-instances-q", entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
          { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        ] }),
        // Same factories as the renderer's own layouts, so the renderer's
        // frame, material and shadow bind groups are group-equivalent here.
        frame: hooks.createFrameBindGroupLayout(device),
        // Renderer materials include the dynamic model-uniform binding even
        // when this shader pulls the instance transform from storage.
        material: hooks.createMaterialBindGroupLayout(device, true),
        shadow: hooks.createShadowBindGroupLayout(device),
      };
      return layouts;
    }

    function fail(name: any, detail: any, isolated = false) {
      if (disposed) return;
      if (!isolated) failed = name;
      console.warn("[gosx] gpu-driven: " + name + " pipeline rejected:", detail);
      if (typeof sceneReportPipelineFailure === "function") sceneReportPipelineFailure("gpu-driven", name, String(detail));
      if (typeof hooks.onResourceReady === "function") hooks.onResourceReady();
    }

    // settle waits for a pipeline promise, then for the module's compile
    // messages, and stores the pipeline only when both are clean.
    function settle(name: any, promise: any, modules: any, store: any, reject = fail) {
      promise.then(function(pipeline: any) {
        var check = typeof sceneShaderModuleError === "function" ? sceneShaderModuleError(modules) : Promise.resolve(null);
        return check.then(function(error) {
          if (disposed) return;
          if (error) reject(name, error);
          else {
            store(pipeline);
            // The device's own completion notification precedes shader
            // diagnostics. Wake static scenes only after the host is ready.
            if (typeof hooks.onResourceReady === "function") hooks.onResourceReady();
          }
        });
      }).catch(function(error: any) {
        reject(name, error && error.message ? error.message : error);
      });
    }

    function scopedSyncPipeline(method: any, descriptor: any) {
      device.pushErrorScope("validation");
      var pipeline: any, failure: any = null;
      try { pipeline = device[method](descriptor); }
      catch (error) { failure = error; }
      return device.popErrorScope().then(function(error: any) {
        if (failure || error) throw failure || error;
        return pipeline;
      });
    }

    function startCompute(name: any, label: string, code: any, entryPoint: any, layout: any) {
      if (computeStarted[name]) return;
      computeStarted[name] = true;
      var module = device.createShaderModule({ label: label, code: code });
      var descriptor = {
        label: label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: module, entryPoint: entryPoint },
      };
      var promise = typeof device.createComputePipelineAsync === "function"
        ? device.createComputePipelineAsync(descriptor)
        : Promise.resolve().then(function() { return scopedSyncPipeline("createComputePipeline", descriptor); });
      settle(name, promise, [module], function(pipeline: any) { compute[name] = pipeline; });
    }

    function startRender(key: any, descriptor: any, modules: any, isolated = false) {
      renderPipelines.set(key, null);
      var promise = typeof device.createRenderPipelineAsync === "function"
        ? device.createRenderPipelineAsync(descriptor)
        : Promise.resolve().then(function() { return scopedSyncPipeline("createRenderPipeline", descriptor); });
      settle(key, promise, modules, function(pipeline: any) { renderPipelines.set(key, pipeline); },
        isolated ? function(name, detail) {
          if (disposed) return;
          renderPipelines.set(key, false);
          fail(name, detail, true);
        } : fail);
    }

    function pbrKey(surface: any, cullMode: string) {
      return "pbr|" + target.format + "|" + target.sampleCount + "|" + (target.specular ? 1 : 0) + "|" + cullMode +
        (surface ? "|" + surface.key : "") + (quantized ? "|q" : "");
    }

    // normalStage is the renderer's fragment stage for its normal and roughness
    // pass, which has its own targets and a single sample.
    function ensurePBRPipeline(surface: any, material: any, doubleSided: boolean, normalStage?: any) {
      var cullMode = doubleSided ? "none" : "back";
      var key = (normalStage ? normalStage.entryPoint + "|" : "") + pbrKey(surface, cullMode);
      if (renderPipelines.has(key)) return renderPipelines.get(key);
      var l = ensureLayouts();
      var paramLayout = surface && surface.groupLayout;
      // A surface that moves vertices brings its own instanced vertex source.
      var displaced = surface?.instancedVertexSource || "";
      var vertexKey = (paramLayout ? "pbrSurfaceVertex" : "pbrVertex") + (displaced ? surface.key : "") + (quantized ? "Q" : "");
      if (!shaderModules[vertexKey]) {
        shaderModules[vertexKey] = device.createShaderModule({ label: paramLayout ? "gosx-gpu-driven-selena-vert" : "gosx-gpu-driven-pbr-vert",
          code: sceneGPUDrivenPBRVertexWGSL(displaced || hooks.pbrInstancedVertexWGSL, paramLayout ? 3 : 2, quantized) });
      }
      var instanceLayout = quantized ? l.instancesQ : l.instances;
      if (!surface && !shaderModules.pbrFragment) {
        shaderModules.pbrFragment = device.createShaderModule({ label: "gosx-gpu-driven-pbr-frag", code: hooks.pbrFragmentWGSL });
      }
      var vertex = shaderModules[vertexKey], fragment = surface ? surface.fragment : shaderModules.pbrFragment;
      startRender(key, {
        label: surface ? "gosx-gpu-driven-pbr-selena" : "gosx-gpu-driven-pbr",
        layout: device.createPipelineLayout({ bindGroupLayouts: paramLayout ? [l.frame, l.material, paramLayout, instanceLayout] : [l.frame, l.material, instanceLayout] }),
        vertex: { module: vertex, entryPoint: "vertexMain", constants: displaced && surface.constants?.vertex || undefined, buffers: hooks.pbrVertexLayout.concat([SCENE_GPU_DRIVEN_SLOT_LAYOUT]) },
        fragment: normalStage || { module: fragment, constants: surface?.constants?.fragment, entryPoint: (target.specular ? "fragmentMainSpecular" : "fragmentMain") + (doubleSided && !surface ? "DoubleSided" : ""), targets: target.specular ? [{ format: target.format }, { format: "rgba16float" }] : [{ format: target.format }] },
        primitive: { topology: "triangle-list", cullMode },
        multisample: { count: normalStage ? 1 : target.sampleCount },
        depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
      }, [vertex, fragment], !!surface);
      return null;
    }

    function shadowKey() { return quantized ? "shadowQ" : "shadow"; }

    function ensureShadowPipeline() {
      var key = shadowKey();
      if (renderPipelines.has(key)) return !!renderPipelines.get(key);
      var l = ensureLayouts();
      var vertex = device.createShaderModule({ label: "gosx-gpu-driven-shadow-vert", code: sceneGPUDrivenShadowVertexWGSL(hooks.shadowInstancedVertexWGSL, quantized) });
      var fragment = shaderModules.shadowFragment || device.createShaderModule({ label: "gosx-gpu-driven-shadow-frag", code: hooks.shadowFragmentWGSL });
      shaderModules.shadowVertex = vertex;
      shaderModules.shadowFragment = fragment;
      startRender(key, {
        label: "gosx-gpu-driven-shadow",
        layout: device.createPipelineLayout({ bindGroupLayouts: [l.shadow, quantized ? l.instancesQ : l.instances] }),
        vertex: { module: vertex, entryPoint: "vertexMain", buffers: [hooks.shadowVertexLayout[0], SCENE_GPU_DRIVEN_SLOT_LAYOUT] },
        fragment: { module: fragment, entryPoint: "fragmentMain", targets: [] },
        primitive: { topology: "triangle-list", cullMode: "none", frontFace: "ccw" },
        depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less-equal" },
      }, [vertex, fragment]);
      return false;
    }

    function retireBuffer(prev: any) {
      if (!prev) return;
      if (device.queue && typeof device.queue.onSubmittedWorkDone === "function" && pendingRetire < 64) {
        pendingRetire += 1;
        var finished = false;
        var clean = function() {
          if (finished) return;
          finished = true;
          pendingRetire = Math.max(0, pendingRetire - 1);
          try { prev.destroy(); } catch (_e) {}
        };
        device.queue.onSubmittedWorkDone().then(clean, clean);
        return;
      }
      try { prev.destroy(); } catch (_e) {}
    }

    function replaceBuffer(name: any, size: number, usage: any) {
      retireBuffer(buffers[name]);
      var limits = device.limits || {};
      var maxBuf = typeof limits.maxBufferSize === "number" ? limits.maxBufferSize : 0;
      var allocSize = maxBuf > 0 ? Math.min(size, maxBuf) : size;
      buffers[name] = device.createBuffer({ label: "gosx.gpu-driven." + name, size: Math.max(4, allocSize), usage: usage });
    }

    // ensureCapacity grows the shared buffers. Capacities never shrink. A
    // grown buffer drops every bind group that referenced the old one.
    function ensureCapacity(instances: any, meshes: any) {
      var U = GPUBufferUsage;
      var grew = false;
      // A change of record layout reallocates both record tables.
      if (capacityQuantized !== quantized) {
        capacityQuantized = quantized;
        capacityInstances = 0;
        capacityMeshes = 0;
        instanceBytes = quantized ? SCENE_GPU_DRIVEN_QINSTANCE_BYTES : SCENE_GPU_DRIVEN_INSTANCE_BYTES;
        meshBytes = quantized ? SCENE_GPU_DRIVEN_QMESH_BYTES : SCENE_GPU_DRIVEN_MESH_BYTES;
      }
      if (instances > capacityInstances) {
        capacityInstances = sceneGPUDrivenInstanceCapacity(instances, device.limits || {});
        replaceBuffer("instances", capacityInstances * instanceBytes, U.STORAGE | U.COPY_DST);
        replaceBuffer("visible", capacityInstances * 16, U.STORAGE | U.VERTEX);
        replaceBuffer("visibility", capacityInstances * 4, U.STORAGE | U.COPY_DST);
        instanceStaging = new ArrayBuffer(capacityInstances * instanceBytes);
        instanceF32 = new Float32Array(instanceStaging);
        instanceU32 = new Uint32Array(instanceStaging);
        grew = true;
      }
      if (meshes > capacityMeshes) {
        capacityMeshes = Math.max(4, Math.ceil(meshes * 1.25));
        replaceBuffer("meshes", capacityMeshes * meshBytes, U.STORAGE | U.COPY_DST);
        replaceBuffer("args", capacityMeshes * 64, U.STORAGE | U.INDIRECT | U.COPY_DST | U.COPY_SRC);
        var staleReadback = buffers.readback; if (staleReadback) (device.queue?.onSubmittedWorkDone ? device.queue.onSubmittedWorkDone().then(function() { try { staleReadback.destroy(); } catch (_e) {} }, function() { try { staleReadback.destroy(); } catch (_e) {} }) : staleReadback.destroy());
        buffers.readback = null;
        meshStaging = new ArrayBuffer(capacityMeshes * meshBytes);
        meshF32 = new Float32Array(meshStaging);
        meshU32 = new Uint32Array(meshStaging);
        argsTemplate = new Uint32Array(capacityMeshes * 16);
        grew = true;
      }
      if (!buffers.views) {
        replaceBuffer("views", 4 * SCENE_GPU_DRIVEN_VIEW_STRIDE, U.UNIFORM | U.COPY_DST);
        grew = true;
      }
      if (!buffers.hzb) {
        // The cull bind group always needs binding 6, even with occlusion off.
        replaceBuffer("hzb", 16, U.STORAGE);
        grew = true;
      }
      if (grew) {
        cullGroups = [null, null, null, null];
        instancesGroup = null;
        levelGroups = [];
        seedGroup = null;
        seedGroupView = null;
      }
      return grew;
    }

    function ensureBindGroups() {
      var l = ensureLayouts();
      for (var v = 0; v < 4; v++) {
        if (cullGroups[v]) continue;
        cullGroups[v] = device.createBindGroup({ label: "gosx-gpu-driven-cull-" + v, layout: l.cull, entries: [
          { binding: 0, resource: { buffer: buffers.views, offset: v * SCENE_GPU_DRIVEN_VIEW_STRIDE, size: SCENE_GPU_DRIVEN_VIEW_BYTES } },
          { binding: 1, resource: { buffer: buffers.instances } },
          { binding: 2, resource: { buffer: buffers.meshes } },
          { binding: 3, resource: { buffer: buffers.args } },
          { binding: 4, resource: { buffer: buffers.visible } },
          { binding: 5, resource: { buffer: buffers.visibility } },
          { binding: 6, resource: { buffer: buffers.hzb } },
        ] });
      }
      if (!instancesGroup) {
        instancesGroup = device.createBindGroup({ label: "gosx-gpu-driven-instances", layout: quantized ? l.instancesQ : l.instances, entries: quantized ? [
          { binding: 0, resource: { buffer: buffers.instances } },
          { binding: 1, resource: { buffer: buffers.meshes } },
        ] : [
          { binding: 0, resource: { buffer: buffers.instances } },
        ] });
      }
    }

    // selectOwned picks this frame's owned meshes from the renderer's opaque
    // instanced list, in list order, and builds the layout key.
    // packedStream reports whether a mesh can keep its quantized records. A
    // transform ring writes matrices, so its batch keeps the float ones.
    function packedStream(mesh: any, count: number) {
      return sceneGPUDrivenQuantizedMesh(mesh, count) && !mesh.transformRing && !rings.has(mesh.id);
    }

    function selectOwned(opaque: any, materials: any, limit: any) {
      var list = [];
      var seen = new Set();
      var instances = 0;
      var key = "";
      var warming = false;
      // The first eligible mesh picks the record layout for the whole frame.
      // Meshes of the other layout take the classic path, which expands
      // quantized streams to matrices on the CPU.
      var vertexStorage = device.limits && typeof device.limits.maxStorageBuffersInVertexStage === "number" ? device.limits.maxStorageBuffersInVertexStage : 8;
      var quantizedAllowed = vertexStorage >= 2;
      quantized = false;
      for (var first = 0; first < opaque.length; first++) {
        var candidate = opaque[first];
        var candidateCount = hooks.instancedMeshCount(candidate);
        if (!sceneGPUDrivenMeshEligible(candidate, candidateCount)) continue;
        quantized = quantizedAllowed && packedStream(candidate, candidateCount);
        break;
      }
      key = quantized ? "Q;" : "";
      for (var i = 0; i < opaque.length; i++) {
        var mesh = opaque[i];
        var count = hooks.instancedMeshCount(mesh);
        if (!sceneGPUDrivenMeshEligible(mesh, count) || seen.has(mesh.id)) continue;
        if (quantized && !packedStream(mesh, count)) continue;
        if (instances + count > limit) continue;
        var material = hooks.instancedMeshMaterial(mesh, materials);
        if (material && material.detail) continue;
        var rawGeom = hooks.getInstancedGeometry(mesh);
        var geom = rawGeom && rawGeom.indices && typeof hooks.unindexInstancedGeometry === "function" ? hooks.unindexInstancedGeometry(rawGeom) : rawGeom;
        if (!geom || !(geom.vertexCount > 0)) continue;
        var surface = hooks.surfaceVariant(material);
        var instanceGroup = surface && surface.groupLayout ? 3 : 2;
        if (device.limits?.maxBindGroups < instanceGroup + 1) continue;
        var pipeline = ensurePBRPipeline(surface, material, !!(mesh.doubleSided || material && material.doubleSided));
        if (!pipeline) {
          if (pipeline === null) warming = true;
          continue;
        }
        seen.add(mesh.id);
        var radius = hooks.instancedCullRadius(mesh);
        var castShadow = mesh.castShadow ? 1 : 0;
        list.push({ mesh: mesh, count: count, geom: geom, radius: radius, castShadow: castShadow,
          pipeline: pipeline, instanceGroup: instanceGroup, surface: surface,
          doubleSided: !!(mesh.doubleSided || material && material.doubleSided) });
        instances += count;
        key += mesh.id + ":" + count + ":" + geom.vertexCount + ":" + radius + ":" + castShadow + ";";
      }
      return { list: list, instances: instances, key: key, warming: warming };
    }

    function writeMeshTable() {
      argsTemplate.fill(0);
      meshU32.fill(0);
      var first = 0;
      var listBase = 0;
      for (var m = 0; m < owned.length; m++) {
        var entry = owned[m];
        entry.index = m;
        entry.first = first;
        entry.argsBase = m * 4;
        entry.listBase = listBase;
        var w = m * (meshBytes / 4);
        meshF32[w] = 0;
        meshF32[w + 1] = 0;
        meshF32[w + 2] = 0;
        meshF32[w + 3] = entry.radius;
        meshU32[w + 4] = first;
        meshU32[w + 5] = entry.count;
        meshU32[w + 6] = entry.argsBase;
        meshU32[w + 7] = listBase;
        meshU32[w + 8] = entry.castShadow;
        meshU32[w + 9] = entry.geom.vertexCount;
        for (var s = 0; s < 4; s++) argsTemplate[(m * 4 + s) * 4] = entry.geom.vertexCount;
        first += entry.count;
        listBase += entry.count * 4;
      }
      total = first;
      writeCells();
    }

    // writeCells writes the mesh table. A quantized stream fits its position
    // cell to each frame's instances, so its mesh rows change every frame;
    // the float layout only writes it when the layout changes.
    function writeCells() {
      if (quantized) {
        for (var m = 0; m < owned.length; m++) {
          var q = owned[m].mesh._quantizedTRS;
          var w = m * (meshBytes / 4) + 12;
          meshF32[w] = q.origin[0]; meshF32[w + 1] = q.origin[1]; meshF32[w + 2] = q.origin[2]; meshF32[w + 3] = 0;
          meshF32[w + 4] = q.step[0]; meshF32[w + 5] = q.step[1]; meshF32[w + 6] = q.step[2]; meshF32[w + 7] = 0;
        }
      }
      device.queue.writeBuffer(buffers.meshes, 0, meshStaging, 0, owned.length * meshBytes);
    }

    // pickBases gives each instanced mesh the first pick ID the renderer's ID
    // pass would give it, so a record names the same instance as that pass.
    function pickBases(bundle: any) {
      var bases = new Map();
      var planFn = typeof window !== "undefined" && (window as any).__gosx_scene3d_api?.sceneWebGPUPickIDPlan;
      if (typeof planFn !== "function") return bases;
      var plan = planFn(bundle), meshes = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [];
      // The plan's entries keep their names across chunks; the renderer's
      // private base arrays are shortened by the production build.
      for (var i = 0; i < plan.entries.length; i++) {
        var planned = plan.entries[i];
        if (planned.group === "instanced") bases.set(meshes[planned.index], planned.id);
      }
      return bases;
    }

    // applyRing moves what a transform ring published since the last frame into
    // the mesh's transforms and records. The transforms stay the one source
    // that picking, bounds and a later full upload read.
    function applyRing(entry: any) {
      var ring = entry.mesh.transformRing || rings.get(entry.mesh.id);
      if (!ring || typeof ring.consume !== "function") return;
      var mesh = entry.mesh;
      // A batch with a parent node publishes in the parent's space. Its source
      // transforms keep that; the drawn ones are composed with the parent.
      var local = mesh._gosxLocalTransforms, parent = mesh._gosxParentWorld;
      ring.consume(function(floats: Float32Array, start: number, count: number) {
        var end = Math.min(entry.count, start + count);
        if (!(end > start)) return;
        for (var j = start; j < end; j++) {
          var from = j * 16;
          // A matrix the producer never wrote is all zeros: keep the mesh's.
          if (floats[from + 15] === 0) continue;
          var at = (entry.first + j) * 24;
          for (var k = 0; k < 16; k++) {
            var value = floats[from + k];
            if (local) {
              local[from + k] = value;
              var row = k % 4, column = k - row;
              value = parent[row] * floats[from + column] + parent[row + 4] * floats[from + column + 1] +
                parent[row + 8] * floats[from + column + 2] + parent[row + 12] * floats[from + column + 3];
            }
            instanceF32![at + k] = value;
            mesh.transforms[from + k] = value;
            var stream = mesh._instanceStreamBuffer;
            if (stream && stream !== mesh.transforms && stream !== local) stream[from + k] = value;
          }
        }
        uploadRecords(entry, start, end);
      });
    }

    function uploadRecords(entry: any, lo: number, hi: number) {
      var off = (entry.first + lo) * instanceBytes;
      var bytes = (hi - lo) * instanceBytes;
      if (bytes <= 0) return;
      device.queue.writeBuffer(buffers.instances, off, instanceStaging, off, bytes);
      counters.uploads += 1; counters.uploadedBytes += bytes;
      entry.content = ++contentSerial;
    }

    // packQuantizedInstances copies the stream's five words per instance and
    // adds the mesh index.
    function packQuantizedInstances(entry: any) {
      var mesh = entry.mesh;
      var words = mesh._quantizedTRS.words;
      for (var j = 0; j < entry.count; j++) {
        var w = (entry.first + j) * SCENE_GPU_DRIVEN_QINSTANCE_WORDS;
        var s5 = j * 5;
        instanceU32[w] = words[s5];
        instanceU32[w + 1] = words[s5 + 1];
        instanceU32[w + 2] = words[s5 + 2];
        instanceU32[w + 3] = words[s5 + 3];
        instanceU32[w + 4] = words[s5 + 4];
        instanceU32[w + 5] = entry.index;
      }
      uploadRecords(entry, 0, entry.count);
      // The float arrays stay unread: the CPU expansion is a fallback, not part of this path.
      entry.transforms = null;
      entry.colors = null;
      entry.revision = mesh._instanceStreamRevision || 0;
      entry._fullPacked = true;
    }

    // packInstances writes one mesh's records into the staging copy and
    // uploads that range. transforms may be a Float32Array or a plain Array.
    function packInstances(entry: any) {
      if (quantized) return packQuantizedInstances(entry);
      var mesh = entry.mesh, transforms = mesh.transforms, colors = hooks.instancedMeshColorData(mesh, entry.count);
      var dirty = mesh._instanceDirtyRange || mesh.instanceDirtyRange || null;
      var dirtyStart = dirty && typeof dirty.start === "number" ? dirty.start : dirty && typeof dirty.offset === "number" ? dirty.offset : mesh._dirtyStart;
      var dirtyEnd = dirty && typeof dirty.end === "number" ? dirty.end : dirty && typeof dirty.count === "number" ? dirtyStart + dirty.count : mesh._dirtyEnd;
      var hasRange = typeof dirtyStart === "number" && typeof dirtyEnd === "number" && dirtyStart >= 0 && dirtyEnd > dirtyStart && dirtyEnd <= entry.count;
      var transformChange = mesh._gosxTransformChange;
      var colorChange = mesh._gosxColorChange;
      var hasChanges = !!(transformChange && Number.isFinite(transformChange.revision)) || !!(colorChange && Number.isFinite(colorChange.revision));
      var sameSources = entry._fullPacked && entry.transforms === transforms && entry.colors === mesh.colors;
      var ranges: number[][] = [];
      function addRange(lo: number, hi: number) {
        if (!(hi > lo)) return;
        var at = 0;
        while (at < ranges.length && ranges[at][1] < lo) at++;
        var mergedLo = lo, mergedHi = hi, end = at;
        while (end < ranges.length && ranges[end][0] <= mergedHi) {
          mergedLo = Math.min(mergedLo, ranges[end][0]);
          mergedHi = Math.max(mergedHi, ranges[end][1]);
          end++;
        }
        ranges.splice(at, end - at, [mergedLo, mergedHi]);
      }
      function addChange(change: any, previousRevision: number) {
        if (!change || !Number.isFinite(change.revision) || change.revision === previousRevision) return;
        if (change.full === true || change.baseRevision !== previousRevision) { addRange(0, entry.count); return; }
        var pairs = change.ranges;
        if (!Array.isArray(pairs) || pairs.length % 2 !== 0) { addRange(0, entry.count); return; }
        for (var r = 0; r < pairs.length; r += 2) {
          var lo = pairs[r], hi = pairs[r + 1];
          if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi <= lo || hi > entry.count) { addRange(0, entry.count); return; }
          addRange(lo, hi);
        }
      }
      if (!sameSources) addRange(0, entry.count);
      else if (hasChanges) {
        addChange(transformChange, entry._streamTransformRevision || 0);
        addChange(colorChange, entry._streamColorRevision || 0);
        // A legacy revision may coexist with one revisioned attribute; without
        // metadata its dirty hint remains the only safe partial-update source.
        if (mesh.transformRevision !== (entry.tRev || 0)) {
          if (hasRange) addRange(dirtyStart | 0, dirtyEnd | 0); else addRange(0, entry.count);
        }
        if (mesh.colorRevision !== (entry.cRev || 0)) {
          if (hasRange) addRange(dirtyStart | 0, dirtyEnd | 0); else addRange(0, entry.count);
        }
      } else if (entry.revision !== (mesh._instanceStreamRevision || 0) || entry.tRev !== (mesh.transformRevision || 0) || entry.cRev !== (mesh.colorRevision || 0)) {
        if (hasRange) addRange(dirtyStart | 0, dirtyEnd | 0); else addRange(0, entry.count);
      }
      for (var span = 0; span < ranges.length; span++) {
        var lo = ranges[span][0], hi = ranges[span][1];
        for (var j = lo; j < hi; j++) {
          var w = (entry.first + j) * 24, t = j * 16;
          for (var k = 0; k < 16; k++) instanceF32[w + k] = transforms[t + k];
          instanceF32[w + 16] = colors ? colors[j * 4] : 1; instanceF32[w + 17] = colors ? colors[j * 4 + 1] : 1;
          instanceF32[w + 18] = colors ? colors[j * 4 + 2] : 1; instanceF32[w + 19] = colors ? colors[j * 4 + 3] : 1;
          instanceU32[w + 20] = entry.index; instanceU32[w + 21] = entry.pickBase ? entry.pickBase + j : 0; instanceU32[w + 22] = 0; instanceU32[w + 23] = 0;
        }
        uploadRecords(entry, lo, hi);
      }
      entry._fullPacked = true;
      entry.transforms = transforms; entry.colors = mesh.colors;
      entry.revision = mesh._instanceStreamRevision || 0; entry.tRev = mesh.transformRevision || 0; entry.cRev = mesh.colorRevision || 0;
      entry._streamTransformRevision = transformChange && Number.isFinite(transformChange.revision) ? transformChange.revision : 0;
      entry._streamColorRevision = colorChange && Number.isFinite(colorChange.revision) ? colorChange.revision : 0;
    }

    function resetVisibility() {
      if (total <= 0) return;
      if (!visibilityOnes || visibilityOnes.length < total) visibilityOnes = new Uint32Array(total).fill(1);
      device.queue.writeBuffer(buffers.visibility, 0, visibilityOnes, 0, total);
    }

    function writeView(v: any, view: any) {
      sceneGPUDrivenPackView(viewF32, viewU32, v * (SCENE_GPU_DRIVEN_VIEW_STRIDE / 4), view);
      device.queue.writeBuffer(buffers.views, v * SCENE_GPU_DRIVEN_VIEW_STRIDE, viewStaging, v * SCENE_GPU_DRIVEN_VIEW_STRIDE, SCENE_GPU_DRIVEN_VIEW_BYTES);
    }

    function dispatchCull(encoder: any, v: any) {
      var limits = device.limits || {};
      var maxDim = typeof limits.maxComputeWorkgroupsPerDimension === "number" && limits.maxComputeWorkgroupsPerDimension > 0
        ? limits.maxComputeWorkgroupsPerDimension
        : 65535;
      var groups = Math.max(1, Math.ceil(total / 64));
      var use2D = groups > maxDim;
      var name1D = quantized ? "cullQ" : "cull", name2D = quantized ? "cull2DQ" : "cull2D";
      if (use2D && !compute[name2D]) {
        startCompute(name2D, "gosx-gpu-driven-cull", quantized ? SCENE_GPU_DRIVEN_CULL_2D_Q_WGSL : SCENE_GPU_DRIVEN_CULL_2D_WGSL, "cull", ensureLayouts().cull);
      }
      var pass = encoder.beginComputePass({ label: "gosx-gpu-driven-cull" });
      if (use2D && compute[name2D]) {
        var gx = maxDim;
        var gy = Math.min(maxDim, Math.ceil(groups / gx));
        pass.setPipeline(compute[name2D]);
        pass.setBindGroup(0, cullGroups[v]);
        pass.dispatchWorkgroups(gx, gy, 1);
      } else {
        pass.setPipeline(compute[name1D]);
        pass.setBindGroup(0, cullGroups[v]);
        pass.dispatchWorkgroups(Math.min(groups, maxDim));
      }
      pass.end();
      counters.dispatches += 1;
    }

    // occlusionReady starts the Hi-Z pipelines on first use and reports
    // whether this frame can split the main pass.
    function occlusionReady() {
      if (!config.occlusion || failed === "downsample" || failed === "seed" || failed === "seedMS") return false;
      var l = ensureLayouts();
      startCompute("downsample", "gosx-gpu-driven-hiz-downsample", SCENE_GPU_DRIVEN_HIZ_DOWNSAMPLE_WGSL, "build", l.downsample);
      if (target.sampleCount > 1) {
        startCompute("seedMS", "gosx-gpu-driven-hiz-seed-ms", SCENE_GPU_DRIVEN_HIZ_SEED_MS_WGSL, "build", l.seedMS);
      } else {
        startCompute("seed", "gosx-gpu-driven-hiz-seed", SCENE_GPU_DRIVEN_HIZ_SEED_WGSL, "build", l.seed);
      }
      return !!compute.downsample && !!(target.sampleCount > 1 ? compute.seedMS : compute.seed);
    }

    // ensureHiZ sizes the pyramid for the depth target and uploads the level
    // table once per size.
    function ensureHiZ() {
      if (hiz.width === target.width && hiz.height === target.height) return;
      var layout = sceneGPUDrivenHiZLevels(target.width, target.height);
      hiz = { width: target.width, height: target.height, levels: layout.levels, total: layout.total };
      if (layout.total > capacityHzbFloats) {
        capacityHzbFloats = layout.total;
        replaceBuffer("hzb", Math.max(16, layout.total * 4), GPUBufferUsage.STORAGE);
        cullGroups = [null, null, null, null];
        levelGroups = [];
        seedGroup = null;
        seedGroupView = null;
      }
      if (!buffers.hzbLevels) {
        var maxBatches = Math.ceil(SCENE_GPU_DRIVEN_MAX_LEVELS / SCENE_GPU_DRIVEN_HIZ_LEVELS_PER_DISPATCH);
        replaceBuffer("hzbLevels", maxBatches * SCENE_GPU_DRIVEN_HIZ_STRIDE, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      }
      device.queue.writeBuffer(buffers.hzbLevels, 0, sceneGPUDrivenPackHiZ(target.width, target.height, hiz.levels));
    }

    function buildHiZ(encoder: any, depthView: any) {
      var l = ensureLayouts();
      var multisampled = target.sampleCount > 1;
      if (!seedGroup || seedGroupView !== depthView) {
        seedGroup = device.createBindGroup({ label: "gosx-gpu-driven-hiz-seed", layout: multisampled ? l.seedMS : l.seed, entries: [
          { binding: 0, resource: { buffer: buffers.hzbLevels, size: SCENE_GPU_DRIVEN_HIZ_BINDING_SIZE } },
          { binding: 1, resource: { buffer: buffers.hzb } },
          { binding: 2, resource: depthView },
        ] });
        seedGroupView = depthView;
      }
      var pass = encoder.beginComputePass({ label: "gosx-gpu-driven-hiz" });
      var level0 = hiz.levels[0];
      pass.setPipeline(multisampled ? compute.seedMS : compute.seed);
      pass.setBindGroup(0, seedGroup);
      pass.dispatchWorkgroups(Math.ceil(level0.width / 8), Math.ceil(level0.height / 8));
      if (hiz.levels.length > SCENE_GPU_DRIVEN_HIZ_LEVELS_PER_DISPATCH) pass.setPipeline(compute.downsample);
      var batch = 1;
      for (var k = SCENE_GPU_DRIVEN_HIZ_LEVELS_PER_DISPATCH; k < hiz.levels.length; k += SCENE_GPU_DRIVEN_HIZ_LEVELS_PER_DISPATCH, batch++) {
        if (!levelGroups[batch]) {
          levelGroups[batch] = device.createBindGroup({ label: "gosx-gpu-driven-hiz-level-" + k, layout: l.downsample, entries: [
            { binding: 0, resource: { buffer: buffers.hzbLevels, offset: batch * SCENE_GPU_DRIVEN_HIZ_STRIDE, size: SCENE_GPU_DRIVEN_HIZ_BINDING_SIZE } },
            { binding: 1, resource: { buffer: buffers.hzb } },
          ] });
        }
        pass.setBindGroup(0, levelGroups[batch]);
        pass.dispatchWorkgroups(Math.ceil(hiz.levels[k].width / 8), Math.ceil(hiz.levels[k].height / 8));
      }
      pass.end();
      counters.dispatches += batch;
    }

    function deactivate(why: any) {
      active = false;
      reason = why;
      owned = [];
      occlusion.thisFrame = false;
      occlusion.lastFrame = false;
      return false;
    }


    function ownedEntry(mesh: any) {
      if (!active || !mesh || typeof mesh.id !== "string") return null;
      var entry = records.get(mesh.id);
      return entry && entry.serial === frameSerial ? entry : null;
    }

    function publish(mount: any) {
      if (!mount || typeof mount.setAttribute !== "function") return;
      var values = [
        ["active", active ? "true" : "false"],
        ["reason", reason],
        ["meshes", String(owned.length)],
        ["instances", String(active ? total : 0)],
        ["occlusion", occlusion.thisFrame ? "true" : "false"],
        ["dispatches", String(counters.dispatches)],
        ["uploads", String(counters.uploads)],
        ["quantized", active && quantized ? "true" : "false"],
        ["camera-visible", String(readback.camera)],
        ["late-visible", String(readback.late)],
        ["shadow-casters", String(readback.shadow)],
      ];
      var signature = values.join(";");
      if (signature === published) return;
      published = signature;
      for (var i = 0; i < values.length; i++) {
        mount.setAttribute("data-gosx-scene3d-webgpu-gpu-driven-" + values[i][0], values[i][1]);
      }
    }

    return {
      // beginFrame decides whether the host runs this frame, uploads changed
      // records, resets the indirect args and culls the camera view. frame:
      // { viewProjection, camera, width, height, sampleCount, targetFormat,
      // materials, opaque } where opaque is the renderer's opaque instanced list.
      beginFrame: function(bundle: any, encoder: any, frame: any) {
        frameSerial += 1;
        counters.dispatches = 0;
        counters.uploads = 0;
        counters.uploadedBytes = 0;
        counters.draws = 0;
        counters.shadowDraws = 0;
        cameraSlot = 0;
        // The next bundle may leave culling to this host only while it draws.
        if (bundle && bundle.gpuDriven) bundle.gpuDriven.hostCulls = false;
        occlusion.prepared = false;
        occlusion.split = false;
        occlusion.resolveTargets = [];
        occlusion.timestamps = null;
        config = sceneGPUDrivenConfig(bundle && bundle.gpuDriven);
        if (disposed) return deactivate("disposed");
        if (!config) return deactivate("off");
        if (failed) return deactivate("pipeline-failed:" + failed);
        if (!encoder || typeof encoder.beginComputePass !== "function") return deactivate("unsupported");
        var limits = device.limits || {};
        if (typeof limits.maxStorageBuffersInVertexStage === "number" && limits.maxStorageBuffersInVertexStage < 1) return deactivate("unsupported");
        target.width = Math.max(1, Math.floor(frame.width || 1));
        target.height = Math.max(1, Math.floor(frame.height || 1));
        target.sampleCount = Math.max(1, Math.floor(frame.sampleCount || 1));
        target.format = String(frame.targetFormat || "");
        target.specular = !!frame.specular;
        var selection = selectOwned(Array.isArray(frame.opaque) ? frame.opaque : [], frame.materials || [], sceneGPUDrivenMaxInstances(limits));
        if (selection.list.length === 0 && !selection.warming) return deactivate("no-eligible-meshes");
        var l = ensureLayouts();
        var cullName = quantized ? "cullQ" : "cull";
        startCompute(cullName, "gosx-gpu-driven-cull", quantized ? SCENE_GPU_DRIVEN_CULL_Q_WGSL : SCENE_GPU_DRIVEN_CULL_WGSL, "cull", l.cull);
        var shadowReady = ensureShadowPipeline();
        if (!compute[cullName] || !shadowReady || selection.list.length === 0) return deactivate("warming");
        var grew = ensureCapacity(selection.instances, selection.list.length);
        var relayout = grew || selection.key !== layoutKey;
        owned = [];
        var bases = pickBases(bundle);
        for (var i = 0; i < selection.list.length; i++) {
          var pick = selection.list[i];
          var entry = records.get(pick.mesh.id);
          if (!entry) {
            entry = { transforms: null, colors: null, revision: -1, tRev: -1, cRev: -1 };
            records.set(pick.mesh.id, entry);
          }
          entry.mesh = pick.mesh;
          entry.count = pick.count;
          entry.geom = pick.geom;
          entry.radius = pick.radius;
          entry.castShadow = pick.castShadow;
          entry.pipeline = pick.pipeline;
          entry.instanceGroup = pick.instanceGroup;
          entry.surface = pick.surface;
          entry.doubleSided = pick.doubleSided;
          entry.serial = frameSerial;
          var pickBase = bases.get(pick.mesh) || 0;
          if (entry.pickBase !== pickBase) entry._fullPacked = false;
          entry.pickBase = pickBase;
          owned.push(entry);
        }
        records.forEach(function(entry, id) {
          if (entry.serial !== frameSerial) records.delete(id);
        });
        if (relayout) {
          layoutKey = selection.key;
          writeMeshTable();
          // Records moved or the buffer is new: every one has to be written.
          for (var moved = 0; moved < owned.length; moved++) owned[moved]._fullPacked = false;
        }
        for (var m = 0; m < owned.length; m++) {
          var record = owned[m];
          var mesh = record.mesh;
          // A quantized batch is compared by revision alone: reading its
          // transforms or colors would expand the stream on the CPU.
          var change = quantized ? null : mesh._gosxTransformChange;
          if (!record._fullPacked || record.revision !== (mesh._instanceStreamRevision || 0) || !quantized && (
            record.transforms !== mesh.transforms || record.colors !== mesh.colors ||
            (change && Number.isFinite(change.revision) && change.revision !== record._streamTransformRevision) ||
            record.tRev !== (mesh.transformRevision || 0) ||
            record.cRev !== (mesh.colorRevision || 0))) {
            packInstances(record);
          }
          if (!quantized) applyRing(record);
        }
        if (quantized && !relayout) writeCells();
        occlusion.thisFrame = occlusionReady();
        if (occlusion.thisFrame) ensureHiZ();
        if (relayout || (occlusion.thisFrame && !occlusion.lastFrame)) resetVisibility();
        occlusion.lastFrame = occlusion.thisFrame;
        ensureBindGroups();
        device.queue.writeBuffer(buffers.args, 0, argsTemplate, 0, owned.length * 16);
        var levels = occlusion.thisFrame ? hiz.levels : null;
        var cameraView = {
          viewProj: frame.viewProjection, width: target.width, height: target.height,
          eye: frame.camera || null, total: total, slot: 0, phase: 0, levels: levels,
        };
        writeView(0, cameraView);
        if (occlusion.thisFrame) {
          cameraView.slot = 1;
          cameraView.phase = 1;
          writeView(1, cameraView);
        }
        lightDispatched.fill(0);
        lastView.viewProjection.set(frame.viewProjection);
        sceneGPUDrivenFrustumPlanes(lastView.viewProjection, lastView.planes, 0);
        lastView.width = target.width;
        lastView.height = target.height;
        active = true;
        // The controller runs from another chunk, where the renderer's private
        // state has other names. The frame's bundle reaches both.
        bundle._gosxGPUDrivenHost = this;
        if (bundle.gpuDriven) bundle.gpuDriven.hostCulls = true;
        reason = occlusion.thisFrame ? "occlusion" : "frustum";
        var cullEnc = !frame.inlineCull && typeof device.createCommandEncoder === "function"
          ? device.createCommandEncoder({ label: "gosx-gpu-driven-cull" })
          : encoder;
        dispatchCull(cullEnc, 0);
        if (cullEnc !== encoder && device.queue && typeof device.queue.submit === "function") {
          device.queue.submit([cullEnc.finish()]);
        }
        return true;
      },

      owns: function(mesh: any) {
        return !!ownedEntry(mesh);
      },

      // drawMesh draws one owned mesh's current camera list. The caller has
      // bound the frame, material and any Selena parameters.
      drawMesh: function(pass: any, mesh: any, depthWrite: any, bindings?: any) {
        var entry = ownedEntry(mesh);
        if (!entry || depthWrite === false) return false;
        var lod = entry.lodSerial === frameSerial ? entry.lod : null;
        var fragment = entry.surface ? entry.surface.fragment : shaderModules.pbrFragment;
        var normalStage = hooks.normalPassStage ? hooks.normalPassStage(fragment, entry.doubleSided ? "none" : "back") : null;
        // A level-of-detail batch draws everything from its own list in the
        // early pass; it has no late list.
        if (lod && cameraSlot !== 0 && !normalStage) return true;
        // While the normal pipeline compiles, the renderer draws the mesh itself.
        var pipeline = normalStage ? ensurePBRPipeline(entry.surface, null, entry.doubleSided, normalStage) : entry.pipeline;
        if (!pipeline) return false;
        var geom = entry.geom;
        if (!bindings || bindings.pipeline !== pipeline) pass.setPipeline(pipeline);
        if (!bindings || bindings.instanceSlot !== entry.instanceGroup) pass.setBindGroup(entry.instanceGroup, instancesGroup);
        if (bindings) {
          bindings.pipeline = pipeline;
          bindings.instanceSlot = entry.instanceGroup;
        }
        var levels = lod ? lod.geometry : [geom];
        for (var level = 0; level < levels.length; level++) {
          var mesh3 = levels[level];
          pass.setVertexBuffer(0, hooks.ensureInstancedGeometryGPUBuffer(mesh3, "_gosxWGPUInstancedPositionBuffer", mesh3.positions));
          pass.setVertexBuffer(1, hooks.ensureInstancedGeometryGPUBuffer(mesh3, "_gosxWGPUInstancedNormalBuffer", mesh3.normals));
          pass.setVertexBuffer(2, hooks.ensureInstancedGeometryGPUBuffer(mesh3, "_gosxWGPUInstancedUVBuffer", mesh3.uvs));
          pass.setVertexBuffer(3, hooks.ensureInstancedGeometryGPUBuffer(mesh3, "_gosxWGPUInstancedTangentBuffer", mesh3.tangents));
          if (lod) {
            pass.setVertexBuffer(4, lod.visible, level * entry.count * 4, entry.count * 4);
            pass.drawIndirect(lod.args, level * 20);
            counters.draws += 1;
            continue;
          }
          // The normal pass runs after both camera passes, so it draws both lists.
          for (var slot = normalStage ? 0 : cameraSlot; slot <= cameraSlot; slot++) {
            pass.setVertexBuffer(4, buffers.visible, (entry.listBase + slot * entry.count) * 4, entry.count * 4);
            pass.drawIndirect(buffers.args, (entry.argsBase + slot) * 16);
            counters.draws += 1;
          }
        }
        return true;
      },

      // The next four methods serve the gpu-driven controller, which runs after
      // beginFrame and before the frame's draws.

      // batch describes one owned mesh: its records start at first, and content
      // changes whenever they are written.
      batch: function(id: string) {
        var entry = records.get(id);
        if (!active || !entry || entry.serial !== frameSerial) return null;
        return { mesh: entry.mesh, count: entry.count, first: entry.first, radius: entry.radius, content: entry.content || 0, geometry: entry.geom };
      },

      view: function() {
        return active ? lastView : null;
      },

      geometry: function(mesh: any) {
        var raw = hooks.getInstancedGeometry(mesh);
        return raw && raw.indices && typeof hooks.unindexInstancedGeometry === "function" ? hooks.unindexInstancedGeometry(raw) : raw;
      },

      // setLOD draws an owned mesh this frame from the controller's lists:
      // lod = { args, visible, geometry: one vertex set per level }.
      setLOD: function(id: string, lod: any) {
        var entry = records.get(id);
        if (!active || !entry || entry.serial !== frameSerial) return false;
        entry.lod = lod;
        entry.lodSerial = frameSerial;
        // Cached draw commands recorded before this batch had levels are stale.
        if (!lodShown.has(id)) {
          lodShown.add(id);
          if (typeof hooks.onResourceReady === "function") hooks.onResourceReady();
        }
        return true;
      },

      setTransformRing: function(id: string, ring: any) {
        if (ring) rings.set(id, ring);
        else rings.delete(id);
      },

      // lightView culls every shadow caster for one shadow light. Call it
      // before the light's shadow pass. With shadow culling off the planes
      // accept everything, so casters still draw from one list.
      lightView: function(encoder: any, lightMatrix: any, lightSlot: any) {
        if (!active || !lightMatrix) return false;
        var light = lightSlot === 1 ? 1 : 0;
        var v = 2 + light;
        writeView(v, {
          viewProj: lightMatrix, passAll: !config.shadowCulling, width: target.width, height: target.height,
          eye: null, total: total, slot: v, phase: 2, levels: null,
        });
        dispatchCull(encoder, v);
        lightDispatched[light] = frameSerial;
        return true;
      },

      // drawShadowMesh draws one owned mesh's casters for a shadow light. The
      // caller has bound group 0 (the shadow uniform at its dynamic offset).
      drawShadowMesh: function(pass: any, mesh: any, lightSlot: any, alreadyBound = false) {
        var entry = ownedEntry(mesh);
        var light = lightSlot === 1 ? 1 : 0;
        if (!entry || lightDispatched[light] !== frameSerial) return false;
        var pipeline = renderPipelines.get(shadowKey());
        if (!pipeline) return false;
        var slot = 2 + light;
        var geom = entry.geom;
        if (!alreadyBound) {
          pass.setPipeline(pipeline);
          pass.setBindGroup(1, instancesGroup);
        }
        pass.setVertexBuffer(0, hooks.ensureInstancedGeometryGPUBuffer(geom, "_gosxWGPUInstancedShadowPositionBuffer", geom.positions));
        pass.setVertexBuffer(1, buffers.visible, (entry.listBase + slot * entry.count) * 4, entry.count * 4);
        pass.drawIndirect(buffers.args, (entry.argsBase + slot) * 16);
        counters.shadowDraws += 1;
        return true;
      },

      // splitsMainPass reports whether this frame splits the main pass for
      // two-phase occlusion. Such a frame cannot use a render bundle.
      splitsMainPass: function() {
        return active && occlusion.thisFrame;
      },

      // prepareMainPass moves the resolve target and the end timestamp off the
      // main pass descriptor. The late pass puts them back, so a split frame
      // resolves once and times the whole main pass.
      prepareMainPass: function(descriptor: any) {
        if (!active || !occlusion.thisFrame || !descriptor) return false;
        var splitState = sceneGPUDrivenSplitState(descriptor);
        if (splitState) {
          splitState.hizDone = false;
          splitState.latePass = null;
          splitState.hzb = null;
        }
        occlusion.resolveTargets = (descriptor.colorAttachments || []).map((color: any) => {
          const target = color && color.resolveTarget;
          if (color) delete color.resolveTarget;
          return target;
        });
        var stamps = descriptor.timestampWrites;
        if (stamps && stamps.endOfPassWriteIndex !== undefined) {
          occlusion.timestamps = { querySet: stamps.querySet, endOfPassWriteIndex: stamps.endOfPassWriteIndex };
          descriptor.timestampWrites = { querySet: stamps.querySet, beginningOfPassWriteIndex: stamps.beginningOfPassWriteIndex };
        }
        occlusion.prepared = true;
        return true;
      },

      // splitMainPass ends the early pass, builds the Hi-Z pyramid from its
      // depth, culls the camera again against it, and opens the late pass
      // that loads color and depth. It draws the owned meshes' late lists
      // through hooks.drawInstancedMeshes and returns the pass the renderer
      // keeps drawing into. Without a split it returns pass unchanged.
      splitMainPass: function(encoder: any, pass: any, descriptor: any, frameBindGroup: any, materials: any, opaque: any) {
        if (!occlusion.prepared || occlusion.split) return pass;
        occlusion.split = true;
        var splitState = sceneGPUDrivenSplitState(descriptor);
        var depthView = descriptor.depthStencilAttachment.view;
        var alreadySplit = !!(splitState && splitState.hizDone && splitState.latePass === pass);
        var latePass = pass;
        if (!alreadySplit) {
          pass.end();
          buildHiZ(encoder, depthView);
          dispatchCull(encoder, 1);
          var colorAttachments = descriptor.colorAttachments.map((color: any, index: number) => ({
            ...color, loadOp: "load", storeOp: "store", resolveTarget: occlusion.resolveTargets[index],
          }));
          var late = {
            label: "gosx-gpu-driven-late",
            colorAttachments: colorAttachments,
            depthStencilAttachment: { view: depthView, depthLoadOp: "load", depthStoreOp: "store" },
          };
          if (occlusion.timestamps) Object.assign(late, {timestampWrites: occlusion.timestamps});
          latePass = encoder.beginRenderPass(late);
          if (splitState) {
            splitState.hizDone = true;
            splitState.latePass = latePass;
          }
        } else if (!latePass) {
          dispatchCull(encoder, 1);
        }
        cameraSlot = 1;
        var lateMeshes = [];
        for (var i = 0; i < opaque.length; i++) {
          if (ownedEntry(opaque[i])) lateMeshes.push(opaque[i]);
        }
        if (lateMeshes.length > 0) {
          latePass.setBindGroup(0, frameBindGroup);
          hooks.drawInstancedMeshes(latePass, lateMeshes, materials, "opaque", true);
        }
        return latePass;
      },

      // encodeLateCull builds this host's Hi-Z pyramid from the early pass's
      // depth and culls the camera's late slot against it, directly on the
      // frame encoder between the early and late render passes. It submits
      // nothing: the caller owns the encoder and its single submit.
      encodeLateCull: function(encoder: any, depthView: any): boolean {
        if (!active || !occlusion.thisFrame) return false;
        buildHiZ(encoder, depthView);
        dispatchCull(encoder, 1);
        return true;
      },

      // drawLatePass draws the owned meshes' late lists into the late pass
      // the caller opened on the frame encoder.
      drawLatePass: function(pass: any, frameBindGroup: any, materials: any, opaque: any): void {
        cameraSlot = 1;
        var lateMeshes = [];
        for (var i = 0; i < (opaque || []).length; i++) {
          if (ownedEntry(opaque[i])) lateMeshes.push(opaque[i]);
        }
        if (lateMeshes.length > 0) {
          pass.setBindGroup(0, frameBindGroup);
          hooks.drawInstancedMeshes(pass, lateMeshes, materials, "opaque", true);
        }
      },

      // A later color capture (for transmission) can open a third pass. Restore
      // every MSAA resolve removed from its descriptor by prepareMainPass.
      resumeMainPass: function(descriptor: any) {
        if (!occlusion.prepared) return;
        descriptor.colorAttachments.forEach((color: any, index: number) => {
          if (occlusion.resolveTargets[index] !== undefined) color.resolveTarget = occlusion.resolveTargets[index];
        });
      },

      // finishEncoding copies the indirect args to the readback buffer once
      // per frame when no earlier copy is still mapping (telemetry only).
      finishEncoding: function(encoder: any) {
        if (!active || readback.busy || typeof encoder.copyBufferToBuffer !== "function" || !(typeof window !== "undefined" && (window as any).__gosx_scene3d_gpu_driven_readback)) return false;
        if (!buffers.readback) {
          buffers.readback = device.createBuffer({ label: "gosx.gpu-driven.readback", size: capacityMeshes * 64, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        }
        if (typeof buffers.readback.mapAsync !== "function") return false;
        encoder.copyBufferToBuffer(buffers.args, 0, buffers.readback, 0, owned.length * 64);
        readback.pending = true;
        readback.meshes = owned.length;
        return true;
      },

      // endFrame runs after submit. It maps the readback copy, if one was
      // made, and publishes data-gosx-scene3d-webgpu-gpu-driven-* on mount.
      endFrame: function(mount: any) {
        if (readback.pending && !readback.busy) {
          readback.pending = false;
          readback.busy = true;
          var copy = buffers.readback;
          var meshes = readback.meshes;
          copy.mapAsync(typeof GPUMapMode !== "undefined" ? GPUMapMode.READ : 1).then(function() {
            if (disposed) {
              try { copy.unmap(); } catch (_err) {}
              try { copy.destroy(); } catch (_err) {}
              readback.busy = false;
              return;
            }
            var words = new Uint32Array(copy.getMappedRange(0, meshes * 64).slice(0));
            copy.unmap();
            var sums = [0, 0, 0, 0];
            for (var m = 0; m < meshes; m++) {
              for (var s = 0; s < 4; s++) sums[s] += words[(m * 4 + s) * 4 + 1];
            }
            readback.camera = sums[0] + sums[1];
            readback.late = sums[1];
            readback.shadow = sums[2] + sums[3];
            readback.busy = false;
          }).catch(function() {
            if (disposed) { try { copy.destroy(); } catch (_err) {} }
            readback.busy = false;
          });
        }
        publish(mount);
        return this.stats();
      },

      stats: function() {
        return {
          gpuDrivenActive: active,
          gpuDrivenReason: reason,
          gpuDrivenMeshes: owned.length,
          gpuDrivenInstances: active ? total : 0,
          gpuDrivenOcclusion: active && occlusion.thisFrame,
          gpuDrivenDispatches: counters.dispatches,
          gpuDrivenUploads: counters.uploads,
          gpuDrivenUploadedBytes: counters.uploadedBytes,
          gpuDrivenQuantized: active && quantized,
          gpuDrivenInstanceBufferBytes: buffers.instances ? capacityInstances * instanceBytes : 0,
          gpuDrivenInstanceRecordBytes: instanceBytes,
          gpuDrivenDraws: counters.draws,
          gpuDrivenShadowDraws: counters.shadowDraws,
          gpuDrivenCameraVisible: readback.camera,
          gpuDrivenLateVisible: readback.late,
          gpuDrivenShadowCasters: readback.shadow,
        };
      },

      dispose: function() {
        disposed = true;
        active = false;
        var names = Object.keys(buffers);
        for (var i = 0; i < names.length; i++) {
          var key = names[i];
          if (buffers[key] && (key !== "readback" || !readback.busy)) {
            buffers[key].destroy();
          }
          buffers[key] = null;
        }
        records.clear();
        rings.clear();
        lodShown.clear();
        renderPipelines.clear();
        owned = [];
      },
    };
  }

  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    Object.assign(window.__gosx_scene3d_api, {
      createSceneGPUDrivenHost,
      sceneGPUDrivenConfig,
      sceneGPUDrivenMeshEligible,
      sceneGPUDrivenHiZLevels,
      sceneGPUDrivenPackHiZ,
      sceneGPUDrivenFrustumPlanes,
      sceneGPUDrivenPackView,
      sceneGPUDrivenMaxInstances,
      sceneGPUDrivenInstanceCapacity,
      sceneGPUDrivenPBRVertexWGSL,
      sceneGPUDrivenShadowVertexWGSL,
      SCENE_GPU_DRIVEN_CULL_WGSL,
      SCENE_GPU_DRIVEN_CULL_Q_WGSL,
      sceneGPUDrivenQuantizedMesh,
      SCENE_GPU_DRIVEN_HIZ_DOWNSAMPLE_WGSL,
      SCENE_GPU_DRIVEN_HIZ_SEED_WGSL,
      SCENE_GPU_DRIVEN_HIZ_SEED_MS_WGSL,
    });
  }
