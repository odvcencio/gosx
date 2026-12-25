  // WGSL of the NeDO network that drives a deformable body.
  // =========================================================================
  // Part 1: Eos NeDO v4 WGSL Shaders (144-byte NeDOUniforms)
  // =========================================================================

  const WGSL_NEDO_UNIFORMS = [
    "struct NeDOUniforms {",
    "  num_verts: u32,",
    "  latent_dim: u32,",
    "  k_his: u32,",
    "  input_dim: u32,",
    "  rms_num_groups: u32,",
    "  pool_num_groups: u32,",
    "  rms_eps: f32,",
    "  ln_eps: f32,",
    "  max_log_scale_delta: f32,",
    "  scale_min: f32,",
    "  scale_max: f32,",
    "  local_scale_max: f32,",
    "  off_enc_w1: u32,",
    "  off_enc_b1: u32,",
    "  off_enc_w2: u32,",
    "  off_enc_b2: u32,",
    "  off_agg_ln_w: u32,",
    "  off_agg_ln_b: u32,",
    "  off_agg_w1: u32,",
    "  off_agg_b1: u32,",
    "  off_agg_w2: u32,",
    "  off_agg_b2: u32,",
    "  off_dir_ln_w: u32,",
    "  off_dir_ln_b: u32,",
    "  off_dir_w1: u32,",
    "  off_dir_b1: u32,",
    "  off_dir_w2: u32,",
    "  off_dir_b2: u32,",
    "  off_scale_ln_w: u32,",
    "  off_scale_ln_b: u32,",
    "  off_scale_w1: u32,",
    "  off_scale_b1: u32,",
    "  off_scale_w2: u32,",
    "  off_scale_b2: u32,",
    "  agg_flags: u32,",
    "  out_flags: u32,",
    "}",
  ].join("\n");

  const WGSL_NEDO_GELU = [
    "fn gelu_tanh(x: f32) -> f32 {",
    "  let x3 = x * x * x;",
    "  let inner = clamp(0.7978845608 * (x + 0.044715 * x3), -15.0, 15.0);",
    "  return 0.5 * x * (1.0 + tanh(inner));",
    "}",
  ].join("\n");

  const WGSL_NEDO_SCALE_POOL_PART = [
    WGSL_NEDO_UNIFORMS,
    "@group(0) @binding(0) var<uniform> u: NeDOUniforms;",
    "@group(0) @binding(1) var<storage, read> v1: array<f32>;",
    "@group(0) @binding(2) var<storage, read_write> pool_partials: array<f32>;",
    "var<workgroup> smem: array<f32, 256>;",
    "@compute @workgroup_size(256, 1, 1)",
    "fn nedo_scale_pool_part(",
    "  @builtin(local_invocation_id) lid: vec3<u32>,",
    "  @builtin(workgroup_id) wid: vec3<u32>,",
    ") {",
    "  let c = wid.y;",
    "  if (c >= u.latent_dim || wid.x >= u.pool_num_groups) { return; }",
    "  let stride_grid = u.pool_num_groups * 256u;",
    "  var acc: f32 = 0.0;",
    "  var i = wid.x * 256u + lid.x;",
    "  loop {",
    "    if (i >= u.num_verts) { break; }",
    "    acc = acc + v1[i * u.latent_dim + c];",
    "    i = i + stride_grid;",
    "  }",
    "  smem[lid.x] = acc;",
    "  workgroupBarrier();",
    "  var step: u32 = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { smem[lid.x] = smem[lid.x] + smem[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  if (lid.x == 0u) { pool_partials[c * u.pool_num_groups + wid.x] = smem[0]; }",
    "}",
  ].join("\n");

  const WGSL_NEDO_SCALE_FINALIZE = [
    WGSL_NEDO_UNIFORMS,
    WGSL_NEDO_GELU,
    "@group(0) @binding(0) var<uniform> u: NeDOUniforms;",
    "@group(0) @binding(1) var<storage, read> pool_partials: array<f32>;",
    "@group(0) @binding(2) var<storage, read> weights: array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> scale_state: array<f32>;",
    "var<workgroup> v_bar: array<f32, 128>;",
    "var<workgroup> reduce_buf: array<f32, 256>;",
    "@compute @workgroup_size(256, 1, 1)",
    "fn nedo_scale_finalize(@builtin(local_invocation_id) lid: vec3<u32>) {",
    "  if (u.latent_dim == 0u || u.latent_dim > 128u) { return; }",
    "  let h = u.latent_dim;",
    "  let inv_n = 1.0 / max(f32(u.num_verts), 1.0);",
    "  var ch_val: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    let base = lid.x * u.pool_num_groups;",
    "    var s: f32 = 0.0;",
    "    for (var g: u32 = 0u; g < u.pool_num_groups; g = g + 1u) { s = s + pool_partials[base + g]; }",
    "    ch_val = s * inv_n;",
    "    v_bar[lid.x] = ch_val;",
    "  }",
    "  reduce_buf[lid.x] = ch_val;",
    "  workgroupBarrier();",
    "  var step: u32 = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let mean = reduce_buf[0] / f32(h);",
    "  workgroupBarrier();",
    "  var sq_diff: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    let diff = v_bar[lid.x] - mean;",
    "    sq_diff = diff * diff;",
    "  }",
    "  reduce_buf[lid.x] = sq_diff;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let inv_std = 1.0 / sqrt(reduce_buf[0] / f32(h) + u.ln_eps);",
    "  workgroupBarrier();",
    "  if (lid.x < h) {",
    "    v_bar[lid.x] = (v_bar[lid.x] - mean) * inv_std * weights[u.off_scale_ln_w + lid.x] + weights[u.off_scale_ln_b + lid.x];",
    "  }",
    "  workgroupBarrier();",
    "  var contrib: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    var pre = weights[u.off_scale_b1 + lid.x];",
    "    let row = u.off_scale_w1 + lid.x * h;",
    "    for (var k: u32 = 0u; k < h; k = k + 1u) { pre = pre + weights[row + k] * v_bar[k]; }",
    "    contrib = weights[u.off_scale_w2 + lid.x] * gelu_tanh(pre);",
    "  }",
    "  reduce_buf[lid.x] = contrib;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  if (lid.x == 0u) {",
    "    let raw_l = weights[u.off_scale_b2] + reduce_buf[0];",
    "    let finite_l = select(0.0, raw_l, abs(raw_l) < 1e30);",
    "    let l = clamp(finite_l, -u.max_log_scale_delta, u.max_log_scale_delta);",
    "    let s_prev = scale_state[0];",
    "    let s_new = clamp(s_prev * exp(l), u.scale_min, u.scale_max);",
    "    scale_state[0] = s_new;",
    "    scale_state[2] = l;",
    "    scale_state[3] = s_prev;",
    "  }",
    "}",
  ].join("\n");

  // Single-workgroup coalesced channel pool + LayerNorm + Scale MLP (replaces scale_pool_part + scale_finalize).
  const WGSL_NEDO_SCALE_FUSED = [
    WGSL_NEDO_UNIFORMS,
    WGSL_NEDO_GELU,
    "@group(0) @binding(0) var<uniform> u: NeDOUniforms;",
    "@group(0) @binding(1) var<storage, read> v1: array<f32>;",
    "@group(0) @binding(2) var<storage, read> weights: array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> scale_state: array<f32>;",
    "var<workgroup> pool_smem: array<f32, 256>;",
    "var<workgroup> v_bar: array<f32, 128>;",
    "var<workgroup> reduce_buf: array<f32, 256>;",
    "@compute @workgroup_size(256, 1, 1)",
    "fn nedo_scale_fused(@builtin(local_invocation_id) lid: vec3<u32>) {",
    "  let h = u.latent_dim;",
    "  if (h == 0u || h > 128u) { return; }",
    "  let nRows = 256u / h;",
    "  let laneR = lid.x / h;",
    "  let laneC = lid.x - laneR * h;",
    "  var pAcc: f32 = 0.0;",
    "  if (laneR < nRows) {",
    "    for (var i: u32 = laneR; i < u.num_verts; i = i + nRows) {",
    "      pAcc = pAcc + v1[i * h + laneC];",
    "    }",
    "  }",
    "  pool_smem[lid.x] = pAcc;",
    "  workgroupBarrier();",
    "  let inv_n = 1.0 / max(f32(u.num_verts), 1.0);",
    "  var ch_val: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    var s: f32 = 0.0;",
    "    for (var r: u32 = 0u; r < nRows; r = r + 1u) { s = s + pool_smem[r * h + lid.x]; }",
    "    ch_val = s * inv_n;",
    "    v_bar[lid.x] = ch_val;",
    "  }",
    "  reduce_buf[lid.x] = ch_val;",
    "  workgroupBarrier();",
    "  var step: u32 = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let mean = reduce_buf[0] / f32(h);",
    "  workgroupBarrier();",
    "  var sq_diff: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    let diff = v_bar[lid.x] - mean;",
    "    sq_diff = diff * diff;",
    "  }",
    "  reduce_buf[lid.x] = sq_diff;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  let inv_std = 1.0 / sqrt(reduce_buf[0] / f32(h) + u.ln_eps);",
    "  workgroupBarrier();",
    "  if (lid.x < h) {",
    "    v_bar[lid.x] = (v_bar[lid.x] - mean) * inv_std * weights[u.off_scale_ln_w + lid.x] + weights[u.off_scale_ln_b + lid.x];",
    "  }",
    "  workgroupBarrier();",
    "  var contrib: f32 = 0.0;",
    "  if (lid.x < h) {",
    "    var pre = weights[u.off_scale_b1 + lid.x];",
    "    let row = u.off_scale_w1 + lid.x * h;",
    "    let hAligned4 = h & ~3u;",
    "    for (var k: u32 = 0u; k < hAligned4; k = k + 4u) {",
    "      pre = pre + weights[row + k] * v_bar[k] + weights[row + k + 1u] * v_bar[k + 1u] + weights[row + k + 2u] * v_bar[k + 2u] + weights[row + k + 3u] * v_bar[k + 3u];",
    "    }",
    "    for (var k: u32 = hAligned4; k < h; k = k + 1u) { pre = pre + weights[row + k] * v_bar[k]; }",
    "    contrib = weights[u.off_scale_w2 + lid.x] * gelu_tanh(pre);",
    "  }",
    "  reduce_buf[lid.x] = contrib;",
    "  workgroupBarrier();",
    "  step = 128u;",
    "  loop {",
    "    if (step == 0u) { break; }",
    "    if (lid.x < step) { reduce_buf[lid.x] = reduce_buf[lid.x] + reduce_buf[lid.x + step]; }",
    "    workgroupBarrier();",
    "    step = step >> 1u;",
    "  }",
    "  if (lid.x == 0u) {",
    "    let raw_l = weights[u.off_scale_b2] + reduce_buf[0];",
    "    let finite_l = select(0.0, raw_l, abs(raw_l) < 1e30);",
    "    let l = clamp(finite_l, -u.max_log_scale_delta, u.max_log_scale_delta);",
    "    let s_prev = scale_state[0];",
    "    let s_new = clamp(s_prev * exp(l), u.scale_min, u.scale_max);",
    "    scale_state[0] = s_new;",
    "    scale_state[2] = l;",
    "    scale_state[3] = s_prev;",
    "  }",
    "}",
  ].join("\n");

  // =========================================================================
  // Part 1A: Eos NeDO v4 WGSL Compute Shaders (144-byte NeDOUniforms)
  // v4 curvature stats, multi-workgroup partial pass: per-vertex preconditioned
  // gradient p = g / max(diag_h, 1e-8) plus g/p/log-h sums -> rms_partials[3*groups).
  const WGSL_NEDO_V4_STATS_PART = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read_write> grad_curr: array<f32>;
