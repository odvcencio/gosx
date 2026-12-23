// GTAO: ground-truth ambient occlusion that darkens indirect light only
// (scene.GTAO).
//
// This chunk (bootstrap-feature-scene3d-gtao.js) loads only for a scene whose
// post chain lists "gtao"; the mount fetches it with the renderer chunk. It
// publishes window.__gosx_scene3d_gtao_api. gtao-wgpu.ts and gtao-gl.ts hold the
// two backends and register below.
//
// The frame, in order:
//   1. a half-resolution depth pass of every opaque draw (meshes, skinned
//      meshes, instanced meshes, crowds; never a blended one) with the
//      unjittered camera, so the occlusion does not shimmer with TAA;
//   2. the GTAO pass at half resolution: normals rebuilt from depth, then for
//      each slice the cosine-weighted visibility between the two horizons, in
//      closed form (Jimenez et al. 2016), averaged over slices;
//   3. one depth-aware blur, written as occlusion in R and view depth in G;
//   4. the main pass takes four depth-aware taps of it, folds it with the
//      material's own occlusion (the smaller wins), adds the multi-bounce lift
//      and multiplies the ambient term by it, and the image light's reflection by
//      the specular occlusion. A direct light is never multiplied by it.
// Diffuse image light moves to nine spherical harmonic coefficients in uniforms
// while GTAO is on, so the occlusion texture can take the irradiance cube's
// slot and the texture count stays where it was.
//
// referenceVisibility below is the same integral on the CPU, one pixel at a
// time, with as many slices and steps as the caller asks for. The shaders are
// checked against it; it is the definition of what they approximate.
(() => {
  const w = window as any;
  if (w.__gosx_scene3d_gtao_api) return;

  const clampNum = (v: any, fallback: number, lo: number, hi: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.max(lo, Math.min(hi, n)) : fallback;
  };

  // settings reads one effect's fields with the Go defaults and ranges.
  function settings(effect: any): { radius: number; intensity: number; slices: number; steps: number } {
    const high = effect && effect.quality === "high";
    return {
      radius: clampNum(effect && effect.radius, 0.5, 0.05, 8),
      intensity: clampNum(effect && effect.intensity, 1, 0, 1),
      slices: high ? 4 : 2,
      steps: 4,
    };
  }

  // depthPlan takes the opaque lists of the frame's three draw families and
  // nothing else. A blended draw writes no occlusion depth: it does not hide
  // what is behind it from the ambient light the way a solid does.
  function depthPlan(lists: any): { meshes: any[]; instanced: any[]; crowds: any[] } {
    const opaque = (family: any): any[] => (family && Array.isArray(family.opaque) ? family.opaque.filter((o: any) => o && !o.viewCulled) : []);
    return { meshes: opaque(lists && lists.meshes), instanced: opaque(lists && lists.instanced), crowds: opaque(lists && lists.crowds) };
  }

  // ---------------------------------------------------------------------------
  // The CPU reference: the closed-form GTAO integral for one pixel.
  //
  // View space: x right, y up, the camera at the origin looking down -z, so a
  // surface point is at (x, y, -depth). `depth` is the buffer of distances
  // along -z. Each slice is a plane that holds the view vector and one
  // screen-space direction; the visibility in it is the integral of the
  // cosine-weighted, clamped arc between the two horizons (Jimenez 2016, eq. 10
  // and 11), scaled by the length of the normal projected into the slice, then
  // averaged over slices.
  // ---------------------------------------------------------------------------
  function referenceVisibility(view: any, px: number, py: number, options: any): number {
    const width = view.width, height = view.height, depth = view.depth;
    const tanHalf = Math.tan(view.fovY / 2), aspect = width / height;
    const position = (x: number, y: number, out: number[]) => {
      const d = depth[y * width + x];
      out[0] = ((x + 0.5) / width * 2 - 1) * tanHalf * aspect * d;
      out[1] = (1 - (y + 0.5) / height * 2) * tanHalf * d;
      out[2] = -d;
    };
    // A sample lands between pixels. Its depth is the bilinear blend of the
    // reciprocal depth (linear in screen space on any plane), and its position
    // is on the camera ray through the exact sample point, so a sample stays in
    // the slice plane the way the GPU's filtered fetch does.
    const samplePosition = (fx: number, fy: number, out: number[]) => {
      const cx = Math.max(0, Math.min(width - 1, fx)), cy = Math.max(0, Math.min(height - 1, fy));
      const x0 = Math.floor(cx), y0 = Math.floor(cy), x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1);
      const tx = cx - x0, ty = cy - y0;
      const r = (x: number, y: number) => 1 / depth[y * width + x];
      const inv = (r(x0, y0) * (1 - tx) + r(x1, y0) * tx) * (1 - ty) + (r(x0, y1) * (1 - tx) + r(x1, y1) * tx) * ty;
      const d = 1 / inv;
      out[0] = ((cx + 0.5) / width * 2 - 1) * tanHalf * aspect * d;
      out[1] = (1 - (cy + 0.5) / height * 2) * tanHalf * d;
      out[2] = -d;
    };
    const clampX = (x: number) => Math.max(0, Math.min(width - 1, x));
    const clampY = (y: number) => Math.max(0, Math.min(height - 1, y));
    const P = [0, 0, 0], A = [0, 0, 0], B = [0, 0, 0];
    position(px, py, P);
    const centre = P[2];
    // Normal from depth: on each axis take the neighbour whose depth differs less, so an edge does not bend it.
    const diff = (dx: number, dy: number): number[] => {
      const out = [0, 0, 0];
      const x1 = clampX(px + dx), y1 = clampY(py + dy), x0 = clampX(px - dx), y0 = clampY(py - dy);
      position(x1, y1, A); position(x0, y0, B);
      const useA = Math.abs(A[2] - centre) < Math.abs(B[2] - centre);
      const Q = useA ? A : B, sign = useA ? 1 : -1;
      for (let k = 0; k < 3; k++) out[k] = (Q[k] - P[k]) * sign;
      return out;
    };
    const ddx = diff(1, 0), ddy = diff(0, -1); // pixel y grows downwards
    let N = [ddx[1] * ddy[2] - ddx[2] * ddy[1], ddx[2] * ddy[0] - ddx[0] * ddy[2], ddx[0] * ddy[1] - ddx[1] * ddy[0]];
    const nl = Math.hypot(N[0], N[1], N[2]) || 1;
    N = [N[0] / nl, N[1] / nl, N[2] / nl];
    const pl = Math.hypot(P[0], P[1], P[2]) || 1;
    const V = [-P[0] / pl, -P[1] / pl, -P[2] / pl];
    if (N[0] * V[0] + N[1] * V[1] + N[2] * V[2] < 0) N = [-N[0], -N[1], -N[2]];

    const slices = Math.max(1, Math.floor(options.slices)), steps = Math.max(1, Math.floor(options.steps));
    const radius = options.radius;
    // The radius in pixels at this depth.
    const radiusPx = radius * (height / 2) / (tanHalf * Math.abs(centre));
    const falloffRange = 0.615 * radius, falloffFrom = radius * (1 - 0.615);
    // Slice planes all hold the view vector. Their directions are spread
    // evenly round V, in the plane perpendicular to it, so the average over
    // slices is unbiased at every pixel and not only on the view axis. Each
    // slice walks the screen along the projection of its direction.
    const up = Math.abs(V[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
    let e1 = [V[1] * up[2] - V[2] * up[1], V[2] * up[0] - V[0] * up[2], V[0] * up[1] - V[1] * up[0]];
    const e1l = Math.hypot(e1[0], e1[1], e1[2]);
    e1 = [e1[0] / e1l, e1[1] / e1l, e1[2] / e1l];
    const e2 = [V[1] * e1[2] - V[2] * e1[1], V[2] * e1[0] - V[0] * e1[2], V[0] * e1[1] - V[1] * e1[0]];
    const toPixel = (Q: number[], out: number[]) => {
      out[0] = ((Q[0] / -Q[2]) / (tanHalf * aspect) + 1) / 2 * width - 0.5;
      out[1] = (1 - (Q[1] / -Q[2]) / tanHalf) / 2 * height - 0.5;
    };
    const p0 = [0, 0], p1 = [0, 0];
    toPixel(P, p0);
    let total = 0;
    for (let s = 0; s < slices; s++) {
      // options.phase rotates every slice by that share of the slice spacing: the per-pixel noise TAA averages out.
      const phi = (s + 0.5 + (options.phase || 0)) / slices * Math.PI;
      const D = [Math.cos(phi) * e1[0] + Math.sin(phi) * e2[0], Math.cos(phi) * e1[1] + Math.sin(phi) * e2[1], Math.cos(phi) * e1[2] + Math.sin(phi) * e2[2]];
      const eps = 1e-3 * Math.abs(centre);
      toPixel([P[0] + eps * D[0], P[1] + eps * D[1], P[2] + eps * D[2]], p1);
      let sx = p1[0] - p0[0], sy = p1[1] - p0[1];
      const sl = Math.hypot(sx, sy) || 1;
      sx /= sl; sy /= sl;
      const dv = D[0] * V[0] + D[1] * V[1] + D[2] * V[2];
      const ortho = [D[0] - dv * V[0], D[1] - dv * V[1], D[2] - dv * V[2]];
      const axis = [D[1] * V[2] - D[2] * V[1], D[2] * V[0] - D[0] * V[2], D[0] * V[1] - D[1] * V[0]];
      const na = N[0] * axis[0] + N[1] * axis[1] + N[2] * axis[2];
      const projected = [N[0] - na * axis[0], N[1] - na * axis[1], N[2] - na * axis[2]];
      const projectedLength = Math.hypot(projected[0], projected[1], projected[2]);
      if (projectedLength < 1e-6) { total += 1; continue; }
      const sign = ortho[0] * projected[0] + ortho[1] * projected[1] + ortho[2] * projected[2] < 0 ? -1 : 1;
      const cosN = Math.max(-1, Math.min(1, (projected[0] * V[0] + projected[1] * V[1] + projected[2] * V[2]) / projectedLength));
      const n = sign * Math.acos(cosN);
      // The cosine of the horizon on each side starts at the lowest horizon the normal allows.
      const lowCos = [Math.cos(n + Math.PI / 2), Math.cos(n - Math.PI / 2)];
      const horizon = [-1, -1]; // [+D side, -D side]
      for (let side = 0; side < 2; side++) {
        const dir = side === 0 ? 1 : -1;
        let best = -1;
        for (let t = 1; t <= steps; t++) {
          const u = (t - 1 + (options.jitter || 0)) / steps, offset = Math.max(1, u * u * radiusPx);
          const S = [0, 0, 0];
          samplePosition(p0[0] + dir * sx * offset, p0[1] + dir * sy * offset, S);
          const dx = S[0] - P[0], dy = S[1] - P[1], dz = S[2] - P[2];
          const dist = Math.hypot(dx, dy, dz);
          if (dist < 1e-6) continue;
          let shc = (dx * V[0] + dy * V[1] + dz * V[2]) / dist;
          // The default falloff fades a sample's reach out over the outer 61.5% of the radius; hardRadius ignores every sample beyond it.
          const weight = options.hardRadius ? (dist <= radius ? 1 : 0) : Math.max(0, Math.min(1, (dist - falloffFrom) / -falloffRange + 1));
          shc = lowCos[side] + (shc - lowCos[side]) * weight;
          if (shc > best) best = shc;
        }
        horizon[side] = best;
      }
      let h0 = -Math.acos(Math.max(-1, Math.min(1, horizon[1]))); // the -D side
      let h1 = Math.acos(Math.max(-1, Math.min(1, horizon[0])));  // the +D side
      h0 = n + Math.max(-Math.PI / 2, Math.min(Math.PI / 2, h0 - n));
      h1 = n + Math.max(-Math.PI / 2, Math.min(Math.PI / 2, h1 - n));
      const sinN = Math.sin(n);
      const arc0 = (cosN + 2 * h0 * sinN - Math.cos(2 * h0 - n)) / 4;
      const arc1 = (cosN + 2 * h1 * sinN - Math.cos(2 * h1 - n)) / 4;
      total += projectedLength * (arc0 + arc1);
    }
    return Math.max(0, Math.min(1, total / slices));
  }

  // ---------------------------------------------------------------------------
  // Nine spherical harmonic coefficients for the diffuse image light.
  // ---------------------------------------------------------------------------
  const SH_C0 = 0.282095, SH_C1 = 0.488603, SH_C2 = [1.092548, 1.092548, 0.315392, 1.092548, 0.546274];
  function shBasis(x: number, y: number, z: number): number[] {
    return [SH_C0, SH_C1 * y, SH_C1 * z, SH_C1 * x, SH_C2[0] * x * y, SH_C2[1] * y * z, SH_C2[2] * (3 * z * z - 1), SH_C2[3] * x * z, SH_C2[4] * (x * x - y * y)];
  }
  // projectIrradianceSH projects a function d -> value (or [r, g, b]) of direction
  // onto nine coefficients per channel by a least-squares fit over the sphere:
  // 27 floats ordered coefficient-major, three channels each. The renderer
  // gives it the diffuse irradiance cube it already holds (what a white diffuse
  // surface returns for each normal), so the fit is of a smooth function.
  function projectIrradianceSH(irradiance: (d: number[]) => any, samples = 4096): Float32Array {
    const out = new Float64Array(27);
    const weight = 4 * Math.PI / samples;
    for (let i = 0; i < samples; i++) {
      const y = 1 - (i + 0.5) / samples * 2, r = Math.sqrt(Math.max(0, 1 - y * y)), a = i * 2.399963229728653;
      const d = [Math.cos(a) * r, y, Math.sin(a) * r];
      const value = irradiance(d);
      const rgb = Array.isArray(value) ? value : [value, value, value];
      const basis = shBasis(d[0], d[1], d[2]);
      for (let k = 0; k < 9; k++) for (let c = 0; c < 3; c++) out[k * 3 + c] += rgb[c] * basis[k] * weight;
    }
    return Float32Array.from(out);
  }

  // evaluateIrradianceSH reads the diffuse image light for a normal: the same
  // sum the shaders run.
  function evaluateIrradianceSH(sh: ArrayLike<number>, n: number[]): number[] {
    const basis = shBasis(n[0], n[1], n[2]);
    const out = [0, 0, 0];
    for (let k = 0; k < 9; k++) for (let c = 0; c < 3; c++) out[c] += sh[k * 3 + c] * basis[k];
    return out;
  }

  // The two visibility terms the PBR fragment applies, on the CPU: the shaders' own constants (multi-bounce after Jimenez et
  // al. 2016, specular occlusion after Lagarde and de Rousiers 2014). Both are exactly 1 at an occlusion of 1, so a pixel
  // GTAO finds open keeps the lit result it had without GTAO.
  function ambientVisibility(ao: number, albedo: number[]): number[] {
    return albedo.map((c: number) => {
      const a = 2.0404 * c - 0.3324, b = -4.7951 * c + 0.6417, g = 2.7552 * c + 0.6903;
      return Math.min(1, Math.max(ao, ((ao * a + b) * ao + g) * ao));
    });
  }
  function specularVisibility(NoV: number, ao: number, roughness: number): number {
    return Math.max(0, Math.min(1, Math.pow(NoV + ao, Math.pow(2, -16 * roughness - 1)) - 1 + ao));
  }

  const api: any = {
    version: 1, settings, depthPlan, referenceVisibility, ambientVisibility, specularVisibility, projectIrradianceSH, evaluateIrradianceSH,
    stats: { frames: 0 }, webgpu: null, webgl: null,
  };
  w.__gosx_scene3d_gtao_api = api;
})();
