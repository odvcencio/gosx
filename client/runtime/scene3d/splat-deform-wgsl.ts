export const SPLAT_DEFORM_TET_WGSL = `
struct TetRecord { indices: vec4<u32>, invDm0: vec4<f32>, invDm1: vec4<f32>, invDm2: vec4<f32> };
struct RestSplatBind { restPos: vec4<f32>, restScaleOp: vec4<f32>, restQuat: vec4<f32>, bary: vec4<f32>, colorOpacity: vec4<f32>, tetMeta: vec4<u32> };
struct RenderSplat { positionOpacity: vec4<f32>, scale: vec4<f32>, rotation: vec4<f32>, color: vec4<f32> };
struct DeformParams { splatCount: u32, pad0: u32, pad1: u32, pad2: u32 };
struct EigenResult { values: vec3<f32>, vectors: mat3x3<f32>, matrix: mat3x3<f32> };
@group(0) @binding(0) var<storage, read> tetVerts: array<f32>;
@group(0) @binding(1) var<storage, read> tets: array<TetRecord>;
@group(0) @binding(2) var<storage, read> restSplats: array<RestSplatBind>;
@group(0) @binding(3) var<storage, read_write> outSplats: array<RenderSplat>;
@group(0) @binding(4) var<uniform> params: DeformParams;
fn jacobi(aIn: mat3x3<f32>, uIn: mat3x3<f32>, p: u32, q: u32) -> EigenResult {
  var a = aIn;
  var u = uIn;
  let apq = a[q][p];
  if (abs(apq) > 1e-12) {
    let tau = (a[q][q] - a[p][p]) / (2.0 * apq);
    var t = 1.0 / (abs(tau) + sqrt(1.0 + tau * tau));
    if (tau < 0.0) { t = -t; }
    let c = inverseSqrt(1.0 + t * t);
    let s = t * c;
    var j = mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0));
    if (p == 0u && q == 1u) { j[0][0] = c; j[1][1] = c; j[1][0] = s; j[0][1] = -s; }
    if (p == 0u && q == 2u) { j[0][0] = c; j[2][2] = c; j[2][0] = s; j[0][2] = -s; }
    if (p == 1u && q == 2u) { j[1][1] = c; j[2][2] = c; j[2][1] = s; j[1][2] = -s; }
    a = transpose(j) * a * j;
    u = u * j;
  }
  return EigenResult(vec3<f32>(a[0][0], a[1][1], a[2][2]), u, a);
}
fn quatFromBasis(m: mat3x3<f32>) -> vec4<f32> {
  let trace = m[0][0] + m[1][1] + m[2][2];
  var q = vec4<f32>(1.0, 0.0, 0.0, 0.0);
  if (trace > 0.0) {
    let s = sqrt(trace + 1.0) * 2.0;
    q = vec4<f32>(0.25 * s, (m[1][2] - m[2][1]) / s, (m[2][0] - m[0][2]) / s, (m[0][1] - m[1][0]) / s);
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    let s = sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]) * 2.0;
    q = vec4<f32>((m[1][2] - m[2][1]) / s, 0.25 * s, (m[1][0] + m[0][1]) / s, (m[2][0] + m[0][2]) / s);
  } else if (m[1][1] > m[2][2]) {
    let s = sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]) * 2.0;
    q = vec4<f32>((m[2][0] - m[0][2]) / s, (m[1][0] + m[0][1]) / s, 0.25 * s, (m[2][1] + m[1][2]) / s);
  } else {
    let s = sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]) * 2.0;
    q = vec4<f32>((m[0][1] - m[1][0]) / s, (m[2][0] + m[0][2]) / s, (m[2][1] + m[1][2]) / s, 0.25 * s);
  }
  return normalize(q);
}
fn quatMatrix(qIn: vec4<f32>) -> mat3x3<f32> {
  let q = normalize(qIn);
  let w = q.x; let x = q.y; let y = q.z; let z = q.w;
  return mat3x3<f32>(
    vec3<f32>(1.0 - 2.0 * (y*y + z*z), 2.0 * (x*y + w*z), 2.0 * (x*z - w*y)),
    vec3<f32>(2.0 * (x*y - w*z), 1.0 - 2.0 * (x*x + z*z), 2.0 * (y*z + w*x)),
    vec3<f32>(2.0 * (x*z + w*y), 2.0 * (y*z - w*x), 1.0 - 2.0 * (x*x + y*y)));
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= params.splatCount) { return; }
  let bind = restSplats[i];
  let tet = tets[bind.tetMeta.x];
  let x0 = vec3<f32>(tetVerts[tet.indices.x*3u], tetVerts[tet.indices.x*3u+1u], tetVerts[tet.indices.x*3u+2u]);
  let x1 = vec3<f32>(tetVerts[tet.indices.y*3u], tetVerts[tet.indices.y*3u+1u], tetVerts[tet.indices.y*3u+2u]);
  let x2 = vec3<f32>(tetVerts[tet.indices.z*3u], tetVerts[tet.indices.z*3u+1u], tetVerts[tet.indices.z*3u+2u]);
  let x3 = vec3<f32>(tetVerts[tet.indices.w*3u], tetVerts[tet.indices.w*3u+1u], tetVerts[tet.indices.w*3u+2u]);
  let bary = bind.bary;
  let posRaw = bary.x*x0 + bary.y*x1 + bary.z*x2 + bary.w*x3;
  let pos = select(bind.restPos.xyz, posRaw, all(posRaw == posRaw) && all(abs(posRaw) < vec3<f32>(1e20)));
  let ds = mat3x3<f32>(x1-x0, x2-x0, x3-x0);
  let invDm = mat3x3<f32>(tet.invDm0.xyz, tet.invDm1.xyz, tet.invDm2.xyz);
  var fe = ds * invDm;
  var detFe = dot(fe[0], cross(fe[1], fe[2]));
  let finiteFe = all(fe[0] == fe[0]) && all(fe[1] == fe[1]) && all(fe[2] == fe[2]) && all(abs(fe[0]) < vec3<f32>(1e4)) && all(abs(fe[1]) < vec3<f32>(1e4)) && all(abs(fe[2]) < vec3<f32>(1e4));
  // Degenerate, inverted, and non-finite elements use a rigid identity fallback.
  if (!finiteFe || !(detFe >= 1e-6) || !(detFe < 1e20)) {
    fe = mat3x3<f32>(vec3<f32>(1.0,0.0,0.0), vec3<f32>(0.0,1.0,0.0), vec3<f32>(0.0,0.0,1.0));
    detFe = 1.0;
  }
  let rest = quatMatrix(bind.restQuat);
  let m = fe * rest * mat3x3<f32>(vec3<f32>(bind.restScaleOp.x,0.0,0.0), vec3<f32>(0.0,bind.restScaleOp.y,0.0), vec3<f32>(0.0,0.0,bind.restScaleOp.z));
  let sigma = m * transpose(m);
  var eig = EigenResult(vec3<f32>(sigma[0][0],sigma[1][1],sigma[2][2]), mat3x3<f32>(vec3<f32>(1.0,0.0,0.0),vec3<f32>(0.0,1.0,0.0),vec3<f32>(0.0,0.0,1.0)), sigma);
  for (var sweep = 0u; sweep < 5u; sweep = sweep + 1u) {
    eig = jacobi(eig.matrix, eig.vectors, 0u, 1u);
    eig = jacobi(eig.matrix, eig.vectors, 0u, 2u);
    eig = jacobi(eig.matrix, eig.vectors, 1u, 2u);
  }
  var vx = eig.values.x; var vy = eig.values.y; var vz = eig.values.z;
  var c0 = eig.vectors[0]; var c1 = eig.vectors[1]; var c2 = eig.vectors[2];
  if (vx < vy) { let v=vx; vx=vy; vy=v; let c=c0; c0=c1; c1=c; }
  if (vy < vz) { let v=vy; vy=vz; vz=v; let c=c1; c1=c2; c2=c; }
  if (vx < vy) { let v=vx; vx=vy; vy=v; let c=c0; c0=c1; c1=c; }
  if (dot(cross(c0, c1), c2) < 0.0) { c2 = -c2; }
  let root = sqrt(clamp(select(vec3<f32>(0.0), vec3<f32>(vx,vy,vz), all(vec3<f32>(vx,vy,vz) == vec3<f32>(vx,vy,vz))), vec3<f32>(0.0), vec3<f32>(1e20)));
  let restScale = bind.restScaleOp.xyz;
  let restMin = min(restScale.x, min(restScale.y, restScale.z));
  let restMax = max(restScale.x, max(restScale.y, restScale.z));
  let restSorted = vec3<f32>(restMax, restScale.x + restScale.y + restScale.z - restMin - restMax, restMin);
  let scale = clamp(root, 0.1 * restSorted, 4.0 * restSorted);
  let safeScale = select(restSorted, scale, all(scale == scale) && all(abs(scale) < vec3<f32>(1e20)));
  let safeRotation = quatFromBasis(mat3x3<f32>(c0,c1,c2));
  outSplats[i] = RenderSplat(vec4<f32>(pos, bind.restScaleOp.w), vec4<f32>(safeScale, 0.0), safeRotation, vec4<f32>(bind.colorOpacity.xyz, bind.colorOpacity.w));
}
`;