@group(0) @binding(2) var<storage, read> diag_h: array<f32>;
@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(4) var<storage, read_write> rms_partials: array<f32>;
@group(0) @binding(5) var<storage, read_write> precond_stats: array<f32>;
@group(0) @binding(6) var<storage, read_write> p_curr: array<f32>;
@group(0) @binding(7) var<storage, read_write> sqrt_diag: array<f32>;
var<workgroup> smem_g: array<f32, 256>;
var<workgroup> smem_p: array<f32, 256>;
var<workgroup> smem_l: array<f32, 256>;
@compute @workgroup_size(256, 1, 1)
fn nedo_v4_stats_part(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  if (u.rms_num_groups == 0u) { return; }
  var acc_g: f32 = 0.0;
  var acc_p: f32 = 0.0;
  var acc_l: f32 = 0.0;
  for (var i: u32 = gid.x; i < u.num_verts; i = i + u.rms_num_groups * 256u) {
    let base3 = i * 3u;
    var g0 = grad_curr[base3];
    var g1 = grad_curr[base3 + 1u];
    var g2 = grad_curr[base3 + 2u];
    if (inv_mass[i] <= 0.0) {
      g0 = 0.0;
      g1 = 0.0;
      g2 = 0.0;
      grad_curr[base3] = 0.0;
      grad_curr[base3 + 1u] = 0.0;
      grad_curr[base3 + 2u] = 0.0;
    }
    let hi = max(diag_h[i], 1e-8);
    let p0 = g0 / hi;
    let p1 = g1 / hi;
    let p2 = g2 / hi;
    p_curr[base3] = p0;
    p_curr[base3 + 1u] = p1;
    p_curr[base3 + 2u] = p2;
    sqrt_diag[i] = sqrt(hi);
    acc_g = acc_g + g0 * g0 + g1 * g1 + g2 * g2;
    acc_p = acc_p + p0 * p0 + p1 * p1 + p2 * p2;
    acc_l = acc_l + log(hi);
  }
  smem_g[lid.x] = acc_g;
  smem_p[lid.x] = acc_p;
  smem_l[lid.x] = acc_l;
  workgroupBarrier();
  var step: u32 = 128u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_g[lid.x] = smem_g[lid.x] + smem_g[lid.x + step];
      smem_p[lid.x] = smem_p[lid.x] + smem_p[lid.x + step];
      smem_l[lid.x] = smem_l[lid.x] + smem_l[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    rms_partials[wid.x] = smem_g[0];
    precond_stats[wid.x * 2u] = smem_p[0];
    precond_stats[wid.x * 2u + 1u] = smem_l[0];
  }
}
`;

  // v4 curvature stats finalize (single 256-thread workgroup): reduces the
  // per-group partials into scale_state[1] (rms_g), [4] (rms_p), [5] (mean log h).
  const WGSL_NEDO_V4_STATS_FINALIZE = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> rms_partials: array<f32>;
@group(0) @binding(2) var<storage, read> precond_stats: array<f32>;
@group(0) @binding(3) var<storage, read_write> scale_state: array<f32>;
var<workgroup> smem_g: array<f32, 256>;
var<workgroup> smem_p: array<f32, 256>;
var<workgroup> smem_l: array<f32, 256>;
@compute @workgroup_size(256, 1, 1)
fn nedo_v4_stats_finalize(@builtin(local_invocation_id) lid: vec3<u32>) {
  var acc_g: f32 = 0.0;
  var acc_p: f32 = 0.0;
  var acc_l: f32 = 0.0;
  if (lid.x < u.rms_num_groups) {
    acc_g = rms_partials[lid.x];
    acc_p = precond_stats[lid.x * 2u];
    acc_l = precond_stats[lid.x * 2u + 1u];
  }
  smem_g[lid.x] = acc_g;
  smem_p[lid.x] = acc_p;
  smem_l[lid.x] = acc_l;
  workgroupBarrier();
  var step: u32 = 128u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_g[lid.x] = smem_g[lid.x] + smem_g[lid.x + step];
      smem_p[lid.x] = smem_p[lid.x] + smem_p[lid.x + step];
      smem_l[lid.x] = smem_l[lid.x] + smem_l[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    let denom3 = max(f32(3u * u.num_verts), 1.0);
    let denom_n = max(f32(u.num_verts), 1.0);
    scale_state[1] = sqrt(smem_g[0] / denom3) + u.rms_eps;
    scale_state[4] = sqrt(smem_p[0] / denom3) + u.rms_eps;
    scale_state[5] = smem_l[0] / denom_n;
  }
}
`;

  // v4 curvature stats, single-workgroup variant (no partial buffers).
  const WGSL_NEDO_V4_STATS_SINGLE = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read_write> grad_curr: array<f32>;
