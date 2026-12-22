// Ocean.Masks: the named meshes are volumes without water. Their lowest and highest point over each spot of the sea
// are written into a small map, which the ocean fragment shaders read to discard the water between the two.
(function() {
  const SIZE = 256, UNIT = 14, NONE = 1e9;
  // The first row of the map says where it lies; the spans start on the second.
  const GLSL = `uniform highp sampler2D u_oceanMask;
bool oceanMasked(vec3 p) {
  ivec2 size = textureSize(u_oceanMask, 0); if (size.y < 2) return false;
  vec2 at = (p.xz - texelFetch(u_oceanMask, ivec2(0), 0).xy) * texelFetch(u_oceanMask, ivec2(1, 0), 0).xy;
  if (any(lessThan(at, vec2(0))) || any(greaterThanEqual(at, vec2(size.x, size.y - 1)))) return false;
  vec2 span = texelFetch(u_oceanMask, ivec2(at) + ivec2(0, 1), 0).xy; return p.y >= span.x && p.y <= span.y;
}`;
  const WGSL = `
@group(0) @binding(4) var oceanMask: texture_2d<f32>;
fn oceanMasked(p: vec3f) -> bool {
  let size = vec2i(textureDimensions(oceanMask)); if (size.y < 2) { return false; }
  let at = (p.xz - textureLoad(oceanMask, vec2i(0, 0), 0).xy) * textureLoad(oceanMask, vec2i(1, 0), 0).xy;
  if (any(at < vec2f(0.0)) || any(at >= vec2f(f32(size.x), f32(size.y - 1)))) { return false; }
  let span = textureLoad(oceanMask, vec2i(at) + vec2i(0, 1), 0).xy; return p.y >= span.x && p.y <= span.y;
}`;

  const owns = (object: any, id: string) => {
    const own = String(object?.id || "");
    return own === id || [":", "/", "#", "-prim"].some(mark => own.startsWith(id + mark));
  };

  // triangles returns the world positions of every mask mesh, nine numbers per triangle.
  function triangles(ocean: any, bundle: any): number[] {
    const ids: string[] = ocean?.masks || [], out: number[] = [];
    if (!ids.length) return out;
    for (const object of bundle?.meshObjects || []) {
      if (!ids.some(id => owns(object, id))) continue;
      // A renderer that keeps geometry on the GPU is given local positions and the matrix that places them.
      const local = object.directVertices && object.vertices?.positions, m = local && object.modelMatrix;
      const positions = local || bundle.worldMeshPositions;
      const count = Math.floor(object.vertexCount / 3) * 3, first = local ? 0 : object.vertexOffset;
      for (let v = first; v < first + count; v++) {
        const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2];
        if (m) out.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        else out.push(x, y, z);
      }
    }
    return out;
  }

  // map rasterizes the triangles from above: RG holds the lowest and highest mesh point at each texel centre.
  function map(mesh: number[]) {
    let minX = NONE, minZ = NONE, maxX = -NONE, maxZ = -NONE;
    for (let i = 0; i < mesh.length; i += 3) {
      minX = Math.min(minX, mesh[i]); maxX = Math.max(maxX, mesh[i]);
      minZ = Math.min(minZ, mesh[i + 2]); maxZ = Math.max(maxZ, mesh[i + 2]);
    }
    if (!(maxX > minX && maxZ > minZ)) return null;
    const perX = SIZE / (maxX - minX), perZ = SIZE / (maxZ - minZ), data = new Float32Array(SIZE * (SIZE + 1) * 2);
    for (let i = SIZE * 2; i < data.length; i += 2) { data[i] = NONE; data[i + 1] = -NONE; }
    data.set([minX, minZ], 0); data.set([perX, perZ], 2);
    for (let t = 0; t + 8 < mesh.length; t += 9) {
      const ax = (mesh[t] - minX) * perX, az = (mesh[t + 2] - minZ) * perZ;
      const bx = (mesh[t + 3] - minX) * perX, bz = (mesh[t + 5] - minZ) * perZ;
      const cx = (mesh[t + 6] - minX) * perX, cz = (mesh[t + 8] - minZ) * perZ;
      const area = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(area) < 1e-9) continue; // a wall, seen edge-on; its ends are covered by the faces it joins
      const x1 = Math.min(SIZE - 1, Math.floor(Math.max(ax, bx, cx))), z1 = Math.min(SIZE - 1, Math.floor(Math.max(az, bz, cz)));
      for (let z = Math.max(0, Math.floor(Math.min(az, bz, cz))); z <= z1; z++) {
        for (let x = Math.max(0, Math.floor(Math.min(ax, bx, cx))); x <= x1; x++) {
          const u = ((bz - cz) * (x + 0.5 - cx) + (cx - bx) * (z + 0.5 - cz)) / area;
          const v = ((cz - az) * (x + 0.5 - cx) + (ax - cx) * (z + 0.5 - cz)) / area;
          if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
          const y = u * mesh[t + 1] + v * mesh[t + 4] + (1 - u - v) * mesh[t + 7], at = (SIZE * (z + 1) + x) * 2;
          data[at] = Math.min(data[at], y); data[at + 1] = Math.max(data[at + 1], y);
        }
      }
    }
    return { width: SIZE, height: SIZE + 1, data };
  }

  const EMPTY = { width: 1, height: 1, data: new Float32Array(2) };
  // current returns the holder's map, rasterized again only when a mask mesh moved or changed.
  function current(holder: any, ocean: any, bundle: any) {
    const mesh = triangles(ocean, bundle);
    let sum = mesh.length;
    for (let i = 0; i < mesh.length; i++) sum += mesh[i] * ((i % 251) + 1);
    if (!holder.maskMap || holder.maskSum !== sum) { holder.maskSum = sum; holder.maskMap = map(mesh) || EMPTY; }
    return holder.maskMap;
  }

  const webgl = new WeakMap<object, any>();
  function bindWebGL(gl: any, program: any, ocean: any, bundle: any) {
    let holder = webgl.get(program);
    if (!holder) webgl.set(program, holder = { location: gl.getUniformLocation(program, "u_oceanMask"), texture: gl.createTexture() });
    const next = current(holder, ocean, bundle);
    gl.activeTexture(gl.TEXTURE0 + UNIT);
    gl.bindTexture(gl.TEXTURE_2D, holder.texture);
    if (holder.uploaded !== next) {
      holder.uploaded = next;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, next.width, next.height, 0, gl.RG, gl.FLOAT, next.data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    gl.uniform1i(holder.location, UNIT);
    gl.activeTexture(gl.TEXTURE0);
  }

  const webgpu = new WeakMap<object, any>();
  function viewWebGPU(device: any, owner: object, ocean: any, bundle: any) {
    let holder = webgpu.get(owner);
    if (!holder) webgpu.set(owner, holder = {});
    const next = current(holder, ocean, bundle);
    if (holder.uploaded !== next) {
      const resized = !holder.texture || holder.uploaded.width !== next.width;
      holder.uploaded = next;
      if (resized) {
        holder.texture?.destroy();
        holder.texture = device.createTexture({ label: "gosx-ocean-mask", size: [next.width, next.height], format: "rg32float",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        holder.view = holder.texture.createView();
      }
      device.queue.writeTexture({ texture: holder.texture }, next.data, { bytesPerRow: next.width * 8 }, [next.width, next.height]);
    }
    return holder.view;
  }
  // The mask's bind group entries; the same array for as long as the mask texture is the same.
  const bound = new WeakMap<object, any[]>();
  function bindings(device: any, owner: object, ocean: any, bundle: any) {
    const view = viewWebGPU(device, owner, ocean, bundle);
    if (bound.get(owner)?.[0].resource !== view) bound.set(owner, [{ binding: 4, resource: view }]);
    return bound.get(owner)!;
  }

  const layoutWebGPU = () => ({ binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } });

  window.__gosx_scene3d_ocean_mask = { glsl: GLSL, wgsl: WGSL, triangles, map, bindWebGL, viewWebGPU, bindings, layouts: () => [layoutWebGPU()],
    // A spectral ocean has its own waves and clock.
    drift: (fft: any, holder: any, sea: any, seconds: number, data: Float32Array) => fft || window.__gosx_scene3d_ocean_drift.apply(holder, sea, seconds, data) };
  // The last file of the water-surface chunk, so its loader finds the whole chunk here.
  window.__gosx_scene3d_water_surface_api = window.__gosx_scene3d_ocean_mask;
})();
