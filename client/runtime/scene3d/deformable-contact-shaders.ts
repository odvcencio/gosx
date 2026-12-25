  // WGSL of the deformable solver: prediction, contact warm start and cloth self contact.
  // =========================================================================
  // Part 2: Elio-Compatible Deformable Physics, Collision & DAT WGSL Shaders
  // Every shader stays within baseline WebGPU limits (<= 8 storage buffers).
  // =========================================================================

  const WGSL_COLLIDER_STRUCT = [
    "struct ColliderRecord {",
    "  a: vec4<f32>,",
    "  b: vec4<f32>,",
    "  c: vec4<f32>,",
    "}",
    "struct ColliderEval {",
    "  dist: f32,",
    "  nrm: vec3<f32>,",
    "}",
    "fn eval_collider(col: ColliderRecord, x: vec3<f32>) -> ColliderEval {",
    "  let kind = u32(col.a.w + 0.5);",
    "  var dist: f32 = 1000000.0;",
    "  var nrm = vec3<f32>(0.0, 1.0, 0.0);",
    "  if (kind == 0u) {",
    "    // Plane: a.xyz = normal, b.xyz = point on plane (matches physics.MarshalGPUCollidersBytes).",
    "    let nRaw = col.a.xyz;",
    "    let nLen = length(nRaw);",
    "    if (nLen > 1e-8) {",
    "      nrm = nRaw / nLen;",
    "      dist = dot(nrm, x - col.b.xyz);",
    "    }",
    "  } else if (kind == 1u) {",
    "    // Sphere: a.xyz = center, b.w = radius.",
    "    let diff = x - col.a.xyz;",
    "    let dLen = length(diff);",
    "    if (dLen > 1e-8) { nrm = diff / dLen; dist = dLen - col.b.w; }",
    "    else { nrm = vec3<f32>(0.0, 1.0, 0.0); dist = -col.b.w; }",
    "  } else if (kind == 2u) {",
    "    // Capsule: segment [a.xyz, b.xyz], radius = b.w.",
    "    let p0 = col.a.xyz;",
    "    let ab = col.b.xyz - p0;",
    "    let ab2 = dot(ab, ab);",
    "    var tSeg: f32 = 0.0;",
    "    if (ab2 > 1e-12) { tSeg = clamp(dot(x - p0, ab) / ab2, 0.0, 1.0); }",
    "    let closest = p0 + tSeg * ab;",
    "    let diff = x - closest;",
    "    let dLen = length(diff);",
    "    if (dLen > 1e-8) { nrm = diff / dLen; dist = dLen - col.b.w; }",
    "    else { nrm = vec3<f32>(0.0, 1.0, 0.0); dist = -col.b.w; }",
    "  } else if (kind == 3u) {",
    "    // Box: center = a.xyz, halfExtents = b.xyz, bevel radius = b.w.",
    "    let rel = x - col.a.xyz;",
    "    let he = col.b.xyz;",
    "    let qx = abs(rel.x) - he.x;",
    "    let qy = abs(rel.y) - he.y;",
    "    let qz = abs(rel.z) - he.z;",
    "    let ox = max(qx, 0.0);",
    "    let oy = max(qy, 0.0);",
    "    let oz = max(qz, 0.0);",
    "    let outLen = sqrt(ox * ox + oy * oy + oz * oz);",
    "    let sx = select(-1.0, 1.0, rel.x >= 0.0);",
    "    let sy = select(-1.0, 1.0, rel.y >= 0.0);",
    "    let sz = select(-1.0, 1.0, rel.z >= 0.0);",
    "    if (outLen > 1e-8) {",
    "      dist = outLen - col.b.w;",
    "      nrm = vec3<f32>(sx * ox, sy * oy, sz * oz) / outLen;",
    "    } else {",
    "      var bestQ = qx; var bx = sx; var by = 0.0; var bz = 0.0;",
    "      if (qy > bestQ) { bestQ = qy; bx = 0.0; by = sy; bz = 0.0; }",
    "      if (qz > bestQ) { bestQ = qz; bx = 0.0; by = 0.0; bz = sz; }",
    "      dist = bestQ - col.b.w;",
    "      nrm = vec3<f32>(bx, by, bz);",
    "    }",
    "  }",
    "  return ColliderEval(dist, nrm);",
    "}",
  ].join("\n");

  const WGSL_INERTIAL_PREDICT = [
    "struct InertialPredictParams {",
    "  vertCount: u32,",
    "  useAdaptive: u32,",
    "  initPosToY: u32,",
    "  hasTargets: u32,",
    "  dt: f32,",
    "  damping: f32,",
    "  gravityX: f32,",
    "  gravityY: f32,",
    "  gravityZ: f32,",
    "  scaleCarryMin: f32,",
    "  scaleCarryMax: f32,",
    "  scaleFallback: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: InertialPredictParams;",
    "@group(0) @binding(1) var<storage, read_write> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> vel: array<f32>;",
    "@group(0) @binding(3) var<storage, read_write> pos_prev: array<f32>;",
    "@group(0) @binding(4) var<storage, read_write> pos_y: array<f32>;",
    "@group(0) @binding(5) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(6) var<storage, read> target_pos: array<f32>;",
    "@group(0) @binding(7) var<storage, read> vel_prev: array<f32>;",
    "@group(0) @binding(8) var<storage, read_write> scale_state: array<f32>;",
    "@compute @workgroup_size(64, 1, 1)",
    "fn inertial_predict(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let i = gid.x;",
    "  if (i >= params.vertCount) { return; }",
    "  // Substep scale carry-over guard (NeDO Sec. 3.1.1): clamp carried scale_state[0]",
    "  // into [1e-6, 1.0] at the start of every substep so a quiet converged frame",
    "  // never strands the next timestep at scale_min (1e-8). Runs before pinned return.",
    "  if (i == 0u && params.scaleCarryMax >= params.scaleCarryMin && params.scaleCarryMax > 0.0) {",
    "    let sPrev = scale_state[0];",
    "    let sFinite = select(params.scaleFallback, sPrev, sPrev > 0.0 && sPrev < 1e30);",
    "    let sClamped = clamp(sFinite, params.scaleCarryMin, params.scaleCarryMax);",
    "    scale_state[0] = sClamped;",
    "    scale_state[3] = sClamped;",
    "  }",
    "  let b = i * 3u;",
    "  let px = pos[b];",
    "  let py = pos[b + 1u];",
    "  let pz = pos[b + 2u];",
    "  pos_prev[b] = px;",
    "  pos_prev[b + 1u] = py;",
    "  pos_prev[b + 2u] = pz;",
    "  let im = inv_mass[i];",
    "  if (im <= 0.0) {",
    "    var kx = px; var ky = py; var kz = pz;",
    "    if (params.hasTargets != 0u) {",
    "      kx = target_pos[b]; ky = target_pos[b + 1u]; kz = target_pos[b + 2u];",
    "    }",
    "    pos_y[b] = kx; pos_y[b + 1u] = ky; pos_y[b + 2u] = kz;",
    "    // With targets active, kx/ky/kz already hold target_pos: snap pos to it even in default init mode (initPosToY==0), so bound pins track replacements on every substep. Static pins see kx==px, so pos is unchanged there.",
    "    if (params.initPosToY != 0u || params.hasTargets != 0u) { pos[b] = kx; pos[b + 1u] = ky; pos[b + 2u] = kz; }",
    "    return;",
    "  }",
    "  let dt = params.dt;",
    "  let dampScale = max(1.0 - params.damping * dt, 0.0);",
    "  let vx = vel[b]; let vy = vel[b + 1u]; let vz = vel[b + 2u];",
    "  let vdx = vx * dampScale; let vdy = vy * dampScale; let vdz = vz * dampScale;",
    "  let g = vec3<f32>(params.gravityX, params.gravityY, params.gravityZ);",
    "  let gLen = length(g);",
    "  var sGrav: f32 = 1.0;",
    "  if (params.useAdaptive == 1u && gLen > 1e-6 && dt > 1e-6) {",
    "    let aEst = vec3<f32>((vx - vel_prev[b]) / dt, (vy - vel_prev[b + 1u]) / dt, (vz - vel_prev[b + 2u]) / dt);",
    "    let aProj = dot(aEst, g) / gLen;",
    "    sGrav = clamp(aProj / gLen, 0.0, 1.0);",
    "  }",
    "  let dt2s = dt * dt * sGrav;",
    "  let vxX = px + dt * vdx;",
    "  let vxY = py + dt * vdy;",
    "  let vxZ = pz + dt * vdz;",
    "  let yx = vxX + dt2s * g.x;",
    "  let yy = vxY + dt2s * g.y;",
    "  let yz = vxZ + dt2s * g.z;",
    "  pos_y[b] = yx; pos_y[b + 1u] = yy; pos_y[b + 2u] = yz;",
    "  if (params.initPosToY != 0u) {",
    "    if (params.useAdaptive == 2u) {",
    "      pos[b] = vxX; pos[b + 1u] = vxY; pos[b + 2u] = vxZ;",
    "    } else {",
    "      pos[b] = yx; pos[b + 1u] = yy; pos[b + 2u] = yz;",
    "    }",
    "  }",
    "}",
  ].join("\n");

  const WGSL_CONTACT_WARM_START = [
    WGSL_COLLIDER_STRUCT,
    "struct ContactWarmStartParams {",
    "  vertCount: u32,",
    "  colliderCount: u32,",
    "  _pad0: vec2<u32>,",
    "  _pad1: vec4<u32>,",
    "  gamma: f32,",
    "}",
    "@group(0) @binding(0) var<uniform> params: ContactWarmStartParams;",
    "@group(0) @binding(1) var<storage, read_write> pos: array<f32>;",
    "@group(0) @binding(2) var<storage, read> pos_prev: array<f32>;",
    "@group(0) @binding(3) var<storage, read> inv_mass: array<f32>;",
    "@group(0) @binding(4) var<storage, read> colliders: array<ColliderRecord>;",
    "@group(0) @binding(5) var<storage, read_write> pos_anchor: array<f32>;",
    "@group(0) @binding(6) var<storage, read> collider_motion: array<ColliderRecord>;",
    `struct SweepArc {
  start: vec3f,
  tangent: vec3f,
  angle: f32,
  oldHalf: f32,
  newHalf: f32,
  oldCenter: vec3f,
  centerDelta: vec3f,
  radius: f32,
  radiusDelta: f32,
}
fn sweep_axis(arc: SweepArc, t: f32) -> vec3f {
  return cos(arc.angle * t) * arc.start + sin(arc.angle * t) * arc.tangent;
}
fn rotating_capsule_contact(old: ColliderRecord, current: ColliderRecord, p: vec3f, delta: vec3f) -> vec4f {
  let a = old.b.xyz - old.a.xyz;
  let b = current.b.xyz - current.a.xyz;
  let oldHalf = 0.5 * length(a);
  let newHalf = 0.5 * length(b);
  let start = select(b / max(length(b), 1e-8), a / max(length(a), 1e-8), oldHalf > 1e-8);
  let end = select(start, b / max(length(b), 1e-8), newHalf > 1e-8);
  let cosine = clamp(dot(start, end), -1.0, 1.0);
  let side = end - cosine * start;
  let sideLen = length(side);
  let radialReference = select(vec3f(1, 0, 0), vec3f(0, 1, 0), abs(start.x) > abs(start.y));
  let tangent = select(normalize(cross(start, radialReference)), side / max(sideLen, 1e-7), sideLen > 1e-7);
  let angle = atan2(sideLen, cosine);
  let oldCenter = 0.5 * (old.a.xyz + old.b.xyz);
  let centerDelta = 0.5 * (current.a.xyz + current.b.xyz) - oldCenter;
  let arc = SweepArc(start, tangent, angle, oldHalf, newHalf, oldCenter, centerDelta, old.b.w, current.b.w - old.b.w);
  let speed = length(delta - centerDelta) + angle * max(oldHalf, newHalf) + abs(newHalf - oldHalf) + abs(arc.radiusDelta);
  if (speed <= 1e-8) { return vec4f(0, 0, 0, 1); }
  // Midpoint swept sphere bounds the entire capsule arc before the narrow phase.
  let relative = delta - centerDelta;
  let offset = p - oldCenter;
  let nearest = offset + clamp(-dot(offset, relative) / max(dot(relative, relative), 1e-20), 0.0, 1.0) * relative;
  if (length(nearest) > max(oldHalf, newHalf) + max(old.b.w, current.b.w) + 1e-5) { return vec4f(0, 0, 0, 1); }
  var t = 0.0;
  for (var i = 0u; i < 48u; i++) {
    let axis = sweep_axis(arc, t);
    let half = mix(oldHalf, newHalf, t);
    let q = p + t * delta - oldCenter - t * centerDelta;
    let along = clamp(dot(q, axis), -half, half);
    let radial = q - along * axis;
    let d = length(radial);
    let gap = d - (arc.radius + t * arc.radiusDelta);
    if (t == 0.0 && gap < -1e-5) { break; }
    if (gap <= 1e-5 && d > 1e-8) {
      let n = radial / d;
      let u = along / max(half, 1e-8);
      let axisVelocity = angle * (-sin(angle * t) * start + cos(angle * t) * tangent);
      let surfaceSpeed = centerDelta + u * (half * axisVelocity + (newHalf - oldHalf) * axis) + arc.radiusDelta * n;
      let inward = dot(surfaceSpeed - delta, n);
      if (inward > 1e-8) {
        let motion = (1.0 - t) * centerDelta + u * newHalf * sweep_axis(arc, 1.0) - along * axis;
        let carry = dot(motion - (1.0 - t) * (delta - arc.radiusDelta * n), n);
        return vec4f((max(carry, 0.0) + 1e-5) * n, t);
      }
      // A resting/separating contact at the start does not consume the sweep.
      t += 1e-4;
    } else {
      t += max(gap, 0.0) / speed;
    }
    if (t >= 1.0) { break; }
  }
  return vec4f(0, 0, 0, 1);
}`,
    // Ray against the Minkowski sphere, also used for the capsule cylinder.
    "fn contact_sweep_root(offset: vec3<f32>, delta: vec3<f32>, radius: f32) -> f32 {",
    "  let a = dot(delta, delta);",
    "  let b = dot(offset, delta);",
    "  let c = dot(offset, offset) - radius * radius;",
    "  let discriminant = b * b - a * c;",
    "  if (a < 1e-16 || b >= 0.0 || discriminant < 0.0 || c < -1e-7) { return 1.0; }",
    "  return clamp(max(c, 0.0) / (-b + sqrt(discriminant)), 0.0, 1.0);",
    "}",
    "fn contact_sweep_fraction(col: ColliderRecord, p: vec3<f32>, delta: vec3<f32>) -> f32 {",
    "  let a = col.a.xyz;",
    "  let m = p - a;",
    "  let radius = col.b.w;",
    "  var hit = contact_sweep_root(m, delta, radius);",
    "  if (u32(col.a.w + 0.5) != 2u) { return hit; }",
    "  let segment = col.b.xyz - a;",
    "  let segmentLen = length(segment);",
    "  if (segmentLen <= 1e-8) { return hit; }",
    "  hit = min(hit, contact_sweep_root(p - col.b.xyz, delta, radius));",
    "  let axis = segment / segmentLen;",
    "  let along = dot(m, axis);",
    "  let speed = dot(delta, axis);",
    "  let band = contact_sweep_root(m - along * axis, delta - speed * axis, radius);",
    "  let y = along + band * speed;",
    "  if (y >= 0.0 && y <= segmentLen) { hit = min(hit, band); }",
    "  return hit;",
    "}",
    "fn contact_warm_start_vertex(i: u32, sweep: bool) {",
    "  if (i >= params.vertCount) { return; }",
    "  let b = i * 3u;",
    "  let predicted = vec3<f32>(pos[b], pos[b + 1u], pos[b + 2u]);",
    "  var anchor = predicted;",
    "  if (inv_mass[i] > 0.0) {",
    "    let carried = vec3<f32>(pos_prev[b], pos_prev[b + 1u], pos_prev[b + 2u]);",
    "    anchor = carried;",
    "    let delta = predicted - carried;",
    "    if (sweep) {",
    "      var hit = 1.0;",
    "      var correction = vec3<f32>(0.0);",
    "      for (var c = 0u; c < params.colliderCount; c++) {",
    "        let previous = collider_motion[c];",
    "        if (previous.c.w == 0.0) { continue; }",
    "        let current = colliders[c];",
    "        let motion = current.a.xyz - previous.a.xyz;",
    "        let kind = u32(current.a.w + 0.5);",
    "        let axisDelta = (current.b.xyz - previous.b.xyz) - motion;",
    "        if (kind == 2u && (dot(axisDelta, axisDelta) > 1e-12 || previous.b.w != current.b.w)) {",
    "          if (max(length(current.b.xyz - current.a.xyz), length(previous.b.xyz - previous.a.xyz)) <= 1e-8) { continue; }",
    "          let candidate = rotating_capsule_contact(previous, current, carried, delta);",
    "          if (candidate.w < hit) { correction = candidate.xyz; hit = candidate.w; }",
    "          continue;",
    "        }",
    "        let relative = delta - motion;",
    "        let fraction = contact_sweep_fraction(previous, carried, relative);",
    "        if (fraction >= hit) { continue; }",
    "        let contact = eval_collider(previous, carried + fraction * relative);",
    "        if (dot(relative, contact.nrm) >= 0.0) { continue; }",
    "        hit = fraction;",
    "        // Carry the point with the inward normal component of the kinematic motion.",
    "        correction = ((1.0 - fraction) * -dot(relative, contact.nrm) + 1e-5) * contact.nrm;",
    "      }",
    "      anchor += correction;",
    "    }",
    "    // Match Eos ContactWarmStart. Repair the deepest end-pose overlap first.",
    "    for (var recovery = 0u; recovery < 12u; recovery++) {",
    "      var depth = 0.0;",
    "      var direction = vec3<f32>(0.0);",
    "      for (var c = 0u; c < params.colliderCount; c++) {",
    "        let col = colliders[c];",
    "        if (col.c.x <= 0.0 || col.c.w < -0.5) { continue; }",
    "        let ev = eval_collider(col, anchor);",
    "        if (-ev.dist <= depth) { continue; }",
    "        depth = -ev.dist;",
    "        direction = ev.nrm;",
    "        if (u32(col.a.w + 0.5) == 2u && ev.dist <= -col.b.w + 1e-8) {",
    "          let axis = col.b.xyz - col.a.xyz;",
    "          let side = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), axis.x * axis.x > axis.y * axis.y);",
    "          let radial = cross(axis, side);",
    "          if (dot(radial, radial) > 0.0) { direction = normalize(radial); }",
    "        }",
    "      }",
    "      if (depth == 0.0) { break; }",
    "      anchor += (depth + 1e-5) * direction;",
    "    }",
    "    var fraction = 1.0;",
    "    let gamma = clamp(params.gamma, 0.01, 0.999);",
    "    for (var c = 0u; c < params.colliderCount; c++) {",
    "      let col = colliders[c];",
    "      if (col.c.x <= 0.0 || col.c.w < -0.5) { continue; }",
    "      let ev = eval_collider(col, anchor);",
    "      let inward = -dot(ev.nrm, delta);",
    "      if (inward > 1e-10) { fraction = min(fraction, gamma * max(ev.dist, 0.0) / inward); }",
    "    }",
    "    let start = anchor + fraction * delta;",
    "    pos[b] = start.x; pos[b + 1u] = start.y; pos[b + 2u] = start.z;",
    "  }",
    "  pos_anchor[b] = anchor.x; pos_anchor[b + 1u] = anchor.y; pos_anchor[b + 2u] = anchor.z;",
    "}",
    "@compute @workgroup_size(64, 1, 1)",
    "fn contact_warm_start(@builtin(global_invocation_id) gid: vec3<u32>) { contact_warm_start_vertex(gid.x, false); }",
    "@compute @workgroup_size(64, 1, 1)",
    "fn contact_swept_warm_start(@builtin(global_invocation_id) gid: vec3<u32>) { contact_warm_start_vertex(gid.x, true); }",
  ].join("\n");

  const WGSL_CLOTH_SELF_CONTACT = `
${WGSL_COLLIDER_STRUCT}
struct ClothContactParams {
  vertices: u32,
  nodeCount: u32,
  radius: f32,
  fixedScale: f32,
}
struct ClothExternalContactParams { vertices: u32, colliderCount: u32, padding: vec2u }
struct ClothContactBounds { low: vec3f, high: vec3f }
struct ClothContactPair { a: vec3f, b: vec3f, distance2: f32 }
alias ClothTri = array<vec3f, 3>;

@group(0) @binding(0) var<uniform> contact: ClothContactParams;
@group(0) @binding(1) var<storage, read_write> clothPosition: array<f32>;
@group(0) @binding(2) var<storage, read> clothPrevious: array<f32>;
@group(0) @binding(3) var<storage, read> clothInvMass: array<f32>;
@group(0) @binding(4) var<storage, read> clothTopology: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> clothBounds: array<ClothContactBounds>;
@group(0) @binding(6) var<storage, read_write> clothCorrection: array<atomic<i32>>;
@group(0) @binding(7) var<uniform> clothExternal: ClothExternalContactParams;
@group(0) @binding(8) var<storage, read> clothColliders: array<ColliderRecord>;

fn cloth_now(index: u32) -> vec3f {
  let i = 3u * index;
  return vec3f(clothPosition[i], clothPosition[i + 1u], clothPosition[i + 2u]);
}
fn cloth_before(index: u32) -> vec3f {
  let i = 3u * index;
  return vec3f(clothPrevious[i], clothPrevious[i + 1u], clothPrevious[i + 2u]);
}
fn cloth_bounds(indices: vec3u) -> ClothContactBounds {
  let a = cloth_now(indices.x);
  let b = cloth_now(indices.y);
  let c = cloth_now(indices.z);
  let d = cloth_before(indices.x);
  let e = cloth_before(indices.y);
  let f = cloth_before(indices.z);
  return ClothContactBounds(min(min(min(a, b), c), min(min(d, e), f)), max(max(max(a, b), c), max(max(d, e), f)));
}

@compute @workgroup_size(64)
fn cloth_refit(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= contact.nodeCount) { return; }
  let span = clothTopology[id.x].xy;
  var bounds = cloth_bounds(clothTopology[contact.nodeCount + span.x].xyz);
  // Nodes own contiguous triangle spans. This refits every level without
  // inter-workgroup synchronization and retains swept bounds for fast folds.
  for (var i = span.x + 1u; i < span.y; i++) {
    let next = cloth_bounds(clothTopology[contact.nodeCount + i].xyz);
    bounds = ClothContactBounds(min(bounds.low, next.low), max(bounds.high, next.high));
  }
  clothBounds[id.x] = bounds;
}

fn cloth_combine(tri: ClothTri, bary: vec3f) -> vec3f {
  return tri[0] * bary.x + tri[1] * bary.y + tri[2] * bary.z;
}

fn cloth_edge_fraction(p: vec3f, a: vec3f, e: vec3f) -> f32 {
  return clamp(dot(p - a, e) / max(dot(e, e), 1e-20), 0.0, 1.0);
}
fn cloth_face_weights(p: vec3f, tri: ClothTri) -> vec3f {
  let u = tri[1] - tri[0];
  let v = tri[2] - tri[0];
  let n = cross(u, v);
  let area2 = dot(n, n);
  if (area2 > 1e-20) {
    let d = p - tri[0];
    let s = dot(cross(d, v), n) / area2;
    let t = dot(cross(u, d), n) / area2;
    if (s >= 0.0 && t >= 0.0 && s + t <= 1.0) { return vec3f(1.0 - s - t, s, t); }
  }
  var best = vec3f(1, 0, 0);
  var distance2 = 1e30;
  for (var i = 0u; i < 3u; i++) {
    let j = (i + 1u) % 3u;
    let e = tri[j] - tri[i];
    let t = cloth_edge_fraction(p, tri[i], e);
    let delta = p - (tri[i] + t * e);
    let d = dot(delta, delta);
    if (d < distance2) {
      distance2 = d;
      best = vec3f(0);
      best[i] = 1.0 - t;
      best[j] = t;
    }
  }
  return best;
}

fn cloth_edge_pair(a: vec3f, b: vec3f, u: vec3f, v: vec3f) -> vec2f {
  let r = a - b;
  let uu = dot(u, u);
  let vv = dot(v, v);
  let uv = dot(u, v);
  let ur = dot(u, r);
  let vr = dot(v, r);
  let denom = dot(cross(u, v), cross(u, v));
  var s = clamp((uv * vr - ur * vv) / max(denom, 1e-20), 0.0, 1.0);
  var t = (uv * s + vr) / max(vv, 1e-20);
  if (t <= 0.0 || t >= 1.0) {
    t = clamp(t, 0.0, 1.0);
    s = clamp((uv * t - ur) / max(uu, 1e-20), 0.0, 1.0);
  }
  return vec2f(s, clamp(t, 0.0, 1.0));
}
fn cloth_feature(a: ClothTri, b: ClothTri, feature: u32) -> ClothContactPair {
  var u = vec3f(0);
  var v = vec3f(0);
  if (feature < 3u) {
    u[feature] = 1.0;
    v = cloth_face_weights(a[feature], b);
  } else if (feature < 6u) {
    v[feature - 3u] = 1.0;
    u = cloth_face_weights(b[feature - 3u], a);
  } else {
    let i = (feature - 6u) / 3u;
    let j = (feature - 6u) % 3u;
    let p = (i + 1u) % 3u;
    let q = (j + 1u) % 3u;
    let st = cloth_edge_pair(a[i], b[j], a[p] - a[i], b[q] - b[j]);
    u[i] = 1.0 - st.x;
    u[p] = st.x;
    v[j] = 1.0 - st.y;
    v[q] = st.y;
  }
  let diff = cloth_combine(a, u) - cloth_combine(b, v);
  return ClothContactPair(u, v, dot(diff, diff));
}

fn cloth_add(index: u32, correction: vec3f) {
  let q = vec3i(round(correction * contact.fixedScale));
  if (all(q == vec3i(0))) { return; }
  let i = 4u * index;
  atomicAdd(&clothCorrection[i], q.x);
  atomicAdd(&clothCorrection[i + 1u], q.y);
  atomicAdd(&clothCorrection[i + 2u], q.z);
  atomicAdd(&clothCorrection[i + 3u], 1);
}
fn cloth_solve_pair(ia: vec3u, ib: vec3u) {
  if (any(ia == vec3u(ib.x)) || any(ia == vec3u(ib.y)) || any(ia == vec3u(ib.z))) { return; }
  let a = ClothTri(cloth_before(ia.x), cloth_before(ia.y), cloth_before(ia.z));
  let b = ClothTri(cloth_before(ib.x), cloth_before(ib.y), cloth_before(ib.z));
  let da = ClothTri(cloth_now(ia.x) - a[0], cloth_now(ia.y) - a[1], cloth_now(ia.z) - a[2]);
  let db = ClothTri(cloth_now(ib.x) - b[0], cloth_now(ib.y) - b[1], cloth_now(ib.z) - b[2]);
  let ma = vec3f(clothInvMass[ia.x], clothInvMass[ia.y], clothInvMass[ia.z]);
  let mb = vec3f(clothInvMass[ib.x], clothInvMass[ib.y], clothInvMass[ib.z]);
  if (all(ma == vec3f(0)) && all(mb == vec3f(0))) { return; }
  var maxSpeed2 = 0.0;
  for (var i = 0u; i < 3u; i++) {
    for (var j = 0u; j < 3u; j++) {
      let rel = da[i] - db[j];
      maxSpeed2 = max(maxSpeed2, dot(rel, rel));
    }
  }
  let speed = sqrt(maxSpeed2);
  for (var feature = 0u; feature < 15u; feature++) {
    cloth_solve_feature(ia, ib, a, b, da, db, ma, mb, speed, feature);
  }
}
fn cloth_solve_feature(ia: vec3u, ib: vec3u, a: ClothTri, b: ClothTri, da: ClothTri, db: ClothTri, ma: vec3f, mb: vec3f, speed: f32, feature: u32) {
  let tolerance = max(1e-6, contact.radius * 0.0001);
  var t = 0.0;
  for (var i = 0u; i < 32u; i++) {
    let at = ClothTri(a[0] + t * da[0], a[1] + t * da[1], a[2] + t * da[2]);
    let bt = ClothTri(b[0] + t * db[0], b[1] + t * db[1], b[2] + t * db[2]);
    let hit = cloth_feature(at, bt, feature);
    let distance = sqrt(hit.distance2);
    let gap = distance - contact.radius;
    if (gap <= tolerance) {
      let relative = cloth_combine(da, hit.a) - cloth_combine(db, hit.b);
      var n = cloth_combine(at, hit.a) - cloth_combine(bt, hit.b);
      if (distance <= 1e-8) {
        n = cross(bt[1] - bt[0], bt[2] - bt[0]);
        if (dot(n, n) <= 1e-20) { n = -relative; }
        if (dot(n, n) <= 1e-20) { return; }
        if (dot(n, relative) > 0.0) { n = -n; }
      }
      n = normalize(n);
      let correctionDepth = contact.radius + tolerance - distance - (1.0 - t) * dot(relative, n);
      let denominator = dot(ma, hit.a * hit.a) + dot(mb, hit.b * hit.b);
      if (correctionDepth > tolerance * 0.5 && denominator > 1e-20) {
        // The bound keeps fixed-point sums within i32 even when every triangle
        // could contribute at the same vertex. Repeated passes settle overlaps.
        let limit = 8.0 * contact.radius;
        for (var j = 0u; j < 3u; j++) {
          cloth_add(ia[j], n * min(limit, correctionDepth * ma[j] * hit.a[j] / denominator));
          cloth_add(ib[j], -n * min(limit, correctionDepth * mb[j] * hit.b[j] / denominator));
        }
        return;
      }
      if (speed <= 1e-8) { return; }
      t += max(tolerance / speed, 1e-4);
    } else {
      if (speed <= 1e-8) { return; }
      t += gap / speed;
    }
    if (t > 1.0) { return; }
  }
}

@compute @workgroup_size(64)
fn cloth_gather(@builtin(global_invocation_id) id: vec3u) {
  let triangle = id.x;
  if (triangle >= arrayLength(&clothTopology) - contact.nodeCount) { return; }
  let ia = clothTopology[contact.nodeCount + triangle].xyz;
  let query = cloth_bounds(ia);
  let radius = vec3f(contact.radius);
  var index = 0u;
  while (index < contact.nodeCount) {
    let node = clothTopology[index];
    let bounds = clothBounds[index];
    if (node.y <= triangle + 1u || any(query.low - radius > bounds.high) || any(query.high + radius < bounds.low)) {
      index = node.z;
      continue;
    }
    if (node.w != 0u) {
      for (var other = max(triangle + 1u, node.x); other < node.y; other++) {
        let ib = clothTopology[contact.nodeCount + other].xyz;
        let candidate = cloth_bounds(ib);
        if (all(query.low - radius <= candidate.high) && all(query.high + radius >= candidate.low)) { cloth_solve_pair(ia, ib); }
      }
    }
    index += 1u;
  }
}

@compute @workgroup_size(64)
fn cloth_apply(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= contact.vertices) { return; }
  let i = 4u * id.x;
  let count = atomicExchange(&clothCorrection[i + 3u], 0);
  if (count == 0) { return; }
  let dx = f32(atomicExchange(&clothCorrection[i], 0));
  let dy = f32(atomicExchange(&clothCorrection[i + 1u], 0));
  let dz = f32(atomicExchange(&clothCorrection[i + 2u], 0));
  let correction = vec3f(dx, dy, dz) / (f32(count) * contact.fixedScale);
  // Self-contact follows DAT. Bound its correction by the active rigid
  // surfaces so resolving a fold cannot push cloth through a collider.
  let current = cloth_now(id.x);
  var fraction = 1.0;
  for (var j = 0u; j < clothExternal.colliderCount; j++) {
    let collider = clothColliders[j];
    if (collider.c.x <= 0.0 || collider.c.w < -0.5) { continue; }
    let surface = eval_collider(collider, current);
    let inward = -dot(surface.nrm, correction);
    if (inward > 1e-10) {
      fraction = min(fraction, 0.999 * max(surface.dist, 0.0) / inward);
    }
  }
  let p = 3u * id.x;
  clothPosition[p] += fraction * correction.x;
  clothPosition[p + 1u] += fraction * correction.y;
  clothPosition[p + 2u] += fraction * correction.z;
}
`;