@group(0) @binding(2) var<storage, read> diag_h: array<f32>;
@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(4) var<storage, read_write> p_curr: array<f32>;
@group(0) @binding(5) var<storage, read_write> sqrt_diag: array<f32>;
@group(0) @binding(6) var<storage, read_write> scale_state: array<f32>;
var<workgroup> smem_g: array<f32, 256>;
var<workgroup> smem_p: array<f32, 256>;
var<workgroup> smem_l: array<f32, 256>;
@compute @workgroup_size(256, 1, 1)
fn nedo_v4_stats_single(@builtin(local_invocation_id) lid: vec3<u32>) {
  var acc_g: f32 = 0.0;
  var acc_p: f32 = 0.0;
  var acc_l: f32 = 0.0;
  for (var i: u32 = lid.x; i < u.num_verts; i = i + 256u) {
    let base3 = i * 3u;
    var g0 = grad_curr[base3];
    var g1 = grad_curr[base3 + 1u];
    var g2 = grad_curr[base3 + 2u];
    if (inv_mass[i] <= 0.0) {
      g0 = 0.0;
      g1 = 0.0;
      g2 = 0.0;
      grad_curr[base3] = 0.0;
      grad_curr[base3 + 1u] = 0.0;
      grad_curr[base3 + 2u] = 0.0;
    }
    let hi = max(diag_h[i], 1e-8);
    let p0 = g0 / hi;
    let p1 = g1 / hi;
    let p2 = g2 / hi;
    p_curr[base3] = p0;
    p_curr[base3 + 1u] = p1;
    p_curr[base3 + 2u] = p2;
    sqrt_diag[i] = sqrt(hi);
    acc_g = acc_g + g0 * g0 + g1 * g1 + g2 * g2;
    acc_p = acc_p + p0 * p0 + p1 * p1 + p2 * p2;
    acc_l = acc_l + log(hi);
  }
  smem_g[lid.x] = acc_g;
  smem_p[lid.x] = acc_p;
  smem_l[lid.x] = acc_l;
  workgroupBarrier();
  var step: u32 = 128u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_g[lid.x] = smem_g[lid.x] + smem_g[lid.x + step];
      smem_p[lid.x] = smem_p[lid.x] + smem_p[lid.x + step];
      smem_l[lid.x] = smem_l[lid.x] + smem_l[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    let denom3 = max(f32(3u * u.num_verts), 1.0);
    let denom_n = max(f32(u.num_verts), 1.0);
    scale_state[1] = sqrt(smem_g[0] / denom3) + u.rms_eps;
    scale_state[4] = sqrt(smem_p[0] / denom3) + u.rms_eps;
    scale_state[5] = smem_l[0] / denom_n;
  }
}
`;

  // Zero-spill 1-vertex-per-warp (32-thread) v4 curvature-aware Encoder MLP:
  // features are preconditioned grads/history plus raw-grad and centered-log-diag
  // channels (eos/runtime/backends/webgpu/nedo_wgsl.go:1370-1430).
  // Workgroup SRAM only, 0 private spill.
  const WGSL_NEDO_V4_ENCODE_MLP = `${WGSL_NEDO_UNIFORMS}
