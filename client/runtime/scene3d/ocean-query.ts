// CPU mirror of the GLSL/WGSL ocean vertex pass. Plain JS for server-side tools.
(function() {
  const smooth = (a: any, b: any, x: any) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const slope = (a: any, b: any, x: any) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return 6 * t * (1 - t) / (b - a); };
  function create(ocean: any, quality: any, floor: any, normalized: any = false): any {
    // Public Ocean props use zero as the default marker. Mounted scenes have
    // already applied defaults; retain explicit zero values in that form.
    const o = Object.assign({}, ocean), data = new Float32Array(84), safeFloor = sceneOceanFloor(floor);
    if (Array.isArray(o.swellWaves) && o.swellWaves.length > 0) return Object.assign(sceneOceanSwell(o, data, safeFloor, normalized), { table: create(Object.assign({}, o, { swellWaves: null }), quality, safeFloor, normalized) });
    if (!normalized) for (const [key, fallback] of Object.entries({waveHeight:.8, waveLength:18, choppiness:.6, speed:1, surf:.5})) {
      if (!Number.isFinite(o[key]) || o[key] === 0) o[key] = fallback;
    }
    data[0] = o.level || 0; data[3] = Number.isFinite(o.speed) ? o.speed : 1;
    data[19] = Number.isFinite(o.surf) ? o.surf : 0.5;
    window.__gosx_scene3d_ocean_waves.write(o, quality, data);
    return { data, floor: safeFloor };
  }
  // Normal deliberately uses the GPU tangents: the shader does not differentiate
  // shoaling or run-up spatially. Velocity is the material (water-particle) velocity.
  function evaluate(query: any, x: any, z: any, seconds: any) {
    const u = query.data, t = query.swell ? seconds : Math.fround(seconds), depth = u[0] - query.floor(x, z);
    let px = x, y = u[0], pz = z, vx = 0, vy = 0, vz = 0;
    let dxx = 1, dxy = 0, dxz = 0, dzx = 0, dzy = 0, dzz = 1;
    if (query.swell) { const w = sceneOceanEvalSwell(query, x, z, t, depth); px += w[0]; y += w[1]; pz += w[2]; dxx += w[3]; dxy += w[4]; dxz += w[5]; dzx += w[6]; dzy += w[7]; dzz += w[8]; vx += w[9]; vy += w[10]; vz += w[11]; }
    for (let i = 0; i < u[27]; i++) {
      const b = 36 + i * 8, wx = u[b], wz = u[b + 1], k = u[b + 2], omega = u[b + 3];
      const shoal = smooth(0, 1.2, depth * k), a = u[b + 4] * shoal, qa = u[b + 5] * shoal;
      const phase = k * (wx * x + wz * z) - omega * t + u[b + 6], s = Math.sin(phase), c = Math.cos(phase);
      px += qa * wx * c; y += a * s; pz += qa * wz * c;
      dxx -= k * qa * wx * wx * s; dxy += k * a * wx * c; dxz -= k * qa * wx * wz * s;
      dzx -= k * qa * wx * wz * s; dzy += k * a * wz * c; dzz -= k * qa * wz * wz * s;
      vx += qa * wx * omega * s; vy -= a * omega * c; vz += qa * wz * omega * s;
    }
    const phase = t * u[3] / 9 + 0.15 * Math.sin(x * 0.07 + 1.3) + 0.08 * Math.sin(x * 0.19);
    const ph = phase - Math.floor(phase), up = smooth(0, 0.28, ph), down = smooth(0.28, 1, ph);
    const runup = u[19] * 0.45 * (1 - smooth(0.3, 4, depth));
    y += runup * up * (1 - down);
    vy += runup * (slope(0, 0.28, ph) * (1 - down) - up * slope(0.28, 1, ph)) * u[3] / 9;
    const nx = dzy * dxz - dzz * dxy, ny = dzz * dxx - dzx * dxz, nz = dzx * dxy - dzy * dxx;
    const length = Math.hypot(nx, ny, nz) || 1;
    return { x: px, y, z: pz, normal: { x: nx / length, y: ny / length, z: nz / length },
      velocity: { x: vx, y: vy, z: vz }, tangentX: { x: dxx, y: dxy, z: dxz }, tangentZ: { x: dzx, y: dzy, z: dzz } };
  }
  // Two fixed-point steps supply a starting point. Newton refinement includes
  // floor gradients numerically; this also converges through a sloping shoreline.
  function sample(query: any, x: any, z: any, seconds: any) {
    let qx = x, qz = z;
    for (let i = 0; i < 2; i++) { const p = evaluate(query, qx, qz, seconds); qx += x - p.x; qz += z - p.z; }
    for (let i = 0; i < 8; i++) {
      const p = evaluate(query, qx, qz, seconds), ex = p.x - x, ez = p.z - z;
      if (Math.hypot(ex, ez) < 1e-8) break;
      const h = 0.001, dx = evaluate(query, qx + h, qz, seconds), dz = evaluate(query, qx, qz + h, seconds);
      const a = (dx.x - p.x) / h, b = (dz.x - p.x) / h, c = (dx.z - p.z) / h, d = (dz.z - p.z) / h, determinant = a * d - b * c;
      if (Math.abs(determinant) < 1e-8) { qx -= ex * 0.5; qz -= ez * 0.5; }
      else { qx -= (d * ex - b * ez) / determinant; qz -= (a * ez - c * ex) / determinant; }
    }
    return Object.assign(evaluate(query, qx, qz, seconds), { parameterX: qx, parameterZ: qz });
  }
  // Filter R before signed-sqrt decoding like the GPU; use deep water outside the chart.
  function bathymetry(image: any, mapping: any) {
    const { width, height, data } = image, b = mapping;
    return (x: any, z: any) => {
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) return -1e4;
      const px = Math.max(0, Math.min(width - 1, (x - b.minX) / (b.maxX - b.minX) * width - 0.5)), pz = Math.max(0, Math.min(height - 1, (z - b.minZ) / (b.maxZ - b.minZ) * height - 0.5));
      const ix = Math.floor(px), iz = Math.floor(pz), jx = Math.min(ix + 1, width - 1), jz = Math.min(iz + 1, height - 1), tx = px - ix, tz = pz - iz;
      const r = (xx: any, zz: any) => data[(zz * width + xx) * 4] / 255, value = (r(ix, iz) * (1 - tx) + r(jx, iz) * tx) * (1 - tz) + (r(ix, jz) * (1 - tx) + r(jx, jz) * tx) * tz;
      if (b.encoding === "signed-sqrt") { const s = 2 * value - 1; return sceneOceanOffset(b) + Math.sign(s) * s * s * Math.max(Math.abs(b.minHeight), Math.abs(b.maxHeight)); }
      return b.minHeight + value * (b.maxHeight - b.minHeight);
    };
  }
  function probe(host: any, ocean: any, seconds: any, seq: any, quality: any) { const n = Math.min(64, Math.max(0, Math.floor(host[10]) || 0)); if (!n) return; ocean = ocean.world || ocean; if (host.gerstnerFor !== ocean || host.gerstnerQ !== quality) { host.gerstnerFor = ocean; host.gerstnerQ = quality; const q = create(ocean, quality, ocean.bathymetry, true); host.gerstner = q.table || q; } for (let i = 0; i < n; i++) { const s = sample(host.gerstner, host[18 + 2 * i], host[19 + 2 * i], seconds); host[146 + 3 * i] = s.y; host[147 + 3 * i] = s.normal.x; host[148 + 3 * i] = s.normal.z; } host[11] = seq; host[12] = 0; host[13] = 3; host[14] = n; host[15] = 0; host[16] = performance.timeOrigin + performance.now(); host[17]++; host[339] = host[338]; }
  window.__gosx_scene3d_ocean_query_api = window.__gosx_scene3d_ocean_query = { create, evaluate, sample, bathymetry, probe };
})();
function sceneOceanFloor(f: any) { return typeof f === "function" ? f : () => -1e4; }
function sceneOceanOffset(b: any) { return Number.isFinite(b.heightOffset) ? b.heightOffset : 0; }
function sceneOceanSwell(o: any, data: Float32Array, floor: any, normalized: any) {
  const c01 = (v: any) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0, chop = normalized ? (Number.isFinite(o.choppiness) ? c01(o.choppiness) : 0.6) : (c01(o.choppiness) || 0.6), surf = normalized ? (Number.isFinite(o.surf) ? c01(o.surf) : 0.5) : (c01(o.surf) || 0.5);
  data[0] = Math.fround(Number.isFinite(o.level) ? o.level : 0); data[3] = 1; data[19] = Math.fround(surf); data[27] = 0; return { data, floor, swell: o.swellWaves, chop };
}
function sceneOceanEvalSwell(q: any, x: number, z: number, t: number, depth: number) {
  let px = 0, py = 0, pz = 0, xx = 0, xy = 0, xz = 0, zx = 0, zy = 0, zz = 0, vx = 0, vy = 0, vz = 0;
  for (const w of q.swell) { const s0 = Math.max(0, Math.min(1, depth * w.k / 1.2)), a = w.amplitude * s0 * s0 * (3 - 2 * s0), ch = q.chop * a, th = w.k * (w.dx * x + w.dz * z) - w.omega * t + w.phase, s = Math.sin(th), c = Math.cos(th); px -= ch * w.dx * s; py += a * c; pz -= ch * w.dz * s; vx += ch * w.dx * w.omega * c; vy += a * w.omega * s; vz += ch * w.dz * w.omega * c; xx -= w.k * ch * w.dx * w.dx * c; xy -= w.k * a * w.dx * s; xz -= w.k * ch * w.dx * w.dz * c; zx -= w.k * ch * w.dx * w.dz * c; zy -= w.k * a * w.dz * s; zz -= w.k * ch * w.dz * w.dz * c; }
  return [px, py, pz, xx, xy, xz, zx, zy, zz, vx, vy, vz];
}