${WGSL_NEDO_GELU}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> grad_curr: array<f32>;
@group(0) @binding(2) var<storage, read> grad_hist: array<f32>;
@group(0) @binding(3) var<storage, read> dx_hist: array<f32>;
@group(0) @binding(4) var<storage, read> sqrt_diag: array<f32>;
@group(0) @binding(5) var<storage, read> scale_state: array<f32>;
@group(0) @binding(6) var<storage, read> weights: array<f32>;
@group(0) @binding(7) var<storage, read_write> v0: array<f32>;
var<workgroup> smem_feat: array<f32, 32>;
var<workgroup> smem_h1: array<f32, 128>;
@compute @workgroup_size(32, 1, 1)
fn nedo_v4_encode_mlp(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = wid.y * 65535u + wid.x;
  let h = u.latent_dim;
  let f = u.input_dim;
  if (i >= u.num_verts || h == 0u || h > 128u || f == 0u || f > 32u) { return; }
  let k3 = 3u * u.k_his;
  if (lid.x < f) {
    let hi = max(sqrt_diag[i] * sqrt_diag[i], 1e-8);
    let rms_p = scale_state[4];
    let rms_g = scale_state[1];
    let s_prev = scale_state[0];
    let scale_prev_norm = s_prev * rms_p + u.rms_eps;
    let mean_log_h = scale_state[5];
    if (lid.x < 3u) {
      smem_feat[lid.x] = (grad_curr[i * 3u + lid.x] / hi) / rms_p;
    } else if (lid.x < 3u + k3) {
      let t = lid.x - 3u;
      let slot = t / 3u;
      let ax = t - slot * 3u;
      smem_feat[lid.x] = (grad_hist[(slot * u.num_verts + i) * 3u + ax] / hi) / rms_p;
    } else if (lid.x < 3u + 2u * k3) {
      let t = lid.x - 3u - k3;
      let slot = t / 3u;
      let ax = t - slot * 3u;
      smem_feat[lid.x] = dx_hist[(slot * u.num_verts + i) * 3u + ax] / scale_prev_norm;
    } else if (lid.x < 3u + 2u * k3 + 3u) {
      let ax = lid.x - (3u + 2u * k3);
      smem_feat[lid.x] = grad_curr[i * 3u + ax] / rms_g;
    } else if (lid.x == 3u + 2u * k3 + 3u) {
      smem_feat[lid.x] = clamp(log(hi) - mean_log_h, -8.0, 8.0) / 4.0;
    }
  }
  workgroupBarrier();
  let f4 = f & ~3u;
  for (var o: u32 = lid.x; o < h; o = o + 32u) {
    var acc = weights[u.off_enc_b1 + o];
    let row = u.off_enc_w1 + o * f;
    for (var k: u32 = 0u; k < f4; k = k + 4u) {
      acc = acc + weights[row + k] * smem_feat[k] + weights[row + k + 1u] * smem_feat[k + 1u] + weights[row + k + 2u] * smem_feat[k + 2u] + weights[row + k + 3u] * smem_feat[k + 3u];
    }
    for (var k: u32 = f4; k < f; k = k + 1u) {
      acc = acc + weights[row + k] * smem_feat[k];
    }
    smem_h1[o] = gelu_tanh(acc);
  }
  workgroupBarrier();
  let v0_base = i * h;
  let hAligned4 = h & ~3u;
  for (var o: u32 = lid.x; o < h; o = o + 32u) {
    var acc = weights[u.off_enc_b2 + o];
    let row = u.off_enc_w2 + o * h;
    for (var k: u32 = 0u; k < hAligned4; k = k + 4u) {
      acc = acc + weights[row + k] * smem_h1[k] + weights[row + k + 1u] * smem_h1[k + 1u] + weights[row + k + 2u] * smem_h1[k + 2u] + weights[row + k + 3u] * smem_h1[k + 3u];
    }
    for (var k: u32 = hAligned4; k < h; k = k + 1u) {
      acc = acc + weights[row + k] * smem_h1[k];
    }
    v0[v0_base + o] = acc;
  }
}
`;

  // Global-mean pooling of the encoded latents (one thread per channel).
  const WGSL_NEDO_GLOBAL_MEAN = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> v_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> g_mean: array<f32>;
@compute @workgroup_size(128, 1, 1)
fn nedo_global_mean(@builtin(global_invocation_id) gid: vec3<u32>) {
  let c = gid.x;
  if (c >= u.latent_dim || u.num_verts == 0u) { return; }
  var sum: f32 = 0.0;
  for (var i: u32 = 0u; i < u.num_verts; i = i + 1u) {
    sum = sum + v_in[i * u.latent_dim + c];
  }
  g_mean[c] = sum / f32(u.num_verts);
}
`;

  // Zero-spill 1-vertex-per-workgroup (64-thread) v4 CSR aggregation + FFN:
  // sqrt_diag edge-weighted neighbor mean, laplacian [v0-mean] and
  // global-mean context channels, LayerNorm over agg_in = 3h,
  // agg_in -> 4h -> h FFN in workgroup SRAM, residual add into v1.
  const WGSL_NEDO_V4_CSR_AGG_FFN = `${WGSL_NEDO_UNIFORMS}
${WGSL_NEDO_GELU}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> v0: array<f32>;
@group(0) @binding(2) var<storage, read> csr_row_ptr: array<u32>;
@group(0) @binding(3) var<storage, read> csr_col_idx: array<u32>;
@group(0) @binding(4) var<storage, read> weights: array<f32>;
@group(0) @binding(5) var<storage, read> g_mean: array<f32>;
@group(0) @binding(6) var<storage, read> sqrt_diag: array<f32>;
@group(0) @binding(7) var<storage, read_write> v1: array<f32>;
var<workgroup> smem_m: array<f32, 384>;
var<workgroup> smem_act: array<f32, 512>;
var<workgroup> smem_red: array<f32, 64>;
@compute @workgroup_size(64, 1, 1)
fn nedo_v4_csr_agg_ffn(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = wid.y * 65535u + wid.x;
  let h = u.latent_dim;
  let agg_in = 3u * h;
  if (i >= u.num_verts || h == 0u || h > 128u || agg_in > 384u) { return; }
  let start = csr_row_ptr[i];
  let end = csr_row_ptr[i + 1u];
  let deg = end - start;
  let v_base = i * h;
  var w_sum: f32 = 0.0;
  for (var e: u32 = start; e < end; e = e + 1u) {
    w_sum = w_sum + sqrt_diag[csr_col_idx[e]];
  }
  for (var c: u32 = lid.x; c < h; c = c + 64u) {
    if (deg == 0u || w_sum <= 0.0) {
      smem_m[c] = v0[v_base + c];
    } else {
      var acc: f32 = 0.0;
      for (var e: u32 = start; e < end; e = e + 1u) {
        let nb = csr_col_idx[e];
        acc = acc + sqrt_diag[nb] * v0[nb * h + c];
      }
      smem_m[c] = acc / w_sum;
    }
  }
  for (var c: u32 = lid.x; c < h; c = c + 64u) {
    smem_m[h + c] = v0[v_base + c] - smem_m[c];
  }
  for (var c: u32 = lid.x; c < h; c = c + 64u) {
    smem_m[2u * h + c] = g_mean[c];
  }
  workgroupBarrier();
  var localSum: f32 = 0.0;
  for (var c: u32 = lid.x; c < agg_in; c = c + 64u) {
    localSum = localSum + smem_m[c];
  }
  smem_red[lid.x] = localSum;
  workgroupBarrier();
  var step: u32 = 32u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_red[lid.x] = smem_red[lid.x] + smem_red[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let mean = smem_red[0] / f32(agg_in);
  workgroupBarrier();
  var localVar: f32 = 0.0;
  for (var c: u32 = lid.x; c < agg_in; c = c + 64u) {
    let diff = smem_m[c] - mean;
    localVar = localVar + diff * diff;
  }
  smem_red[lid.x] = localVar;
  workgroupBarrier();
  step = 32u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_red[lid.x] = smem_red[lid.x] + smem_red[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let inv_std = 1.0 / sqrt(smem_red[0] / f32(agg_in) + u.ln_eps);
  workgroupBarrier();
  for (var c: u32 = lid.x; c < agg_in; c = c + 64u) {
    smem_m[c] = (smem_m[c] - mean) * inv_std * weights[u.off_agg_ln_w + c] + weights[u.off_agg_ln_b + c];
  }
  workgroupBarrier();
  let h4 = 4u * h;
  for (var j: u32 = lid.x; j < h4; j = j + 64u) {
    var pre = weights[u.off_agg_b1 + j];
    let row1 = u.off_agg_w1 + j * agg_in;
    for (var k: u32 = 0u; k < agg_in; k = k + 1u) {
      pre = pre + weights[row1 + k] * smem_m[k];
    }
    smem_act[j] = gelu_tanh(pre);
  }
  workgroupBarrier();
  for (var o: u32 = lid.x; o < h; o = o + 64u) {
    var acc = weights[u.off_agg_b2 + o];
    let row2 = u.off_agg_w2 + o * h4;
    for (var k: u32 = 0u; k < h4; k = k + 1u) {
      acc = acc + weights[row2 + k] * smem_act[k];
    }
    v1[v_base + o] = v0[v_base + o] + acc;
  }
}
`;

  // Zero-spill 1-vertex-per-warp (32-thread) v4 Direction Head:
  // LayerNorm + MLP h -> h -> 5 (xyz dir, log-scale, residual alpha logit).
  // Output channel 3 (log-scale) is clamped to [-lmax, lmax]; channel 4
  // (residual alpha logit) is stored raw. Workgroup SRAM only.
  const WGSL_NEDO_V4_DIR_HEAD = `${WGSL_NEDO_UNIFORMS}
${WGSL_NEDO_GELU}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> v_in: array<f32>;
@group(0) @binding(2) var<storage, read> weights: array<f32>;
@group(0) @binding(3) var<storage, read_write> dir_out: array<f32>;
var<workgroup> smem_v: array<f32, 128>;
var<workgroup> smem_r0: array<f32, 32>;
var<workgroup> smem_r1: array<f32, 32>;
var<workgroup> smem_r2: array<f32, 32>;
var<workgroup> smem_r3: array<f32, 32>;
var<workgroup> smem_r4: array<f32, 32>;
@compute @workgroup_size(32, 1, 1)
fn nedo_v4_dir_head(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = wid.y * 65535u + wid.x;
  let h = u.latent_dim;
  if (i >= u.num_verts || h == 0u || h > 128u) { return; }
  let lmax = select(2.0, u.local_scale_max, u.local_scale_max > 0.0);
  let v_base = i * h;
  var localSum: f32 = 0.0;
  for (var c: u32 = lid.x; c < h; c = c + 32u) {
    let val = v_in[v_base + c];
    smem_v[c] = val;
    localSum = localSum + val;
  }
  smem_r0[lid.x] = localSum;
  workgroupBarrier();
  var step: u32 = 16u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_r0[lid.x] = smem_r0[lid.x] + smem_r0[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let mean = smem_r0[0] / f32(h);
  workgroupBarrier();
  var localVar: f32 = 0.0;
  for (var c: u32 = lid.x; c < h; c = c + 32u) {
    let diff = smem_v[c] - mean;
    localVar = localVar + diff * diff;
  }
  smem_r0[lid.x] = localVar;
  workgroupBarrier();
  step = 16u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) { smem_r0[lid.x] = smem_r0[lid.x] + smem_r0[lid.x + step]; }
    workgroupBarrier();
    step = step >> 1u;
  }
  let inv_std = 1.0 / sqrt(smem_r0[0] / f32(h) + u.ln_eps);
  workgroupBarrier();
  for (var c: u32 = lid.x; c < h; c = c + 32u) {
    smem_v[c] = (smem_v[c] - mean) * inv_std * weights[u.off_dir_ln_w + c] + weights[u.off_dir_ln_b + c];
  }
  workgroupBarrier();
  let hAligned4 = h & ~3u;
  var p0: f32 = 0.0;
  var p1: f32 = 0.0;
  var p2: f32 = 0.0;
  var p3: f32 = 0.0;
  var p4: f32 = 0.0;
  for (var j: u32 = lid.x; j < h; j = j + 32u) {
    var pre = weights[u.off_dir_b1 + j];
    let row1 = u.off_dir_w1 + j * h;
    for (var k: u32 = 0u; k < hAligned4; k = k + 4u) {
      pre = pre + weights[row1 + k] * smem_v[k] + weights[row1 + k + 1u] * smem_v[k + 1u] + weights[row1 + k + 2u] * smem_v[k + 2u] + weights[row1 + k + 3u] * smem_v[k + 3u];
    }
    for (var k: u32 = hAligned4; k < h; k = k + 1u) {
      pre = pre + weights[row1 + k] * smem_v[k];
    }
    let act = gelu_tanh(pre);
    p0 = p0 + weights[u.off_dir_w2 + j] * act;
    p1 = p1 + weights[u.off_dir_w2 + h + j] * act;
    p2 = p2 + weights[u.off_dir_w2 + 2u * h + j] * act;
    p3 = p3 + weights[u.off_dir_w2 + 3u * h + j] * act;
    p4 = p4 + weights[u.off_dir_w2 + 4u * h + j] * act;
  }
  smem_r0[lid.x] = p0;
  smem_r1[lid.x] = p1;
  smem_r2[lid.x] = p2;
  smem_r3[lid.x] = p3;
  smem_r4[lid.x] = p4;
  workgroupBarrier();
  step = 16u;
  loop {
    if (step == 0u) { break; }
    if (lid.x < step) {
      smem_r0[lid.x] = smem_r0[lid.x] + smem_r0[lid.x + step];
      smem_r1[lid.x] = smem_r1[lid.x] + smem_r1[lid.x + step];
      smem_r2[lid.x] = smem_r2[lid.x] + smem_r2[lid.x + step];
      smem_r3[lid.x] = smem_r3[lid.x] + smem_r3[lid.x + step];
      smem_r4[lid.x] = smem_r4[lid.x] + smem_r4[lid.x + step];
    }
    workgroupBarrier();
    step = step >> 1u;
  }
  if (lid.x == 0u) {
    let out_base = i * 5u;
    dir_out[out_base + 0u] = weights[u.off_dir_b2 + 0u] + smem_r0[0];
    dir_out[out_base + 1u] = weights[u.off_dir_b2 + 1u] + smem_r1[0];
    dir_out[out_base + 2u] = weights[u.off_dir_b2 + 2u] + smem_r2[0];
    let d3 = weights[u.off_dir_b2 + 3u] + smem_r3[0];
    dir_out[out_base + 3u] = clamp(d3, -lmax, lmax);
    dir_out[out_base + 4u] = weights[u.off_dir_b2 + 4u] + smem_r4[0];
  }
}
`;

  // v4 scale application: residual-skip (stride 5,
  // u_i = s * exp(clamped log-scale),
  // u_i * rms_p * r - alpha * p_curr with alpha = 0.5*sigmoid(r4)).
  const WGSL_NEDO_V4_APPLY_SCALE = `${WGSL_NEDO_UNIFORMS}
@group(0) @binding(0) var<uniform> u: NeDOUniforms;
@group(0) @binding(1) var<storage, read> dir_out: array<f32>;
@group(0) @binding(2) var<storage, read> scale_state: array<f32>;
@group(0) @binding(3) var<storage, read> p_curr: array<f32>;
@group(0) @binding(4) var<storage, read> inv_mass: array<f32>;
@group(0) @binding(5) var<storage, read_write> dx_pred: array<f32>;
@compute @workgroup_size(64, 1, 1)
fn nedo_v4_apply_scale(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u.num_verts) { return; }
  let base3 = i * 3u;
  if (inv_mass[i] <= 0.0) {
    dx_pred[base3 + 0u] = 0.0;
    dx_pred[base3 + 1u] = 0.0;
    dx_pred[base3 + 2u] = 0.0;
    return;
  }
  let base = i * 5u;
  let r0 = dir_out[base];
  let r1 = dir_out[base + 1u];
  let r2 = dir_out[base + 2u];
  let r3 = dir_out[base + 3u];
  let r4 = dir_out[base + 4u];
  let lmax = select(2.0, u.local_scale_max, u.local_scale_max > 0.0);
  let u_i = scale_state[0] * exp(clamp(r3, -lmax, lmax));
  let rms_p = scale_state[4];
  let alpha = 0.5 / (1.0 + exp(-clamp(r4, -12.0, 12.0)));
  dx_pred[base3 + 0u] = u_i * rms_p * r0 - alpha * p_curr[base3];
  dx_pred[base3 + 1u] = u_i * rms_p * r1 - alpha * p_curr[base3 + 1u];
  dx_pred[base3 + 2u] = u_i * rms_p * r2 - alpha * p_curr[base3 + 2u];
}
`;
